import { z } from 'zod';

import { listDay, listQuerySchema } from './api';

import { CLP_LOADING_FAMILIES, type ClpLoadingFamily } from './clp';
import { LOADING_TYPES, SHIPMENT_TYPES } from './inquiry';
import { TRANSIT_TYPES } from './quotation';

/**
 * The shipment file (docs/MODULE_BOOKING_CARGO.md §4.1, §5.2, §6.1).
 *
 * §2.1: this is where a quotation becomes an operation, and eleven later
 * modules hang off it. Everything measured travels as a string, for §4 rule 6's
 * reason — a JSON number is a float, and these figures decide what the airline
 * bills.
 */

export const SHIPMENT_STATUSES = [
  'BOOKING_RECEIVED',
  'VESSEL_PROPOSED',
  'APPROVED_FOR_SHIPMENT',
  'REJECTED',
  'SO_ISSUED',
  'SO_SKIPPED',
  'PART_RECEIVED',
  'CARGO_RECEIVED',
  // MODULE_DOCUMENTATION §3.8. Both new screens are worklists of bookings,
  // and a worklist is this enum narrowed — the machine had nowhere to go
  // after the cargo arrived, because finalising a CLP moves nothing.
  'ADVISED',
  'BL_DRAFTED',
  // MODULE_DOCUMENTATION §13: BL Print issued the bill (Menu F22, "BL Issue").
  'BL_ISSUED',
  // Inbound only (owner, 2026-12-01): the agent's BL was uploaded instead of drafting one.
  'BL_SKIPPED',
  'SHORT_CLOSED',
  'CANCELLED',
] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

export const SHIPMENT_STATUS_LABEL: Record<ShipmentStatus, string> = {
  BOOKING_RECEIVED: 'Booking received',
  VESSEL_PROPOSED: 'Vessel proposed',
  APPROVED_FOR_SHIPMENT: 'Approved for shipment',
  REJECTED: 'Rejected',
  SO_ISSUED: 'S/O issued',
  SO_SKIPPED: 'S/O skipped',
  PART_RECEIVED: 'Part received',
  CARGO_RECEIVED: 'Cargo received',
  ADVISED: 'Shipment advised',
  BL_DRAFTED: 'BL drafted',
  BL_ISSUED: 'BL issued',
  BL_SKIPPED: 'BL skipped',
  SHORT_CLOSED: 'Short closed',
  CANCELLED: 'Cancelled',
};

export const PO_APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type PoApprovalStatus = (typeof PO_APPROVAL_STATUSES)[number];

export const PO_APPROVAL_STATUS_LABEL: Record<PoApprovalStatus, string> = {
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};

/**
 * A booking is editable until a schedule has been put in front of the customer.
 *
 * §5.1 moves it to VESSEL_PROPOSED the moment C/S saves a schedule, and every
 * state after that has somebody downstream relying on the figures. §9 Q7 —
 * whether the customer may edit their own booking after submitting and before
 * a vessel is proposed — is still open; this is the permissive reading, and
 * the route is where it would be tightened.
 */
export const SHIPMENT_EDITABLE: readonly ShipmentStatus[] = ['BOOKING_RECEIVED'];

// --------------------------------------------------------- the status machine

/**
 * §5.1's transition table, verbatim, and the only definition of it.
 *
 * The spec is emphatic about two things and this constant is how both hold:
 * the state is an explicit enum with guarded transitions rather than a set of
 * booleans, and "never let the frontend decide what the next state is". So the
 * API refuses anything not listed here, and the screens read the same table to
 * work out which button to draw — the button is derived from the status, never
 * stored.
 *
 * `CANCELLED` is reachable from everywhere, which is §5.1's "any -> CANCELLED".
 * Read literally, including from the states where the cargo has already
 * arrived: a shipment can be received and the booking behind it still voided,
 * and the spec does not carve that out. The one exclusion is CANCELLED itself,
 * because cancelling twice is a mistake rather than a transition.
 */
export const SHIPMENT_TRANSITIONS: Record<ShipmentStatus, readonly ShipmentStatus[]> = {
  // C/S saves a schedule.
  BOOKING_RECEIVED: ['VESSEL_PROPOSED', 'CANCELLED'],
  /*
   * The customer approves or rejects what was proposed — and C/S may put a
   * different sailing to them before either happens.
   *
   * The self-loop is the last of those and was missing. §6.4 supersedes the
   * live proposal and writes a new version on every save, which is exactly
   * what revising one means; the booking simply stays Vessel proposed,
   * because it is. Without it the only route to a corrected schedule was to
   * have the customer reject the wrong one first (reported 2026-09-13:
   * "i cannot update vessel schedule").
   */
  VESSEL_PROPOSED: ['VESSEL_PROPOSED', 'APPROVED_FOR_SHIPMENT', 'REJECTED', 'CANCELLED'],
  // C/S proposes a new version; §4.2 keeps the rejected one.
  REJECTED: ['VESSEL_PROPOSED', 'CANCELLED'],
  /*
   * §5.4 rule 3: inbound skips the shipping order entirely.
   *
   * VESSEL_PROPOSED is not in §5.1's table. Client decision 2026-10-29: the
   * sailing may change once the customer has approved it — the S/O cancelled
   * for a wrong vessel is the usual way here — and the new sailing goes back
   * to the customer to approve again, every PO with it. Without this a
   * cancelled S/O could only be reissued on the vessel that was wrong.
   */
  APPROVED_FOR_SHIPMENT: ['SO_ISSUED', 'SO_SKIPPED', 'VESSEL_PROPOSED', 'CANCELLED'],
  /*
   * The two APPROVED_FOR_SHIPMENT entries are not in §5.1's table, and are
   * required by §5.4 rule 2: "Issuing is a one-way action; a mistake is
   * cancelled and reissued with a new number." Reissuing means being back in
   * the state an S/O is issued from, so cancelling one has to return the
   * booking there. The two sections have to be reconciled and §5.4 is the more
   * specific statement; without this, a wrong shipping order could be
   * cancelled and never replaced.
   */
  SO_ISSUED: ['PART_RECEIVED', 'CARGO_RECEIVED', 'APPROVED_FOR_SHIPMENT', 'CANCELLED'],
  SO_SKIPPED: ['PART_RECEIVED', 'CARGO_RECEIVED', 'APPROVED_FOR_SHIPMENT', 'CANCELLED'],
  // §5.5 rule 4: a booking may have several receipts, so this one loops.
  PART_RECEIVED: ['PART_RECEIVED', 'CARGO_RECEIVED', 'SHORT_CLOSED', 'CANCELLED'],
  /*
   * PART_RECEIVED is not in §5.1's table. Client decision 2026-09-17: a
   * confirmed receipt may be edited, and an edit that lowers a count leaves
   * cartons owed again, which §5.5 rule 3 calls PART_RECEIVED.
   */
  CARGO_RECEIVED: ['PART_RECEIVED', 'ADVISED', 'CANCELLED'],
  /*
   * The advise has gone to the customer (MODULE_DOCUMENTATION §5). The way back
   * to CARGO_RECEIVED is cancelling it, because a booking with no live advise
   * is one waiting for one — and that is also how a re-issue works: cancel,
   * then make another.
   */
  // BL_SKIPPED: an import's `Skip BL`, the agent's BL uploaded instead (owner, 2026-12-01).
  ADVISED: ['BL_DRAFTED', 'BL_SKIPPED', 'CARGO_RECEIVED', 'CANCELLED'],
  // A cancelled BL draft returns the booking to the advise it still has, and a
  // replacement draft moves it forward again from there. No self-loop: unlike a
  // revised schedule, neither of these is re-decided in place.
  BL_DRAFTED: ['BL_ISSUED', 'ADVISED', 'CANCELLED'],
  /*
   * MODULE_DOCUMENTATION §13. Issuing is one-way, like issuing a shipping
   * order: a wrong bill is cancelled on the BL Draft screen and drafted again,
   * which returns the booking to its advise exactly as cancelling an approved
   * draft does. There is no "un-issue" that leaves the draft standing.
   */
  BL_ISSUED: ['ADVISED', 'CANCELLED'],
  // Cancelling the skip returns the booking to its advise, to draft a BL or skip again.
  BL_SKIPPED: ['ADVISED', 'CANCELLED'],
  SHORT_CLOSED: ['CANCELLED'],
  CANCELLED: [],
};

