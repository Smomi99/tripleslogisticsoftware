'use client';

import {
  ADVISE_STATUS_LABEL,
  type ShipmentAdviseDto,
  type ShipmentAdvisePrefillDto,
  type ShipmentDto,
  TRANSIT_TYPES,
} from '@ff/shared';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdviseGroupPanel, type AdvisePanelMode, pendingBookings } from '@/components/doc/advise-group-panel';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Field, Input, Select } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { Status } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * Shipment Advise — docs/MODULE_DOCUMENTATION.md §2.1 and §2.2, on the
 * shipment file.
 *
 * The PO grid is never edited here. It is pulled from the finalised CLP (sea)
 * or the confirmed receipts (air) and shown as it came — §3.2 makes the advise
 * a snapshot, and a grid a user could type into would be a document that says
 * whatever the last person to open it decided.
 *
 * What is editable is the header the client marked editable: "If required then
 * change the approved vsl schedule" (M15).
 */

type Header = {
  carrierId: string;
  transitType: string;
  firstVesselId: string;
  voyageNo: string;
  firstFlightNo: string;
  polId: string;
  podId: string;
  etd: string;
  eta: string;
  stuffingDate: string;
  mblNo: string;
  agentHblNo: string;
};

const EMPTY_HEADER: Header = {
  carrierId: '',
  transitType: 'DIRECT',
  firstVesselId: '',
  voyageNo: '',
  firstFlightNo: '',
  polId: '',
  podId: '',
  etd: '',
  eta: '',
  stuffingDate: '',
  mblNo: '',
  agentHblNo: '',
};

/** `2026-09-20T08:00:00.000Z` -> `2026-09-20T08:00`, for datetime-local. */
function toLocalInput(iso: string | null): string {
  return iso === null ? '' : iso.slice(0, 16);
}

function fromLocalInput(value: string): string | null {
  if (value.trim() === '') return null;
  return new Date(value).toISOString();
}

function headerFrom(source: ShipmentAdviseDto | ShipmentAdvisePrefillDto): Header {
  return {
    carrierId: source.carrierId,
    transitType: source.transitType,
    firstVesselId: source.firstVesselId ?? '',
    voyageNo: source.voyageNo ?? '',
    firstFlightNo: source.firstFlightNo ?? '',
    polId: source.polId,
    podId: source.podId,
    etd: toLocalInput(source.etd),
    eta: toLocalInput(source.eta),
    stuffingDate: source.stuffingDate ?? '',
    mblNo: source.mblNo ?? '',
    agentHblNo: source.agentHblNo ?? '',
  };
}

