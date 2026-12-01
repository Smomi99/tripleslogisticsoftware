import { z } from 'zod';

import type { ShipmentType } from './inquiry';
import { TRANSIT_TYPES } from './quotation';

/**
 * Documentation — Shipment Advise and BL Draft (docs/MODULE_DOCUMENTATION.md).
 *
 * Transcribed from the client's `Design (6).xlsx` sheets `Shipment Advise.-Sea`,
 * `Shipment Advise-Air`, `BL Draft-outbound` and `BL Draft-outbound-Customer`.
 * Every field here is a cell on one of those sheets; anything that was not is
 * an open question in §12 of the spec, not a column.
 */

// ------------------------------------------------------------ shipment advise

export const ADVISE_STATUSES = ['DRAFT', 'SENT', 'CANCELLED'] as const;
export type AdviseStatus = (typeof ADVISE_STATUSES)[number];

export const ADVISE_STATUS_LABEL: Record<AdviseStatus, string> = {
  DRAFT: 'Draft',
  SENT: 'Sent',
  CANCELLED: 'Cancelled',
};

/** Direct / Indirect (B13 on both sheets) — the quotation's list, reused. */
export type TransitTypeValue = (typeof TRANSIT_TYPES)[number];

/**
 * One row of the PO grid (row 17 of both sheets).
 *
 * A snapshot: these values were copied from the CLP and the cargo receipts when
 * the advise was built, not joined at read time (§3.2).
 */
export interface ShipmentAdviseLineDto {
  id: string;
  poNo: string;
  itemCode: string;
  sku: string | null;
  ctnQty: number;
  pcsQty: number | null;
  netWeightKg: string | null;
  grossWeightKg: string | null;
  cartonLengthCm: string | null;
  cartonWidthCm: string | null;
  cartonHeightCm: string | null;
  volumeCbm: string | null;
  /** Air only — the M17 column the air sheet adds. */
  chargeableWtKg: string | null;
  cargoReceiptDate: string | null;
  stuffingDate: string | null;
  efrNo: string | null;
  /** Which container these cartons went into. Null on air (§3.7). */
  clpCode: string | null;
  containerNo: string | null;
  sealNo: string | null;
  /** The container size's code, e.g. 20STD. */
  containerSize: string | null;
  /** CR-005: the booking this PO is on — an advise may cover several. */
  bookingNo: string;
}

// ------------------------------------------------- CR-005: one advise per EFR

/**
 * How a booking stands against the one an advise is made from (CR-005 §2).
 *
 * LEAD is that booking. FULL shares the quotation, the EFR, the sailing, the
 * shipper and the consignee, and is on the advise whenever it is ready —
 * the client's rule is one advise per EFR. WARN differs only in shipper or
 * consignee, and the user decides. REFUSED cannot share a bill of lading: a
 * different sailing, or a booking received under more than one EFR.
 */
export const ADVISE_GROUP_MATCHES = ['LEAD', 'FULL', 'WARN', 'REFUSED'] as const;
export type AdviseGroupMatch = (typeof ADVISE_GROUP_MATCHES)[number];

export const ADVISE_GROUP_MATCH_LABEL: Record<AdviseGroupMatch, string> = {
  LEAD: 'This booking',
  FULL: 'Same EFR',
  WARN: 'Same EFR — check',
  REFUSED: 'Kept apart',
};

export interface AdviseGroupBookingDto {
  shipmentId: string;
  bookingNo: string;
  match: AdviseGroupMatch;
  /** Why it is WARN or REFUSED. Null for LEAD and FULL. */
  reason: string | null;
  /** As typed on its confirmed cargo receipts. */
  efrNos: string[];
  /** Null when it can be advised now; otherwise what it is waiting for. */
  blockedReason: string | null;
  /** The live advise it is on, if any — this one or another. */
  adviseId: string | null;
  adviseCode: string | null;
  /** On this advise (or, on the prefill, on the advise about to be made). */
  included: boolean;
}

