import { PrismaPg } from '@prisma/adapter-pg';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Report → Month-wise Shipment, through HTTP, for November 2026 in a Dhaka
 * workspace (UTC+6). Every booking below is placed by hand, so each assertion
 * is about the fixtures, not a copy of the code:
 *
 *   on it   FCL pair on one sent advise (CR-005), ETD 5 Nov: one in two
 *           containers (20STD, 40HC), the other in the same 40HC
 *           LCL, ETD 20 Nov, in a shared box: no container of its own
 *           Air inbound, ETD 10 Nov, chargeable 250 kg, flight EK 585
 *           ETD 31 Oct 19:00 UTC, which is 1 Nov in Dhaka
 *           no ETD on the advise: the booking's, 15 Nov
 *   not     ETD 30 Nov 18:30 UTC, which is 1 Dec in Dhaka
 *           a draft advise, a cancelled advise, a cancelled booking
 *           a sent advise with no ETD anywhere: named, in no month
 *
 * Two workspaces: B has a November shipment of its own, which A must never see
 * (CLAUDE.md §7A rule 4).
 */

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUG_A = 'mws-alpha';
const SLUG_B = 'mws-beta';
const at = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NOVEMBER = '?month=2026-11';

interface World {
  slug: string;
  superToken: string;
  viewToken: string;
  bareToken: string;
  /** Booking number by fixture name. */
  bk: Record<string, string>;
}
let A: World;
let B: World;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  for (const table of [
    'shipment_advise_line',
    'shipment_advise_booking',
    'shipment_advise',
    'clp',
    'shipment_cargo_line',
    'shipment_po',
    'shipment',
    'quotation',
    'inquiry',
    'customer',
    'vessel',
    'carrier',
    'port',
    'industry_sector',
    'user',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRaw`DELETE FROM tenant WHERE slug IN (${SLUG_A}, ${SLUG_B})`;
}

async function makeWorld(name: string, slug: string, tag: string, full: boolean): Promise<World> {
  const bdt = (await owner.currency.findFirstOrThrow({ where: { tenantId: null, currency: { startsWith: 'BDT' } } })).id;
  const size = async (code: string) =>
    (await owner.containerSize.findFirstOrThrow({ where: { tenantId: null, code, deletedAt: null }, select: { id: true } })).id;
  const size20 = await size('20STD');
  const size40hc = await size('40HC');

  const { id: tenantId } = await owner.tenant.create({
    data: { name, slug, country: 'Bangladesh', timezone: 'Asia/Dhaka', currencyId: bdt },
    select: { id: true },
  });
  const user = async (code: string, isSuperadmin: boolean, permissions: string[]) => {
    const { id } = await owner.user.create({
      data: { tenantId, code, username: `${code.toLowerCase()}-${slug}`, email: `${code.toLowerCase()}@${slug}.test`, passwordHash: 'x', isSuperadmin },
      select: { id: true },
    });
    return signAccessToken({ sub: id.toString(), tenantId: tenantId.toString(), isSuperadmin, permissions, tokenVersion: 0 });
  };
  const canceller = await owner.user.create({
    data: { tenantId, code: `USR-C${tag}`, username: `usr-c${tag.toLowerCase()}-${slug}`, email: `c@${slug}.test`, passwordHash: 'x' },
    select: { id: true },
  });

  const sector = await owner.industrySector.create({ data: { tenantId, code: `ISC-${tag}`, name: `Garments ${tag}` }, select: { id: true } });
  const customer = await owner.customer.create({
    data: {
      tenantId, code: `CUS-${tag}`, name: `ABC Ltd ${tag}`, country: 'Bangladesh',
      customerType: 'EXPORTER', businessArea: 'BOTH', industrySectorId: sector.id,
    },
    select: { id: true },
  });
  const port = async (code: string, portName: string, country: string, type: 'SEAPORT' | 'AIRPORT' = 'SEAPORT') =>
    (
      await owner.port.create({
        data: { tenantId, code: `PL-${tag}${code}`, name: portName, portCode: `${tag}${code}`, country, type },
        select: { id: true },
      })
    ).id;
  const ctg = await port('CTG', `CHATTOGRAM ${tag}`, 'Bangladesh');
  const ham = await port('HAM', `HAMBURG ${tag}`, 'Germany');
  const fra = await port('FRA', `FRANKFURT ${tag}`, 'Germany', 'AIRPORT');
  const dac = await port('DAC', `DHAKA ${tag}`, 'Bangladesh', 'AIRPORT');
  const carrierType = await owner.carrierType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const carrier = await owner.carrier.create({ data: { tenantId, code: `CAR-${tag}`, name: `Ocean Line ${tag}`, typeId: carrierType.id }, select: { id: true } });
  const vessel = await owner.vessel.create({ data: { tenantId, code: `VSL-${tag}`, name: `MV STAR ${tag}`, carrierId: carrier.id }, select: { id: true } });

  const source = await owner.inquirySource.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  let q = 0;
  const quotation = async (shipmentType: 'SEA' | 'AIR', movementType: 'OUTBOUND' | 'INBOUND', polId: bigint, podId: bigint) => {
    q += 1;
    const inquiry = await owner.inquiry.create({
      data: {
        tenantId, code: `INQ-2026-8${tag}0${q}`, seriesYear: 2026, inquiryDate: at('2026-10-01'), sourceId: source.id,
        shipmentType, customerId: customer.id, movementType, polId, podId,
      },
      select: { id: true },
    });
    return (
      await owner.quotation.create({
        data: {
          tenantId, code: `QTN-2026-8${tag}0${q}`, seriesYear: 2026, inquiryId: inquiry.id, quotationDate: at('2026-10-02'),
          customerId: customer.id, shipmentType, movementType, polId, podId, carrierId: carrier.id,
          localCurrencyId: bdt, conversionRate: '1', status: 'ACCEPTED',
        },
        select: { id: true },
      })
    ).id;
  };
  const seaOut = await quotation('SEA', 'OUTBOUND', ctg, ham);
  const airIn = await quotation('AIR', 'INBOUND', fra, dac);

  const bk: Record<string, string> = {};
  let n = 0;
  const booking = async (
    key: string,
    opts: { air?: boolean; loadingType?: 'FCL' | 'LCL'; etd?: string; cancelled?: boolean } = {},
  ) => {
    n += 1;
    const air = opts.air === true;
    const code = `BKG-2026-8${tag}${String(n).padStart(2, '0')}`;
    bk[key] = code;
    return owner.shipment.create({
      data: {
        tenantId, code, seriesYear: 2026, quotationId: air ? airIn : seaOut, shipmentType: air ? 'AIR' : 'SEA',
        customerId: customer.id, carrierId: carrier.id, polId: air ? fra : ctg, podId: air ? dac : ham,
        loadingType: air ? null : (opts.loadingType ?? 'FCL'), status: opts.cancelled === true ? 'CANCELLED' : 'ADVISED',
        etd: opts.etd === undefined ? null : at(opts.etd),
        ...(opts.cancelled === true ? { cancelledAt: new Date(), cancelledBy: canceller.id, cancelReason: 'Test' } : {}),
      },
      select: { id: true, code: true },
    });
  };

  let c = 0;
  const container = async (shipmentId: bigint, sizeId: bigint) => {
    c += 1;
    return (
      await owner.clp.create({
        data: {
          tenantId, code: `CLP-2026-8${tag}${String(c).padStart(2, '0')}`, seriesYear: 2026, clpSeq: c, shipmentId,
          containerSizeId: sizeId, carrierId: carrier.id,
        },
        select: { id: true },
      })
    ).id;
  };

  let sa = 0;
  /** One advise over `bookings`, each with its own cargo; sent unless told otherwise. */
  const advise = async (
    bookings: { id: bigint; cargo: { ctn: number; kg: string; cbm: string; chargeable?: string; clpId?: bigint }[] }[],
    opts: { etd?: string; status?: 'DRAFT' | 'SENT' | 'CANCELLED'; air?: boolean } = {},
  ) => {
    sa += 1;
    const air = opts.air === true;
    const made = await owner.shipmentAdvise.create({
      data: {
        tenantId, code: `SA-2026-8${tag}${String(sa).padStart(2, '0')}`, seriesYear: 2026, shipmentId: bookings[0]!.id,
        carrierId: carrier.id, transitType: 'DIRECT', polId: air ? fra : ctg, podId: air ? dac : ham,
        houseBlNo: `TSLHBL${tag}${String(sa).padStart(3, '0')}`, mblNo: `MBL${tag}${sa}`, status: 'DRAFT',
        ...(air ? { firstFlightNo: 'EK 585' } : { firstVesselId: vessel.id, voyageNo: '012W' }),
        etd: opts.etd === undefined ? null : new Date(opts.etd),
      },
      select: { id: true },
    });
    for (const b of bookings) {
      await owner.shipmentAdviseBooking.create({ data: { tenantId, adviseId: made.id, shipmentId: b.id } });
      for (const [i, cargo] of b.cargo.entries()) {
        const po = await owner.shipmentPo.create({ data: { tenantId, shipmentId: b.id, poNo: `PO-${tag}${sa}-${i}` }, select: { id: true } });
        const line = await owner.shipmentCargoLine.create({
          data: { tenantId, shipmentId: b.id, shipmentPoId: po.id, itemCode: `IT-${i}`, ctnQty: cargo.ctn },
          select: { id: true },
        });
        await owner.shipmentAdviseLine.create({
          data: {
            tenantId, adviseId: made.id, shipmentId: b.id, shipmentPoId: po.id, shipmentCargoLineId: line.id,
            clpId: cargo.clpId ?? null, poNo: `PO-${tag}${sa}-${i}`, itemCode: `IT-${i}`, ctnQty: cargo.ctn,
            grossWeightKg: cargo.kg, volumeCbm: cargo.cbm, chargeableWtKg: cargo.chargeable ?? null,
          },
        });
      }
    }
    const status = opts.status ?? 'SENT';
    if (status === 'SENT') {
      await owner.shipmentAdvise.update({ where: { id: made.id }, data: { status: 'SENT', sentAt: new Date() } });
    } else if (status === 'CANCELLED') {
      await owner.shipmentAdvise.update({ where: { id: made.id }, data: { status: 'SENT', sentAt: new Date() } });
      await owner.shipmentAdvise.update({
        where: { id: made.id },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: canceller.id, cancelReason: 'Test' },
      });
    }
  };

  if (!full) {
    // B's one shipment, in November too.
    const own = await booking('own');
    await advise([{ id: own.id, cargo: [{ ctn: 1, kg: '1', cbm: '1' }] }], { etd: '2026-11-12T04:00:00.000Z' });
  } else {
    const fcl1 = await booking('fcl1');
    const fcl2 = await booking('fcl2');
    const box20 = await container(fcl1.id, size20);
    const box40 = await container(fcl1.id, size40hc);
    await advise(
      [
        {
          id: fcl1.id,
          cargo: [
            { ctn: 10, kg: '1000.5', cbm: '5', clpId: box20 },
            { ctn: 5, kg: '500', cbm: '2.5', clpId: box40 },
          ],
        },
        { id: fcl2.id, cargo: [{ ctn: 4, kg: '400', cbm: '2', clpId: box40 }] },
      ],
      { etd: '2026-11-05T00:00:00.000Z' },
    );

    const lcl = await booking('lcl', { loadingType: 'LCL' });
    const shared = await container(lcl.id, size40hc);
    await advise([{ id: lcl.id, cargo: [{ ctn: 3, kg: '30', cbm: '0.75', clpId: shared }] }], { etd: '2026-11-20T04:00:00.000Z' });

    const air = await booking('air', { air: true });
    await advise([{ id: air.id, cargo: [{ ctn: 2, kg: '200', cbm: '1.2', chargeable: '250' }] }], {
      etd: '2026-11-10T09:30:00.000Z',
      air: true,
    });

    // 31 Oct 19:00 UTC is 1 Nov in Dhaka.
    const first = await booking('firstOfMonth');
    await advise([{ id: first.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }], { etd: '2026-10-31T19:00:00.000Z' });
    // No ETD on the advise: the booking's.
    const bookingEtd = await booking('bookingEtd', { etd: '2026-11-15' });
    await advise([{ id: bookingEtd.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }]);

    // Not November.
    const december = await booking('december');
    await advise([{ id: december.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }], { etd: '2026-11-30T18:30:00.000Z' });
    const draft = await booking('draft');
    await advise([{ id: draft.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }], { etd: '2026-11-06T04:00:00.000Z', status: 'DRAFT' });
    const cancelledAdvise = await booking('cancelledAdvise');
    await advise([{ id: cancelledAdvise.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }], {
      etd: '2026-11-07T04:00:00.000Z',
      status: 'CANCELLED',
    });
    const cancelledBooking = await booking('cancelledBooking', { cancelled: true });
    await advise([{ id: cancelledBooking.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }], { etd: '2026-11-08T04:00:00.000Z' });
    const undated = await booking('undated');
    await advise([{ id: undated.id, cargo: [{ ctn: 1, kg: '10', cbm: '0.1' }] }]);
  }

  return {
    slug,
    superToken: await user(`USR-S${tag}`, true, []),
    viewToken: await user(`USR-V${tag}`, false, ['REPORT.MONTH_WISE_SHIPMENT.VIEW']),
    bareToken: await user(`USR-N${tag}`, false, ['REPORT.BB_REPORT.VIEW']),
    bk,
  };
}