export function canTransition(from: ShipmentStatus, to: ShipmentStatus): boolean {
  return SHIPMENT_TRANSITIONS[from].includes(to);
}

/**
 * Transitions that cannot be made without saying why.
 *
 * §5.1 marks CANCELLED "reason mandatory" and §5.5 rule 5 does the same for a
 * short close — both write off work somebody paid for, and the trail is what
 * accounts and the customer will argue over later.
 */
export const SHIPMENT_REASON_REQUIRED: readonly ShipmentStatus[] = ['CANCELLED', 'SHORT_CLOSED'];

/**
 * The Action button §6.2 draws for a booking, derived from its status.
 *
 * §5.1: "The Action button on the Booking List is derived from status, never
 * stored." Sea and air differ only in the word, the way §3 asks.
 */
export interface ShipmentAction {
  label: string;
  /** The permission the button needs, or null when it is only a statement. */
  permission: string | null;
}

export function shipmentAction(
  status: ShipmentStatus,
  shipmentType: (typeof SHIPMENT_TYPES)[number],
): ShipmentAction {
  switch (status) {
    case 'BOOKING_RECEIVED':
      return {
        label: shipmentType === 'AIR' ? 'Flight Booking' : 'Vsl Booking',
        permission: 'CUSTOMER_SERVICE.SCHEDULE.CREATE',
      };
    case 'VESSEL_PROPOSED':
      // A statement, not an action: the customer is the one who acts next.
      return { label: 'Awaiting Shipment Approval', permission: null };
    case 'REJECTED':
      return {
        label: shipmentType === 'AIR' ? 'Re-propose Flight' : 'Re-propose Vessel',
        permission: 'CUSTOMER_SERVICE.SCHEDULE.CREATE',
      };
    case 'APPROVED_FOR_SHIPMENT':
      return { label: 'Issue S/O', permission: 'CUSTOMER_SERVICE.SHIPPING_ORDER.VIEW' };
    case 'SO_ISSUED':
    case 'SO_SKIPPED':
    case 'PART_RECEIVED':
      return { label: 'Cargo Receipt', permission: 'OPERATION.CARGO_RECEIPT.VIEW' };
    /*
     * The chain carries on into Documentation. The two labels are the client's
     * own words from the Action column of the advise and BL Draft sheets, so
     * the button on the Booking List reads the same as the button on the
     * screen it opens.
     */
    case 'CARGO_RECEIVED':
      return { label: 'Make Shipment Advise', permission: 'DOCUMENTATION.SHIPMENT_ADVISE.VIEW' };
    // An air booking's bill is a House Air Waybill (MODULE_DOCUMENTATION §14).
    case 'ADVISED':
      return {
        label: shipmentType === 'AIR' ? 'Make HAWB draft' : 'Make BL draft',
        permission: 'DOCUMENTATION.BL_DRAFT.VIEW',
      };
    // The next link in Menu F22's chain, "BL Issue", done on BL Print (K7).
    case 'BL_DRAFTED':
      return {
        label: shipmentType === 'AIR' ? 'Issue HAWB' : 'Issue BL',
        permission: 'DOCUMENTATION.BL_PRINT.VIEW',
      };
    case 'BL_ISSUED':
    case 'BL_SKIPPED':
    case 'SHORT_CLOSED':
    case 'CANCELLED':
      return { label: 'View', permission: 'CUSTOMER_SERVICE.CARGO_BOOKING.VIEW' };
  }
}

// ------------------------------------------------------------- measurements

/**
 * §2.3's arithmetic, in the one place both sides read it from.
 *
 * §6.1 needs CBM and chargeable weight to update live as L/W/H and quantity are
 * typed, and §2.3 forbids that maths existing in three places. So it exists
 * once, here: the screen previews with it, and Postgres stores the same
 * formula as a generated column. The two must agree digit for digit, which is
 * why this rounds exactly where the database rounds.
 *
 * Dimensions are CENTIMETRES (§9 Q2, answered 2026-09-02).
 */
export const CBM_DECIMALS = 4;
export const WEIGHT_DECIMALS = 3;
/** IATA: one cubic metre of air freight bills as 167 kg (6000 cm³/kg). */
export const VOLUMETRIC_KG_PER_CBM = 167;

/**
 * Rounds the way Postgres `round(numeric, n)` does — half away from zero.
 *
 * `toFixed` is used rather than `Math.round(x * 10**n) / 10**n` because the
 * multiply-round-divide form drifts on values like 1.005. This is a preview;
 * the stored figure is always the database's.
 */
