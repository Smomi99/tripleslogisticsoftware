import { READY_TO_INVOICE_STATUSES, REMINDER_HOUR } from '@ff/shared';

import type { Prisma, RateMode, ShipmentStatus } from '../generated/prisma/client';
import { logger } from './logger';
import {
  createNotifications,
  loadStaff,
  type NotificationDraft,
  recipientsOf,
  recordInList,
  recordsInList,
  type Staff,
  type Target,
} from './notify';
import { prisma } from './prisma';
import { dayIn, nextDay, startOfDayIn } from './tenant-day';
import { type TenantDb, withTenant } from './tenant-client';

/**
 * The date reminders (owner request, 2026-12-17).
 *
 * Once a day, from 9:00 in the workspace's own time zone, every check below
 * looks at today's dates and makes a notification for each person a date
 * concerns. Each is in the bell and is its own push, and opens the record it
 * names: its own page, or its list searched to its code (owner, 2026-12-20).
 *
 * Every check reads the same fields the screen it points at shows, and is
 * told only to people who can open that screen (lib/notify.ts). A dedupe key
 * — kind, record, day — makes running a check twice harmless, so a restart,
 * or two API containers, never tells anyone twice.
 */

/** The reminders are made between 9:00 and this hour; after it they wait for tomorrow. */
const LAST_HOUR = 18;
const TICK_MS = 5 * 60_000;

/** A calendar day ("2026-12-17") as the Date a @db.Date column holds. */
const asDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

function addDays(day: string, days: number): string {
  const at = asDate(day);
  at.setUTCDate(at.getUTCDate() + days);
  return isoDay(at);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-12-17" → "17 Dec", the way a reminder names a day. */
function shortDay(day: string): string {
  const [, month, date] = day.split('-');
  return `${date} ${MONTHS[Number(month) - 1] ?? ''}`;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The hour on the workspace's clock. */
function hourIn(zone: string, at: Date): number {
  try {
    const text = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(at);
    return Number(text);
  } catch {
    return at.getUTCHours();
  }
}

/** "HH:mm" on the workspace's clock. */
function timeIn(zone: string, at: Date): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  } catch {
    return at.toISOString().slice(11, 16);
  }
}

/** One reminder and who it goes to. */
interface Reminder {
  draft: NotificationDraft;
  target: Target;
}

interface Today {
  /** The workspace's today. */
  day: string;
  zone: string;
  now: Date;
}

/** A booking that is still going somewhere. */
const LIVE_SHIPMENT: Prisma.ShipmentWhereInput = {
  deletedAt: null,
  status: { notIn: ['CANCELLED', 'REJECTED', 'SHORT_CLOSED'] },
};

/** Booked and approved, cargo not all in yet. */
const BEFORE_CARGO_RECEIVED: ShipmentStatus[] = [
  'BOOKING_RECEIVED',
  'VESSEL_PROPOSED',
  'APPROVED_FOR_SHIPMENT',
  'SO_ISSUED',
  'SO_SKIPPED',
  'PART_RECEIVED',
];

/** A booking's own people (§4 rule 10): who made it and its inquiry's salesperson. */
function bookingOwners(shipment: {
  createdBy: bigint | null;
  quotation: { inquiry: { salesmanId: bigint | null } };
}): Pick<Target, 'ownerUserIds' | 'ownerEmployeeIds'> {
  return { ownerUserIds: [shipment.createdBy], ownerEmployeeIds: [shipment.quotation.inquiry.salesmanId] };
}

const BOOKING_OWNER_SELECT = {
  createdBy: true,
  quotation: { select: { inquiry: { select: { salesmanId: true } } } },
} as const;

/** Where a booking opens. */
const bookingUrl = (id: bigint): string => `/cs/shipment-booking/${id.toString()}`;

// ===========================================================================
// Sales: follow-ups and quotations
// ===========================================================================

const OPEN_LEAD_STATUSES = ['NEW', 'QUALIFIED', 'RATE_REQUESTED', 'QUOTED', 'NEGOTIATION'] as const;
const OPEN_INQUIRY_STATUSES = ['OPEN', 'RFQ_SENT', 'PRICED', 'QUOTED'] as const;