export function ShipmentAdviseTab({
  booking,
  onChanged,
}: {
  booking: ShipmentDto;
  onChanged: () => void;
}) {
  const { authorizedRequest, authorizedList, authorizedObjectUrl, can } = useSession();
  const isAir = booking.shipmentType === 'AIR';
  // An import's house bill is the overseas agent's (owner request, 2026-12-01).
  const isInbound = booking.movementType === 'INBOUND';

  const [advise, setAdvise] = useState<ShipmentAdviseDto | null>(null);
  const [prefill, setPrefill] = useState<ShipmentAdvisePrefillDto | null>(null);
  const [header, setHeader] = useState<Header>(EMPTY_HEADER);
  const [loaded, setLoaded] = useState(false);
  const [isPending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [sendTo, setSendTo] = useState('');
  const [note, setNote] = useState('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [vessels, setVessels] = useState<{ id: string; name: string }[]>([]);
  /** CR-005: the warned bookings ticked onto a new advise. */
  const [ticked, setTicked] = useState<string[]>([]);

  const prefillUrl = useCallback(
    (include: string[]) =>
      `/api/tenant/documentation/bookings/${booking.id}/advise/prefill` +
      (include.length === 0 ? '' : `?include=${include.join(',')}`),
    [booking.id],
  );

  const load = useCallback(async () => {
    setLoaded(false);
    try {
      const row = await authorizedRequest<ShipmentAdviseDto | null>(
        `/api/tenant/documentation/bookings/${booking.id}/advise`,
      );
      setAdvise(row);
      if (row !== null) {
        setHeader(headerFrom(row));
        setSendTo(row.recipients.map((r) => r.email).join(', '));
        setPrefill(null);
      } else if (can('DOCUMENTATION.SHIPMENT_ADVISE.CREATE')) {
        setTicked([]);
        const draft = await authorizedRequest<ShipmentAdvisePrefillDto>(prefillUrl([]));
        setPrefill(draft);
        setHeader(headerFrom(draft));
        setSendTo(draft.recipients.map((r) => r.email).join(', '));
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load the shipment advise.');
    } finally {
      setLoaded(true);
    }
  }, [authorizedRequest, booking.id, can, prefillUrl]);

  useEffect(() => {
    void load();
  }, [load]);

  /*
   * CR-005: ticking a warned booking re-pulls the preview, so the grid below
   * shows what the advise will actually hold before anything is saved. The
   * header the user has typed is kept.
   */
  async function toggle(shipmentId: string): Promise<void> {
    const next = ticked.includes(shipmentId)
      ? ticked.filter((id) => id !== shipmentId)
      : [...ticked, shipmentId];
    setTicked(next);
    setError(null);
    setPending(true);
    try {
      setPrefill(await authorizedRequest<ShipmentAdvisePrefillDto>(prefillUrl(next)));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not refresh the advise.');
    } finally {
      setPending(false);
    }
  }

  /** CR-005's `Add to SA-…`: one more booking of the EFR onto a draft advise. */
  function addBooking(adviseId: string, shipmentId: string, done: string): void {
    void run(
      () =>
        authorizedRequest(`/api/tenant/documentation/shipment-advise/${adviseId}/bookings`, {
          method: 'POST',
          body: { shipmentId },
        }),
      done,
    );
  }

  /*
   * M15: "If required then change the approved vsl schedule". The advise keeps
   * its own copy of the leg, so correcting it here does not disturb the
   * approval the customer gave.
   */
  useEffect(() => {
    if (isAir) return;
    void authorizedList<{ id: string; name: string }[]>('/api/tenant/setting/vessels?limit=100')
      .then((r) => setVessels(r.data))
      .catch(() => setVessels([]));
  }, [authorizedList, isAir]);

  function headerBody(): Record<string, unknown> {
    return {
      carrierId: header.carrierId,
      transitType: header.transitType,
      firstVesselId: header.firstVesselId === '' ? null : header.firstVesselId,
      voyageNo: header.voyageNo === '' ? null : header.voyageNo,
      firstFlightNo: header.firstFlightNo === '' ? null : header.firstFlightNo,
      polId: header.polId,
      podId: header.podId,
      etd: fromLocalInput(header.etd),
      eta: fromLocalInput(header.eta),
      stuffingDate: header.stuffingDate === '' ? null : header.stuffingDate,
      mblNo: header.mblNo === '' ? null : header.mblNo,
      ...(isInbound ? { agentHblNo: header.agentHblNo === '' ? null : header.agentHblNo } : {}),
    };
  }

  async function run(fn: () => Promise<void>, done: string): Promise<void> {
    setError(null);
    setPending(true);
    try {
      await fn();
      toast.success(done);
      setSendOpen(false);
      setCancelOpen(false);
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work.');
    } finally {
      setPending(false);
    }
  }

  const source = advise ?? prefill;
  const lines = source?.lines ?? [];
  const totals = source?.totals;
  const bookingNos = source?.bookingNos ?? [booking.code];
  // CR-005: an advise for several bookings says which booking each PO is on.
  const showBooking = bookingNos.length > 1;
  const waiting = source === null ? [] : pendingBookings(source.group);
  const panelMode: AdvisePanelMode =
    advise === null ? 'new' : advise.status === 'DRAFT' ? 'draft' : advise.status === 'SENT' ? 'sent' : 'cancelled';

  if (!loaded) return <p className="text-body text-steel">Loading…</p>;

  if (advise === null && prefill === null) {
    return (
      <EmptyState
        title="No shipment advise yet"
        description="You do not have permission to create one on this booking."
      />
    );
  }

  // CR-005: this booking's EFR is already on an advise, so it joins that one.
  const join = advise === null ? (prefill?.existingAdvise ?? null) : null;
  if (advise === null && join !== null && prefill?.blockedReason != null) {
    const canJoin = join.status === 'DRAFT' && can('DOCUMENTATION.SHIPMENT_ADVISE.BUILD');
    return (
      <div className="flex flex-col gap-3">
        {error !== null && (
          <p
            role="alert"
            className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
          >
            {error}
          </p>
        )}
        <EmptyState
          title={`Shares an advise with ${join.code}`}
          description={prefill.blockedReason}
          action={
            canJoin ? (
              <Button
                disabled={isPending}
                onClick={() => addBooking(join.id, booking.id, `${booking.code} added to ${join.code}`)}
              >
                {isPending ? 'Adding…' : `Add ${booking.code} to ${join.code}`}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  if (advise === null && prefill?.blockedReason != null) {
    return (
      <EmptyState title="Not ready to advise" description={prefill.blockedReason} />
    );
  }

  const editable = advise === null || advise.status === 'DRAFT';
  /*
   * The bill numbers come from the carrier and the agent, often after the
   * advise has gone (owner, 2026-12-01), so a sent advise still takes them —
   * saved on their own, by `Save bill numbers`.
   */
  const numbersEditable = editable || (advise?.status === 'SENT' && can('DOCUMENTATION.SHIPMENT_ADVISE.EDIT'));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-section text-hull">
            {advise === null ? 'New shipment advise' : advise.code}
          </h2>
          {advise !== null && (
            <Status tone={advise.status === 'SENT' ? 'active' : 'pending'}>
              {ADVISE_STATUS_LABEL[advise.status]}
            </Status>
          )}
        </div>
        {advise !== null && (
          <p className="font-mono text-cell tabular-nums text-steel">
            {isAir ? 'HAWB' : 'House BL'} {advise.houseBlNo}
          </p>
        )}
      </div>
      {showBooking && (
        <p className="text-cell text-steel">
          Covers{' '}
          <span className="font-mono tabular-nums text-hull">{bookingNos.join(', ')}</span> — one
          advise and one {isAir ? 'HAWB' : 'House BL'} for all of them.
        </p>
      )}

      {error !== null && (
        <p
          role="alert"
          className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert"
        >
          {error}
        </p>
      )}

      {/* B12–B14: the header, prefilled from the approved schedule. */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Field id="adviseCarrier" label={isAir ? 'Airline' : 'Carrier'}>
          <Input id="adviseCarrier" value={source?.carrierName ?? ''} readOnly disabled />
        </Field>
        <Field id="adviseTransitType" label="Transit type">
          <Select
            id="adviseTransitType"
            value={header.transitType}
            disabled={!editable}
            onChange={(e) => setHeader({ ...header, transitType: e.target.value })}
          >
            {TRANSIT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t === 'DIRECT' ? 'Direct' : 'Indirect'}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="adviseLeg" label={isAir ? '1st leg flight' : '1st leg vessel'}>
          {isAir ? (
            <Input
              id="adviseLeg"
              value={header.firstFlightNo}
              disabled={!editable}
              onChange={(e) => setHeader({ ...header, firstFlightNo: e.target.value })}
            />
          ) : (
            <Select
              id="adviseLeg"
              value={header.firstVesselId}
              disabled={!editable}
              onChange={(e) => setHeader({ ...header, firstVesselId: e.target.value })}
            >
              <option value="">
                {source?.firstVesselName ?? 'No vessel on the approved schedule'}
              </option>
              {vessels.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {!isAir && (
          <Field id="adviseVoyageNo" label="Voyage no">
            <Input
              value={header.voyageNo}
              disabled={!editable}
              onChange={(e) => setHeader({ ...header, voyageNo: e.target.value })}
            />
          </Field>
        )}
        <Field id="advisePol" label={isAir ? 'AOL' : 'POL'}>
          <Input id="advisePol" value={source?.polName ?? ''} readOnly disabled />
        </Field>
        <Field id="advisePod" label={isAir ? 'AOD' : 'POD'}>
          <Input id="advisePod" value={source?.podName ?? ''} readOnly disabled />
        </Field>
        <Field id="adviseEtd" label={isAir ? 'Departure date & time' : 'ETD'}>
          <Input
            type="datetime-local"
            value={header.etd}
            disabled={!editable}
            onChange={(e) => setHeader({ ...header, etd: e.target.value })}
          />
        </Field>
        <Field id="adviseEta" label={isAir ? 'Arrival date & time' : 'ETA'}>
          <Input
            type="datetime-local"
            value={header.eta}
            disabled={!editable}
            onChange={(e) => setHeader({ ...header, eta: e.target.value })}
          />
        </Field>
        {isAir && (
          <Field
            id="adviseStuffingDate"
            label="Stuffing date"
            hint="Air has no container load plan to read this from, so it is typed here."
          >
            <Input
              type="date"
              value={header.stuffingDate}
              disabled={!editable}
              onChange={(e) => setHeader({ ...header, stuffingDate: e.target.value })}
            />
          </Field>
        )}
        <Field
          id="adviseMblNo"
          label={isAir ? 'MAWB no' : 'MBL no'}
          hint="Typed — it comes from the carrier."
        >
          <Input
            id="adviseMblNo"
            value={header.mblNo}
            disabled={!numbersEditable}
            onChange={(e) => setHeader({ ...header, mblNo: e.target.value })}
          />
        </Field>
        {isInbound && (
          <Field
            id="adviseAgentHblNo"
            label={isAir ? 'Agent HAWB no' : 'Agent HBL no'}
            hint="Typed — the overseas agent's house bill. The import's BL carries it, and BB Report prints it."
          >
            <Input
              id="adviseAgentHblNo"
              value={header.agentHblNo}
              disabled={!numbersEditable}
              onChange={(e) => setHeader({ ...header, agentHblNo: e.target.value })}
            />
          </Field>
        )}
      </div>

      {/* CR-005: the bookings that share this EFR, and how each one stands. */}
      {source !== null && (
        <AdviseGroupPanel
          group={source.group}
          mode={panelMode}
          ticked={ticked}
          onToggle={(id) => void toggle(id)}
          canAdd={can('DOCUMENTATION.SHIPMENT_ADVISE.BUILD')}
          onAdd={(id) => {
            if (advise === null) return;
            const code = source.group.bookings.find((b) => b.shipmentId === id)?.bookingNo ?? 'Booking';
            addBooking(advise.id, id, `${code} added to ${advise.code}`);
          }}
          pending={isPending}
        />
      )}

      {/*
        Row 17's grid, pulled and shown as it came. Sea opens on the container
        the cartons went into (air has none, §3.7); the bill numbers close each
        row, after the EFR — the same order the printed advise uses.
      */}
      <div className="overflow-x-auto rounded-manifest border border-line">
        {/* Never wrapped: a container or PO number broken at its hyphen reads as two. */}
        <table className="w-full whitespace-nowrap border-collapse text-cell">
          <thead>
            <tr className="bg-module-soft text-left label-manifest">
              {!isAir && (
                <>
                  <th className="px-3 py-2">Container no</th>
                  <th className="px-3 py-2">Seal no</th>
                  <th className="px-3 py-2">Size</th>
                </>
              )}
              {showBooking && <th className="px-3 py-2">Booking</th>}
              <th className="px-3 py-2">PO</th>
              <th className="px-3 py-2">Item</th>
              <th className="px-3 py-2">SKU</th>
              <th className="px-3 py-2 text-right">CTN</th>
              <th className="px-3 py-2 text-right">PCS</th>
              <th className="px-3 py-2 text-right">N.WT</th>
              <th className="px-3 py-2 text-right">G.WT</th>
              <th className="px-3 py-2 text-right">CBM</th>
              {isAir && <th className="px-3 py-2 text-right">Chargeable</th>}
              <th className="px-3 py-2">Cargo rcvd</th>
              <th className="px-3 py-2">Stuffed</th>
              <th className="px-3 py-2">EFR</th>
              <th className="px-3 py-2">{isAir ? 'HAWB no' : 'House BL no'}</th>
              <th className="px-3 py-2">{isAir ? 'MAWB no' : 'MBL no'}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.id} className="border-t border-line">
                {!isAir && (
                  <>
                    <td className="px-3 py-2 font-mono tabular-nums">
                      {line.containerNo ?? line.clpCode ?? '—'}
                    </td>
                    <td className="px-3 py-2 font-mono tabular-nums">{line.sealNo ?? '—'}</td>
                    <td className="px-3 py-2 font-mono tabular-nums">
                      {line.containerSize ?? '—'}
                    </td>
                  </>
                )}
                {showBooking && (
                  <td className="px-3 py-2 font-mono tabular-nums text-hull">{line.bookingNo}</td>
                )}
                <td className="px-3 py-2 font-mono tabular-nums">{line.poNo}</td>
                <td className="px-3 py-2">{line.itemCode}</td>
                <td className="px-3 py-2">{line.sku ?? '—'}</td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">{line.ctnQty}</td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {line.pcsQty ?? '—'}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {line.netWeightKg ?? '—'}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {line.grossWeightKg ?? '—'}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {line.volumeCbm ?? '—'}
                </td>
                {isAir && (
                  <td className="px-3 py-2 text-right font-mono tabular-nums">
                    {line.chargeableWtKg ?? '—'}
                  </td>
                )}
                <td className="px-3 py-2 font-mono tabular-nums">
                  {line.cargoReceiptDate ?? '—'}
                </td>
                <td className="px-3 py-2 font-mono tabular-nums">{line.stuffingDate ?? '—'}</td>
                <td className="px-3 py-2 font-mono tabular-nums">{line.efrNo ?? '—'}</td>
                {/* The House BL is allocated when the advise is saved. */}
                <td className="px-3 py-2 font-mono tabular-nums">{advise?.houseBlNo ?? '—'}</td>
                <td className="px-3 py-2 font-mono tabular-nums">
                  {header.mblNo === '' ? '—' : header.mblNo}
                </td>
              </tr>
            ))}
            {/* Row 21 — the totals line, as the client drew it. */}
            {totals !== undefined && (
              <tr className="border-t-2 border-line bg-paper font-semibold">
                {!isAir && <td className="px-3 py-2" colSpan={3} />}
                {showBooking && (
                  <td className="px-3 py-2">{bookingNos.length} bookings</td>
                )}
                <td className="px-3 py-2">{totals.poCount} PO</td>
                <td className="px-3 py-2" />
                <td className="px-3 py-2" />
                <td className="px-3 py-2 text-right font-mono tabular-nums">{totals.ctnQty}</td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {totals.pcsQty ?? '—'}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {totals.netWeightKg ?? '—'}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {totals.grossWeightKg ?? '—'}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {totals.volumeCbm ?? '—'}
                </td>
                {isAir && (
                  <td className="px-3 py-2 text-right font-mono tabular-nums">
                    {totals.chargeableWtKg ?? '—'}
                  </td>
                )}
                <td className="px-3 py-2" colSpan={5} />
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap gap-2">
        {advise === null && can('DOCUMENTATION.SHIPMENT_ADVISE.CREATE') && (
          <Button
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(
                    `/api/tenant/documentation/bookings/${booking.id}/advise`,
                    { method: 'POST', body: { ...headerBody(), shipmentIds: ticked } },
                  ),
                'Shipment advise saved',
              );
            }}
          >
            Save
          </Button>
        )}
        {advise !== null && editable && can('DOCUMENTATION.SHIPMENT_ADVISE.EDIT') && (
          <Button
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(`/api/tenant/documentation/shipment-advise/${advise.id}`, {
                    method: 'PATCH',
                    body: headerBody(),
                  }),
                'Saved',
              );
            }}
          >
            Save changes
          </Button>
        )}
        {advise?.status === 'SENT' && can('DOCUMENTATION.SHIPMENT_ADVISE.EDIT') && (
          <Button
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(`/api/tenant/documentation/shipment-advise/${advise.id}/bill-numbers`, {
                    method: 'PATCH',
                    body: {
                      mblNo: header.mblNo === '' ? null : header.mblNo,
                      ...(isInbound ? { agentHblNo: header.agentHblNo === '' ? null : header.agentHblNo } : {}),
                    },
                  }),
                'Bill numbers saved',
              );
            }}
          >
            Save bill numbers
          </Button>
        )}
        {advise !== null && editable && can('DOCUMENTATION.SHIPMENT_ADVISE.BUILD') && (
          <Button
            variant="secondary"
            disabled={isPending}
            onClick={() => {
              void run(
                () =>
                  authorizedRequest(
                    `/api/tenant/documentation/shipment-advise/${advise.id}/build`,
                    { method: 'POST', body: {} },
                  ),
                'PO grid rebuilt from the load plan',
              );
            }}
          >
            Re-pull PO grid
          </Button>
        )}
        {advise !== null && editable && can('DOCUMENTATION.SHIPMENT_ADVISE.SEND') && (
          <Button variant="secondary" disabled={isPending} onClick={() => setSendOpen(true)}>
            Save &amp; Send
          </Button>
        )}
        {/*
          B26's third button. Behind the same auth as everything else, so it
          cannot be a bare href — the token has to travel with the request, and
          the blob it hands back is what the new tab opens.
        */}
        {advise !== null && can('DOCUMENTATION.SHIPMENT_ADVISE.EXPORT_PDF') && (
          <Button
            variant="secondary"
            disabled={isPending}
            onClick={() => {
              void (async () => {
                try {
                  const url = await authorizedObjectUrl(
                    `/api/tenant/documentation/shipment-advise/${advise.id}/pdf`,
                  );
                  window.open(url, '_blank', 'noopener');
                } catch (e) {
                  setError(e instanceof ApiError ? e.message : 'Could not open the advise.');
                }
              })();
            }}
          >
            Download &amp; Print
          </Button>
        )}
        {advise !== null &&
          advise.status !== 'CANCELLED' &&
          can('DOCUMENTATION.SHIPMENT_ADVISE.CANCEL') && (
            <Button variant="destructive" disabled={isPending} onClick={() => setCancelOpen(true)}>
              Cancel advise
            </Button>
          )}
      </div>

      {advise?.status === 'SENT' && (
        <p className="text-cell text-steel">
          Sent {advise.sentAt?.slice(0, 10)} by {advise.sentByName ?? 'the system'}. Only its bill
          numbers can still change; for anything else, cancel it and issue another.
        </p>
      )}

      <Modal open={sendOpen} onOpenChange={setSendOpen} title="Send the shipment advise">
        <div className="flex flex-col gap-4">
          <Field id="sendTo" label="To" hint="The customer's contacts, comma separated." required>
            <Input id="sendTo" value={sendTo} onChange={(e) => setSendTo(e.target.value)} />
          </Field>
          <Field id="sendNote" label="Note" hint="Added to the letter. Optional.">
            <Input id="sendNote" value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <p className="text-cell text-steel">
            Subject: Shipment Advise of Booking no : {bookingNos.join(', ')}
          </p>
          {/* CR-005 rule 7: after sending, the group is closed. */}
          {waiting.length > 0 && (
            <p
              role="status"
              className="rounded-manifest border border-signal/40 bg-signal/5 px-3 py-2 text-cell text-hull"
            >
              {waiting.map((b) => b.bookingNo).join(', ')}{' '}
              {waiting.length === 1 ? 'shares' : 'share'} EFR {source?.group.efrNo} but{' '}
              {waiting.length === 1 ? 'is' : 'are'} not on this advise. Send now, and adding{' '}
              {waiting.length === 1 ? 'it' : 'them'} later means cancelling and reissuing the
              advise with a new {isAir ? 'HAWB' : 'House BL'} number.
            </p>
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setSendOpen(false)} className="max-sm:w-full">
              Back
            </Button>
            <Button
              className="max-sm:w-full"
              disabled={isPending || sendTo.trim() === '' || advise === null}
              onClick={() => {
                if (advise === null) return;
                void run(
                  () =>
                    authorizedRequest(
                      `/api/tenant/documentation/shipment-advise/${advise.id}/send`,
                      {
                        method: 'POST',
                        body: {
                          to: sendTo
                            .split(',')
                            .map((e) => e.trim())
                            .filter((e) => e !== '')
                            .map((email) => ({ email })),
                          note: note === '' ? null : note,
                        },
                      },
                    ),
                  'Shipment advise sent',
                );
              }}
            >
              {isPending ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={cancelOpen} onOpenChange={setCancelOpen} title="Cancel this shipment advise?">
        <div className="flex flex-col gap-4">
          <p className="text-body text-steel">
            The House BL number stays on the cancelled advise forever. A number the customer has
            already seen is never given to another shipment.
          </p>
          {showBooking && (
            <p className="text-body text-steel">
              It covers{' '}
              <span className="font-mono tabular-nums text-hull">{bookingNos.join(', ')}</span>.
              Cancelling frees every one of them to be advised again.
            </p>
          )}
          <Field id="adviseCancelReason" label="Reason" required>
            <Input
              id="adviseCancelReason"
              autoFocus
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Wrong vessel on the advise"
            />
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={() => setCancelOpen(false)} className="max-sm:w-full">
              Keep it
            </Button>
            <Button
              variant="destructive"
              className="max-sm:w-full"
              disabled={isPending || cancelReason.trim() === '' || advise === null}
              onClick={() => {
                if (advise === null) return;
                void run(
                  () =>
                    authorizedRequest(
                      `/api/tenant/documentation/shipment-advise/${advise.id}/cancel`,
                      { method: 'POST', body: { reason: cancelReason.trim() } },
                    ),
                  'Advise cancelled',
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
