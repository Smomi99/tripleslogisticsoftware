"use client";

import * as Dialog from "@radix-ui/react-dialog";
import {
  ASSISTANT_QUESTION_MAX,
  ASSISTANT_TOPIC_INFO,
  type AssistantAnswerDto,
  type AssistantInfoDto,
  assistantListPath,
  assistantMyDay,
  type AssistantMyDayItem,
  type AssistantPlan,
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
  LEAD_FOLLOWUP_DUE_LABEL,
  type LeadFollowupDue,
  QUOTATION_STATUS_LABEL,
  QUOTATION_STATUS_TONE,
  type QuotationListItemDto,
  type ReceivablePayableRow,
  type SalesLeadDueDto,
  SHIPMENT_STATUS_LABEL,
  type ShipmentListRow,
} from "@ff/shared";
import {
  ArrowUp,
  CalendarCheck,
  ChevronRight,
  Loader2,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  amount,
  DISPLAY_STATUS_TONE,
  money,
} from "@/components/accounts/format";
import { BOOKING_STATUS_TONE } from "@/components/cs/booking-status";
import { MODULE_THEME } from "@/components/shell/module-theme";
import { Button } from "@/components/ui/button";
import { Status, type StatusTone } from "@/components/ui/status";
import { ApiError } from "@/lib/api-client";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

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
 */

const PAGE = 10;

// ------------------------------------------------------------ one list each

/** The screen a list's search comes from, for "Open the list". */
function screenOf(plan: AssistantPlan): Route {
  switch (plan.topic) {
    case "QUOTATION":
      return "/cs/quotation";
    case "INQUIRY":
      return "/sales/inquiry";
    case "BOOKING":
      return plan.shipmentType === "AIR"
        ? "/cs/shipment-booking-air"
        : "/cs/shipment-booking-sea";
    case "RATE":
      return PRICE_LIST_SCREEN[plan.mode];
    case "AWAITING_INVOICE":
      return "/accounts/awaiting-freight-inv";
    case "DEBIT_INVOICE":
      return "/accounts/debit-invoice";
    case "BALANCE":
      return "/accounts/receivable-payable";
    case "LEAD_FOLLOWUP":
      return "/sales/sales-lead-followup";
  }
}

const PRICE_LIST_SCREEN = {
  SEA_FCL: "/purchase/price-list-fcl",
  SEA_LCL: "/purchase/price-list-lcl",
  AIR: "/purchase/price-list-air",
} as const satisfies Record<FreightRateDto["mode"], Route>;

/** Each answer card wears the colour of the module its list belongs to (§12). */
function moduleSlugOf(topic: AssistantTopic): string | undefined {
  const module = FEATURES.find(
    (f) => f.feature === ASSISTANT_TOPIC_INFO[topic].feature,
  )?.module;
  return module === undefined ? undefined : MODULE_THEME[module].slug;
}

interface RowView {
  key: string;
  code: string;
  title: string;
  detail: string | null;
  figure: string | null;
  status: { label: string; tone: StatusTone } | null;
  href: Route;
}

const lane = (pol: string | null, pod: string | null) =>
  pol === null && pod === null ? null : `${pol ?? "—"} → ${pod ?? "—"}`;
/** The parts that say something, joined; a list's "—" for nothing says nothing here. */
const joined = (...parts: (string | null | undefined)[]) => {
  const kept = parts.filter(
    (part): part is string =>
      part !== null && part !== undefined && part.trim() !== "" && part !== "—",
  );
  return kept.length === 0 ? null : kept.join(" · ");
};

const DUE_TONE: Record<LeadFollowupDue, StatusTone> = {
  OVERDUE: "overdue",
  TODAY: "pending",
  UPCOMING: "inactive",
  UNSCHEDULED: "inactive",
};

/**
 * A rate's sell prices, as the Price List shows them. Asked for one size, the
 * price of that size alone — and said so when the rate has none for it.
 */
function ratePrices(
  rate: FreightRateDto,
  size: { id: string; name: string } | null,
): string | null {
  const lines =
    size === null
      ? rate.lines
      : rate.lines.filter((line) => line.tierId === size.id);
  if (lines.length === 0) return size === null ? null : `No ${size.name} price`;
  return lines
    .map(
      (line) => `${line.tierLabel} ${money(rate.currencyCode, line.sellPrice)}`,
    )
    .join(" · ");
}