function roundTo(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

export interface CargoMeasureInput {
  ctnQty: number | null;
  grossWeightKg: number | null;
  cartonLengthCm: number | null;
  cartonWidthCm: number | null;
  cartonHeightCm: number | null;
}

export interface CargoMeasures {
  /** null when the cartons have not been measured yet. */
  volumeCbm: number | null;
  volumetricKg: number | null;
  /** GREATEST of actual and volumetric — what an airline bills (§2.3). */
  chargeableWtKg: number | null;
}

export function computeCargoMeasures(line: CargoMeasureInput): CargoMeasures {
  const { ctnQty, grossWeightKg, cartonLengthCm, cartonWidthCm, cartonHeightCm } = line;

  const measured =
    ctnQty !== null &&
    ctnQty > 0 &&
    cartonLengthCm !== null &&
    cartonLengthCm > 0 &&
    cartonWidthCm !== null &&
    cartonWidthCm > 0 &&
    cartonHeightCm !== null &&
    cartonHeightCm > 0;

  const volumeCbm = measured
    ? roundTo((cartonLengthCm * cartonWidthCm * cartonHeightCm * ctnQty) / 1_000_000, CBM_DECIMALS)
    : null;

  // The database multiplies the ROUNDED cbm by 167, so that cbm * 167 always
  // reproduces this number. At full precision the two disagreed in the last
  // decimals, and a chargeable weight an operator cannot check by hand is the
  // §2.3 disagreement in miniature.
  const volumetricKg =
    volumeCbm === null ? null : roundTo(volumeCbm * VOLUMETRIC_KG_PER_CBM, WEIGHT_DECIMALS);

  // GREATEST ignores nulls in Postgres: cargo weighed but not measured keeps
  // its weight, and cargo measured but not weighed keeps its volumetric figure.
  const candidates = [grossWeightKg, volumetricKg].filter((v): v is number => v !== null);
  const chargeableWtKg = candidates.length === 0 ? null : roundTo(Math.max(...candidates), WEIGHT_DECIMALS);

  return { volumeCbm, volumetricKg, chargeableWtKg };
}

/** The Grand Total strip (§6.1), and the per-PO subtotals above it. */
export interface CargoTotals {
  ctnQty: number;
  pcsQty: number;
  netWeightKg: number;
  grossWeightKg: number;
  volumeCbm: number;
  chargeableWtKg: number;
}

export function sumCargoTotals(
  lines: readonly (CargoMeasureInput & { pcsQty: number | null; netWeightKg: number | null })[],
): CargoTotals {
  const total: CargoTotals = {
    ctnQty: 0,
    pcsQty: 0,
    netWeightKg: 0,
    grossWeightKg: 0,
    volumeCbm: 0,
    chargeableWtKg: 0,
  };

  for (const line of lines) {
    const measures = computeCargoMeasures(line);
    total.ctnQty += line.ctnQty ?? 0;
    total.pcsQty += line.pcsQty ?? 0;
    total.netWeightKg += line.netWeightKg ?? 0;
    total.grossWeightKg += line.grossWeightKg ?? 0;
    total.volumeCbm += measures.volumeCbm ?? 0;
    total.chargeableWtKg += measures.chargeableWtKg ?? 0;
  }

  // Summed at full precision then rounded once, so a column of subtotals adds
  // up to the grand total rather than drifting a gram per row.
  total.netWeightKg = roundTo(total.netWeightKg, WEIGHT_DECIMALS);
  total.grossWeightKg = roundTo(total.grossWeightKg, WEIGHT_DECIMALS);
  total.volumeCbm = roundTo(total.volumeCbm, CBM_DECIMALS);
  total.chargeableWtKg = roundTo(total.chargeableWtKg, WEIGHT_DECIMALS);
  return total;
}

// ----------------------------------------------------------------------- dto

export interface ShipmentCargoLineDto {
  id: string;
  shipmentPoId: string;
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
  /** Computed by Postgres (§2.3). Read-only on every screen. */
  volumeCbm: string | null;
  chargeableWtKg: string | null;
  dc: string | null;
  soCtnQty: number | null;
}

export interface ShipmentPoDto {
  id: string;
  poNo: string;
  approvalStatus: PoApprovalStatus;
  approvedAt: string | null;
  rejectionComments: string | null;
  /** Who decided, and whether they were speaking for the customer (§9 Q6). */
  approvedByName: string | null;
  approvedOnBehalf: boolean;
}

export interface ShipmentCommodityDto {
  id: string;
  commodityItemId: string;
  commodityName: string;
  hsCode: string | null;
}

export interface ShipmentDto {
  id: string;
  code: string;
  seriesYear: number;
  status: ShipmentStatus;
  submittedAt: string | null;
  /** §5.1: set together with CANCELLED, and never without a reason. */
  cancelledAt: string | null;
  cancelReason: string | null;
  /** §5.5 rule 5: the balance was written off, and the record says why. */
  shortClosedAt: string | null;
  shortCloseReason: string | null;

  quotationId: string;
  quotationCode: string;
  /**
   * The quotation as it stands now: this booking's revision, or the later one
   * that replaced it. What a cancelled booking's "Revise quotation" opens
   * (MODULE_BOOKING_CARGO §5.6). Null only if every revision was removed.
   */
  currentQuotation: {
    id: string;
    revisionNo: number;
    status: string;
    /** quotationCanChange — every booking on it is cancelled, or it is not yet accepted. */
    editable: boolean;
    /** Its bookings that are still live, when they are what keeps it locked. */
    liveBookingCodes: string[];
  } | null;
  shipmentType: (typeof SHIPMENT_TYPES)[number];
  /** Read through the quotation — §5.4's inbound SKIP S/O is decided on it. */
  movementType: string;

  customerId: string;
  customerName: string;
  exporterName: string | null;
  exporterAddress: string | null;
  importerName: string | null;
  importerAddress: string | null;

  goodsTypeId: string | null;
  goodsTypeName: string | null;
  placeOfReceipt: string | null;
  loadingType: (typeof LOADING_TYPES)[number] | null;
  tosId: string | null;
  tosName: string | null;
  modeId: string | null;
  modeName: string | null;

  carrierId: string;
  carrierName: string;
  polId: string;
  polName: string;
  polCode: string;
  podId: string;
  podName: string;
  podCode: string;

  etd: string | null;
  eta: string | null;
  goodsHandoverDate: string | null;
  transitType: (typeof TRANSIT_TYPES)[number] | null;
  warehouseCfs: string | null;

  commodities: ShipmentCommodityDto[];
  pos: ShipmentPoDto[];
  cargoLines: ShipmentCargoLineDto[];
}

/**
 * One row of the Booking List (§6.2), in the client's own columns and order.
 *
 * The Action column is not here: §5.1 says it is derived from the status, and
 * `shipmentAction` is where that happens. A column the server sent would be a
 * decision the server made about what the operator may do next.
 */
export interface ShipmentListRow {
  id: string;
  quotationCode: string;
  code: string;
  /**
   * The day the booking was made, in the workspace's own zone — the date the
   * list's From / To filter reads (owner, 2026-11-20), and the day the
   * Overview counts a booking on.
   */
  bookingDate: string;
  customerName: string;
  /** The commodities, joined — the column is one cell wide. */
  commodity: string;
  shipmentType: (typeof SHIPMENT_TYPES)[number];
  polName: string;
  polCode: string;
  podName: string;
  podCode: string;
  /** "20STD(1) + 40HC(1)", or "200 Kg" for air, from the inquiry's volumes. */
  requiredContainer: string;
  transitType: (typeof TRANSIT_TYPES)[number] | null;
  goodsHandoverDate: string | null;
  etd: string | null;
  eta: string | null;
  status: ShipmentStatus;
  /** Drawn on the list so an operator can see why one stopped (§5.1). */
  cancelReason: string | null;
  /**
   * The EFR No the cargo arrived under, as typed on its confirmed cargo
   * receipts, in delivery order. Empty until the cargo is received — the EFR is
   * the receipt's (CR-002), and it is what groups bookings onto one advise
   * (CR-005).
   */
  efrNos: string[];
  /**
   * CR-005, said on the row: which bookings this one will share a Shipment
   * Advise with. Null when no other booking of its quotation has its EFR.
   */
  efrGroup: EfrGroupTag | null;
}

/**
 * What happens to a booking that shares its EFR with others of its quotation.
 *
 *   SHARED     one advise with `withBookings` (none made yet)
 *   ON_ADVISE  already on `adviseCode`, with `withBookings`
 *   JOINS      its group's advise is a draft — it goes on `adviseCode`
 *   LATE       its group's advise was sent — joining means cancel and reissue
 *   CHECK      same EFR, but `reason` differs (shipper / consignee): the user decides
 *   OWN        same EFR, but its own advise: `reason` (other voyage / two EFRs)
 */
export const EFR_GROUP_KINDS = ['SHARED', 'ON_ADVISE', 'JOINS', 'LATE', 'CHECK', 'OWN'] as const;
export type EfrGroupKind = (typeof EFR_GROUP_KINDS)[number];

export interface EfrGroupTag {
  kind: EfrGroupKind;
  /** The other bookings on the one advise. */
  withBookings: string[];
  adviseCode: string | null;
  reason: string | null;
  /**
   * The same for every booking that ends up on one advise (and for a CHECK
   * booking, the advise it could join), so the screen can colour them alike.
   * Null for OWN.
   */
  groupKey: string | null;
}

/**
 * The Booking List's tabs (owner, 2026-11-20): the bookings still being
 * worked, and the cancelled ones.
 *
 * Cancelled is the one status nothing follows (§5.1), so it is the only one
 * set aside. REJECTED goes back to a new proposal and SHORT_CLOSED is cargo
 * that did ship, so both stay Active.
 *
 * Completed (owner, 2026-12-21) holds the same statuses as Active and parts
 * from it on the invoice: a booking a debit invoice has been made for —
 * freight or other, draft or issued — is Completed; one whose invoices were
 * all cancelled is Active again.
 */
export const SHIPMENT_LIST_TABS = ['ACTIVE', 'COMPLETED', 'CANCELLED'] as const;
export type ShipmentListTab = (typeof SHIPMENT_LIST_TABS)[number];

export const SHIPMENT_LIST_TAB_LABEL: Record<ShipmentListTab, string> = {
  ACTIVE: 'Active',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

const NOT_CANCELLED = SHIPMENT_STATUSES.filter((s) => s !== 'CANCELLED');

/** Each tab's statuses, for its status filter; Active and Completed part on the invoice. */
export const SHIPMENT_LIST_TAB_STATUSES: Record<ShipmentListTab, readonly ShipmentStatus[]> = {
  ACTIVE: NOT_CANCELLED,
  COMPLETED: NOT_CANCELLED,
  CANCELLED: ['CANCELLED'],
};

/** How many bookings each tab holds under the list's other filters. */
export type ShipmentTabCountsDto = Record<ShipmentListTab, number>;

export const shipmentListQuerySchema = listQuerySchema.extend({
  /**
   * §3 splits the menu into Shipment Booking - Sea and - Air. One screen, one
   * set of routes; the mode is a filter rather than a fork.
   */
  shipmentType: z.enum(SHIPMENT_TYPES).optional(),
  status: z.enum(SHIPMENT_STATUSES).optional(),
  /** One tab's statuses; the status filter narrows within it. No tab is every booking. */
  tab: z.enum(SHIPMENT_LIST_TABS).optional(),
  /** The booking date, both ends included. */
  fromDate: listDay,
  toDate: listDay,
  /** §7's VIEW_ALL: your own bookings by default, the team's with it. */
  scope: z.enum(['OWN', 'ALL']).default('ALL'),
  /** The lane and the inquiry's salesperson (owner, 2026-12-05) — the Assistant's "bookings to Hamburg". */
  polId: z.string().regex(/^\d+$/).optional(),
  podId: z.string().regex(/^\d+$/).optional(),
  salesmanId: z.string().regex(/^\d+$/).optional(),
});

export type ShipmentListQuery = z.infer<typeof shipmentListQuerySchema>;

// -------------------------------------------------------------- worklists

/**
 * The direct list screens for Approval, Shipping Order and Cargo Receipt.
 *
 * Client decision, 2026-09-03: these three stages needed a way in from the
 * menu, not only from a booking. Until then each was a tab you could reach
 * solely by finding its booking first, which is the wrong way round for the
 * question an operator actually starts with — "what is waiting on me?"
 *
 * A worklist is not a new record. Every row is a booking, filtered to the
 * states where that stage is the next thing that happens to it, so nothing
 * here can drift from the status machine that governs the tab itself.
 *
 * Defined once, here, because three things read it: the API decides what to
 * return and which permission to demand, and the screen decides what to
 * offer. A worklist whose statuses were listed on the client could be widened
 * by anyone with a browser console.
 */
export const SHIPMENT_WORKLISTS = {
  APPROVAL: {
    label: 'Shipment Approval',
    /** §7's feature. Its VIEW is what the endpoint requires. */
    feature: 'CUSTOMER_SERVICE.SHIPMENT_APPROVAL',
    /** Which tab on the shipment file this row opens. */
    tab: 'approval',
    /** Someone has to act on these. */
    awaiting: ['VESSEL_PROPOSED'],
    /*
     * Decided, and kept in view. A rejected booking is settled as far as this
     * screen is concerned — the next move is a fresh schedule, which belongs
     * to the Vessel Booking screen, not to approval.
     */
    settled: ['APPROVED_FOR_SHIPMENT', 'REJECTED'],
    waiting: "The customer's decision on the proposed schedule.",
    /*
     * The client's own three words (spec, 2026-09-18). They partition every
     * status this screen covers, so there is no "All" tab to add — the three
     * of them already are all of it.
     *
     * "Declined" is the label only. The stored status stays REJECTED, because
     * DECLINED already means something narrower one level down
     * (cargo_receipt_line.line_status), and renaming a shipped enum to win a
     * synonym buys a migration and no behaviour.
     */
    views: [
      {
        id: 'PENDING',
        label: 'Pending',
        statuses: ['VESSEL_PROPOSED'],
        hint: 'Every PO starts here. Chase the buyer for a decision on the proposed vessel.',
      },
      {
        id: 'APPROVED',
        label: 'Approved',
        statuses: ['APPROVED_FOR_SHIPMENT'],
        hint: 'Approved by the buyer and ready for a shipping order.',
      },
      {
        id: 'DECLINED',
        label: 'Declined',
        statuses: ['REJECTED'],
        hint: 'The buyer refused the proposed vessel. Propose a new schedule, or cancel the booking.',
      },
    ],
  },
  SHIPPING_ORDER: {
    label: 'Shipping Order',
    feature: 'CUSTOMER_SERVICE.SHIPPING_ORDER',
    tab: 'shipping-order',
    awaiting: ['APPROVED_FOR_SHIPMENT'],
    // §5.4 rule 3: an inbound shipment settles by skipping, with no document.
    settled: ['SO_ISSUED', 'SO_SKIPPED'],
    waiting: 'A shipping order to be issued, or skipped on an inbound.',
    views: [
      {
        id: 'TO_ISSUE',
        label: 'To issue',
        statuses: ['APPROVED_FOR_SHIPMENT'],
        hint: 'Approved by the buyer to ship. Issue the shipping order, or skip it on an inbound.',
      },
      {
        id: 'ISSUED',
        label: 'Issued',
        statuses: ['SO_ISSUED', 'SO_SKIPPED'],
        hint: 'Every shipping order issued so far, with its current status.',
      },
    ],
  },
  CARGO_RECEIPT: {
    label: 'Cargo Receipt',
    feature: 'OPERATION.CARGO_RECEIPT',
    tab: 'cargo-receipt',
    // §5.5 rule 4: a part-received booking is still open — more is coming.
    awaiting: ['SO_ISSUED', 'SO_SKIPPED', 'PART_RECEIVED'],
    settled: ['CARGO_RECEIVED', 'SHORT_CLOSED'],
    waiting: 'Cargo to arrive against the booked quantity.',
    /*
     * Two of these are the client's (spec, 2026-09-18): Awaiting receipt, then
     * Available stock once operations have confirmed what physically arrived.
     *
     * Available stock is not a status view — it counts cartons in hand that no
     * CLP has claimed yet, so it is served by the CLP candidate endpoint and
     * carries no statuses here. A part-received booking is legitimately in both
     * tabs at once: more is still coming, and what already landed can be loaded.
     *
     * "Received" is ours, not the client's. Without it a booking that is fully
     * received and fully planned would fall off this screen altogether, and the
     * completed receipts would have nowhere to be looked up.
     */
    views: [
      {
        id: 'AWAITING',
        label: 'Awaiting receipt',
        statuses: ['SO_ISSUED', 'SO_SKIPPED', 'PART_RECEIVED'],
        hint: 'A booking arrives here once its shipping order is issued. Update the cargo receipt when the goods physically land.',
      },
      {
        id: 'STOCK',
        label: 'Available stock',
        statuses: [],
        hint: 'Sea cartons received and not yet on a load plan — what a CLP is built from. Air cargo needs no load plan: it goes straight to Shipment Advise - Air.',
      },
      {
        id: 'RECEIVED',
        label: 'Received',
        statuses: ['CARGO_RECEIVED', 'SHORT_CLOSED'],
        hint: 'Bookings with nothing left to arrive, whether fully received or short closed.',
      },
    ],
  },
  /*
   * MODULE_DOCUMENTATION §2.1. The client's list is a list of BOOKINGS with one
   * action — "Make Shipment Advise" — so it is a worklist like the three above,
   * not a list of advises. The advise itself is reached through it.
   *
   * Sea additionally needs a finalised CLP before the PO grid has anything to
   * pull from (§5 rule 1); that is a per-row check the endpoint makes, not a
   * status, because a booking with no plan yet still belongs on this screen —
   * it is exactly what the operator is chasing.
   */
  SHIPMENT_ADVISE: {
    label: 'Shipment Advise',
    feature: 'DOCUMENTATION.SHIPMENT_ADVISE',
    tab: 'shipment-advise',
    awaiting: ['CARGO_RECEIVED'],
    settled: ['ADVISED', 'BL_DRAFTED', 'BL_ISSUED', 'BL_SKIPPED'],
    waiting: 'The shipment advise to go to the customer.',
    views: [
      {
        id: 'TO_ADVISE',
        label: 'To advise',
        statuses: ['CARGO_RECEIVED'],
        hint: 'Cargo is in — on sea, with its container planned; air needs no load plan. Build the advise and send it to the customer.',
      },
      {
        id: 'ADVISED',
        label: 'Advised',
        statuses: ['ADVISED', 'BL_DRAFTED', 'BL_ISSUED', 'BL_SKIPPED'],
        hint: 'The customer has the advise, with its House BL or HAWB number.',
      },
    ],
  },
  /*
   * §2.3's BL Draft list, and the new `BL Draft List` menu item (Menu K6).
   *
   * A booking arrives here once its advise has gone, because the BL number is
   * born on the advise (§3.3) and this screen shows it as a column.
   */
  BL_DRAFT: {
    label: 'BL Draft',
    feature: 'DOCUMENTATION.BL_DRAFT',
    tab: 'bl',
    awaiting: ['ADVISED'],
    settled: ['BL_DRAFTED', 'BL_ISSUED', 'BL_SKIPPED'],
    waiting: 'A bill of lading to be drafted and agreed.',
    views: [
      {
        id: 'TO_DRAFT',
        label: 'To draft',
        statuses: ['ADVISED'],
        hint: 'Advised and waiting on a bill of lading, or a House Air Waybill on air. Draft it, or work the one the customer submitted.',
      },
      {
        id: 'DRAFTED',
        label: 'Drafted',
        statuses: ['BL_DRAFTED', 'BL_ISSUED'],
        hint: 'Approved drafts. BL Print issues them and prints the originals.',
      },
      {
        id: 'SKIPPED',
        label: 'Skipped',
        statuses: ['BL_SKIPPED'],
        hint: "Imports with no BL drafted here: the overseas agent's BL was uploaded instead.",
      },
    ],
  },
  /*
   * MODULE_DOCUMENTATION §13 — BL Print (Menu K7).
   *
   * No sheet draws this screen, so it takes the shape of its neighbours: a list
   * of bookings, the approved ones waiting to be issued and the ones already
   * issued. What it adds is the one act the chain names (F22, "BL Issue") and
   * the originals that act makes printable.
   */
  BL_PRINT: {
    label: 'BL Print',
    feature: 'DOCUMENTATION.BL_PRINT',
    tab: 'bl',
    awaiting: ['BL_DRAFTED'],
    settled: ['BL_ISSUED'],
    waiting: 'The approved bill of lading to be issued and its originals printed.',
    views: [
      {
        id: 'TO_ISSUE',
        label: 'To issue',
        statuses: ['BL_DRAFTED'],
        hint: 'Approved bills of lading and air waybills. Issue one to print its originals; a copy prints any time.',
      },
      {
        id: 'ISSUED',
        label: 'Issued',
        statuses: ['BL_ISSUED'],
        hint: 'Issued bills of lading and air waybills. Print the originals again, or a copy.',
      },
    ],
  },
} as const satisfies Record<
  string,
  {
    label: string;
    feature: string;
    tab: ShipmentTabId;
    awaiting: readonly ShipmentStatus[];
    settled: readonly ShipmentStatus[];
    waiting: string;
    views: readonly {
      id: string;
      label: string;
      /** Empty means this tab is not a slice of the status machine. */
      statuses: readonly ShipmentStatus[];
      hint: string;
    }[];
  }
>;

export type ShipmentWorklistId = keyof typeof SHIPMENT_WORKLISTS;

export const SHIPMENT_WORKLIST_IDS = Object.keys(SHIPMENT_WORKLISTS) as ShipmentWorklistId[];

/** Every status a worklist covers — what "All" means on that screen. */
export function worklistStatuses(id: ShipmentWorklistId): ShipmentStatus[] {
  const w = SHIPMENT_WORKLISTS[id];
  return [...w.awaiting, ...w.settled];
}

/** One tab of a worklist. */
export type ShipmentWorklistView = (typeof SHIPMENT_WORKLISTS)[ShipmentWorklistId]['views'][number];

/** The id of a tab on this particular worklist. */
export type ShipmentWorklistViewId<W extends ShipmentWorklistId = ShipmentWorklistId> =
  (typeof SHIPMENT_WORKLISTS)[W]['views'][number]['id'];

/** The tab a screen opens on: the first one, which is always the queue. */
export function defaultWorklistView<W extends ShipmentWorklistId>(id: W): ShipmentWorklistViewId<W> {
  return SHIPMENT_WORKLISTS[id].views[0].id as ShipmentWorklistViewId<W>;
}

/**
 * Resolve a tab id against its worklist.
 *
 * Returns undefined for a tab this screen does not have, so the caller decides
 * whether that is a 400 or a fall back to the default — the API refuses it, and
 * the screen, reading a tab id out of the URL, falls back.
 */
export function worklistView(
  id: ShipmentWorklistId,
  view: string | undefined,
): ShipmentWorklistView | undefined {
  const views: readonly ShipmentWorklistView[] = SHIPMENT_WORKLISTS[id].views;
  return view === undefined ? views[0] : views.find((v) => v.id === view);
}

export const shipmentWorklistQuerySchema = listQuerySchema.extend({
  shipmentType: z.enum(SHIPMENT_TYPES).optional(),
  /**
   * Narrow within the worklist. Anything outside its own statuses is refused
   * rather than ignored — a filter that silently does nothing is worse than
   * one that says no.
   */
  status: z.enum(SHIPMENT_STATUSES).optional(),
  /**
   * Which tab (§SHIPMENT_WORKLISTS.views). Left as a plain string here because
   * the valid set depends on which worklist is being asked; the route checks it
   * against that worklist's own tabs and refuses an unknown one.
   */
  view: z.string().trim().min(1).optional(),
});

export type ShipmentWorklistQuery = z.infer<typeof shipmentWorklistQuerySchema>;

export interface ShipmentWorklistRow extends ShipmentListRow {
  /** True while this stage is the next thing that happens to the booking. */
  awaiting: boolean;
  /**
   * The figures that matter to THIS worklist, in words — POs decided, the
   * order's number, cartons outstanding. One computed column beats bolting
   * three sets of columns onto a row shape shared by every list.
   */
  detail: string;
}

/** What the form loads before anything has been typed (§5.2 rule 2). */
export interface ShipmentPrefillDto {
  quotationId: string;
  quotationCode: string;
  shipmentType: (typeof SHIPMENT_TYPES)[number];
  movementType: string;
  customerId: string;
  customerName: string;
  goodsTypeId: string | null;
  goodsTypeName: string | null;
  placeOfReceipt: string | null;
  loadingType: (typeof LOADING_TYPES)[number] | null;
  tosId: string | null;
  tosName: string | null;
  modeId: string | null;
  modeName: string | null;
  carrierId: string;
  carrierName: string;
  polId: string;
  polName: string;
  polCode: string;
  podId: string;
  podName: string;
  podCode: string;
  etd: string | null;
  eta: string | null;
  transitType: (typeof TRANSIT_TYPES)[number] | null;
  commodities: ShipmentCommodityDto[];
}

// -------------------------------------------------------------------- inputs

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.');

/** Kilograms and centimetres. Three decimals, as the columns store. */
const measure = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,3})?$/, 'Use digits, up to three decimal places.');