function api(token: string, slug: string) {
  return (path: string) =>
    request(app)
      .get(`/api/tenant/report/month-wise-shipment${path}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', slug);
}

beforeAll(async () => {
  await cleanup();
  A = await makeWorld('MWS Alpha', SLUG_A, 'MA', true);
  B = await makeWorld('MWS Beta', SLUG_B, 'MB', false);
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

describe('Month-wise Shipment', () => {
  it('lists every booking on a sent advise whose ETD is in the month, in ETD order', async () => {
    const res = await api(A.viewToken, A.slug)(NOVEMBER);
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    const { rows } = res.body.data as { rows: { bookingNo: string; etd: string }[] };
    expect(rows.map((r) => [r.bookingNo, r.etd])).toEqual([
      [A.bk['firstOfMonth'], '2026-11-01'],
      [A.bk['fcl1'], '2026-11-05'],
      [A.bk['fcl2'], '2026-11-05'],
      [A.bk['air'], '2026-11-10'],
      [A.bk['bookingEtd'], '2026-11-15'],
      [A.bk['lcl'], '2026-11-20'],
    ]);
    expect(res.body.data).toMatchObject({ month: '2026-11', from: '2026-11-01', to: '2026-11-30' });
  });

  it('prints what the advise says, with the booking’s own containers', async () => {
    const res = await api(A.viewToken, A.slug)(NOVEMBER);
    const byNo = new Map((res.body.data.rows as { bookingNo: string }[]).map((r) => [r.bookingNo, r]));
    expect(byNo.get(A.bk['fcl1']!)).toMatchObject({
      mode: 'SEA_FCL',
      movementType: 'OUTBOUND',
      customerName: 'ABC Ltd MA',
      pol: 'CHATTOGRAM MA',
      pod: 'HAMBURG MA',
      carrier: 'Ocean Line MA',
      vesselOrFlight: 'MV STAR MA / 012W',
      hblNo: 'TSLHBLMA001',
      mblNo: 'MBLMA1',
      containers: [
        { sizeCode: '20STD', count: 1 },
        { sizeCode: '40HC', count: 1 },
      ],
      cartons: 15,
      grossWeightKg: '1500.500',
      volumeCbm: '7.5000',
      chargeableWeightKg: null,
    });
    expect(byNo.get(A.bk['fcl2']!)).toMatchObject({ hblNo: 'TSLHBLMA001', containers: [{ sizeCode: '40HC', count: 1 }], cartons: 4 });
    // An LCL booking shares its box: not its container to count.
    expect(byNo.get(A.bk['lcl']!)).toMatchObject({ mode: 'SEA_LCL', containers: [], cartons: 3 });
    expect(byNo.get(A.bk['air']!)).toMatchObject({
      mode: 'AIR',
      movementType: 'INBOUND',
      vesselOrFlight: 'EK 585',
      chargeableWeightKg: '250.000',
    });
  });

  it('adds up the month, counting a shared container once', async () => {
    const res = await api(A.viewToken, A.slug)(NOVEMBER);
    expect(res.body.data.totals).toEqual({
      shipments: 6,
      byMode: [
        { mode: 'SEA_FCL', count: 4 },
        { mode: 'SEA_LCL', count: 1 },
        { mode: 'AIR', count: 1 },
      ],
      byMovement: [
        { movementType: 'INBOUND', count: 1 },
        { movementType: 'OUTBOUND', count: 5 },
      ],
      containers: [
        { sizeCode: '20STD', count: 1 },
        { sizeCode: '40HC', count: 1 },
      ],
      teu: '3.00',
      cartons: 15 + 4 + 3 + 2 + 1 + 1,
      grossWeightKg: '2150.500',
      volumeCbm: '11.6500',
      chargeableWeightKg: '250.000',
    });
  });

  it('names a sent booking with no ETD anywhere, rather than losing it', async () => {
    const res = await api(A.viewToken, A.slug)(NOVEMBER);
    expect(res.body.data.withoutEtd).toEqual([A.bk['undated']]);
  });

  it('puts the 1 December (Dhaka) ETD in December', async () => {
    const res = await api(A.viewToken, A.slug)('?month=2026-12');
    expect(res.status).toBe(200);
    expect((res.body.data.rows as { bookingNo: string }[]).map((r) => r.bookingNo)).toEqual([A.bk['december']]);
  });

  it('never shows another workspace’s shipments', async () => {
    const a = await api(A.superToken, A.slug)(NOVEMBER);
    const codes = (a.body.data.rows as { bookingNo: string }[]).map((r) => r.bookingNo);
    expect(codes.some((code) => code.includes('MB'))).toBe(false);

    const b = await api(B.viewToken, B.slug)(NOVEMBER);
    expect(b.status).toBe(200);
    expect((b.body.data.rows as { bookingNo: string }[]).map((r) => r.bookingNo)).toEqual([B.bk['own']]);
    expect(b.body.data.withoutEtd).toEqual([]);
  });

  it('needs its own permission, and EXPORT to download', async () => {
    expect((await api(A.bareToken, A.slug)(NOVEMBER)).status).toBe(403);
    expect((await api(A.viewToken, A.slug)(`/export${NOVEMBER}`)).status).toBe(403);
    expect((await api(A.viewToken, A.slug)('?month=2026-13')).status).toBe(400);
  });

  it('exports the same rows as a workbook', async () => {
    const res = await api(A.superToken, A.slug)(`/export${NOVEMBER}`)
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('month-wise-shipment-2026-11.xlsx');
    const book = new ExcelJS.Workbook();
    const bytes = res.body as Buffer;
    await book.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const sheet = book.getWorksheet('Month-wise Shipment')!;
    const bookingNos: string[] = [];
    sheet.eachRow((row) => {
      const value = row.getCell(3).value;
      if (typeof value === 'string' && value.startsWith('BKG-')) bookingNos.push(value);
    });
    expect(bookingNos).toEqual([
      A.bk['firstOfMonth'],
      A.bk['fcl1'],
      A.bk['fcl2'],
      A.bk['air'],
      A.bk['bookingEtd'],
      A.bk['lcl'],
    ]);
  });
});
