'use client';

import * as Dialog from '@radix-ui/react-dialog';
import {
  ASSISTANT_CONTACT_FEATURE,
  ASSISTANT_MY_DAY_TEAM_ONLY,
  ASSISTANT_QUESTION_MAX,
  ASSISTANT_TOPIC_INFO,
  type AssistantAnswerDto,
  assistantContactListPath,
  assistantContactPicsPath,
  type AssistantContactPlan,
  type AssistantInfoDto,
  assistantListPath,
  type AssistantListPlan,
  assistantMyDay,
  type AssistantMyDayItem,
  assistantPlanChips,
  type AssistantTopic,
  type AwaitingFreightInvRow,
  DEBIT_INVOICE_DISPLAY_STATUS_LABEL,
  type DebitInvoiceListRow,
  FEATURES,
  type FreightRateDto,
  INQUIRY_STATUS_LABEL,
  INQUIRY_STATUS_TONE,
  type InquiryDto,
  type InquiryStatus,
  inquiryTabOf,
  LEAD_FOLLOWUP_DUE_LABEL,
  type LeadFollowupDue,
  LEDGER_PARTY_LABEL,
  LEDGER_PARTY_TYPES,
  type LedgerPartyType,
  QUOTATION_STATUS_LABEL,
  QUOTATION_STATUS_TONE,
  type QuotationListItemDto,
  type ReceivablePayableRow,
  type SalesLeadDueDto,
  SHIPMENT_STATUS_LABEL,
  shipmentAction,
  type ShipmentListRow,
} from '@ff/shared';
import {
  ArrowRight,
  ArrowUp,
  CalendarCheck,
  ChevronRight,
  Loader2,
  Mail,
  Phone,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { amount, DISPLAY_STATUS_TONE, money } from '@/components/accounts/format';
import { BOOKING_STATUS_TONE } from '@/components/cs/booking-status';
import { MODULE_THEME } from '@/components/shell/module-theme';
import { Button } from '@/components/ui/button';
import { Status, type StatusTone } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';
import { PRICE_LIST_PATH, recordLink } from '@/lib/use-linked-search';
import { cn } from '@/lib/utils';

/*
 * The Assistant (owner request, 2026-12-05; packages/shared/src/assistant.ts).
 *
 * A question goes to the API, which asks the AI which list and which filters
 * it means. This panel then runs that search itself, on the list's own
 * endpoint with the person's own session — so it sees exactly what the
 * screen would show them, and the rows never go to the AI. Every sentence
 * here is written by this code from those rows; none comes from the model.
 *
 * Nothing is kept: the conversation lives in this component while the app is
 * open, and is gone on reload or Start over.
 *
 * My day needs no AI: a fixed set of those searches, counted. So the panel
 * opens without an AI key too, with My day alone.
 *
 * Three answers are shaped by what was asked rather than by the list: a record
 * asked for by its code opens as one card with its next step; "cheapest" ranks
 * the rates by one price; and a contact lookup shows the people at a company,
 * read from its own contact list.
 */

const PAGE = 10;

// ------------------------------------------------------------ one list each

/** The screen a list's search comes from, for "Open the list". */
function screenOf(plan: AssistantListPlan): Route {
  switch (plan.topic) {
    case 'QUOTATION':
      return '/cs/quotation';
    case 'INQUIRY':
      return '/sales/inquiry';
    case 'BOOKING':
      return plan.shipmentType === 'AIR' ? '/cs/shipment-booking-air' : '/cs/shipment-booking-sea';
    case 'RATE':
      return PRICE_LIST_PATH[plan.mode];
    case 'AWAITING_INVOICE':
      return '/accounts/awaiting-freight-inv';
    case 'DEBIT_INVOICE':
      return '/accounts/debit-invoice';
    case 'BALANCE':
      return '/accounts/receivable-payable';
    case 'LEAD_FOLLOWUP':
      return '/sales/sales-lead-followup';
  }
}

/** Each answer card wears the colour of the module its list belongs to (§12). */
function moduleSlugOf(topic: AssistantTopic): string | undefined {
  const module = FEATURES.find((f) => f.feature === ASSISTANT_TOPIC_INFO[topic].feature)?.module;
  return module === undefined ? undefined : MODULE_THEME[module].slug;
}

interface RowView {
  key: string;
  code: string;
  title: string;
  detail: string | null;
  figure: string | null;
  status: { label: string; tone: StatusTone } | null;
  /** What happens next, for the one-record card: the status's own next step. */
  next: string | null;
  href: Route;
}

/** Where an inquiry stands, as the Live Inquiry screen explains its statuses. */
const INQUIRY_NEXT: Partial<Record<InquiryStatus, string>> = {
  OPEN: 'Not worked on yet',
  RFQ_SENT: 'Sent to agents: waiting for their prices',
  PRICED: 'A rate covers it: ready to quote',
  QUOTED: 'Quoted: waiting for the customer',
};

function quotationNext(q: QuotationListItemDto): string | null {
  switch (q.status) {
    case 'DRAFT':
      return 'Not sent to the customer yet';
    case 'SENT':
      return 'Sent: waiting for the customer to accept or reject it';
    case 'ACCEPTED':
      return q.bookingCount === 0
        ? 'Accepted: no booking made from it yet'
        : `Accepted: ${q.bookingCount} booking${q.bookingCount === 1 ? '' : 's'} made from it`;
    default:
      return null;
  }
}

const lane = (pol: string | null, pod: string | null) =>
  pol === null && pod === null ? null : `${pol ?? '—'} → ${pod ?? '—'}`;
/** The parts that say something, joined; a list's "—" for nothing says nothing here. */
const joined = (...parts: (string | null | undefined)[]) => {
  const kept = parts.filter(
    (part): part is string => part !== null && part !== undefined && part.trim() !== '' && part !== '—',
  );
  return kept.length === 0 ? null : kept.join(' · ');
};

const DUE_TONE: Record<LeadFollowupDue, StatusTone> = {
  OVERDUE: 'overdue',
  TODAY: 'pending',
  UPCOMING: 'inactive',
  UNSCHEDULED: 'inactive',
};

/**
 * A rate's sell prices, as the Price List shows them. Asked for one size, the
 * price of that size alone — and said so when the rate has none for it.
 */
function ratePrices(rate: FreightRateDto, size: { id: string; name: string } | null): string | null {
  const lines = size === null ? rate.lines : rate.lines.filter((line) => line.tierId === size.id);
  if (lines.length === 0) return size === null ? null : `No ${size.name} price`;
  return lines.map((line) => `${line.tierLabel} ${money(rate.currencyCode, line.sellPrice)}`).join(' · ');
}

/**
 * A booking's next step: the Booking List's own Action button, in the client's
 * words (shipmentAction), or nothing once there is nothing left but to view it.
 */
function bookingNext(b: ShipmentListRow): string | null {
  const action = shipmentAction(b.status, b.shipmentType);
  return action.label === 'View' ? null : action.label;
}

/** A list's rows, as the panel shows them: code, who, where, and the one status that matters. */
function viewRows(plan: AssistantListPlan, data: unknown): RowView[] {
  switch (plan.topic) {
    case 'QUOTATION':
      return (data as QuotationListItemDto[]).map((q) => ({
        key: q.id,
        code: q.code,
        title: q.customerName,
        detail: joined(
          lane(q.polName, q.podName),
          q.requiredContainer,
          q.validityDate === null ? null : `Valid to ${q.validityDate}`,
        ),
        figure: q.totalCurrencyCode === null ? null : money(q.totalCurrencyCode, q.totalAmountUsd),
        status: {
          label: QUOTATION_STATUS_LABEL[q.status],
          tone: QUOTATION_STATUS_TONE[q.status],
        },
        next: quotationNext(q),
        href: `/cs/quotation/${q.id}` as Route,
      }));
    case 'INQUIRY':
      return (data as InquiryDto[]).map((i) => ({
        key: i.id,
        code: i.code,
        title: i.customerName,
        detail: joined(lane(i.polName, i.podName), i.inquiryDate, i.salesmanName),
        figure: null,
        status: i.isLapsed
          ? { label: 'Lapsed', tone: 'overdue' }
          : {
              label: INQUIRY_STATUS_LABEL[i.status],
              tone: INQUIRY_STATUS_TONE[i.status],
            },
        next: i.isLapsed ? 'Lapsed: no answer in time' : (INQUIRY_NEXT[i.status] ?? null),
        // No page of its own: its list, on its tab, with its View open. It may
        // be a colleague's, so the whole team's (the server decides whose).
        href: recordLink('/sales/inquiry', i.code, { tab: inquiryTabOf(i.status), scope: 'ALL' }),
      }));
    case 'BOOKING':
      return (data as ShipmentListRow[]).map((b) => ({
        key: b.id,
        code: b.code,
        title: b.customerName,
        detail: joined(
          lane(b.polName, b.podName),
          b.requiredContainer,
          b.etd === null ? null : `ETD ${b.etd}`,
          b.eta === null ? null : `ETA ${b.eta}`,
        ),
        figure: null,
        status: {
          label: SHIPMENT_STATUS_LABEL[b.status],
          tone: BOOKING_STATUS_TONE[b.status],
        },
        next: bookingNext(b),
        href: `/cs/shipment-booking/${b.id}` as Route,
      }));
    case 'RATE': {
      const { size } = plan;
      return (data as FreightRateDto[]).map((r) => ({
        key: r.id,
        code: r.code,
        title: r.carrierName,
        detail: joined(
          lane(r.polName, r.podName),
          r.route,
          r.transitDays === null ? null : `${r.transitDays} days`,
          `Valid to ${r.validTo}`,
        ),
        figure: ratePrices(r, size),
        status: r.isExpired
          ? { label: 'Expired', tone: 'overdue' }
          : r.expiringSoon
            ? { label: 'Ends soon', tone: 'pending' }
            : null,
        next: null,
        // No page of its own: its Price List row, with its local charges open.
        href: recordLink(PRICE_LIST_PATH[r.mode], r.code),
      }));
    }
    case 'AWAITING_INVOICE':
      return (data as AwaitingFreightInvRow[]).map((a) => ({
        key: a.shipmentId,
        code: a.bookingCode,
        title: a.customerName,
        detail: joined(lane(a.polName, a.podName), a.requiredContainer, SHIPMENT_STATUS_LABEL[a.bookingStatus]),
        figure:
          a.quotedAmount.length === 0 ? null : a.quotedAmount.map((q) => money(q.currencyCode, q.amount)).join(' + '),
        status:
          a.invoiceState === 'DRAFT'
            ? { label: `Draft ${a.invoiceCode ?? ''}`.trim(), tone: 'pending' }
            : { label: 'No invoice yet', tone: 'pending' },
        next: null,
        // Its row on the worklist, with its Make invoice or Edit button.
        href: recordLink('/accounts/awaiting-freight-inv', a.bookingCode),
      }));
    case 'DEBIT_INVOICE':
      return (data as DebitInvoiceListRow[]).map((d) => ({
        key: d.id,
        code: d.code,
        title: d.customerName,
        detail: joined(d.invoiceDate, d.bookingCode, lane(d.polName, d.podName)),
        figure:
          d.displayStatus === 'UNPAID' || d.displayStatus === 'PARTIAL'
            ? `Due ${money(d.currencyCode, d.outstandingAmount)} of ${money(d.currencyCode, d.totalAmount)}`
            : money(d.currencyCode, d.totalAmount),
        status: {
          label: DEBIT_INVOICE_DISPLAY_STATUS_LABEL[d.displayStatus],
          tone: DISPLAY_STATUS_TONE[d.displayStatus],
        },
        next:
          d.displayStatus === 'DRAFT'
            ? 'Not issued to the customer yet'
            : d.displayStatus === 'UNPAID'
              ? `Waiting for payment of ${money(d.currencyCode, d.outstandingAmount)}`
              : d.displayStatus === 'PARTIAL'
                ? `${money(d.currencyCode, d.outstandingAmount)} still to be paid`
                : null,
        href: `/accounts/debit-invoice/${d.id}` as Route,
      }));
    case 'BALANCE':
      return (data as ReceivablePayableRow[]).map((p) => ({
        key: `${p.partyType}:${p.partyId}`,
        code: p.partyCode,
        title: p.partyName,
        detail: null,
        // The screen's own columns, in the workspace's base currency.
        figure: joined(
          Number(p.receivableBase) === 0 ? null : `Receivable ${amount(p.receivableBase)}`,
          Number(p.payableBase) === 0 ? null : `Payable ${amount(p.payableBase)}`,
          Number(p.unbilledBase) === 0 ? null : `Unbilled ${amount(p.unbilledBase)}`,
        ),
        status: null,
        next: null,
        href: `/accounts/receivable-payable/${p.partyType}/${p.partyId}` as Route,
      }));
    case 'LEAD_FOLLOWUP':
      return (data as SalesLeadDueDto[]).map((l) => ({
        key: l.id,
        code: l.code,
        title: l.name,
        detail: joined(
          l.nextFollowupDate === null ? null : `Next follow-up ${l.nextFollowupDate}`,
          l.ownerName,
          l.lane,
        ),
        figure: null,
        status: {
          label: LEAD_FOLLOWUP_DUE_LABEL[l.due],
          tone: DUE_TONE[l.due],
        },
        next: null,
        href: `/sales/sales-lead/${l.id}/followup` as Route,
      }));
  }
}

// ------------------------------------------------------------- the answer

function SearchResult({
  plan,
  notes,
  onLeave,
}: {
  plan: AssistantListPlan;
  notes: string[];
  /** A row or the list was opened: the panel steps aside. */
  onLeave: () => void;
}) {
  const { authorizedList, can } = useSession();
  const info = ASSISTANT_TOPIC_INFO[plan.topic];
  const [rows, setRows] = useState<RowView[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (next: number) => {
      setLoading(true);
      setError(null);
      try {
        const result = await authorizedList<unknown>(`/api/tenant${assistantListPath(plan, next, PAGE)}`);
        const found = viewRows(plan, result.data);
        setRows((before) => (next === 1 ? found : [...before, ...found]));
        setTotal(result.meta?.total ?? found.length);
        setPage(next);
      } catch (caught) {
        setError(caught instanceof ApiError ? caught.message : 'The list could not be loaded. Try again.');
      } finally {
        setLoading(false);
      }
    },
    [authorizedList, plan],
  );

  useEffect(() => {
    void load(1);
  }, [load]);

  // Said when the list is the person's own only: the server narrowed it, so the answer says so.
  const ownOnly =
    (plan.topic === 'INQUIRY' && !plan.mine && !can('SALES.INQUIRY.VIEW_ALL')) ||
    (plan.topic === 'BOOKING' && !plan.mine && !can('CUSTOMER_SERVICE.CARGO_BOOKING.VIEW_ALL')) ||
    (plan.topic === 'QUOTATION' && !plan.mine && !can('CUSTOMER_SERVICE.QUOTATION.VIEW_ALL'));
  const chips = [...assistantPlanChips(plan), ...(ownOnly ? ['Yours only'] : [])];

  // Asked for by its code, and found: that one record, as a card.
  const code = 'code' in plan ? plan.code : undefined;
  const exact = code === undefined ? [] : rows.filter((row) => row.code.toUpperCase() === code);
  const record = exact.length === 1 && total !== null ? exact[0]! : null;
  const ranked = plan.topic === 'RATE' && plan.cheapest === true;

  const heading =
    total === null
      ? `Looking in ${info.label}…`
      : code !== undefined && record === null && !loading
        ? `No ${info.one} ${code} found`
        : total === 0
          ? `No ${info.many} found`
          : ranked
            ? `${total.toLocaleString()} ${total === 1 ? info.one : info.many}, cheapest first`
            : `${total.toLocaleString()} ${total === 1 ? info.one : info.many}`;

  if (record !== null) {
    return <RecordCard plan={plan} row={record} notes={notes} onLeave={onLeave} />;
  }

  return (
    <div
      data-module={moduleSlugOf(plan.topic)}
      className="rounded-card border border-line bg-surface p-3 shadow-manifest"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="text-section text-hull" aria-live="polite">
          {heading}
        </p>
        <Link
          href={screenOf(plan)}
          onClick={onLeave}
          className="shrink-0 rounded-manifest text-cell font-medium text-harbour underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour"
        >
          Open {info.label}
        </Link>
      </div>

      <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="What was searched">
        <li className="rounded-full bg-module-soft px-2 py-0.5 text-cell font-medium text-harbour">{info.label}</li>
        {chips.map((chip) => (
          <li key={chip} className="rounded-full border border-line px-2 py-0.5 text-cell text-hull">
            {chip}
          </li>
        ))}
      </ul>

      {notes.map((note) => (
        <p key={note} className="mt-2 rounded-manifest bg-signal/10 px-2.5 py-1.5 text-cell text-signal-ink">
          {note}
        </p>
      ))}

      {rows.length > 0 && (
        <ol className="mt-3 flex flex-col gap-1.5">
          {rows.map((row, index) => (
            <li key={row.key}>
              <Link
                href={row.href}
                onClick={onLeave}
                className={cn(
                  'block rounded-manifest border border-line px-3 py-2 transition-colors duration-[120ms]',
                  'hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
                )}
              >
                {ranked ? (
                  // Cheapest first: the place, the price, then who and how long, side by side.
                  <span className="flex items-start gap-3">
                    <span
                      aria-label={`Number ${index + 1}`}
                      className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-module-soft font-mono text-cell font-medium tabular-nums text-harbour"
                    >
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-start justify-between gap-2">
                        <span className="text-body font-medium text-hull">{row.title}</span>
                        <span className="shrink-0 font-mono text-body font-medium tabular-nums text-hull">
                          {row.figure}
                        </span>
                      </span>
                      {row.detail !== null && <span className="block text-cell text-steel">{row.detail}</span>}
                      <span className="mt-0.5 flex items-center justify-between gap-2">
                        <span className="font-mono text-cell tabular-nums text-harbour">{row.code}</span>
                        {row.status !== null && <Status tone={row.status.tone}>{row.status.label}</Status>}
                      </span>
                    </span>
                  </span>
                ) : (
                  <>
                    <span className="flex items-start justify-between gap-2">
                      <span className="font-mono text-cell font-medium tabular-nums text-harbour">{row.code}</span>
                      {row.status !== null && <Status tone={row.status.tone}>{row.status.label}</Status>}
                    </span>
                    <span className="mt-0.5 block text-body text-hull">{row.title}</span>
                    {row.detail !== null && <span className="block text-cell text-steel">{row.detail}</span>}
                    {row.figure !== null && (
                      <span className="mt-0.5 block font-mono text-cell tabular-nums text-hull">{row.figure}</span>
                    )}
                  </>
                )}
              </Link>
            </li>
          ))}
        </ol>
      )}

      {error !== null && (
        <p role="alert" className="mt-2 text-cell text-alert">
          {error}
        </p>
      )}

      {loading ? (
        <p className="mt-3 flex items-center gap-2 text-cell text-steel">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading…
        </p>
      ) : (
        total !== null &&
        rows.length < total && (
          <Button
            type="button"
            variant="secondary"
            size="compact"
            className="mt-3 w-full"
            onClick={() => void load(page + 1)}
          >
            Show {Math.min(PAGE, total - rows.length)} more
          </Button>
        )
      )}
    </div>
  );
}

/** One record, asked for by its code: where it stands, and what happens next. */
function RecordCard({
  plan,
  row,
  notes,
  onLeave,
}: {
  plan: AssistantListPlan;
  row: RowView;
  notes: string[];
  onLeave: () => void;
}) {
  const info = ASSISTANT_TOPIC_INFO[plan.topic];
  return (
    <div
      data-module={moduleSlugOf(plan.topic)}
      className="rounded-card border border-line bg-surface p-3 shadow-manifest"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-mono text-section tabular-nums text-harbour" aria-live="polite">
          {row.code}
        </p>
        {row.status !== null && <Status tone={row.status.tone}>{row.status.label}</Status>}
      </div>
      <p className="mt-1 text-body font-medium text-hull">{row.title}</p>
      {row.detail !== null && <p className="text-cell text-steel">{row.detail}</p>}
      {row.figure !== null && <p className="mt-0.5 font-mono text-cell tabular-nums text-hull">{row.figure}</p>}
      {row.next !== null && (
        <p className="mt-2 flex items-start gap-2 rounded-manifest bg-module-soft px-2.5 py-1.5 text-cell text-hull">
          <ArrowRight aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-harbour" />
          <span>
            <span className="font-medium">Next: </span>
            {row.next}
          </span>
        </p>
      )}
      {notes.map((note) => (
        <p key={note} className="mt-2 rounded-manifest bg-signal/10 px-2.5 py-1.5 text-cell text-signal-ink">
          {note}
        </p>
      ))}
      <Link
        href={row.href}
        onClick={onLeave}
        className={cn(
          'mt-3 flex h-10 w-full items-center justify-center gap-1.5 rounded-manifest bg-harbour px-4 text-body font-medium text-white shadow-manifest sm:h-9',
          'transition-colors duration-[120ms] hover:bg-harbour-ink',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-harbour',
        )}
      >
        Open {info.one}
        <ArrowRight aria-hidden="true" className="size-4" />
      </Link>
    </div>
  );
}

// ------------------------------------------------------------- contacts

/** A company on one of the contact lists: what every one of the four lists returns. */
interface ContactCompany {
  id: string;
  code: string;
  name: string;
  country?: string | null;
}

/** A contact person, from any of the four lists' own shapes. */
interface ContactPerson {
  id: string;
  name: string;
  department: string | null;
  designation: string | null;
  mobile?: string | null;
  mobileNo?: string | null;
  telNo?: string | null;
  email: string | null;
}

interface FoundCompany {
  partyType: LedgerPartyType;
  company: ContactCompany;
  /** Null when its contact persons could not be read. */
  people: ContactPerson[] | null;
}

/** At most this many companies are opened; more matches are counted and named. */
const CONTACT_COMPANIES = 3;

const CONTACT_SCREEN: Record<LedgerPartyType, (id: string) => Route> = {
  CUSTOMER: (id) => `/crm/customer/${id}/pic` as Route,
  AGENT: (id) => `/crm/agent/${id}/pic` as Route,
  CARRIER: (id) => `/setting/carrier/${id}/pic` as Route,
  VENDOR: (id) => `/crm/vendor/${id}/pic` as Route,
};

const contactChip = cn(
  'inline-flex min-h-9 items-center gap-1.5 rounded-full border border-line px-3 text-cell text-harbour',
  'transition-colors duration-[120ms] hover:bg-row-hover',
  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
);

/**
 * A company's contact persons. The company is looked for in each contact list
 * the person may open — the kind the question named first — through that
 * list's own endpoint, and its people through the list's own contact screen's.
 */
function ContactResult({ plan, notes, onLeave }: { plan: AssistantContactPlan; notes: string[]; onLeave: () => void }) {
  const { authorizedList, can } = useSession();
  const [found, setFound] = useState<FoundCompany[] | null>(null);
  const [more, setMore] = useState(0);

  const kinds = useMemo(() => {
    const allowed = LEDGER_PARTY_TYPES.filter((kind) => can(`${ASSISTANT_CONTACT_FEATURE[kind]}.VIEW`));
    const named = plan.partyType;
    return named !== null && allowed.includes(named) ? [named, ...allowed.filter((kind) => kind !== named)] : allowed;
  }, [can, plan.partyType]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const lists = await Promise.all(
        kinds.map((partyType) =>
          authorizedList<ContactCompany[]>(`/api/tenant${assistantContactListPath(plan, partyType, CONTACT_COMPANIES)}`)
            .then((result) => ({ partyType, companies: result.data, total: result.meta?.total ?? result.data.length }))
            // A list that cannot be read is one with nothing to show.
            .catch(() => ({ partyType, companies: [] as ContactCompany[], total: 0 })),
        ),
      );
      const all = lists.flatMap((list) => list.companies.map((company) => ({ partyType: list.partyType, company })));
      const shown = all.slice(0, CONTACT_COMPANIES);
      const withPeople = await Promise.all(
        shown.map(({ partyType, company }) =>
          authorizedList<ContactPerson[]>(`/api/tenant${assistantContactPicsPath(partyType, company.id)}`)
            .then((result) => ({ partyType, company, people: result.data }))
            .catch(() => ({ partyType, company, people: null })),
        ),
      );
      if (!live) return;
      setFound(withPeople);
      setMore(lists.reduce((sum, list) => sum + list.total, 0) - shown.length);
    })();
    return () => {
      live = false;
    };
  }, [authorizedList, kinds, plan]);

  const heading =
    found === null
      ? 'Looking in your contact lists…'
      : found.length === 0
        ? `No company called “${plan.search}” in your contact lists`
        : found.length === 1
          ? `Contacts at ${found[0]!.company.name}`
          : `Contacts at ${found.length} companies`;

  return (
    <div
      data-module={moduleSlugOf('CONTACT')}
      className="rounded-card border border-line bg-surface p-3 shadow-manifest"
    >
      <p className="text-section text-hull" aria-live="polite">
        {heading}
      </p>
      <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="What was searched">
        <li className="rounded-full bg-module-soft px-2 py-0.5 text-cell font-medium text-harbour">Contacts</li>
        {assistantPlanChips(plan).map((chip) => (
          <li key={chip} className="rounded-full border border-line px-2 py-0.5 text-cell text-hull">
            {chip}
          </li>
        ))}
      </ul>
      {notes.map((note) => (
        <p key={note} className="mt-2 rounded-manifest bg-signal/10 px-2.5 py-1.5 text-cell text-signal-ink">
          {note}
        </p>
      ))}

      {found === null && (
        <p className="mt-3 flex items-center gap-2 text-cell text-steel">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading…
        </p>
      )}

      {found !== null && found.length > 0 && (
        <ul className="mt-3 flex flex-col gap-2">
          {found.map(({ partyType, company, people }) => (
            <li key={`${partyType}:${company.id}`} className="rounded-manifest border border-line px-3 py-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-body font-medium text-hull">{company.name}</p>
                  <p className="text-cell text-steel">
                    <span className="font-mono tabular-nums text-harbour">{company.code}</span>
                    {' · '}
                    {LEDGER_PARTY_LABEL[partyType]}
                    {company.country ? ` · ${company.country}` : ''}
                  </p>
                </div>
                <Link
                  href={CONTACT_SCREEN[partyType](company.id)}
                  onClick={onLeave}
                  className="shrink-0 rounded-manifest text-cell font-medium text-harbour underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour"
                >
                  Open
                </Link>
              </div>
              {people === null ? (
                <p className="mt-1.5 text-cell text-alert">Its contact persons could not be loaded. Open it instead.</p>
              ) : people.length === 0 ? (
                <p className="mt-1.5 text-cell text-steel">No contact persons on file.</p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2 border-t border-line pt-2">
                  {people.map((person) => {
                    const phones = [person.mobile ?? person.mobileNo ?? null, person.telNo ?? null].filter(
                      (phone): phone is string => phone !== null && phone.trim() !== '',
                    );
                    return (
                      <li key={person.id}>
                        <p className="text-body text-hull">{person.name}</p>
                        {joined(person.designation, person.department) !== null && (
                          <p className="text-cell text-steel">{joined(person.designation, person.department)}</p>
                        )}
                        {(phones.length > 0 || person.email) && (
                          <p className="mt-1 flex flex-wrap gap-1.5">
                            {phones.map((phone) => (
                              <a key={phone} href={`tel:${phone.replace(/[^\d+]/g, '')}`} className={contactChip}>
                                <Phone aria-hidden="true" className="size-3.5" />
                                <span className="font-mono tabular-nums">{phone}</span>
                              </a>
                            ))}
                            {person.email && (
                              <a href={`mailto:${person.email}`} className={cn(contactChip, 'max-w-full')}>
                                <Mail aria-hidden="true" className="size-3.5 shrink-0" />
                                <span className="truncate">{person.email}</span>
                              </a>
                            )}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

      {more > 0 && (
        <p className="mt-2 text-cell text-steel">
          {more} more {more === 1 ? 'company matches' : 'companies match'} “{plan.search}”. Name it in full to narrow
          it.
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------- My day

/** My day's lines for the lists this person may open. */
function myDayFor(topics: AssistantTopic[], today: string, mine = false): AssistantMyDayItem[] {
  return assistantMyDay(today, mine).filter((item) => topics.includes(item.plan.topic));
}

/**
 * What is waiting, counted by each list's own endpoint (one row asked for,
 * the total read), so a count is exactly what the screen would show. Pressing
 * a line opens it as an answer — no AI involved.
 */
function MyDay({
  items,
  onOpen,
  mine,
  teamOnlyLeftOut,
}: {
  items: AssistantMyDayItem[];
  onOpen: (item: AssistantMyDayItem) => void;
  /** The Mine / Everyone switch, for someone whose lists show more than their own. */
  mine: { value: boolean; onChange: (value: boolean) => void } | null;
  /** Under Mine, lines were left out because they belong to nobody in particular. */
  teamOnlyLeftOut: boolean;
}) {
  const { authorizedList } = useSession();
  // null while counting; undefined when the count could not be read.
  const [counts, setCounts] = useState<(number | null | undefined)[]>(() => items.map(() => null));

  useEffect(() => {
    let live = true;
    setCounts(items.map(() => null));
    items.forEach((item, index) => {
      authorizedList<unknown>(`/api/tenant${assistantListPath(item.plan, 1, 1)}`)
        .then((result) => result.meta?.total)
        .catch(() => undefined)
        .then((total) => {
          if (live) setCounts((before) => before.map((count, at) => (at === index ? total : count)));
        });
    });
    return () => {
      live = false;
    };
  }, [authorizedList, items]);

  const counted = counts.every((count) => count !== null);
  const nothing = counted && counts.every((count) => count === 0);

  return (
    <div className="rounded-card border border-line bg-surface p-3 shadow-manifest">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-section text-hull">
          <CalendarCheck aria-hidden="true" className="size-4 text-harbour" />
          My day
        </p>
        {mine !== null && (
          <div role="group" aria-label="Whose work to count" className="flex rounded-full border border-line p-0.5">
            {(
              [
                [true, 'Mine'],
                [false, 'Everyone'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={label}
                type="button"
                aria-pressed={mine.value === value}
                onClick={() => mine.onChange(value)}
                className={cn(
                  'min-h-8 rounded-full px-3 text-cell font-medium transition-colors duration-[120ms]',
                  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
                  mine.value === value ? 'bg-harbour text-white' : 'text-steel hover:text-hull',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="mt-0.5 text-cell text-steel">
        {nothing
          ? mine?.value
            ? 'Nothing of yours is waiting. A good day.'
            : 'Nothing is waiting on anyone. A good day.'
          : mine?.value
            ? 'What is waiting on you, from your lists.'
            : 'What is waiting, from your lists.'}
      </p>
      <ul className="mt-2 flex flex-col">
        {items.map((item, index) => {
          const count = counts[index];
          const none = count === 0;
          return (
            <li key={item.label} data-module={moduleSlugOf(item.plan.topic)}>
              <button
                type="button"
                disabled={none}
                onClick={() => onOpen(item)}
                className={cn(
                  'flex min-h-10 w-full items-center gap-3 rounded-manifest px-2 py-1.5 text-left',
                  'transition-colors duration-[120ms] enabled:hover:bg-row-hover',
                  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
                )}
              >
                <span
                  className={cn(
                    'min-w-9 rounded-full px-2 py-0.5 text-center font-mono text-cell font-medium tabular-nums',
                    none ? 'bg-paper text-steel' : 'bg-module-soft text-harbour',
                  )}
                >
                  {count === null ? '…' : count === undefined ? '?' : count.toLocaleString()}
                </span>
                <span className={cn('flex-1 text-body', none ? 'text-steel' : 'text-hull')}>{item.label}</span>
                {!none && <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-steel" />}
              </button>
            </li>
          );
        })}
      </ul>
      {teamOnlyLeftOut && <p className="mt-1 px-2 text-cell text-steel">Invoices are counted under Everyone.</p>}
    </div>
  );
}

// ------------------------------------------------------------- the panel

interface Turn {
  id: number;
  question: string;
  reply:
    | { kind: 'asking' }
    | { kind: 'failed'; message: string }
    | { kind: 'answered'; answer: AssistantAnswerDto }
    | { kind: 'myDay' };
}

function Examples({
  topics,
  onPick,
  disabled,
}: {
  topics: AssistantTopic[];
  onPick: (question: string) => void;
  disabled: boolean;
}) {
  return (
    <ul className="flex flex-col gap-1.5">
      {topics.map((topic) => (
        <li key={topic}>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onPick(ASSISTANT_TOPIC_INFO[topic].example)}
            className={cn(
              'w-full rounded-manifest border border-line bg-surface px-3 py-2 text-left text-body text-hull',
              'transition-colors duration-[120ms] hover:bg-row-hover disabled:opacity-50',
              'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
            )}
          >
            {ASSISTANT_TOPIC_INFO[topic].example}
          </button>
        </li>
      ))}
    </ul>
  );
}

function AssistantPanel({
  open,
  onOpenChange,
  info,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  info: AssistantInfoDto;
}) {
  const { topics, enabled } = info;
  const { authorizedRequest, user } = useSession();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState('');
  const nextId = useRef(1);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const asking = turns.some((turn) => turn.reply.kind === 'asking');
  const tooLong = text.length > ASSISTANT_QUESTION_MAX;

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [turns.length]);

  // Mine or Everyone, remembered on this device for this person.
  const mineKey = `ff.assistant.myDay.${user?.id ?? ''}`;
  const [mine, setMine] = useState(() => {
    try {
      return window.localStorage.getItem(mineKey) === 'mine';
    } catch {
      return false;
    }
  });
  const chooseMine = (value: boolean) => {
    setMine(value);
    try {
      window.localStorage.setItem(mineKey, value ? 'mine' : 'everyone');
    } catch {
      // A browser that keeps nothing still switches; it just forgets.
    }
  };
  const narrowed = info.myDayMine && mine;

  // Worked out once per day, list set and choice, so the counts are not re-read on every render.
  const myDay = useMemo(() => myDayFor(topics, info.today, narrowed), [topics, info.today, narrowed]);
  const myDayProps = {
    items: myDay,
    onOpen: (item: AssistantMyDayItem) => openItem(item),
    mine: info.myDayMine ? { value: mine, onChange: chooseMine } : null,
    teamOnlyLeftOut: narrowed && topics.some((topic) => ASSISTANT_MY_DAY_TEAM_ONLY.includes(topic)),
  };

  const add = (question: string, reply: Turn['reply']) => {
    const id = nextId.current++;
    setTurns((before) => [...before, { id, question, reply }]);
  };
  /** A My day line, opened as if it had been asked: the same answer card, no AI. */
  const openItem = (item: AssistantMyDayItem) =>
    add(item.label, {
      kind: 'answered',
      answer: { kind: 'SEARCH', plan: item.plan, notes: [] },
    });

  const ask = async (question: string) => {
    const words = question.trim();
    if (words === '' || asking || words.length > ASSISTANT_QUESTION_MAX) return;

    // A follow-up builds on the last search, if the last question became one.
    const last = turns.at(-1);
    const previous =
      last?.reply.kind === 'answered' && last.reply.answer.kind === 'SEARCH'
        ? { question: last.question, plan: last.reply.answer.plan }
        : null;

    const id = nextId.current++;
    setTurns((before) => [...before, { id, question: words, reply: { kind: 'asking' } }]);
    setText('');
    const settle = (reply: Turn['reply']) =>
      setTurns((before) => before.map((turn) => (turn.id === id ? { ...turn, reply } : turn)));
    try {
      const answer = await authorizedRequest<AssistantAnswerDto>('/api/tenant/assistant/ask', {
        method: 'POST',
        body: { question: words, previous },
      });
      settle({ kind: 'answered', answer });
    } catch (caught) {
      settle({
        kind: 'failed',
        message: caught instanceof ApiError ? caught.message : 'The Assistant did not answer. Try again in a moment.',
      });
    }
    input.current?.focus();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void ask(text);
  };

  const close = () => onOpenChange(false);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-hull/50 animate-fade-in" />
        <Dialog.Content
          onOpenAutoFocus={(event) => {
            // With no question box (no AI), focus falls to the first My day line.
            if (input.current === null) return;
            event.preventDefault();
            input.current.focus();
          }}
          className={cn(
            'fixed inset-x-0 bottom-0 z-50 flex h-[92dvh] flex-col overflow-hidden',
            'rounded-t-[20px] bg-paper shadow-raised animate-sheet-up',
            'sm:inset-y-0 sm:left-auto sm:right-0 sm:h-auto sm:w-[28rem] sm:rounded-none sm:rounded-l-[20px] sm:animate-drawer-in-right',
          )}
        >
          <div aria-hidden="true" className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-line sm:hidden" />
          <div className="flex shrink-0 items-start gap-3 border-b border-line bg-surface px-4 py-3">
            <span
              aria-hidden="true"
              className="flex size-9 shrink-0 items-center justify-center rounded-manifest bg-linear-135 from-module to-harbour text-white"
            >
              <Sparkles className="size-4.5" />
            </span>
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-section text-hull">Assistant</Dialog.Title>
              <Dialog.Description className="text-cell text-steel">
                Finds records in your lists. It never changes anything.
              </Dialog.Description>
            </div>
            {turns.length > 0 && myDay.length > 0 && (
              <Button
                type="button"
                variant="text"
                size="inline"
                onClick={() => add('My day', { kind: 'myDay' })}
                className="mt-1.5"
              >
                <CalendarCheck aria-hidden="true" className="size-3.5" />
                My day
              </Button>
            )}
            {turns.length > 0 && (
              <Button
                type="button"
                variant="text"
                size="inline"
                disabled={asking}
                onClick={() => setTurns([])}
                className="mt-1.5"
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
                Start over
              </Button>
            )}
            <Dialog.Close
              aria-label="Close the Assistant"
              className="-mr-1 rounded-manifest p-2 text-steel transition-colors duration-[120ms] hover:bg-paper hover:text-hull focus-visible:outline-2 focus-visible:outline-harbour"
            >
              <X className="size-5" />
            </Dialog.Close>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
            {turns.length === 0 ? (
              <div className="flex flex-col gap-4">
                {myDay.length > 0 && <MyDay {...myDayProps} />}
                {enabled ? (
                  <div>
                    <p className="label-manifest mb-1.5">Or ask in your own words</p>
                    <Examples topics={topics} onPick={(question) => void ask(question)} disabled={asking} />
                    <p className="mt-2 text-cell text-steel">
                      The answer comes straight from your lists, and shows only what you can already see.
                    </p>
                  </div>
                ) : (
                  myDay.length === 0 && (
                    <p className="text-cell text-steel">Questions are not switched on for this workspace.</p>
                  )
                )}
              </div>
            ) : (
              <ol className="flex flex-col gap-4">
                {turns.map((turn) => (
                  <li key={turn.id} className="flex flex-col gap-2">
                    <p className="ml-auto max-w-[85%] rounded-card rounded-br-manifest bg-harbour px-3 py-2 text-body text-white">
                      {turn.question}
                    </p>
                    {turn.reply.kind === 'myDay' && <MyDay {...myDayProps} />}
                    {turn.reply.kind === 'asking' && (
                      <p className="flex items-center gap-2 text-cell text-steel" aria-live="polite">
                        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                        Reading your question…
                      </p>
                    )}
                    {turn.reply.kind === 'failed' && (
                      <p role="alert" className="rounded-manifest bg-alert/10 px-3 py-2 text-cell text-alert">
                        {turn.reply.message}
                      </p>
                    )}
                    {turn.reply.kind === 'answered' && turn.reply.answer.kind === 'NOT_UNDERSTOOD' && (
                      <div className="rounded-card border border-line bg-surface p-3 shadow-manifest">
                        <p className="text-body text-hull">
                          I can only find records in your lists. Ask about one of these:
                        </p>
                        <div className="mt-2">
                          <Examples topics={topics} onPick={(question) => void ask(question)} disabled={asking} />
                        </div>
                      </div>
                    )}
                    {turn.reply.kind === 'answered' &&
                      turn.reply.answer.kind === 'SEARCH' &&
                      (turn.reply.answer.plan.topic === 'CONTACT' ? (
                        <ContactResult plan={turn.reply.answer.plan} notes={turn.reply.answer.notes} onLeave={close} />
                      ) : (
                        <SearchResult plan={turn.reply.answer.plan} notes={turn.reply.answer.notes} onLeave={close} />
                      ))}
                  </li>
                ))}
              </ol>
            )}
            <div ref={end} />
          </div>

          {enabled && (
            <form
              onSubmit={submit}
              className="shrink-0 border-t border-line bg-surface px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3"
            >
              <label htmlFor="assistant-question" className="sr-only">
                Your question
              </label>
              <div className="flex items-end gap-2">
                <textarea
                  id="assistant-question"
                  ref={input}
                  rows={2}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={(event) => {
                    // Enter asks; Shift+Enter starts a new line.
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void ask(text);
                    }
                  }}
                  placeholder={
                    turns.length === 0 ? 'Which quotations are waiting?' : 'Ask again, or narrow it: “only sea”'
                  }
                  aria-invalid={tooLong}
                  aria-describedby={tooLong ? 'assistant-question-error' : undefined}
                  className={cn(
                    'min-h-10 w-full resize-none rounded-manifest border border-line bg-surface px-3 py-2',
                    'text-base text-hull placeholder:text-steel sm:text-body',
                    'focus:border-harbour focus:outline-none focus:ring-3 focus:ring-harbour/20',
                    'aria-[invalid=true]:border-alert',
                  )}
                />
                <Button type="submit" disabled={asking || text.trim() === '' || tooLong} className="shrink-0">
                  {asking ? (
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  ) : (
                    <ArrowUp aria-hidden="true" className="size-4" />
                  )}
                  Ask
                </Button>
              </div>
              {tooLong && (
                <p id="assistant-question-error" className="mt-1 text-cell text-alert">
                  Keep the question under {ASSISTANT_QUESTION_MAX} characters.
                </p>
              )}
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The top bar's Ask button. Shown when the person may open at least one list
 * the Assistant searches. Without an AI key on the server it still opens, with
 * My day alone — the question box follows Fill from message's "no key, no
 * button" rule. Someone with no My day list and no AI sees no button.
 */
export function AssistantButton() {
  const { user, authorizedRequest } = useSession();
  const [info, setInfo] = useState<AssistantInfoDto | null>(null);
  const [open, setOpen] = useState(false);
  const staff = user !== null && !user.isExternal;

  useEffect(() => {
    if (!staff) return;
    let live = true;
    authorizedRequest<AssistantInfoDto>('/api/tenant/assistant')
      .then((answer) => {
        if (live) setInfo(answer);
      })
      // No list to ask about: no button.
      .catch(() => {
        if (live) setInfo(null);
      });
    return () => {
      live = false;
    };
  }, [staff, authorizedRequest]);

  const usable =
    info !== null && (info.enabled ? info.topics.length > 0 : myDayFor(info.topics, info.today).length > 0);
  if (!staff || !usable) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={info.enabled ? 'Ask the Assistant' : 'My day'}
        data-tour={info.enabled ? 'assistant-ask' : 'assistant-my-day'}
        className={cn(
          'flex h-9 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-body font-medium text-harbour sm:px-3',
          'transition-colors duration-[120ms] hover:bg-row-hover',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
        )}
      >
        <Sparkles aria-hidden="true" className="size-4" />
        <span className="hidden sm:inline">{info.enabled ? 'Ask' : 'My day'}</span>
      </button>
      <AssistantPanel open={open} onOpenChange={setOpen} info={info} />
    </>
  );
}
