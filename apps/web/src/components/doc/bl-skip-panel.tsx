'use client';

import { billTerms, type BlSkipDto, type ShipmentDto } from '@ff/shared';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { Status } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * Skip BL — an import's alternative to drafting one (owner request, 2026-12-01).
 *
 * An inbound booking's house bill is the overseas agent's. Instead of drafting
 * a BL here, staff upload the agent's BL and the booking moves on to "BL
 * skipped". The upload is required, and is kept as Copy Doc Upload's House BL.
 */

const inDhaka = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short' });

const ACCEPT = '.pdf,.jpg,.jpeg,.png,.doc,.docx';

function useSkipInfo(bookingId: string, open: boolean) {
  const { authorizedRequest } = useSession();
  const [info, setInfo] = useState<BlSkipDto | null>(null);
  const load = useCallback(async () => {
    try {
      setInfo(await authorizedRequest<BlSkipDto>(`/api/tenant/documentation/bookings/${bookingId}/bl-skip`));
    } catch {
      setInfo({ houseBl: null });
    }
  }, [authorizedRequest, bookingId]);
  useEffect(() => {
    if (open) void load();
  }, [load, open]);
  return { info, reload: load };
}

/** The `Skip BL` button and the dialog that takes the agent's BL. Only an advised import shows it. */
export function SkipBlButton({
  booking,
  onSkipped,
  variant = 'secondary',
}: {
  booking: ShipmentDto;
  onSkipped: () => void;
  variant?: 'primary' | 'secondary';
}) {
  const { authorizedRequest, authorizedUpload, can } = useSession();
  const terms = billTerms(booking.shipmentType);
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [isPending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { info } = useSkipInfo(booking.id, open);

  if (booking.movementType !== 'INBOUND' || booking.status !== 'ADVISED') return null;
  if (!can('DOCUMENTATION.BL_DRAFT.SKIP')) return null;

  const onFile = info?.houseBl ?? null;
  const url = `/api/tenant/documentation/bookings/${booking.id}/bl-skip`;

  async function skip(): Promise<void> {
    setError(null);
    setPending(true);
    try {
      if (file !== null) await authorizedUpload<BlSkipDto>(url, file);
      else await authorizedRequest<BlSkipDto>(url, { method: 'POST', body: {} });
      toast.success(`${terms.short} skipped`);
      setOpen(false);
      setFile(null);
      onSkipped();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work.');
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}>
        Skip {terms.short}
      </Button>
      <Modal open={open} onOpenChange={setOpen} title={`Skip the ${terms.short}?`}>
        <div className="flex flex-col gap-4">
          <p className="text-body text-steel">
            {booking.code} is an import: its {terms.short} is the overseas agent&apos;s. Upload the agent&apos;s{' '}
            {terms.short} and no {terms.short} is drafted here. It is kept with the booking&apos;s papers on Copy Doc
            Upload as the House {terms.short}.
          </p>
          <Field
            id="skipBlFile"
            label={`The agent's ${terms.short}`}
            required={onFile === null}
            hint={
              onFile === null
                ? 'PDF, JPG, PNG or Word.'
                : `${onFile.fileName} is already on file. Choose a file only to replace it.`
            }
          >
            <input
              id="skipBlFile"
              type="file"
              accept={ACCEPT}
              disabled={isPending}
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="w-full min-w-0 text-body text-hull file:mr-3 file:rounded-manifest file:border file:border-line file:bg-surface file:px-3 file:py-1.5 file:text-body file:text-hull"
            />
          </Field>
          {error !== null && (
            <p role="alert" className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert">
              {error}
            </p>
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" className="max-sm:w-full" onClick={() => setOpen(false)}>
              Keep it
            </Button>
            <Button
              className="max-sm:w-full"
              disabled={isPending || info === null || (file === null && onFile === null)}
              onClick={() => void skip()}
            >
              {isPending ? 'Skipping…' : `Skip ${terms.short}`}
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}

/** What the BL tab shows once an import has skipped its BL: the agent's BL on file. */
export function BlSkippedPanel({ booking, onChanged }: { booking: ShipmentDto; onChanged: () => void }) {
  const { authorizedRequest, authorizedDownload, can } = useSession();
  const terms = billTerms(booking.shipmentType);
  const { info } = useSkipInfo(booking.id, true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isPending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/tenant/documentation/bookings/${booking.id}/bl-skip`;
  const houseBl = info?.houseBl ?? null;

  async function cancelSkip(): Promise<void> {
    setError(null);
    setPending(true);
    try {
      await authorizedRequest<BlSkipDto>(`${base}/cancel`, { method: 'POST', body: {} });
      toast.success('Skip cancelled');
      setConfirmOpen(false);
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work.');
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-card border border-line bg-surface p-4 shadow-manifest">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-section text-hull">No {terms.short} drafted</h2>
        <Status tone="inactive">{terms.short} skipped</Status>
      </div>
      <p className="text-body text-steel">
        An import: the overseas agent&apos;s {terms.short} is on file instead of one drafted here.
      </p>

      {info === null ? (
        <p className="text-body text-steel">Loading…</p>
      ) : houseBl === null ? (
        <p className="text-body text-signal-ink">
          The agent&apos;s {terms.short} is no longer on file. Upload it again on Copy Doc Upload.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-manifest border border-line bg-paper px-3 py-2">
          <span className="min-w-0 break-all font-mono text-cell tabular-nums text-hull">{houseBl.fileName}</span>
          <span className="text-cell text-steel">
            Uploaded {inDhaka(houseBl.uploadedAt)}
            {houseBl.uploadedByName !== null && ` by ${houseBl.uploadedByName}`}
          </span>
          <Button
            variant="text"
            size="inline"
            onClick={() => {
              void authorizedDownload(`${base}/file`, houseBl.fileName).catch(() =>
                setError(`Could not download the agent's ${terms.short}.`),
              );
            }}
          >
            Download
          </Button>
        </div>
      )}

      {error !== null && (
        <p role="alert" className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert">
          {error}
        </p>
      )}

      {can('DOCUMENTATION.BL_DRAFT.CANCEL') && (
        <div>
          <Button variant="destructive" disabled={isPending} onClick={() => setConfirmOpen(true)}>
            Cancel the skip
          </Button>
        </div>
      )}

      <Modal open={confirmOpen} onOpenChange={setConfirmOpen} title="Cancel the skip?">
        <div className="flex flex-col gap-4">
          <p className="text-body text-steel">
            {booking.code} goes back to waiting for a {terms.short}: draft one, or skip it again. The agent&apos;s{' '}
            {terms.short} stays on file.
          </p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" className="max-sm:w-full" onClick={() => setConfirmOpen(false)}>
              Keep the skip
            </Button>
            <Button variant="danger" className="max-sm:w-full" disabled={isPending} onClick={() => void cancelSkip()}>
              {isPending ? 'Cancelling…' : 'Cancel the skip'}
            </Button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
