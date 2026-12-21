import { Router } from 'express';

import {
  type ApiSuccess,
  freightRateListQuerySchema,
  RATE_MODES,
  type RateMode,
  SEARCH_GROUP_FEATURE,
  SEARCH_GROUPS,
  type SearchGroup,
  type SearchGroupDto,
  type SearchHitDto,
  type SearchMatchKind,
  UNIVERSAL_SEARCH_LIMIT,
  UNIVERSAL_SEARCH_PERMISSIONS,
  type UniversalSearchDto,
  universalSearchQuerySchema,
} from '@ff/shared';

import { Prisma } from '../generated/prisma/client';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { authenticate, type AuthContext } from '../middleware/authenticate';
import { requireAnyPermission } from '../middleware/require-permission';
import { PRICE_LIST_FEATURE_BY_MODE, priceListRows } from './freight-rate.route';
import { scopeClause as inquiryScope } from './inquiry.route';
import { scopeFor as quotationScope } from './quotation.route';
import { scopeFor as bookingScope } from './shipment.route';

/**
 * Universal search (packages/shared/src/search.ts): the top bar's one box.
 *
 * One request, one group per list, each searched only for someone who holds
 * that list's VIEW and with that list's own row scope — the same functions
 * the lists call — so a hit is always a record its list would show. A group
 * the person may not search is left out, never returned empty; someone who may
 * search none of them is refused (the box then offers the menu alone).
 *
 * Staff only: `authenticate` refuses an agent's or a customer's session.
 */

export const searchRouter: Router = Router();
searchRouter.use(authenticate);

const TAKE = UNIVERSAL_SEARCH_LIMIT + 1;

const holds = (auth: AuthContext, key: string): boolean => auth.isSuperadmin || auth.permissions.has(key);
const mayView = (auth: AuthContext, group: Exclude<SearchGroup, 'RATE'>): boolean =>
  holds(auth, `${SEARCH_GROUP_FEATURE[group]}.VIEW`);

const day = (date: Date | null): string | null => (date === null ? null : date.toISOString().slice(0, 10));
const lane = (pol: string | null | undefined, pod: string | null | undefined): string | null =>
  pol == null && pod == null ? null : `${pol ?? '—'} → ${pod ?? '—'}`;
const joined = (...parts: (string | null)[]): string | null => {
  const kept = parts.filter((part): part is string => part !== null && part !== '');
  return kept.length === 0 ? null : kept.join(' · ');
};

/** Holds the words, case aside. */
const has = (value: string | null | undefined, q: string): value is string =>
  value != null && value.toLowerCase().includes(q.toLowerCase());
const same = (value: string | null | undefined, q: string): boolean =>
  value != null && value.trim().toLowerCase() === q.toLowerCase();

/**
 * The group, with its exact matches first: "BK-2026-0012" typed in full is the
 * booking someone wants, ahead of the newer ones whose codes merely contain it.
 */
function groupOf(group: SearchGroup, found: SearchHitDto[]): SearchGroupDto {
  return { group, hits: found.slice(0, UNIVERSAL_SEARCH_LIMIT), more: found.length > UNIVERSAL_SEARCH_LIMIT };
}
function exactFirst(hits: SearchHitDto[], q: string): SearchHitDto[] {
  const exact = (hit: SearchHitDto) => same(hit.code, q) || same(hit.matched?.value, q) || same(hit.title, q);
  return [...hits.filter(exact), ...hits.filter((hit) => !exact(hit))];
}

// ---------------------------------------------------------------------------
// Shipments: the booking's own numbers, and the ones its documents carry.
// ---------------------------------------------------------------------------

const live = { deletedAt: null };

