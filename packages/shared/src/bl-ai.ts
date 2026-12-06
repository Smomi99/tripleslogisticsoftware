import type { ShipmentType } from './inquiry';

/**
 * Documentation → BL Draft, "Fill from shipping instruction" (owner request,
 * 2026-12-06).
 *
 * The shipper sends its instruction (an email, a PDF, a Word form, a photo of
 * one) saying how the bill should read. It is read into the BL draft form that
 * is already open, and the person checks it and presses Draft or Save changes,
 * which are the ordinary routes. Nothing is saved or sent from here.
 *
 * Two kinds of field, because they have two sources of truth:
 *
 *   - The bill's own wording — the parties, the goods, the marks, the
 *     references. The instruction IS the source for these, so what it says
 *     replaces what the form had, and the notice names every one replaced.
 *   - What the booking already knows — the vessel, the weights, the service
 *     mode, where the cargo is received and freight paid. These come from the
 *     shipment advise and the load plans, so the instruction only fills a
 *     blank; where it says something else, the form keeps its figure and the
 *     notice says what the instruction said.
 *
 * The ports and the containers are not in the form at all (they are the
 * advise's and the load plans'): the API compares them and says what differs.
 */

/** A shipping instruction is longer than a rate request: goods lists, several containers. */
export const BL_READ_TEXT_MAX = 20_000;

/** Every form field the reader can fill, under the form's own names. */
export const BL_READ_FIELDS = [
  'shipperText',
  'consigneeText',
  'notifyText',
  'alsoNotifyText',
  'exportReferences',
  'pointCountryOfOrigin',
  'placeOfReceipt',
  'preCarriageByModeId',
  'oceanVesselVoyage',
  'placeOfDelivery',
  'marksAndNumbers',
  'packagesDescription',
  'packageCount',
  'grossWeightKg',
  'measurementCbm',
  'chargeableWeightKg',
  'freightPayableAt',
  'originalBlCount',
] as const;
export type BlReadField = (typeof BL_READ_FIELDS)[number];

/** As the form holds them: text, numbers as typed, the mode as its id. */
export type BlReadValuesDto = Partial<Record<BlReadField, string>>;

/** The bill's own wording: the instruction replaces what the form had. */
export const BL_READ_REPLACES: readonly BlReadField[] = [
  'shipperText',
  'consigneeText',
  'notifyText',
  'alsoNotifyText',
  'exportReferences',
  'pointCountryOfOrigin',
  'placeOfDelivery',
  'marksAndNumbers',
  'packagesDescription',
  'originalBlCount',
];

/** The boxes an air waybill has (§14); the rest are a sea bill's only. */
export const BL_READ_AIR_FIELDS: readonly BlReadField[] = [
  'shipperText',
  'consigneeText',
  'notifyText',
  'packagesDescription',
  'packageCount',
  'grossWeightKg',
  'measurementCbm',
  'chargeableWeightKg',
  'freightPayableAt',
];

/** A sea bill's boxes. Pieces and chargeable weight are a waybill's. */
export const BL_READ_SEA_FIELDS: readonly BlReadField[] = BL_READ_FIELDS.filter(
  (field) => field !== 'packageCount' && field !== 'chargeableWeightKg',
);

export function blReadFieldsFor(shipmentType: ShipmentType): readonly BlReadField[] {
  return shipmentType === 'AIR' ? BL_READ_AIR_FIELDS : BL_READ_SEA_FIELDS;
}

export const BL_READ_LABEL: Record<BlReadField, string> = {
  shipperText: 'Shipper',
  consigneeText: 'Consignee',
  notifyText: 'Notify party',
  alsoNotifyText: 'Also notify party',
  exportReferences: 'Export references',
  pointCountryOfOrigin: 'Point and country of origin',
  placeOfReceipt: 'Place of receipt',
  preCarriageByModeId: 'Pre-carriage by (mode)',
  oceanVesselVoyage: 'Vessel and voyage',
  placeOfDelivery: 'Place of delivery',
  marksAndNumbers: 'Marks and numbers',
  packagesDescription: 'Goods description',
  packageCount: 'Pieces',
  grossWeightKg: 'Gross weight',
  measurementCbm: 'Measurement',
  chargeableWeightKg: 'Chargeable weight',
  freightPayableAt: 'Freight payable at',
  originalBlCount: 'Number of original BLs',
};

export interface BlReadResultDto {
  /** Only what the instruction states and the form has a box for. */
  values: BlReadValuesDto;
  /**
   * What the person has to look at, written by code: a port, a container, a
   * seal or the freight terms that differ from the booking, a service mode not
   * in the list, text too long for its box.
   */
  notes: string[];
  /**
   * What the instruction asks for that has no box on the form ("telex
   * release", "show the LC number"), in short sentences. Shown, never acted on.
   */
  instructions: string[];
}

const NUMBERS: Partial<Record<BlReadField, string>> = {
  packageCount: '',
  grossWeightKg: ' kg',
  measurementCbm: ' CBM',
  chargeableWeightKg: ' kg',
  originalBlCount: '',
};

/** "MSC Anna / 123E" and "MSC ANNA/123E" say the same; 12500 and "12,500.00" too. */
function sameValue(field: BlReadField, a: string, b: string): boolean {
  if (field in NUMBERS) {
    const x = Number(a.replace(/,/g, ''));
    const y = Number(b.replace(/,/g, ''));
    if (Number.isFinite(x) && Number.isFinite(y)) return Math.abs(x - y) < 0.0005;
  }
  const loose = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return loose(a) === loose(b);
}

function shown(field: BlReadField, value: string, nameOf: (field: BlReadField, value: string) => string): string {
  const unit = NUMBERS[field];
  if (unit !== undefined) {
    const n = Number(value.replace(/,/g, ''));
    if (Number.isFinite(n)) return `${n.toLocaleString('en-US', { maximumFractionDigits: 4 })}${unit}`;
  }
  const text = nameOf(field, value).replace(/\s+/g, ' ').trim();
  return text.length <= 60 ? text : `${text.slice(0, 59)}…`;
}

export interface BlReadApplied<T> {
  values: T;
  /** Labels of the fields the reading put something into. */
  filled: string[];
  /** The booking's figures kept over what the instruction said, in words. */
  kept: string[];
}

/**
 * Puts a reading into the form's values: the bill's wording replaced, the
 * booking's figures only where blank and otherwise named in `kept`.
 *
 * `nameOf` turns a stored value into words for a note (the mode's id into its
 * name); text and numbers need none.
 */
export function applyBlReading<T extends Record<BlReadField, string>>(
  current: T,
  reading: BlReadValuesDto,
  nameOf: (field: BlReadField, value: string) => string = (_field, value) => value,
): BlReadApplied<T> {
  const values = { ...current };
  const filled: string[] = [];
  const kept: string[] = [];

  for (const field of BL_READ_FIELDS) {
    const read = reading[field];
    if (read === undefined || read.trim() === '') continue;
    const now = current[field];

    if (now.trim() === '') {
      values[field] = read as T[BlReadField];
      filled.push(BL_READ_LABEL[field]);
    } else if (sameValue(field, now, read)) {
      continue;
    } else if (BL_READ_REPLACES.includes(field)) {
      values[field] = read as T[BlReadField];
      filled.push(BL_READ_LABEL[field]);
    } else {
      kept.push(
        `${BL_READ_LABEL[field]}: the instruction says ${shown(field, read, nameOf)}. The form's ${shown(field, now, nameOf)} is kept.`,
      );
    }
  }

  return { values, filled, kept };
}
