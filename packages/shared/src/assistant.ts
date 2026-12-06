import { z } from 'zod';

import {
  AWAITING_STAGE_LABEL,
  AWAITING_STAGES,
  DEBIT_INVOICE_DISPLAY_STATUS_LABEL,
  DEBIT_INVOICE_DISPLAY_STATUSES,
  DEBIT_INVOICE_KINDS,
  LEDGER_PARTY_LABEL,
  LEDGER_PARTY_TYPES,
  type LedgerPartyType,
} from './accounts';
import {
  INQUIRY_STATUS_LABEL,
  INQUIRY_STATUSES,
  INQUIRY_TAB_LABEL,
  INQUIRY_TABS,
  SHIPMENT_TYPE_LABEL,
  SHIPMENT_TYPES,
} from './inquiry';
import { QUOTATION_STATUS_LABEL, QUOTATION_STATUSES } from './quotation';
import { RATE_MODE_LABEL, RATE_MODES, type RateMode } from './rate-lookups';
import { LEAD_FOLLOWUP_DUE, LEAD_FOLLOWUP_DUE_LABEL } from './sales-lead';
import {
  SHIPMENT_LIST_TAB_LABEL,
  SHIPMENT_LIST_TABS,
  SHIPMENT_STATUS_LABEL,
  SHIPMENT_STATUSES,
} from './shipment';

/**
 * The Assistant (owner request, 2026-12-05): ask a question in words, get the
 * records back — "Which quotations are waiting?".
 *
 * The AI only turns the question into a search on one of the lists below: the
 * list, and the filters that list's own screen already offers. The search is
 * then run by the person's browser against that screen's ordinary list
 * endpoint, under the person's own permissions, row scope and workspace. The
 * rows never go to the AI, so §14's rule holds: nothing about the workspace is
 * sent beyond the words being read — here, the question.
 *
 * Names in the question — a port, a salesperson, a carrier, a container size —
 * are matched to the workspace's own rows by code on the server, never by the
 * model, the way Fill from message matches them (lib/ai/inquiry-match.ts).
 *
 * Each list is gated by its own screen's VIEW permission (§7), exactly as the
 * Overview gates its sections: the AI is only offered the lists the person may
 * open, and the endpoint refuses anything else anyway.
 *
 * Three answers are more than a list (owner, 2026-12-05): a record asked for by
 * its code opens as one card with its next step; "cheapest" orders a price
 * list by one size's price; and CONTACT looks a company up in the four
 * contact lists the person may open and shows its contact persons.
 */

export const ASSISTANT_TOPICS = [
  'QUOTATION',
  'INQUIRY',
  'BOOKING',
  'RATE',
  'AWAITING_INVOICE',
  'DEBIT_INVOICE',
  'BALANCE',
  'LEAD_FOLLOWUP',
  'CONTACT',
] as const;
export type AssistantTopic = (typeof ASSISTANT_TOPICS)[number];

export interface AssistantTopicInfo {
  /** The screen's own name, as the menu shows it. */
  label: string;
  /** "1 quotation", "4 quotations". */
  one: string;
  many: string;
  /** §7's feature: its VIEW opens the list, and its module colours the answer. */
  feature: string;
  /** Offered on the empty panel, so a person sees what can be asked. */
  example: string;
}