/** A list's rows, as the panel shows them: code, who, where, and the one status that matters. */
function viewRows(plan: AssistantPlan, data: unknown): RowView[] {
  switch (plan.topic) {
    case "QUOTATION":
      return (data as QuotationListItemDto[]).map((q) => ({
        key: q.id,
        code: q.code,
        title: q.customerName,
        detail: joined(
          lane(q.polName, q.podName),
          q.requiredContainer,
          q.validityDate === null ? null : `Valid to ${q.validityDate}`,
        ),
        figure:
          q.totalCurrencyCode === null
            ? null
            : money(q.totalCurrencyCode, q.totalAmountUsd),
        status: {
          label: QUOTATION_STATUS_LABEL[q.status],
          tone: QUOTATION_STATUS_TONE[q.status],
        },
        href: `/cs/quotation/${q.id}` as Route,
      }));
    case "INQUIRY":
      return (data as InquiryDto[]).map((i) => ({
        key: i.id,
        code: i.code,
        title: i.customerName,
        detail: joined(
          lane(i.polName, i.podName),
          i.inquiryDate,
          i.salesmanName,
        ),
        figure: null,
        status: i.isLapsed
          ? { label: "Lapsed", tone: "overdue" }
          : {
              label: INQUIRY_STATUS_LABEL[i.status],
              tone: INQUIRY_STATUS_TONE[i.status],
            },
        // Inquiries open in a dialog on their list; there is no page of their own.
        href: "/sales/inquiry",
      }));
    case "BOOKING":
      return (data as ShipmentListRow[]).map((b) => ({
        key: b.id,
        code: b.code,
        title: b.customerName,
        detail: joined(
          lane(b.polName, b.podName),
          b.requiredContainer,
          b.etd === null ? null : `ETD ${b.etd}`,
        ),
        figure: null,
        status: {
          label: SHIPMENT_STATUS_LABEL[b.status],
          tone: BOOKING_STATUS_TONE[b.status],
        },
        href: `/cs/shipment-booking/${b.id}` as Route,
      }));
    case "RATE": {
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
          ? { label: "Expired", tone: "overdue" }
          : r.expiringSoon
            ? { label: "Ends soon", tone: "pending" }
            : null,
        // Rates are read on their Price List; there is no page of their own.
        href: PRICE_LIST_SCREEN[r.mode],
      }));
    }
    case "AWAITING_INVOICE":
      return (data as AwaitingFreightInvRow[]).map((a) => ({
        key: a.shipmentId,
        code: a.bookingCode,
        title: a.customerName,
        detail: joined(
          lane(a.polName, a.podName),
          a.requiredContainer,
          SHIPMENT_STATUS_LABEL[a.bookingStatus],
        ),
        figure:
          a.quotedAmount.length === 0
            ? null
            : a.quotedAmount
                .map((q) => money(q.currencyCode, q.amount))
                .join(" + "),
        status:
          a.invoiceState === "DRAFT"
            ? { label: `Draft ${a.invoiceCode ?? ""}`.trim(), tone: "pending" }
            : { label: "No invoice yet", tone: "pending" },
        href: "/accounts/awaiting-freight-inv",
      }));
    case "DEBIT_INVOICE":
      return (data as DebitInvoiceListRow[]).map((d) => ({
        key: d.id,
        code: d.code,
        title: d.customerName,
        detail: joined(
          d.invoiceDate,
          d.bookingCode,
          lane(d.polName, d.podName),
        ),
        figure:
          d.displayStatus === "UNPAID" || d.displayStatus === "PARTIAL"
            ? `Due ${money(d.currencyCode, d.outstandingAmount)} of ${money(d.currencyCode, d.totalAmount)}`
            : money(d.currencyCode, d.totalAmount),
        status: {
          label: DEBIT_INVOICE_DISPLAY_STATUS_LABEL[d.displayStatus],
          tone: DISPLAY_STATUS_TONE[d.displayStatus],
        },
        href: `/accounts/debit-invoice/${d.id}` as Route,
      }));
    case "BALANCE":
      return (data as ReceivablePayableRow[]).map((p) => ({
        key: `${p.partyType}:${p.partyId}`,
        code: p.partyCode,
        title: p.partyName,
        detail: null,
        // The screen's own columns, in the workspace's base currency.
        figure: joined(
          Number(p.receivableBase) === 0
            ? null
            : `Receivable ${amount(p.receivableBase)}`,
          Number(p.payableBase) === 0
            ? null
            : `Payable ${amount(p.payableBase)}`,
          Number(p.unbilledBase) === 0
            ? null
            : `Unbilled ${amount(p.unbilledBase)}`,
        ),
        status: null,
        href: `/accounts/receivable-payable/${p.partyType}/${p.partyId}` as Route,
      }));
    case "LEAD_FOLLOWUP":
      return (data as SalesLeadDueDto[]).map((l) => ({
        key: l.id,
        code: l.code,
        title: l.name,
        detail: joined(
          l.nextFollowupDate === null
            ? null
            : `Next follow-up ${l.nextFollowupDate}`,
          l.ownerName,
          l.lane,
        ),
        figure: null,
        status: {
          label: LEAD_FOLLOWUP_DUE_LABEL[l.due],
          tone: DUE_TONE[l.due],
        },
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
  plan: AssistantPlan;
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
        const result = await authorizedList<unknown>(
          `/api/tenant${assistantListPath(plan, next, PAGE)}`,
        );
        const found = viewRows(plan, result.data);
        setRows((before) => (next === 1 ? found : [...before, ...found]));
        setTotal(result.meta?.total ?? found.length);
        setPage(next);
      } catch (caught) {
        setError(
          caught instanceof ApiError
            ? caught.message
            : "The list could not be loaded. Try again.",
        );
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
    (plan.topic === "INQUIRY" &&
      !plan.mine &&
      !can("SALES.INQUIRY.VIEW_ALL")) ||
    (plan.topic === "BOOKING" &&
      !plan.mine &&
      !can("CUSTOMER_SERVICE.CARGO_BOOKING.VIEW_ALL")) ||
    (plan.topic === "QUOTATION" && !can("CUSTOMER_SERVICE.QUOTATION.VIEW_ALL"));
  const chips = [
    ...assistantPlanChips(plan),
    ...(ownOnly ? ["Yours only"] : []),
  ];

  const heading =
    total === null
      ? `Looking in ${info.label}…`
      : total === 0
        ? `No ${info.many} found`
        : `${total.toLocaleString()} ${total === 1 ? info.one : info.many}`;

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

      <ul
        className="mt-1.5 flex flex-wrap gap-1.5"
        aria-label="What was searched"
      >
        <li className="rounded-full bg-module-soft px-2 py-0.5 text-cell font-medium text-harbour">
          {info.label}
        </li>
        {chips.map((chip) => (
          <li
            key={chip}
            className="rounded-full border border-line px-2 py-0.5 text-cell text-hull"
          >
            {chip}
          </li>
        ))}
      </ul>

      {notes.map((note) => (
        <p
          key={note}
          className="mt-2 rounded-manifest bg-signal/10 px-2.5 py-1.5 text-cell text-signal-ink"
        >
          {note}
        </p>
      ))}

      {rows.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1.5">
          {rows.map((row) => (
            <li key={row.key}>
              <Link
                href={row.href}
                onClick={onLeave}
                className={cn(
                  "block rounded-manifest border border-line px-3 py-2 transition-colors duration-[120ms]",
                  "hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour",
                )}
              >
                <span className="flex items-start justify-between gap-2">
                  <span className="font-mono text-cell font-medium tabular-nums text-harbour">
                    {row.code}
                  </span>
                  {row.status !== null && (
                    <Status tone={row.status.tone}>{row.status.label}</Status>
                  )}
                </span>
                <span className="mt-0.5 block text-body text-hull">
                  {row.title}
                </span>
                {row.detail !== null && (
                  <span className="block text-cell text-steel">
                    {row.detail}
                  </span>
                )}
                {row.figure !== null && (
                  <span className="mt-0.5 block font-mono text-cell tabular-nums text-hull">
                    {row.figure}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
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

// ------------------------------------------------------------- My day

/** My day's lines for the lists this person may open. */
function myDayFor(
  topics: AssistantTopic[],
  today: string,
): AssistantMyDayItem[] {
  return assistantMyDay(today).filter((item) =>
    topics.includes(item.plan.topic),
  );
}

/**
 * What is waiting, counted by each list's own endpoint (one row asked for,
 * the total read), so a count is exactly what the screen would show. Pressing
 * a line opens it as an answer — no AI involved.
 */
function MyDay({
  items,
  onOpen,
}: {
  items: AssistantMyDayItem[];
  onOpen: (item: AssistantMyDayItem) => void;
}) {
  const { authorizedList } = useSession();
  // null while counting; undefined when the count could not be read.
  const [counts, setCounts] = useState<(number | null | undefined)[]>(() =>
    items.map(() => null),
  );

  useEffect(() => {
    let live = true;
    setCounts(items.map(() => null));
    items.forEach((item, index) => {
      authorizedList<unknown>(
        `/api/tenant${assistantListPath(item.plan, 1, 1)}`,
      )
        .then((result) => result.meta?.total)
        .catch(() => undefined)
        .then((total) => {
          if (live)
            setCounts((before) =>
              before.map((count, at) => (at === index ? total : count)),
            );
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
      <p className="flex items-center gap-2 text-section text-hull">
        <CalendarCheck aria-hidden="true" className="size-4 text-harbour" />
        My day
      </p>
      <p className="mt-0.5 text-cell text-steel">
        {nothing
          ? "Nothing is waiting on anyone. A good day."
          : "What is waiting, from your lists."}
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
                  "flex min-h-10 w-full items-center gap-3 rounded-manifest px-2 py-1.5 text-left",
                  "transition-colors duration-[120ms] enabled:hover:bg-row-hover",
                  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour",
                )}
              >
                <span
                  className={cn(
                    "min-w-9 rounded-full px-2 py-0.5 text-center font-mono text-cell font-medium tabular-nums",
                    none
                      ? "bg-paper text-steel"
                      : "bg-module-soft text-harbour",
                  )}
                >
                  {count === null
                    ? "…"
                    : count === undefined
                      ? "?"
                      : count.toLocaleString()}
                </span>
                <span
                  className={cn(
                    "flex-1 text-body",
                    none ? "text-steel" : "text-hull",
                  )}
                >
                  {item.label}
                </span>
                {!none && (
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-steel"
                  />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------- the panel

interface Turn {
  id: number;
  question: string;
  reply:
    | { kind: "asking" }
    | { kind: "failed"; message: string }
    | { kind: "answered"; answer: AssistantAnswerDto }
    | { kind: "myDay" };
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
              "w-full rounded-manifest border border-line bg-surface px-3 py-2 text-left text-body text-hull",
              "transition-colors duration-[120ms] hover:bg-row-hover disabled:opacity-50",
              "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour",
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
  const { authorizedRequest } = useSession();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const nextId = useRef(1);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const asking = turns.some((turn) => turn.reply.kind === "asking");
  const tooLong = text.length > ASSISTANT_QUESTION_MAX;

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [turns.length]);

  // Worked out once per day and list set, so the counts are not re-read on every render.
  const myDay = useMemo(
    () => myDayFor(topics, info.today),
    [topics, info.today],
  );

  const add = (question: string, reply: Turn["reply"]) => {
    const id = nextId.current++;
    setTurns((before) => [...before, { id, question, reply }]);
  };
  /** A My day line, opened as if it had been asked: the same answer card, no AI. */
  const openItem = (item: AssistantMyDayItem) =>
    add(item.label, {
      kind: "answered",
      answer: { kind: "SEARCH", plan: item.plan, notes: [] },
    });

  const ask = async (question: string) => {
    const words = question.trim();
    if (words === "" || asking || words.length > ASSISTANT_QUESTION_MAX) return;

    // A follow-up builds on the last search, if the last question became one.
    const last = turns.at(-1);
    const previous =
      last?.reply.kind === "answered" && last.reply.answer.kind === "SEARCH"
        ? { question: last.question, plan: last.reply.answer.plan }
        : null;

    const id = nextId.current++;
    setTurns((before) => [
      ...before,
      { id, question: words, reply: { kind: "asking" } },
    ]);
    setText("");
    const settle = (reply: Turn["reply"]) =>
      setTurns((before) =>
        before.map((turn) => (turn.id === id ? { ...turn, reply } : turn)),
      );
    try {
      const answer = await authorizedRequest<AssistantAnswerDto>(
        "/api/tenant/assistant/ask",
        {
          method: "POST",
          body: { question: words, previous },
        },
      );
      settle({ kind: "answered", answer });
    } catch (caught) {
      settle({
        kind: "failed",
        message:
          caught instanceof ApiError
            ? caught.message
            : "The Assistant did not answer. Try again in a moment.",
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
            "fixed inset-x-0 bottom-0 z-50 flex h-[92dvh] flex-col overflow-hidden",
            "rounded-t-[20px] bg-paper shadow-raised animate-sheet-up",
            "sm:inset-y-0 sm:left-auto sm:right-0 sm:h-auto sm:w-[28rem] sm:rounded-none sm:rounded-l-[20px] sm:animate-drawer-in-right",
          )}
        >
          <div
            aria-hidden="true"
            className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-line sm:hidden"
          />
          <div className="flex shrink-0 items-start gap-3 border-b border-line bg-surface px-4 py-3">
            <span
              aria-hidden="true"
              className="flex size-9 shrink-0 items-center justify-center rounded-manifest bg-linear-135 from-module to-harbour text-white"
            >
              <Sparkles className="size-4.5" />
            </span>
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-section text-hull">
                Assistant
              </Dialog.Title>
              <Dialog.Description className="text-cell text-steel">
                Finds records in your lists. It never changes anything.
              </Dialog.Description>
            </div>
            {turns.length > 0 && myDay.length > 0 && (
              <Button
                type="button"
                variant="text"
                size="inline"
                onClick={() => add("My day", { kind: "myDay" })}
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
                {myDay.length > 0 && <MyDay items={myDay} onOpen={openItem} />}
                {enabled ? (
                  <div>
                    <p className="label-manifest mb-1.5">
                      Or ask in your own words
                    </p>
                    <Examples
                      topics={topics}
                      onPick={(question) => void ask(question)}
                      disabled={asking}
                    />
                    <p className="mt-2 text-cell text-steel">
                      The answer comes straight from your lists, and shows only
                      what you can already see.
                    </p>
                  </div>
                ) : (
                  myDay.length === 0 && (
                    <p className="text-cell text-steel">
                      Questions are not switched on for this workspace.
                    </p>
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
                    {turn.reply.kind === "myDay" && (
                      <MyDay items={myDay} onOpen={openItem} />
                    )}
                    {turn.reply.kind === "asking" && (
                      <p
                        className="flex items-center gap-2 text-cell text-steel"
                        aria-live="polite"
                      >
                        <Loader2
                          aria-hidden="true"
                          className="size-4 animate-spin"
                        />
                        Reading your question…
                      </p>
                    )}
                    {turn.reply.kind === "failed" && (
                      <p
                        role="alert"
                        className="rounded-manifest bg-alert/10 px-3 py-2 text-cell text-alert"
                      >
                        {turn.reply.message}
                      </p>
                    )}
                    {turn.reply.kind === "answered" &&
                      turn.reply.answer.kind === "NOT_UNDERSTOOD" && (
                        <div className="rounded-card border border-line bg-surface p-3 shadow-manifest">
                          <p className="text-body text-hull">
                            I can only find records in your lists. Ask about one
                            of these:
                          </p>
                          <div className="mt-2">
                            <Examples
                              topics={topics}
                              onPick={(question) => void ask(question)}
                              disabled={asking}
                            />
                          </div>
                        </div>
                      )}
                    {turn.reply.kind === "answered" &&
                      turn.reply.answer.kind === "SEARCH" && (
                        <SearchResult
                          plan={turn.reply.answer.plan}
                          notes={turn.reply.answer.notes}
                          onLeave={close}
                        />
                      )}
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
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void ask(text);
                    }
                  }}
                  placeholder={
                    turns.length === 0
                      ? "Which quotations are waiting?"
                      : "Ask again, or narrow it: “only sea”"
                  }
                  aria-invalid={tooLong}
                  aria-describedby={
                    tooLong ? "assistant-question-error" : undefined
                  }
                  className={cn(
                    "min-h-10 w-full resize-none rounded-manifest border border-line bg-surface px-3 py-2",
                    "text-base text-hull placeholder:text-steel sm:text-body",
                    "focus:border-harbour focus:outline-none focus:ring-3 focus:ring-harbour/20",
                    "aria-[invalid=true]:border-alert",
                  )}
                />
                <Button
                  type="submit"
                  disabled={asking || text.trim() === "" || tooLong}
                  className="shrink-0"
                >
                  {asking ? (
                    <Loader2
                      aria-hidden="true"
                      className="size-4 animate-spin"
                    />
                  ) : (
                    <ArrowUp aria-hidden="true" className="size-4" />
                  )}
                  Ask
                </Button>
              </div>
              {tooLong && (
                <p
                  id="assistant-question-error"
                  className="mt-1 text-cell text-alert"
                >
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
    authorizedRequest<AssistantInfoDto>("/api/tenant/assistant")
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
    info !== null &&
    (info.enabled
      ? info.topics.length > 0
      : myDayFor(info.topics, info.today).length > 0);
  if (!staff || !usable) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={info.enabled ? "Ask the Assistant" : "My day"}
        className={cn(
          "flex h-9 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-body font-medium text-harbour sm:px-3",
          "transition-colors duration-[120ms] hover:bg-row-hover",
          "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour",
        )}
      >
        <Sparkles aria-hidden="true" className="size-4" />
        <span className="hidden sm:inline">
          {info.enabled ? "Ask" : "My day"}
        </span>
      </button>
      <AssistantPanel open={open} onOpenChange={setOpen} info={info} />
    </>
  );
}
