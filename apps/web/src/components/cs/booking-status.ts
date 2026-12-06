import type { ShipmentStatus } from '@ff/shared';

import type { StatusTone } from '@/components/ui/status';

/** A booking's status pill, wherever a booking is listed. */
export const BOOKING_STATUS_TONE: Record<ShipmentStatus, StatusTone> = {
  BOOKING_RECEIVED: 'pending',
  VESSEL_PROPOSED: 'pending',
  APPROVED_FOR_SHIPMENT: 'active',
  REJECTED: 'overdue',
  SO_ISSUED: 'active',
  SO_SKIPPED: 'active',
  PART_RECEIVED: 'pending',
  CARGO_RECEIVED: 'active',
  ADVISED: 'active',
  BL_DRAFTED: 'active',
  BL_ISSUED: 'active',
  BL_SKIPPED: 'active',
  SHORT_CLOSED: 'inactive',
  CANCELLED: 'overdue',
};
