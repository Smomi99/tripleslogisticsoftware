import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { SearchGroup, SearchGroupDto, UniversalSearchDto } from '@ff/shared';

/**
 * Universal search, through HTTP (CLAUDE.md §7A rule 4).
 *
 * Both workspaces hold the very same HBL, MBL, container and carrier booking
 * numbers and a customer of the same name, so a search that crossed the tenant
 * boundary would come back with two hits instead of one. Each also has a
 * salesperson without VIEW_ALL, who must find only their own inquiry.
 */

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUG_A = 'search-alpha';
const SLUG_B = 'search-beta';
const YEAR = new Date().getUTCFullYear();

/** The same in both workspaces, on purpose. */
const HBL = 'SRCHHBL0001';
const MBL = 'SRCHMBL0777';
const HAWB = 'SRCHAWB0042';
const CONTAINER = 'SRCU7654321';
const CARRIER_BOOKING = 'SRCHCBK55';
const IMPORT_HBL = 'SRCHIGM0909';
const NAME = 'Zephyrknit';

interface World {
  slug: string;
  tag: string;
  bookingCode: string;
  airBookingCode: string;
  importBookingCode: string;
  ownInquiry: string;
  colleagueInquiry: string;
  rateCode: string;
  tokens: { super: string; customersOnly: string; salesOwn: string; nothing: string };
}