export const ASSISTANT_TOPIC_INFO: Record<AssistantTopic, AssistantTopicInfo> = {
  QUOTATION: {
    label: 'Quotation List',
    one: 'quotation',
    many: 'quotations',
    feature: 'CUSTOMER_SERVICE.QUOTATION',
    example: 'Which quotations are waiting for the customer?',
  },
  INQUIRY: {
    label: 'Live Inquiry',
    one: 'inquiry',
    many: 'inquiries',
    feature: 'SALES.INQUIRY',
    example: 'Open sea inquiries this month',
  },
  BOOKING: {
    label: 'Shipment Booking',
    one: 'booking',
    many: 'bookings',
    feature: 'CUSTOMER_SERVICE.CARGO_BOOKING',
    example: 'Bookings waiting for the customer to approve the vessel',
  },
  RATE: {
    label: 'Price List',
    one: 'rate',
    many: 'rates',
    // One of three price lists; the colour is Purchase's whichever it is.
    feature: 'PURCHASE.PRICE_LIST_SEA_FCL',
    example: '40HC rates from Chattogram to Hamburg',
  },
  AWAITING_INVOICE: {
    label: 'Awaiting Freight Inv',
    one: 'shipment waiting for its invoice',
    many: 'shipments waiting for their invoice',
    feature: 'ACCOUNTS.AWAITING_FREIGHT_INV',
    example: 'Which shipments are ready to invoice?',
  },
  DEBIT_INVOICE: {
    label: 'Debit Invoice',
    one: 'invoice',
    many: 'invoices',
    feature: 'ACCOUNTS.DEBIT_INVOICE',
    example: 'Unpaid invoices',
  },
  BALANCE: {
    label: 'Receivable-Payable list',
    one: 'party with a balance',
    many: 'parties with a balance',
    feature: 'ACCOUNTS.RECEIVABLE_PAYABLE',
    example: 'Which customers owe us money?',
  },
  LEAD_FOLLOWUP: {
    label: 'Sales Lead Follow-up',
    one: 'sales lead to follow up',
    many: 'sales leads to follow up',
    feature: 'SALES.SALES_LEAD_FOLLOWUP',
    example: 'Which follow-ups are overdue?',
  },
  CONTACT: {
    label: 'Contacts',
    one: 'company',
    many: 'companies',
    // One of four lists; the colour is CRM's whichever it is.
    feature: 'CRM.CUSTOMER',
    example: 'Phone number of ABC Apparels',
  },
};

/** The four lists a company's contact persons are kept on, one permission each. */
export const ASSISTANT_CONTACT_FEATURE: Record<LedgerPartyType, string> = {
  CUSTOMER: 'CRM.CUSTOMER',
  AGENT: 'CRM.AGENT',
  CARRIER: 'SETTING.CARRIER',
  VENDOR: 'CRM.VENDOR',
};

/** Where each of them is listed, under /api/tenant; its contact persons are at `/:id/pics`. */
export const ASSISTANT_CONTACT_LIST: Record<LedgerPartyType, string> = {
  CUSTOMER: '/crm/customers',
  AGENT: '/crm/agents',
  CARRIER: '/setting/carriers',
  VENDOR: '/crm/vendors',
};

/** The three price lists, one permission each (MODULE_PURCHASE_SALES §5.3). */
export const ASSISTANT_PRICE_LIST_FEATURE: Record<RateMode, string> = {
  SEA_FCL: 'PURCHASE.PRICE_LIST_SEA_FCL',
  SEA_LCL: 'PURCHASE.PRICE_LIST_SEA_LCL',
  AIR: 'PURCHASE.PRICE_LIST_AIR',
};

/** The permissions that open a list — any one of them. */
export function assistantTopicPermissions(topic: AssistantTopic): string[] {
  if (topic === 'RATE') return RATE_MODES.map((mode) => `${ASSISTANT_PRICE_LIST_FEATURE[mode]}.VIEW`);
  if (topic === 'CONTACT') return LEDGER_PARTY_TYPES.map((type) => `${ASSISTANT_CONTACT_FEATURE[type]}.VIEW`);
  return [`${ASSISTANT_TOPIC_INFO[topic].feature}.VIEW`];
}

/** Every permission that opens at least one list: the Assistant's own guard. */
export const ASSISTANT_PERMISSIONS: readonly string[] = [...new Set(ASSISTANT_TOPICS.flatMap(assistantTopicPermissions))];

// ------------------------------------------------------------------ the search

/** Words typed into a list's Search box: a name or a code, kept short. */
export const ASSISTANT_SEARCH_MAX = 80;
export const ASSISTANT_QUESTION_MAX = 500;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const search = z.string().trim().min(1).max(ASSISTANT_SEARCH_MAX).nullable();
const shipmentType = z.enum(SHIPMENT_TYPES).nullable();

/**
 * One of the workspace's rows, matched by code from the words in the question.
 *
 * `asked` is the person's own words, kept so a follow-up can be read again
 * from them: the model is never shown the id or the row's name (§14).
 */
export const assistantRefSchema = z.object({
  id: z.string().regex(/^\d+$/),
  name: z.string().trim().min(1).max(200),
  asked: z.string().trim().min(1).max(ASSISTANT_SEARCH_MAX),
});
export type AssistantRef = z.infer<typeof assistantRefSchema>;
const ref = assistantRefSchema.nullable();
/**
 * A record asked for by its code, written out in full (QTN-2026-000012). The
 * list is searched for it, and when exactly one row carries it the answer opens
 * that record as a card with its next step. Absent on an ordinary search.
 */
