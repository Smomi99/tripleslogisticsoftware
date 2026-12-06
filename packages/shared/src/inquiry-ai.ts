import type { BusinessArea, CustomerType } from './customer';
import type { LoadingType, MovementType, ShipmentType, VolumeKind } from './inquiry';
import type { PortType } from './port';

/**
 * Sales → Live Inquiry, "Fill from message" (owner request, 2026-12-02).
 *
 * Staff paste a customer's email or WhatsApp message and the New inquiry form
 * opens with what the message says already in it. Nothing is saved by this:
 * the result is a set of suggestions for the form, and the person still checks
 * them and presses Save, which is the same route every inquiry goes through.
 *
 * One inquiry is one route (one POL, one POD). A message that asks for several
 * routes — one origin to two destinations, say — becomes one draft per route,
 * opened one after another (owner, 2026-12-02).
 */

/** Longer than any real request; shorter than a whole forwarded thread. */
export const INQUIRY_READ_TEXT_MAX = 10_000;

/** The most routes one message is read into; more is a tariff request, not an inquiry. */
export const INQUIRY_READ_MAX_ROUTES = 10;

/**
 * One column of the form's Required container grid, as text the grid takes:
 * an FCL size with its count, the LCL CBM, or the air weight.
 */
export interface InquiryReadVolumeDto {
  volumeKind: VolumeKind;
  /** FCL: which of the workspace's container sizes. */
  containerSizeId?: string;
  /** FCL: Dry, Reefer, Flat Rack, Open Top — as the message names it, Dry when it names none. */
  containerTypeId?: string;
  /** FCL: how many containers of this size. */
  quantity?: string;
  /** LCL: cubic metres. */
  cbm?: string;
  /** FCL: of ONE container (owner, 2026-12-03). LCL and air: of the whole load. */
  weightKg?: string;
  /** FCL: for ONE container, in US dollars, as the grid's "Target price ($)". */
  targetPrice?: string;
}

/**
 * What the reader could fill, under the same names the form's own prefill uses.
 *
 * Deliberately short. Who receives the rate request (agents, carriers) is never
 * here: saving an inquiry emails the contacts ticked on the form, so a person
 * chooses them.
 */
export interface InquiryReadPrefillDto {
  customerId?: string;
  shipmentType?: ShipmentType;
  loadingType?: LoadingType;
  movementType?: MovementType;
  polId?: string;
  podId?: string;
  commodityItemIds?: string[];
  expectedShipmentDate?: string;
  remarks?: string;
  /** The Required container grid. */
  volumes?: InquiryReadVolumeDto[];
  /** US dollars, set only when the grid has a target price. */
  currencyId?: string;
}

/**
 * Something about one route the person has to do by hand, tied to the field it
 * is about — so when that field is filled later (a POL chosen on the first
 * route carried to the next), the note can go with it.
 */
export interface InquiryReadNoteDto {
  field: 'polId' | 'podId' | 'expectedShipmentDate' | 'volumes';
  text: string;
}

/**
 * A port the message names that is not in the port list: what "Add as new
 * port" under POL or POD opens with. A suggestion only. The port code is never
 * in it — a message does not carry one, and a guessed code would spread into
 * every price list — so the person types the code and presses Add port.
 */
export interface InquiryReadNewPortDto {
  field: 'polId' | 'podId';
  /** The place as the message wrote it, tidied: "PUERTO MOIN" → "Puerto Moin". */
  name: string;
  /** A name from COUNTRIES, or null when the message did not show one we know. */
  country: string | null;
  /** From sea or air; null when the message did not say which. */
  type: PortType | null;
}

/** One route from the message, ready to open as one New inquiry form. */
export interface InquiryReadDraftDto {
  /** The places as the message wrote them, for the notice ("Chattogram → Santos"). */
  origin: string | null;
  destination: string | null;
  prefill: InquiryReadPrefillDto;
  /** What could not be used for this route (ports, date). */
  notMatched: InquiryReadNoteDto[];
  /** Ports this route names that the list does not have, offered for adding. */
  newPorts: InquiryReadNewPortDto[];
}

/**
 * The customer the message names when it is not in the customer list: what the
 * form's "Add a customer" opens with. A suggestion only — the person checks it,
 * picks a commodity category and presses Add customer.
 */