/** Sales lead follow-ups due today, and those due yesterday that nobody logged. */
async function leadFollowups(db: TenantDb, t: Today): Promise<Reminder[]> {
  const yesterday = addDays(t.day, -1);
  const leads = await db.salesLead.findMany({
    where: {
      deletedAt: null,
      isActive: true,
      status: { in: [...OPEN_LEAD_STATUSES] },
      nextFollowupDate: { in: [asDate(t.day), asDate(yesterday)] },
    },
    select: { id: true, code: true, name: true, ownerId: true, createdBy: true, nextFollowupDate: true },
  });
  return leads.map((lead) => {
    const due = lead.nextFollowupDate !== null && isoDay(lead.nextFollowupDate) === t.day;
    return {
      draft: {
        kind: due ? 'LEAD_FOLLOWUP_DUE' : 'LEAD_FOLLOWUP_OVERDUE',
        title: due ? `Follow up today: ${lead.name}` : `Follow-up missed: ${lead.name}`,
        body: due ? `Sales lead ${lead.code}.` : `Sales lead ${lead.code} was due yesterday.`,
        url: recordInList('/sales/sales-lead-followup', lead.code),
        dedupeKey: `${due ? 'LEAD_FOLLOWUP_DUE' : 'LEAD_FOLLOWUP_OVERDUE'}:${lead.id.toString()}:${t.day}`,
      },
      // The lead's owner; one with no owner yet belongs to whoever entered it.
      target: {
        feature: 'SALES.SALES_LEAD_FOLLOWUP',
        audience: 'OWNER',
        ownerEmployeeIds: [lead.ownerId],
        ownerUserIds: lead.ownerId === null ? [lead.createdBy] : [],
      },
    };
  });
}

/**
 * The follow-ups whose latest entry names today as the next one — the latest,
 * because a later follow-up replaces the date an earlier one set.
 */
function latestPerParent<T extends { parentId: bigint }>(rows: readonly T[]): Map<string, T> {
  const out = new Map<string, T>();
  for (const row of rows) if (!out.has(row.parentId.toString())) out.set(row.parentId.toString(), row);
  return out;
}

async function inquiryFollowups(db: TenantDb, t: Today): Promise<Reminder[]> {
  const candidates = await db.inquiryFollowup.findMany({
    where: {
      deletedAt: null,
      nextFollowupDate: asDate(t.day),
      inquiry: { deletedAt: null, status: { in: [...OPEN_INQUIRY_STATUSES] } },
    },
    select: { inquiryId: true },
  });
  if (candidates.length === 0) return [];
  const all = await db.inquiryFollowup.findMany({
    where: { deletedAt: null, inquiryId: { in: candidates.map((c) => c.inquiryId) } },
    orderBy: [{ followupDate: 'desc' }, { id: 'desc' }],
    select: {
      inquiryId: true,
      nextFollowupDate: true,
      inquiry: { select: { id: true, code: true, salesmanId: true, createdBy: true, customer: { select: { name: true } } } },
    },
  });
  const latest = latestPerParent(all.map((f) => ({ ...f, parentId: f.inquiryId })));
  return [...latest.values()]
    .filter((f) => f.nextFollowupDate !== null && isoDay(f.nextFollowupDate) === t.day)
    .map(({ inquiry }) => ({
      draft: {
        kind: 'INQUIRY_FOLLOWUP_DUE',
        title: `Follow up today: ${inquiry.customer.name}`,
        body: `Inquiry ${inquiry.code}.`,
        url: recordInList('/sales/inquiry', inquiry.code),
        dedupeKey: `INQUIRY_FOLLOWUP_DUE:${inquiry.id.toString()}:${t.day}`,
      },
      target: {
        feature: 'SALES.INQUIRY',
        audience: 'OWNER',
        ownerEmployeeIds: [inquiry.salesmanId],
        ownerUserIds: inquiry.salesmanId === null ? [inquiry.createdBy] : [],
      },
    }));
}