const code = z
  .string()
  .regex(/^[A-Z]{2,4}-\d{4}-\d{1,9}$/)
  .optional();

/**
 * One search on one list, using only filters that list's endpoint takes.
 *
 * `mine` asks for the person's own records where the list has that choice;
 * without it the list is asked for everyone's, and the server still narrows it
 * to the person's own unless they hold VIEW_ALL (§4 rule 10).
 */
export const assistantPlanSchema = z.discriminatedUnion('topic', [
  z.object({
    topic: z.literal('QUOTATION'),
    status: z.enum(QUOTATION_STATUSES).nullable(),
    pol: ref,
    pod: ref,
    salesperson: ref,
    /** The last day of validity, both days included: "ending this week". */
    validFrom: day.nullable(),
    validTo: day.nullable(),
    search,
    mine: z.boolean(),
    code,
  }),
  z.object({
    topic: z.literal('INQUIRY'),
    tab: z.enum(INQUIRY_TABS).nullable(),
    status: z.enum(INQUIRY_STATUSES).nullable(),
    shipmentType,
    pol: ref,
    pod: ref,
    salesperson: ref,
    fromDate: day.nullable(),
    toDate: day.nullable(),
    search,
    mine: z.boolean(),
    code,
  }),
  z.object({
    topic: z.literal('BOOKING'),
    tab: z.enum(SHIPMENT_LIST_TABS).nullable(),
    status: z.enum(SHIPMENT_STATUSES).nullable(),
    shipmentType,
    pol: ref,
    pod: ref,
    salesperson: ref,
    fromDate: day.nullable(),
    toDate: day.nullable(),
    search,
    mine: z.boolean(),
    code,
  }),
  z.object({
    topic: z.literal('RATE'),
    mode: z.enum(RATE_MODES),
    pol: ref,
    pod: ref,
    carrier: ref,
    /** A rate tier (40HC, 300+ kg): the answer shows that price only. The list itself is not narrowed. */
    size: ref,
    search,
    /** Cheapest first, by the size's sell price; only rates priced for that size. Needs `size`. */
    cheapest: z.boolean().optional(),
  }),
  z.object({
    topic: z.literal('AWAITING_INVOICE'),
    stage: z.enum(AWAITING_STAGES).nullable(),
    shipmentType,
    search,
  }),
  z.object({
    topic: z.literal('DEBIT_INVOICE'),
    status: z.enum(DEBIT_INVOICE_DISPLAY_STATUSES).nullable(),
    kind: z.enum(DEBIT_INVOICE_KINDS).nullable(),
    fromDate: day.nullable(),
    toDate: day.nullable(),
    search,
    code,
  }),
  z.object({
    topic: z.literal('BALANCE'),
    partyType: z.enum(LEDGER_PARTY_TYPES).nullable(),
    search,
  }),
  z.object({
    topic: z.literal('LEAD_FOLLOWUP'),
    due: z.enum(LEAD_FOLLOWUP_DUE).nullable(),
    search,
    /** Leads the person owns. */
    mine: z.boolean(),
  }),
  z.object({
    topic: z.literal('CONTACT'),
    /** The list to look in first; null looks in every one the person may open. */
    partyType: z.enum(LEDGER_PARTY_TYPES).nullable(),
    /** The company's name or code. A contact lookup needs one. */
    search: z.string().trim().min(1).max(ASSISTANT_SEARCH_MAX),
  }),
]);
export type AssistantPlan = z.infer<typeof assistantPlanSchema>;
/** A search the panel runs on one list endpoint: every plan but a contact lookup. */
export type AssistantListPlan = Exclude<AssistantPlan, { topic: 'CONTACT' }>;
export type AssistantContactPlan = Extract<AssistantPlan, { topic: 'CONTACT' }>;

/**
 * What the panel sends. `previous` is the last question and the search it
 * became, so "only sea" or "and last month?" can change that search instead
 * of starting again. Only its words are read again — never its ids.
 */