const optionalMeasure = measure.nullish().transform((v) => (v === '' ? undefined : (v ?? undefined)));

const count = z
  .number()
  .int('Whole numbers only.')
  .min(1, 'Must be at least one.')
  .max(100_000_000, 'That is more than a ship can carry.');

export const shipmentCargoLineInputSchema = z.object({
  /** Present when editing a line that already exists. */
  id: z.string().optional(),
  /**
   * §2.2: the PO is an entity. The form still renders one flat grid, so the
   * line carries the PO NUMBER and the route resolves or creates the row.
   */
  poNo: z.string().trim().min(1, 'Enter the PO number.').max(100, 'That PO number is too long.'),
  itemCode: z.string().trim().min(1, 'Enter the item.').max(100, 'That item code is too long.'),
  sku: z.string().trim().max(100, 'That SKU is too long.').nullish(),
  ctnQty: count,
  pcsQty: count.nullish(),
  netWeightKg: optionalMeasure,
  grossWeightKg: optionalMeasure,
  cartonLengthCm: optionalMeasure,
  cartonWidthCm: optionalMeasure,
  cartonHeightCm: optionalMeasure,
  /** §9 Q1: meaning unconfirmed, so free text until the client says. */
  dc: z.string().trim().max(500, 'That is too long.').nullish(),
});

