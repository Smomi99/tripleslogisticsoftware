import { describeApproval, type PoDecisionInput } from '@ff/shared';

import { queueMail } from './email-queue';
import { HttpError } from './http-error';
import { parseRefId } from './request';
import { transitionShipment } from './shipment-status';
import type { TenantDb } from './tenant-client';

/**
 * The decision on a proposed sailing — §6.5's action, §5.3's rules.
 *
 * Two screens reach it: Shipment Approval, where C/S records one, and Awaiting
 * approval on the customer portal, where the customer makes their own (owner,
 * 2026-12-01). One function, so the two cannot drift: who decided differs, what
 * the decision does to the POs, the schedule and the booking does not.
 *
 * Runs in a forwarder session. The caller has already settled whether this
 * person may decide on this booking.
 */

export interface ApprovalDecisionInput {
  shipmentId: bigint;
  userId: bigint;
  decisions: PoDecisionInput[];
  onBehalfOfCustomer: boolean;
  /** Set for a customer: the booking must also be theirs. */
  customerId?: bigint;
  /** The proposal the decider was shown; refused if another is live now. */
  scheduleId?: bigint;
}

export interface ApprovalResult {
  approved: number;
  total: number;
  summary: string;
  shipmentStatus: 'APPROVED_FOR_SHIPMENT' | 'REJECTED';
  scheduleStatus: 'APPROVED' | 'REJECTED';
}

export interface ApprovalMail {
  to: string[];
  variables: Record<string, string>;
}

/**
 * Holds the booking until the transaction ends. Proposing a sailing and deciding
 * on one both take it, so two people cannot decide the same proposal, and
 * nobody decides on one while it is being replaced.
 */
export async function lockShipment(db: TenantDb, shipmentId: bigint): Promise<void> {
  await db.$queryRaw`SELECT id FROM shipment WHERE id = ${shipmentId} FOR UPDATE`;
}

export async function recordShipmentDecision(
  db: TenantDb,
  input: ApprovalDecisionInput,
): Promise<{ result: ApprovalResult; mail: ApprovalMail | null }> {
  const { shipmentId, userId, onBehalfOfCustomer } = input;
  await lockShipment(db, shipmentId);

  const shipment = await db.shipment.findFirst({
    where: {
      id: shipmentId,
      deletedAt: null,
      ...(input.customerId === undefined ? {} : { customerId: input.customerId }),
    },
    select: { id: true, code: true, customer: { select: { name: true } } },
  });
  if (shipment === null) throw HttpError.notFound('Booking not found.');

  const schedule = await db.shipmentSchedule.findFirst({
    where: { shipmentId, deletedAt: null, status: 'PROPOSED' },
    select: { id: true, proposedBy: true },
  });
  if (schedule === null) {
    throw new HttpError(
      409,
      'NO_PROPOSAL',
      `${shipment.code} has no proposed schedule waiting for a decision.`,
    );
  }
  if (input.scheduleId !== undefined && input.scheduleId !== schedule.id) {
    throw new HttpError(
      409,
      'PROPOSAL_CHANGED',
      `The sailing proposed for ${shipment.code} has changed since you opened it. ` +
        'Review the new one, then decide.',
    );
  }

  const decidedAt = new Date();
  const decidedIds = input.decisions.map((d) => parseRefId(d.poId, 'PO'));
  const owned = await db.shipmentPo.findMany({
    where: { id: { in: decidedIds }, shipmentId, deletedAt: null },
    select: { id: true },
  });
  if (owned.length !== decidedIds.length) {
    throw HttpError.notFound('One of those POs is not on this booking.');
  }

  for (const decision of input.decisions) {
    await db.shipmentPo.update({
      where: { id: parseRefId(decision.poId, 'PO') },
      data: {
        approvalStatus: decision.decision,
        approvedBy: userId,
        approvedAt: decidedAt,
        approvedOnBehalf: onBehalfOfCustomer,
        rejectionComments: decision.decision === 'REJECTED' ? (decision.comments ?? null) : null,
        updatedBy: userId,
      },
    });
  }

  // §5.3: what happens to the shipment follows from how many POs survived.
  // Counted over every live PO, not only the ones just decided — a PO left
  // PENDING is neither approved nor a reason to stop.
  const [approvedCount, totalCount] = await Promise.all([
    db.shipmentPo.count({ where: { shipmentId, deletedAt: null, approvalStatus: 'APPROVED' } }),
    db.shipmentPo.count({ where: { shipmentId, deletedAt: null } }),
  ]);

  const accepted = approvedCount > 0;
  const rejectionText = input.decisions
    .filter((d) => d.decision === 'REJECTED')
    .map((d) => (d.comments ?? '').trim())
    .filter((c) => c !== '')
    .join(' ');

  await db.shipmentSchedule.update({
    where: { id: schedule.id },
    data: {
      status: accepted ? 'APPROVED' : 'REJECTED',
      decidedBy: userId,
      decidedAt,
      decidedOnBehalf: onBehalfOfCustomer,
      // The CHECK refuses a REJECTED schedule with no reason, which is the
      // same rule §5.3 states — so the PO comments carry up to it.
      rejectionComments: accepted ? null : rejectionText || 'No PO was approved.',
      updatedBy: userId,
    },
  });

  await transitionShipment(db, {
    shipmentId,
    to: accepted ? 'APPROVED_FOR_SHIPMENT' : 'REJECTED',
    userId,
  });

  // §6.5: "email the C/S team". The person who proposed the sailing is the one
  // waiting on the answer; the workspace's standing BCC catches anyone else who
  // needs to know.
  const proposer =
    schedule.proposedBy === null
      ? null
      : await db.user.findFirst({ where: { id: schedule.proposedBy }, select: { email: true } });

  const summary = describeApproval(approvedCount, totalCount);

  return {
    result: {
      approved: approvedCount,
      total: totalCount,
      summary,
      shipmentStatus: accepted ? 'APPROVED_FOR_SHIPMENT' : 'REJECTED',
      scheduleStatus: accepted ? 'APPROVED' : 'REJECTED',
    },
    mail:
      proposer?.email == null
        ? null
        : {
            to: [proposer.email],
            variables: {
              bookingNo: shipment.code,
              customerName: shipment.customer.name,
              outcome: accepted ? 'approved' : 'rejected',
              summary,
              comments: rejectionText === '' ? '—' : rejectionText,
              decidedBy: onBehalfOfCustomer
                ? 'Customer Service, on the customer behalf'
                : 'the customer',
              link: `/cs/shipment-booking/${shipmentId.toString()}?tab=approval`,
            },
          },
  };
}

/** Queued after the decision's transaction commits, never inside it. */
export async function mailShipmentDecision(
  tenantId: bigint,
  shipmentId: bigint,
  actorId: bigint,
  mail: ApprovalMail | null,
): Promise<void> {
  if (mail === null) return;
  await queueMail({
    tenantId,
    templateKey: 'SHIPMENT_APPROVAL_DECIDED',
    to: mail.to,
    variables: mail.variables,
    relatedType: 'shipment',
    relatedId: shipmentId,
    actorId,
    fallback: {
      subject: `Booking ${mail.variables.bookingNo} — schedule ${mail.variables.outcome}`,
      bodyText: mail.variables.summary ?? '',
    },
  });
}