export const assistantAskSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Type a question first.')
    .max(ASSISTANT_QUESTION_MAX, `Keep the question under ${ASSISTANT_QUESTION_MAX} characters.`),
  previous: z
    .object({
      question: z.string().trim().min(1).max(ASSISTANT_QUESTION_MAX),
      plan: assistantPlanSchema,
    })
    .nullable()
    .default(null),
});
export type AssistantAskInput = z.input<typeof assistantAskSchema>;

export type AssistantAnswerDto =
  | {
      kind: 'SEARCH';
      plan: AssistantPlan;
      /** What was understood but could not be used, in words. */
      notes: string[];
    }
  | {
      /** Not a question about one of the person's lists. */
      kind: 'NOT_UNDERSTOOD';
    };

/** Whether the Assistant is set up, and which lists this person may ask about. */
export interface AssistantInfoDto {
  /** The AI is set up. My day works without it. */
  enabled: boolean;
  topics: AssistantTopic[];
  /** The price lists this person may open, for RATE. */
  rateModes: RateMode[];
  /** Today in the workspace's zone, for My day's "next 7 days". */
  today: string;
  /**
   * My day can be narrowed to the person's own work: they have an employee
   * record, and at least one of its lists shows them more than their own.
   */
  myDayMine: boolean;
}

// -------------------------------------------------- the list endpoint it runs

const DEBIT_INVOICE_KIND_WORD = { FREIGHT: 'Freight', OTHER: 'Other' } as const;

/**
 * The list endpoint a search runs on, under /api/tenant, with the same query
 * the screen itself would send. Shared, so the screen that runs it and the
 * test that proves it isolated cannot disagree about where it goes.
 */
export function assistantListPath(plan: AssistantListPlan, page: number, limit: number): string {
  // Built by hand: this package runs in the browser and in Node, and assumes neither.
  const pairs: [string, string][] = [
    ['page', String(page)],
    ['limit', String(limit)],
  ];
  const put = (key: string, value: string | null | undefined) => {
    if (value !== null && value !== undefined) pairs.push([key, value]);
  };
  const query = () => pairs.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&');
  put('search', plan.search);

  switch (plan.topic) {
    case 'QUOTATION':
      put('status', plan.status);
      put('polId', plan.pol?.id);
      put('podId', plan.pod?.id);
      put('salesmanId', plan.salesperson?.id);
      put('validFrom', plan.validFrom);
      put('validTo', plan.validTo);
      // Asked for everyone's, the server still narrows it without VIEW_ALL.
      put('mine', plan.mine && plan.salesperson === null ? 'true' : null);
      return `/cs/quotations?${query()}`;
    case 'INQUIRY':
      put('tab', plan.status === null ? plan.tab : null);
      put('status', plan.status);
      put('shipmentType', plan.shipmentType);
      put('polId', plan.pol?.id);
      put('podId', plan.pod?.id);
      put('salesmanId', plan.salesperson?.id);
      put('fromDate', plan.fromDate);
      put('toDate', plan.toDate);
      // Somebody's named inquiries are asked for among everyone's.
      put('scope', plan.mine && plan.salesperson === null ? 'OWN' : 'ALL');
      // Newest first, the way the Live Inquiry screen opens.
      put('sortBy', 'inquiryDate');
      put('sortOrder', 'desc');
      return `/sales/inquiries?${query()}`;
    case 'BOOKING':
      put('tab', plan.status === null ? plan.tab : null);
      put('status', plan.status);
      put('shipmentType', plan.shipmentType);
      put('polId', plan.pol?.id);
      put('podId', plan.pod?.id);
      put('salesmanId', plan.salesperson?.id);
      put('fromDate', plan.fromDate);
      put('toDate', plan.toDate);
      put('scope', plan.mine && plan.salesperson === null ? 'OWN' : 'ALL');
      return `/cs/bookings?${query()}`;
    case 'RATE':
      // The Price List: published rates, valid today, on the selling side.
      put('mode', plan.mode);
      put('polIds', plan.pol?.id);
      put('podIds', plan.pod?.id);
      put('carrierId', plan.carrier?.id);
      // Cheapest first: only rates priced for the size, ordered by that price.
      put('priceTierId', plan.cheapest === true && plan.size !== null ? plan.size.id : null);
      return `/purchase/price-list?${query()}`;
    case 'AWAITING_INVOICE':
      put('stage', plan.stage);
      put('shipmentType', plan.shipmentType);
      return `/accounts/awaiting-freight-inv?${query()}`;
    case 'DEBIT_INVOICE':
      put('status', plan.status);
      put('kind', plan.kind);
      put('fromDate', plan.fromDate);
      put('toDate', plan.toDate);
      return `/accounts/debit-invoices?${query()}`;
    case 'BALANCE':
      put('partyType', plan.partyType);
      return `/accounts/receivable-payable?${query()}`;
    case 'LEAD_FOLLOWUP':
      put('due', plan.due);
      put('mine', plan.mine ? 'true' : null);
      return `/sales/lead-followups/due?${query()}`;
  }
}

