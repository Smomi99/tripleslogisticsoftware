import { z } from 'zod';

import { listQuerySchema } from './api';
import type { ChargeSide, LocalChargeDto, RateLineDto } from './freight-rate';

/**
 * Sales — inquiry (docs/MODULE_PURCHASE_SALES.md §3.3, §5.4, §5.5).
 *
 * An inquiry is one customer's request on one lane. Its status drives the
 * numbers the business is measured on, which is why §9 Q10 puts WON and LOST
 * behind their own permission rather than plain EDIT.
 */

// ------------------------------------------------------------------ vocabulary

export const SHIPMENT_TYPES = ['SEA', 'AIR'] as const;
export type ShipmentType = (typeof SHIPMENT_TYPES)[number];

export const SHIPMENT_TYPE_LABEL: Record<ShipmentType, string> = {
  SEA: 'Sea',
  AIR: 'Air',
};

export const MOVEMENT_TYPES = ['INBOUND', 'OUTBOUND', 'CROSS_BORDER'] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

export const MOVEMENT_TYPE_LABEL: Record<MovementType, string> = {
  INBOUND: 'Inbound',
  OUTBOUND: 'Outbound',
  CROSS_BORDER: 'Cross Border',
};

/**
 * Whether an inquiry is priced by agents rather than carriers.
 *
 * Inbound and Cross Border go to agents (RFQ email, the agent's RFQ screen);
 * Outbound goes to carriers and the Price Team. One question, asked in one
 * place, so a fourth movement cannot be routed one way by the API and labelled
 * the other way by the form.
 */
export function pricedByAgents(movementType: MovementType): boolean {
  return movementType !== 'OUTBOUND';
}

/**
 * The expert area a Cross Border inquiry's agents are drawn from — the system
 * lookup row seeded at the client's request on 2026-09-24. Matched by name, not
 * code, because a system row's code is its seed position.
 */
export const CROSS_BORDER_EXPERT_AREA = 'Cross Border';

/**
 * One carrier's standing on a lane (§6.2's Carrier Position, from CR-001).
 *
 * The two positions are the forwarder's own judgement, recorded per carrier per
 * port pair: who is cheapest, and who actually delivers. They disagree often —
 * the cheapest carrier on a lane is rarely the one you would put urgent cargo
 * on — which is why the screen sorts by either and shows both.
 */
export interface CarrierPositionDto {
  carrierId: string;
  carrierName: string;
  carrierTypeName: string | null;
  /** 1 is cheapest. Null when nobody has ranked them yet. */
  lowPricePosition: string | null;
  /** 1 is best service. Null when nobody has ranked them yet. */
  servicePosition: string | null;
  rankSource: string;
  remarks: string | null;
  /** Live published rates we hold with this carrier on this lane, today. */
  liveRates: number;
}

export const CARRIER_POSITION_SORTS = ['price', 'service'] as const;
export type CarrierPositionSort = (typeof CARRIER_POSITION_SORTS)[number];

/** One commodity on an inquiry, with the HS code that belongs to it. */
export interface InquiryCommodityDto {
  commodityItemId: string;
  name: string;
  hsCode: string | null;
}

/**
 * A decimal on the wire, as a string.
 *
 * §4 rule 6 keeps these in NUMERIC and a JSON number is a float. Blank is
 * allowed and means "not stated", which is different from zero.
 */
const decimalField = (places: number, message: string) =>
  z
    .string()
    .trim()
    .regex(new RegExp(`^\\d+(\\.\\d{1,${places}})?$`), message)
    .optional()
    .or(z.literal(''));

export const INQUIRY_STATUSES = [
  'OPEN',
  /** Shared with agents, waiting on their prices (§5.1 inbound). */
  'RFQ_SENT',
  /** A live rate covers the lane, so it can be quoted from (§5.1 outbound). */
  'PRICED',
  'QUOTED',
  'WON',
  'LOST',
  'EXPIRED',
  'CANCELLED',
] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

export const INQUIRY_STATUS_LABEL: Record<InquiryStatus, string> = {
  OPEN: 'Open',
  RFQ_SENT: 'RFQ sent',
  PRICED: 'Priced',
  QUOTED: 'Quoted',
  WON: 'Won',
  LOST: 'Lost',
  EXPIRED: 'Expired',
  CANCELLED: 'Cancelled',
};

