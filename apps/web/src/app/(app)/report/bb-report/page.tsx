'use client';

import type { BbAmountDto, BbPaymentRowDto, BbReportDto, BbRowDto } from '@ff/shared';
import { AlertTriangle } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/field';
import { PageHeader } from '@/components/ui/form-layout';
import { TabPanel, Tabs } from '@/components/ui/tabs';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';
import { cn } from '@/lib/utils';

/**
 * Report → BB Report: the Bangladesh Bank monthly return, Appendix 5 forms 97,
 * 98 and 99, laid out as the client's workbook (docs/Month of Oct 2026.xlsx).
 * Every figure is the server's (lib/bb-report.ts); the export is the same
 * figures on the client's three sheets.
 *
 * A column the product does not record shows a dash here and prints empty on
 * the export, for the accounts officer to fill in before signing.
 */

const FEATURE = 'REPORT.BB_REPORT';
const SIGN_OFF_KEY = 'ff.bb-report.sign-off';
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type FormId = '97' | '98' | '99';

interface SignOff {
  licenceNo: string;
  ainNo: string;
  signatoryName: string;
  designation: string;
  signedOn: string;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** The return is filed for the month just gone, so that is where the screen opens. */
function lastMonth(): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

function monthRange(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(y, m, 0).getDate();
  return { from: `${month}-01`, to: `${month}-${pad(last)}` };
}

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** "2026-10-22" → "22-Oct-2026". */
function day(iso: string | null): string {
  if (iso === null) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}-${SHORT[Number(m) - 1]}-${y}`;
}

function money(value: string | number): string {
  return Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fc(amounts: readonly BbAmountDto[]): string {
  return amounts.length === 0 ? '—' : amounts.map((a) => `${a.currencyCode} ${money(a.amount)}`).join(' + ');
}

function taka(amount: string | null): string {
  return amount === null ? '—' : money(amount);
}

const text = (value: string | null): string => (value === null || value === '' ? '—' : value);

interface Column<T> {
  label: string;
  numeric?: boolean;
  /** Codes, numbers and dates are mono (§12). */
  mono?: boolean;
  /** Nothing in the product records it yet (CLAUDE.md §11). */
  notRecorded?: boolean;
  cell: (row: T, index: number) => ReactNode;
}

function identityColumns<T extends BbRowDto>(place: string, ref: string, refRecorded: boolean): Column<T>[] {
  return [
    { label: 'SL No', numeric: true, mono: true, cell: (_, i) => i + 1 },
    { label: 'Counterpart freight forwarder', cell: (r) => text(r.counterpart) },
    { label: 'MBL No', mono: true, cell: (r) => text(r.mblNo) },
    { label: 'MBL Date', mono: true, cell: (r) => day(r.mblDate) },
    { label: 'HBL No', mono: true, cell: (r) => text(r.hblNo) },
    { label: 'HBL Date', mono: true, cell: (r) => day(r.hblDate) },
    { label: place, cell: (r) => text(r.place) },
    { label: ref, mono: true, notRecorded: !refRecorded, cell: (r) => text(r.refNo) },
    { label: 'Date', mono: true, notRecorded: !refRecorded, cell: (r) => day(r.refDate) },
    { label: 'Booking', mono: true, cell: (r) => r.bookingNos.join(', ') },
  ];
}

const blank = <T,>(label: string): Column<T> => ({ label, numeric: true, notRecorded: true, cell: () => '—' });

function StatementTable<T extends { key: string }>({
  columns,
  rows,
  empty,
  footer,
}: {
  columns: readonly Column<T>[];
  rows: readonly T[];
  empty: string;
  footer?: ReactNode;
}) {
  return (
    <div className="overflow-x-auto rounded-card border border-line bg-surface shadow-manifest">
      <table className="w-full border-collapse text-cell">
        <thead>
          <tr className="border-b border-line bg-module-soft">
            {columns.map((c) => (
              <th
                key={c.label}
                scope="col"
                className={cn('label-manifest whitespace-nowrap px-3 py-2', c.numeric === true ? 'text-right' : 'text-left')}
              >
                {c.label}
                {c.notRecorded === true && (
                  <span className="ml-1 font-normal normal-case tracking-normal text-steel" title="Not recorded in the product yet">
                    *
                  </span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className="px-3 py-6 text-center text-body text-steel">
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row, i) => (
              <tr key={row.key} className="border-b border-line last:border-b-0 hover:bg-row-hover">
                {columns.map((c) => (
                  <td
                    key={c.label}
                    className={cn(
                      'whitespace-nowrap px-3 py-2 text-hull',
                      c.numeric === true && 'text-right',
                      (c.mono === true || c.numeric === true) && 'font-mono tabular-nums',
                    )}
                  >
                    {c.cell(row, i)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
        {footer}
      </table>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-section text-hull">{title}</h2>
      {children}
    </section>
  );
}

function TotalRow({ label, span, value }: { label: string; span: number; value: string }) {
  return (
    <tr className="border-t border-line bg-paper font-semibold">
      <td colSpan={span} className="px-3 py-2 text-hull">
        {label}
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right font-mono tabular-nums text-hull">{value}</td>
    </tr>
  );
}

function Appex97({ report }: { report: BbReportDto }) {
  const columns: Column<BbRowDto>[] = [
    ...identityColumns<BbRowDto>('Destination', 'EXP No', true),
    { label: 'Paid to carriers (Taka)', numeric: true, cell: (r) => taka(r.carrierBase) },
    blank('Receivable from agent (FC)'),
    { label: 'Profit share payable to agent (FC)', numeric: true, cell: (r) => fc(r.agentFc) },
    blank('Net receivable (FC)'),
  ];
  return (
    <div className="flex flex-col gap-5">
      <Section title="Part A — earlier months with receivables outstanding">
        <StatementTable
          columns={columns}
          rows={[]}
          empty="What overseas agents owe us is not recorded yet, so this part prints empty."
        />
      </Section>
      <Section title="Part B — shipments sent during the period">
        <StatementTable
          columns={columns}
          rows={report.appex97.shipments}
          empty="No collect house bill has its ETD in this period."
        />
      </Section>
      <Section title="2. Payments repatriated during the period">
        <StatementTable
          columns={[
            ...identityColumns<BbRowDto>('Destination', 'EXP No', true),
            blank('Amount repatriated (FC)'),
            blank('Encashment certificate ref.'),
            blank('Date of issue'),
          ]}
          rows={[]}
          empty="Money received from overseas agents is not recorded against shipments yet, so this part prints empty."
        />
      </Section>
    </div>
  );
}

function Appex98({ report }: { report: BbReportDto }) {
  const line = (net: (r: BbRowDto) => readonly BbAmountDto[]): Column<BbRowDto>[] => [
    ...identityColumns<BbRowDto>('Country of shipment', 'LCAF No', false),
    { label: 'From importer (FC)', numeric: true, cell: (r) => fc(r.customerFc) },
    { label: 'From importer (Taka)', numeric: true, cell: (r) => taka(r.customerBase) },
    { label: 'Payable to agent (FC)', numeric: true, cell: (r) => fc(r.agentFc) },
    blank('Profit share receivable (FC)'),
    { label: 'Net payable (FC)', numeric: true, cell: (r) => fc(net(r)) },
  ];
  const payments: Column<BbPaymentRowDto>[] = [
    ...identityColumns<BbPaymentRowDto>('Country of shipment', 'LCAF No', false),
    { label: 'From importer (FC)', numeric: true, cell: (r) => fc(r.customerFc) },
    { label: 'From importer (Taka)', numeric: true, cell: (r) => taka(r.customerBase) },
    { label: 'Paid to agent (FC)', numeric: true, cell: (r) => fc([r.paidFc]) },
    { label: 'Date of remittance', mono: true, cell: (r) => day(r.paidOn) },
    { label: 'Still payable (FC)', numeric: true, cell: (r) => fc(r.agentOutstandingFc) },
  ];
  return (
    <div className="flex flex-col gap-5">
      <Section title="Part A — earlier months with payables outstanding">
        <StatementTable
          columns={line((r) => r.agentOutstandingFc)}
          rows={report.appex98.outstanding}
          empty="Nothing is still owed to an agent on an earlier inbound collect booking."
        />
      </Section>
      <Section title="Part B — shipments received during the period">
        <StatementTable
          columns={line((r) => r.agentFc)}
          rows={report.appex98.shipments}
          empty="No advised inbound collect booking has its ETD in this period."
        />
      </Section>
      <Section title="2. Payments made during the period">
        <StatementTable columns={payments} rows={report.appex98.payments} empty="No payments to agents on inbound collect bookings in this period." />
      </Section>
    </div>
  );
}

function Appex99({ report }: { report: BbReportDto }) {
  const data = report.appex99;
  const outbound: Column<BbRowDto>[] = [
    ...identityColumns<BbRowDto>('Country of destination', 'EXP No', true),
    { label: 'To carriers (Taka)', numeric: true, cell: (r) => taka(r.carrierBase) },
    { label: 'Payable to agent (FC)', numeric: true, cell: (r) => fc(r.agentFc) },
  ];
  const inbound: Column<BbRowDto>[] = [
    ...identityColumns<BbRowDto>('Country of shipment', 'LCAF No', false),
    { label: 'To carriers (FC)', numeric: true, cell: (r) => fc(r.carrierFc) },
    blank('Receivable from agent (FC)'),
  ];
  const span = outbound.length - 1;
  return (
    <div className="flex flex-col gap-5">
      <Section title="1. Outbound shipments, prepaid">
        <StatementTable
          columns={outbound}
          rows={data.outbound}
          empty="No prepaid house bill has its ETD in this period."
          footer={
            <tfoot>
              <TotalRow label="Total" span={span} value={fc(data.outboundTotal)} />
              <TotalRow label="Add: opening balance" span={span} value={fc(data.openingBalance)} />
              <TotalRow label="Amount payable" span={span} value={fc(data.amountPayable)} />
            </tfoot>
          }
        />
      </Section>
      <Section title="2. Inbound shipments, prepaid">
        <StatementTable columns={inbound} rows={data.inbound} empty="No advised inbound prepaid booking has its ETD in this period." />
      </Section>
      <div className="flex flex-wrap gap-x-6 gap-y-1 rounded-card border border-line bg-surface px-4 py-3 text-body shadow-manifest">
        <span>
          <span className="label-manifest mr-2">Balance receivable / payable</span>
          <span className="font-mono tabular-nums">{fc(data.amountPayable)}</span>
        </span>
        <span>
          <span className="label-manifest mr-2">Remitted in the period</span>
          <span className="font-mono tabular-nums">{fc(data.remitted)}</span>
        </span>
      </div>
    </div>
  );
}

function loadSignOff(name: string | null): SignOff {
  const fallback: SignOff = { licenceNo: '', ainNo: '', signatoryName: name ?? '', designation: '', signedOn: today() };
  try {
    const saved = window.localStorage.getItem(SIGN_OFF_KEY);
    if (saved === null) return fallback;
    const parsed = JSON.parse(saved) as Partial<SignOff>;
    // The date is today's on every visit; the rest is what was typed last time.
    return { ...fallback, ...parsed, signedOn: today() };
  } catch {
    return fallback;
  }
}

export default function BbReportPage() {
  const { authorizedRequest, authorizedDownload, can, user } = useSession();
  const [month, setMonth] = useState(lastMonth());
  const [range, setRange] = useState(() => monthRange(lastMonth()));
  const [report, setReport] = useState<BbReportDto | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [form, setForm] = useState<FormId>('97');
  const [signOff, setSignOff] = useState<SignOff | null>(null);

  const canExport = can(`${FEATURE}.EXPORT`);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(range.from) && /^\d{4}-\d{2}-\d{2}$/.test(range.to) && range.from <= range.to;
  const query = `from=${range.from}&to=${range.to}`;

  useEffect(() => {
    setSignOff(loadSignOff(user?.name ?? null));
  }, [user?.name]);

  useEffect(() => {
    if (!valid) return;
    let live = true;
    setPending(true);
    authorizedRequest<BbReportDto>(`/api/tenant/report/bb-report?${query}`)
      .then((data) => {
        if (!live) return;
        setReport(data);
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
  }, [authorizedRequest, query, valid]);

  function chooseMonth(value: string): void {
    setMonth(value);
    if (/^\d{4}-\d{2}$/.test(value)) setRange(monthRange(value));
  }

  function editSignOff(patch: Partial<SignOff>): void {
    setSignOff((current) => {
      const next = { ...(current ?? loadSignOff(user?.name ?? null)), ...patch };
      const { signedOn: _date, ...kept } = next;
      window.localStorage.setItem(SIGN_OFF_KEY, JSON.stringify(kept));
      return next;
    });
  }

  async function exportIt(): Promise<void> {
    setExporting(true);
    const params = new URLSearchParams({ from: range.from, to: range.to });
    if (signOff !== null) {
      for (const [key, value] of Object.entries(signOff)) if (value.trim() !== '') params.set(key, value.trim());
    }
    try {
      await authorizedDownload(`/api/tenant/report/bb-report/export?${params.toString()}`, `bb-report-${range.from}-to-${range.to}.xlsx`);
      toast.success('Exported');
    } catch {
      toast.error('Could not export the report.');
    } finally {
      setExporting(false);
    }
  }

  const tabs = useMemo(
    () =>
      report === null
        ? []
        : [
            { id: '97' as const, label: 'Appex 97 · Outbound collect', count: report.appex97.shipments.length },
            {
              id: '98' as const,
              label: 'Appex 98 · Inbound collect',
              count: report.appex98.shipments.length + report.appex98.outstanding.length,
            },
            { id: '99' as const, label: 'Appex 99 · Prepaid', count: report.appex99.outbound.length + report.appex99.inbound.length },
          ],
    [report],
  );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="BB Report"
        description="The Bangladesh Bank monthly return: Appendix 5, forms 97, 98 and 99."
        action={
          canExport ? (
            <Button variant="secondary" onClick={() => void exportIt()} disabled={exporting || report === null || !valid}>
              {exporting ? 'Exporting…' : 'Export to Excel'}
            </Button>
          ) : undefined
        }
      />

      <div className="grid grid-cols-2 items-end gap-3 sm:flex sm:flex-wrap">
        <div className="col-span-2 flex flex-col gap-1 sm:w-48">
          <label htmlFor="bb-month" className="label-field">
            Month
          </label>
          <Input id="bb-month" type="month" numeric value={month} onChange={(e) => chooseMonth(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1 sm:w-44">
          <label htmlFor="bb-from" className="label-field">
            From
          </label>
          <Input
            id="bb-from"
            type="date"
            numeric
            value={range.from}
            onChange={(e) => {
              setMonth('');
              setRange((r) => ({ ...r, from: e.target.value }));
            }}
          />
        </div>
        <div className="flex flex-col gap-1 sm:w-44">
          <label htmlFor="bb-to" className="label-field">
            To
          </label>
          <Input
            id="bb-to"
            type="date"
            numeric
            value={range.to}
            onChange={(e) => {
              setMonth('');
              setRange((r) => ({ ...r, to: e.target.value }));
            }}
          />
        </div>
      </div>
      {!valid && (
        <p role="alert" className="text-cell text-alert">
          Choose a From date on or before the To date.
        </p>
      )}

      {canExport && signOff !== null && (
        <details className="rounded-card border border-line bg-surface px-4 py-3 shadow-manifest">
          <summary className="cursor-pointer text-body text-hull">Sign-off printed on the export</summary>
          <p className="mt-1 text-cell text-steel">
            Printed on every form. Kept on this device only, for next month; the date is today unless you change it.
          </p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {(
              [
                ['licenceNo', 'Licence No.'],
                ['ainNo', 'AIN No.'],
                ['signatoryName', 'Designated official'],
                ['designation', 'Designation'],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="flex flex-col gap-1">
                <label htmlFor={`bb-${key}`} className="label-field">
                  {label}
                </label>
                <Input id={`bb-${key}`} maxLength={120} value={signOff[key]} onChange={(e) => editSignOff({ [key]: e.target.value })} />
              </div>
            ))}
            <div className="flex flex-col gap-1">
              <label htmlFor="bb-signedOn" className="label-field">
                Date signed
              </label>
              <Input id="bb-signedOn" type="date" numeric value={signOff.signedOn} onChange={(e) => editSignOff({ signedOn: e.target.value })} />
            </div>
          </div>
        </details>
      )}

      {error !== null && (
        <p role="alert" className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert">
          {error}
        </p>
      )}

      {report !== null && report.unclassified.length > 0 && (
        <div role="status" className="flex gap-3 rounded-card border border-signal/30 bg-signal/5 px-4 py-3 text-body text-hull">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-signal" />
          <div className="min-w-0">
            <p className="font-medium text-signal-ink">
              {report.unclassified.length === 1 ? '1 booking is' : `${report.unclassified.length} bookings are`} on no form:
              there is no Terms of Shipment, so it is neither prepaid nor collect. Set the TOS on the booking, then reload.
            </p>
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-cell tabular-nums">
              {report.unclassified.map((u) => (
                <li key={`${u.direction}-${u.bookingNos.join()}`}>
                  {u.bookingNos.join(', ')}
                  {u.hblNo !== null && ` · ${u.hblNo}`}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {report !== null && report.notIssued.length > 0 && (
        <div role="status" className="flex gap-3 rounded-card border border-signal/30 bg-signal/5 px-4 py-3 text-body text-hull">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-signal" />
          <div className="min-w-0">
            <p className="font-medium text-signal-ink">
              {report.notIssued.length === 1
                ? '1 outbound bill was advised in this period but is not issued yet, so it is on no form.'
                : `${report.notIssued.length} outbound bills were advised in this period but are not issued yet, so they are on no form.`}{' '}
              Issue {report.notIssued.length === 1 ? 'it' : 'them'} on BL Print, then reload.
            </p>
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-cell tabular-nums">
              {report.notIssued.map((n) => (
                <li key={n.hblNo}>
                  {n.bookingNos.join(', ')} · {n.hblNo} · ETD {day(n.etd === '' ? null : n.etd)}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {report !== null && (
        <div className={cn('flex flex-col gap-4', pending && 'opacity-60')}>
          <div className="flex flex-wrap gap-x-6 gap-y-1 rounded-card border border-line bg-surface px-4 py-3 text-body shadow-manifest">
            <span>
              <span className="label-manifest mr-2">Period</span>
              <span className="font-mono tabular-nums">
                {day(report.from)} to {day(report.to)}
              </span>
            </span>
            <span>
              <span className="label-manifest mr-2">Forwarder</span>
              {report.companyName}
            </span>
            <span>
              <span className="label-manifest mr-2">Base</span>
              <span className="font-mono">{report.baseCurrencyCode}</span>
            </span>
          </div>

          <Tabs label="Forms" value={form} tabs={tabs} onChange={setForm} idBase="bb" />
          <TabPanel idBase="bb" id="97" selected={form === '97'}>
            <Appex97 report={report} />
          </TabPanel>
          <TabPanel idBase="bb" id="98" selected={form === '98'}>
            <Appex98 report={report} />
          </TabPanel>
          <TabPanel idBase="bb" id="99" selected={form === '99'}>
            <Appex99 report={report} />
          </TabPanel>

          <details className="rounded-card border border-line bg-surface px-4 py-3 text-body text-steel">
            <summary className="cursor-pointer text-hull">How these figures are made</summary>
            <ul className="mt-2 flex list-disc flex-col gap-1 pl-5">
              <li>
                Prepaid or collect is the booking&apos;s Terms of Shipment, as on the printed bill: EXW, FCA, FAS and FOB are
                collect (forms 97 and 98); every other term is prepaid (form 99).
              </li>
              <li>
                Outbound: one line per house bill issued on BL Print and not cancelled, its HBL dated by its Laden on Board
                date. A bill advised in the period but not issued yet is on no form, and is named above until it is. Inbound: one line per booking once its Shipment Advise is sent, without waiting for the arrival.
                Its HBL No is the Agent HBL no on the sent advise (the IGM Update HBL when that is blank), its MBL No is
                the advise&apos;s, and both are dated with the advise&apos;s ETD.
              </li>
              <li>
                A line is in the period when its ETD is: the Shipment Advise&apos;s ETD, or the booking&apos;s ETD when the
                advise has none. A line with no ETD on record goes by its Laden on Board date (outbound) or its arrival
                confirmation (inbound). Lines are listed in ETD order.
              </li>
              <li>
                Money comes from the booking&apos;s issued debit invoices. Carrier cost blocks are the charges paid to
                airlines and shipping lines; agent cost blocks are what the overseas agent billed. Payments are posted
                Expense vouchers against an agent&apos;s block. EXP No and Date come from the freight certificate.
              </li>
              <li>
                The 99 opening balance is what was still owed to agents on earlier prepaid outbound bills on the day before
                the period starts. Amount payable is that plus this period&apos;s total.
              </li>
              <li>
                Columns marked * are not recorded anywhere in the product yet: LCAF No, money overseas agents owe us, and
                encashment certificates. They print empty on the export so you can fill them in.
              </li>
            </ul>
          </details>
        </div>
      )}

      {report === null && error === null && <p className="text-body text-steel">Loading…</p>}
    </div>
  );
}