const QUOTATION_OWNER_SELECT = {
  id: true,
  code: true,
  createdBy: true,
  validityDate: true,
  customer: { select: { name: true } },
  inquiry: { select: { salesmanId: true } },
} as const;

/** A quotation's own people: who made it and its inquiry's salesperson. */
const quotationTarget = (q: { createdBy: bigint | null; inquiry: { salesmanId: bigint | null } }): Target => ({
  feature: 'CUSTOMER_SERVICE.QUOTATION',
  audience: 'OWNER',
  ownerUserIds: [q.createdBy],
  ownerEmployeeIds: [q.inquiry.salesmanId],
});

async function quotationFollowups(db: TenantDb, t: Today): Promise<Reminder[]> {
  const candidates = await db.quotationFollowup.findMany({
    where: { deletedAt: null, nextFollowupDate: asDate(t.day), quotation: { deletedAt: null, status: 'SENT' } },
    select: { quotationId: true },
  });
  if (candidates.length === 0) return [];
  const all = await db.quotationFollowup.findMany({
    where: { deletedAt: null, quotationId: { in: candidates.map((c) => c.quotationId) } },
    orderBy: [{ followupDate: 'desc' }, { id: 'desc' }],
    select: { quotationId: true, nextFollowupDate: true, quotation: { select: QUOTATION_OWNER_SELECT } },
  });
  const latest = latestPerParent(all.map((f) => ({ ...f, parentId: f.quotationId })));
  return [...latest.values()]
    .filter((f) => f.nextFollowupDate !== null && isoDay(f.nextFollowupDate) === t.day)
    .map(({ quotation }) => ({
      draft: {
        kind: 'QUOTATION_FOLLOWUP_DUE',
        title: `Follow up today: ${quotation.customer.name}`,
        body: `Quotation ${quotation.code}.`,
        url: `/cs/quotation/${quotation.id.toString()}`,
        dedupeKey: `QUOTATION_FOLLOWUP_DUE:${quotation.id.toString()}:${t.day}`,
      },
      target: quotationTarget(quotation),
    }));
}

/** Sent quotations whose validity ends within 3 days. Told once per validity date. */
async function quotationsEnding(db: TenantDb, t: Today): Promise<Reminder[]> {
  const quotations = await db.quotation.findMany({
    where: {
      deletedAt: null,
      status: 'SENT',
      validityDate: { gte: asDate(t.day), lte: asDate(addDays(t.day, 3)) },
    },
    select: QUOTATION_OWNER_SELECT,
  });
  return quotations.map((q) => {
    const ends = isoDay(q.validityDate as Date);
    return {
      draft: {
        kind: 'QUOTATION_ENDING',
        title: ends === t.day ? `Quotation ends today: ${q.customer.name}` : `Quotation ends ${shortDay(ends)}: ${q.customer.name}`,
        body: `${q.code} is valid to ${shortDay(ends)}. Follow up, or extend it.`,
        url: `/cs/quotation/${q.id.toString()}`,
        dedupeKey: `QUOTATION_ENDING:${q.id.toString()}:${ends}`,
      },
      target: quotationTarget(q),
    };
  });
}

// ===========================================================================
// Bookings: cut-offs, handover, sailing and arrival
// ===========================================================================

