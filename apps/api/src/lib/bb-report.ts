import {
  type BbAmountDto,
  type BbNotIssuedDto,
  type BbPaymentRowDto,
  type BbReportDto,
  type BbRowDto,
  type BbUnclassifiedDto,
  FREIGHT_COLLECT_TOS,
  type FreightTerms,
  freightTermsOf,
  isoCurrency,
} from '@ff/shared';

import { Prisma } from '../generated/prisma/client';
import { baseCurrency } from './currency-rate';
import { dayIn, nextDay, startOfDayIn, tenantZoneOf } from './tenant-day';
import type { TenantDb } from './tenant-client';

/**
 * Report → BB Report: the Bangladesh Bank monthly return (Appendix 5, forms
 * 97, 98 and 99), read from what is already on record. Nothing is stored.
 *
 * Which bookings are on it
 *   Outbound: every house bill BL Print issued and nobody cancelled. One line
 *   per bill; a bill covering several bookings (CR-005) adds up all of them.
 *   A bill advised in the period but not issued yet is on no form, and the
 *   screen names it so it is issued before filing (owner, 2026-12-09).
 *   Inbound: every booking whose Shipment Advise has been sent, or whose
 *   arrival was confirmed (Depart / Arrive). Bangladesh Bank wants a shipment
 *   in the month of its ETD, not after it lands (owner, 2026-12-07), and the
 *   sent advise is where the agent's ETD is on record. One line per booking.
 *   Its bill numbers are its sent Shipment Advise's: the
 *   Agent HBL No (the IGM Update HBL when that is blank) and the MBL No, both
 *   dated with the advise's ETD.
 *
 * Which period a line falls in is its ETD (owner, 2026-12-01): the Shipment
 * Advise's (an inbound booking's sent one), else the booking's own ETD. With
 * neither on record it falls back to the date it used before, so no line goes
 * missing: the bill's Laden on Board date (the day of issue when that is
 * blank), or the inbound arrival confirmation. Lines are listed in ETD order.
 *   Cross-border bookings are on neither form.
 *
 * Prepaid or collect is the booking's TOS (`freightTermsOf`): collect goes to
 * 97 (outbound) or 98 (inbound), prepaid to 99. A booking with no TOS is on no
 * form, and the screen lists it so somebody sets one.
 *
 * Where each figure comes from: the booking's ISSUED debit invoices (freight
 * and other) and their cost blocks. Carrier blocks are "charges paid to
 * airlines / shipping lines", agent blocks are what the overseas agent billed,
 * and posted Expense-vouchers against an agent block are payments to them. EXP
 * No and Date are the freight certificate's. Columns nothing in the product
 * records (LCAF, what an agent owes us, encashment certificates) come back
 * empty, never guessed (CLAUDE.md §11).
 */

const ZERO = new Prisma.Decimal(0);

/** A posted voucher that nobody cancelled: the only payment the books count. */
const LIVE_PAYMENT = { deletedAt: null, journalEntry: { status: 'POSTED' as const, deletedAt: null } };

const SHIPMENT_SELECT = {
  id: true,
  code: true,
  shipmentType: true,
  /** The booking's ETD: the period's measure when its advise has none. */
  etd: true,
  tos: { select: { code: true } },
  pol: { select: { name: true, country: true } },
  pod: { select: { name: true, country: true } },
  debitInvoices: {
    where: { status: 'ISSUED' as const, deletedAt: null },
    select: {
      currencyCode: true,
      totalAmount: true,
      totalAmountBase: true,
      freightCertificates: {
        where: { deletedAt: null },
        select: { expNo: true, expDate: true },
      },
      costs: {
        where: { deletedAt: null },
        orderBy: { sortOrder: 'asc' as const },
        select: {
          partyType: true,
          currencyCode: true,
          totalAmount: true,
          totalAmountBase: true,
          agent: { select: { name: true } },
          payments: { where: LIVE_PAYMENT, select: { amount: true, paymentDate: true } },
        },
      },
    },
  },
  preAlerts: {
    where: { deletedAt: null },
    orderBy: { sentAt: 'desc' as const },
    take: 1,
    select: { agent: { select: { name: true } } },
  },
  igmUpdates: { where: { deletedAt: null }, take: 1, select: { hblNo: true } },
  milestones: {
    where: { kind: 'ARRIVED' as const, deletedAt: null },
    orderBy: { confirmedAt: 'desc' as const },
    take: 1,
    select: { confirmedOn: true },
  },
} satisfies Prisma.ShipmentSelect;