export interface AdviseGroupDto {
  /** The EFR the bookings share, as typed. Null when there is no group to form. */
  efrNo: string | null;
  /** Why the booking is not grouped, when it is not — no EFR, or several. */
  note: string | null;
  bookings: AdviseGroupBookingDto[];
}

/** Row 21 of the sheet — the totals line. */
export interface ShipmentAdviseTotalsDto {
  poCount: number;
  ctnQty: number;
  pcsQty: number | null;
  netWeightKg: string | null;
  grossWeightKg: string | null;
  volumeCbm: string | null;
  chargeableWtKg: string | null;
}

export interface ShipmentAdviseDto {
  id: string;
  code: string;
  status: AdviseStatus;
  shipmentId: string;
  bookingNo: string;
  shipmentType: 'SEA' | 'AIR';
  customerName: string;
  exporterName: string | null;
  /** Sea: the carrier. Air: the airline. One field, two words (§4). */
  carrierId: string;
  carrierName: string;
  transitType: TransitTypeValue;
  firstVesselId: string | null;
  firstVesselName: string | null;
  voyageNo: string | null;
  firstFlightNo: string | null;
  polId: string;
  polName: string;
  podId: string;
  podName: string;
  etd: string | null;
  eta: string | null;
  /** Air only (§3.7). */
  stuffingDate: string | null;
  houseBlNo: string;
  mblNo: string | null;
  /** Inbound only: the overseas agent's house bill, typed after the MBL. */
  agentHblNo: string | null;
  sentAt: string | null;
  sentByName: string | null;
  cancelReason: string | null;
  lines: ShipmentAdviseLineDto[];
  totals: ShipmentAdviseTotalsDto;
  /** The customer's contacts, prefilled into the send form (sheet B24). */
  recipients: { name: string | null; email: string }[];
  /** CR-005: every booking the advise covers, the one it was made from first. */
  bookingNos: string[];
  /** CR-005: the bookings sharing the EFR, on this advise or not. */
  group: AdviseGroupDto;
}

/**
 * What the screen offers before an advise exists — the pulled document, not yet
 * saved. Same shape as the real thing so the form is written once.
 */
export interface ShipmentAdvisePrefillDto
  extends Omit<ShipmentAdviseDto, 'id' | 'code' | 'status' | 'houseBlNo' | 'sentAt' | 'sentByName' | 'cancelReason'> {
  /** Why it cannot be created yet, when it cannot. */
  blockedReason: string | null;
  /**
   * CR-005: a live advise already carries this booking's EFR, so this booking
   * joins that one instead of starting another — "Add to SA-…" while it is a
   * draft, cancel and reissue once it has been sent.
   */
  existingAdvise: { id: string; code: string; status: AdviseStatus } | null;
}

const optionalText = (max: number, message = 'That is too long.') =>
  z.string().trim().max(max, message).nullish();

const idString = z.string().regex(/^\d+$/, 'Pick one from the list.');

/**
 * The header a user may change (B12–B14), and nothing else.
 *
 * The PO grid is never submitted: it is pulled from the CLP by the build step,
 * and letting a client post it would make the document say whatever the browser
 * decided it said.
 */
export const shipmentAdviseHeaderSchema = z.object({
  carrierId: idString,
  transitType: z.enum(TRANSIT_TYPES),
  firstVesselId: idString.nullish(),
  voyageNo: optionalText(200),
  firstFlightNo: optionalText(200),
  polId: idString,
  podId: idString,
  /** ISO datetimes. The sea screen shows the date half, air shows both (§2.2). */
  etd: z.string().datetime({ offset: true }).nullish(),
  eta: z.string().datetime({ offset: true }).nullish(),
  stuffingDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date.')
    .nullish(),
  mblNo: optionalText(64),
  /** Inbound bookings only; the API refuses it on any other. */
  agentHblNo: optionalText(64),
});

