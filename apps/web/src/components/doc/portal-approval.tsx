'use client';

import {
  describeApproval,
  PO_APPROVAL_STATUS_LABEL,
  type PoApprovalStatus,
  type PortalApprovalDetail,
} from '@ff/shared';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/field';
import { backLinkClasses, PageHeader } from '@/components/ui/form-layout';
import { ConfirmDialog } from '@/components/ui/modal';
import { Status } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * One proposed sailing and the customer's decision on it (owner, 2026-12-01) —
 * the portal's side of Shipment Approval, §5.3: PO by PO, a reason with every
 * rejection, and a line saying what will actually ship before it is sent.
 *
 * The POs are stacked rows rather than a table: this is the one thing a
 * customer does here, often from a phone, and the choices must not sit off the
 * side of the screen.
 */

type Choice = 'APPROVED' | 'REJECTED';

const TONE: Record<PoApprovalStatus, 'active' | 'pending' | 'overdue'> = {
  APPROVED: 'active',
  REJECTED: 'overdue',
  PENDING: 'pending',
};

/** Stored UTC, read in Dhaka (CLAUDE.md §9). `YYYY-MM-DD HH:mm`. */
function dhakaStamp(iso: string | null): string {
  if (iso === null) return '—';
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
  const time = d.toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${date} ${time}`;
}

export function PortalApprovalReview({
  bookingId,
  onBack,
}: {
  bookingId: string;
  /** Back to the list, which reloads — after a decision too. */
  onBack: () => void;
}) {
  const { authorizedRequest, can } = useSession();
  const mayApprove = can('CUSTOMER.APPROVAL.APPROVE');
  const mayReject = can('CUSTOMER.APPROVAL.REJECT');
  const mayDecide = mayApprove || mayReject;

  const [detail, setDetail] = useState<PortalApprovalDetail | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState(false);
  const [isPending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await authorizedRequest<PortalApprovalDetail>(`/api/tenant/portal/approvals/${bookingId}`));
    } catch (e) {
      setDetail(null);
      setError(e instanceof ApiError ? e.message : 'Could not open the proposed sailing.');
    }
  }, [authorizedRequest, bookingId]);

  useEffect(() => {
    void load();
  }, [load]);

  const isAir = detail?.shipmentType === 'AIR';
  const pos = detail?.pos ?? [];
  const decided = Object.entries(choices);

  const approvedAfter = pos.filter((po) => {
    const choice = choices[po.id];
    return choice === undefined ? po.approvalStatus === 'APPROVED' : choice === 'APPROVED';
  }).length;
  const preview = describeApproval(approvedAfter, pos.length);

  function review(): void {
    setError(null);
    const missing = decided.some(([id, c]) => c === 'REJECTED' && (comments[id] ?? '').trim() === '');
    if (missing) {
      setError('Say why each rejected PO is not shipping. Your forwarder acts on it.');
      return;
    }
    setConfirming(true);
  }

  async function send(): Promise<void> {
    if (detail === null) return;
    setPending(true);
    try {
      const result = await authorizedRequest<{ summary: string }>(
        `/api/tenant/portal/approvals/${bookingId}`,
        {
          method: 'POST',
          body: {
            scheduleId: detail.scheduleId,
            decisions: decided.map(([poId, decision]) => ({
              poId,
              decision,
              comments: decision === 'REJECTED' ? comments[poId] : undefined,
            })),
          },
        },
      );
      toast.success(`Decision sent. ${result.summary}`);
      onBack();
    } catch (e) {
      setConfirming(false);
      setError(e instanceof ApiError ? e.message : 'Could not send your decision.');
      // The sailing was replaced while this page was open: show the new one,
      // and make them choose again.
      if (e instanceof ApiError && e.code === 'PROPOSAL_CHANGED') {
        setChoices({});
        setComments({});
        await load();
      }
    } finally {
      setPending(false);
    }
  }

  const facts: [string, string][] =
    detail === null
      ? []
      : [
          [isAir ? 'Airline' : 'Carrier', detail.carrierName],
          ['Transit', detail.transitType === 'INDIRECT' ? 'Indirect' : 'Direct'],
          ['Cut-off', dhakaStamp(detail.cutOffDate)],
          // VGM and SI are sea only (MODULE_BOOKING_CARGO §9 Q4).
          ...(isAir
            ? []
            : ([
                ['VGM', detail.vgmDate ?? '—'],
                ['SI', detail.siDate ?? '—'],
              ] as [string, string][])),
          ['Proposed', dhakaStamp(detail.proposedAt)],
        ];

  return (
    <div className="flex flex-col gap-4">
      {/* §8: every child screen has a Back link. */}
      <button type="button" className={backLinkClasses} onClick={onBack}>
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Back to my shipments
      </button>

      <PageHeader
        title={detail === null ? 'Proposed sailing' : `Proposed ${isAir ? 'flight' : 'sailing'} — ${detail.code}`}
        description={
          mayDecide
            ? 'Check the schedule, then approve or reject each PO.'
            : "To approve or reject it, reply to your forwarder's customer service team."
        }
      />

      {error !== null && (
        <p
          role="alert"
          className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
        >
          {error}
        </p>
      )}

      {detail === null && error === null && <p className="text-body text-steel">Loading…</p>}

      {detail !== null && (
        <>
          <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4 shadow-manifest">
            <h2 className="text-section text-hull">Schedule</h2>
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-3">
              {facts.map(([label, value]) => (
                <div key={label}>
                  <dt className="label-manifest">{label}</dt>
                  <dd className="font-mono text-body tabular-nums text-hull">{value}</dd>
                </div>
              ))}
            </dl>

            <div className="overflow-x-auto rounded-manifest border border-line">
              <table className="w-full min-w-[720px] border-collapse text-cell">
                <thead>
                  <tr className="whitespace-nowrap border-b border-line bg-module-soft">
                    <th className="label-manifest px-3 py-2 text-left">Leg</th>
                    <th className="label-manifest px-3 py-2 text-left">{isAir ? 'Flight' : 'Vessel'}</th>
                    <th className="label-manifest px-3 py-2 text-left">{isAir ? 'Flight time' : 'Voyage'}</th>
                    <th className="label-manifest px-3 py-2 text-left">From</th>
                    <th className="label-manifest px-3 py-2 text-left">To</th>
                    <th className="label-manifest px-3 py-2 text-left">ETD</th>
                    <th className="label-manifest px-3 py-2 text-left">ETA</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.legs.map((leg) => (
                    <tr key={leg.legNo} className="border-b border-line last:border-0">
                      <td className="px-3 py-2 font-mono tabular-nums text-steel">{leg.legNo}</td>
                      <td className="px-3 py-2 text-hull">{(isAir ? leg.flightNo : leg.vesselName) ?? '—'}</td>
                      <td className="px-3 py-2 font-mono tabular-nums text-hull">
                        {(isAir ? leg.flightTime : leg.voyageNo) ?? '—'}
                      </td>
                      <td className="px-3 py-2 text-hull">{leg.originPortName}</td>
                      <td className="px-3 py-2 text-hull">{leg.destinationPortName}</td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono tabular-nums text-hull">
                        {dhakaStamp(leg.etd)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono tabular-nums text-hull">
                        {dhakaStamp(leg.eta)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="rounded-card border border-line bg-surface shadow-manifest">
            <h2 className="border-b border-line px-4 py-3 text-section text-hull">Purchase orders</h2>

            {pos.length === 0 ? (
              <p className="px-4 py-3 text-body text-steel">
                This booking has no POs to decide on. Reply to your forwarder&apos;s customer service
                team.
              </p>
            ) : (
              <ul>
                {pos.map((po) => {
                  const choice = choices[po.id];
                  return (
                    <li key={po.id} className="flex flex-col gap-2 border-b border-line/60 px-4 py-3 last:border-0">
                      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                        <div className="flex flex-wrap items-center gap-3">
                          <span className="font-mono text-body tabular-nums text-hull">{po.poNo}</span>
                          <Status tone={TONE[po.approvalStatus]}>
                            {PO_APPROVAL_STATUS_LABEL[po.approvalStatus]}
                          </Status>
                        </div>
                        {mayDecide && (
                          <fieldset className="flex gap-5">
                            <legend className="sr-only">Decision on {po.poNo}</legend>
                            {mayApprove && (
                              <label className="flex min-h-9 items-center gap-2 text-body">
                                <input
                                  type="radio"
                                  name={`po-${po.id}`}
                                  aria-label={`Approve ${po.poNo}`}
                                  checked={choice === 'APPROVED'}
                                  onChange={() => setChoices({ ...choices, [po.id]: 'APPROVED' })}
                                  className="size-4 accent-verified"
                                />
                                Approve
                              </label>
                            )}
                            {mayReject && (
                              <label className="flex min-h-9 items-center gap-2 text-body">
                                <input
                                  type="radio"
                                  name={`po-${po.id}`}
                                  aria-label={`Reject ${po.poNo}`}
                                  checked={choice === 'REJECTED'}
                                  onChange={() => setChoices({ ...choices, [po.id]: 'REJECTED' })}
                                  className="size-4 accent-alert"
                                />
                                Reject
                              </label>
                            )}
                          </fieldset>
                        )}
                      </div>
                      {choice === 'REJECTED' ? (
                        <Input
                          aria-label={`Reason for rejecting ${po.poNo}`}
                          placeholder="Why is this PO not shipping?"
                          value={comments[po.id] ?? ''}
                          onChange={(e) => setComments({ ...comments, [po.id]: e.target.value })}
                          className="w-full sm:max-w-md"
                        />
                      ) : (
                        po.rejectionComments !== null && (
                          <p className="text-body text-steel">Rejected before: “{po.rejectionComments}”</p>
                        )
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {mayDecide && pos.length > 0 && (
              <p className="border-t border-line bg-paper px-4 py-3 text-body text-hull">
                {decided.length === 0 ? 'Choose a decision for each PO.' : preview}
              </p>
            )}
          </section>

          {mayDecide && pos.length > 0 && (
            <div className="flex justify-end">
              <Button disabled={isPending || decided.length === 0} onClick={review} className="max-sm:w-full">
                {isPending ? 'Sending…' : 'Send decision'}
              </Button>
            </div>
          )}

          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title="Send this decision?"
            message={`${preview} Your forwarder is told, and you cannot change it here afterwards.`}
            confirmLabel="Send decision"
            isPending={isPending}
            onConfirm={() => void send()}
          />
        </>
      )}
    </div>
  );
}