async function bookings(db: TenantDb, auth: AuthContext, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const billMatch: Prisma.ShipmentAdviseWhereInput = {
    ...live,
    OR: [{ houseBlNo: like }, { mblNo: like }, { agentHblNo: like }],
  };
  const billSelect = { houseBlNo: true, mblNo: true, agentHblNo: true } as const;
  const containerMatch: Prisma.ClpWhereInput = { ...live, containerNo: like };

  const rows = await db.shipment.findMany({
    where: {
      deletedAt: null,
      // The scope and the search are both an OR: each its own entry under AND,
      // as on the Booking List, or the search's OR would replace the scope's.
      AND: [
        await bookingScope(db, auth, 'ALL'),
        {
          OR: [
            { code: like },
            { quotation: { code: like } },
            { customer: { name: like } },
            { exporterName: like },
            // The bill: our HBL / HAWB, the carrier's MBL / MAWB, an import's agent HBL.
            { advises: { some: billMatch } },
            // An advise may cover several bookings (CR-005); each finds it.
            { adviseBookings: { some: { ...live, advise: billMatch } } },
            { schedules: { some: { ...live, carrierBookingNo: like } } },
            { clps: { some: containerMatch } },
            { clpBookings: { some: { ...live, clp: containerMatch } } },
            // An import's HBL, typed on IGM Submission.
            { igmUpdates: { some: { ...live, hblNo: like } } },
          ],
        },
      ],
    },
    orderBy: { id: 'desc' },
    take: TAKE,
    select: {
      id: true,
      code: true,
      status: true,
      shipmentType: true,
      etd: true,
      exporterName: true,
      customer: { select: { name: true } },
      pol: { select: { name: true } },
      pod: { select: { name: true } },
      quotation: { select: { code: true } },
      advises: { where: billMatch, select: billSelect, take: 1 },
      adviseBookings: { where: { ...live, advise: billMatch }, select: { advise: { select: billSelect } }, take: 1 },
      schedules: { where: { ...live, carrierBookingNo: like }, select: { carrierBookingNo: true }, take: 1 },
      clps: { where: containerMatch, select: { containerNo: true }, take: 1 },
      clpBookings: { where: { ...live, clp: containerMatch }, select: { clp: { select: { containerNo: true } } }, take: 1 },
      igmUpdates: { where: { ...live, hblNo: like }, select: { hblNo: true }, take: 1 },
    },
  });

  return rows.map((row) => {
    const air = row.shipmentType === 'AIR';
    const bill = row.advises[0] ?? row.adviseBookings[0]?.advise ?? null;
    const candidates: [SearchMatchKind, string | null | undefined][] = [
      [air ? 'HAWB' : 'HBL', bill?.houseBlNo],
      [air ? 'MAWB' : 'MBL', bill?.mblNo],
      ['AGENT_HBL', bill?.agentHblNo],
      ['HBL', row.igmUpdates[0]?.hblNo],
      ['CARRIER_BOOKING', row.schedules[0]?.carrierBookingNo],
      ['CONTAINER', row.clps[0]?.containerNo ?? row.clpBookings[0]?.clp.containerNo],
      ['QUOTATION', row.quotation.code],
    ];
    const other = has(row.code, q) ? undefined : candidates.find(([, value]) => has(value, q));
    return {
      id: row.id.toString(),
      code: row.code,
      title: row.customer.name,
      detail: joined(lane(row.pol.name, row.pod.name), row.etd === null ? null : `ETD ${day(row.etd)}`),
      matched: other === undefined ? null : { kind: other[0], value: other[1]! },
      status: row.status,
    };
  });
}

// ---------------------------------------------------------------------------
// Sales and invoicing
// ---------------------------------------------------------------------------

