import { z } from 'zod';

import type { LoadingType, MovementType } from './inquiry';

/**
 * Report → Month-wise Shipment (owner request, 2026-12-09).
 *
 * Every booking whose Shipment Advise has been sent, in the month of its ETD:
 * the sent advise's ETD, or the booking's own when the advise has none (the
 * BB Report's rule). A draft advise is not on it, nor a cancelled one, nor a
 * cancelled booking. One row per booking: an advise covering several bookings
 * (CR-005) puts each of them on the list.
 *
 * Read-only, REPORT.MONTH_WISE_SHIPMENT (VIEW, EXPORT). Nothing is stored.
 */

export const monthWiseShipmentQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Choose a month.'),
});
export type MonthWiseShipmentQuery = z.infer<typeof monthWiseShipmentQuerySchema>;

/** Sea FCL, Sea LCL, Sea Consol Box, Sea with no loading type, or Air. */
export const SHIPMENT_MODES = ['SEA_FCL', 'SEA_LCL', 'SEA_CONSOL_BOX', 'SEA', 'AIR'] as const;
export type ShipmentMode = (typeof SHIPMENT_MODES)[number];

export const SHIPMENT_MODE_LABEL: Record<ShipmentMode, string> = {
  SEA_FCL: 'Sea FCL',
  SEA_LCL: 'Sea LCL',
  SEA_CONSOL_BOX: 'Sea Consol Box',
  SEA: 'Sea',
  AIR: 'Air',
};

export function shipmentModeOf(shipmentType: 'SEA' | 'AIR', loadingType: LoadingType | null): ShipmentMode {
  if (shipmentType === 'AIR') return 'AIR';
  if (loadingType === 'FCL') return 'SEA_FCL';
  if (loadingType === 'LCL') return 'SEA_LCL';
  if (loadingType === 'CONSOL_BOX') return 'SEA_CONSOL_BOX';
  return 'SEA';
}

/** A count of containers of one size, as "2 × 40HC". */
export interface ContainerCountDto {
  sizeCode: string;
  count: number;
}

/** One booking on a sent advise. Weights and volumes are strings (§4 rule 6). */
export interface MonthWiseShipmentRowDto {
  shipmentId: string;
  bookingNo: string;
  adviseNo: string;
  /** YYYY-MM-DD, in the workspace's time zone: the day the row is counted by. */
  etd: string;
  eta: string | null;
  customerName: string;
  mode: ShipmentMode;
  movementType: MovementType;
  pol: string;
  pod: string;
  carrier: string;
  /** "MAERSK SELETAR / 012W" on sea, the first flight number on air. */
  vesselOrFlight: string | null;
  /** HBL on sea, HAWB on air: our own house bill number on the advise. */
  hblNo: string;
  mblNo: string | null;
  /**
   * The containers the booking's cargo was loaded in, by size. FCL only: an
   * LCL or Consol Box booking shares its container, so it is not counted.
   */
  containers: ContainerCountDto[];
  cartons: number;
  grossWeightKg: string | null;
  volumeCbm: string | null;
  chargeableWeightKg: string | null;
}

export interface MonthWiseShipmentTotalsDto {
  shipments: number;
  byMode: { mode: ShipmentMode; count: number }[];
  byMovement: { movementType: MovementType; count: number }[];
  /** FCL containers, each counted once even when two bookings share one. */
  containers: ContainerCountDto[];
  teu: string;
  cartons: number;
  grossWeightKg: string;
  volumeCbm: string;
  chargeableWeightKg: string;
}

export interface MonthWiseShipmentDto {
  month: string;
  /** First and last day of the month. */
  from: string;
  to: string;
  /** In ETD order, then booking number. */
  rows: MonthWiseShipmentRowDto[];
  totals: MonthWiseShipmentTotalsDto;
  /**
   * Bookings with a sent advise but no ETD on the advise or the booking: they
   * fall in no month, so they are named here rather than lost.
   */
  withoutEtd: string[];
}
