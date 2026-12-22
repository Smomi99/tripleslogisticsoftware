import { z } from 'zod';

import { listDay } from './api';
import type { MovementType } from './inquiry';
// Type-only: shipment.ts imports from here, so a value import would be a cycle.
import type { ShipmentStatus } from './shipment';

/**
 * The quotation (§4.4, §5.3, §6.5) — the price the customer actually reads.
 *
 * Every figure here travels as a string. §4 rule 6 stores money as
 * NUMERIC(18,4) and a JSON number is a float: 1450.50 would not survive the
 * round trip intact, and this is the one document a customer can hold us to.
 */

export const QUOTATION_STATUSES = [
  'DRAFT',
  'SENT',
  'ACCEPTED',
  'REJECTED',
  'EXPIRED',
  'SUPERSEDED',
  'CANCELLED',
] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];

export const QUOTATION_STATUS_LABEL: Record<QuotationStatus, string> = {
  DRAFT: 'Draft',
  SENT: 'Sent',
  ACCEPTED: 'Accepted',
  REJECTED: 'Rejected',
  EXPIRED: 'Expired',
  SUPERSEDED: 'Superseded',
  CANCELLED: 'Cancelled',
};

/** The status pill's tone, wherever a quotation is listed. */
export const QUOTATION_STATUS_TONE: Record<QuotationStatus, 'active' | 'pending' | 'inactive' | 'overdue'> = {
  DRAFT: 'pending',
  SENT: 'pending',
  ACCEPTED: 'active',
  REJECTED: 'overdue',
  EXPIRED: 'inactive',
  SUPERSEDED: 'inactive',
  CANCELLED: 'inactive',
};

export const TRANSIT_TYPES = ['DIRECT', 'INDIRECT'] as const;
export type TransitType = (typeof TRANSIT_TYPES)[number];

export const QUOTATION_LINE_GROUPS = ['STANDARD', 'ADDITIONAL'] as const;
export type QuotationLineGroup = (typeof QUOTATION_LINE_GROUPS)[number];

export const QUOTATION_LINE_SOURCES = ['AUTO', 'MANUAL'] as const;
export type QuotationLineSource = (typeof QUOTATION_LINE_SOURCES)[number];

/** A quotation stops being editable once it has been answered or replaced. */
export const QUOTATION_EDITABLE: readonly QuotationStatus[] = ['DRAFT', 'SENT'];

export function quotationIsEditable(status: string): boolean {
  return (QUOTATION_EDITABLE as readonly string[]).includes(status);
}

/**
 * Whether a quotation can still be changed, given the bookings raised from it
 * (MODULE_BOOKING_CARGO §5.6).
 *
 * DRAFT is edited in place. SENT, and an ACCEPTED quotation none of whose
 * bookings is still live, are changed by issuing the next revision under the
 * same number (MODULE_INQUIRY_QUOTATION §5.3 rule 8) — the accepted revision
 * stays on the record, with the cancelled bookings that were made on it.
 *
 * Only CANCELLED releases a booking's hold. A REJECTED booking is still live:
 * C/S can put a new sailing to the customer from it.
 */
export function quotationCanChange(
  status: string,
  bookingStatuses: readonly string[],
): boolean {
  if (quotationIsEditable(status)) return true;
  return status === 'ACCEPTED' && bookingStatuses.every((s) => s === 'CANCELLED');
}

/**
 * Whether a quotation may be cancelled, so its inquiry can be quoted again
 * (client, 2026-10-29).
 *
 * Only the live issue of a number, once it has gone to the customer: a DRAFT
 * is deleted instead (§11 Q13), a SUPERSEDED revision is history, and an
 * ACCEPTED one is being worked on while any booking raised from it is live —
 * the rule quotationCanChange already draws.
 */
export function quotationCanCancel(status: string, bookingStatuses: readonly string[]): boolean {
  if (status === 'SENT' || status === 'REJECTED' || status === 'EXPIRED') return true;
  return status === 'ACCEPTED' && bookingStatuses.every((s) => s === 'CANCELLED');
}

/** `Cancel quotation`: a reason is required, as for a booking or an invoice. */
export const quotationCancelSchema = z.object({
  reason: z.string().trim().min(1, 'Say why this quotation is being cancelled.').max(2000, 'That reason is too long.'),
});
export type QuotationCancelInput = z.input<typeof quotationCancelSchema>;