export type ShipmentAdviseHeaderInput = z.infer<typeof shipmentAdviseHeaderSchema>;

/**
 * `Make Shipment Advise`. CR-005: `shipmentIds` are the warned bookings the
 * user ticked in. Bookings that fully match are added by the API whatever is
 * sent — the client's rule is one advise per EFR — so they are not listed here.
 */
export const shipmentAdviseCreateSchema = shipmentAdviseHeaderSchema.extend({
  shipmentIds: z.array(idString).max(50, 'That is too many bookings.').optional(),
});

export type ShipmentAdviseCreateInput = z.infer<typeof shipmentAdviseCreateSchema>;

/** CR-005 `Add to SA-…`: one more booking of the EFR onto a draft advise. */
export const shipmentAdviseAddBookingSchema = z.object({
  shipmentId: idString,
});

export type ShipmentAdviseAddBookingInput = z.infer<typeof shipmentAdviseAddBookingSchema>;

const emailList = z
  .array(
    z.object({
      email: z.string().trim().toLowerCase().email('Check this email address.'),
      name: optionalText(200),
    }),
  )
  .min(1, 'Add at least one recipient.')
  .max(50, 'That is too many recipients.');

/** B26's `Save & Send`. The subject is B29's, filled in by the API. */
export const shipmentAdviseSendSchema = z.object({
  to: emailList,
  cc: z
    .array(
      z.object({
        email: z.string().trim().toLowerCase().email('Check this email address.'),
        name: optionalText(200),
      }),
    )
    .max(50, 'That is too many recipients.')
    .optional(),
  note: optionalText(4000),
});

export type ShipmentAdviseSendInput = z.infer<typeof shipmentAdviseSendSchema>;

export const shipmentAdviseCancelSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why this advise is being cancelled. The customer has already seen it.')
    .max(2000, 'That reason is too long.'),
});

export type ShipmentAdviseCancelInput = z.infer<typeof shipmentAdviseCancelSchema>;

/**
 * The bill numbers on an advise, typed or corrected after it has gone (owner,
 * 2026-12-01): they come from the carrier and the agent, often later. The rest
 * of a sent advise still changes only by cancelling and reissuing it.
 */
export const shipmentAdviseBillNumbersSchema = z.object({
  mblNo: optionalText(64),
  /** Inbound bookings only; the API refuses it on any other. */
  agentHblNo: optionalText(64),
});

export type ShipmentAdviseBillNumbersInput = z.infer<typeof shipmentAdviseBillNumbersSchema>;

/**
 * An import's `Skip BL` (owner, 2026-12-01): no BL is drafted here, and the
 * overseas agent's BL is kept instead — as Copy Doc Upload's House BL paper.
 */
export interface BlSkipDto {
  /** The agent's BL on file for this booking, uploaded here or on Copy Doc Upload. */
  houseBl: { fileName: string; uploadedAt: string; uploadedByName: string | null } | null;
}

// ------------------------------------------------------------------ BL draft

export const BL_DRAFT_STATUSES = ['DRAFT', 'SUBMITTED', 'APPROVED', 'SENT', 'CANCELLED'] as const;
export type BlDraftStatus = (typeof BL_DRAFT_STATUSES)[number];

export const BL_DRAFT_STATUS_LABEL: Record<BlDraftStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted by customer',
  APPROVED: 'Approved',
  SENT: 'Sent',
  CANCELLED: 'Cancelled',
};

export const BL_DRAFT_ORIGINS = ['STAFF', 'CUSTOMER'] as const;
export type BlDraftOrigin = (typeof BL_DRAFT_ORIGINS)[number];

/** The B40 block — one row per container, pulled from the booking's CLPs. */
export interface BlDraftContainerDto {
  id: string;
  containerNo: string | null;
  containerSize: string | null;
  sealNo: string | null;
  ctnQty: number | null;
  grossWeightKg: string | null;
  measurementCbm: string | null;
}