type ShipmentRow = Prisma.ShipmentGetPayload<{ select: typeof SHIPMENT_SELECT }>;

/**
 * An inbound booking, with the advise its bill numbers are read from: the sent
 * one, as the debit note reads the import MBL — a draft's numbers wait until
 * it goes out (Shipment Advise: "a sent advise cannot be edited").
 */
const ARRIVAL_SELECT = {
  ...SHIPMENT_SELECT,
  adviseBookings: {
    where: { releasedAt: null, deletedAt: null, advise: { status: 'SENT' as const, deletedAt: null } },
    orderBy: { id: 'desc' as const },
    take: 1,
    select: { advise: { select: { mblNo: true, agentHblNo: true, etd: true } } },
  },
} satisfies Prisma.ShipmentSelect;

type ArrivalRow = Prisma.ShipmentGetPayload<{ select: typeof ARRIVAL_SELECT }>;

const BILL_SELECT = {
  id: true,
  blNo: true,
  ladenOnBoardDate: true,
  issuedAt: true,
  deliveryAgentText: true,
  deliveryAgent: { select: { name: true } },
  shipment: { select: SHIPMENT_SELECT },
  advise: {
    select: {
      mblNo: true,
      etd: true,
      bookings: { where: { releasedAt: null }, select: { shipment: { select: SHIPMENT_SELECT } } },
    },
  },
} satisfies Prisma.BlDraftSelect;

type BillRow = Prisma.BlDraftGetPayload<{ select: typeof BILL_SELECT }>;

// -- money ---------------------------------------------------------------

type Sums = Map<string, Prisma.Decimal>;

function add(sums: Sums, code: string, amount: Prisma.Decimal): void {
  const key = isoCurrency(code);
  sums.set(key, (sums.get(key) ?? ZERO).plus(amount));
}

function listOf(sums: Sums): BbAmountDto[] {
  return [...sums]
    .filter(([, amount]) => !amount.isZero())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currencyCode, amount]) => ({ currencyCode, amount: amount.toFixed(2) }));
}