/** Cargo, SI and VGM cut-offs on approved schedules, the day before and on the day. */
async function cutoffs(db: TenantDb, t: Today): Promise<Reminder[]> {
  const tomorrow = nextDay(t.day);
  const from = startOfDayIn(t.day, t.zone);
  const until = startOfDayIn(nextDay(tomorrow), t.zone);
  const days = [asDate(t.day), asDate(tomorrow)];
  const schedules = await db.shipmentSchedule.findMany({
    where: {
      deletedAt: null,
      status: 'APPROVED',
      shipment: { ...LIVE_SHIPMENT, milestones: { none: { kind: 'DEPARTED', deletedAt: null } } },
      OR: [{ cutOffDate: { gte: from, lt: until } }, { siDate: { in: days } }, { vgmDate: { in: days } }],
    },
    select: {
      id: true,
      cutOffDate: true,
      siDate: true,
      vgmDate: true,
      shipment: { select: { id: true, code: true, customer: { select: { name: true } }, ...BOOKING_OWNER_SELECT } },
    },
  });
  const dayOf = dayIn(t.zone);
  const out: Reminder[] = [];
  for (const s of schedules) {
    const marks: { what: string; key: string; day: string; time?: string }[] = [];
    if (s.cutOffDate !== null) marks.push({ what: 'Cargo cut-off', key: 'CARGO', day: dayOf(s.cutOffDate), time: timeIn(t.zone, s.cutOffDate) });
    if (s.siDate !== null) marks.push({ what: 'SI cut-off', key: 'SI', day: isoDay(s.siDate) });
    if (s.vgmDate !== null) marks.push({ what: 'VGM cut-off', key: 'VGM', day: isoDay(s.vgmDate) });
    for (const mark of marks) {
      if (mark.day !== t.day && mark.day !== tomorrow) continue;
      const when = mark.day === t.day ? 'today' : 'tomorrow';
      out.push({
        draft: {
          kind: 'CUTOFF',
          title: `${mark.what} ${when}${mark.time === undefined ? '' : ` ${mark.time}`}: ${s.shipment.code}`,
          body: s.shipment.customer.name,
          url: bookingUrl(s.shipment.id),
          dedupeKey: `CUTOFF:${s.id.toString()}:${mark.key}:${mark.day}:${when}`,
        },
        target: { feature: 'CUSTOMER_SERVICE.CARGO_BOOKING', audience: 'TEAM', rowScoped: true, ...bookingOwners(s.shipment) },
      });
    }
  }
  return out;
}

/** Cargo the customer hands over today, on bookings still waiting for it. */
async function goodsHandover(db: TenantDb, t: Today): Promise<Reminder[]> {
  const bookings = await db.shipment.findMany({
    where: { deletedAt: null, status: { in: BEFORE_CARGO_RECEIVED }, goodsHandoverDate: asDate(t.day) },
    select: { id: true, code: true, customer: { select: { name: true } } },
  });
  return bookings.map((b) => ({
    draft: {
      kind: 'GOODS_HANDOVER',
      title: `Cargo handover today: ${b.code}`,
      body: b.customer.name,
      url: recordInList('/operation/cargo-receipt', b.code),
      dedupeKey: `GOODS_HANDOVER:${b.id.toString()}:${t.day}`,
    },
    target: { feature: 'OPERATION.CARGO_RECEIPT', audience: 'TEAM' },
  }));
}

/** Export bookings whose ETD was yesterday with no on-board (Departed) confirmation. */
async function onBoardMissing(db: TenantDb, t: Today): Promise<Reminder[]> {
  const bookings = await db.shipment.findMany({
    where: {
      ...LIVE_SHIPMENT,
      etd: asDate(addDays(t.day, -1)),
      status: { notIn: ['CANCELLED', 'REJECTED', 'SHORT_CLOSED', 'BOOKING_RECEIVED', 'VESSEL_PROPOSED'] },
      quotation: { movementType: 'OUTBOUND' },
      milestones: { none: { kind: 'DEPARTED', deletedAt: null } },
    },
    select: { id: true, code: true, shipmentType: true, customer: { select: { name: true } } },
  });
  return bookings.map((b) => ({
    draft: {
      kind: 'ON_BOARD_MISSING',
      title: `Sailed? No on-board confirmation: ${b.code}`,
      body: `${b.customer.name}. ETD was yesterday.`,
      url: recordInList(b.shipmentType === 'AIR' ? '/cs/depart-arrive/onboard-air' : '/cs/depart-arrive/onboard-sea', b.code),
      dedupeKey: `ON_BOARD_MISSING:${b.id.toString()}:${t.day}`,
    },
    target: { feature: 'CUSTOMER_SERVICE.DEPART_ARRIVE', audience: 'TEAM' },
  }));
}