/** §5.5: "OPEN steel · QUOTED signal · WON verified · LOST/EXPIRED alert". */
export const INQUIRY_STATUS_TONE: Record<
  InquiryStatus,
  'inactive' | 'pending' | 'active' | 'overdue'
> =
  {
    OPEN: 'inactive',
    // Waiting on somebody outside the building, and ready to quote from,
    // are both 'in progress' — the tone the client gave QUOTED.
    RFQ_SENT: 'pending',
    PRICED: 'pending',
    QUOTED: 'pending',
    WON: 'active',
    LOST: 'overdue',
    EXPIRED: 'overdue',
    CANCELLED: 'overdue',
  };

/** Statuses a user may set directly. EXPIRED belongs to §4 rule 11's job. */
export const SETTABLE_STATUSES = ['OPEN', 'QUOTED', 'WON', 'LOST', 'CANCELLED'] as const;
/** §9 Q10: these two need SALES.INQUIRY.SET_OUTCOME, not plain EDIT. */
export const OUTCOME_STATUSES: readonly InquiryStatus[] = ['WON', 'LOST'];

export const VOLUME_KINDS = ['FCL', 'LCL', 'AIR'] as const;
export type VolumeKind = (typeof VOLUME_KINDS)[number];

export const CONTACT_MODES = ['CALL', 'EMAIL', 'VISIT', 'WHATSAPP'] as const;
export type ContactMode = (typeof CONTACT_MODES)[number];

export const CONTACT_MODE_LABEL: Record<ContactMode, string> = {
  CALL: 'Call',
  EMAIL: 'Email',
  VISIT: 'Visit',
  WHATSAPP: 'WhatsApp',
};

// ----------------------------------------------------------------- primitives

const idField = z.string().regex(/^\d+$/, 'Choose an option.');
const optionalIdField = z.union([idField, z.literal('')]).optional();

const dateField = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date.');
const optionalDateField = z
  .union([dateField, z.literal('')])
  .optional();

/** Money is NUMERIC(18,4) — four decimal places, per CLAUDE.md §4 rule 6. */
const optionalMoney = (message: string) =>
  z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{1,14}(\.\d{1,4})?$/.test(v), message)
    .optional();

/** Volumes and weights are NUMERIC(18,3) — three, not four. */
const optionalQuantity = (message: string) =>
  z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{1,14}(\.\d{1,3})?$/.test(v), message)
    .optional();

const optionalInt = z
  .string()
  .trim()
  .refine((v) => v === '' || /^\d{1,6}$/.test(v), 'Enter a whole number.')
  .optional();

// --------------------------------------------------------------------- volume

/**
 * §5.4: "Volume is a small grid, not six loose inputs — rows appear based on
 * Shipment Type."
 *
 * One row per container size for Sea FCL, a single CBM row for LCL, a single KG
 * row for Air. Empty rows are dropped before submit rather than stored as zeros.
 */
/**
 * Sea only: how the cargo ships.
 *
 * FCL fills containers. LCL buys space in somebody else's. CONSOL_BOX (client
 * request, 2026-09-06) is the forwarder's own container, filled with several
 * shippers' cargo — a different commercial arrangement on the same lane, which
 * is why it sits beside LCL rather than inside it.
 */
export const LOADING_TYPES = ['FCL', 'LCL', 'CONSOL_BOX'] as const;
export type LoadingType = (typeof LOADING_TYPES)[number];

/** What each reads as on a screen. CONSOL_BOX is the only one that is not an
 * industry abbreviation, so it is the only one that needs words. */
export const LOADING_TYPE_LABEL: Record<LoadingType, string> = {
  FCL: 'FCL',
  LCL: 'LCL',
  CONSOL_BOX: 'Consol Box',
};

/**
 * The label for a loading type that arrived over the wire.
 *
 * Several DTOs type this column as a plain string rather than the union, so a
 * screen cannot index the map directly. Rather than tighten six DTOs and still
 * be one deploy-skew away from an unknown value, this falls back to showing
 * what it was given: a screen printing CONSOL_BOX is bad, and a screen printing
 * nothing at all is worse.
 */
export function loadingTypeLabel(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return LOADING_TYPE_LABEL[value as LoadingType] ?? value;
}

