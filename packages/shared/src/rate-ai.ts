import type { ChargeSide, LocalChargeInput, PurchaseSourceType } from './freight-rate';
import type { LookupOption } from './cost-head';
import type { InquiryReadNewPortDto } from './inquiry-ai';

/**
 * Purchase → Sea Freight (FCL), Sea Freight (LCL), Air Freight Purchase, "Fill
 * from message" (owner request, 2026-12-03).
 *
 * A carrier's, agent's or airline's offer — pasted, or the PDF, Word document
 * or picture it came in — is read into one draft rate per lane. Nothing is
 * saved by this: the rates are shown as one short form to check, and Add sends
 * each through the same create as a rate typed by hand.
 */

/** A rate sheet pasted as text runs longer than a customer's request. */
export const RATE_READ_TEXT_MAX = 20_000;

/** The most rates one message is read into. */
export const RATE_READ_MAX_LANES = 60;

/**
 * The add row's own fields, as text. '' is a field the message did not settle,
 * for the person to fill.
 */
export interface RateReadPrefillDto {
  polId: string;
  podId: string;
  carrierId: string;
  goodsTypeId: string;
  purchaseSourceType: PurchaseSourceType;
  purchaseSourceId: string;
  currencyId: string;
  validFrom: string;
  validTo: string;
  route: string;
  transitDays: string;
  freeDays: string;
  remarks: string;
  /** tierId → buy price. */
  prices: Record<string, string>;
  localCharges: LocalChargeInput[];
}

/** Something to do by hand. With a `field`, only until that field is filled. */
export interface RateReadNoteDto {
  field: 'polId' | 'podId' | 'carrierId' | 'goodsTypeId' | 'purchaseSourceId' | 'currencyId' | null;
  text: string;
}

/** One lane of the offer: one rate. */
export interface RateReadDraftDto {
  /** The places as the message wrote them. */
  origin: string | null;
  destination: string | null;
  prefill: RateReadPrefillDto;
  notes: RateReadNoteDto[];
  /** Places the port list does not have, offered for adding. */
  newPorts: InquiryReadNewPortDto[];
}

/**
 * A charge the message puts on every rate whose cost head the workspace does
 * not have, or could be one of several. It becomes a new cost head, goes under
 * one there is, or stays in Remarks — decided once, for every rate.
 */
export interface RateReadChargeDto {
  key: string;
  /** What a new cost head would be called: "SCT (Suez Canal Transit)". */
  name: string;
  /** The charge in the sender's terms: "SCT (Suez Canal Transit): USD 18 / 36 / 36 per 20D / 40D / 40hc". */
  wording: string;
  /** The units the message's basis can mean; every unit when it gives none. */
  units: LookupOption[];
  /**
   * The unit to start a new cost head with. Null when the person has to say:
   * the basis is open, or the workspace has cost heads this could belong to.
   */
  newUnitId: string | null;
  lines: RateReadChargeLineDto[];
}

/** One line of Local charges, still without its cost head. */
export interface RateReadChargeLineDto {
  side: ChargeSide;
  /** '' applies to every size. */
  containerSizeId: string;
  amount: string;
  currencyId: string;
}

export interface RateReadResultDto {
  /** One per lane, in the message's order. May be empty: the message held no rates of this kind. */
  drafts: RateReadDraftDto[];
  /** Charges still needing a cost head. The settled ones are in each draft already. */
  charges: RateReadChargeDto[];
  /** What is true of the whole message. */
  notes: string[];
  /** Today in the workspace's zone, to tell a lapsed offer. */
  today: string;
}

// -------------------------------------------------- working through the drafts

/** The parts of the add row that matter to the rates still waiting behind it. */
export interface RateDraftFields extends RateReadPrefillDto {
  status: string;
  profitType: string;
  profitValue: string;
}

/** One rate of the offer while it waits to be added. */
export interface RateQueueItem<D extends RateDraftFields = RateDraftFields> {
  origin: string | null;
  destination: string | null;
  draft: D;
  notes: RateReadNoteDto[];
  newPorts: InquiryReadNewPortDto[];
  state: 'waiting' | 'added' | 'skipped';
  /** Why the server would not take it, until it is tried again. */
  error: string | null;
}

/**
 * What one offer says once for all its rates. Prices, route, transit and free
 * days are the lane's own, so they are never carried.
 */