/** Import arrivals: due in 2 days, or due yesterday and not confirmed arrived. */
async function arrivals(db: TenantDb, t: Today): Promise<Reminder[]> {
  const soon = addDays(t.day, 2);
  const yesterday = addDays(t.day, -1);
  const window = (day: string) => ({ gte: startOfDayIn(day, t.zone), lt: startOfDayIn(nextDay(day), t.zone) });
  const advises = await db.shipmentAdvise.findMany({
    where: {
      status: 'SENT',
      deletedAt: null,
      shipment: { ...LIVE_SHIPMENT, quotation: { movementType: 'INBOUND' } },
      OR: [
        { eta: window(soon) },
        { eta: window(yesterday), shipment: { milestones: { none: { kind: 'ARRIVED', deletedAt: null } } } },
      ],
    },
    select: {
      id: true,
      houseBlNo: true,
      eta: true,
      shipment: { select: { code: true, shipmentType: true, customer: { select: { name: true } } } },
    },
  });
  const dayOf = dayIn(t.zone);
  return advises.map((a) => {
    const arriving = a.eta !== null && dayOf(a.eta) === soon;
    const kind = arriving ? 'ARRIVAL_SOON' : 'ARRIVAL_MISSING';
    return {
      draft: {
        kind,
        title: arriving ? `Arriving ${shortDay(soon)}: ${a.shipment.code}` : `Arrived? Not confirmed: ${a.shipment.code}`,
        body: arriving
          ? `${a.shipment.customer.name}, HBL ${a.houseBlNo}.`
          : `${a.shipment.customer.name}, HBL ${a.houseBlNo}. ETA was yesterday.`,
        url: recordInList(
          a.shipment.shipmentType === 'AIR' ? '/cs/depart-arrive/arrival-air' : '/cs/depart-arrive/arrival-sea',
          a.shipment.code,
        ),
        dedupeKey: `${kind}:${a.id.toString()}:${t.day}`,
      },
      target: { feature: 'CUSTOMER_SERVICE.DEPART_ARRIVE', audience: 'TEAM' },
    };
  });
}

// ===========================================================================
// Documentation
// ===========================================================================

const SENT_ADVISE = { status: 'SENT' as const, deletedAt: null };

/** Export bookings that sailed yesterday with no Shipment Advise sent. */
async function adviseNotSent(db: TenantDb, t: Today): Promise<Reminder[]> {
  const bookings = await db.shipment.findMany({
    where: {
      ...LIVE_SHIPMENT,
      etd: asDate(addDays(t.day, -1)),
      status: { notIn: ['CANCELLED', 'REJECTED', 'SHORT_CLOSED', 'BOOKING_RECEIVED', 'VESSEL_PROPOSED'] },
      quotation: { movementType: 'OUTBOUND' },
      advises: { none: SENT_ADVISE },
      adviseBookings: { none: { releasedAt: null, deletedAt: null, advise: SENT_ADVISE } },
    },
    select: { id: true, code: true, shipmentType: true, customer: { select: { name: true } } },
  });
  return bookings.map((b) => ({
    draft: {
      kind: 'ADVISE_NOT_SENT',
      title: `Shipment Advise not sent: ${b.code}`,
      body: `${b.customer.name}. ETD was yesterday.`,
      url: recordInList(
        b.shipmentType === 'AIR' ? '/documentation/shipment-advise-air' : '/documentation/shipment-advise-sea',
        b.code,
      ),
      dedupeKey: `ADVISE_NOT_SENT:${b.id.toString()}:${t.day}`,
    },
    target: { feature: 'DOCUMENTATION.SHIPMENT_ADVISE', audience: 'TEAM' },
  }));
}

/**
 * Export bills advised with an ETD 2 days ago and still not issued on BL Print
 * — the same rule as the BB Report's "not issued yet" warning.
 */
