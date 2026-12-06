import {
  type InquiryReadNewPortDto,
  isoCurrency,
  type LocalChargeInput,
  type PurchaseSourceType,
  RATE_READ_MAX_LANES,
  type RateMode,
  type RateReadChargeDto,
  type RateReadChargeLineDto,
  type RateReadDraftDto,
  type RateReadNoteDto,
  type RateReadPrefillDto,
  type RateReadResultDto,
} from '@ff/shared';
import { z } from 'zod';

import type { AiConfig } from '../../config/env';
import { excludeInactive, inactiveMasters } from '../master-visibility';
import type { TenantDb } from '../tenant-client';
import { tenantDayOf } from '../tenant-day';
import type { ReadAttachments } from './attachments';
import {
  type ContainerSizeRow,
  countryNameOf,
  type Match,
  matchPort,
  matchSizeList,
  type NamedRow,
  normalizeName,
  type PortRow,
} from './inquiry-match';
import { tidyPlaceName } from './inquiry-reader';
import { chatJson, type ChatJsonRequest } from './openrouter';
import {
  amountText,
  buildUserMessage,
  clip,
  DATA_RULES,
  grouped,
  jsonSchemaOf,
  parseJsonLoose,
  said,
} from './prompt';
import { matchCostHead, matchGoodsType, matchParty, type PartyRow, realDay } from './rate-match';

/**
 * Purchase, "Fill from message": reading a carrier's, agent's or airline's
 * offer into rates (owner request, 2026-12-03).
 *
 * The same three steps as inquiry-reader.ts, and only the middle one is AI:
 * the workspace's own rows are read and let go of, the model copies out the
 * words and figures it sees, and `buildRateDrafts` decides in code what they
 * mean here. The model sees no id, no cost head and no other rate.
 *
 * These are buying prices, so nothing is worked out that the offer does not
 * say. A price whose size or weight break the workspace does not have, and a
 * charge that only some cargo pays, go to Remarks in the sender's own terms
 * rather than into a column that nearly fits.
 */

// ----------------------------------------------------------- what is asked for

const PER = ['CONTAINER', 'BL', 'HBL', 'MBL', 'AWB', 'HAWB', 'MAWB', 'CBM', 'KG', 'TON', 'SHIPMENT'] as const;
type Per = (typeof PER)[number];

const chargeSchema = z.object({
  name: z.string(),
  meaning: z.string().nullable(),
  currency: z.string().nullable(),
  amounts: z.array(z.object({ size: z.string().nullable(), amount: z.number() })),
  per: z.enum(PER).nullable(),
  side: z.enum(['ORIGIN', 'DESTINATION']).nullable(),
});