let A: World;
let B: World;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  for (const table of [
    'audit_log',
    'debit_invoice',
    'clp_booking',
    'clp',
    'shipment_schedule',
    'shipment_advise_booking',
    'shipment_advise',
    'igm_update',
    'shipment',
    'quotation',
    'inquiry',
    'freight_rate',
    'customer',
    'agent',
    'vendor',
    'carrier',
    'port',
    'industry_sector',
    'user',
    'employee',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRaw`DELETE FROM tenant WHERE slug IN (${SLUG_A}, ${SLUG_B})`;
}

async function makeWorld(name: string, slug: string, tag: string): Promise<World> {
  const bdt = (await owner.currency.findFirstOrThrow({ where: { tenantId: null, currency: { startsWith: 'BDT' } } })).id;
  const { id: tenantId } = await owner.tenant.create({
    data: { name, slug, country: 'Bangladesh', currencyId: bdt },
    select: { id: true },
  });

  const employee = async (code: string, person: string) =>
    (await owner.employee.create({ data: { tenantId, code: `EMP-${tag}${code}`, name: person, country: 'Bangladesh' }, select: { id: true } })).id;
  const own = await employee('1', `Own ${tag}`);
  const colleague = await employee('2', `Colleague ${tag}`);

  const user = async (code: string, isSuperadmin: boolean, permissions: string[], employeeId?: bigint) => {
    const { id } = await owner.user.create({
      data: {
        tenantId,
        code,
        username: `${code.toLowerCase()}-${slug}`,
        email: `${code.toLowerCase()}@${slug}.test`,
        passwordHash: 'x',
        isSuperadmin,
        ...(employeeId === undefined ? {} : { employeeId }),
      },
      select: { id: true },
    });
    return { id, token: await signAccessToken({ sub: id.toString(), tenantId: tenantId.toString(), isSuperadmin, permissions, tokenVersion: 0 }) };
  };
  const superUser = await user(`USR-S${tag}`, true, []);

  const sector = await owner.industrySector.create({ data: { tenantId, code: `ISC-${tag}`, name: `Garments ${tag}` }, select: { id: true } });
  const customer = await owner.customer.create({
    data: { tenantId, code: `CUS-${tag}`, name: `${NAME} ${tag}`, country: 'Bangladesh', customerType: 'EXPORTER', businessArea: 'BOTH', industrySectorId: sector.id },
    select: { id: true },
  });
  const port = async (code: string, country: string, type: 'SEAPORT' | 'AIRPORT' = 'SEAPORT') =>
    (
      await owner.port.create({
        data: { tenantId, code: `PL-${tag}${code}`, name: `${code} ${tag}`, portCode: `${tag}${code}`, country, type },
        select: { id: true },
      })
    ).id;
  const ctg = await port('CTG', 'Bangladesh');
  const ham = await port('HAM', 'Germany');
  const carrierType = await owner.carrierType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const carrier = await owner.carrier.create({
    data: { tenantId, code: `CAR-${tag}`, name: `${NAME} Line ${tag}`, typeId: carrierType.id },
    select: { id: true },
  });
  await owner.agent.create({ data: { tenantId, code: `AGT-${tag}`, name: `${NAME} Agency ${tag}`, country: 'Germany', agentType: 'GENERAL' } });
  const vendorType = await owner.vendorType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  await owner.vendor.create({ data: { tenantId, code: `VEN-${tag}`, name: `${NAME} Haulage ${tag}`, country: 'Bangladesh', vendorTypeId: vendorType.id } });
  const source = await owner.inquirySource.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });

  const inquiry = async (n: number, salesmanId: bigint) =>
    owner.inquiry.create({
      data: {
        tenantId,
        code: `INQ-${YEAR}-6${tag}0${n}`,
        seriesYear: YEAR,
        inquiryDate: new Date(),
        sourceId: source.id,
        shipmentType: 'SEA',
        customerId: customer.id,
        movementType: 'OUTBOUND',
        polId: ctg,
        podId: ham,
        status: 'OPEN',
        salesmanId,
      },
      select: { id: true, code: true },
    });
  const ownInquiry = await inquiry(1, own);
  const colleagueInquiry = await inquiry(2, colleague);

  const quotation = await owner.quotation.create({
    data: {
      tenantId,
      code: `QTN-${YEAR}-6${tag}01`,
      revisionNo: 1,
      seriesYear: YEAR,
      inquiryId: colleagueInquiry.id,
      quotationDate: new Date(),
      customerId: customer.id,
      shipmentType: 'SEA',
      movementType: 'OUTBOUND',
      polId: ctg,
      podId: ham,
      carrierId: carrier.id,
      localCurrencyId: bdt,
      conversionRate: '1',
      status: 'ACCEPTED',
    },
    select: { id: true },
  });

  let bookingNo = 0;
  const booking = async (shipmentType: 'SEA' | 'AIR') => {
    bookingNo += 1;
    return owner.shipment.create({
      data: {
        tenantId,
        code: `BKG-${YEAR}-6${tag}0${bookingNo}`,
        seriesYear: YEAR,
        quotationId: quotation.id,
        shipmentType,
        customerId: customer.id,
        carrierId: carrier.id,
        polId: ctg,
        podId: ham,
        status: 'BOOKING_RECEIVED',
      },
      select: { id: true, code: true },
    });
  };
  const sea = await booking('SEA');
  const air = await booking('AIR');
  const imported = await booking('SEA');

  let sa = 0;
  const advise = async (shipmentId: bigint, bill: { houseBlNo: string; mblNo?: string }) => {
    sa += 1;
    const made = await owner.shipmentAdvise.create({
      data: {
        tenantId,
        code: `SA-${YEAR}-6${tag}0${sa}`,
        seriesYear: YEAR,
        shipmentId,
        carrierId: carrier.id,
        transitType: 'DIRECT',
        polId: ctg,
        podId: ham,
        status: 'DRAFT',
        ...bill,
      },
      select: { id: true },
    });
    await owner.shipmentAdviseBooking.create({ data: { tenantId, adviseId: made.id, shipmentId } });
  };
  await advise(sea.id, { houseBlNo: HBL, mblNo: MBL });
  await advise(air.id, { houseBlNo: HAWB });

  await owner.shipmentSchedule.create({
    data: { tenantId, code: `SCH-${tag}1`, shipmentId: sea.id, carrierId: carrier.id, transitType: 'DIRECT', carrierBookingNo: CARRIER_BOOKING },
  });

  // A consolidated load plan: the container reaches its booking through clp_booking only.
  const size = (await owner.containerSize.findFirstOrThrow({ where: { tenantId: null, code: '20STD' } })).id;
  const clp = await owner.clp.create({
    data: { tenantId, code: `CLP-${YEAR}-6${tag}01`, seriesYear: YEAR, containerSizeId: size, carrierId: carrier.id, containerNo: CONTAINER },
    select: { id: true },
  });
  await owner.clpBooking.create({ data: { tenantId, clpId: clp.id, shipmentId: sea.id } });

  await owner.igmUpdate.create({ data: { tenantId, shipmentId: imported.id, hblNo: IMPORT_HBL } });

  await owner.debitInvoice.create({
    data: {
      tenantId,
      code: `DN-${YEAR}-6${tag}01`,
      seriesYear: YEAR,
      kind: 'FREIGHT',
      shipmentId: sea.id,
      quotationId: quotation.id,
      customerId: customer.id,
      invoiceDate: new Date(),
      currencyId: bdt,
      currencyCode: 'BDT',
      conversionRate: '1',
      totalAmount: '100',
      totalAmountBase: '100',
      costTotalBase: '50',
      status: 'ISSUED',
    },
  });

  const goodsType = await owner.goodsType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const rateCode = `RATE-SR${tag}1`;
  await owner.freightRate.create({
    data: {
      tenantId,
      code: rateCode,
      mode: 'SEA_FCL',
      polId: ctg,
      podId: ham,
      carrierId: carrier.id,
      goodsTypeId: goodsType.id,
      purchaseSourceType: 'CARRIER',
      purchaseCarrierId: carrier.id,
      currencyId: bdt,
      validFrom: new Date('2026-01-01'),
      validTo: new Date('2030-12-31'),
      status: 'PUBLISHED',
    },
  });

  return {
    slug,
    tag,
    bookingCode: sea.code,
    airBookingCode: air.code,
    importBookingCode: imported.code,
    ownInquiry: ownInquiry.code,
    colleagueInquiry: colleagueInquiry.code,
    rateCode,
    tokens: {
      super: superUser.token,
      customersOnly: (await user(`USR-C${tag}`, false, ['CRM.CUSTOMER.VIEW'])).token,
      salesOwn: (await user(`USR-O${tag}`, false, ['SALES.INQUIRY.VIEW'], own)).token,
      nothing: (await user(`USR-N${tag}`, false, ['SETTING.SEA_AIR_PORT.VIEW'])).token,
    },
  };
}