async function blNotIssued(db: TenantDb, t: Today): Promise<Reminder[]> {
  const day = addDays(t.day, -2);
  const liveDraft = { deletedAt: null, cancelledAt: null };
  const advises = await db.shipmentAdvise.findMany({
    where: {
      ...SENT_ADVISE,
      shipment: { ...LIVE_SHIPMENT, quotation: { movementType: 'OUTBOUND' } },
      blDrafts: { none: { ...liveDraft, issuedAt: { not: null } } },
      OR: [
        { etd: { gte: startOfDayIn(day, t.zone), lt: startOfDayIn(nextDay(day), t.zone) } },
        { etd: null, shipment: { etd: asDate(day) } },
      ],
    },
    select: { id: true, houseBlNo: true, shipment: { select: { code: true, customer: { select: { name: true } } } } },
  });
  return advises.map((a) => ({
    draft: {
      kind: 'BL_NOT_ISSUED',
      title: `Bill not issued: ${a.houseBlNo}`,
      body: `${a.shipment.code}, ${a.shipment.customer.name}. Sailed ${shortDay(day)}.`,
      url: recordInList('/documentation/bl-print', a.shipment.code),
      dedupeKey: `BL_NOT_ISSUED:${a.id.toString()}:${t.day}`,
    },
    target: { feature: 'DOCUMENTATION.BL_PRINT', audience: 'TEAM' },
  }));
}

// ===========================================================================
// Purchase, Accounts
// ===========================================================================

const RATE_SCREENS: Record<RateMode, { feature: string; url: string; label: string }> = {
  SEA_FCL: { feature: 'PURCHASE.SEA_FREIGHT_FCL', url: '/purchase/sea-freight-fcl', label: 'Sea FCL' },
  SEA_LCL: { feature: 'PURCHASE.SEA_FREIGHT_LCL', url: '/purchase/sea-freight-lcl', label: 'Sea LCL' },
  AIR: { feature: 'PURCHASE.AIR_FREIGHT_PURCHASE', url: '/purchase/air-freight-purchase', label: 'Air' },
};

/** Published rates ending in 7 days, and those that ended yesterday: one line per mode. */
async function rates(db: TenantDb, t: Today): Promise<Reminder[]> {
  const ending = asDate(addDays(t.day, 7));
  const ended = asDate(addDays(t.day, -1));
  const select = { id: true, mode: true, code: true } as const;
  const [soon, gone] = await Promise.all([
    db.freightRate.findMany({
      where: { deletedAt: null, isActive: true, status: 'PUBLISHED', validTo: ending },
      select,
    }),
    // The nightly expiry may already have marked yesterday's rates EXPIRED.
    db.freightRate.findMany({
      where: { deletedAt: null, isActive: true, status: { in: ['PUBLISHED', 'EXPIRED'] }, validTo: ended },
      select,
    }),
  ]);
  type RateRow = { id: bigint; mode: RateMode; code: string };
  /** Each mode's rates: one line per mode. */
  const byMode = (rows: readonly RateRow[]): [RateMode, RateRow[]][] => {
    const out = new Map<RateMode, RateRow[]>();
    for (const row of rows) out.set(row.mode, [...(out.get(row.mode) ?? []), row]);
    return [...out.entries()];
  };
  const target = (mode: RateMode): Target => ({
    feature: RATE_SCREENS[mode].feature,
    audience: 'TEAM',
    alsoRequires: `${RATE_SCREENS[mode].feature}.EDIT`,
  });
  /** One rate opens on itself; several open their screen showing just them. */
  const urlOf = (mode: RateMode, found: readonly RateRow[]): string =>
    found.length === 1 && found[0] !== undefined
      ? recordInList(RATE_SCREENS[mode].url, found[0].code)
      : recordsInList(RATE_SCREENS[mode].url, found.map((r) => r.id));
  return [
    ...byMode(soon).map(([mode, found]) => ({
      draft: {
        kind: 'RATES_ENDING' as const,
        title: `${plural(found.length, `${RATE_SCREENS[mode].label} rate`)} ${found.length === 1 ? 'ends' : 'end'} in 7 days`,
        body:
          found.length === 1
            ? `${found[0]?.code ?? ''} is valid to ${shortDay(addDays(t.day, 7))}. Renew it before it leaves the Price List.`
            : `Valid to ${shortDay(addDays(t.day, 7))}. Renew them before they leave the Price List.`,
        url: urlOf(mode, found),
        dedupeKey: `RATES_ENDING:${mode}:${t.day}`,
      },
      target: target(mode),
    })),
    ...byMode(gone).map(([mode, found]) => ({
      draft: {
        kind: 'RATES_ENDED' as const,
        title: `${plural(found.length, `${RATE_SCREENS[mode].label} rate`)} ended last night`,
        body:
          found.length === 1
            ? `${found[0]?.code ?? ''} is off the Price List until renewed.`
            : 'They are off the Price List until renewed.',
        url: urlOf(mode, found),
        dedupeKey: `RATES_ENDED:${mode}:${t.day}`,
      },
      target: target(mode),
    })),
  ];
}