export const inquiryVolumeInputSchema = z.object({
  volumeKind: z.enum(VOLUME_KINDS),
  containerSizeId: optionalIdField,
  /**
   * The physical box — Dry, Reefer, Flat Rack, Open Top (§6.1's Container Type
   * column). A different axis from the size: a 40HC can be either, and the
   * price is not remotely the same.
   */
  containerTypeId: optionalIdField,
  quantity: optionalInt,
  cbm: optionalQuantity('Enter a CBM figure.'),
  weightKg: optionalQuantity('Enter a weight in KG.'),
  /** The client's wireframe puts Target Price inside the grid, per size. */
  targetPrice: optionalMoney('Enter a target price.'),
  /** The wireframe's "Container Size :" row. Free text, by the client's choice. */
  containerSizeNote: z.string().trim().max(200, 'That is too long.').optional(),
});

export type InquiryVolumeInput = z.input<typeof inquiryVolumeInputSchema>;

export interface InquiryVolumeDto {
  id: string;
  volumeKind: VolumeKind;
  containerSizeId: string | null;
  containerSizeCode: string | null;
  containerTypeId: string | null;
  containerTypeName: string | null;
  quantity: number | null;
  cbm: string | null;
  weightKg: string | null;
  targetPrice: string | null;
  containerSizeNote: string | null;
}

/**
 * Whether the workspace already has a buying rate for the chosen lane.
 *
 * MATCHED  — a published rate, right mode, valid today. Nothing to chase.
 * EXPIRED  — the lane has been rated before, but not currently. Chase it.
 * NONE     — never rated. Chase it.
 */
export interface LaneCheckDto {
  status: 'MATCHED' | 'EXPIRED' | 'NONE';
  count: number;
  /** The most recent expiry, when the status is EXPIRED. */
  latestValidTo: string | null;
}

/** A selectable party and the people at it, for the recipient block. */
export interface InquiryPartyOption {
  id: string;
  name: string;
  contacts: { id: string; name: string; email: string | null }[];
}

/** An agent (Inbound) or a customer (Outbound) this inquiry is sent to. */
export interface InquiryPartyDto {
  id: string;
  partyId: string;
  name: string;
}

/** One of their people, with the address that seeds the email list. */
export interface InquiryPartyContactDto {
  id: string;
  contactId: string;
  name: string;
  email: string | null;
  partyName: string;
}

// -------------------------------------------------------------------- inquiry

export const inquiryInputSchema = z
  .object({
    inquiryDate: dateField,
    sourceId: idField,
    shipmentType: z.enum(SHIPMENT_TYPES, { message: 'Choose sea or air.' }),
    customerId: idField,
    movementType: z.enum(MOVEMENT_TYPES, { message: 'Choose a type of movement.' }),
    polId: idField,
    podId: idField,
    placeOfReceipt: z.string().trim().max(500, 'That is too long.').optional(),
    /**
     * §3: many commodities per inquiry, each with its own HS code.
     *
     * An empty array is allowed. An inquiry can be raised before anyone knows
     * exactly what is in the box, and refusing to save it would send the
     * operator to a notepad instead.
     */
    commodities: z
      .array(
        z.object({
          commodityItemId: idField,
          hsCode: z.string().trim().max(50, 'HS code is too long.').optional(),
        }),
      )
      .max(20, 'That is more commodities than one inquiry carries.')
      .optional(),
    goodsTypeId: optionalIdField,
    /** §6.1 puts these on the header as well as on each grid row. */
    weightKg: decimalField(3, 'Enter a weight, for example 12500 or 12500.5'),
    targetPrice: decimalField(4, 'Enter a target price, for example 1850 or 1850.50'),
    tosId: optionalIdField,
    /** §6.5 asks for TOS and Mode as separate header fields. */
    modeId: optionalIdField,
    /**
     * Sea only. Chooses which columns the volume grid offers, and is left unset
     * on an Air inquiry where the question does not arise.
     */
    loadingType: z.enum(LOADING_TYPES).optional(),
    currencyId: optionalIdField,
    expectedShipmentDate: optionalDateField,
    validTo: optionalDateField,
    remarks: z.string().trim().max(2000, 'Remarks are too long.').optional(),
    salesmanId: optionalIdField,
    /** §9 Q12: the lead this inquiry was raised from, if any. */
    leadId: optionalIdField,
    /**
     * The tick box "Nominated by an agent" (owner, 2026-12-23). Not stored: it
     * only says the agent below is required. Ticked, the agent's own login
     * shows the bookings made from this inquiry.
     */
    nominated: z.boolean().optional(),
    /** The overseas agent who nominated the business. */
    nomineeAgentId: optionalIdField,
    volumes: z.array(inquiryVolumeInputSchema).default([]),
    /**
     * Who this inquiry goes to. Inbound picks agents, Outbound picks customers
     * — the same list, filled from whichever side the movement names.
     */
    partyIds: z.array(z.string().regex(/^\d+$/)).default([]),
    /** The people at those parties. */
    partyContactIds: z.array(z.string().regex(/^\d+$/)).default([]),
    /**
     * Prefilled from the selected contacts and then editable, by the client's
     * choice — a one-off recipient has to be possible. Stored as typed.
     */
    notifyEmails: z.string().trim().max(4000, 'That list is too long.').optional(),
  })
  .refine((v) => v.polId !== v.podId, {
    message: 'The destination must differ from the origin.',
    path: ['podId'],
  })
  .refine((v) => v.nominated !== true || (v.nomineeAgentId ?? '') !== '', {
    message: 'Choose the agent who nominated this business, or untick the box.',
    path: ['nomineeAgentId'],
  })
  .refine(
    // Target price lives per size now, so the currency is required as soon as
    // ANY column carries one.
    (v) =>
      !(v.volumes ?? []).some((row) => (row.targetPrice ?? '') !== '') ||
      (v.currencyId ?? '') !== '',
    { message: 'Choose the currency those target prices are in.', path: ['currencyId'] },
  )
  .refine(
    // A Sea inquiry has to say which; Air must not.
    (v) => v.shipmentType !== 'SEA' || v.loadingType !== undefined,
    { message: 'Choose FCL or LCL.', path: ['loadingType'] },
  )
  .refine(
    (v) =>
      v.validTo === undefined ||
      v.validTo === '' ||
      v.validTo >= v.inquiryDate,
    { message: 'The inquiry cannot expire before it was raised.', path: ['validTo'] },
  );