const CARRIED = [
  'carrierId',
  'goodsTypeId',
  'currencyId',
  'validFrom',
  'validTo',
  'remarks',
  'status',
  'profitType',
  'profitValue',
] as const satisfies readonly (keyof RateDraftFields)[];

const samePlace = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();

const sameCharges = (a: LocalChargeInput[], b: LocalChargeInput[]): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The queue with the add row's edits in it: the current rate becomes `edited`,
 * and each change that belongs to the whole offer goes to the rates not added
 * yet that had the same value before it — so the carrier is chosen once, and a
 * rate the message gave a different carrier keeps its own. A port goes to the
 * rates that name the same place at the same end.
 */
export function carryRateEdits<D extends RateDraftFields>(
  queue: RateQueueItem<D>[],
  current: number,
  edited: D,
): RateQueueItem<D>[] {
  const from = queue[current];
  if (from === undefined) return queue;
  const before = from.draft;

  return queue.map((item, index) => {
    if (index === current) return { ...item, draft: edited };
    // An added rate is saved as it was. A skipped one may yet be put back.
    if (item.state === 'added') return item;

    const next: D = { ...item.draft };
    for (const field of CARRIED) {
      if (edited[field] !== before[field] && next[field] === before[field]) {
        Object.assign(next, { [field]: edited[field] });
      }
    }
    // Who it was bought from is one answer in two controls.
    if (
      next.purchaseSourceType === before.purchaseSourceType &&
      next.purchaseSourceId === before.purchaseSourceId
    ) {
      next.purchaseSourceType = edited.purchaseSourceType;
      next.purchaseSourceId = edited.purchaseSourceId;
    }
    if (sameCharges(next.localCharges, before.localCharges)) next.localCharges = edited.localCharges;
    if (samePlace(item.origin, from.origin) && next.polId === before.polId) next.polId = edited.polId;
    if (samePlace(item.destination, from.destination) && next.podId === before.podId) {
      next.podId = edited.podId;
    }
    return { ...item, draft: next };
  });
}

/** What a rate still needs before it can be added, as the add row names it. */
export function missingRateFields(draft: RateDraftFields): string[] {
  const missing: string[] = [];
  if (draft.polId === '') missing.push('POL');
  if (draft.podId === '') missing.push('POD');
  if (draft.carrierId === '') missing.push('Carrier');
  if (draft.goodsTypeId === '') missing.push('Goods type');
  if (Object.values(draft.prices).every((price) => price.trim() === '')) missing.push('a price');
  if (draft.currencyId === '') missing.push('Currency');
  if (draft.validFrom === '') missing.push('Valid from');
  if (draft.validTo === '') missing.push('Valid to');
  if (draft.purchaseSourceId === '') missing.push('Bought from');
  return missing;
}

// --------------------------------------------- the fields one offer says once

/** Filled in once for every rate, above the list. */
export type SharedRateField = 'carrierId' | 'goodsTypeId' | 'currencyId' | 'validFrom' | 'validTo' | 'remarks';

/** What the rates to be added all say; null when they differ. */
export function sharedRateValue<D extends RateDraftFields>(
  queue: RateQueueItem<D>[],
  of: SharedRateField | ((draft: D) => string),
): string | null {
  const read = typeof of === 'function' ? of : (draft: D): string => draft[of];
  const values = new Set(queue.flatMap((item) => (item.state === 'waiting' ? [read(item.draft)] : [])));
  return values.size === 1 ? [...values][0]! : null;
}

/**
 * Sets a shared field. Where the rates differ, only the blank ones take it: a
 * value the message gave one rate is not overwritten by filling the others.
 */
export function fillSharedField<D extends RateDraftFields>(
  queue: RateQueueItem<D>[],
  field: SharedRateField,
  value: string,
): RateQueueItem<D>[] {
  const before = sharedRateValue(queue, field);
  return queue.map((item) => {
    const own = item.draft[field];
    if (item.state === 'added' || (own !== '' && own !== before)) return item;
    const draft: D = { ...item.draft, [field]: value };
    // Bought from the carrier itself unless something says otherwise.
    if (
      field === 'carrierId' &&
      draft.purchaseSourceType === 'CARRIER' &&
      (draft.purchaseSourceId === own || draft.purchaseSourceId === '') &&
      !namesAnotherSeller(item)
    ) {
      draft.purchaseSourceId = value;
    }
    // The end never sits before the start, as in the add row.
    if (field === 'validFrom' && draft.validTo !== '' && draft.validTo < value) draft.validTo = value;
    return { ...item, draft };
  });
}