const laneBase = {
  origin: z.string().nullable(),
  originCountry: z.string().nullable(),
  destination: z.string().nullable(),
  destinationCountry: z.string().nullable(),
  /** Only when the offer gives this lane a carrier of its own. */
  carrier: z.string().nullable(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  route: z.string().nullable(),
  transitDays: z.number().nullable(),
  freeDays: z.number().nullable(),
  remarks: z.string().nullable(),
};

/** A container's price is by size; a CBM's or a kilo's is by how many of them. */
const bySize = z.object({ size: z.string(), amount: z.number() });
const byBreak = z.object({ from: z.number().nullable(), to: z.number().nullable(), amount: z.number() });

function offerSchema<P extends z.ZodType>(price: P) {
  return z.object({
    offeredBy: z.string().nullable(),
    carrier: z.string().nullable(),
    goods: z.string().nullable(),
    currency: z.string().nullable(),
    validFrom: z.string().nullable(),
    validTo: z.string().nullable(),
    lanes: z.array(z.object({ ...laneBase, minimum: z.number().nullable(), prices: z.array(price) })),
    charges: z.array(chargeSchema),
    remarks: z.string().nullable(),
    alsoOffers: z.array(z.enum(['SEA_FCL', 'SEA_LCL', 'AIR'])),
  });
}

export const fclOfferSchema = offerSchema(bySize);
export const breakOfferSchema = offerSchema(byBreak);
export type FclOffer = z.infer<typeof fclOfferSchema>;
export type BreakOffer = z.infer<typeof breakOfferSchema>;
type Offer = FclOffer | BreakOffer;
type Lane = Offer['lanes'][number];
type Charge = Offer['charges'][number];

const KIND: Record<RateMode, { noun: string; rule: string }> = {
  SEA_FCL: {
    noun: 'sea freight rates for full containers (FCL)',
    rule: '  - prices: one entry per container size with a price. size: the column heading or size exactly as written ("D2", "20GP", "40HC", "40RF"). amount: the figure, for one container. A heading that covers two sizes ("40/40HC") is two entries with the same amount.\n  - minimum: null.',
  },
  SEA_LCL: {
    noun: 'sea freight rates for part loads (LCL), priced per CBM or W/M',
    rule: '  - prices: one entry per volume break. from and to: the break in CBM ("5-10 CBM" is 5 and 10, "15+" is 15 and null). One price whatever the volume is one entry with from and to null. amount: the figure per CBM.\n  - minimum: the least that is charged for a shipment, as an amount of money ("minimum USD 25" is 25). A minimum volume ("min 1 CBM") is not money: it goes in remarks, and minimum is null.',
  },
  AIR: {
    noun: 'air freight rates, priced per kg',
    rule: '  - prices: one entry per weight break. from and to: the break in kg ("+100" is 100 and null, "-45" or "N" is 0 and 45). One price whatever the weight is one entry with from and to null. amount: the figure per kg. The minimum is not a break.\n  - minimum: the least that is charged for a shipment, as an amount of money: the figure under or beside "M", "Min" or "MIN" ("M 95" is 95). null if there is none.',
  },
};

export function buildRatePrompt(mode: RateMode, today: string): string {
  const kind = KIND[mode];
  return [
    `You read an offer sent to a freight forwarder by a carrier, an airline, an agent or a co-loader, and copy its ${kind.noun} into a form. You never reply to the sender.`,
    '',
    'Rules:',
    DATA_RULES,
    '- Below, "the offer" means the message and its attachments together. List each lane once, however many times it appears. Where they disagree on a value, use the one in <message> and say so in remarks.',
    '- Copy every figure exactly as printed. Never add, subtract, convert or round, and never add a surcharge into a price. Read tables row by row: each price belongs to the row and the column heading it stands under.',
    '- Use only what the offer states. When a value is not stated, use null (or an empty list). Never guess.',
    `- Copy only ${kind.noun}. If the offer also has rates of another kind, leave them out of lanes and name the kind in alsoOffers: SEA_FCL, SEA_LCL or AIR. Otherwise alsoOffers is empty.`,
    '- offeredBy: the company sending the offer, from its signature, letterhead or email domain, exactly as written. Not a person\'s name, and not the company receiving it.',
    '- carrier: the shipping line or airline that carries the cargo, when the offer names one for all its rates. Never work it out from the names of its charges or columns.',
    '- goods: the kind of cargo the rates are for, only if stated ("DG", "reefer", "textile"). "FAK" and "general cargo" are copied as written.',
    '- currency: the three-letter code of the freight prices. "$" is USD unless another dollar is named.',
    `- validFrom and validTo: YYYY-MM-DD. "Wef", "commencement" and "effective" are validFrom; "till", "until", "termination" and "expiry" are validTo. Today is ${today}. Dates written in numbers are usually day first. A date with no year means the nearest one to today.`,
    '- lanes: one entry for every origin and destination pair with a price. When one row lists several ports, make one entry for each. For each lane:',
    '  - origin and destination: the port, airport or city exactly as written, without the country unless it is part of the name.',
    '  - originCountry and destinationCountry: the country the offer names with that place, as an English country name; null if it names none.',
    '  - carrier, validFrom and validTo: only when this lane has its own, different from the offer\'s; otherwise null.',
    kind.rule,
    '  - route: how the cargo travels, if stated ("Direct", "via Singapore"). transitDays: the days on the way ("T/T 14 days", "transit 14" is 14). freeDays: free time in days ("14 days free"). Each is one whole number; a range ("18-20 days") goes in remarks.',
    '  - remarks: only what is said of this lane alone and has no field above.',
    '- charges: what is paid ON TOP of the freight by every shipment on every lane. For each:',
    '  - name: its name or code as written ("OBS", "THC", "Documentation fee"). meaning: what the code stands for, only if the offer spells it out.',
    '  - amounts: one entry per container size when they differ ("$262/524/524 per 20/40/40HC" is three entries, sizes "20", "40" and "40HC"); one entry with size null when it is the same for all or not by container.',
    '  - currency: the three-letter code. per: CONTAINER for per box, unit or container; BL, HBL, MBL, AWB, HAWB or MAWB as written; CBM, KG, TON or SHIPMENT; null if not stated. side: DESTINATION only if it is payable at destination; ORIGIN only if payable at origin or local there; otherwise null.',
    '- A charge that only some cargo or only some lanes pay (hanging garments, dangerous goods, reefer, overweight, one region) is NOT in charges: put it in remarks with its figures. So is one already included in the freight.',
    '- remarks: everything else that affects the price or the booking, as short plain sentences with no greeting: what the validity is based on, conditional charges with their figures, space and equipment conditions, payment terms, what to settle elsewhere, and anything added to a charge that is not an amount ("+ stamp"). Copy figures in full ("USD 450/900/900 per 20/40/40HC"). Never repeat what already has a field: prices, dates, currency, charges. null if there is nothing.',
    '',
    'Answer with the JSON object only.',
  ].join('\n');
}

// ------------------------------------------------ what this workspace can match

export interface RateTierRow {
  id: string;
  label: string;
  min: number | null;
  max: number | null;
  /** FCL: the container size this column prices. */
  size: ContainerSizeRow | null;
}

export interface CostHeadRow extends NamedRow {
  unit: string | null;
}

export interface RateCandidates {
  mode: RateMode;
  /** Today in the workspace's zone, YYYY-MM-DD. */
  today: string;
  /** Seaports for a sea mode, airports for air (§4 rule 9), like the form's own list. */
  ports: PortRow[];
  carriers: PartyRow[];
  agents: PartyRow[];
  vendors: PartyRow[];
  goodsTypes: NamedRow[];
  /** `name` is the ISO code. */
  currencies: NamedRow[];
  /** In the screen's column order. */
  tiers: RateTierRow[];
  containerSizes: ContainerSizeRow[];
  costHeads: CostHeadRow[];
  costUnits: NamedRow[];
}

/** The rows the add row's own dropdowns offer for this mode: nothing else may be suggested. */
export async function loadRateCandidates(
  db: TenantDb,
  tenantId: bigint,
  mode: RateMode,
): Promise<RateCandidates> {
  const inactive = await inactiveMasters(db);
  const live = { deletedAt: null, isActive: true };
  const party = { select: { id: true, name: true, shortName: true }, orderBy: { name: 'asc' } } as const;
  const [
    ports,
    carriers,
    agents,
    vendors,
    goodsTypes,
    currencies,
    tiers,
    containerSizes,
    costHeads,
    costUnits,
    dayOf,
  ] = await Promise.all([
    db.port.findMany({
      where: {
        ...excludeInactive(inactive, 'port'),
        ...live,
        type: mode === 'AIR' ? 'AIRPORT' : 'SEAPORT',
      },
      select: { id: true, name: true, portCode: true, country: true },
      orderBy: { name: 'asc' },
    }),
    db.carrier.findMany({
      where: { ...excludeInactive(inactive, 'carrier'), ...live },
      select: { id: true, name: true, shortName: true, type: { select: { name: true } } },
      orderBy: { name: 'asc' },
    }),
    db.agent.findMany({ where: live, ...party }),
    db.vendor.findMany({ where: live, ...party }),
    db.goodsType.findMany({
      where: { ...excludeInactive(inactive, 'goods_type'), ...live },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    db.currency.findMany({
      where: { ...excludeInactive(inactive, 'currency'), ...live },
      select: { id: true, currency: true },
      orderBy: { code: 'asc' },
    }),
    db.rateTier.findMany({
      where: { ...excludeInactive(inactive, 'rate_tier'), ...live, mode },
      select: {
        id: true,
        label: true,
        minValue: true,
        maxValue: true,
        containerSize: { select: { id: true, code: true, name: true } },
      },
      orderBy: { sortOrder: 'asc' },
    }),
    db.containerSize.findMany({
      where: { ...excludeInactive(inactive, 'container_size'), ...live },
      select: { id: true, code: true, name: true },
      orderBy: { sortOrder: 'asc' },
    }),
    db.costHead.findMany({
      where: live,
      select: { id: true, name: true, unit: { select: { name: true } } },
      orderBy: { name: 'asc' },
    }),
    db.costUnit.findMany({
      where: { ...excludeInactive(inactive, 'cost_unit'), ...live },
      select: { id: true, name: true },
      orderBy: { code: 'asc' },
    }),
    tenantDayOf(db, tenantId),
  ]);

  const idOf = <T extends { id: bigint }>(row: T) => ({ ...row, id: row.id.toString() });
  return {
    mode,
    today: dayOf(new Date()),
    ports: ports.map(idOf),
    carriers: carriers
      .filter((c) => (c.type.name.toLowerCase() === 'airline') === (mode === 'AIR'))
      .map(({ id, name, shortName }) => ({ id: id.toString(), name, shortName })),
    agents: agents.map(idOf),
    vendors: vendors.map(idOf),
    goodsTypes: goodsTypes.map(idOf),
    currencies: currencies.map((c) => ({
      id: c.id.toString(),
      name: isoCurrency(c.currency).toUpperCase(),
    })),
    tiers: tiers.map((t) => ({
      id: t.id.toString(),
      label: t.label,
      min: t.minValue === null ? null : Number(t.minValue),
      max: t.maxValue === null ? null : Number(t.maxValue),
      size: t.containerSize === null ? null : idOf(t.containerSize),
    })),
    containerSizes: containerSizes.map(idOf),
    costHeads: costHeads.map((h) => ({ id: h.id.toString(), name: h.name, unit: h.unit?.name ?? null })),
    costUnits: costUnits.map(idOf),
  };
}

// ------------------------------------------------------- from words to a rate

const REMARKS_MAX = 2000;
const ROUTE_MAX = 200;
const COST_HEAD_NAME_MAX = 200;

/** "45RF: USD 5,000" — a price with no column of its own, for Remarks. */
interface Unplaced {
  heading: string;
  amount: number;
}

interface Placed {
  prices: Record<string, string>;
  unplaced: Unplaced[];
  /** A price is missing that the person can type into one of the columns. */
  toType: boolean;
  notes: string[];
}

const notInTiers = (headings: string[]): string =>
  `${headings.map((h) => `"${clip(h, 30)}"`).join(', ')} ${headings.length === 1 ? 'is' : 'are'} not among this screen's price columns, so the price is only in Remarks. Columns come from Setting → Rate Tier.`;

/** Container prices: each heading to the column of that size. */
function placeBySize(prices: FclOffer['lanes'][number]['prices'], tiers: RateTierRow[]): Placed {
  const placed: Placed = { prices: {}, unplaced: [], toType: false, notes: [] };
  const usable = prices.filter((price) => amountText(price.amount, 4) !== null);
  // A tier is matched by its container size, or by its own label when it has none.
  const columns = tiers.map((tier): ContainerSizeRow => ({
    id: tier.id,
    code: tier.size?.code ?? tier.label,
    name: tier.size?.name ?? tier.label,
  }));
  const matches = matchSizeList(usable.map((price) => price.size), columns);

  const missing: string[] = [];
  const clashing = new Set<string>();
  usable.forEach((price, i) => {
    const match = matches[i]!;
    const amount = amountText(price.amount, 4)!;
    if (match.kind !== 'match') {
      placed.unplaced.push({ heading: price.size.trim(), amount: price.amount });
      if (match.kind === 'ambiguous') {
        placed.toType = true;
        placed.notes.push(
          `The price for "${clip(price.size, 30)}" (${grouped(price.amount)}) could be ${match.names.join(' or ')}. Type it in the right column; it is in Remarks.`,
        );
      } else missing.push(price.size.trim());
      return;
    }
    const already = placed.prices[match.id];
    if (already !== undefined && already !== amount) {
      clashing.add(match.id);
      placed.unplaced.push({ heading: price.size.trim(), amount: price.amount });
      return;
    }
    placed.prices[match.id] = amount;
  });
  for (const id of clashing) {
    const label = tiers.find((tier) => tier.id === id)?.label ?? '';
    placed.unplaced.push({ heading: label, amount: Number(placed.prices[id]) });
    delete placed.prices[id];
    placed.toType = true;
    placed.notes.push(
      `The message has more than one price for ${label} on this lane, so it was left blank. They are in Remarks.`,
    );
  }
  if (missing.length > 0) placed.notes.push(notInTiers(missing));
  return placed;
}

function breakInWords(price: { from: number | null; to: number | null }, unit: string): string {
  const from = price.from ?? 0;
  if (price.to === null) return from === 0 ? `any ${unit}` : `${from}+ ${unit}`;
  return `${from}-${price.to} ${unit}`;
}

/**
 * CBM and kilo prices, onto the workspace's own breaks.
 *
 * A price holds from its break until the next one, which is what a break means
 * on a tariff: an offer of +100 and +500 prices the 300+ column at the +100
 * figure. An offer's break that begins inside one of the workspace's columns
 * cannot be shown there, so it goes to Remarks.
 */
function placeByBreak(prices: BreakOffer['lanes'][number]['prices'], mode: RateMode, tiers: RateTierRow[]): Placed {
  const unit = mode === 'AIR' ? 'kg' : 'CBM';
  const placed: Placed = { prices: {}, unplaced: [], toType: false, notes: [] };
  const columns = tiers
    .map((tier) => ({ id: tier.id, min: tier.min ?? 0 }))
    .sort((a, b) => a.min - b.min);
  const breaks = prices
    .filter((price) => amountText(price.amount, 4) !== null)
    .map((price) => {
      const from = price.from ?? 0;
      // "6-10 CBM" and "5.01-10" are the 5-10 column: people write where the last one stopped.
      const start =
        mode === 'SEA_LCL' ? columns.find((c) => from > c.min && from - c.min <= 1)?.min : undefined;
      return { price, from: start ?? from, to: price.to };
    })
    .sort((a, b) => a.from - b.from);

  const used = new Set<(typeof breaks)[number]>();
  for (const column of columns) {
    const holds = breaks.filter((b) => b.from <= column.min && (b.to === null || b.to > column.min)).at(-1);
    if (holds === undefined) continue;
    placed.prices[column.id] = amountText(holds.price.amount, 4)!;
    used.add(holds);
  }
  const left = breaks.filter((b) => !used.has(b));
  for (const { price } of left) {
    placed.unplaced.push({ heading: breakInWords(price, unit), amount: price.amount });
  }
  if (left.length > 0) placed.notes.push(notInTiers(left.map(({ price }) => breakInWords(price, unit))));
  return placed;
}

/** "$262/524/524 PER 20/40/40Hc" as the sender meant it, in one line. */
function chargeInWords(charge: Charge, currency: string | null): string {
  const amounts = charge.amounts.map((a) => grouped(a.amount)).join(' / ');
  const sizes = charge.amounts.flatMap((a) => (a.size === null ? [] : [a.size.trim()]));
  const per = sizes.length > 0 ? ` per ${sizes.join(' / ')}` : charge.per === null ? '' : ` ${PER_WORDS[charge.per]}`;
  return `${chargeName(charge)}: ${currency === null ? '' : `${currency} `}${amounts}${per}`;
}

const PER_WORDS: Record<Per, string> = {
  CONTAINER: 'per container',
  BL: 'per BL',
  HBL: 'per HBL',
  MBL: 'per MBL',
  AWB: 'per AWB',
  HAWB: 'per HAWB',
  MAWB: 'per MAWB',
  CBM: 'per CBM',
  KG: 'per kg',
  TON: 'per ton',
  SHIPMENT: 'per shipment',
};

/** The cost units each basis can be. A BL may be the house or the master bill, so it has two. */
const PER_UNITS: Record<Per, readonly string[]> = {
  CONTAINER: ['container'],
  BL: ['hbl', 'mbl', 'document'],
  HBL: ['hbl'],
  MBL: ['mbl'],
  AWB: ['hawb', 'mawb', 'document'],
  HAWB: ['hawb'],
  MAWB: ['mawb'],
  CBM: ['cbm'],
  KG: ['kg'],
  TON: ['m ton'],
  SHIPMENT: [],
};

/** "SCT (Suez Canal Transit)", and just "SCT" when the name already says it or there is nothing to say. */
function chargeName(charge: Charge): string {
  const name = charge.name.replace(/\s+/g, ' ').trim();
  const meaning = said(charge.meaning);
  return meaning === null || normalizeName(name).includes(normalizeName(meaning))
    ? name
    : `${name} (${meaning})`;
}

interface SettledCharges {
  /** On every rate already. */
  lines: LocalChargeInput[];
  /** Waiting for a cost head. */
  pending: RateReadChargeDto[];
  /** For every rate's Remarks, in the sender's terms. */
  remarks: string[];
  notes: string[];
}

function settleCharges(offer: Offer, candidates: RateCandidates): SettledCharges {
  const settled: SettledCharges = { lines: [], pending: [], remarks: [], notes: [] };
  const taken = new Set<string>();

  offer.charges.forEach((charge, index) => {
    const name = said(charge.name);
    const amounts = charge.amounts.filter((a) => amountText(a.amount, 4) !== null);
    if (name === null || amounts.length === 0) return;

    const iso = said(charge.currency)?.toUpperCase() ?? said(offer.currency)?.toUpperCase() ?? null;
    const currencyId = candidates.currencies.find((c) => c.name === iso)?.id;
    const wording = chargeInWords({ ...charge, amounts }, iso);
    if (currencyId === undefined) {
      settled.remarks.push(wording);
      settled.notes.push(
        iso === null
          ? `${clip(name, 60)}: the message does not say the currency, so it is only in Remarks.`
          : `${clip(name, 60)} is in ${clip(iso, 10)}, which is not in your currency list, so it is only in Remarks.`,
      );
      return;
    }

    const sized = amounts.filter((a) => said(a.size) !== null);
    const sizes = matchSizeList(sized.map((a) => a.size!), candidates.containerSizes);
    const unknown = sized.filter((_, i) => sizes[i]!.kind === 'none');
    // "THC 5200/9800 per 20/40": nothing else of that length is listed, so a
    // bare 40 is every dry forty-footer. (A freight price is not read that way:
    // there the person chooses.)
    const sizesOf = new Map(
      sized.map((a, i): [typeof a, string[]] => {
        const match = sizes[i]!;
        if (match.kind === 'match') return [a, [match.id]];
        if (match.kind === 'none') return [a, []];
        settled.notes.push(
          `${clip(name, 60)}: the amount for "${clip(a.size!, 20)}" is used for ${match.names.join(' and ')}.`,
        );
        return [a, candidates.containerSizes.filter((s) => match.names.includes(s.code)).map((s) => s.id)];
      }),
    );
    const lines = amounts.flatMap((a) =>
      (sizesOf.get(a) ?? ['']).map((containerSizeId): RateReadChargeLineDto => ({
        side: charge.side === 'DESTINATION' ? 'POD' : 'POL',
        containerSizeId,
        amount: amountText(a.amount, 4)!,
        currencyId,
      })),
    );
    if (unknown.length > 0) {
      settled.remarks.push(wording);
      settled.notes.push(
        `${clip(name, 60)}: ${unknown.map((a) => `"${clip(a.size!, 20)}"`).join(', ')} could not be matched to one of your container sizes, so check that charge. It is in Remarks as written.`,
      );
    }
    if (lines.length === 0) return;

    const per = sized.length > 0 ? 'CONTAINER' : charge.per;
    const head = matchCostHead(charge, candidates.costHeads);
    const row = head.kind === 'match' ? candidates.costHeads.find((h) => h.id === head.id)! : null;
    const keys = lines.map((line) => `${row?.id}:${line.side}:${line.containerSizeId}`);

    // Two charges on one cost head cannot both be entered, so the second asks.
    if (row !== null && new Set(keys).size === keys.length && !keys.some((key) => taken.has(key))) {
      keys.forEach((key) => taken.add(key));
      settled.lines.push(...lines.map((line) => ({ costHeadId: row.id, ...line })));
      const units = per === null ? [] : PER_UNITS[per];
      if (row.unit !== null && units.length > 0 && !units.includes(normalizeName(row.unit))) {
        settled.notes.push(
          `${clip(name, 60)} is ${PER_WORDS[per!]} in the message, but your cost head "${row.name}" is charged per ${row.unit}. Check it before you add.`,
        );
      }
      return;
    }

    const meant = per === null ? [] : candidates.costUnits.filter((u) => PER_UNITS[per].includes(normalizeName(u.name)));
    // A BL is a document whichever of the two it is, so that is where it starts.
    const unit = meant.length === 1 ? meant[0] : meant.find((u) => normalizeName(u.name) === 'document');
    settled.pending.push({
      key: String(index),
      name: chargeName(charge).slice(0, COST_HEAD_NAME_MAX),
      wording,
      units: meant.length > 0 ? meant : candidates.costUnits,
      newUnitId: head.kind === 'none' ? (unit?.id ?? null) : null,
      lines,
    });
  });
  return settled;
}

const noteIf = (
  match: Match,
  field: RateReadNoteDto['field'],
  plural: string,
  text: string,
  none: string,
): RateReadNoteDto[] =>
  match.kind === 'match'
    ? []
    : [
        {
          field,
          text:
            match.kind === 'ambiguous'
              ? `Several ${plural} match "${clip(text)}" (${match.names.join(', ')}). Choose the right one.`
              : none,
        },
      ];

/** Who the rate was bought from: the sender, if it is a carrier, agent or vendor here. */
function boughtFrom(
  offeredBy: string | null,
  candidates: RateCandidates,
): { type: PurchaseSourceType; id: string; notes: RateReadNoteDto[] } {
  const nobody = { type: 'CARRIER' as const, id: '' };
  if (offeredBy === null) return { ...nobody, notes: [] };
  const lists: [PurchaseSourceType, PartyRow[]][] = [
    ['CARRIER', candidates.carriers],
    ['AGENT', candidates.agents],
    ['VENDOR', candidates.vendors],
  ];
  const hits = lists.flatMap(([type, rows]) => {
    const match = matchParty(offeredBy, rows);
    return match.kind === 'match' ? [{ type, id: match.id }] : [];
  });
  if (hits.length === 1) return { ...hits[0]!, notes: [] };
  return {
    ...nobody,
    notes: [
      {
        field: 'purchaseSourceId',
        text:
          hits.length > 1
            ? `"${clip(offeredBy)}" is in more than one of your carriers, agents and vendors. Choose who this was bought from.`
            : `The offer is from "${clip(offeredBy)}", who is not in your carriers, agents or vendors. Choose who this was bought from.`,
      },
    ],
  };
}

function daysText(value: number | null): string {
  return value !== null && Number.isInteger(value) && value >= 0 && value <= 9999 ? String(value) : '';
}

/** The lane's dates or the offer's. An end before its start means one was misread, so neither is used. */
function validityOf(lane: Lane, offer: Offer): { from: string; to: string; notes: RateReadNoteDto[] } {
  const from = realDay(lane.validFrom) ?? realDay(offer.validFrom) ?? '';
  const to = realDay(lane.validTo) ?? realDay(offer.validTo) ?? '';
  if (from !== '' && to !== '' && to < from) {
    return {
      from: '',
      to: '',
      notes: [
        { field: null, text: `The dates read as ${from} to ${to}, which cannot be right. Enter the validity by hand.` },
      ],
    };
  }
  return { from, to, notes: [] };
}

const OTHER_SCREEN: Record<RateMode, string> = {
  SEA_FCL: 'Sea Freight (FCL)',
  SEA_LCL: 'Sea Freight (LCL)',
  AIR: 'Air Freight Purchase',
};

/** Pure: the drafts the screen should line up, given what the model found. */
export function buildRateDrafts(offer: Offer, candidates: RateCandidates): RateReadResultDto {
  const { mode } = candidates;
  const notes: string[] = [];
  const charges = settleCharges(offer, candidates);
  notes.push(...charges.notes);

  const source = boughtFrom(said(offer.offeredBy), candidates);

  const iso = said(offer.currency)?.toUpperCase() ?? null;
  const currencyId = candidates.currencies.find((c) => c.name === iso)?.id ?? '';
  const currencyNotes: RateReadNoteDto[] =
    currencyId !== ''
      ? []
      : [
          {
            field: 'currencyId',
            text:
              iso === null
                ? 'The message does not say the currency of the prices. Choose it.'
                : `The prices are in ${clip(iso, 10)}, which is not in your currency list. Add it there, or choose another.`,
          },
        ];

  const goods = said(offer.goods);
  const goodsMatch: Match | null = goods === null ? null : matchGoodsType(goods, candidates.goodsTypes);
  const goodsNotes =
    goods === null || goodsMatch === null
      ? []
      : noteIf(
          goodsMatch,
          'goodsTypeId',
          'goods types',
          goods,
          `The rates are for "${clip(goods)}", which is not one of your goods types. Choose one.`,
        );

  const sharedRemarks = [said(offer.remarks), ...charges.remarks];

  const drafts: RateReadDraftDto[] = [];
  const unpriced: string[] = [];
  for (const lane of offer.lanes.slice(0, RATE_READ_MAX_LANES)) {
    const origin = said(lane.origin);
    const destination = said(lane.destination);
    if (origin === null && destination === null) continue;

    const placed =
      mode === 'SEA_FCL'
        ? placeBySize(lane.prices as FclOffer['lanes'][number]['prices'], candidates.tiers)
        : placeByBreak(lane.prices as BreakOffer['lanes'][number]['prices'], mode, candidates.tiers);
    if (Object.keys(placed.prices).length === 0 && !placed.toType) {
      // Nothing to add here, but what was offered is still named.
      const offered = placed.unplaced.map((p) => `${clip(p.heading, 20)} ${grouped(p.amount)}`);
      unpriced.push(
        `${clip(origin ?? '?', 40)} → ${clip(destination ?? '?', 40)}${offered.length === 0 ? '' : ` (${offered.join(', ')})`}`,
      );
      continue;
    }

    const laneNotes: RateReadNoteDto[] = [];
    const newPorts: InquiryReadNewPortDto[] = [];
    const portAt = (field: 'polId' | 'podId', place: string | null, country: string | null): string => {
      const label = field === 'polId' ? 'POL' : 'POD';
      if (place === null) {
        laneNotes.push({ field, text: `The message names no ${label} for this lane. Choose it.` });
        return '';
      }
      const match = matchPort(place, candidates.ports);
      if (match.kind === 'match') return match.id;
      laneNotes.push(
        ...noteIf(match, field, 'ports', place, `${label} "${clip(place)}" is not in your port list.`),
      );
      if (match.kind === 'none') {
        newPorts.push({
          field,
          name: tidyPlaceName(place),
          country: countryNameOf(country),
          type: mode === 'AIR' ? 'AIRPORT' : 'SEAPORT',
        });
      }
      return '';
    };
    const polId = portAt('polId', origin, lane.originCountry);
    const podId = portAt('podId', destination, lane.destinationCountry);

    const carrier = said(lane.carrier) ?? said(offer.carrier);
    const carrierMatch: Match | null = carrier === null ? null : matchParty(carrier, candidates.carriers);
    if (carrier !== null && carrierMatch !== null) {
      laneNotes.push(
        ...noteIf(
          carrierMatch,
          'carrierId',
          'carriers',
          carrier,
          `Carrier "${clip(carrier)}" is not in your ${mode === 'AIR' ? 'airlines' : 'shipping lines'}. Choose one, or add it under Setting → Carrier.`,
        ),
      );
    }

    const validity = validityOf(lane, offer);
    const code = iso === null ? '' : `${iso} `;
    const remarks = [
      said(lane.remarks),
      ...placed.unplaced.map((p) => `${p.heading}: ${code}${grouped(p.amount)}`),
      amountText(lane.minimum, 4) === null ? null : `Minimum: ${code}${grouped(lane.minimum!)}`,
      ...sharedRemarks,
    ]
      .filter((part) => part !== null)
      .join('\n');

    const prefill: RateReadPrefillDto = {
      polId,
      podId,
      carrierId: carrierMatch?.kind === 'match' ? carrierMatch.id : '',
      goodsTypeId: goodsMatch?.kind === 'match' ? goodsMatch.id : '',
      purchaseSourceType: source.type,
      purchaseSourceId: source.id,
      currencyId,
      validFrom: validity.from,
      validTo: validity.to,
      route: (said(lane.route) ?? '').slice(0, ROUTE_MAX),
      transitDays: daysText(lane.transitDays),
      freeDays: daysText(lane.freeDays),
      remarks: remarks.slice(0, REMARKS_MAX),
      prices: placed.prices,
      localCharges: charges.lines,
    };
    drafts.push({
      origin: origin === null ? null : clip(origin, 60),
      destination: destination === null ? null : clip(destination, 60),
      prefill,
      notes: [
        ...laneNotes,
        ...placed.notes.map((text): RateReadNoteDto => ({ field: null, text })),
        ...goodsNotes,
        ...validity.notes,
        ...currencyNotes,
        ...source.notes,
      ],
      newPorts,
    });
  }

  if (offer.lanes.length > RATE_READ_MAX_LANES) {
    notes.push(
      `The message has ${offer.lanes.length} rates. Only the first ${RATE_READ_MAX_LANES} were read; read the rest separately.`,
    );
  }
  if (unpriced.length > 0) {
    notes.push(
      `No price for one of this screen's columns was read for ${unpriced.slice(0, 5).join(', ')}${unpriced.length > 5 ? ` and ${unpriced.length - 5} more` : ''}, so ${unpriced.length === 1 ? 'it was' : 'they were'} left out.`,
    );
  }
  const others = [...new Set(offer.alsoOffers)].filter((other) => other !== mode);
  if (others.length > 0) {
    notes.push(
      `The message also has rates for ${others.map((other) => OTHER_SCREEN[other]).join(' and ')}. Read it again on that screen to add them.`,
    );
  }

  return { drafts, charges: charges.pending, notes, today: candidates.today };
}

// ---------------------------------------------------------------- the one call

/**
 * A sheet of sixty lanes is a long answer, and it is worth waiting for. No
 * higher than it needs to be: OpenRouter holds credit for all of it up front,
 * so a generous limit is refused (402) while there is still money for the call.
 */
const MAX_OUTPUT_TOKENS = 12_000;
const TIMEOUT_MS = 120_000;

export async function readRateOffer(
  input: {
    text: string;
    attachments?: ReadAttachments;
    candidates: RateCandidates;
    config: AiConfig;
  },
  chat: typeof chatJson = chatJson,
): Promise<RateReadResultDto> {
  const { mode, today } = input.candidates;
  const schema: z.ZodType<Offer> = mode === 'SEA_FCL' ? fclOfferSchema : breakOfferSchema;
  const request: ChatJsonRequest = {
    system: buildRatePrompt(mode, today),
    user: buildUserMessage(input.text, input.attachments),
    images: input.attachments?.images ?? [],
    schemaName: 'freight_offer',
    schema: jsonSchemaOf(schema),
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    timeoutMs: TIMEOUT_MS,
  };
  const answer = await chat(input.config, request, (content) => schema.parse(parseJsonLoose(content)));
  return buildRateDrafts(answer.value, input.candidates);
}