export type InquiryInput = z.input<typeof inquiryInputSchema>;

export interface InquiryDto {
  id: string;
  /** The client's Inquiry No, e.g. INQ-2026-000001. */
  code: string;
  seriesYear: number;
  inquiryDate: string;
  sourceId: string;
  sourceName: string;
  shipmentType: ShipmentType;
  customerId: string;
  customerName: string;
  movementType: MovementType;
  polId: string;
  polCode: string;
  polName: string;
  podId: string;
  podCode: string;
  podName: string;
  placeOfReceipt: string | null;
  commodities: InquiryCommodityDto[];
  goodsTypeId: string | null;
  goodsTypeName: string | null;
  weightKg: string | null;
  targetPrice: string | null;
  tosId: string | null;
  tosName: string | null;
  modeId: string | null;
  modeName: string | null;
  loadingType: LoadingType | null;
  currencyId: string | null;
  currencyCode: string | null;
  expectedShipmentDate: string | null;
  validTo: string | null;
  remarks: string | null;
  salesmanId: string | null;
  salesmanName: string | null;
  /** Signed under the name on the client's rate request (§ Email Templet). */
  salesmanDesignation: string | null;
  status: InquiryStatus;
  quotedPrice: string | null;
  leadId: string | null;
  /** The nominee agent (owner, 2026-12-23); null when not nominated. */
  nomineeAgentId: string | null;
  nomineeAgentName: string | null;
  isActive: boolean;
  volumes: InquiryVolumeDto[];
  parties: InquiryPartyDto[];
  partyContacts: InquiryPartyContactDto[];
  notifyEmails: string | null;
  /** §5.5's "Follow Up(n)" counter. */
  followupCount: number;
  /**
   * How many agents have priced this inquiry.
   *
   * Withdrawn quotes are not counted: the agent took the offer back, so there
   * is nothing on the row to read.
   */
  agentQuoteCount: number;
  /**
   * §6.2's Quotation column: `View` when this inquiry has one, `—` when it
   * does not.
   *
   * The live issue only. A superseded revision is still on the record and
   * still reachable from the Quotation List, but it is not the document this
   * inquiry currently stands on.
   */
  quotation: { id: string; code: string; revisionNo: number; status: string } | null;
  /** True once §4 rule 11's window has passed but the status still says OPEN. */
  isLapsed: boolean;
}

// ----------------------------------------------------------------- status set