function get(world: World, token: string, q: string) {
  return request(app)
    .get('/api/tenant/search')
    .query({ q })
    .set('Authorization', `Bearer ${token}`)
    .set('X-Tenant-Slug', world.slug);
}

async function search(world: World, token: string, q: string): Promise<UniversalSearchDto> {
  const res = await get(world, token, q);
  expect(res.status).toBe(200);
  return (res.body as { data: UniversalSearchDto }).data;
}

const group = (data: UniversalSearchDto, name: SearchGroup): SearchGroupDto | undefined =>
  data.groups.find((g) => g.group === name);
const codes = (data: UniversalSearchDto, name: SearchGroup): string[] => group(data, name)?.hits.map((h) => h.code) ?? [];

beforeAll(async () => {
  await cleanup();
  A = await makeWorld('Search Alpha', SLUG_A, 'SA');
  B = await makeWorld('Search Beta', SLUG_B, 'SB');
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

describe('GET /search', () => {
  it("finds a booking by each of its documents' numbers, in this workspace only", async () => {
    for (const world of [A, B]) {
      const byHbl = await search(world, world.tokens.super, HBL);
      expect(codes(byHbl, 'BOOKING')).toEqual([world.bookingCode]);
      expect(group(byHbl, 'BOOKING')!.hits[0]!.matched).toEqual({ kind: 'HBL', value: HBL });

      const byMbl = await search(world, world.tokens.super, MBL.toLowerCase());
      expect(codes(byMbl, 'BOOKING')).toEqual([world.bookingCode]);
      expect(group(byMbl, 'BOOKING')!.hits[0]!.matched).toEqual({ kind: 'MBL', value: MBL });

      const byContainer = await search(world, world.tokens.super, CONTAINER);
      expect(codes(byContainer, 'BOOKING')).toEqual([world.bookingCode]);
      expect(group(byContainer, 'BOOKING')!.hits[0]!.matched).toEqual({ kind: 'CONTAINER', value: CONTAINER });

      const byCarrierBooking = await search(world, world.tokens.super, CARRIER_BOOKING);
      expect(group(byCarrierBooking, 'BOOKING')!.hits[0]!.matched).toEqual({ kind: 'CARRIER_BOOKING', value: CARRIER_BOOKING });

      // An air booking's house bill is a HAWB.
      const byHawb = await search(world, world.tokens.super, HAWB);
      expect(codes(byHawb, 'BOOKING')).toEqual([world.airBookingCode]);
      expect(group(byHawb, 'BOOKING')!.hits[0]!.matched).toEqual({ kind: 'HAWB', value: HAWB });

      // An import's HBL, typed on IGM Submission.
      const byIgm = await search(world, world.tokens.super, IMPORT_HBL);
      expect(codes(byIgm, 'BOOKING')).toEqual([world.importBookingCode]);
    }
  });

  it("never returns the other workspace's records", async () => {
    const a = await search(A, A.tokens.super, NAME);
    const text = JSON.stringify(a);
    expect(text).not.toContain(` ${B.tag}`);
    expect(text).not.toContain(`6${B.tag}0`);

    expect(codes(a, 'CUSTOMER')).toEqual([`CUS-${A.tag}`]);
    expect(codes(a, 'AGENT')).toEqual([`AGT-${A.tag}`]);
    expect(codes(a, 'VENDOR')).toEqual([`VEN-${A.tag}`]);
    expect(codes(a, 'CARRIER')).toEqual([`CAR-${A.tag}`]);
    expect(codes(a, 'BOOKING')).toHaveLength(3);
    expect(codes(a, 'INQUIRY').sort()).toEqual([A.ownInquiry, A.colleagueInquiry].sort());
    expect(codes(a, 'QUOTATION')).toEqual([`QTN-${YEAR}-6${A.tag}01`]);
    expect(codes(a, 'DEBIT_INVOICE')).toEqual([`DN-${YEAR}-6${A.tag}01`]);

    // B's own codes, typed in A, find nothing.
    const crossed = await search(A, A.tokens.super, B.bookingCode);
    expect(crossed.groups).toEqual([]);
    const rate = await search(A, A.tokens.super, B.rateCode);
    expect(rate.groups).toEqual([]);
  });

  it('finds a rate on its Price List', async () => {
    const found = await search(A, A.tokens.super, A.rateCode);
    const rates = group(found, 'RATE');
    expect(rates?.hits.map((h) => [h.code, h.mode])).toEqual([[A.rateCode, 'SEA_FCL']]);
  });

  it('searches only the lists a person may open', async () => {
    const found = await search(A, A.tokens.customersOnly, NAME);
    expect(found.groups.map((g) => g.group)).toEqual(['CUSTOMER']);
  });

  it("keeps a salesperson without VIEW_ALL to their own inquiries", async () => {
    const found = await search(A, A.tokens.salesOwn, NAME);
    expect(found.groups.map((g) => g.group)).toEqual(['INQUIRY']);
    expect(codes(found, 'INQUIRY')).toEqual([A.ownInquiry]);
  });

  it('refuses someone who may search no list, and a query too short to mean anything', async () => {
    expect((await get(A, A.tokens.nothing, NAME)).status).toBe(403);
    expect((await get(A, A.tokens.super, 'z')).status).toBe(400);
  });
});