export type ShipmentCargoLineInput = z.infer<typeof shipmentCargoLineInputSchema>;

/** The header fields §6.1 draws, all editable on the booking (§5.2 rule 2). */
const shipmentHeader = {
  exporterName: z.string().trim().max(500, 'That name is too long.').nullish(),
  exporterAddress: z.string().trim().max(2000, 'That address is too long.').nullish(),
  importerName: z.string().trim().max(500, 'That name is too long.').nullish(),
  importerAddress: z.string().trim().max(2000, 'That address is too long.').nullish(),
  goodsTypeId: z.string().nullish(),
  placeOfReceipt: z.string().trim().max(1000, 'That is too long.').nullish(),
  loadingType: z.enum(LOADING_TYPES).nullish(),
  tosId: z.string().nullish(),
  modeId: z.string().nullish(),
  carrierId: z.string().min(1, 'Choose the carrier.'),
  polId: z.string().min(1, 'Choose the port of loading.'),
  podId: z.string().min(1, 'Choose the port of discharge.'),
  etd: isoDate.nullish(),
  eta: isoDate.nullish(),
  goodsHandoverDate: isoDate.nullish(),
  transitType: z.enum(TRANSIT_TYPES).nullish(),
  warehouseCfs: z.string().trim().max(1000, 'That is too long.').nullish(),
  /**
   * Copied down from the quotation and editable like the rest of the header,
   * each commodity with its own HS code. Left out, a new booking inherits the
   * quotation's and an edit leaves the booking's as they are.
   */
  commodities: z
    .array(
      z.object({
        commodityItemId: z.string().min(1, 'Choose the commodity.'),
        hsCode: z.string().trim().max(50, 'HS code is too long.').nullish(),
      }),
    )
    .max(20, 'That is more commodities than one booking carries.')
    .optional(),
};

