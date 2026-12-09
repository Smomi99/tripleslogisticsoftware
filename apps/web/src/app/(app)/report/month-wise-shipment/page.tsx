'use client';

import {
  type ContainerCountDto,
  DEFAULT_PAGE_SIZE,
  MOVEMENT_TYPE_LABEL,
  type MonthWiseShipmentDto,
  type MonthWiseShipmentRowDto,
  SHIPMENT_MODE_LABEL,
} from '@ff/shared';
import { AlertTriangle } from 'lucide-react';
import type { Route } from 'next';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { amount } from '@/components/accounts/format';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/field';
import { PageHeader } from '@/components/ui/form-layout';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';
import { cn } from '@/lib/utils';

/**
 * Report → Month-wise Shipment (owner request, 2026-12-09): every booking
 * whose Shipment Advise has been sent, in the month of its ETD. The whole month
 * comes back at once (lib/month-wise-shipment.ts), so the totals always cover
 * the month and the table pages and sorts here.
 */

const FEATURE = 'REPORT.MONTH_WISE_SHIPMENT';
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const pad = (n: number): string => String(n).padStart(2, '0');

function thisMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
}

/** "2026-12" → "December 2026". */
function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${LONG[m - 1]} ${y}`;
}

/** "2026-12-03" → "03-Dec-2026". */
function day(iso: string | null): string {
  if (iso === null || iso === '') return '—';
  const [y, m, d] = iso.split('-');
  return `${d}-${SHORT[Number(m) - 1]}-${y}`;
}

const containerText = (containers: readonly ContainerCountDto[]): string =>
  containers.length === 0 ? '—' : containers.map((c) => `${c.count} × ${c.sizeCode}`).join(', ');

type SortField = 'etd' | 'customer';

export default function MonthWiseShipmentPage() {
  const { authorizedRequest, authorizedDownload, can } = useSession();
  const router = useRouter();
  const [month, setMonth] = useState(thisMonth());
  const [report, setReport] = useState<MonthWiseShipmentDto | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<{ by: SortField; order: 'asc' | 'desc' }>({ by: 'etd', order: 'asc' });

  const canExport = can(`${FEATURE}.EXPORT`);
  const canOpenBooking = can('CUSTOMER_SERVICE.CARGO_BOOKING.VIEW');
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);

  useEffect(() => {
    if (!valid) return;
    let live = true;
    setPending(true);
    authorizedRequest<MonthWiseShipmentDto>(`/api/tenant/report/month-wise-shipment?month=${month}`)
      .then((data) => {
        if (!live) return;
        setReport(data);
        setPage(1);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (live) setError(caught instanceof ApiError ? caught.message : 'Could not load the report.');
      })
      .finally(() => {
        if (live) setPending(false);
      });
    return () => {
      live = false;
    };
  }, [authorizedRequest, month, valid]);

  const sorted = useMemo(() => {
    const rows = [...(report?.rows ?? [])];
    const direction = sort.order === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const primary =
        sort.by === 'customer' ? a.customerName.localeCompare(b.customerName) : a.etd.localeCompare(b.etd);
      return primary * direction || a.etd.localeCompare(b.etd) || a.bookingNo.localeCompare(b.bookingNo);
    });
    return rows;
  }, [report, sort]);
  const shown = sorted.slice((page - 1) * DEFAULT_PAGE_SIZE, page * DEFAULT_PAGE_SIZE);

  async function exportIt(): Promise<void> {
    setExporting(true);
    try {
      await authorizedDownload(
        `/api/tenant/report/month-wise-shipment/export?month=${month}`,
        `month-wise-shipment-${month}.xlsx`,
      );
      toast.success('Exported');
    } catch {
      toast.error('Could not export the report.');
    } finally {
      setExporting(false);
    }
  }

  const columns: DataTableColumn<MonthWiseShipmentRowDto>[] = [
    { id: 'etd', header: 'ETD', numeric: true, sortable: true, cell: (r) => day(r.etd) },
    { id: 'customer', header: 'Customer', sortable: true, cell: (r) => r.customerName },
    { id: 'mode', header: 'Mode', cell: (r) => SHIPMENT_MODE_LABEL[r.mode] },
    { id: 'movement', header: 'Movement', cell: (r) => MOVEMENT_TYPE_LABEL[r.movementType] },
    { id: 'pol', header: 'POL / AOL', cell: (r) => r.pol },
    { id: 'pod', header: 'POD / AOD', cell: (r) => r.pod },
    { id: 'carrier', header: 'Carrier', cell: (r) => r.carrier },
    { id: 'vessel', header: 'Vessel / Flight', cell: (r) => r.vesselOrFlight ?? '—' },
    { id: 'eta', header: 'ETA', numeric: true, cell: (r) => day(r.eta) },
    { id: 'hbl', header: 'HBL / HAWB No', numeric: true, cell: (r) => r.hblNo },
    { id: 'mbl', header: 'MBL / MAWB No', numeric: true, cell: (r) => r.mblNo ?? '—' },
    { id: 'containers', header: 'Containers', numeric: true, cell: (r) => containerText(r.containers) },
    { id: 'cartons', header: 'Cartons', numeric: true, align: 'right', cell: (r) => r.cartons.toLocaleString('en-US') },
    { id: 'gross', header: 'Gross Wt (KG)', numeric: true, align: 'right', cell: (r) => amount(r.grossWeightKg) },
    { id: 'cbm', header: 'Volume (CBM)', numeric: true, align: 'right', cell: (r) => amount(r.volumeCbm, 3) },
    {
      id: 'chargeable',
      header: 'Chargeable Wt (KG)',
      numeric: true,
      align: 'right',
      cell: (r) => amount(r.chargeableWeightKg),
    },
  ];

  const totals = report?.totals;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Month-wise Shipment"
        description="Every booking whose Shipment Advise has been sent, in the month of its ETD."
        action={
          canExport ? (
            <Button
              variant="secondary"
              className="max-sm:w-full"
              onClick={() => void exportIt()}
              disabled={exporting || report === null || pending}
            >
              {exporting ? 'Exporting…' : 'Export to Excel'}
            </Button>
          ) : undefined
        }
      />

      <div className="flex flex-col gap-1 sm:w-48">
        <label htmlFor="mws-month" className="label-field">
          Month (by ETD)
        </label>
        <Input id="mws-month" type="month" numeric value={month} onChange={(e) => setMonth(e.target.value)} />
      </div>
      {!valid && (
        <p role="alert" className="text-cell text-alert">
          Choose a month.
        </p>
      )}

      {error !== null && (
        <p role="alert" className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert">
          {error}
        </p>
      )}

      {report !== null && report.withoutEtd.length > 0 && (
        <div role="status" className="flex gap-3 rounded-card border border-signal/30 bg-signal/5 px-4 py-3 text-body text-hull">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-signal" />
          <div className="min-w-0">
            <p className="font-medium text-signal-ink">
              {report.withoutEtd.length === 1 ? '1 booking has' : `${report.withoutEtd.length} bookings have`} a sent
              advise but no ETD, on the advise or the booking, so {report.withoutEtd.length === 1 ? 'it is' : 'they are'} in
              no month. Set the booking&apos;s ETD to place {report.withoutEtd.length === 1 ? 'it' : 'them'}.
            </p>
            <p className="mt-1 font-mono text-cell tabular-nums">{report.withoutEtd.join(', ')}</p>
          </div>
        </div>
      )}

      {totals !== undefined && totals.shipments > 0 && (
        <div
          className={cn(
            'grid grid-cols-2 gap-x-6 gap-y-3 rounded-card border border-line bg-surface px-4 py-3 shadow-manifest sm:flex sm:flex-wrap',
            pending && 'opacity-60',
          )}
        >
          <Figure label="Shipments" value={totals.shipments.toLocaleString('en-US')} />
          {totals.byMode.map((m) => (
            <Figure key={m.mode} label={SHIPMENT_MODE_LABEL[m.mode]} value={m.count.toLocaleString('en-US')} />
          ))}
          {totals.byMovement.map((m) => (
            <Figure key={m.movementType} label={MOVEMENT_TYPE_LABEL[m.movementType]} value={m.count.toLocaleString('en-US')} />
          ))}
          {totals.containers.length > 0 && (
            <Figure
              label="FCL containers"
              value={`${containerText(totals.containers)} · ${Number(totals.teu).toLocaleString('en-US')} TEU`}
            />
          )}
          <Figure label="Cartons" value={totals.cartons.toLocaleString('en-US')} />
          <Figure label="Gross Wt (KG)" value={amount(totals.grossWeightKg)} />
          <Figure label="Volume (CBM)" value={amount(totals.volumeCbm, 3)} />
          {Number(totals.chargeableWeightKg) > 0 && (
            <Figure label="Chargeable Wt (KG)" value={amount(totals.chargeableWeightKg)} />
          )}
        </div>
      )}

      {report === null && error === null ? (
        <p className="text-body text-steel">Loading…</p>
      ) : (
        <DataTable
          columns={columns}
          rows={shown}
          getRowId={(r) => r.shipmentId}
          getCode={(r) => r.bookingNo}
          codeHeader="Booking No"
          {...(canOpenBooking
            ? { onCodeClick: (r: MonthWiseShipmentRowDto) => router.push(`/cs/shipment-booking/${r.shipmentId}` as Route) }
            : {})}
          total={sorted.length}
          page={page}
          limit={DEFAULT_PAGE_SIZE}
          sortBy={sort.by}
          sortOrder={sort.order}
          onSortChange={(by, order) => {
            setSort({ by: by === 'customer' ? 'customer' : 'etd', order });
            setPage(1);
          }}
          onPageChange={setPage}
          isPending={pending}
          empty={
            <EmptyState
              title={`No shipments in ${monthName(month)}`}
              description="A booking appears here once its Shipment Advise is sent, in the month of its ETD. Choose another month, or send the advises waiting on Shipment Advise."
            />
          }
        />
      )}
    </div>
  );
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <span className="label-manifest block">{label}</span>
      <span className="font-mono text-section tabular-nums text-hull">{value}</span>
    </div>
  );
}