export const inquiryStatusInputSchema = z.object({
  status: z.enum(SETTABLE_STATUSES, { message: 'Choose a status.' }),
  reason: z.string().trim().max(500, 'Keep the reason under 500 characters.').optional(),
});

export type InquiryStatusInput = z.input<typeof inquiryStatusInputSchema>;

// ------------------------------------------------------------------ follow-up

export const inquiryFollowupInputSchema = z.object({
  followupDate: dateField,
  contactMode: z.enum(CONTACT_MODES, { message: 'Choose how you made contact.' }),
  contactPerson: z.string().trim().max(200, 'That name is too long.').optional(),
  notes: z.string().trim().max(2000, 'Notes are too long.').optional(),
  nextFollowupDate: optionalDateField,
});

export type InquiryFollowupInput = z.input<typeof inquiryFollowupInputSchema>;

export interface InquiryFollowupDto {
  id: string;
  followupDate: string;
  contactMode: ContactMode;
  contactPerson: string | null;
  notes: string | null;
  nextFollowupDate: string | null;
  createdBy: string | null;
  createdAt: string;
}

// ---------------------------------------------------------------- list query

/**
 * The Live Inquiry list's tabs (owner, 2026-11-01): what is still being
 * worked, what was won, and what ended without winning. Every status is in
 * exactly one tab. An OPEN inquiry past its valid-to reads "Lapsed" but is
 * still OPEN, so it stays in Active until someone closes it.
 */
export const INQUIRY_TABS = ['ACTIVE', 'WON', 'CLOSED'] as const;
export type InquiryTab = (typeof INQUIRY_TABS)[number];

export const INQUIRY_TAB_LABEL: Record<InquiryTab, string> = {
  ACTIVE: 'Active',
  WON: 'Won',
  CLOSED: 'Lost & closed',
};

export const INQUIRY_TAB_STATUSES: Record<InquiryTab, readonly InquiryStatus[]> = {
  ACTIVE: ['OPEN', 'RFQ_SENT', 'PRICED', 'QUOTED'],
  WON: ['WON'],
  CLOSED: ['LOST', 'EXPIRED', 'CANCELLED'],
};

/** The tab an inquiry of this status is listed under. */
export function inquiryTabOf(status: InquiryStatus): InquiryTab {
  return INQUIRY_TABS.find((tab) => INQUIRY_TAB_STATUSES[tab].includes(status)) ?? 'ACTIVE';
}

/** How many inquiries each tab holds under the list's other filters. */
export type InquiryTabCountsDto = Record<InquiryTab, number>;

export const inquiryListQuerySchema = listQuerySchema.extend({
  fromDate: optionalDateField,
  toDate: optionalDateField,
  shipmentType: z.enum(SHIPMENT_TYPES).optional(),
  polId: optionalIdField,
  podId: optionalIdField,
  salesmanId: optionalIdField,
  status: z.enum(INQUIRY_STATUSES).optional(),
  /** One tab's statuses; the status filter narrows within it. */
  tab: z.enum(INQUIRY_TABS).optional(),
  /**
   * §4 rule 10: a salesman sees their own inquiries by default. Asking for the
   * whole team requires SALES.INQUIRY.VIEW_ALL — the server decides, this only
   * expresses the request.
   */
  scope: z.enum(['OWN', 'ALL']).default('OWN'),
});

export type InquiryListQuery = z.infer<typeof inquiryListQuerySchema>;

export const INQUIRY_SORT_FIELDS = ['code', 'inquiryDate', 'status', 'validTo'] as const;
export type InquirySortField = (typeof INQUIRY_SORT_FIELDS)[number];

// ==========================================================================
// §5.5 row actions — Price
// ==========================================================================

/**
 * A rate line on offer, with the local charges that apply to its container
 * (client, 2026-10-26): the purchase rate's charges keyed to this line's
 * container size, and those keyed to no size at all.
 *
 * Local charges are cost passed through, not margin, so they are not gated
 * the way buy price is (rate-visibility.ts).
 */
export interface InquiryRateMatchLineDto extends RateLineDto {
  charges: LocalChargeDto[];
}

/**
 * A rate the Price drawer can offer for this inquiry's lane.
 *
 * Lines carry RateLineDto, so §4 rule 5's buy-price stripping applies here
 * exactly as it does on the Price List. An inquiry is where sales quote a
 * customer, which makes it the last place the margin should leak.
 */