/**
 * §14: one leg of an air waybill's routing — the flights as the advise and the
 * schedule it was built from hold them. Read, never typed on the draft: the
 * flights are the booking's, and the advise is where they were agreed.
 */
export interface AirRouteLegDto {
  legNo: number;
  flightNo: string | null;
  /** The airline's two-character designator from the flight number, or its name. */
  carrier: string | null;
  fromCode: string;
  fromName: string;
  toCode: string;
  toName: string;
  /** ISO timestamp of the departure, when the schedule has one. */
  departure: string | null;
}

export interface BlDraftDto {
  id: string;
  code: string;
  status: BlDraftStatus;
  origin: BlDraftOrigin;
  /** §14: SEA is a bill of lading, AIR a House Air Waybill — one row, two documents. */
  shipmentType: ShipmentType;
  shipmentId: string;
  bookingNo: string;
  /** CR-005: every booking the bill covers — its advise's bookings. */
  bookingNos: string[];
  customerName: string;
  blNo: string;
  mblNo: string | null;
  manifestNo: string | null;

  shipperText: string;
  consigneeText: string;
  notifyText: string;
  alsoNotifyText: string | null;

  exportReferences: string | null;
  forwardingAgentReferences: string | null;
  pointCountryOfOrigin: string | null;

  /** Required on sea; an air waybill has neither (§14). */
  preCarriageByModeId: string | null;
  preCarriageByModeName: string | null;
  placeOfReceipt: string | null;

  deliveryAgentId: string | null;
  deliveryAgentName: string | null;
  deliveryAgentText: string | null;

  oceanVesselVoyage: string | null;
  polId: string;
  polName: string;
  podId: string;
  podName: string;
  placeOfDelivery: string | null;

  packagesDescription: string | null;
  marksAndNumbers: string | null;
  grossWeightKg: string | null;
  measurementCbm: string | null;
  /** §14, air: No. of Pieces and Chargeable Weight. Null on sea. */
  packageCount: number | null;
  chargeableWeightKg: string | null;

  freightPayableAt: string | null;
  originalBlCount: number | null;
  /** Sea: Laden on Board Date. Air: Executed on (Date). */
  ladenOnBoardDate: string | null;

  /** §14: the air waybill's flights. Empty on sea. */
  airRoute: AirRouteLegDto[];

  submittedAt: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  /** §13: set by BL Print. Kept on a cancelled draft — a voided issue is history. */
  issuedAt: string | null;
  cancelReason: string | null;

  containers: BlDraftContainerDto[];
  recipients: { name: string | null; email: string }[];
}

export interface BlDraftPrefillDto
  extends Omit<
    BlDraftDto,
    | 'id'
    | 'code'
    | 'status'
    | 'origin'
    | 'submittedAt'
    | 'approvedAt'
    | 'sentAt'
    | 'issuedAt'
    | 'cancelReason'
  > {
  blockedReason: string | null;
}

/**
 * The BL form (§2.3).
 *
 * The party blocks are required and free text: a bill of lading without a
 * shipper, a consignee and a notify party is not a bill of lading. B34 and F34
 * are starred on the client's sheet, so `preCarriageByModeId` and
 * `placeOfReceipt` are required on a sea bill — by `seaBillGaps` below, since
 * an air waybill (§14) has neither box and this schema does not know the mode.
 *
 * `blNo` is absent on purpose — it comes from the advise (§3.3) and is not the
 * form's to set.
 */