/** A shipment that arrives before it leaves is a typo, not a schedule. */
const datesInOrder = <T extends { etd?: string | null; eta?: string | null }>(v: T): boolean =>
  v.etd === undefined || v.etd === null || v.eta === undefined || v.eta === null || v.eta >= v.etd;

export const shipmentCreateSchema = z
  .object({
    /** §4.1: NOT NULL. A booking exists because a quotation was accepted. */
    quotationId: z.string().min(1, 'Choose the quotation this booking is against.'),
    ...shipmentHeader,
    /** §5.2 rule 4: a booking cannot be submitted with zero cargo lines. */
    cargoLines: z.array(shipmentCargoLineInputSchema),
  })
  .refine(datesInOrder, { message: 'The ETA is before the ETD.', path: ['eta'] });

export type ShipmentCreateInput = z.infer<typeof shipmentCreateSchema>;

export const shipmentUpdateSchema = z
  .object({
    ...shipmentHeader,
    carrierId: z.string().min(1, 'Choose the carrier.').optional(),
    polId: z.string().min(1, 'Choose the port of loading.').optional(),
    podId: z.string().min(1, 'Choose the port of discharge.').optional(),
    /**
     * The whole grid, every time. §2.2's hierarchy means a line moving between
     * POs is two writes and a possible orphan; sending the grid entire lets the
     * route reconcile it in one transaction instead.
     */
    cargoLines: z.array(shipmentCargoLineInputSchema).optional(),
  })
  .refine(datesInOrder, { message: 'The ETA is before the ETD.', path: ['eta'] });

export type ShipmentUpdateInput = z.infer<typeof shipmentUpdateSchema>;

/**
 * §5.1's cancellation. The reason is not optional and not a formality — it is
 * the only record of why work somebody paid for was stopped.
 */
export const shipmentCancelSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why this booking is being cancelled.')
    .max(2000, 'That reason is too long.'),
});

export type ShipmentCancelInput = z.infer<typeof shipmentCancelSchema>;

// --------------------------------------------------------------- schedule