export interface InquiryRateMatchDto {
  rateId: string;
  rateCode: string;
  carrierName: string;
  validFrom: string;
  validTo: string;
  currencyCode: string;
  transitDays: number | null;
  freeDays: number | null;
  lines: InquiryRateMatchLineDto[];
}

/** A charge an attached container carries. */
export interface InquiryRateChargeDto {
  id: string;
  /** The purchase rate's local charge it was ticked from; null for an extra. */
  localChargeId: string | null;
  costHeadId: string;
  costHeadName: string;
  /** POL or POD on one of the rate's own charges; null on an extra. */
  side: ChargeSide | null;
  currencyId: string;
  currencyCode: string;
  amount: string;
}

/** A rate line already attached to the inquiry. */
export interface InquiryRateDto {
  id: string;
  rateId: string;
  rateCode: string;
  rateLineId: string;
  tierLabel: string;
  carrierName: string;
  currencyCode: string;
  /**
   * The line's sell price, snapshotted when attached (§3.3). §4 rule 1
   * versions rates, so the live line may belong to a superseded rate by the
   * time anyone reads this back — which is why the figure is stored.
   */
  freightPrice: string;
  /** freightPrice plus every charge, in this rate's currency. */
  quotedPrice: string;
  charges: InquiryRateChargeDto[];
  /**
   * The rate's local charges for this container as they stand now — what the
   * Charges editor offers to tick.
   */
  availableCharges: LocalChargeDto[];
  /** The one whose price the inquiry quotes. */
  isSelected: boolean;
  /** The rate it came from is no longer the live one for this lane. */
  isStale: boolean;
}

/**
 * How an inquiry's Quoted Price is made up — what hovering it on the Live
 * Inquiry list shows (client, 2026-10-26). The quoted rate's freight and each
 * charge it carries. No buy price: whoever can read the list can read this.
 */
export interface QuoteBreakdownDto {
  rateCode: string;
  carrierName: string;
  tierLabel: string;
  currencyCode: string;
  freightPrice: string;
  charges: { costHeadName: string; side: ChargeSide | null; currencyCode: string; amount: string }[];
  /** Freight plus charges, in currencyCode. */
  quotedPrice: string;
  /**
   * False once a sent quotation has written its own total onto the inquiry
   * (§5.3 rule 9) — the list then shows that figure, and this is the rate
   * that was quoted from.
   */
  matchesInquiry: boolean;
}

/** Money is NUMERIC(18,4) and travels as a string (§4 rule 6). */
const chargeAmount = z
  .string()
  .trim()
  .refine((v) => /^\d{1,14}(\.\d{1,4})?$/.test(v), 'Enter an amount, e.g. 65 or 45.50.');

/** A charge the rate does not carry, typed on the inquiry. */
export const inquiryExtraChargeSchema = z.object({
  /** Set on an extra already saved, so an edit updates it in place. */
  id: idField.optional(),
  costHeadId: z.string().regex(/^\d+$/, 'Choose a cost head.'),
  currencyId: z.string().regex(/^\d+$/, 'Choose a currency.'),
  amount: chargeAmount,
});

export type InquiryExtraChargeInput = z.input<typeof inquiryExtraChargeSchema>;

/**
 * What a container carries: which of the rate's local charges are in, and any
 * extras. Whatever is not listed is out.
 */
export const inquiryRateChargesSchema = z.object({
  localChargeIds: z.array(idField).max(50, 'Too many charges.').default([]),
  extras: z.array(inquiryExtraChargeSchema).max(20, 'Add 20 extra charges at most.').default([]),
});

export type InquiryRateChargesInput = z.input<typeof inquiryRateChargesSchema>;

export const inquiryRateAttachSchema = z.object({
  lines: z
    .array(inquiryRateChargesSchema.extend({ rateLineId: z.string().regex(/^\d+$/) }))
    .min(1, 'Choose at least one rate to attach.')
    .max(20, 'Attach 20 rates at most.'),
});

export type InquiryRateAttachInput = z.input<typeof inquiryRateAttachSchema>;

export const inquiryRateSelectSchema = z.object({
  inquiryRateId: z.string().regex(/^\d+$/, 'Choose which rate the quote uses.'),
});

export type InquiryRateSelectInput = z.input<typeof inquiryRateSelectSchema>;