/** A contact lookup's first step: the companies of one kind matching the name. */
export function assistantContactListPath(plan: AssistantContactPlan, partyType: LedgerPartyType, limit: number): string {
  return `${ASSISTANT_CONTACT_LIST[partyType]}?page=1&limit=${limit}&search=${encodeURIComponent(plan.search)}`;
}

/** Its second: one company's contact persons, the active ones. */
export function assistantContactPicsPath(partyType: LedgerPartyType, id: string): string {
  return `${ASSISTANT_CONTACT_LIST[partyType]}/${encodeURIComponent(id)}/pics?page=1&limit=10&isActive=true`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "1 Dec 2026", for a filter chip. */
function dayWords(value: string): string {
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1] ?? ''} ${y}`;
}

function rangeWords(from: string | null, to: string | null): string | null {
  if (from !== null && to !== null) return from === to ? dayWords(from) : `${dayWords(from)} – ${dayWords(to)}`;
  if (from !== null) return `From ${dayWords(from)}`;
  if (to !== null) return `Up to ${dayWords(to)}`;
  return null;
}

/** Where from and where to, as one chip each. */
function laneChips(pol: AssistantRef | null, pod: AssistantRef | null): (string | null)[] {
  return [pol === null ? null : `From ${pol.name}`, pod === null ? null : `To ${pod.name}`];
}

/**
 * The search in words, one chip each — how the person checks what was
 * understood before trusting the answer.
 */
export function assistantPlanChips(plan: AssistantPlan): string[] {
  const chips: (string | null)[] = [];
  switch (plan.topic) {
    case 'QUOTATION': {
      const valid = rangeWords(plan.validFrom, plan.validTo);
      chips.push(
        plan.status === null ? null : QUOTATION_STATUS_LABEL[plan.status],
        ...laneChips(plan.pol, plan.pod),
        plan.salesperson?.name ?? null,
        valid === null ? null : `Valid until ${valid}`,
        plan.mine && plan.salesperson === null ? 'Yours only' : null,
      );
      break;
    }
    case 'INQUIRY':
      chips.push(
        plan.status !== null
          ? INQUIRY_STATUS_LABEL[plan.status]
          : plan.tab === null
            ? null
            : INQUIRY_TAB_LABEL[plan.tab],
        plan.shipmentType === null ? null : SHIPMENT_TYPE_LABEL[plan.shipmentType],
        ...laneChips(plan.pol, plan.pod),
        plan.salesperson?.name ?? null,
        rangeWords(plan.fromDate, plan.toDate),
        plan.mine && plan.salesperson === null ? 'Yours only' : null,
      );
      break;
    case 'BOOKING':
      chips.push(
        plan.status !== null
          ? SHIPMENT_STATUS_LABEL[plan.status]
          : plan.tab === null
            ? null
            : SHIPMENT_LIST_TAB_LABEL[plan.tab],
        plan.shipmentType === null ? null : SHIPMENT_TYPE_LABEL[plan.shipmentType],
        ...laneChips(plan.pol, plan.pod),
        plan.salesperson?.name ?? null,
        rangeWords(plan.fromDate, plan.toDate),
        plan.mine && plan.salesperson === null ? 'Yours only' : null,
      );
      break;
    case 'RATE':
      chips.push(
        RATE_MODE_LABEL[plan.mode],
        ...laneChips(plan.pol, plan.pod),
        plan.carrier?.name ?? null,
        plan.size?.name ?? null,
        plan.cheapest === true && plan.size !== null ? 'Cheapest first' : null,
      );
      break;
    case 'AWAITING_INVOICE':
      chips.push(
        plan.stage === null ? null : AWAITING_STAGE_LABEL[plan.stage],
        plan.shipmentType === null ? null : SHIPMENT_TYPE_LABEL[plan.shipmentType],
      );
      break;
    case 'DEBIT_INVOICE':
      chips.push(
        plan.status === null ? null : DEBIT_INVOICE_DISPLAY_STATUS_LABEL[plan.status],
        plan.kind === null ? null : DEBIT_INVOICE_KIND_WORD[plan.kind],
        rangeWords(plan.fromDate, plan.toDate),
      );
      break;
    case 'BALANCE':
      chips.push(plan.partyType === null ? null : `${LEDGER_PARTY_LABEL[plan.partyType]}s`);
      break;
    case 'LEAD_FOLLOWUP':
      chips.push(plan.due === null ? null : LEAD_FOLLOWUP_DUE_LABEL[plan.due], plan.mine ? 'Yours only' : null);
      break;
    case 'CONTACT':
      chips.push(plan.partyType === null ? null : `${LEDGER_PARTY_LABEL[plan.partyType]}s`);
      break;
  }
  chips.push(plan.search === null ? null : `“${plan.search}”`);
  return chips.filter((chip): chip is string => chip !== null);
}

// ------------------------------------------------------------------ My day

/** n days after a YYYY-MM-DD day. */
function addDays(value: string, n: number): string {
  return new Date(Date.parse(`${value}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export interface AssistantMyDayItem {
  /** What the count is of, read after the number. */
  label: string;
  plan: AssistantListPlan;
}