/** Adds lists of amounts together, currency by currency. */
export function sumAmounts(lists: readonly BbAmountDto[][]): BbAmountDto[] {
  const sums: Sums = new Map();
  for (const list of lists) for (const a of list) add(sums, a.currencyCode, new Prisma.Decimal(a.amount));
  return listOf(sums);
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

interface Money {
  carrierBase: string | null;
  carrierFc: BbAmountDto[];
  agentFc: BbAmountDto[];
  agentOutstandingFc: BbAmountDto[];
  customerFc: BbAmountDto[];
  customerBase: string | null;
  agentNames: string[];
  expNo: string | null;
  expDate: string | null;
}

/**
 * Everything the forms print about money, over a set of bookings.
 * `owedAsOf` is the day an agent's balance is read at: payments on or before
 * it count, later ones do not.
 */
function moneyOf(shipments: readonly ShipmentRow[], baseCode: string, owedAsOf: string): Money {
  let carrierBase: Prisma.Decimal | null = null;
  let customerBase: Prisma.Decimal | null = null;
  const carrierFc: Sums = new Map();
  const agentFc: Sums = new Map();
  const agentOwed: Sums = new Map();
  const customerFc: Sums = new Map();
  const agentNames = new Set<string>();
  const exps: { no: string; date: string | null }[] = [];

  for (const shipment of shipments) {
    for (const invoice of shipment.debitInvoices) {
      customerBase = (customerBase ?? ZERO).plus(invoice.totalAmountBase);
      if (isoCurrency(invoice.currencyCode) !== baseCode) add(customerFc, invoice.currencyCode, invoice.totalAmount);
      for (const certificate of invoice.freightCertificates) {
        const no = certificate.expNo?.trim();
        if (no !== undefined && no !== '' && !exps.some((e) => e.no === no)) {
          exps.push({ no, date: certificate.expDate === null ? null : isoDay(certificate.expDate) });
        }
      }
      for (const cost of invoice.costs) {
        if (cost.partyType === 'CARRIER') {
          carrierBase = (carrierBase ?? ZERO).plus(cost.totalAmountBase);
          add(carrierFc, cost.currencyCode, cost.totalAmount);
        } else if (cost.partyType === 'AGENT') {
          add(agentFc, cost.currencyCode, cost.totalAmount);
          const paid = cost.payments
            .filter((p) => isoDay(p.paymentDate) <= owedAsOf)
            .reduce((sum, p) => sum.plus(p.amount), ZERO);
          add(agentOwed, cost.currencyCode, Prisma.Decimal.max(cost.totalAmount.minus(paid), ZERO));
          if (cost.agent !== null) agentNames.add(cost.agent.name);
        }
      }
    }
  }

  return {
    carrierBase: carrierBase?.toFixed(2) ?? null,
    carrierFc: listOf(carrierFc),
    agentFc: listOf(agentFc),
    agentOutstandingFc: listOf(agentOwed),
    customerFc: listOf(customerFc),
    customerBase: customerBase?.toFixed(2) ?? null,
    agentNames: [...agentNames],
    expNo: exps.length === 0 ? null : exps.map((e) => e.no).join(', '),
    expDate: exps[0]?.date ?? null,
  };
}

// -- lines -----------------------------------------------------------------

/** "For delivery of goods please apply to" is a printed block: its first line is the name. */
function firstLine(text: string | null): string | null {
  const line = text
    ?.split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  return line === undefined ? null : line;
}

interface Line {
  row: BbRowDto;
  terms: FreightTerms | null;
  /** The bookings the line covers, for the payments that point at them. */
  shipmentIds: bigint[];
  sortDate: string;
}

/**
 * One outbound line per house bill. `billDate` is the date the bill is issued
 * under, printed as the HBL Date; `etd` is the day it is measured by.
 */
function billLine(
  bill: BillRow,
  dates: { billDate: string; etd: string },
  baseCode: string,
  owedAsOf: string,
  place: 'PORT' | 'COUNTRY',
): Line {
  const { billDate } = dates;
  const byId = new Map<bigint, ShipmentRow>([[bill.shipment.id, bill.shipment]]);
  for (const b of bill.advise.bookings) byId.set(b.shipment.id, b.shipment);
  const shipments = [...byId.values()];
  const money = moneyOf(shipments, baseCode, owedAsOf);
  const lead = bill.shipment;
  const counterpart =
    bill.deliveryAgent?.name ??
    firstLine(bill.deliveryAgentText) ??
    (money.agentNames.length > 0 ? money.agentNames.join(', ') : null) ??
    lead.preAlerts[0]?.agent.name ??
    null;
  const mblNo = bill.advise.mblNo?.trim() || null;
  return {
    terms: freightTermsOf(lead.tos?.code ?? null),
    shipmentIds: shipments.map((s) => s.id),
    sortDate: dates.etd,
    row: {
      key: `bl-${bill.id}`,
      bookingNos: shipments.map((s) => s.code).sort(),
      shipmentType: lead.shipmentType,
      counterpart,
      mblNo,
      // The carrier's bill carries no date of its own in the product; it is
      // dated with the house bill, as the client's sample rows are.
      mblDate: mblNo === null ? null : billDate,
      hblNo: bill.blNo,
      hblDate: billDate,
      place: place === 'PORT' ? lead.pod.name : lead.pod.country,
      refNo: money.expNo,
      refDate: money.expDate,
      carrierBase: money.carrierBase,
      carrierFc: money.carrierFc,
      agentFc: money.agentFc,
      agentOutstandingFc: money.agentOutstandingFc,
      customerFc: money.customerFc,
      customerBase: money.customerBase,
    },
  };
}

/**
 * One inbound line per booking. Inbound skips BL Draft and BL Print, so its
 * bills are the ones typed on its sent advise (owner, 2026-12-01): the Agent
 * HBL No, dated with the advise's ETD, and the MBL No, dated with the house
 * bill as an outbound line's is. A booking whose advise has no Agent HBL keeps
 * the HBL typed on IGM Update, as before.
 */
function arrivalLine(shipment: ArrivalRow, baseCode: string, owedAsOf: string, dayOf: (d: Date) => string): Line {
  const money = moneyOf([shipment], baseCode, owedAsOf);
  const advise = shipment.adviseBookings[0]?.advise ?? null;
  const etd = advise?.etd == null ? null : dayOf(advise.etd);
  const hblNo = advise?.agentHblNo?.trim() || shipment.igmUpdates[0]?.hblNo?.trim() || null;
  const mblNo = advise?.mblNo?.trim() || null;
  return {
    terms: freightTermsOf(shipment.tos?.code ?? null),
    shipmentIds: [shipment.id],
    sortDate: arrivalEtd(shipment, dayOf),
    row: {
      key: `bkg-${shipment.id}`,
      bookingNos: [shipment.code],
      shipmentType: shipment.shipmentType,
      counterpart:
        (money.agentNames.length > 0 ? money.agentNames.join(', ') : null) ?? shipment.preAlerts[0]?.agent.name ?? null,
      mblNo,
      mblDate: mblNo === null ? null : etd,
      hblNo,
      hblDate: hblNo === null ? null : etd,
      place: shipment.pol.country,
      // LCAF No. and its date are not recorded anywhere (§11).
      refNo: null,
      refDate: null,
      carrierBase: money.carrierBase,
      carrierFc: money.carrierFc,
      agentFc: money.agentFc,
      agentOutstandingFc: money.agentOutstandingFc,
      customerFc: money.customerFc,
      customerBase: money.customerBase,
    },
  };
}

const byDateThenHbl = (a: Line, b: Line): number =>
  a.sortDate.localeCompare(b.sortDate) || (a.row.hblNo ?? '').localeCompare(b.row.hblNo ?? '') ||
  (a.row.bookingNos[0] ?? '').localeCompare(b.row.bookingNos[0] ?? '');

function unclassified(line: Line, direction: 'OUTBOUND' | 'INBOUND'): BbUnclassifiedDto {
  return {
    bookingNos: line.row.bookingNos,
    hblNo: line.row.hblNo,
    direction,
    reason: 'The booking has no Terms of Shipment, so it is neither prepaid nor collect.',
  };
}

// -- reading ---------------------------------------------------------------

type DayRange = { gte?: Date; lte?: Date; lt?: Date };

const utcDay = (day: string): Date => new Date(`${day}T00:00:00Z`);

/** Workspace days: [from, to], or every day before `before`. */
type Period = { from?: string; to?: string; before?: string };

/**
 * A period as filters: `day` for a DATE column, `stamp` for a timestamp, whose
 * day is the one it falls on in the workspace's zone.
 */
function windows(period: Period, zone: string): { day: DayRange; stamp: DayRange } {
  const day: DayRange = {};
  const stamp: DayRange = {};
  if (period.from !== undefined) {
    day.gte = utcDay(period.from);
    stamp.gte = startOfDayIn(period.from, zone);
  }
  if (period.to !== undefined) {
    day.lte = utcDay(period.to);
    stamp.lt = startOfDayIn(nextDay(period.to), zone);
  }
  if (period.before !== undefined) {
    day.lt = utcDay(period.before);
    stamp.lt = startOfDayIn(period.before, zone);
  }
  return { day, stamp };
}

/**
 * Issued, uncancelled outbound bills whose ETD falls in the period: the
 * advise's, else the lead booking's, else the bill's own date (see the top).
 */
async function bills(
  db: TenantDb,
  zone: string,
  period: Period,
  prepaidOnly = false,
): Promise<{ bill: BillRow; billDate: string; etd: string }[]> {
  const { day, stamp } = windows(period, zone);
  const rows = await db.blDraft.findMany({
    where: {
      deletedAt: null,
      cancelledAt: null,
      issuedAt: { not: null },
      shipment: {
        quotation: { movementType: 'OUTBOUND' },
        // The lead booking's TOS decides the terms (billLine), so this is exact.
        ...(prepaidOnly ? { tos: { code: { notIn: [...FREIGHT_COLLECT_TOS] } } } : {}),
      },
      OR: [
        { advise: { etd: stamp } },
        { advise: { etd: null }, shipment: { etd: day } },
        {
          advise: { etd: null },
          shipment: { etd: null },
          OR: [{ ladenOnBoardDate: day }, { ladenOnBoardDate: null, issuedAt: stamp }],
        },
      ],
    },
    select: BILL_SELECT,
  });
  const dayOf = dayIn(zone);
  return rows.map((bill) => {
    const billDate = bill.ladenOnBoardDate !== null ? isoDay(bill.ladenOnBoardDate) : dayOf(bill.issuedAt!);
    const etd =
      bill.advise.etd !== null
        ? dayOf(bill.advise.etd)
        : bill.shipment.etd !== null
          ? isoDay(bill.shipment.etd)
          : billDate;
    return { bill, billDate, etd };
  });
}

/**
 * Outbound bills sent on an advise with their ETD in the period, placed the
 * way `bills` places an issued one, that BL Print has not issued: on no form
 * yet, so the screen names them (owner, 2026-12-09). A cancelled draft leaves
 * its booking back on the advise, and so back on this list.
 */
async function notIssued(db: TenantDb, zone: string, period: Period): Promise<BbNotIssuedDto[]> {
  const { day, stamp } = windows(period, zone);
  const liveDraft = { deletedAt: null, cancelledAt: null };
  const rows = await db.shipmentAdvise.findMany({
    where: {
      status: 'SENT',
      deletedAt: null,
      shipment: { deletedAt: null, status: { not: 'CANCELLED' }, quotation: { movementType: 'OUTBOUND' } },
      blDrafts: { none: { ...liveDraft, issuedAt: { not: null } } },
      OR: [
        { etd: stamp },
        { etd: null, shipment: { etd: day } },
        { etd: null, shipment: { etd: null }, blDrafts: { some: { ...liveDraft, ladenOnBoardDate: day } } },
      ],
    },
    select: {
      houseBlNo: true,
      etd: true,
      shipment: { select: { code: true, etd: true } },
      bookings: { where: { releasedAt: null, deletedAt: null }, select: { shipment: { select: { code: true } } } },
      blDrafts: { where: liveDraft, take: 1, select: { ladenOnBoardDate: true } },
    },
  });
  const dayOf = dayIn(zone);
  return rows
    .map((advise) => {
      const onBoard = advise.blDrafts[0]?.ladenOnBoardDate ?? null;
      const etd =
        advise.etd !== null
          ? dayOf(advise.etd)
          : advise.shipment.etd !== null
            ? isoDay(advise.shipment.etd)
            : onBoard !== null
              ? isoDay(onBoard)
              : '';
      const bookingNos = new Set([advise.shipment.code, ...advise.bookings.map((b) => b.shipment.code)]);
      return { bookingNos: [...bookingNos].sort(), hblNo: advise.houseBlNo, etd };
    })
    .sort((a, b) => a.etd.localeCompare(b.etd) || a.hblNo.localeCompare(b.hblNo));
}

/** The sent advise an inbound booking's numbers and ETD are read from (ARRIVAL_SELECT). */
const SENT_ADVISE = { releasedAt: null, deletedAt: null, advise: { status: 'SENT' as const, deletedAt: null } };

/** The day an inbound booking is measured by: the sent advise's ETD, the booking's, or its arrival. */
function arrivalEtd(shipment: ArrivalRow, dayOf: (d: Date) => string): string {
  const adviseEtd = shipment.adviseBookings[0]?.advise.etd ?? null;
  if (adviseEtd !== null) return dayOf(adviseEtd);
  if (shipment.etd !== null) return isoDay(shipment.etd);
  const arrived = shipment.milestones[0]?.confirmedOn;
  return arrived === undefined ? '' : isoDay(arrived);
}

/**
 * Live inbound bookings that have sailed, whose ETD falls in the period (see
 * the top). Sailed is a sent advise or a confirmed arrival: the arrival is
 * not waited for (owner, 2026-12-07).
 */
async function arrivals(
  db: TenantDb,
  zone: string,
  period: Period,
  onlyWithAgentCost = false,
): Promise<ArrivalRow[]> {
  const { day, stamp } = windows(period, zone);
  const noAdviseEtd = { adviseBookings: { none: { ...SENT_ADVISE, advise: { ...SENT_ADVISE.advise, etd: { not: null } } } } };
  return db.shipment.findMany({
    where: {
      deletedAt: null,
      status: { not: 'CANCELLED' },
      quotation: { movementType: 'INBOUND' },
      AND: [
        { OR: [{ adviseBookings: { some: SENT_ADVISE } }, { milestones: { some: { kind: 'ARRIVED', deletedAt: null } } }] },
        {
          OR: [
            { adviseBookings: { some: { ...SENT_ADVISE, advise: { ...SENT_ADVISE.advise, etd: stamp } } } },
            { ...noAdviseEtd, etd: day },
            { ...noAdviseEtd, etd: null, milestones: { some: { kind: 'ARRIVED', deletedAt: null, confirmedOn: day } } },
          ],
        },
      ],
      ...(onlyWithAgentCost
        ? {
            debitInvoices: {
              some: { status: 'ISSUED', deletedAt: null, costs: { some: { partyType: 'AGENT', deletedAt: null } } },
            },
          }
        : {}),
    },
    select: ARRIVAL_SELECT,
  });
}

async function companyOf(db: TenantDb, tenantId: bigint): Promise<{ name: string; address: string[] }> {
  const profile = await db.businessProfile.findFirst({ select: { businessName: true, address: true } });
  if (profile !== null) {
    return {
      name: profile.businessName,
      address: (profile.address ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== ''),
    };
  }
  const tenant = await db.tenant.findFirst({ where: { id: tenantId }, select: { name: true } });
  return { name: tenant?.name ?? 'Freight Forwarder', address: [] };
}

const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

export async function bbReport(db: TenantDb, tenantId: bigint, query: { from: string; to: string }): Promise<BbReportDto> {
  const { from, to } = query;
  const zone = await tenantZoneOf(db, tenantId);
  const base = await baseCurrency(db, tenantId);
  const baseCode = base === null ? 'BDT' : isoCurrency(base.currency);
  const company = await companyOf(db, tenantId);
  const opening = dayBefore(from);
  const dayOf = dayIn(zone);

  const unclassifiedRows: BbUnclassifiedDto[] = [];

  // Outbound bills with their ETD in the period: collect to 97, prepaid to 99 §1.
  const outbound97: Line[] = [];
  const outbound99: Line[] = [];
  for (const { bill, ...dates } of await bills(db, zone, { from, to })) {
    const terms = freightTermsOf(bill.shipment.tos?.code ?? null);
    const line = billLine(bill, dates, baseCode, to, terms === 'PREPAID' ? 'COUNTRY' : 'PORT');
    if (line.terms === 'COLLECT') outbound97.push(line);
    else if (line.terms === 'PREPAID') outbound99.push(line);
    else unclassifiedRows.push(unclassified(line, 'OUTBOUND'));
  }

  // 99's opening balance: still owed to agents on prepaid bills with an earlier ETD, as the period opened.
  const earlierPrepaid: BbAmountDto[][] = [];
  for (const { bill, ...dates } of await bills(db, zone, { before: from }, true)) {
    const line = billLine(bill, dates, baseCode, opening, 'COUNTRY');
    if (line.terms === 'PREPAID') earlierPrepaid.push(line.row.agentOutstandingFc);
  }

  // Inbound arrivals with their ETD in the period: collect to 98 Part B, prepaid to 99 §2.
  const inbound98: Line[] = [];
  const inbound99: Line[] = [];
  for (const shipment of await arrivals(db, zone, { from, to })) {
    const line = arrivalLine(shipment, baseCode, to, dayOf);
    if (line.terms === 'COLLECT') inbound98.push(line);
    else if (line.terms === 'PREPAID') inbound99.push(line);
    else unclassifiedRows.push(unclassified(line, 'INBOUND'));
  }

  // 98 Part A: collect arrivals with an earlier ETD, still owing the agent at the period's end.
  const outstanding98 = (await arrivals(db, zone, { before: from }, true))
    .map((s) => arrivalLine(s, baseCode, to, dayOf))
    .filter((l) => l.terms === 'COLLECT' && l.row.agentOutstandingFc.length > 0);

  // Payments to agents in the period.
  const payments = await db.supplierPayment.findMany({
    where: {
      ...LIVE_PAYMENT,
      paymentDate: { gte: utcDay(from), lte: utcDay(to) },
      cost: {
        partyType: 'AGENT',
        deletedAt: null,
        debitInvoice: { status: 'ISSUED', deletedAt: null, shipmentId: { not: null } },
      },
    },
    orderBy: [{ paymentDate: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      amount: true,
      paymentDate: true,
      cost: {
        select: {
          currencyCode: true,
          debitInvoice: {
            select: {
              shipment: {
                select: { id: true, tos: { select: { code: true } }, quotation: { select: { movementType: true } } },
              },
            },
          },
        },
      },
    },
  });

  const remitted: Sums = new Map();
  const inboundCollectPaid = new Set<bigint>();
  for (const p of payments) {
    const shipment = p.cost.debitInvoice.shipment;
    if (shipment === null) continue;
    const terms = freightTermsOf(shipment.tos?.code ?? null);
    const movement = shipment.quotation.movementType;
    if (terms === 'PREPAID' && movement !== 'CROSS_BORDER') add(remitted, p.cost.currencyCode, p.amount);
    if (terms === 'COLLECT' && movement === 'INBOUND') inboundCollectPaid.add(shipment.id);
  }

  // 98 §2: who each payment went to, with the booking's own line.
  const paidShipments = new Map<bigint, Line>();
  if (inboundCollectPaid.size > 0) {
    const rows = await db.shipment.findMany({ where: { id: { in: [...inboundCollectPaid] } }, select: ARRIVAL_SELECT });
    for (const s of rows) paidShipments.set(s.id, arrivalLine(s, baseCode, to, dayOf));
  }
  const paymentRows: BbPaymentRowDto[] = [];
  for (const p of payments) {
    const shipment = p.cost.debitInvoice.shipment;
    const line = shipment === null ? undefined : paidShipments.get(shipment.id);
    if (line === undefined) continue;
    paymentRows.push({
      ...line.row,
      key: `pay-${p.id}`,
      paidOn: isoDay(p.paymentDate),
      paidFc: { currencyCode: isoCurrency(p.cost.currencyCode), amount: p.amount.toFixed(2) },
    });
  }

  outbound97.sort(byDateThenHbl);
  outbound99.sort(byDateThenHbl);
  inbound98.sort(byDateThenHbl);
  inbound99.sort(byDateThenHbl);
  outstanding98.sort(byDateThenHbl);

  const outboundTotal = sumAmounts(outbound99.map((l) => l.row.agentFc));
  const openingBalance = sumAmounts(earlierPrepaid);

  return {
    from,
    to,
    baseCurrencyCode: baseCode,
    companyName: company.name,
    companyAddress: company.address,
    appex97: { shipments: outbound97.map((l) => l.row) },
    appex98: {
      outstanding: outstanding98.map((l) => l.row),
      shipments: inbound98.map((l) => l.row),
      payments: paymentRows,
    },
    appex99: {
      outbound: outbound99.map((l) => l.row),
      outboundTotal,
      openingBalance,
      amountPayable: sumAmounts([outboundTotal, openingBalance]),
      inbound: inbound99.map((l) => l.row),
      remitted: listOf(remitted),
    },
    unclassified: unclassifiedRows,
    notIssued: await notIssued(db, zone, { from, to }),
  };
}