export interface InquiryReadNewCustomerDto {
  name: string;
  /** A name from COUNTRIES, or null when the message did not show one we know. */
  country: string | null;
  customerType: CustomerType | null;
  businessArea: BusinessArea | null;
}

export interface InquiryReadResultDto {
  /** One per route, in the message's order. Never empty. */
  drafts: InquiryReadDraftDto[];
  /** What applies to the whole message (goods, an unclear customer, routes left out). */
  notMatched: string[];
  /** Set when the message names a customer that matched none in the list. */
  newCustomer: InquiryReadNewCustomerDto | null;
}

/** The form's own labels, in the order the form shows them. */
const FILLED_LABELS: readonly [keyof InquiryReadPrefillDto, string][] = [
  ['shipmentType', 'Shipment type'],
  ['customerId', 'Customer'],
  ['movementType', 'Type of movement'],
  ['polId', 'POL'],
  ['podId', 'POD'],
  ['commodityItemIds', 'Commodity'],
  ['loadingType', 'Loading type'],
  ['volumes', 'Required container'],
  ['currencyId', 'Currency'],
  ['expectedShipmentDate', 'Expected shipment date'],
  ['remarks', 'Remarks'],
];

/**
 * What a draft fills, as the form names it. Worked out from the values rather
 * than sent alongside them, so a value carried in later (a customer added on
 * the first route) shows up as filled on the next without anyone recounting.
 */
export function inquiryReadFilledLabels(prefill: InquiryReadPrefillDto): string[] {
  return FILLED_LABELS.filter(([key]) => prefill[key] !== undefined).map(([, label]) => label);
}

/** "Chattogram → Santos", with a gap shown as "?" so a missing port is visible. */
export function inquiryReadRouteLabel(draft: Pick<InquiryReadDraftDto, 'origin' | 'destination'>): string {
  return `${draft.origin ?? '?'} → ${draft.destination ?? '?'}`;
}

/**
 * After a route is saved, or a customer is added while filling it, the routes
 * still to come get what they share with it: the customer always, and the POL
 * or POD the person chose when the next route starts or ends at the same place
 * the message named. A note about a field that is now filled goes with it.
 *
 * Only blanks are filled. A value the reader matched for a later route is
 * never overwritten by one carried from an earlier route.
 */
export function carryToLaterRoutes(
  result: InquiryReadResultDto,
  index: number,
  values: { customerId?: string | null; polId?: string | null; podId?: string | null },
): InquiryReadResultDto {
  const current = result.drafts[index];
  if (current === undefined) return result;
  const drafts = result.drafts.map((draft, i) => {
    if (i <= index) return draft;
    const prefill = { ...draft.prefill };
    const nowFilled = new Set<string>();
    if (prefill.customerId === undefined && values.customerId) prefill.customerId = values.customerId;
    if (
      prefill.polId === undefined &&
      values.polId &&
      draft.origin !== null &&
      draft.origin === current.origin
    ) {
      prefill.polId = values.polId;
      nowFilled.add('polId');
    }
    if (
      prefill.podId === undefined &&
      values.podId &&
      draft.destination !== null &&
      draft.destination === current.destination
    ) {
      prefill.podId = values.podId;
      nowFilled.add('podId');
    }
    return {
      ...draft,
      prefill,
      notMatched: draft.notMatched.filter((n) => !nowFilled.has(n.field)),
      newPorts: draft.newPorts.filter((p) => !nowFilled.has(p.field)),
    };
  });
  return { ...result, drafts, newCustomer: values.customerId ? null : result.newCustomer };
}

/**
 * The person settled `field` on the route being filled — added the missing
 * port, say — so that route's note and suggestion about it are done with. The
 * value itself lives in the open form, so nothing else changes.
 */
export function settleRouteField(
  result: InquiryReadResultDto,
  index: number,
  field: InquiryReadNoteDto['field'],
): InquiryReadResultDto {
  const drafts = result.drafts.map((draft, i) =>
    i !== index
      ? draft
      : {
          ...draft,
          notMatched: draft.notMatched.filter((n) => n.field !== field),
          newPorts: draft.newPorts.filter((p) => p.field !== field),
        },
  );
  return { ...result, drafts };
}