/**
 * My day: what is waiting on somebody, in one look. No AI — a fixed set of
 * searches, each one a filter its own screen already has, counted by that
 * screen's own endpoint. The person sees only the lines for lists they may
 * open, and each line counts only the records they may see.
 *
 * `mine` narrows it to the person's own work, the way each list's own "mine"
 * does. Invoices belong to nobody in particular, so they are counted under
 * everyone's only.
 */
export function assistantMyDay(today: string, mine = false): AssistantMyDayItem[] {
  const none = { pol: null, pod: null, salesperson: null, search: null } as const;
  const booking = (status: 'BOOKING_RECEIVED' | 'VESSEL_PROPOSED'): AssistantListPlan => ({
    topic: 'BOOKING',
    tab: null,
    status,
    shipmentType: null,
    fromDate: null,
    toDate: null,
    mine,
    ...none,
  });
  const quotation = (validFrom: string | null, validTo: string | null): AssistantListPlan => ({
    topic: 'QUOTATION',
    status: 'SENT',
    validFrom,
    validTo,
    mine,
    ...none,
  });
  return [
    { label: 'Follow-ups overdue', plan: { topic: 'LEAD_FOLLOWUP', due: 'OVERDUE', search: null, mine } },
    { label: 'Follow-ups due today', plan: { topic: 'LEAD_FOLLOWUP', due: 'TODAY', search: null, mine } },
    {
      label: 'New inquiries not worked on yet',
      plan: {
        topic: 'INQUIRY',
        tab: null,
        status: 'OPEN',
        shipmentType: null,
        fromDate: null,
        toDate: null,
        mine,
        ...none,
      },
    },
    { label: 'Sent quotations ending in the next 7 days', plan: quotation(today, addDays(today, 7)) },
    { label: 'Quotations waiting for the customer', plan: quotation(null, null) },
    { label: 'Bookings that need a vessel proposed', plan: booking('BOOKING_RECEIVED') },
    { label: 'Bookings waiting for the customer to approve the vessel', plan: booking('VESSEL_PROPOSED') },
    ...(mine
      ? []
      : [
          {
            label: 'Shipments ready to invoice',
            plan: { topic: 'AWAITING_INVOICE', stage: 'READY', shipmentType: null, search: null } as const,
          },
          {
            label: 'Unpaid invoices',
            plan: {
              topic: 'DEBIT_INVOICE',
              status: 'UNPAID',
              kind: null,
              fromDate: null,
              toDate: null,
              search: null,
            } as const,
          },
        ]),
  ];
}

/** The lists whose My day lines are left out under "Mine". */
export const ASSISTANT_MY_DAY_TEAM_ONLY: readonly AssistantTopic[] = ['AWAITING_INVOICE', 'DEBIT_INVOICE'];
