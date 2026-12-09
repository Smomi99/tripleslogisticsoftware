import {
  type ContainerCountDto,
  type MonthWiseShipmentDto,
  type MonthWiseShipmentRowDto,
  type MovementType,
  SHIPMENT_MODES,
  type ShipmentMode,
  MOVEMENT_TYPES,
  shipmentModeOf,
} from '@ff/shared';

import { Prisma } from '../generated/prisma/client';
import { dayIn, nextDay, startOfDayIn, tenantZoneOf } from './tenant-day';
import type { TenantDb } from './tenant-client';

/**
 * Report → Month-wise Shipment (packages/shared/src/month-wise-shipment.ts):
 * every live booking on a sent Shipment Advise, in the month of its ETD.
 *
 * The ETD is the sent advise's, read on the workspace's calendar, or the
 * booking's own when the advise has none — the rule the BB Report uses, so the
 * two count a shipment in the same month. Everything a row prints is the
 * advise's, which is what went to the customer: its ports, carrier, vessel or
 * flight, bill numbers, and the cartons, weights and containers of the PO grid
 * it froze when it was sent.
 */

const ZERO = new Prisma.Decimal(0);

/** A booking's live place on a sent advise (one live advise per booking, CR-005). */
const SENT_ADVISE = { releasedAt: null, deletedAt: null, advise: { status: 'SENT' as const, deletedAt: null } };

const LIVE_BOOKING = { deletedAt: null, status: { not: 'CANCELLED' as const } };

const ROW_SELECT = {
  id: true,
  code: true,
  shipmentType: true,
  loadingType: true,
  etd: true,
  customer: { select: { name: true } },
  quotation: { select: { movementType: true } },
  adviseBookings: {
    where: SENT_ADVISE,
    take: 1,
    select: {
      advise: {
        select: {
          code: true,
          etd: true,
          eta: true,
          houseBlNo: true,
          mblNo: true,
          voyageNo: true,
          firstFlightNo: true,
          carrier: { select: { name: true } },
          firstVessel: { select: { name: true } },
          pol: { select: { name: true } },
          pod: { select: { name: true } },
        },
      },
      lines: {
        where: { deletedAt: null },
        select: {
          ctnQty: true,
          grossWeightKg: true,
          volumeCbm: true,
          chargeableWtKg: true,
          clp: { select: { id: true, containerSize: { select: { code: true, teuFactor: true, sortOrder: true } } } },
        },
      },
    },
  },
} satisfies Prisma.ShipmentSelect;

type Row = Prisma.ShipmentGetPayload<{ select: typeof ROW_SELECT }>;

const pad = (n: number): string => String(n).padStart(2, '0');