export const blDraftInputSchema = z.object({
  manifestNo: optionalText(64),

  shipperText: z.string().trim().min(1, 'The shipper block is required.').max(2000, 'That is too long.'),
  consigneeText: z.string().trim().min(1, 'The consignee block is required.').max(2000, 'That is too long.'),
  notifyText: z.string().trim().min(1, 'The notify party block is required.').max(2000, 'That is too long.'),
  alsoNotifyText: optionalText(2000),

  exportReferences: optionalText(2000),
  forwardingAgentReferences: optionalText(2000),
  pointCountryOfOrigin: optionalText(500),

  preCarriageByModeId: idString.nullish(),
  placeOfReceipt: optionalText(500),

  deliveryAgentId: idString.nullish(),
  deliveryAgentText: optionalText(2000),

  oceanVesselVoyage: optionalText(500),
  polId: idString,
  podId: idString,
  placeOfDelivery: optionalText(500),

  packagesDescription: optionalText(8000),
  marksAndNumbers: optionalText(8000),
  grossWeightKg: z.number().nonnegative('Weight cannot be negative.').nullish(),
  measurementCbm: z.number().nonnegative('Measurement cannot be negative.').nullish(),
  /** §14, air: No. of Pieces and Chargeable Weight. Ignored on a sea bill. */
  packageCount: z
    .number()
    .int('Use a whole number of pieces.')
    .min(0, 'That cannot be negative.')
    .max(9_999_999, 'That is too many.')
    .nullish(),
  chargeableWeightKg: z.number().nonnegative('Weight cannot be negative.').nullish(),

  freightPayableAt: optionalText(500),
  originalBlCount: z.number().int().min(0, 'That cannot be negative.').max(99, 'That is too many.').nullish(),
  ladenOnBoardDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date.')
    .nullish(),
});

export type BlDraftInput = z.infer<typeof blDraftInputSchema>;

/**
 * What a sea bill requires that an air waybill does not have at all — B34 and
 * F34, starred on the client's sheet. Field errors in the shape the API returns
 * them, or null when there are none.
 */
export function seaBillGaps(input: BlDraftInput): Record<string, string[]> | null {
  const gaps: Record<string, string[]> = {};
  if ((input.preCarriageByModeId ?? '') === '') {
    gaps['preCarriageByModeId'] = ['Pre-carriage by (mode) is required.'];
  }
  if ((input.placeOfReceipt ?? '').trim() === '') {
    gaps['placeOfReceipt'] = ['Place of receipt is required.'];
  }
  return Object.keys(gaps).length === 0 ? null : gaps;
}

/**
 * §14: what the bill is called, by mode. Sea issues a House BL against the
 * carrier's MBL; air a House Air Waybill against the airline's MAWB. One table
 * so every screen, list and message says the same words for the same booking.
 */
export const BILL_TERMS = {
  SEA: {
    short: 'BL',
    house: 'House BL',
    houseShort: 'HBL',
    master: 'MBL',
    document: 'bill of lading',
    draft: 'BL draft',
  },
  AIR: {
    short: 'HAWB',
    house: 'HAWB',
    houseShort: 'HAWB',
    master: 'MAWB',
    document: 'air waybill',
    draft: 'HAWB draft',
  },
} as const satisfies Record<ShipmentType, Record<string, string>>;

export function billTerms(shipmentType: ShipmentType) {
  return BILL_TERMS[shipmentType];
}

/**
 * §14: a House Air Waybill is issued in three originals, and each says whose
 * it is at its foot — the client's sample reads "1-ISSUING CARRIER", and its
 * header "COPIES OF 1,2 & 3 OF THIS AIR WAY BILL ARE ORIGINAL". Fixed, so an
 * air draft never asks how many.
 */
export const AWB_ORIGINALS = ['1-ISSUING CARRIER', '2-CONSIGNEE', '3-SHIPPER'] as const;

export const blDraftSendSchema = shipmentAdviseSendSchema;
export type BlDraftSendInput = ShipmentAdviseSendInput;

export const blDraftCancelSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why this draft is being cancelled.')
    .max(2000, 'That reason is too long.'),
});

export type BlDraftCancelInput = z.infer<typeof blDraftCancelSchema>;

// ------------------------------------------------------------------ BL print

/**
 * BL Print (Menu K7) — docs/MODULE_DOCUMENTATION.md §13.
 *
 * ORIGINAL prints one page per original (D56's "No. of Original BL"), each
 * marked with its number; COPY prints one page marked non-negotiable. Only an
 * issued bill prints originals (§13.3 rule 4).
 */