export const SCHEDULE_STATUSES = ['PROPOSED', 'APPROVED', 'REJECTED', 'SUPERSEDED'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export const SCHEDULE_STATUS_LABEL: Record<ScheduleStatus, string> = {
  PROPOSED: 'Proposed',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  SUPERSEDED: 'Superseded',
};

/**
 * How many legs each transit type allows (§6.4).
 *
 * "Direct allows one leg. Indirect allows two or three." The database's CHECK
 * is wider (1..5, as §4.2 writes it) on purpose: the table holds what the spec
 * wrote, and this is the rule the screen and the route enforce.
 */
export const LEGS_ALLOWED: Record<(typeof TRANSIT_TYPES)[number], readonly number[]> = {
  DIRECT: [1],
  INDIRECT: [2, 3],
};

export interface ShipmentScheduleLegDto {
  id: string;
  legNo: number;
  vesselId: string | null;
  vesselName: string | null;
  voyageNo: string | null;
  flightNo: string | null;
  flightTime: string | null;
  originPortId: string;
  originPortName: string;
  destinationPortId: string;
  destinationPortName: string;
  /** ISO datetime — a leg departs and arrives at a time, not on a day. */
  etd: string | null;
  eta: string | null;
}

export interface ShipmentScheduleDto {
  id: string;
  code: string;
  shipmentId: string;
  versionNo: number;
  status: ScheduleStatus;
  carrierId: string;
  carrierName: string;
  cutOffDate: string | null;
  vgmDate: string | null;
  siDate: string | null;
  /** The carrier's (airline's) booking no, client 2026-10-28. */
  carrierBookingNo: string | null;
  /** The uploaded file's own name, when there is one. */
  bookingFileName: string | null;
  transitType: (typeof TRANSIT_TYPES)[number];
  proposedAt: string;
  decidedAt: string | null;
  rejectionComments: string | null;
  legs: ShipmentScheduleLegDto[];
}

// -------------------------------------------------------------------- input

const isoDateTime = z
  .string()
  .trim()
  .min(1)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Use the date and time picker.');

export const scheduleLegInputSchema = z.object({
  legNo: z.number().int().min(1, 'Legs start at 1.').max(5, 'Five legs is the most (§4.2).'),
  vesselId: z.string().nullish(),
  voyageNo: z.string().trim().max(100, 'That voyage number is too long.').nullish(),
  flightNo: z.string().trim().max(100, 'That flight number is too long.').nullish(),
  flightTime: z.string().trim().max(100, 'That is too long.').nullish(),
  originPortId: z.string().min(1, 'Choose where this leg starts.'),
  destinationPortId: z.string().min(1, 'Choose where this leg ends.'),
  etd: isoDateTime.nullish(),
  eta: isoDateTime.nullish(),
});

export type ScheduleLegInput = z.infer<typeof scheduleLegInputSchema>;

/**
 * The continuity §6.4 asks for, as one function both sides call.
 *
 * "Validate leg continuity: leg 2's origin must equal leg 1's destination, and
 * each ETD must follow the previous ETA. A schedule that cannot physically
 * happen should not reach the customer."
 *
 * Returns the problems rather than throwing, so the screen can mark the leg
 * that is wrong and the route can answer with all of them at once.
 */
export interface LegProblem {
  legNo: number;
  message: string;
}

export function checkLegContinuity(
  transitType: (typeof TRANSIT_TYPES)[number],
  legs: readonly ScheduleLegInput[],
): LegProblem[] {
  const problems: LegProblem[] = [];
  const allowed = LEGS_ALLOWED[transitType];

  if (!allowed.includes(legs.length)) {
    problems.push({
      legNo: 0,
      message:
        transitType === 'DIRECT'
          ? 'A direct sailing has one leg. Switch to Indirect to add another.'
          : 'An indirect sailing has two or three legs.',
    });
  }

  const ordered = [...legs].sort((a, b) => a.legNo - b.legNo);
  for (const [index, leg] of ordered.entries()) {
    if (leg.originPortId === leg.destinationPortId) {
      problems.push({ legNo: leg.legNo, message: 'A leg cannot start and end at the same port.' });
    }
    if (leg.etd != null && leg.eta != null && Date.parse(leg.eta) < Date.parse(leg.etd)) {
      problems.push({ legNo: leg.legNo, message: 'This leg arrives before it departs.' });
    }

    const previous = index === 0 ? null : ordered[index - 1]!;
    if (previous === null) continue;

    if (previous.destinationPortId !== leg.originPortId) {
      problems.push({
        legNo: leg.legNo,
        message: `Leg ${leg.legNo} starts somewhere leg ${previous.legNo} did not end. Cargo cannot teleport between them.`,
      });
    }
    if (previous.eta != null && leg.etd != null && Date.parse(leg.etd) < Date.parse(previous.eta)) {
      problems.push({
        legNo: leg.legNo,
        message: `Leg ${leg.legNo} departs before leg ${previous.legNo} has arrived.`,
      });
    }
  }

  return problems;
}

export const shipmentScheduleInputSchema = z
  .object({
    carrierId: z.string().min(1, 'Choose the carrier.'),
    cutOffDate: isoDateTime.nullish(),
    vgmDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.').nullish(),
    siDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.').nullish(),
    carrierBookingNo: z
      .string()
      .trim()
      .max(64, 'A carrier booking no is at most 64 characters.')
      .nullish()
      .transform((v) => (v == null || v === '' ? null : v)),
    /**
     * Carry the live version's booking file into this one when no new file is
     * sent. False drops it: the operator removed it on the form.
     */
    keepBookingFile: z.boolean().optional(),
    transitType: z.enum(TRANSIT_TYPES),
    legs: z.array(scheduleLegInputSchema).min(1, 'A schedule needs at least one leg.'),
  })
  .superRefine((value, ctx) => {
    // §6.4's rule, checked here so the client and the server refuse the same
    // schedules — a schedule that cannot physically happen should not reach
    // the customer, and should not depend on which side is asked.
    for (const problem of checkLegContinuity(value.transitType, value.legs)) {
      ctx.addIssue({
        code: 'custom',
        path: problem.legNo === 0 ? ['legs'] : ['legs', problem.legNo - 1],
        message: problem.message,
      });
    }
  });

export type ShipmentScheduleInput = z.infer<typeof shipmentScheduleInputSchema>;

// --------------------------------------------------------------- activities

/**
 * One line of §6.3's Activities tab — the audit trail, read as sentences.
 *
 * §5.1 requires every transition to be recorded and the trigger already does
 * it, but `UPDATE` with two JSONB blobs is a developer's view of the file. The
 * operations team needs "Status: Booking received → Vessel proposed", so the
 * API describes the row and the screen only lays it out.
 */
export interface ShipmentActivityDto {
  id: string;
  at: string;
  /** Null when the change had no signed-in actor — a job, a migration. */
  actorName: string | null;
  /** What happened, in one line. */
  summary: string;
  /** The before and after, when there is one worth showing. */
  detail: string | null;
}

/** The tabs of §6.3's shipment file, in the client's own order. */
export const SHIPMENT_TABS = [
  { id: 'overview', label: 'Overview', live: true },
  { id: 'booking', label: 'Booking', live: true },
  { id: 'schedule', label: 'Vessel Schedule', live: true },
  { id: 'approval', label: 'Approval', live: true },
  { id: 'shipping-order', label: 'Shipping Order', live: true },
  { id: 'cargo-receipt', label: 'Cargo Receipt', live: true },
  { id: 'stuffing', label: 'Stuffing', live: false },
  { id: 'shipment-advise', label: 'Shipment Advise', live: true },
  { id: 'bl', label: 'BL', live: true },
  { id: 'documents', label: 'Documents', live: false },
  { id: 'tracking', label: 'Tracking', live: false },
  { id: 'finance', label: 'Finance', live: false },
  { id: 'activities', label: 'Activities', live: true },
] as const;

export type ShipmentTabId = (typeof SHIPMENT_TABS)[number]['id'];

export function isShipmentTab(value: string): value is ShipmentTabId {
  return SHIPMENT_TABS.some((tab) => tab.id === value);
}

// ----------------------------------------------------------------- approval

/**
 * §5.3: approval is per PO, not per booking.
 *
 * "Single PO can be approved / Multiple can be approved." So a decision is a
 * list, and one submission can approve two POs and reject a third — which is
 * why rejection comments hang off the PO rather than the schedule.
 */
export const poDecisionSchema = z
  .object({
    poId: z.string().min(1),
    decision: z.enum(['APPROVED', 'REJECTED']),
    comments: z.string().trim().max(2000, 'That comment is too long.').nullish(),
  })
  .refine(
    (v) => v.decision !== 'REJECTED' || (v.comments ?? '').trim() !== '',
    // §5.3: "Rejection requires a comment, shown back to the C/S team." A
    // rejection with no reason is a decision nobody can act on.
    { message: 'Say why this PO is being rejected.', path: ['comments'] },
  );

export type PoDecisionInput = z.infer<typeof poDecisionSchema>;

export const shipmentApprovalSchema = z.object({
  decisions: z.array(poDecisionSchema).min(1, 'Decide on at least one PO.'),
  /**
   * §9 Q6, answered 2026-09-02: C/S may record a decision the customer made by
   * phone or email. The record says which, because "approved by Rahim" reads as
   * the customer having agreed when Rahim is our own desk.
   */
  onBehalfOfCustomer: z.boolean().default(false),
});

export type ShipmentApprovalInput = z.infer<typeof shipmentApprovalSchema>;

/** §5.3's summary line: "3 of 5 POs approved. 2 will not ship on this vessel." */
export function describeApproval(approved: number, total: number): string {
  if (total === 0) return 'No POs on this booking.';
  if (approved === 0) return `None of the ${total} PO(s) approved. Nothing ships on this vessel.`;
  if (approved === total) return `All ${total} PO(s) approved.`;
  const held = total - approved;
  return `${approved} of ${total} POs approved. ${held} will not ship on this vessel.`;
}

// ---------------------------------------------------------- shipping order

export const SHIPPING_ORDER_STATUSES = ['ISSUED', 'SKIPPED', 'CANCELLED'] as const;
export type ShippingOrderStatus = (typeof SHIPPING_ORDER_STATUSES)[number];

export const SHIPPING_ORDER_STATUS_LABEL: Record<ShippingOrderStatus, string> = {
  ISSUED: 'Issued',
  SKIPPED: 'Skipped',
  CANCELLED: 'Cancelled',
};

export interface ShippingOrderDto {
  id: string;
  code: string;
  status: ShippingOrderStatus;
  issueDate: string | null;
  issuedByName: string | null;
  firstVesselName: string | null;
  firstFlightNo: string | null;
  cutOff: string | null;
  etd: string | null;
  eta: string | null;
  warehouseCfs: string | null;
  qrPayload: string | null;
  skipReason: string | null;
  cancelReason: string | null;
  /** §5.4 rule 1: only the approved POs travel on it. */
  poNumbers: string[];
}

/**
 * §9 Q5, answered 2026-09-02: the QR carries the S/O number and the key
 * figures, compact enough to scan offline.
 *
 * A warehouse gate in a yard has no signal, and a tracking URL there is a
 * picture of a link nobody can follow. This is short, fixed-format, and a
 * receiver can check the cartons in front of them against it without logging
 * into anything.
 */
export function shippingOrderQrPayload(input: {
  soNo: string;
  bookingNo: string;
  carrierName: string;
  ctnQty: number;
  grossWeightKg: number;
  volumeCbm: number;
}): string {
  return [
    `SO:${input.soNo}`,
    `BKG:${input.bookingNo}`,
    `CAR:${input.carrierName}`,
    `CTN:${input.ctnQty}`,
    `GWT:${input.grossWeightKg.toFixed(WEIGHT_DECIMALS)}`,
    `CBM:${input.volumeCbm.toFixed(CBM_DECIMALS)}`,
  ].join('\n');
}

export const shippingOrderIssueSchema = z.object({
  warehouseCfs: z.string().trim().max(1000, 'That is too long.').nullish(),
});

export type ShippingOrderIssueInput = z.infer<typeof shippingOrderIssueSchema>;

/** §5.4 rule 3: inbound skips the S/O, and a skip is a decision with a reason. */
export const shippingOrderSkipSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why this shipment needs no shipping order.')
    .max(2000, 'That reason is too long.'),
});

export type ShippingOrderSkipInput = z.infer<typeof shippingOrderSkipSchema>;

// ------------------------------------------------------------ cargo receipt

export const CARGO_RECEIPT_STATUSES = ['DRAFT', 'CONFIRMED'] as const;
export type CargoReceiptStatus = (typeof CARGO_RECEIPT_STATUSES)[number];

export const RECEIPT_LINE_STATUSES = ['ACCEPTED', 'DECLINED'] as const;
export type ReceiptLineStatus = (typeof RECEIPT_LINE_STATUSES)[number];

/**
 * One row of §6.7's grid: the same PO line seen three times.
 *
 * §2.4 is the reason all three travel together. "Booked quantity,
 * shipping-order quantity, and received quantity are three different numbers on
 * the same PO line, and the gap between them is the business." §5.5 rule 1 adds
 * why they sit side by side on screen: "a receiver who cannot see the gap
 * cannot flag it."
 */
export interface ReceiptGridRow {
  /** The booked line this is about. */
  cargoLineId: string;
  poNo: string;
  itemCode: string;
  sku: string | null;

