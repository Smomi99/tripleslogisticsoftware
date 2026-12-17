import type { InquiryDto, TaDaClaimDto } from '@ff/shared';

import { notifyAbout } from './notify';

/**
 * The instant notifications: something just happened that someone is waiting
 * for (owner request, 2026-12-17). Each is called by its route after the save
 * has committed, and never fails it (lib/notify.ts, notifyAbout). The actor is
 * never told about their own action.
 */

/** A booking's own people (§4 rule 10): who made it and its inquiry's salesperson. */
const BOOKING_OWNERS = {
  id: true,
  code: true,
  createdBy: true,
  customer: { select: { name: true } },
  quotation: { select: { inquiry: { select: { salesmanId: true } } } },
} as const;

/**
 * The customer approved or rejected the proposed sailing on the portal. Told
 * to whoever proposed it and the booking's own people.
 */
export function notifyVesselDecided(
  tenantId: bigint,
  shipmentId: bigint,
  result: { approved: number; total: number; shipmentStatus: 'APPROVED_FOR_SHIPMENT' | 'REJECTED' },
): Promise<void> {
  return notifyAbout(tenantId, async (db) => {
    const shipment = await db.shipment.findFirst({
      where: { id: shipmentId },
      select: {
        ...BOOKING_OWNERS,
        schedules: { where: { deletedAt: null }, orderBy: { id: 'desc' }, take: 1, select: { id: true, proposedBy: true } },
      },
    });
    if (shipment === null) return null;
    const approved = result.shipmentStatus === 'APPROVED_FOR_SHIPMENT';
    const schedule = shipment.schedules[0];
    return {
      draft: {
        kind: 'VESSEL_DECIDED',
        title: approved
          ? `Customer approved the vessel: ${shipment.code}`
          : `Customer rejected the vessel: ${shipment.code}`,
        body:
          result.total > 1
            ? `${shipment.customer.name}. ${result.approved} of ${result.total} POs approved.`
            : `${shipment.customer.name}.`,
        url: `/cs/shipment-booking/${shipment.id.toString()}`,
        dedupeKey: `VESSEL_DECIDED:${schedule?.id.toString() ?? shipment.id.toString()}`,
      },
      target: {
        feature: 'CUSTOMER_SERVICE.CARGO_BOOKING',
        audience: 'OWNER',
        ownerUserIds: [schedule?.proposedBy, shipment.createdBy],
        ownerEmployeeIds: [shipment.quotation.inquiry.salesmanId],
      },
    };
  });
}

/** The customer handed over their BL draft on the portal. Told to the BL Draft team. */
export function notifyBlDraftSubmitted(tenantId: bigint, blDraftId: bigint, actorId: bigint): Promise<void> {
  return notifyAbout(
    tenantId,
    async (db) => {
      const draft = await db.blDraft.findFirst({
        where: { id: blDraftId },
        select: { id: true, submittedAt: true, shipment: { select: { code: true, customer: { select: { name: true } } } } },
      });
      if (draft === null) return null;
      return {
        draft: {
          kind: 'BL_DRAFT_SUBMITTED',
          title: `BL draft from the customer: ${draft.shipment.code}`,
          body: `${draft.shipment.customer.name} sent their BL draft for checking.`,
          url: '/documentation/bl-draft',
          dedupeKey: `BL_DRAFT_SUBMITTED:${draft.id.toString()}:${draft.submittedAt?.toISOString() ?? ''}`,
        },
        target: { feature: 'DOCUMENTATION.BL_DRAFT', audience: 'TEAM' },
      };
    },
    { exceptUserId: actorId },
  );
}

/** An agent sent a quote on the agent portal. Told to the inquiry's salesperson. */
export function notifyAgentQuote(tenantId: bigint, quoteId: bigint, inquiryId: bigint): Promise<void> {
  return notifyAbout(tenantId, async (db) => {
    const [inquiry, quote] = await Promise.all([
      db.inquiry.findFirst({
        where: { id: inquiryId },
        select: { code: true, salesmanId: true, createdBy: true, customer: { select: { name: true } } },
      }),
      db.agentQuote.findFirst({ where: { id: quoteId }, select: { agent: { select: { name: true } } } }),
    ]);
    if (inquiry === null) return null;
    return {
      draft: {
        kind: 'AGENT_QUOTE',
        title: `Agent quote: ${inquiry.code}`,
        body: `${quote?.agent.name ?? 'An agent'} quoted for ${inquiry.customer.name}.`,
        url: '/sales/inquiry',
        dedupeKey: `AGENT_QUOTE:${quoteId.toString()}`,
      },
      target: {
        feature: 'SALES.INQUIRY',
        audience: 'OWNER',
        ownerEmployeeIds: [inquiry.salesmanId],
        ownerUserIds: inquiry.salesmanId === null ? [inquiry.createdBy] : [],
      },
    };
  });
}