/**
 * Shipments ready to invoice that have waited 3 days or more since their
 * advise was sent, with no issued freight invoice — Awaiting Freight Inv's own
 * rule. One line a day for the team.
 */
async function readyToInvoice(db: TenantDb, t: Today): Promise<Reminder[]> {
  const before = new Date(t.now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const sentBefore = { ...SENT_ADVISE, sentAt: { lte: before } };
  const where: Prisma.ShipmentWhereInput = {
    deletedAt: null,
    status: { in: [...READY_TO_INVOICE_STATUSES] },
    debitInvoices: { none: { kind: 'FREIGHT', status: 'ISSUED', deletedAt: null } },
    OR: [{ advises: { some: sentBefore } }, { adviseBookings: { some: { releasedAt: null, deletedAt: null, advise: sentBefore } } }],
  };
  const found = await db.shipment.findMany({ where, select: { id: true, code: true }, orderBy: { id: 'asc' } });
  const count = found.length;
  if (count === 0) return [];
  // One shipment opens on itself; several open the list showing just them.
  const only = count === 1 ? (found[0] ?? null) : null;
  return [
    {
      draft: {
        kind: 'READY_TO_INVOICE',
        title: `${plural(count, 'shipment')} waiting 3+ days for the freight invoice`,
        body:
          only === null
            ? 'Their Shipment Advise went out 3 or more days ago.'
            : `${only.code}. Its Shipment Advise went out 3 or more days ago.`,
        url:
          only === null
            ? recordsInList('/accounts/awaiting-freight-inv', found.map((s) => s.id))
            : recordInList('/accounts/awaiting-freight-inv', only.code),
        dedupeKey: `READY_TO_INVOICE:${t.day}`,
      },
      target: { feature: 'ACCOUNTS.AWAITING_FREIGHT_INV', audience: 'TEAM' },
    },
  ];
}

/** TA/DA claims submitted 2 or more days ago and still not decided. */
async function taDaWaiting(db: TenantDb, t: Today): Promise<Reminder[]> {
  const before = new Date(t.now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const where: Prisma.TaDaClaimWhereInput = { deletedAt: null, status: 'SUBMITTED', submittedAt: { lte: before } };
  const found = await db.taDaClaim.findMany({ where, select: { id: true }, orderBy: { id: 'asc' } });
  const count = found.length;
  if (count === 0) return [];
  // One claim opens on its own page; several open the list showing just them.
  const only = count === 1 ? (found[0] ?? null) : null;
  return [
    {
      draft: {
        kind: 'TA_DA_WAITING',
        title: `${plural(count, 'TA/DA claim')} waiting for approval`,
        body: 'Submitted 2 or more days ago.',
        url: only === null ? recordsInList('/accounts/ta-da', found.map((c) => c.id)) : `/accounts/ta-da/${only.id.toString()}`,
        dedupeKey: `TA_DA_WAITING:${t.day}`,
      },
      target: { feature: 'ACCOUNTS.TA_DA', audience: 'TEAM', alsoRequires: 'ACCOUNTS.TA_DA.APPROVE' },
    },
  ];
}

const CHECKS: readonly ((db: TenantDb, t: Today) => Promise<Reminder[]>)[] = [
  leadFollowups,
  inquiryFollowups,
  quotationFollowups,
  quotationsEnding,
  cutoffs,
  goodsHandover,
  onBoardMissing,
  arrivals,
  adviseNotSent,
  blNotIssued,
  rates,
  readyToInvoice,
  taDaWaiting,
];

// ===========================================================================
// Push: one per reminder
// ===========================================================================

/**
 * Each reminder is its own push, so a tap opens the record it is about
 * (owner, 2026-12-20: a push opens the one thing it names, never a list).
 * Reminders are made from 9:00, so they are pushed as they are made; one left
 * unpushed from an earlier day is not pushed at all, as it is stale by now.
 */
async function releasePushes(db: TenantDb, t: Today): Promise<number> {
  const dayStart = startOfDayIn(t.day, t.zone);
  await db.notification.updateMany({
    where: { instant: false, pushStatus: 'PENDING', deletedAt: null, createdAt: { lt: dayStart } },
    data: { pushStatus: 'SKIPPED' },
  });
  const released = await db.notification.updateMany({
    where: { instant: false, pushStatus: 'PENDING', deletedAt: null, createdAt: { gte: dayStart } },
    data: { instant: true },
  });
  return released.count;
}

// ===========================================================================
// Running it
// ===========================================================================

/**
 * Makes one workspace's reminders for its today and hands them to push.
 * Exported so a test can run it for a fixed moment.
 *
 * Each step is its own short transaction, so a large workspace never holds one
 * open past its timeout; the dedupe keys make a step that fails halfway safe
 * to run again.
 */
export async function runReminders(
  tenantId: bigint,
  zone: string,
  now: Date = new Date(),
): Promise<{ reminders: number; pushed: number }> {
  const t: Today = { day: dayIn(zone)(now), zone, now };
  const staff: Staff[] = await withTenant(tenantId, (db) => loadStaff(db));
  const items: { draft: NotificationDraft; recipients: bigint[] }[] = [];
  for (const check of CHECKS) {
    for (const reminder of await withTenant(tenantId, (db) => check(db, t))) {
      const recipients = recipientsOf(staff, reminder.target);
      if (recipients.length > 0) items.push({ draft: reminder.draft, recipients });
    }
  }
  const reminders = await withTenant(tenantId, (db) => createNotifications(db, tenantId, items));
  const pushed = await withTenant(tenantId, (db) => releasePushes(db, t));
  return { reminders, pushed };
}

/** The workspace → the day its reminders last ran in this process. */
const lastRun = new Map<string, string>();
let running = false;

/**
 * One pass: every live workspace where it is between 9:00 and 18:00 and
 * today's reminders have not run yet in this process. A restart runs them
 * again; the dedupe keys make that harmless.
 */
export async function reminderTick(now: Date = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const tenants = await prisma.$queryRawUnsafe<{ id: bigint; timezone: string }[]>(
      'SELECT * FROM app_notification_tenants()',
    );
    for (const tenant of tenants) {
      const hour = hourIn(tenant.timezone, now);
      if (hour < REMINDER_HOUR || hour >= LAST_HOUR) continue;
      const day = dayIn(tenant.timezone)(now);
      const key = tenant.id.toString();
      if (lastRun.get(key) === day) continue;
      try {
        const result = await runReminders(tenant.id, tenant.timezone, now);
        lastRun.set(key, day);
        if (result.reminders > 0) logger.info({ tenantId: key, ...result }, 'reminders made');
      } catch (error) {
        // Not marked as run: the next tick tries this workspace again.
        logger.error({ err: error, tenantId: key }, 'reminders failed for a workspace');
      }
    }
  } catch (error) {
    logger.error({ err: error }, 'reminder pass failed');
  } finally {
    running = false;
  }
}

let timer: NodeJS.Timeout | null = null;

export function startReminderWorker(): void {
  if (timer !== null) return;
  timer = setInterval(() => {
    void reminderTick();
  }, TICK_MS);
  timer.unref();
  // A restart at 10:00 should not wait five minutes for the morning's run.
  setTimeout(() => void reminderTick(), 15_000).unref();
  logger.info({ everyMs: TICK_MS }, 'reminder worker started');
}

export function stopReminderWorker(): void {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}