async function inquiries(db: TenantDb, auth: AuthContext, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const rows = await db.inquiry.findMany({
    where: {
      deletedAt: null,
      // Everyone's for someone who may see everyone's: the person searching
      // the whole workspace means it (the list itself opens on Mine).
      AND: [await inquiryScope(db, auth, 'ALL'), { OR: [{ code: like }, { customer: { name: like } }] }],
    },
    orderBy: { id: 'desc' },
    take: TAKE,
    select: {
      id: true,
      code: true,
      status: true,
      inquiryDate: true,
      customer: { select: { name: true } },
      pol: { select: { name: true } },
      pod: { select: { name: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id.toString(),
    code: row.code,
    title: row.customer.name,
    detail: joined(lane(row.pol?.name, row.pod?.name), day(row.inquiryDate)),
    matched: null,
    status: row.status,
  }));
}

async function quotations(db: TenantDb, auth: AuthContext, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const rows = await db.quotation.findMany({
    where: {
      deletedAt: null,
      AND: [
        await quotationScope(db, auth),
        { OR: [{ code: like }, { inquiry: { code: like } }, { customer: { name: like } }] },
      ],
    },
    orderBy: { id: 'desc' },
    take: TAKE,
    select: {
      id: true,
      code: true,
      status: true,
      quotationDate: true,
      customer: { select: { name: true } },
      pol: { select: { name: true } },
      pod: { select: { name: true } },
      inquiry: { select: { code: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id.toString(),
    code: row.code,
    title: row.customer.name,
    detail: joined(lane(row.pol?.name, row.pod?.name), day(row.quotationDate)),
    matched:
      !has(row.code, q) && has(row.inquiry?.code, q) ? { kind: 'INQUIRY', value: row.inquiry!.code } : null,
    status: row.status,
  }));
}

async function debitInvoices(db: TenantDb, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const rows = await db.debitInvoice.findMany({
    where: {
      deletedAt: null,
      OR: [
        { code: like },
        { customer: { name: like } },
        { shipment: { code: like } },
        { quotation: { code: like } },
      ],
    },
    orderBy: { id: 'desc' },
    take: TAKE,
    select: {
      id: true,
      code: true,
      status: true,
      invoiceDate: true,
      customer: { select: { name: true } },
      shipment: { select: { code: true } },
      quotation: { select: { code: true } },
    },
  });
  return rows.map((row) => {
    const other: [SearchMatchKind, string | undefined][] = [
      ['BOOKING', row.shipment?.code],
      ['QUOTATION', row.quotation?.code],
    ];
    const hit = has(row.code, q) ? undefined : other.find(([, value]) => has(value, q));
    return {
      id: row.id.toString(),
      code: row.code,
      title: row.customer.name,
      detail: joined(day(row.invoiceDate), hit === undefined ? (row.shipment?.code ?? null) : null),
      matched: hit === undefined ? null : { kind: hit[0], value: hit[1]! },
      status: row.status,
    };
  });
}

// ---------------------------------------------------------------------------
// The address book
// ---------------------------------------------------------------------------

async function customers(db: TenantDb, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const rows = await db.customer.findMany({
    where: { deletedAt: null, OR: [{ name: like }, { code: like }] },
    orderBy: { name: 'asc' },
    take: TAKE,
    select: { id: true, code: true, name: true, country: true, isActive: true },
  });
  return rows.map((row) => ({
    id: row.id.toString(),
    code: row.code,
    title: row.name,
    detail: row.country,
    matched: null,
    status: null,
    isActive: row.isActive,
  }));
}

async function agents(db: TenantDb, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const rows = await db.agent.findMany({
    where: { deletedAt: null, OR: [{ name: like }, { shortName: like }, { code: like }] },
    orderBy: { name: 'asc' },
    take: TAKE,
    select: { id: true, code: true, name: true, country: true, isActive: true },
  });
  return rows.map((row) => ({
    id: row.id.toString(),
    code: row.code,
    title: row.name,
    detail: row.country,
    matched: null,
    status: null,
    isActive: row.isActive,
  }));
}

async function vendors(db: TenantDb, q: string): Promise<SearchHitDto[]> {
  const like = { contains: q, mode: 'insensitive' as const };
  const rows = await db.vendor.findMany({
    where: { deletedAt: null, OR: [{ name: like }, { shortName: like }, { code: like }] },
    orderBy: { name: 'asc' },
    take: TAKE,
    select: { id: true, code: true, name: true, country: true, isActive: true },
  });
  return rows.map((row) => ({
    id: row.id.toString(),
    code: row.code,
    title: row.name,
    detail: row.country,
    matched: null,
    status: null,
    isActive: row.isActive,
  }));
}

/**
 * Carriers, as the Carrier list reads them: the workspace's own and the shared
 * ones (§7A rule 7), less a shared one it has replaced (CR-003), active as the
 * workspace's override says.
 */
async function carriers(db: TenantDb, auth: AuthContext, q: string): Promise<SearchHitDto[]> {
  const needle = `%${q}%`;
  const rows = await db.$queryRaw<
    { id: bigint; code: string; name: string; type_name: string; effective_is_active: boolean }[]
  >`
    SELECT c.id, c.code, c.name, t.name AS type_name,
           (c.is_active AND COALESCE(o.is_active, true)) AS effective_is_active
    FROM carrier c
    JOIN carrier_type t ON t.id = c.type_id
    LEFT JOIN tenant_master_override o
      ON o.table_name = 'carrier' AND o.record_id = c.id AND o.tenant_id = ${auth.tenantId}
    WHERE c.deleted_at IS NULL
      AND o.replaced_by IS NULL
      AND (c.tenant_id IS NULL OR c.tenant_id = ${auth.tenantId})
      AND (c.name ILIKE ${needle} OR c.code ILIKE ${needle} OR c.short_name ILIKE ${needle})
    ORDER BY c.name ASC
    LIMIT ${TAKE}
  `;
  return rows.map((row) => ({
    id: row.id.toString(),
    code: row.code,
    title: row.name,
    detail: row.type_name,
    matched: null,
    status: null,
    isActive: row.effective_is_active,
  }));
}

// ---------------------------------------------------------------------------
// Rates: each Price List the person may open, the way it reads (sell side,
// published, ended ones included — a rate looked up by its code is wanted
// whatever its validity).
// ---------------------------------------------------------------------------

async function rates(auth: AuthContext, q: string): Promise<SearchHitDto[] | null> {
  const modes = RATE_MODES.filter((mode) => holds(auth, `${PRICE_LIST_FEATURE_BY_MODE[mode]}.VIEW`));
  if (modes.length === 0) return null;
  const perMode = await Promise.all(
    modes.map(async (mode: RateMode) => {
      const query = freightRateListQuerySchema.parse({
        mode,
        search: q,
        includeExpired: 'true',
        page: '1',
        limit: String(TAKE),
      });
      const { rates: found } = await priceListRows(auth, query, TAKE);
      return found.map(
        (rate): SearchHitDto => ({
          id: rate.id,
          code: rate.code,
          title: rate.carrierName,
          detail: joined(lane(rate.polName, rate.podName), `Valid to ${rate.validTo}`),
          matched: null,
          status: rate.isExpired ? 'EXPIRED' : rate.status,
          mode,
        }),
      );
    }),
  );
  return perMode.flat();
}

// ---------------------------------------------------------------------------

searchRouter.get('/', requireAnyPermission(...UNIVERSAL_SEARCH_PERMISSIONS), async (req, res) => {
  const auth = req.auth!;
  const { q } = universalSearchQuerySchema.parse(req.query);

  const [records, rateHits] = await Promise.all([
    withTenant(auth.tenantId, async (db) => {
      const found = new Map<SearchGroup, SearchHitDto[]>();
      if (mayView(auth, 'BOOKING')) found.set('BOOKING', await bookings(db, auth, q));
      if (mayView(auth, 'INQUIRY')) found.set('INQUIRY', await inquiries(db, auth, q));
      if (mayView(auth, 'QUOTATION')) found.set('QUOTATION', await quotations(db, auth, q));
      if (mayView(auth, 'DEBIT_INVOICE')) found.set('DEBIT_INVOICE', await debitInvoices(db, q));
      if (mayView(auth, 'CUSTOMER')) found.set('CUSTOMER', await customers(db, q));
      if (mayView(auth, 'AGENT')) found.set('AGENT', await agents(db, q));
      if (mayView(auth, 'CARRIER')) found.set('CARRIER', await carriers(db, auth, q));
      if (mayView(auth, 'VENDOR')) found.set('VENDOR', await vendors(db, q));
      return found;
    }),
    rates(auth, q),
  ]);
  if (rateHits !== null) records.set('RATE', rateHits);

  const groups = SEARCH_GROUPS.flatMap((group) => {
    const hits = records.get(group);
    if (hits === undefined || hits.length === 0) return [];
    // Rates come from up to three lists, so "more" is any of them having more.
    return [groupOf(group, exactFirst(hits, q))];
  });

  const payload: ApiSuccess<UniversalSearchDto> = { success: true, data: { query: q, groups } };
  res.json(payload);
});