/**
 * An inquiry now names someone as its salesperson: a new one, or one moved to
 * them. Told to that person, unless they did it themselves.
 */
export function notifyInquiryAssigned(
  tenantId: bigint,
  actorId: bigint,
  inquiry: Pick<InquiryDto, 'id' | 'code' | 'customerName' | 'polName' | 'podName' | 'salesmanId'>,
  previousSalesmanId: string | null,
): Promise<void> {
  if (inquiry.salesmanId === null || inquiry.salesmanId === previousSalesmanId) return Promise.resolve();
  const salesmanId = BigInt(inquiry.salesmanId);
  return notifyAbout(
    tenantId,
    async () => ({
      draft: {
        kind: 'INQUIRY_ASSIGNED',
        title: `New inquiry for you: ${inquiry.customerName}`,
        body: `${inquiry.code}, ${inquiry.polName} to ${inquiry.podName}.`,
        url: '/sales/inquiry',
        dedupeKey: `INQUIRY_ASSIGNED:${inquiry.id}:${inquiry.salesmanId ?? ''}`,
      },
      target: { feature: 'SALES.INQUIRY', audience: 'OWNER', ownerEmployeeIds: [salesmanId] },
    }),
    { exceptUserId: actorId },
  );
}

const amountOf = (claim: TaDaClaimDto): string => `${claim.currencyCode} ${claim.totalAmount}`;

/** A TA/DA claim was submitted. Told to everyone who may approve it. */
export function notifyTaDaSubmitted(tenantId: bigint, actorId: bigint, claim: TaDaClaimDto): Promise<void> {
  return notifyAbout(
    tenantId,
    async () => ({
      draft: {
        kind: 'TA_DA_SUBMITTED',
        title: `TA/DA to approve: ${claim.employeeName}`,
        body: `${claim.code}, ${amountOf(claim)}. ${claim.purpose}`,
        url: '/accounts/ta-da',
        dedupeKey: `TA_DA_SUBMITTED:${claim.id}:${claim.submittedAt ?? ''}`,
      },
      target: { feature: 'ACCOUNTS.TA_DA', audience: 'TEAM', alsoRequires: 'ACCOUNTS.TA_DA.APPROVE' },
    }),
    { exceptUserId: actorId },
  );
}

/** A TA/DA claim was approved, not approved, or paid. Told to the employee it is for. */
export function notifyTaDaDecided(tenantId: bigint, actorId: bigint, claim: TaDaClaimDto): Promise<void> {
  const wording =
    claim.status === 'APPROVED'
      ? { title: `TA/DA approved: ${claim.code}`, body: `${amountOf(claim)}. It will be paid next.` }
      : claim.status === 'REJECTED'
        ? { title: `TA/DA not approved: ${claim.code}`, body: claim.rejectReason ?? 'See the claim for the reason.' }
        : claim.status === 'PAID'
          ? { title: `TA/DA paid: ${claim.code}`, body: `${amountOf(claim)} paid.` }
          : null;
  if (wording === null) return Promise.resolve();
  const at = claim.status === 'PAID' ? claim.paidAt : claim.decidedAt;
  return notifyAbout(
    tenantId,
    async () => ({
      draft: {
        kind: 'TA_DA_DECIDED',
        ...wording,
        url: '/accounts/ta-da',
        dedupeKey: `TA_DA_DECIDED:${claim.id}:${claim.status}:${at ?? ''}`,
      },
      target: { feature: 'ACCOUNTS.TA_DA', audience: 'OWNER', ownerEmployeeIds: [BigInt(claim.employeeId)] },
    }),
    { exceptUserId: actorId },
  );
}

/**
 * A letter someone sent failed after its last retry. Told to whoever sent it,
 * whatever screen it came from: it is theirs, and nothing else shows it.
 */
export function notifyEmailFailed(tenantId: bigint, emailLogId: bigint): Promise<void> {
  return notifyAbout(tenantId, async (db) => {
    const mail = await db.emailLog.findFirst({
      where: { id: emailLogId },
      select: { id: true, subject: true, toAddresses: true, createdBy: true },
    });
    if (mail === null || mail.createdBy === null) return null;
    return {
      draft: {
        kind: 'EMAIL_FAILED',
        title: `Email not sent: ${mail.subject}`,
        body: `To ${mail.toAddresses.join(', ')}. It failed on every try. Check the address and send it again.`,
        url: '/notifications',
        dedupeKey: `EMAIL_FAILED:${mail.id.toString()}`,
      },
      target: { audience: 'OWNER', ownerUserIds: [mail.createdBy] },
    };
  });
}