/** A booking raised from a quotation, as the quotation shows it. */
export interface QuotationBookingDto {
  id: string;
  code: string;
  status: ShipmentStatus;
}

// ---------------------------------------------------------------------- DTOs

export interface QuotationLineDto {
  id: string;
  lineGroup: QuotationLineGroup;
  sortOrder: number;
  costHeadId: string;
  costHeadName: string;
  containerSizeId: string | null;
  /** Null renders as the wireframe's "No size". */
  containerSizeName: string | null;
  costUnitId: string | null;
  unitName: string | null;
  quantity: string;
  sellingPrice: string;
  currencyId: string;
  currencyCode: string;
  /** Generated: quantity x sellingPrice. */
  totalAmount: string;
  conversionRate: string;
  /** Generated: quantity x sellingPrice x conversionRate. */
  billAmountLocal: string;
  source: QuotationLineSource;
  remarks: string | null;
}

export interface QuotationCommodityDto {
  id: string;
  commodityItemId: string;
  commodityName: string;
  hsCode: string | null;
}

export interface QuotationRecipientDto {
  id: string;
  email: string;
  kind: 'TO' | 'CC';
  source: 'CUSTOMER' | 'MANUAL';
}

export interface QuotationDto {
  id: string;
  code: string;
  revisionNo: number;
  inquiryId: string;
  inquiryCode: string;
  quotationDate: string;
  validityDate: string | null;

  customerId: string;
  customerName: string;
  shipmentType: string;
  movementType: MovementType;
  polId: string;
  polName: string | null;
  polCode: string | null;
  podId: string;
  podName: string | null;
  podCode: string | null;
  goodsTypeId: string | null;
  goodsTypeName: string | null;
  placeOfReceipt: string | null;
  loadingType: string | null;
  tosId: string | null;
  tosName: string | null;
  modeId: string | null;
  modeName: string | null;

  carrierId: string;
  carrierName: string | null;
  firstVesselId: string | null;
  firstVesselName: string | null;
  transitType: TransitType | null;
  etd: string | null;
  eta: string | null;

  localCurrencyId: string;
  localCurrencyCode: string | null;
  conversionRate: string;
  /** §2.2 — true only for documents issued in the old two-currency layout. */
  printsConvertedTotal: boolean;

  sourceAgentQuoteId: string | null;

  /**
   * The column is named for a currency it never guaranteed.
   *
   * It is the sum of the line totals, and a line is priced in whatever
   * currency it was priced in — so on a quotation whose charges are in taka
   * this is taka, despite the name and despite everything that used to print
   * "USD" beside it. Read it with `totalCurrencyCode`, never alone.
   */
  totalAmountUsd: string | null;
  totalAmountLocal: string | null;
  amountInWords: string | null;

  /**
   * The currency every charge on this quotation is priced in.
   *
   * Null when they are not all the same — ocean freight in USD beside a local
   * charge in BDT is ordinary in this trade — and then there is no single
   * total to name, only `totalsByCurrency`.
   */
  totalCurrencyCode: string | null;
  /** What the charges come to, per currency. One entry in the usual case. */
  totalsByCurrency: { currencyCode: string; amount: string }[];

  status: QuotationStatus;
  sentAt: string | null;

  /** Every booking raised from this revision, cancelled ones included. */
  bookings: QuotationBookingDto[];
  /** quotationCanChange, decided by the server so the screen cannot drift. */
  editable: boolean;
  /** quotationCanCancel, likewise. */
  cancellable: boolean;
  cancelledAt: string | null;
  cancelReason: string | null;

  commodities: QuotationCommodityDto[];
  lines: QuotationLineDto[];
  recipients: QuotationRecipientDto[];
}

