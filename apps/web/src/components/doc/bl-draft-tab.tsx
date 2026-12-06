'use client';

import {
  applyBlReading,
  BL_DRAFT_STATUS_LABEL,
  BL_READ_FIELDS,
  billTerms,
  type BlDraftDto,
  type BlDraftPrefillDto,
  type BlReadResultDto,
  type BlTemplateDto,
  type ShipmentDto,
} from '@ff/shared';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { BlInstructionReader, type BlReadNoticeState, BlReadNotice } from './bl-draft-ai';
import { BlDraftForm, type BlDraftFormValues, bodyFrom, valuesFrom } from './bl-draft-form';
import { BlPrintActions } from './bl-print-actions';
import { BlSkippedPanel, SkipBlButton } from './bl-skip-panel';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Field, Input } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { Status } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * BL Draft — docs/MODULE_DOCUMENTATION.md §2.3, on the shipment file.
 *
 * The staff half of the document. The customer's half runs the same form
 * (bl-draft-form.tsx) from the portal, and the two meet here: a draft the
 * customer submitted arrives in this tab as SUBMITTED, waiting to be approved.
 *
 * On an air booking the bill is a House Air Waybill (§14): the same tab and the
 * same acts, in the waybill's words.
 */

/** Stored UTC, read in Dhaka (CLAUDE.md §9). */
const inDhaka = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Asia/Dhaka',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

const TONE: Record<BlDraftDto['status'], 'active' | 'pending' | 'inactive' | 'overdue'> = {
  DRAFT: 'pending',
  SUBMITTED: 'pending',
  APPROVED: 'active',
  SENT: 'active',
  CANCELLED: 'overdue',
};