  /** What the customer booked (§2.4). Never overwritten. */
  bookedCtnQty: number;
  bookedPcsQty: number | null;
  bookedGrossWeightKg: string | null;
  /** The booked carton, which a new receipt starts from until the CFS says otherwise. */
  bookedGrossWeightPerCartonKg: string | null;
  bookedCartonLengthCm: string | null;
  bookedCartonWidthCm: string | null;
  bookedCartonHeightCm: string | null;
  bookedVolumeCbm: string | null;

  /** What the shipping order authorised. Null before one is issued. */
  soCtnQty: number | null;

  /** Already accepted on earlier receipts (§5.5 rule 4). */
  previouslyReceivedCtnQty: number;
  /** booked − everything accepted so far. What is still outstanding. */
  balanceCtnQty: number;

  /** This receipt's own figures, when it has a line for this one. */
  receiptLineId: string | null;
  receivedCtnQty: number | null;
  receivedPcsQty: number | null;
  receivedNetWeightKg: string | null;
  receivedGrossWeightKg: string | null;
  cartonLengthCm: string | null;
  cartonWidthCm: string | null;
  cartonHeightCm: string | null;
  receivedVolumeCbm: string | null;
  lineStatus: ReceiptLineStatus | null;
  declineReason: string | null;
  remarks: string | null;
  overReceiptReason: string | null;
}

export interface CargoReceiptDto {
  id: string;
  code: string;
  status: CargoReceiptStatus;
  receiptSeq: number;
  receiveDate: string;
  unloadLocation: string | null;
  efrNo: string | null;
  shippingOrderCode: string | null;
  receivedByName: string | null;
  confirmedAt: string | null;
  /** The last edit after confirming, when there has been one. */
  correctionReason: string | null;
  correctedAt: string | null;
  correctedByName: string | null;
  rows: ReceiptGridRow[];
}

/** GET /bookings/:id/cargo-receipts. */
export interface CargoReceiptBoard {
  receipts: CargoReceiptDto[];
  grid: ReceiptGridRow[];
  /**
   * Why this booking's confirmed receipts cannot be edited right now, or null
   * when they can. The permission is checked separately.
   */
  editLock: string | null;
}

/**
 * One booking on Cargo Receipt's Available stock tab (client spec, 2026-09-18).
 *
 * "Available" means cartons that were received and accepted and that no live
 * CLP has claimed — the same number the CLP screen ticks, read through the same
 * loader, so the two screens can never offer different cargo. A booking with
 * none left is off this tab entirely: once it is on a load plan, this screen is
 * done with it.
 */
export interface CargoStockRow {
  shipmentId: string;
  code: string;
  shippingOrderCode: string | null;
  customerName: string;
  exporterName: string | null;
  /** FCL, LCL or CONSOL_BOX — the three ways this stock can be loaded. */
  family: ClpLoadingFamily | null;
  loadingType: string | null;
  shipmentType: (typeof SHIPMENT_TYPES)[number];
  polName: string;
  podName: string;
  carrierName: string | null;
  vesselName: string | null;
  cutOffDate: string | null;
  /** Where the goods physically are, from the receipts. */
  cfsLocations: string[];
  receivedCtnQty: number;
  /** Of those, the ones free to load. Always greater than zero on this tab. */
  availableCtnQty: number;
  availableCbm: string;
  availableGrossKg: string;
  pos: {
    poId: string;
    poNo: string;
    receivedCtnQty: number;
    availableCtnQty: number;
    efrNos: string[];
  }[];
}

export const cargoStockQuerySchema = listQuerySchema.extend({
  shipmentType: z.enum(SHIPMENT_TYPES).optional(),
  /** The client's three stock categories. Absent means all of them. */
  family: z.enum(CLP_LOADING_FAMILIES).optional(),
});

/** §6.7's balance strip: "Balance 40 CTN across 2 POs". */
export function describeBalance(rows: readonly ReceiptGridRow[]): string {
  let cartons = 0;
  const pos = new Set<string>();
  for (const row of rows) {
    if (row.balanceCtnQty <= 0) continue;
    cartons += row.balanceCtnQty;
    pos.add(row.poNo);
  }
  if (cartons === 0) return 'Nothing outstanding. Every booked carton has been received.';
  return `Balance ${cartons} CTN across ${pos.size} PO${pos.size === 1 ? '' : 's'}.`;
}

// -------------------------------------------------------------------- input

const receiptMeasure = z
  .string()
  .trim()
  .regex(/^\d{1,10}(\.\d{1,3})?$/, 'Use digits, up to three decimal places.')
  .nullish()
  .transform((v) => (v === '' ? undefined : (v ?? undefined)));

export const receiptLineInputSchema = z
  .object({
    cargoLineId: z.string().min(1),
    receivedCtnQty: z
      .number()
      .int('Whole cartons only.')
      .min(0, 'A negative quantity is not a receipt.'),
    receivedPcsQty: z.number().int().min(0).nullish(),
    receivedNetWeightKg: receiptMeasure,
    receivedGrossWeightKg: receiptMeasure,
    cartonLengthCm: receiptMeasure,
    cartonWidthCm: receiptMeasure,
    cartonHeightCm: receiptMeasure,
    lineStatus: z.enum(RECEIPT_LINE_STATUSES).default('ACCEPTED'),
    declineReason: z.string().trim().max(2000, 'That reason is too long.').nullish(),
    remarks: z.string().trim().max(2000, 'That is too long.').nullish(),
    /** §5.5 rule 6: more arrived than was booked, and here is why. */
    overReceiptReason: z.string().trim().max(2000, 'That reason is too long.').nullish(),
  })
  .refine(
    (v) => v.lineStatus !== 'DECLINED' || (v.declineReason ?? '').trim() !== '',
    // §5.5 rule 2: declined lines carry a reason, the same rule §5.3 puts on a
    // rejected PO — a refusal nobody can act on is not one.
    { message: 'Say why this line is being declined.', path: ['declineReason'] },
  );

export type ReceiptLineInput = z.infer<typeof receiptLineInputSchema>;

export const cargoReceiptSaveSchema = z.object({
  receiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.'),
  unloadLocation: z.string().trim().max(1000, 'That is too long.').nullish(),
  efrNo: z.string().trim().max(100, 'That is too long.').nullish(),
  lines: z.array(receiptLineInputSchema),
});

export type CargoReceiptSaveInput = z.infer<typeof cargoReceiptSaveSchema>;

/**
 * Editing a confirmed receipt (client decision 2026-09-17). The whole receipt
 * again, plus why: the booking's balance and status are recomputed from it.
 */
export const cargoReceiptCorrectSchema = cargoReceiptSaveSchema.extend({
  lines: z
    .array(receiptLineInputSchema)
    .min(1, 'A confirmed receipt needs at least one line. Record what arrived.'),
  reason: z
    .string()
    .trim()
    .min(1, 'Say what was wrong with this receipt.')
    .max(2000, 'That reason is too long.'),
});

export type CargoReceiptCorrectInput = z.infer<typeof cargoReceiptCorrectSchema>;

/**
 * §5.5 rule 5's short close.
 *
 * "A privileged user may close the remaining balance with a reason, setting
 * SHORT_CLOSED. The balance stays visible on the record — never delete it."
 *
 * §9 Q11, answered 2026-09-02: the shortfall is recorded and what happens to
 * the money is decided later, so nothing here prices it.
 */
export const shortCloseSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why the rest of this cargo is not coming.')
    .max(2000, 'That reason is too long.'),
});

export type ShortCloseInput = z.infer<typeof shortCloseSchema>;

/** What a short close leaves behind, for §6.7's strip and the record. */
export function describeShortClose(rows: readonly ReceiptGridRow[], reason: string): string {
  let cartons = 0;
  const pos = new Set<string>();
  for (const row of rows) {
    if (row.balanceCtnQty <= 0) continue;
    cartons += row.balanceCtnQty;
    pos.add(row.poNo);
  }
  if (cartons === 0) return 'Nothing was outstanding when this was closed.';
  return `${cartons} CTN across ${pos.size} PO${pos.size === 1 ? '' : 's'} short-closed — ${reason}`;
}