/** The message says who sent the offer, and it is nobody on file. */
const namesAnotherSeller = (item: RateQueueItem): boolean =>
  item.notes.some((note) => note.field === 'purchaseSourceId');

/** One value for who it was bought from, whichever of the three lists that is in. */
export const sellerOf = (draft: RateDraftFields): string =>
  draft.purchaseSourceId === '' ? '' : `${draft.purchaseSourceType}:${draft.purchaseSourceId}`;

export function fillSeller<D extends RateDraftFields>(
  queue: RateQueueItem<D>[],
  type: PurchaseSourceType,
  id: string,
): RateQueueItem<D>[] {
  const before = sharedRateValue(queue, sellerOf);
  return queue.map((item) => {
    const own = sellerOf(item.draft);
    if (item.state === 'added' || (own !== '' && own !== before)) return item;
    return { ...item, draft: { ...item.draft, purchaseSourceType: type, purchaseSourceId: id } };
  });
}

/** An offer for one carrier that does not say who sent it was bought from that carrier. */
export function withSellerFromCarrier<D extends RateDraftFields>(
  queue: RateQueueItem<D>[],
): RateQueueItem<D>[] {
  const carrier = sharedRateValue(queue, 'carrierId');
  return carrier === null || carrier === '' ? queue : fillSharedField(queue, 'carrierId', carrier);
}

// ------------------------------------------------------------------ the profit

/**
 * The profit a rate read from a message starts with (owner, 2026-12-08): 5
 * percent on each buy price, in sight in step 1 with the sell price under each
 * buy price, and changeable before Add. Only for someone who may set profit;
 * for anyone else the server stores none, as for a rate typed by hand.
 */
export const OFFER_PROFIT = { profitType: 'PERCENT', profitValue: '5' } as const;

/** What the server takes as a profit: blank (none) or a number of up to 4 places. */
export const isProfitValue = (value: string): boolean =>
  value.trim() === '' || /^\d{1,14}(\.\d{1,4})?$/.test(value.trim());

/**
 * Sets the profit on every rate not added yet. It is a pricing choice the
 * message never makes, so unlike the fields read from it, it goes on every
 * rate, not only the blank ones.
 */
export function fillRateProfit<D extends RateDraftFields>(
  queue: RateQueueItem<D>[],
  profit: Partial<Pick<RateDraftFields, 'profitType' | 'profitValue'>>,
): RateQueueItem<D>[] {
  return queue.map((item) => (item.state === 'added' ? item : { ...item, draft: { ...item.draft, ...profit } }));
}

// ------------------------------------------------------- settling the charges

/** Where a charge the workspace has no cost head for goes. */
export type RateChargeChoice =
  | { kind: 'NEW'; unitId: string }
  | { kind: 'COST_HEAD'; costHeadId: string }
  | { kind: 'REMARKS' };

/** What the server counts as the same charge twice. */
const chargeKey = (c: {
  costHeadId: string;
  side?: ChargeSide | undefined;
  containerSizeId?: string | null | undefined;
}): string => `${c.costHeadId}:${c.side ?? 'POL'}:${c.containerSizeId ?? ''}`;

/**
 * A rate with the charge on it, as local charge lines or as a line of Remarks.
 * Null when the rate already has that cost head for one of the same sizes:
 * a second line would be refused, and adding the two amounts is not ours to do.
 */
export function settleRateCharge<D extends Pick<RateReadPrefillDto, 'localCharges' | 'remarks'>>(
  draft: D,
  charge: RateReadChargeDto,
  choice: Exclude<RateChargeChoice, { kind: 'NEW' }>,
): D | null {
  if (choice.kind === 'REMARKS') {
    return { ...draft, remarks: [draft.remarks.trim(), charge.wording].filter((s) => s !== '').join('\n') };
  }
  const lines = charge.lines.map((line) => ({ costHeadId: choice.costHeadId, ...line }));
  const taken = new Set(draft.localCharges.map(chargeKey));
  if (lines.some((line) => taken.has(chargeKey(line)))) return null;
  return { ...draft, localCharges: [...draft.localCharges, ...lines] };
}