/** §6.7's row. Required Container is read from the inquiry, which owns it. */
export interface QuotationListItemDto {
  id: string;
  code: string;
  revisionNo: number;
  inquiryId: string;
  inquiryCode: string;
  quotationDate: string;
  customerName: string;
  commodities: string[];
  shipmentType: string;
  polCode: string | null;
  polName: string | null;
  podCode: string | null;
  podName: string | null;
  /** "20STD(1) + 40HC(1)", or "200 Kg" for air — rendered from inquiry_volume. */
  requiredContainer: string;
  validityDate: string | null;
  status: QuotationStatus;
  totalAmountUsd: string | null;
  /** What that total is in. Null when the charges do not share one currency. */
  totalCurrencyCode: string | null;
  /** quotationCanChange: whether the list offers Edit. */
  editable: boolean;
  /** quotationCanCancel, decided by the server. */
  cancellable: boolean;
  /** Bookings raised from this revision that are still live — cancelled ones left out. */
  bookingCount: number;
}

/**
 * How a quotation's total is labelled, wherever it is shown.
 *
 * One place, because the answer has to be the same on the screen, on the PDF
 * and in the email that announces it — and because the old answer was the
 * literal string "USD" in four separate files, which is how a quotation
 * priced in taka came to tell the customer it was dollars.
 */
export function totalCurrencyLabel(code: string | null): string {
  return code ?? 'mixed';
}

/**
 * A quotation is priced in one currency — client rule, 2026-09-11.
 *
 * The first charge decides it and every other charge follows. The screen keeps
 * them in step by moving all of them together, and the API refuses a save that
 * arrives mixed, because a hidden control is a courtesy and the check is what
 * actually holds.
 *
 * A price list that holds the freight in one currency and a local charge in
 * another (freight in USD, THC in taka, the ordinary way rates come in) is
 * converted as the quotation is raised (owner, 2026-12-22): the odd charges go
 * into the freight's currency at the workspace's rate, and the screen says which
 * and at what rate (QuotationConvertedCharge).
 *
 * Anything already stored mixed still reads and prints as a subtotal per
 * currency: nothing can create that state now, but a document that exists must
 * be shown as it is rather than as the rule wishes it were.
 */
export const QUOTATION_ONE_CURRENCY =
  'Every charge on a quotation has to be in the same currency.';

/**
 * A local charge the price list holds in another currency than the freight,
 * converted into the freight's currency when the quotation was raised.
 *
 * Amounts are decimal strings, like every money figure in a DTO. `rate` reads
 * "1 {rateUnit} = {rate} {rateOf}", turned whichever way gives a figure of at
 * least 1 ("1 USD = 122 BDT", never "1 BDT = 0.0082 USD").
 */
export interface QuotationConvertedCharge {
  costHeadName: string;
  containerSizeName: string | null;
  fromCurrencyCode: string;
  fromAmount: string;
  toCurrencyCode: string;
  toAmount: string;
  rateUnit: string;
  rate: string;
  rateOf: string;
}

/** What raising a quotation answers: the quotation, and what was converted on the way. */
export interface QuotationCreatedDto extends QuotationDto {
  convertedCharges: QuotationConvertedCharge[];
}

// -------------------------------------------------------------------- inputs

const money = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'Use digits, up to four decimal places.');

const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,3})?$/, 'Use digits, up to three decimal places.');

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.');

export const quotationLineInputSchema = z.object({
  id: z.string().optional(),
  lineGroup: z.enum(QUOTATION_LINE_GROUPS).default('STANDARD'),
  costHeadId: z.string().min(1, 'Choose a cost head.'),
  containerSizeId: z.string().nullish(),
  costUnitId: z.string().nullish(),
  quantity,
  sellingPrice: money,
  currencyId: z.string().min(1, 'Choose a currency.'),
  source: z.enum(QUOTATION_LINE_SOURCES).default('MANUAL'),
  priceSourceRateLineId: z.string().nullish(),
  priceSourceLocalChargeId: z.string().nullish(),
  remarks: z.string().trim().max(1000).nullish(),
});

export type QuotationLineInput = z.infer<typeof quotationLineInputSchema>;