export function BlDraftTab({
  booking,
  onChanged,
}: {
  booking: ShipmentDto;
  onChanged: () => void;
}) {
  const { authorizedRequest, authorizedList, authorizedObjectUrl, can } = useSession();

  const [draft, setDraft] = useState<BlDraftDto | null>(null);
  const [prefill, setPrefill] = useState<BlDraftPrefillDto | null>(null);
  const [values, setValues] = useState<BlDraftFormValues | null>(null);
  const [modes, setModes] = useState<{ id: string; name: string }[]>([]);
  const [agents, setAgents] = useState<{ id: string; name: string }[]>([]);
  const [templates, setTemplates] = useState<BlTemplateDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [isPending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendTo, setSendTo] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateName, setTemplateName] = useState('');
  // Fill from shipping instruction (CLAUDE.md §14): shown only when the API has an AI key.
  const [aiEnabled, setAiEnabled] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const [readNotice, setReadNotice] = useState<BlReadNoticeState | null>(null);
  /** What the fill changed, as it was before, for Undo. */
  const [beforeFill, setBeforeFill] = useState<Partial<BlDraftFormValues>>({});

  const isAir = booking.shipmentType === 'AIR';
  const terms = billTerms(booking.shipmentType);
  /** "HAWB draft" → "HAWB draft saved"; "BL draft" likewise. */
  const said = (verb: string): string => `${terms.draft} ${verb}`;

  const load = useCallback(async () => {
    setLoaded(false);
    try {
      const row = await authorizedRequest<BlDraftDto | null>(
        `/api/tenant/documentation/bookings/${booking.id}/bl-draft`,
      );
      setDraft(row);
      if (row !== null) {
        setValues(valuesFrom(row));
        setSendTo(row.recipients.map((r) => r.email).join(', '));
        setPrefill(null);
      } else if (can('DOCUMENTATION.BL_DRAFT.CREATE')) {
        const fresh = await authorizedRequest<BlDraftPrefillDto>(
          `/api/tenant/documentation/bookings/${booking.id}/bl-draft/prefill`,
        );
        setPrefill(fresh);
        setValues(valuesFrom(fresh));
        setSendTo(fresh.recipients.map((r) => r.email).join(', '));
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : `Could not load the ${terms.draft}.`);
    } finally {
      setLoaded(true);
    }
  }, [authorizedRequest, booking.id, can, terms.draft]);

  useEffect(() => {
    void load();
  }, [load]);

  // The two pickers the form needs, and the templates behind `Use Templet`.
  useEffect(() => {
    void authorizedList<{ id: string; name: string }[]>('/api/tenant/setting/modes?limit=100')
      .then((r) => setModes(r.data))
      .catch(() => setModes([]));
    void authorizedList<{ id: string; name: string }[]>('/api/tenant/crm/agents?limit=100')
      .then((r) => setAgents(r.data))
      .catch(() => setAgents([]));
    if (can('DOCUMENTATION.BL_DRAFT.CREATE') || can('DOCUMENTATION.BL_DRAFT.EDIT')) {
      void authorizedRequest<{ aiEnabled: boolean }>('/api/tenant/documentation/bl-draft-reader')
        .then((r) => setAiEnabled(r.aiEnabled))
        .catch(() => setAiEnabled(false));
    }
    if (can('DOCUMENTATION.BL_TEMPLATE.VIEW')) {
      void authorizedRequest<BlTemplateDto[]>('/api/tenant/documentation/bl-templates')
        .then(setTemplates)
        .catch(() => setTemplates([]));
    }
  }, [authorizedList, authorizedRequest, can]);

  async function run(fn: () => Promise<void>, done: string): Promise<void> {
    setError(null);
    setPending(true);
    try {
      await fn();
      toast.success(done);
      setSendOpen(false);
      setCancelOpen(false);
      setTemplateOpen(false);
      setReadNotice(null);
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work.');
    } finally {
      setPending(false);
    }
  }

  // An import that skipped its BL for the agent's (owner, 2026-12-01): nothing to draft.
  if (booking.status === 'BL_SKIPPED') return <BlSkippedPanel booking={booking} onChanged={onChanged} />;

  if (!loaded || values === null) return <p className="text-body text-steel">Loading…</p>;

  const skipped = () => {
    void load();
    onChanged();
  };

  if (draft === null && prefill === null) {
    return (
      <EmptyState
        title={`No ${terms.draft} yet`}
        description="You do not have permission to draft one on this booking."
      />
    );
  }

  if (draft === null && prefill?.blockedReason != null) {
    // An import may still skip the BL for the agent's, whatever is missing for a draft.
    return (
      <EmptyState
        title="Not ready to draft"
        description={prefill.blockedReason}
        action={<SkipBlButton booking={booking} onSkipped={skipped} variant="primary" />}
      />
    );
  }

  const editable = draft === null || draft.status === 'DRAFT' || draft.status === 'SUBMITTED';
  /*
   * Approved once. A draft sent to the customer to check is still waiting on
   * that approval — it is frozen against edits, not against being accepted.
   */
  const approvable = draft !== null && draft.status !== 'CANCELLED' && draft.approvedAt === null;
  const blNo = draft?.blNo ?? prefill?.blNo ?? '';
  // CR-005: one bill for every booking on the advise that numbers it.
  const bookingNos = draft?.bookingNos ?? prefill?.bookingNos ?? [booking.code];
  const canFill =
    aiEnabled &&
    editable &&
    can(draft === null ? 'DOCUMENTATION.BL_DRAFT.CREATE' : 'DOCUMENTATION.BL_DRAFT.EDIT');
  const formValues = values;

  /** The instruction into the form: the bill's wording replaced, the booking's figures kept. */
  function fillFrom(result: BlReadResultDto): string | null {
    const applied = applyBlReading(formValues, result.values, (field, value) =>
      field === 'preCarriageByModeId' ? (modes.find((m) => m.id === value)?.name ?? value) : value,
    );
    const check = [...applied.kept, ...result.notes];
    const nothing =
      Object.keys(result.values).length === 0 &&
      check.length === 0 &&
      result.instructions.length === 0;
    if (nothing) {
      return 'Nothing in that fitted the bill. Check it is the shipping instruction, or fill the form by hand.';
    }
    const before: Partial<BlDraftFormValues> = {};
    for (const field of BL_READ_FIELDS) {
      if (applied.values[field] !== formValues[field]) before[field] = formValues[field];
    }
    setBeforeFill(before);
    setValues(applied.values);
    setReadNotice({ filled: applied.filled, check, instructions: result.instructions });
    setReaderOpen(false);
    return null;
  }

  return (
    <div className="flex flex-col gap-4">
      {bookingNos.length > 1 && (
        <p className="text-cell text-steel">
          One {terms.short} for{' '}
          <span className="font-mono tabular-nums text-hull">{bookingNos.join(', ')}</span> — they
          share an EFR and a shipment advise.
          {isAir ? ' The pieces and weights are all of theirs.' : ' The containers below are all of theirs.'}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-section text-hull">
            {draft === null ? `New ${terms.draft}` : draft.code}
          </h2>
          {draft !== null && (
            <Status tone={TONE[draft.status]}>{BL_DRAFT_STATUS_LABEL[draft.status]}</Status>
          )}
          {draft?.origin === 'CUSTOMER' && (
            <span className="text-cell text-steel">Drafted by the customer</span>
          )}
          {/* §13: issued on BL Print — the originals exist from here. */}
          {draft?.issuedAt != null && (
            <Status tone="active">
              {terms.short} issued {inDhaka(draft.issuedAt)}
            </Status>
          )}
        </div>
        <p className="font-mono text-cell tabular-nums text-steel">
          {terms.houseShort} {blNo}
          {draft?.mblNo != null && ` · ${terms.master} ${draft.mblNo}`}
        </p>
      </div>

      {error !== null && (
        <p
          role="alert"
          className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
        >
          {error}
        </p>
      )}

      {canFill && (
        <div>
          <Button
            variant="secondary"
            disabled={isPending}
            onClick={() => setReaderOpen(true)}
            className="max-sm:w-full"
          >
            Fill from shipping instruction
          </Button>
        </div>
      )}

      {readNotice !== null && (
        <BlReadNotice
          notice={readNotice}
          onUndo={() => {
            setValues({ ...values, ...beforeFill });
            setReadNotice(null);
          }}
        />
      )}

      <BlInstructionReader
        open={readerOpen}
        onClose={() => setReaderOpen(false)}
        shipmentId={booking.id}
        onRead={fillFrom}
      />

      <BlDraftForm
        values={values}
        setValues={setValues}
        disabled={!editable || isPending}
        isCustomerView={false}
        isAir={isAir}
        airRoute={draft?.airRoute ?? prefill?.airRoute ?? []}
        modes={modes}
        agents={agents}
        containers={draft?.containers ?? prefill?.containers ?? []}
        templates={templates}
        onUseTemplate={(t) =>
          setValues({
            ...values,
            shipperText: t.shipperText ?? values.shipperText,
            consigneeText: t.consigneeText ?? values.consigneeText,
            notifyText: t.notifyText ?? values.notifyText,
            alsoNotifyText: t.alsoNotifyText ?? values.alsoNotifyText,
            freightPayableAt: t.freightPayableAt ?? values.freightPayableAt,
            originalBlCount:
              t.originalBlCount === null ? values.originalBlCount : String(t.originalBlCount),
            deliveryAgentId: t.deliveryAgentId ?? values.deliveryAgentId,
          })
        }
        onPullParties={() => undefined}
      />

      <div className="flex flex-wrap gap-2">
        {draft === null && can('DOCUMENTATION.BL_DRAFT.CREATE') && (
          <Button
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(
                    `/api/tenant/documentation/bookings/${booking.id}/bl-draft`,
                    { method: 'POST', body: bodyFrom(values) },
                  ),
                said('saved'),
              );
            }}
          >
            Draft
          </Button>
        )}
        {draft === null && <SkipBlButton booking={booking} onSkipped={skipped} />}
        {draft !== null && editable && can('DOCUMENTATION.BL_DRAFT.EDIT') && (
          <Button
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(`/api/tenant/documentation/bl-drafts/${draft.id}`, {
                    method: 'PATCH',
                    body: bodyFrom(values),
                  }),
                'Saved',
              );
            }}
          >
            Save changes
          </Button>
        )}
        {can('DOCUMENTATION.BL_TEMPLATE.CREATE') && (
          <Button variant="secondary" disabled={isPending} onClick={() => setTemplateOpen(true)}>
            Make Templet
          </Button>
        )}
        {can('DOCUMENTATION.BL_TEMPLATE.VIEW') && (
          <Link
            href="/documentation/bl-template"
            className="self-center text-body text-steel hover:underline"
          >
            Manage templates
          </Link>
        )}
        {approvable && can('DOCUMENTATION.BL_DRAFT.APPROVE') && (
          <Button
            variant="secondary"
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(
                    `/api/tenant/documentation/bl-drafts/${draft.id}/approve`,
                    { method: 'POST', body: {} },
                  ),
                said('approved'),
              );
            }}
          >
            Approve
          </Button>
        )}
        {draft !== null && draft.status !== 'CANCELLED' && can('DOCUMENTATION.BL_DRAFT.SEND') && (
          <Button variant="secondary" disabled={isPending} onClick={() => setSendOpen(true)}>
            Save &amp; Send
          </Button>
        )}
        {draft !== null && can('DOCUMENTATION.BL_DRAFT.EXPORT_PDF') && (
          <Button
            variant="secondary"
            disabled={isPending}
            onClick={() => {
              void (async () => {
                try {
                  const url = await authorizedObjectUrl(
                    `/api/tenant/documentation/bl-drafts/${draft.id}/pdf`,
                  );
                  window.open(url, '_blank', 'noopener');
                } catch (e) {
                  setError(e instanceof ApiError ? e.message : `Could not open the ${terms.draft}.`);
                }
              })();
            }}
          >
            Print
          </Button>
        )}
        {/*
          BL Print's acts (§13), here as well as on its own list: this tab is
          where the bill lives, and an operator who just approved it should not
          have to go to another screen to issue it.
        */}
        {draft !== null && draft.approvedAt !== null && draft.status !== 'CANCELLED' && (
          <BlPrintActions
            shipmentId={booking.id}
            shipmentType={booking.shipmentType}
            status={booking.status}
            variant="buttons"
            onChanged={() => {
              void load();
              onChanged();
            }}
          />
        )}
        {draft !== null && draft.status !== 'CANCELLED' && can('DOCUMENTATION.BL_DRAFT.CANCEL') && (
          <Button variant="destructive" disabled={isPending} onClick={() => setCancelOpen(true)}>
            Cancel draft
          </Button>
        )}
      </div>

      <Modal open={sendOpen} onOpenChange={setSendOpen} title={`Send the ${terms.draft}`}>
        <div className="flex flex-col gap-4">
          <Field id="blSendTo" label="To" hint="Comma separated." required>
            <Input id="blSendTo" value={sendTo} onChange={(e) => setSendTo(e.target.value)} />
          </Field>
          <p className="text-cell text-steel">
            The draft is attached to the letter as a PDF, watermarked until it is approved.
          </p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setSendOpen(false)} className="max-sm:w-full">
              Back
            </Button>
            <Button
              className="max-sm:w-full"
              disabled={isPending || sendTo.trim() === '' || draft === null}
              onClick={() => {
                if (draft === null) return;
                void run(
                  () =>
                    authorizedRequest(
                      `/api/tenant/documentation/bl-drafts/${draft.id}/send`,
                      {
                        method: 'POST',
                        body: {
                          to: sendTo
                            .split(',')
                            .map((e) => e.trim())
                            .filter((e) => e !== '')
                            .map((email) => ({ email })),
                        },
                      },
                    ),
                  said('sent'),
                );
              }}
            >
              {isPending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={templateOpen} onOpenChange={setTemplateOpen} title="Save as a template">
        <div className="flex flex-col gap-4">
          <p className="text-body text-steel">
            Saves the party blocks, freight payable at, the number of originals and the delivery
            agent, for {booking.customerName}.
          </p>
          <Field id="templateName" label="Template name" required>
            <Input
              id="templateName"
              autoFocus
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
              placeholder={`${booking.customerName} — standard`}
            />
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setTemplateOpen(false)} className="max-sm:w-full">
              Back
            </Button>
            <Button
              className="max-sm:w-full"
              disabled={isPending || templateName.trim() === ''}
              onClick={() => {
                void run(
                  () =>
                    authorizedRequest('/api/tenant/documentation/bl-templates', {
                      method: 'POST',
                      body: {
                        name: templateName.trim(),
                        customerId: booking.customerId,
                        shipperText: values.shipperText,
                        consigneeText: values.consigneeText,
                        notifyText: values.notifyText,
                        alsoNotifyText:
                          values.alsoNotifyText === '' ? null : values.alsoNotifyText,
                        freightPayableAt:
                          values.freightPayableAt === '' ? null : values.freightPayableAt,
                        originalBlCount:
                          values.originalBlCount === '' ? null : Number(values.originalBlCount),
                        deliveryAgentId:
                          values.deliveryAgentId === '' ? null : values.deliveryAgentId,
                      },
                    }),
                  'Template saved',
                );
              }}
            >
              Save template
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={cancelOpen} onOpenChange={setCancelOpen} title={`Cancel this ${terms.draft}?`}>
        <div className="flex flex-col gap-4">
          <p className="text-body text-steel">
            The booking goes back to its shipment advise, and a new draft can be started against
            the same {terms.short} number.
          </p>
          {draft?.issuedAt != null && (
            <p className="text-body text-alert">
              This bill was issued on {inDhaka(draft.issuedAt)}. Cancelling voids that issue — the
              originals already printed are no longer the bill for this booking.
            </p>
          )}
          <Field id="blCancelReason" label="Reason" required>
            <Input
              id="blCancelReason"
              autoFocus
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Consignee block wrong"
            />
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setCancelOpen(false)} className="max-sm:w-full">
              Keep it
            </Button>
            <Button
              variant="destructive"
              className="max-sm:w-full"
              disabled={isPending || cancelReason.trim() === '' || draft === null}
              onClick={() => {
                if (draft === null) return;
                void run(
                  () =>
                    authorizedRequest(
                      `/api/tenant/documentation/bl-drafts/${draft.id}/cancel`,
                      { method: 'POST', body: { reason: cancelReason.trim() } },
                    ),
                  said('cancelled'),
                );
              }}
            >
              {isPending ? 'Cancelling…' : 'Cancel it'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