/** What an extra charge picks from. */
export interface InquiryChargeOptionsDto {
  costHeads: { id: string; label: string; unitName: string }[];
  currencies: { id: string; label: string; code: string }[];
  /** The currency a new extra starts in: the workspace base, if declared. */
  defaultCurrencyId: string | null;
}

/**
 * One movement in a rate line's sell price — what hovering a price on the
 * Price drawer shows (client, 2026-10-26).
 *
 * The lane's history for that carrier and size, across every rate keyed for
 * it, read from the audit trail rather than a history table of its own.
 */
export interface RatePriceChangeDto {
  /** When this price took effect on the system — not the rate's valid_from. */
  at: string;
  rateCode: string;
  currencyCode: string;
  sellPrice: string;
  /**
   * Signed difference from the entry before it. Null on the first entry, and
   * where the two are in different currencies.
   */
  change: string | null;
  /** Null when the system wrote it, or the change predates the audit trail. */
  changedBy: string | null;
}

/**
 * Settings → Notifications. Who hears about an Outbound lane with no rate.
 *
 * Validated as a list rather than one address: people type them separated by
 * commas, semicolons or newlines, and rejecting the wrong separator would be
 * pedantry.
 */
export const notificationSettingSchema = z.object({
  priceTeamEmails: z
    .string()
    .trim()
    .max(2000, 'That list is too long.')
    .refine(
      (v) =>
        v === '' ||
        v
          .split(/[,;\n]/)
          .map((a) => a.trim())
          .filter((a) => a !== '')
          .every((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)),
      'One of those is not an email address.',
    )
    .default(''),
  /**
   * How outgoing mail signs off — the company block at the foot of the rate
   * requests sent to agents and carriers (docs/Email Templet.docx).
   *
   * Free text on purpose: it is an address, a phone number and a website laid
   * out the way the company writes them, and every attempt to structure that
   * ends in a form nobody's letterhead quite fits.
   *
   * It lives here rather than in the template because the seeded templates are
   * shared with every workspace on the server, and one company's address under
   * another company's letter is the leak §7A rule 7 is about.
   */
  signatureBlock: z.string().trim().max(2000, 'That signature is too long.').default(''),
  /** §6.6 of the quotation module: the standing notes on that document. */
  quotationNotes: z.string().trim().max(4000, 'Those notes are too long.').default(''),
  /**
   * MODULE_DOCUMENTATION §14: the lines under the name on the House Air
   * Waybill — office address, AIN, freight forwarder licence, enlistment no.
   * Free text for the signature block's reason: every company writes these
   * its own way.
   */
  awbIssuerDetails: z.string().trim().max(1000, 'That is too long.').default(''),
  /**
   * Blind-copied on every message this workspace sends.
   *
   * Validated as a list for the same reason the price team addresses are:
   * people separate them with commas, semicolons or newlines, and rejecting
   * the wrong separator would be pedantry.
   */
  bccAddresses: z
    .string()
    .trim()
    .max(2000, 'That list is too long.')
    .refine(
      (v) =>
        v === '' ||
        v
          .split(/[,;\n]/)
          .map((a) => a.trim())
          .filter((a) => a !== '')
          .every((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)),
      'One of those is not an email address.',
    )
    .default(''),
});

export interface NotificationSettingDto {
  priceTeamEmails: string;
  signatureBlock: string;
  quotationNotes: string;
  awbIssuerDetails: string;
  bccAddresses: string;
}

/**
 * A logo at the foot of an outgoing letter.
 *
 * The client's sign-off carries three: their own mark, and the BAFFA and DP
 * Alliance memberships a carrier's pricing desk looks for before answering a
 * stranger. They are sent inside the message rather than linked, because a
 * remote image is blocked by default in the clients that matter.
 */
export const mailSignatureLogoSchema = z.object({
  altText: z
    .string()
    .trim()
    .min(1, 'Say what the logo is, for readers who block images.')
    .max(200, 'That is too long.'),
  /** Logos arrive at wildly different pixel sizes; this puts them on one line. */
  heightPx: z.coerce
    .number()
    .int()
    .min(8, 'Too small to read.')
    .max(200, 'Too tall for a signature.')
    .default(40),
});

export type MailSignatureLogoInput = z.infer<typeof mailSignatureLogoSchema>;

export interface MailSignatureLogoDto {
  id: string;
  code: string;
  fileName: string;
  altText: string;
  heightPx: number;
  isActive: boolean;
}