export const quotationCreateSchema = z.object({
  /** §5.3 rule 1: a quotation cannot exist without an inquiry. */
  inquiryId: z.string().min(1, 'Choose the inquiry this quotation answers.'),
  carrierId: z.string().min(1, 'Choose the carrier.'),
  quotationDate: isoDate,
  validityDate: isoDate.nullish(),
  firstVesselId: z.string().nullish(),
  transitType: z.enum(TRANSIT_TYPES).nullish(),
  etd: isoDate.nullish(),
  eta: isoDate.nullish(),
  /**
   * Optional since the form stopped asking.
   *
   * A quotation is priced in whatever its charges are priced in, and the
   * workspace base currency is what any conversion is taken against — so
   * there was nothing left for the user to decide. Left accepted because it
   * still records what the quotation was raised against; absent, the base is
   * used.
   */
  localCurrencyId: z.string().min(1, 'Choose the billing currency.').nullish(),
  /**
   * What the freight is called on the customer's document.
   *
   * The price table prices the box but does not name the charge: freight_rate
   * has no cost head, only rate_local_charge does. Naming the freight is a
   * sales decision rather than a purchasing one, so it is asked here — see the
   * §11 note. Optional: without it the local charges still pull and the freight
   * lines are left for the user to add.
   */
  freightCostHeadId: z.string().nullish(),
  sourceAgentQuoteId: z.string().nullish(),
});

export type QuotationCreateInput = z.infer<typeof quotationCreateSchema>;

export const quotationUpdateSchema = z.object({
  quotationDate: isoDate.optional(),
  validityDate: isoDate.nullish(),
  carrierId: z.string().min(1).optional(),
  firstVesselId: z.string().nullish(),
  transitType: z.enum(TRANSIT_TYPES).nullish(),
  etd: isoDate.nullish(),
  eta: isoDate.nullish(),
  placeOfReceipt: z.string().trim().max(1000).nullish(),
  tosId: z.string().nullish(),
  modeId: z.string().nullish(),
  goodsTypeId: z.string().nullish(),
  /**
   * §5.4: the frozen rate is editable before sending and never after. The route
   * enforces the "never after" half — a schema cannot see the status.
   */
  conversionRate: money.optional(),
  lines: z.array(quotationLineInputSchema).optional(),
});

export type QuotationUpdateInput = z.infer<typeof quotationUpdateSchema>;

export const quotationSendSchema = z.object({
  recipients: z
    .array(
      z.object({
        email: z.string().trim().email('That is not an email address.'),
        kind: z.enum(['TO', 'CC']).default('TO'),
      }),
    )
    .min(1, 'Add at least one address to send it to.'),
});

export type QuotationSendInput = z.infer<typeof quotationSendSchema>;

const listId = z.string().regex(/^\d+$/, 'Choose from the list.').optional();

export const quotationListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().optional(),
  status: z.enum(QUOTATION_STATUSES).optional(),
  customerId: z.string().optional(),
  /**
   * The person's own quotations — the ones they made or sold — even when they
   * may see everyone's (the Assistant's "my quotations", My day's Mine).
   * "true"/"false" read as words: z.coerce.boolean would take "false" as true.
   */
  mine: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  /*
   * The lane and the salesperson (owner, 2026-12-05) — the Assistant's
   * "quotations to Hamburg", "Karim's quotations" — and the last day of
   * validity, both days included, for "ending this week".
   */
  polId: listId,
  podId: listId,
  salesmanId: listId,
  validFrom: listDay,
  validTo: listDay,
});

export type QuotationListQuery = z.infer<typeof quotationListQuerySchema>;

/**
 * §6.6's three standing notes, as the product's default wording.
 *
 * The spec says they are "stored as editable tenant text, not hardcoded", and
 * the storage is notification_setting.quotation_notes. This is what a workspace
 * that has never touched them is offered — a default, not a fallback nobody can
 * reach: the settings screen pre-fills with it and the tenant edits from there.
 *
 * Kept here rather than in the PDF renderer so the screen that edits them and
 * the document that prints them cannot disagree about what the default is.
 */
export const DEFAULT_QUOTATION_NOTES = [
  'This is a quotation only; the final freight invoice follows the shipment.',
  'Excludes all VAT & TAX; if TDS is deducted, 1% is added to total invoice value.',
  'Payment before BL release by pay order, cash, or online transfer.',
].join('\n');

/**
 * The notes to print: the tenant's own, or the product default.
 *
 * Null and empty are different answers. Null is a workspace that has never
 * touched them, and gets the product's wording; an empty string is one that
 * cleared them on purpose, and gets none. `??` rather than `||` is what keeps
 * the two apart.
 */
export function quotationNotes(stored: string | null | undefined): string[] {
  const text = stored ?? DEFAULT_QUOTATION_NOTES;
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}