export const BL_PRINT_KINDS = ['ORIGINAL', 'COPY'] as const;
export type BlPrintKind = (typeof BL_PRINT_KINDS)[number];

export const blPrintQuerySchema = z.object({
  kind: z.enum(BL_PRINT_KINDS).default('ORIGINAL'),
});

/**
 * `Issue BL`.
 *
 * The number of originals is the approved draft's. It is asked for here only
 * when the draft left D56 empty: the approved draft is frozen, and a bill has
 * to say how many originals were issued. It cannot be changed here when the
 * draft already has one — that is a correction to the bill, which is cancel
 * and redraft (§5 rule 3).
 */
export const blIssueSchema = z.object({
  originalBlCount: z
    .number()
    .int('Use a whole number.')
    .min(0, 'That cannot be negative.')
    .max(99, 'That is too many.')
    .nullish(),
});

export type BlIssueInput = z.infer<typeof blIssueSchema>;

/**
 * Who pays the ocean freight, read from the booking's Incoterms (TOS) — what
 * the bill prints under Prepaid / Collect and Freight Payable at (§13.10 Q8,
 * answered 2026-10-05).
 *
 * Under the E and F terms the buyer contracts the main carriage, so freight is
 * collected at destination; under every C and D term the seller pays it at the
 * port of loading.
 */
export const FREIGHT_COLLECT_TOS = ['EXW', 'FCA', 'FAS', 'FOB'] as const;

export const FREIGHT_TERMS = ['PREPAID', 'COLLECT'] as const;
export type FreightTerms = (typeof FREIGHT_TERMS)[number];

/** Null when the booking records no TOS — the bill then says neither. */
export function freightTermsOf(tosCode: string | null): FreightTerms | null {
  if (tosCode === null) return null;
  const collect: readonly string[] = FREIGHT_COLLECT_TOS;
  return collect.includes(tosCode.trim().toUpperCase()) ? 'COLLECT' : 'PREPAID';
}

/** What BL Print shows about a booking's bill, and what `Issue BL` confirms. */
export interface BlPrintDto {
  /** §14: an air bill is a House Air Waybill, issued in three fixed originals. */
  shipmentType: ShipmentType;
  shipmentId: string;
  bookingNo: string;
  /** CR-005: every booking the bill covers. */
  bookingNos: string[];
  customerName: string;
  draftId: string;
  draftCode: string;
  draftStatus: BlDraftStatus;
  blNo: string;
  mblNo: string | null;
  polName: string;
  podName: string;
  originalBlCount: number | null;
  ladenOnBoardDate: string | null;
  approvedAt: string | null;
  issuedAt: string | null;
  issuedByName: string | null;
}

// ----------------------------------------------------------------- templates

export interface BlTemplateDto {
  id: string;
  code: string;
  name: string;
  customerId: string | null;
  customerName: string | null;
  shipperText: string | null;
  consigneeText: string | null;
  notifyText: string | null;
  alsoNotifyText: string | null;
  freightPayableAt: string | null;
  originalBlCount: number | null;
  deliveryAgentId: string | null;
  deliveryAgentName: string | null;
  isActive: boolean;
}

/** `Make Templet` (§3.5) — saved from whatever is on the form. */
export const blTemplateInputSchema = z.object({
  name: z.string().trim().min(1, 'Give the template a name.').max(200, 'That name is too long.'),
  /** Null keeps it available on every customer's draft. */
  customerId: idString.nullish(),
  shipperText: optionalText(2000),
  consigneeText: optionalText(2000),
  notifyText: optionalText(2000),
  alsoNotifyText: optionalText(2000),
  freightPayableAt: optionalText(500),
  originalBlCount: z.number().int().min(0).max(99).nullish(),
  deliveryAgentId: idString.nullish(),
});

export type BlTemplateInput = z.infer<typeof blTemplateInputSchema>;