/** "2026-02" → 1 and 28 February 2026. */
export function monthBounds(month: string): { from: string; to: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${pad(last)}` };
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

function sum(values: (Prisma.Decimal | null)[]): Prisma.Decimal | null {
  const present = values.filter((v): v is Prisma.Decimal => v !== null);
  return present.length === 0 ? null : present.reduce((a, b) => a.plus(b), ZERO);
}

interface Container {
  id: bigint;
  code: string;
  teu: Prisma.Decimal;
  sortOrder: number;
}

/** "2 × 40HC, 1 × 20FT", in the sizes' own order. */
function countBySize(containers: Iterable<Container>): ContainerCountDto[] {
  const bySize = new Map<string, { count: number; sortOrder: number }>();
  for (const c of containers) {
    const entry = bySize.get(c.code) ?? { count: 0, sortOrder: c.sortOrder };
    entry.count += 1;
    bySize.set(c.code, entry);
  }
  return [...bySize]
    .sort(([a, x], [b, y]) => x.sortOrder - y.sortOrder || a.localeCompare(b))
    .map(([sizeCode, { count }]) => ({ sizeCode, count }));
}

function lineOf(shipment: Row, dayOf: (d: Date) => string): { row: MonthWiseShipmentRowDto; containers: Container[] } {
  const link = shipment.adviseBookings[0]!;
  const { advise, lines } = link;
  const mode = shipmentModeOf(shipment.shipmentType, shipment.loadingType);

  // Only a full container is the booking's own to count.
  const containers = new Map<bigint, Container>();
  if (mode === 'SEA_FCL') {
    for (const line of lines) {
      if (line.clp === null) continue;
      const size = line.clp.containerSize;
      containers.set(line.clp.id, { id: line.clp.id, code: size.code, teu: size.teuFactor, sortOrder: size.sortOrder });
    }
  }

  const vessel = advise.firstVessel?.name ?? null;
  const voyage = advise.voyageNo?.trim() || null;
  const vesselOrFlight =
    shipment.shipmentType === 'AIR'
      ? advise.firstFlightNo?.trim() || null
      : [vessel, voyage].filter((v): v is string => v !== null).join(' / ') || null;

  const etd = advise.etd !== null ? dayOf(advise.etd) : shipment.etd !== null ? isoDay(shipment.etd) : '';
  const gross = sum(lines.map((l) => l.grossWeightKg));
  const volume = sum(lines.map((l) => l.volumeCbm));
  const chargeable = sum(lines.map((l) => l.chargeableWtKg));

  return {
    containers: [...containers.values()],
    row: {
      shipmentId: shipment.id.toString(),
      bookingNo: shipment.code,
      adviseNo: advise.code,
      etd,
      eta: advise.eta === null ? null : dayOf(advise.eta),
      customerName: shipment.customer.name,
      mode,
      movementType: shipment.quotation.movementType,
      pol: advise.pol.name,
      pod: advise.pod.name,
      carrier: advise.carrier.name,
      vesselOrFlight,
      hblNo: advise.houseBlNo,
      mblNo: advise.mblNo?.trim() || null,
      containers: countBySize(containers.values()),
      cartons: lines.reduce((n, l) => n + l.ctnQty, 0),
      grossWeightKg: gross?.toFixed(3) ?? null,
      volumeCbm: volume?.toFixed(4) ?? null,
      chargeableWeightKg: chargeable?.toFixed(3) ?? null,
    },
  };
}

export async function monthWiseShipment(
  db: TenantDb,
  tenantId: bigint,
  query: { month: string },
): Promise<MonthWiseShipmentDto> {
  const { from, to } = monthBounds(query.month);
  const zone = await tenantZoneOf(db, tenantId);
  const dayOf = dayIn(zone);

  // The advise's ETD is a moment, read on the workspace's calendar; the
  // booking's is a calendar day already.
  const stamp = { gte: startOfDayIn(from, zone), lt: startOfDayIn(nextDay(to), zone) };
  const day = { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) };
  const noAdviseEtd = { adviseBookings: { some: { ...SENT_ADVISE, advise: { ...SENT_ADVISE.advise, etd: null } } } };

  const [found, undated] = await Promise.all([
    db.shipment.findMany({
      where: {
        ...LIVE_BOOKING,
        OR: [
          { adviseBookings: { some: { ...SENT_ADVISE, advise: { ...SENT_ADVISE.advise, etd: stamp } } } },
          { ...noAdviseEtd, etd: day },
        ],
      },
      select: ROW_SELECT,
    }),
    db.shipment.findMany({
      where: { ...LIVE_BOOKING, ...noAdviseEtd, etd: null },
      orderBy: { code: 'asc' },
      select: { code: true },
    }),
  ]);

  const lines = found.map((s) => lineOf(s, dayOf));
  lines.sort((a, b) => a.row.etd.localeCompare(b.row.etd) || a.row.bookingNo.localeCompare(b.row.bookingNo));
  const rows = lines.map((l) => l.row);

  // A container two FCL bookings share is one container.
  const containers = new Map<bigint, Container>();
  for (const line of lines) for (const c of line.containers) containers.set(c.id, c);

  const count = <T extends string>(keys: readonly T[], of: (r: MonthWiseShipmentRowDto) => T) =>
    keys
      .map((key) => ({ key, count: rows.filter((r) => of(r) === key).length }))
      .filter((entry) => entry.count > 0);
  const total = (of: (r: MonthWiseShipmentRowDto) => string | null) =>
    rows.reduce((acc, r) => {
      const value = of(r);
      return value === null ? acc : acc.plus(value);
    }, ZERO);

  return {
    month: query.month,
    from,
    to,
    rows,
    totals: {
      shipments: rows.length,
      byMode: count<ShipmentMode>(SHIPMENT_MODES, (r) => r.mode).map(({ key, count: n }) => ({ mode: key, count: n })),
      byMovement: count<MovementType>(MOVEMENT_TYPES, (r) => r.movementType).map(({ key, count: n }) => ({
        movementType: key,
        count: n,
      })),
      containers: countBySize(containers.values()),
      teu: [...containers.values()].reduce((acc, c) => acc.plus(c.teu), ZERO).toFixed(2),
      cartons: rows.reduce((n, r) => n + r.cartons, 0),
      grossWeightKg: total((r) => r.grossWeightKg).toFixed(3),
      volumeCbm: total((r) => r.volumeCbm).toFixed(4),
      chargeableWeightKg: total((r) => r.chargeableWeightKg).toFixed(3),
    },
    withoutEtd: undated.map((s) => s.code),
  };
}
