import { inflateSync } from 'node:zlib';

import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app';
import { env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';
import {
  DEFAULT_QUOTATION_NOTES,
  isoCurrency,
  type QuotationLineDto,
  quotationNotes,
} from '@ff/shared';

import { signAccessToken } from '../lib/jwt';
import { extractPdfText } from '../lib/pdf-text';

/**
 * §6.5 and §6.7 — the quotation.
 *
 * The arithmetic is checked against the client's own sample sheet, because it
 * is the one thing on this screen a customer will hold us to: 2 x 5252 =
 * 10,504, and 10,504 x 129 = 1,355,016. Those numbers are theirs, not mine.
 *
 * The other property worth this much care is the revision rule. Editing a sent
 * quotation must not edit it — a customer holding revision 1 has to still be
 * able to find what they were sent.
 */

vi.mock('../lib/mailer', () => ({
  sendMail: () => Promise.resolve({ sent: true }),
  parseAddressList: () => [],
}));

const owner = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});
const app = createApp();

const SLUG = 'qtn-alpha';

let tenantId: bigint;
let token: string;
/** Holds every quotation permission except EXPORT_PDF (§7). */
let tokenNoPdf: string;
let inquiryId: bigint;
let carrierId: bigint;
let currencyId: bigint;
let freightHeadId: bigint;
let sealHeadId: bigint;
let size20: bigint;
let size40: bigint;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug = '${SLUG}')`;
  // The tenant references its base currency, so let go before deleting them.
  await owner.$executeRawUnsafe(`UPDATE tenant SET currency_id = NULL WHERE slug = '${SLUG}'`);
  for (const table of [
    'notification_setting',
    // A booking row the draft-delete case raises, holding its quotation.
    'shipment',
    'quotation_followup',
    'quotation_recipient',
    'quotation_commodity',
    'quotation_cost_line',
    'quotation_cost',
    'quotation_line',
    'quotation',
    'inquiry_volume',
    'inquiry_commodity',
    'inquiry_party',
    'inquiry',
    'rate_local_charge',
    'freight_rate_line',
    'freight_rate',
    'audit_log',
    'email_log',
    'role_permission',
    'user_permission',
    '"user"',
    'role',
    'agent',
    'cost_head',
    'currency',
    'customer',
    'industry_sector',
    'inquiry_source',
    'goods_type',
    'carrier',
    'port',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRawUnsafe(
    `DELETE FROM tenant_master_override WHERE tenant_id IN ${scope}`,
  );
  await owner.$executeRawUnsafe(`DELETE FROM currency WHERE code = 'QSYS-CCY'`);
  await owner.$executeRawUnsafe(`DELETE FROM tenant WHERE slug = '${SLUG}'`);
}

const as = (path: string) =>
  request(app).get(path).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', SLUG);

const post = (path: string, body: object) =>
  request(app)
    .post(path)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Tenant-Slug', SLUG)
    .send(body);

const put = (path: string, body: object) =>
  request(app)
    .put(path)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Tenant-Slug', SLUG)
    .send(body);

const patch = (path: string, body: object) =>
  request(app)
    .patch(path)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Tenant-Slug', SLUG)
    .send(body);

const del = (path: string, bearer = token) =>
  request(app).delete(path).set('Authorization', `Bearer ${bearer}`).set('X-Tenant-Slug', SLUG);

beforeAll(async () => {
  await cleanup();
  const tenant = await owner.tenant.create({
    data: { name: 'QTN Alpha', slug: SLUG, country: 'Bangladesh' },
    select: { id: true },
  });
  tenantId = tenant.id;

  const user = await owner.user.create({
    data: {
      tenantId,
      code: 'USR-q',
      username: 'admin-q',
      email: 'a@qtn.test',
      passwordHash: 'x',
      isSuperadmin: true,
    },
    select: { id: true },
  });
  token = await signAccessToken({
    sub: user.id.toString(),
    tenantId: tenantId.toString(),
    isSuperadmin: true,
    permissions: [],
    tokenVersion: 0,
  });

  const limited = await owner.user.create({
    data: {
      tenantId,
      code: 'USR-qtn-nopdf',
      username: 'nopdf-qtn',
      email: 'nopdf@qtn.test',
      passwordHash: 'x',
      isSuperadmin: false,
    },
    select: { id: true },
  });
  tokenNoPdf = await signAccessToken({
    sub: limited.id.toString(),
    tenantId: tenantId.toString(),
    isSuperadmin: false,
    permissions: [
      'CUSTOMER_SERVICE.QUOTATION.VIEW',
      'CUSTOMER_SERVICE.QUOTATION.CREATE',
      'CUSTOMER_SERVICE.QUOTATION.EDIT',
      'SETTING.NOTIFICATION.VIEW',
    ],
    tokenVersion: 0,
  });

  const carrierType = await owner.carrierType.findFirstOrThrow({ select: { id: true } });
  carrierId = (
    await owner.carrier.create({
      data: { tenantId, code: 'CAR-Q', name: 'Q Lines', typeId: carrierType.id },
      select: { id: true },
    })
  ).id;

  const port = (code: string, name: string) =>
    owner.port.create({
      data: { tenantId, code, name, portCode: code, country: 'Bangladesh', type: 'SEAPORT' },
      select: { id: true },
    });
  const pol = await port('QPOL', 'Chittagong');
  const pod = await port('QPOD', 'Hamburg');

  const goodsType = await owner.goodsType.create({
    data: { tenantId, code: 'QGD', name: 'Textile' },
    select: { id: true },
  });
  const source = await owner.inquirySource.create({
    data: { tenantId, code: 'QSRC', name: 'Direct' },
    select: { id: true },
  });
  const sector = await owner.industrySector.create({
    data: { tenantId, code: 'QIS', name: 'Garments' },
    select: { id: true },
  });
  const customer = await owner.customer.create({
    data: {
      tenantId,
      code: 'QCUS',
      name: 'Dhaka Apparels',
      country: 'Bangladesh',
      customerType: 'EXPORTER',
      businessArea: 'BOTH',
      industrySectorId: sector.id,
    },
    select: { id: true },
  });

  /*
   * §5.4's booking rate: the client's sample bills at 129.
   *
   * A currency of this workspace's own, not the shared USD row. A system
   * currency (tenant_id NULL) belongs to every tenant at once, so a test that
   * moved its conversion rate would move the number under all of them —
   * including the one somebody is using.
   */
  currencyId = (
    await owner.currency.create({
      data: { tenantId, code: 'QCUR', currency: 'QTD — Quote Test Dollar', conversion: '129.0000' },
      select: { id: true },
    })
  ).id;

  /*
   * The workspace's base currency (2026-09-08). Nothing can be priced without
   * one — lib/currency-rate refuses rather than converting at a rate nobody
   * chose — and a workspace is not usable until it has declared it.
   *
   * At 1, which keeps QCUR resolving to its own 129: the built-in defaults are
   * expressed against whichever currency sits at 1, so they stay a valid
   * fallback while the base is that currency. Every figure below is the
   * client's own sample and is unchanged by this.
   */
  const baseCurrencyId = (
    await owner.currency.create({
      data: { tenantId, code: 'QBASE', currency: 'QBT — Quote Base Taka', conversion: '1.0000' },
      select: { id: true },
    })
  ).id;
  await owner.tenant.update({ where: { id: tenantId }, data: { currencyId: baseCurrencyId } });

  const unit = await owner.costUnit.findFirstOrThrow({ select: { id: true } });
  freightHeadId = (
    await owner.costHead.create({
      data: { tenantId, code: 'QCH1', name: 'Ocean Freight', category: 'SERVICE', unitId: unit.id },
      select: { id: true },
    })
  ).id;
  sealHeadId = (
    await owner.costHead.create({
      data: { tenantId, code: 'QCH2', name: 'Seal Charge', category: 'SERVICE', unitId: unit.id },
      select: { id: true },
    })
  ).id;

  /*
   * The container_size master calls them "20' Standard"; the rate tiers that
   * price them are labelled 20STD, the way the client's sheet writes it. Two
   * names for one box, and the quotation snapshots the master's, because that
   * is what this workspace calls the equipment.
   */
  const sizes = await owner.containerSize.findMany({
    where: { name: { in: ["20' Standard", "40' Standard"] } },
    select: { id: true, name: true },
  });
  size20 = sizes.find((s) => s.name === "20' Standard")!.id;
  size40 = sizes.find((s) => s.name === "40' Standard")!.id;

  // The lane, priced. sell_price is GENERATED from buy + profit, so the buy
  // price is set to land on the client's own figures.
  const rate = await owner.freightRate.create({
    data: {
      tenantId,
      code: 'QRATE-1',
      mode: 'SEA_FCL',
      polId: pol.id,
      podId: pod.id,
      carrierId,
      goodsTypeId: goodsType.id,
      currencyId,
      validFrom: new Date(Date.now() - 86_400_000),
      validTo: new Date(Date.now() + 30 * 86_400_000),
      status: 'PUBLISHED',
      purchaseSourceType: 'CARRIER',
      purchaseCarrierId: carrierId,
    },
    select: { id: true },
  });

  const tiers = await owner.rateTier.findMany({
    where: { mode: 'SEA_FCL', containerSizeId: { in: [size20, size40] } },
    select: { id: true, containerSizeId: true },
  });
  for (const tier of tiers) {
    await owner.freightRateLine.create({
      data: {
        tenantId,
        rateId: rate.id,
        tierId: tier.id,
        buyPrice: tier.containerSizeId === size20 ? '2828.0000' : '5252.0000',
        profitType: 'FLAT',
        profitValue: '0',
      },
    });
  }
  // A charge that bills per box, and one that bills per document.
  await owner.rateLocalCharge.create({
    data: {
      tenantId,
      rateId: rate.id,
      costHeadId: sealHeadId,
      side: 'POL',
      amount: '13.0000',
      currencyId,
      containerSizeId: size20,
    },
  });
  await owner.rateLocalCharge.create({
    data: {
      tenantId,
      rateId: rate.id,
      costHeadId: sealHeadId,
      side: 'POD',
      amount: '30.0000',
      currencyId,
    },
  });

  const inquiry = await owner.inquiry.create({
    data: {
      tenantId,
      code: 'INQ-2026-000001',
      seriesYear: 2026,
      inquiryDate: new Date('2026-08-27'),
      sourceId: source.id,
      shipmentType: 'SEA',
      customerId: customer.id,
      movementType: 'OUTBOUND',
      loadingType: 'FCL',
      polId: pol.id,
      podId: pod.id,
      goodsTypeId: goodsType.id,
      status: 'OPEN',
    },
    select: { id: true },
  });
  inquiryId = inquiry.id;

  // One 20ft and two 40ft — the sample's quantities.
  await owner.inquiryVolume.create({
    data: {
      tenantId,
      inquiryId,
      volumeKind: 'FCL',
      containerSizeId: size20,
      quantity: 1,
    },
  });
  await owner.inquiryVolume.create({
    data: {
      tenantId,
      inquiryId,
      volumeKind: 'FCL',
      containerSizeId: size40,
      quantity: 2,
    },
  });
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

const create = () =>
  post('/api/tenant/cs/quotations', {
    inquiryId: inquiryId.toString(),
    carrierId: carrierId.toString(),
    localCurrencyId: currencyId.toString(),
    quotationDate: '2026-08-27',
    validityDate: '2026-09-30',
    freightCostHeadId: freightHeadId.toString(),
  });

describe('raising a quotation', () => {
  let quotationId: string;

  it('numbers it the way the client does', async () => {
    const res = await create().expect(201);
    quotationId = res.body.data.id as string;
    expect(res.body.data.code).toBe('QTN-2026-000001');
    expect(res.body.data.revisionNo).toBe(1);
    expect(res.body.data.status).toBe('DRAFT');
  });

  it('copies the inquiry header down', async () => {
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    expect(res.body.data.inquiryCode).toBe('INQ-2026-000001');
    expect(res.body.data.customerName).toBe('Dhaka Apparels');
    expect(res.body.data.shipmentType).toBe('SEA');
    expect(res.body.data.loadingType).toBe('FCL');
  });

  it('freezes the booking rate rather than joining it', async () => {
    // §5.4 and §2.2: the rate the document bills at is the one it was issued
    // with, so moving the master afterwards must not move the quotation.
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    expect(res.body.data.conversionRate).toBe('129');

    await owner.currency.update({ where: { id: currencyId }, data: { conversion: '150.0000' } });
    const after = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    expect(after.body.data.conversionRate).toBe('129');
    await owner.currency.update({ where: { id: currencyId }, data: { conversion: '129.0000' } });
  });

  it('pulls the freight, one line per size the customer asked for', async () => {
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    const freight = res.body.data.lines.filter(
      (l: { costHeadName: string }) => l.costHeadName === 'Ocean Freight',
    );
    expect(freight).toHaveLength(2);
    for (const line of freight) expect(line.source).toBe('AUTO');

    const twenty = freight.find(
      (l: { containerSizeName: string }) => l.containerSizeName === "20' Standard",
    );
    const forty = freight.find(
      (l: { containerSizeName: string }) => l.containerSizeName === "40' Standard",
    );
    expect(twenty.quantity).toBe('1');
    expect(twenty.sellingPrice).toBe('2828');
    expect(forty.quantity).toBe('2');
    expect(forty.sellingPrice).toBe('5252');
  });

  it('starts its Cost Details from the price list’s buying prices (2026-10-18)', async () => {
    const res = await as(`/api/tenant/cs/quotations/${quotationId}/costs`).expect(200);
    expect(res.body.data.costs).toBeNull();
    const carrier = res.body.data.prefill.find((b: { partyType: string }) => b.partyType === 'CARRIER');
    // The rate was bought from the carrier itself, in the rate's currency.
    expect(carrier).toMatchObject({ partyId: carrierId.toString(), currencyId: currencyId.toString() });
    const bought = carrier.lines.map((l: { containerSizeName: string; quantity: string; unitPrice: string; source: string }) => [
      l.containerSizeName,
      l.quantity,
      l.unitPrice,
      l.source,
    ]);
    expect(bought).toEqual(
      expect.arrayContaining([
        ["20' Standard", '1', '2828', 'AUTO'],
        ["40' Standard", '2', '5252', 'AUTO'],
      ]),
    );
    // The seal and document charges have no buying price on the price list.
    expect(res.body.data.notes.join(' ')).toMatch(/local charges/);
  });

  it('does the client arithmetic exactly', async () => {
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    const forty = res.body.data.lines.find(
      (l: { costHeadName: string; containerSizeName: string }) =>
        l.costHeadName === 'Ocean Freight' && l.containerSizeName === "40' Standard",
    );
    // The sample: 2 x 5252 = 10504, and 10504 x 129 = 1,355,016.
    expect(forty.totalAmount).toBe('10504');
    expect(forty.billAmountLocal).toBe('1355016');
  });

  it('bills a sized charge per box and an unsized one per document', async () => {
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    const seals = res.body.data.lines.filter(
      (l: { costHeadName: string }) => l.costHeadName === 'Seal Charge',
    );
    const perBox = seals.find(
      (l: { containerSizeName: string | null }) => l.containerSizeName === "20' Standard",
    );
    const perDoc = seals.find((l: { containerSizeName: string | null }) => l.containerSizeName === null);
    expect(perBox.quantity).toBe('1');
    // The client's ENS and HBL lines: "No size", quantity 1.
    expect(perDoc.quantity).toBe('1');
    expect(perDoc.sellingPrice).toBe('30');
  });

  it('totals in both currencies and writes the words', async () => {
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    // 2828 + 10504 + 13 + 30 = 13,375.
    expect(res.body.data.totalAmountUsd).toBe('13375');
    expect(res.body.data.totalAmountLocal).toBe('1725375');
    expect(res.body.data.amountInWords).toContain('Thirteen thousand three hundred and seventy-five');
  });

  it('takes the customer addresses without being asked', async () => {
    // The client's own note on the wireframe.
    const res = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    expect(Array.isArray(res.body.data.recipients)).toBe(true);
  });

  it('refuses a lane it cannot price without refusing the quotation', async () => {
    // §5.3 rule 5: an incomplete price table flags the line, never blocks the
    // document. A different carrier holds no rate on this lane at all.
    const other = await owner.carrier.create({
      data: {
        tenantId,
        code: 'CAR-Q2',
        name: 'No Rates Lines',
        typeId: (await owner.carrierType.findFirstOrThrow({ select: { id: true } })).id,
      },
      select: { id: true },
    });
    const res = await post('/api/tenant/cs/quotations', {
      inquiryId: inquiryId.toString(),
      carrierId: other.id.toString(),
      localCurrencyId: currencyId.toString(),
      quotationDate: '2026-08-27',
      freightCostHeadId: freightHeadId.toString(),
    }).expect(201);
    expect(res.body.data.lines).toHaveLength(0);
    expect(res.body.data.status).toBe('DRAFT');
  });
});

describe('the numbering', () => {
  it('runs a yearly series, per tenant', async () => {
    const res = await create().expect(201);
    // Two before this one in the same year.
    expect(res.body.data.code).toMatch(/^QTN-2026-0000\d\d$/);
    expect(res.body.data.code).not.toBe('QTN-2026-000001');
  });
});

describe('sending, and revising afterwards (§5.3 rule 8)', () => {
  let sentId: string;
  let sentCode: string;

  it('sends a draft and marks the inquiry quoted', async () => {
    const created = await create().expect(201);
    sentId = created.body.data.id as string;
    sentCode = created.body.data.code as string;

    const res = await post(`/api/tenant/cs/quotations/${sentId}/send`, {
      recipients: [{ email: 'buyer@customer.test', kind: 'TO' }],
    }).expect(200);
    expect(res.body.data.status).toBe('SENT');

    const inquiry = await owner.inquiry.findFirstOrThrow({
      where: { id: inquiryId },
      select: { status: true },
    });
    expect(inquiry.status).toBe('QUOTED');
  });

  it('will not send the same one twice', async () => {
    await post(`/api/tenant/cs/quotations/${sentId}/send`, {
      recipients: [{ email: 'buyer@customer.test', kind: 'TO' }],
    }).expect(409);
  });

  it('changes the cost details of a sent quotation in place (2026-10-18)', async () => {
    const res = await put(`/api/tenant/cs/quotations/${sentId}/costs`, {
      costs: [
        {
          partyType: 'CARRIER',
          partyId: carrierId.toString(),
          currencyId: currencyId.toString(),
          conversionRate: '129',
          lines: [{ costHeadId: freightHeadId.toString(), quantity: '1', unitPrice: '2500' }],
        },
      ],
    }).expect(200);
    expect(res.body.data.costs).toHaveLength(1);
    const original = await as(`/api/tenant/cs/quotations/${sentId}`).expect(200);
    expect(original.body.data.status).toBe('SENT');
    expect(original.body.data.revisionNo).toBe(1);
  });

  it('issues a revision rather than editing what the customer holds', async () => {
    const res = await patch(`/api/tenant/cs/quotations/${sentId}`, {
      validityDate: '2026-10-31',
    }).expect(200);

    expect(res.body.data.revisionNo).toBe(2);
    expect(res.body.data.code).toBe(sentCode);
    expect(res.body.data.id).not.toBe(sentId);
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.validityDate).toBe('2026-10-31');
  });

  it('keeps revision 1 exactly as it was sent', async () => {
    const original = await as(`/api/tenant/cs/quotations/${sentId}`).expect(200);
    expect(original.body.data.status).toBe('SUPERSEDED');
    expect(original.body.data.revisionNo).toBe(1);
    // The date the customer was given, untouched by the revision.
    expect(original.body.data.validityDate).toBe('2026-09-30');
  });

  it('carries the lines onto the revision', async () => {
    const rows = await owner.quotation.findFirstOrThrow({
      where: { tenantId, code: sentCode, revisionNo: 2 },
      select: { lines: { where: { deletedAt: null }, select: { costHeadName: true } } },
    });
    // An edit that only touched the header must not issue an empty document.
    expect(rows.lines.length).toBeGreaterThan(0);
  });

  it('carries the cost details onto the revision, and freezes the old one’s', async () => {
    const revision = await owner.quotation.findFirstOrThrow({
      where: { tenantId, code: sentCode, revisionNo: 2 },
      select: { id: true },
    });
    const res = await as(`/api/tenant/cs/quotations/${revision.id}/costs`).expect(200);
    expect(res.body.data.costs).toHaveLength(1);
    expect(res.body.data.costs[0].lines[0]).toMatchObject({ unitPrice: '2500', amount: '2500.0000' });

    const old = await as(`/api/tenant/cs/quotations/${sentId}/costs`).expect(200);
    expect(old.body.data.editable).toBe(false);
    await put(`/api/tenant/cs/quotations/${sentId}/costs`, { costs: [] }).expect(409);
  });

  it('refuses to move the frozen rate on a sent quotation', async () => {
    // §5.4: editable before sending, never after. The revision inherits the
    // rate it was issued with rather than today's.
    const revision = await owner.quotation.findFirstOrThrow({
      where: { tenantId, code: sentCode, revisionNo: 2 },
      select: { conversionRate: true },
    });
    expect(revision.conversionRate.toString()).toBe('129');
  });
});

describe('the list (§6.7)', () => {
  it('renders the required container the way the client writes it', async () => {
    const res = await as('/api/tenant/cs/quotations?limit=50').expect(200);
    const row = res.body.data[0];
    expect(row.requiredContainer).toBe("20' Standard(1) + 40' Standard(2)");
  });

  it('carries the inquiry number beside the quotation number', async () => {
    const res = await as('/api/tenant/cs/quotations?limit=50').expect(200);
    for (const row of res.body.data) {
      expect(row.inquiryCode).toBe('INQ-2026-000001');
      expect(row.code).toMatch(/^QTN-2026-/);
    }
  });

  it('searches over both numbers and the customer', async () => {
    const byQuotation = await as('/api/tenant/cs/quotations?search=QTN-2026').expect(200);
    expect(byQuotation.body.data.length).toBeGreaterThan(0);
    const byCustomer = await as('/api/tenant/cs/quotations?search=Dhaka').expect(200);
    expect(byCustomer.body.data.length).toBeGreaterThan(0);
    const nothing = await as('/api/tenant/cs/quotations?search=zzzz').expect(200);
    expect(nothing.body.data).toHaveLength(0);
  });

  it('filters by status', async () => {
    const res = await as('/api/tenant/cs/quotations?status=SUPERSEDED').expect(200);
    for (const row of res.body.data) expect(row.status).toBe('SUPERSEDED');
  });
});

describe('the link back to the inquiry (§6.2)', () => {
  /*
   * Live Inquiry's Quotation column, and its Quote action, both read this.
   * Without it the two screens are strangers: an inquiry cannot say whether it
   * has been quoted, and Quote has nowhere to send you.
   */
  const inquiryRow = async () => {
    const res = await request(app)
      .get('/api/tenant/sales/inquiries?limit=50')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    return res.body.data.find((r: { id: string }) => r.id === inquiryId.toString());
  };

  it('names the live quotation on the inquiry', async () => {
    const row = await inquiryRow();
    expect(row.quotation).not.toBeNull();
    expect(row.quotation.code).toMatch(/^QTN-2026-/);
  });

  it('names the current revision, not the superseded one', async () => {
    // Revision 1 is still on the record and still reachable from the Quotation
    // List. It is not what this inquiry stands on any more.
    const row = await inquiryRow();
    const named = await owner.quotation.findFirstOrThrow({
      where: { id: BigInt(row.quotation.id as string) },
      select: { status: true },
    });
    expect(named.status).not.toBe('SUPERSEDED');
  });

  it('says nothing for an inquiry nobody has quoted', async () => {
    const bare = await owner.inquiry.create({
      data: {
        tenantId,
        code: 'INQ-2026-000099',
        seriesYear: 2026,
        inquiryDate: new Date('2026-08-27'),
        sourceId: (await owner.inquirySource.findFirstOrThrow({ where: { tenantId }, select: { id: true } })).id,
        shipmentType: 'SEA',
        customerId: (await owner.customer.findFirstOrThrow({ where: { tenantId }, select: { id: true } })).id,
        movementType: 'OUTBOUND',
        polId: (await owner.port.findFirstOrThrow({ where: { tenantId, code: 'QPOL' }, select: { id: true } })).id,
        podId: (await owner.port.findFirstOrThrow({ where: { tenantId, code: 'QPOD' }, select: { id: true } })).id,
        status: 'OPEN',
      },
      select: { id: true },
    });
    const res = await request(app)
      .get(`/api/tenant/sales/inquiries/${bare.id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(200);
    expect(res.body.data.quotation).toBeNull();
  });
});

describe('what an agent may reach', () => {
  it('nothing at all', async () => {
    // A quotation names the customer and carries our margin. An agent reading
    // one would learn both in a single row — the thing §2.1 rule 2 exists to
    // prevent, enforced here by RLS rather than by a query somebody remembered.
    const agent = await owner.agent.create({
      data: { tenantId, code: 'QAGT', name: 'Some Agent', country: 'Germany', agentType: 'GENERAL' },
      select: { id: true },
    });
    const agentUser = await owner.user.create({
      data: {
        tenantId,
        code: 'USR-qa',
        username: 'agent-q',
        email: 'ag@qtn.test',
        passwordHash: 'x',
        agentId: agent.id,
      },
      select: { id: true, tokenVersion: true },
    });
    const agentToken = await signAccessToken({
      sub: agentUser.id.toString(),
      tenantId: tenantId.toString(),
      isSuperadmin: false,
      // Generously: even holding the permission outright, they get nothing.
      permissions: ['CUSTOMER_SERVICE.QUOTATION.VIEW'],
      tokenVersion: agentUser.tokenVersion,
      // The middleware cross-checks this against the user row, so a token that
      // omits it is rejected before the staff guard is ever reached — and this
      // test is about the staff guard.
      agentId: agent.id.toString(),
    });

    await request(app)
      .get('/api/tenant/cs/quotations')
      .set('Authorization', `Bearer ${agentToken}`)
      .set('X-Tenant-Slug', SLUG)
      .expect(403);
  });
});

describe('the quotation PDF (§6.6)', () => {
  /** Fetches the document as raw bytes rather than letting supertest parse it. */
  function fetchPdf(id: string, bearer = token) {
    return request(app)
      .get(`/api/tenant/cs/quotations/${id}/pdf`)
      .set('Authorization', `Bearer ${bearer}`)
      .set('X-Tenant-Slug', SLUG)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
  }

  it('prints — the phase gate', async () => {
    const created = await create();
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id, code } = (created.body as { data: { id: string; code: string } }).data;

    const res = await fetchPdf(id);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain(`${code}.pdf`);

    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // A page with a header, a field block, a line table and the notes on it.
    expect(pdf.length).toBeGreaterThan(2000);
  });

  it('prints a draft too — reading it before it goes out is the point', async () => {
    const created = await create();
    expect((created.body as { data: { status: string } }).data.status).toBe('DRAFT');
    const res = await fetchPdf((created.body as { data: { id: string } }).data.id);
    expect(res.status).toBe(200);
  });

  it('refuses a user without EXPORT_PDF (§7)', async () => {
    const created = await create();
    const res = await fetchPdf((created.body as { data: { id: string } }).data.id, tokenNoPdf);
    expect(res.status).toBe(403);
  });

  it('survives a workspace with no logo uploaded', async () => {
    // §6.6 wants the logo from the tenant, and most workspaces have not
    // uploaded one. The name carries the letterhead on its own; a missing file
    // is never a reason to withhold the quotation.
    const tenant = await owner.tenant.findFirstOrThrow({
      where: { id: tenantId },
      select: { logoFile: true },
    });
    expect(tenant.logoFile).toBeNull();

    const created = await create();
    const res = await fetchPdf((created.body as { data: { id: string } }).data.id);
    expect(res.status).toBe(200);
  });

  it('survives a logo the storage cannot produce', async () => {
    // A key pointing at nothing is the state a restored backup leaves behind.
    await owner.tenant.update({
      where: { id: tenantId },
      data: { logoFile: `${tenantId}/missing-logo.png` },
    });
    const created = await create();
    const res = await fetchPdf((created.body as { data: { id: string } }).data.id);
    expect(res.status).toBe(200);
    await owner.tenant.update({ where: { id: tenantId }, data: { logoFile: null } });
  });
});

describe('the quotation notes (§6.6)', () => {
  const readSettings = () => as('/api/tenant/setting/notifications');
  const writeSettings = (quotationNotesText: string) =>
    request(app)
      .put('/api/tenant/setting/notifications')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .send({
        priceTeamEmails: '',
        signatureBlock: '',
        bccAddresses: '',
        quotationNotes: quotationNotesText,
      });

  it('starts as the product default, editable from settings', async () => {
    const res = await readSettings();
    expect(res.status).toBe(200);
    const notes = (res.body as { data: { quotationNotes: string } }).data.quotationNotes;

    // §6.6's three, as the wording a workspace is offered to edit from.
    expect(notes).toBe(DEFAULT_QUOTATION_NOTES);
    expect(quotationNotes(notes)).toHaveLength(3);
    expect(notes).toMatch(/This is a quotation only/);
  });

  it('keeps what the workspace types instead', async () => {
    const saved = await writeSettings('Ours only.\nAnd a second.');
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const read = await readSettings();
    const stored = (read.body as { data: { quotationNotes: string } }).data.quotationNotes;
    expect(quotationNotes(stored)).toEqual(['Ours only.', 'And a second.']);
  });

  it('prints none when a workspace clears them deliberately', async () => {
    /*
     * A cleared field is a decision, not an omission. Null means "never touched,
     * offer the product wording"; an empty string means "we want none" — and
     * `|| null` on the way in would have collapsed the two and made the second
     * impossible to say, while the settings screen promises it.
     */
    const saved = await writeSettings('');
    expect(saved.status).toBe(200);

    const row = await owner.notificationSetting.findFirstOrThrow({
      where: { tenantId },
      select: { quotationNotes: true },
    });
    expect(row.quotationNotes).toBe('');
    expect(quotationNotes(row.quotationNotes)).toEqual([]);

    // ...while a workspace that has never saved still gets the default.
    expect(quotationNotes(null)).toHaveLength(3);
  });

  it('still prints with no notes at all', async () => {
    await writeSettings('');
    const created = await create();
    const res = await request(app)
      .get(`/api/tenant/cs/quotations/${(created.body as { data: { id: string } }).data.id}/pdf`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('the printed quotation carries no email signature (2026-10-21)', () => {
  const writeSignature = (signatureBlock: string) =>
    request(app)
      .put('/api/tenant/setting/notifications')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ priceTeamEmails: '', signatureBlock, bccAddresses: '', quotationNotes: '' });

  afterAll(async () => {
    await writeSignature('');
  });

  it('leaves the signature block to the emails it was written for', async () => {
    expect((await writeSignature('Kind regards\nZEBRA SIGNOFF LTD\nDhaka')).status).toBe(200);
    const created = await create();
    const { id, code } = (created.body as { data: { id: string; code: string } }).data;
    const res = await request(app)
      .get(`/api/tenant/cs/quotations/${id}/pdf`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    const text = extractPdfText(res.body as Buffer);
    // The page reads as it should — so the signature's absence is not a blank read.
    expect(text).toContain(code);
    expect(text).not.toContain('ZEBRA');
    expect(text).not.toContain('Kind regards');
  });
});

/**
 * Reported from production, 2026-09-03.
 *
 * Both faults had the same shape: a thing the screen plainly meant to do, which
 * the code quietly did not do, with nothing failing to say so.
 */
describe('reported from production', () => {
  it('sends the letter — Save & Send never queued one', async () => {
    /*
     * §5.3 rule 9 asks for an email_log row on send. The endpoint marked the
     * quotation SENT, rewrote the recipients and answered the inquiry, and
     * queued nothing: a customer waiting on a price got no letter, while the
     * record said one had gone.
     */
    const created = await create();
    const { id, code } = (created.body as { data: { id: string; code: string } }).data;

    const res = await post(`/api/tenant/cs/quotations/${id}/send`, {
      recipients: [
        { email: 'buyer@qtn.test', kind: 'TO' },
        { email: 'desk@qtn.test', kind: 'CC' },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const mail = await owner.emailLog.findFirst({
      where: { tenantId, relatedType: 'quotation', relatedId: BigInt(id) },
      select: { toAddresses: true, ccAddresses: true, subject: true, bodyText: true },
    });
    expect(mail).not.toBeNull();
    expect(mail?.toAddresses).toEqual(['buyer@qtn.test']);
    expect(mail?.ccAddresses).toEqual(['desk@qtn.test']);
    expect(mail?.subject).toContain(code);
    // The figures are in the letter itself, so a customer reading it on a phone
    // knows what was quoted without opening anything.
    expect(mail?.bodyText).toContain('Total: USD');
    expect(mail?.bodyText).toContain('Dhaka Apparels');
  });

  it('sends again when a revision goes out', async () => {
    /*
     * §5.3 rule 8: editing a SENT quotation issues revision 2 and supersedes
     * revision 1. The customer is holding a price we have just changed, so
     * sending the revision has to mail them too — and mail them the revision,
     * not a second copy of what they already have.
     */
    const created = await create();
    const first = (created.body as { data: { id: string } }).data.id;
    await post(`/api/tenant/cs/quotations/${first}/send`, {
      recipients: [{ email: 'buyer@qtn.test', kind: 'TO' }],
    });

    const edited = await patch(`/api/tenant/cs/quotations/${first}`, {
      validityDate: '2026-12-31',
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const revision = (edited.body as { data: { id: string; revisionNo: number } }).data;
    expect(revision.revisionNo).toBe(2);

    const resent = await post(`/api/tenant/cs/quotations/${revision.id}/send`, {
      recipients: [{ email: 'buyer@qtn.test', kind: 'TO' }],
    });
    expect(resent.status, JSON.stringify(resent.body)).toBe(200);

    const mails = await owner.emailLog.findMany({
      where: { tenantId, relatedType: 'quotation', relatedId: BigInt(revision.id) },
      select: { subject: true },
    });
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toMatch(/rev 2/);
  });

  it('records nothing when every address was dropped', async () => {
    // A send with no To is a mistake, not a message. Nothing queues, and the
    // outbox does not gain a row claiming otherwise.
    const created = await create();
    const id = (created.body as { data: { id: string } }).data.id;
    const res = await post(`/api/tenant/cs/quotations/${id}/send`, {
      recipients: [{ email: 'watcher@qtn.test', kind: 'CC' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const mails = await owner.emailLog.count({
      where: { tenantId, relatedType: 'quotation', relatedId: BigInt(id) },
    });
    expect(mails).toBe(0);
  });
});

describe('what a charge is priced in', () => {
  /*
   * Reported from production, 2026-09-03: "on the add charge of a quotation it
   * always shows currency AED. I cannot change that even in the quotation page."
   *
   * Two separate faults met on that screen. The grid's Currency cell was the one
   * cell rendered as text in every state, so no line's currency could ever be
   * changed; and a new charge defaulted to `currencies[0]`, the head of a list
   * ordered by name, which is AED. The server was always willing — these guard
   * that half, since the screen's half has no test harness here.
   */
  let quotationId: string;
  let usdId: string;

  beforeAll(async () => {
    const created = await create();
    quotationId = (created.body as { data: { id: string } }).data.id;
    usdId = (
      await owner.currency.create({
        data: {
          tenantId,
          code: 'QUSD',
          currency: 'USD — Quote Test Dollar',
          conversion: '120.0000',
        },
        select: { id: true },
      })
    ).id.toString();
  });

  it('accepts a line re-priced into another currency', async () => {
    const before = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    const lines = (before.body as { data: { lines: QuotationLineDto[] } }).data.lines;
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]!.currencyId).not.toBe(usdId);

    const res = await patch(`/api/tenant/cs/quotations/${quotationId}`, {
      lines: lines.map((l) => ({
        id: l.id,
        lineGroup: l.lineGroup,
        costHeadId: l.costHeadId,
        containerSizeId: l.containerSizeId,
        costUnitId: l.costUnitId,
        quantity: l.quantity,
        sellingPrice: l.sellingPrice,
        currencyId: usdId,
        source: l.source,
      })),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const after = (res.body as { data: { lines: QuotationLineDto[] } }).data.lines;
    for (const line of after) expect(line.currencyId).toBe(usdId);
  });

  it('snapshots the ISO code alongside it (§2.2)', async () => {
    // The document has to go on saying USD after somebody renames the master
    // row, so the code is stored on the line rather than joined at read time.
    const stored = await owner.quotationLine.findFirstOrThrow({
      where: { quotationId: BigInt(quotationId), deletedAt: null },
      select: { currencyCode: true },
    });
    expect(stored.currencyCode).toBe('USD');
  });

  it('refuses a line with no currency at all', async () => {
    const before = await as(`/api/tenant/cs/quotations/${quotationId}`).expect(200);
    const lines = (before.body as { data: { lines: QuotationLineDto[] } }).data.lines;

    const res = await patch(`/api/tenant/cs/quotations/${quotationId}`, {
      lines: lines.map((l) => ({
        id: l.id,
        lineGroup: l.lineGroup,
        costHeadId: l.costHeadId,
        quantity: l.quantity,
        sellingPrice: l.sellingPrice,
        currencyId: '',
        source: l.source,
      })),
    });
    expect(res.status).toBe(400);
  });
});

describe('isoCurrency', () => {
  // The rule the grid now reads a currency column with, and the one the API has
  // always snapshotted onto a line. One definition, so the two cannot drift.
  it('takes the code off the front of the master name', () => {
    expect(isoCurrency('USD — US Dollar')).toBe('USD');
    expect(isoCurrency('BDT — Bangladeshi Taka')).toBe('BDT');
  });

  it('leaves a name with no separator alone', () => {
    expect(isoCurrency('USD')).toBe('USD');
    expect(isoCurrency('')).toBe('');
  });
});

describe('what the quotation form offers (§7A rule 7)', () => {
  /*
   * A workspace cannot deactivate a shared master row — switching one off
   * writes a tenant_master_override. quotation-options filtered on is_active
   * alone, so Settings said a currency was off and the charge grid went on
   * offering it. The same list feeds carrier, size, unit, TOS and mode.
   */
  it('drops a shared currency this workspace switched off', async () => {
    const shared = await owner.currency.create({
      // tenant_id NULL: a row belonging to every workspace on the server.
      data: { code: 'QSYS-CCY', currency: 'ZZZ — Shared Test Coin', conversion: '5.0000' },
      select: { id: true },
    });

    const before = await as('/api/tenant/cs/quotation-options').expect(200);
    const offered = (before.body as { data: { currencies: { id: string }[] } }).data.currencies;
    expect(offered.map((c) => c.id)).toContain(shared.id.toString());

    await owner.tenantMasterOverride.create({
      data: { tenantId, tableName: 'currency', recordId: shared.id, isActive: false },
    });

    const after = await as('/api/tenant/cs/quotation-options').expect(200);
    const now = (after.body as { data: { currencies: { id: string }[] } }).data.currencies;
    expect(now.map((c) => c.id)).not.toContain(shared.id.toString());

    // The row itself is untouched — another workspace still sees it.
    const row = await owner.currency.findFirstOrThrow({
      where: { id: shared.id },
      select: { isActive: true },
    });
    expect(row.isActive).toBe(true);

    await owner.tenantMasterOverride.deleteMany({
      where: { tenantId, tableName: 'currency', recordId: shared.id },
    });
    await owner.$executeRaw`DELETE FROM currency WHERE code = 'QSYS-CCY'`;
  });

  it('keeps offering the workspace own rows', async () => {
    // The override only governs shared rows; a tenant-owned currency is
    // governed by is_active as it always was.
    const res = await as('/api/tenant/cs/quotation-options').expect(200);
    const ids = (res.body as { data: { currencies: { id: string }[] } }).data.currencies.map(
      (c) => c.id,
    );
    expect(ids).toContain(currencyId.toString());
  });
});

/*
  The client's 2026-09-11 decision: a quotation goes to the customer in the
  money it was priced in. The second, converted total came off the document,
  and the currency behind it came off the form — it is the workspace base now,
  and the conversion is something staff look at on screen.
*/
describe('the quotation prints in its own currency', () => {
  /** Fetches the document as raw bytes rather than letting supertest parse it. */
  function fetchPdf(id: string) {
    return request(app)
      .get(`/api/tenant/cs/quotations/${id}/pdf`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
  }

  /**
   * The words back out of a PDF.
   *
   * Two layers to get through. The content streams are deflated, and inside
   * them PDFKit writes text as kerned hex runs — [<51> 10 <554f> ...] TJ —
   * whose bytes are the characters themselves. Spacing and punctuation live
   * in the kerning numbers between runs rather than in the text, so this
   * compares on letters and digits only.
   *
   * Worth the trouble: a byte-length assertion would pass just as happily if
   * a line moved somewhere else on the page instead of coming off it.
   */
  function pdfWords(pdf: Buffer): string {
    let content = '';
    let at = 0;
    for (;;) {
      const start = pdf.indexOf('stream', at);
      if (start === -1) break;
      let from = start + 'stream'.length;
      if (pdf[from] === 0x0d) from += 1;
      if (pdf[from] === 0x0a) from += 1;
      const end = pdf.indexOf('endstream', from);
      if (end === -1) break;
      const chunk = pdf.subarray(from, end);
      try {
        content += inflateSync(chunk).toString('latin1');
      } catch {
        content += chunk.toString('latin1');
      }
      at = end + 'endstream'.length;
    }

    let out = '';
    for (const run of content.match(/<([0-9A-Fa-f]+)>/g) ?? []) {
      const hex = run.slice(1, -1);
      for (let i = 0; i + 1 < hex.length; i += 2) {
        out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
      }
    }
    return out.replace(/[^A-Za-z0-9]/g, '');
  }

  it('raises one without being told which currency to bill in', async () => {
    const res = await post('/api/tenant/cs/quotations', {
      inquiryId: inquiryId.toString(),
      carrierId: carrierId.toString(),
      quotationDate: '2026-08-27',
      freightCostHeadId: freightHeadId.toString(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    // It lands on the workspace base, which is the only sensible answer once
    // nobody is being asked.
    const tenant = await owner.tenant.findFirstOrThrow({
      where: { slug: SLUG },
      select: { currencyId: true },
    });
    expect(res.body.data.localCurrencyId).toBe(tenant.currencyId?.toString());
    expect(res.body.data.printsConvertedTotal).toBe(false);
  });

  it('leaves the converted total and its rate off the page', async () => {
    const created = await create().expect(201);
    const id = created.body.data.id as string;

    const words = pdfWords((await fetchPdf(id).expect(200)).body as Buffer);
    const code = created.body.data.totalCurrencyCode as string;
    expect(words).toContain(`Total${code}`);
    expect(words).not.toContain('ConversionRate');

    // And the figure itself is gone, not merely its label.
    const converted = (created.body.data.totalAmountLocal as string).replace(/[^0-9]/g, '');
    expect(converted.length).toBeGreaterThan(0);
    expect(words).not.toContain(converted);
  });

  it('still prints both on a document that was issued with both — §2.2', async () => {
    const created = await create().expect(201);
    const id = created.body.data.id as string;

    // What the backfill did to every quotation already sent when this shipped.
    await owner.quotation.update({
      where: { id: BigInt(id) },
      data: { printsConvertedTotal: true },
    });

    const words = pdfWords((await fetchPdf(id).expect(200)).body as Buffer);
    expect(words).toContain('ConversionRate');
    expect(words).toContain(`Total${created.body.data.totalCurrencyCode as string}`);
  });

  /*
    The defect this fixes. total_amount_usd is the sum of the line totals, and
    a line is priced in whatever it was priced in — so the column holds taka on
    a taka quotation. Everything that showed it said "USD" in fixed text, which
    is how QTN-2026-000006 went out reading "Total: USD 1,150" for BDT 1,150.
  */
  it('names the currency the charges are in, not dollars', async () => {
    const created = await create().expect(201);
    const id = created.body.data.id as string;

    // The fixture prices in QTD, the workspace's own currency — not USD.
    expect(created.body.data.totalCurrencyCode).toBe('QTD');
    expect(created.body.data.totalsByCurrency).toEqual([
      { currencyCode: 'QTD', amount: created.body.data.totalAmountUsd },
    ]);

    const words = pdfWords((await fetchPdf(id).expect(200)).body as Buffer);
    expect(words).toContain('TotalQTD');
    expect(words).not.toContain('TotalUSD');
    // The words are the arbiter when the digits are disputed, so they name it too.
    expect(words).toContain('InwordQTD');
    expect(words).not.toContain('USDollars');
  });

  it('spells the amount in that currency, not in dollars', async () => {
    const created = await create().expect(201);
    const stored = await owner.quotation.findFirstOrThrow({
      where: { id: BigInt(created.body.data.id as string) },
      select: { amountInWords: true },
    });
    expect(stored.amountInWords).toMatch(/^QTD /);
    expect(stored.amountInWords).not.toMatch(/US Dollars/);
  });

  it('refuses a save that puts the charges in two currencies', async () => {
    const created = await create().expect(201);
    const id = created.body.data.id as string;
    const lines = created.body.data.lines as QuotationLineDto[];
    expect(lines.length).toBeGreaterThan(1);

    const usd = await owner.currency.findFirstOrThrow({
      where: { currency: { startsWith: 'USD' } },
      select: { id: true },
    });
    const res = await patch(`/api/tenant/cs/quotations/${id}`, {
      lines: lines.map((l, i) => ({
        id: l.id,
        lineGroup: l.lineGroup,
        costHeadId: l.costHeadId,
        containerSizeId: l.containerSizeId,
        costUnitId: l.costUnitId,
        quantity: l.quantity,
        sellingPrice: l.sellingPrice,
        currencyId: i === 0 ? usd.id.toString() : l.currencyId,
        source: l.source,
      })),
    });

    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(JSON.stringify(res.body)).toContain('same currency');
    // Named, so the fix is obvious rather than a hunt down the grid.
    expect(JSON.stringify(res.body)).toContain('QTD');
    expect(JSON.stringify(res.body)).toContain('USD');

    // And nothing was written: the guard runs before the lines are replaced.
    const after = await as(`/api/tenant/cs/quotations/${id}`).expect(200);
    const codes = new Set(
      (after.body.data.lines as QuotationLineDto[]).map((l) => l.currencyCode),
    );
    expect([...codes]).toEqual(['QTD']);
  });

  it('moves every charge when one of them changes currency', async () => {
    const created = await create().expect(201);
    const id = created.body.data.id as string;
    const lines = created.body.data.lines as QuotationLineDto[];

    const usd = await owner.currency.findFirstOrThrow({
      where: { currency: { startsWith: 'USD' } },
      select: { id: true },
    });
    const res = await patch(`/api/tenant/cs/quotations/${id}`, {
      lines: lines.map((l) => ({
        id: l.id,
        lineGroup: l.lineGroup,
        costHeadId: l.costHeadId,
        containerSizeId: l.containerSizeId,
        costUnitId: l.costUnitId,
        quantity: l.quantity,
        sellingPrice: l.sellingPrice,
        currencyId: usd.id.toString(),
        source: l.source,
      })),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.totalCurrencyCode).toBe('USD');
    expect(res.body.data.totalsByCurrency.length).toBe(1);
  });

  /*
    Nothing can create this state any more, but a quotation stored before the
    rule — or by a price list that disagreed with itself — still has to read
    honestly rather than be relabelled as whatever its first charge is in.
  */
  it('still reads a stored mixed quotation as one subtotal per currency', async () => {
    const created = await create().expect(201);
    const id = created.body.data.id as string;
    const lines = created.body.data.lines as QuotationLineDto[];

    const usd = await owner.currency.findFirstOrThrow({
      where: { currency: { startsWith: 'USD' } },
      select: { id: true },
    });
    // Written underneath the API, which is the only way to reach this state.
    await owner.quotationLine.update({
      where: { id: BigInt(lines[0]!.id) },
      data: { currencyId: usd.id, currencyCode: 'USD' },
    });

    const res = await as(`/api/tenant/cs/quotations/${id}`).expect(200);
    expect(res.body.data.totalCurrencyCode).toBeNull();
    expect(res.body.data.totalsByCurrency.length).toBe(2);
    expect(res.body.data.amountInWords).toBeNull();
  });


  it('refuses to guess when the workspace has declared no base', async () => {
    const tenant = await owner.tenant.findFirstOrThrow({
      where: { slug: SLUG },
      select: { id: true, currencyId: true },
    });
    await owner.tenant.update({ where: { id: tenant.id }, data: { currencyId: null } });
    try {
      const res = await post('/api/tenant/cs/quotations', {
        inquiryId: inquiryId.toString(),
        carrierId: carrierId.toString(),
        quotationDate: '2026-08-27',
      });
      expect(res.status).toBe(409);
      expect(JSON.stringify(res.body)).toContain('base currency');
    } finally {
      await owner.tenant.update({
        where: { id: tenant.id },
        data: { currencyId: tenant.currencyId },
      });
    }
  });
});

describe('deleting a draft (MODULE_INQUIRY_QUOTATION §11 Q13)', () => {
  /*
   * Answered 2026-09-29: a delete limited to DRAFT. A draft revision is the
   * other half of rule 8's edit, so deleting it discards the edit and puts
   * back the issue the customer holds.
   */
  const url = (id: string) => `/api/tenant/cs/quotations/${id}`;
  const send = (id: string) =>
    post(`${url(id)}/send`, {
      recipients: [{ email: 'buyer@customer.test', kind: 'TO' }],
    }).expect(200);

  it('deletes a draft that never went out, softly, and never reuses its number', async () => {
    const draft = (await create().expect(201)).body.data as { id: string; code: string };

    const res = await del(url(draft.id)).expect(200);
    expect(res.body.data).toEqual({ deleted: true, restored: null });

    await as(url(draft.id)).expect(404);
    const listed = await as(`/api/tenant/cs/quotations?search=${draft.code}`).expect(200);
    expect(listed.body.data).toHaveLength(0);

    // §4 rule 3: the row stays, retired.
    const row = await owner.quotation.findFirstOrThrow({
      where: { id: BigInt(draft.id) },
      select: { deletedAt: true, isActive: true },
    });
    expect(row.deletedAt).not.toBeNull();
    expect(row.isActive).toBe(false);
    // Written by the table's audit trigger, once — the route adds nothing.
    expect(
      await owner.auditLog.count({
        where: { tenantId, tableName: 'quotation', recordId: BigInt(draft.id), action: 'DELETE' },
      }),
    ).toBe(1);

    const next = (await create().expect(201)).body.data as { code: string };
    expect(next.code > draft.code).toBe(true);
  });

  it('refuses anything that has been sent, and leaves it as it was', async () => {
    const sent = (await create().expect(201)).body.data as { id: string };
    await send(sent.id);

    const res = await del(url(sent.id)).expect(409);
    expect(JSON.stringify(res.body)).toContain('Only a draft can be deleted');
    expect((await as(url(sent.id)).expect(200)).body.data.status).toBe('SENT');
  });

  it('discards a draft revision and puts the sent issue back', async () => {
    const q = (await create().expect(201)).body.data as { id: string };
    await send(q.id);
    const rev2 = (await patch(url(q.id), { validityDate: '2026-10-31' }).expect(200)).body
      .data as { id: string; revisionNo: number };
    expect(rev2.revisionNo).toBe(2);

    const res = await del(url(rev2.id)).expect(200);
    expect(res.body.data.restored).toEqual({ id: q.id, revisionNo: 1, status: 'SENT' });

    const back = (await as(url(q.id)).expect(200)).body.data;
    expect(back.status).toBe('SENT');
    expect(back.editable).toBe(true);
    // What the customer was sent, untouched by the discarded edit.
    expect(back.validityDate).toBe('2026-09-30');

    // Revising again issues rev 3: rev 2 is deleted, but its number is on the record.
    const rev3 = await patch(url(q.id), { validityDate: '2026-11-30' }).expect(200);
    expect(rev3.body.data.revisionNo).toBe(3);
  });

  it('puts an accepted issue back as accepted, and still revisable', async () => {
    const q = (await create().expect(201)).body.data as { id: string; code: string };
    await send(q.id);

    // What raising a booking writes (shipment.route), then its cancellation (§5.6).
    const header = await owner.quotation.findFirstOrThrow({
      where: { id: BigInt(q.id) },
      select: { customerId: true, carrierId: true, polId: true, podId: true },
    });
    const admin = await owner.user.findFirstOrThrow({
      where: { tenantId, username: 'admin-q' },
      select: { id: true },
    });
    await owner.shipment.create({
      data: {
        tenantId,
        code: `BKG-${q.code}`,
        seriesYear: 2026,
        quotationId: BigInt(q.id),
        shipmentType: 'SEA',
        ...header,
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: admin.id,
        cancelReason: 'Customer moved the cargo to next month.',
      },
    });
    await owner.quotation.update({ where: { id: BigInt(q.id) }, data: { status: 'ACCEPTED' } });

    const rev2 = (await patch(url(q.id), { validityDate: '2026-10-31' }).expect(200)).body
      .data as { id: string };
    const res = await del(url(rev2.id)).expect(200);
    expect(res.body.data.restored.status).toBe('ACCEPTED');

    const back = (await as(url(q.id)).expect(200)).body.data;
    expect(back.status).toBe('ACCEPTED');
    expect(back.editable).toBe(true);
  });

  it('needs DELETE, which EDIT does not carry', async () => {
    const draft = (await create().expect(201)).body.data as { id: string };
    await del(url(draft.id), tokenNoPdf).expect(403);
    expect((await as(url(draft.id)).expect(200)).body.data.status).toBe('DRAFT');
  });
});

describe('cancelling a quotation (client, 2026-10-29)', () => {
  /*
   * "So that we can quote from the inquiry again." A fresh inquiry, because
   * the shared one carries other tests' sent quotations, and an inquiry still
   * answered by one of them is rightly left Quoted.
   */
  const url = (id: string) => `/api/tenant/cs/quotations/${id}`;
  const send = (id: string) =>
    post(`${url(id)}/send`, { recipients: [{ email: 'buyer@customer.test', kind: 'TO' }] }).expect(200);
  let n = 0;
  async function freshInquiry(): Promise<bigint> {
    n += 1;
    const { id } = await owner.inquiry.create({
      data: {
        tenantId,
        code: `INQ-2026-0009${50 + n}`,
        seriesYear: 2026,
        inquiryDate: new Date('2026-08-27'),
        sourceId: (await owner.inquirySource.findFirstOrThrow({ where: { tenantId }, select: { id: true } })).id,
        shipmentType: 'SEA',
        customerId: (await owner.customer.findFirstOrThrow({ where: { tenantId }, select: { id: true } })).id,
        movementType: 'OUTBOUND',
        polId: (await owner.port.findFirstOrThrow({ where: { tenantId, code: 'QPOL' }, select: { id: true } })).id,
        podId: (await owner.port.findFirstOrThrow({ where: { tenantId, code: 'QPOD' }, select: { id: true } })).id,
        status: 'OPEN',
      },
      select: { id: true },
    });
    return id;
  }
  const quote = (inquiry: bigint) =>
    post('/api/tenant/cs/quotations', {
      inquiryId: inquiry.toString(),
      carrierId: carrierId.toString(),
      localCurrencyId: currencyId.toString(),
      quotationDate: '2026-08-27',
      validityDate: '2026-09-30',
      freightCostHeadId: freightHeadId.toString(),
    }).expect(201);
  const inquiryOf = async (id: bigint) =>
    (
      await request(app)
        .get(`/api/tenant/sales/inquiries/${id}`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-Tenant-Slug', SLUG)
        .expect(200)
    ).body.data as { status: string; quotedPrice: string | null; quotation: { id: string; code: string } | null };

  it('cancels a sent quotation with its reason, and the inquiry can be quoted again', async () => {
    const inquiry = await freshInquiry();
    const q = (await quote(inquiry)).body.data as { id: string; code: string };
    await send(q.id);
    expect((await inquiryOf(inquiry)).status).toBe('QUOTED');

    await post(`${url(q.id)}/cancel`, { reason: '  ' }).expect(400);
    const res = await post(`${url(q.id)}/cancel`, { reason: 'Customer changed the commodity.' }).expect(200);
    expect(res.body.data).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Customer changed the commodity.',
      cancellable: false,
      editable: false,
    });
    expect(res.body.data.cancelledAt).not.toBeNull();

    // Back where pricing left it: nothing was picked and no agent was asked.
    const reopened = await inquiryOf(inquiry);
    expect(reopened).toMatchObject({ status: 'OPEN', quotedPrice: null, quotation: null });

    // Quoted afresh, under a new number; the inquiry names the new one.
    const again = (await quote(inquiry)).body.data as { id: string; code: string };
    expect(again.code).not.toBe(q.code);
    expect((await inquiryOf(inquiry)).quotation?.id).toBe(again.id);
  });

  it('keeps the cancelled one readable and printable, and changes nothing on it', async () => {
    const q = (await quote(await freshInquiry())).body.data as { id: string };
    await send(q.id);
    await post(`${url(q.id)}/cancel`, { reason: 'Raised on the wrong lane.' }).expect(200);

    const pdf = await request(app)
      .get(`${url(q.id)}/pdf`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Slug', SLUG)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(extractPdfText(pdf.body as Buffer)).toContain('CANCELLED');

    await patch(url(q.id), { validityDate: '2026-12-31' }).expect(409);
    await post(`${url(q.id)}/send`, { recipients: [{ email: 'buyer@customer.test', kind: 'TO' }] }).expect(409);
    await put(`${url(q.id)}/costs`, { costs: [] }).expect(409);
    await post(`${url(q.id)}/cancel`, { reason: 'Again.' }).expect(409);

    const header = await owner.quotation.findFirstOrThrow({
      where: { id: BigInt(q.id) },
      select: { carrierId: true, polId: true, podId: true },
    });
    const booking = await post('/api/tenant/cs/bookings', {
      quotationId: q.id,
      carrierId: header.carrierId.toString(),
      polId: header.polId.toString(),
      podId: header.podId.toString(),
      cargoLines: [],
    });
    expect(booking.status).toBe(409);
    expect(booking.body.error.code).toBe('QUOTATION_CANCELLED');
  });

  it('refuses a draft, an earlier revision, and an accepted one with a live booking', async () => {
    const draft = (await quote(await freshInquiry())).body.data as { id: string };
    const toDraft = await post(`${url(draft.id)}/cancel`, { reason: 'Wrong inquiry.' }).expect(409);
    expect(toDraft.body.error.message).toContain('Delete it instead');

    const sent = (await quote(await freshInquiry())).body.data as { id: string };
    await send(sent.id);
    await patch(url(sent.id), { validityDate: '2026-10-31' }).expect(200);
    const earlier = await post(`${url(sent.id)}/cancel`, { reason: 'Old one.' }).expect(409);
    expect(earlier.body.error.message).toContain('Cancel the latest one');

    const booked = (await quote(await freshInquiry())).body.data as { id: string; code: string };
    await send(booked.id);
    const header = await owner.quotation.findFirstOrThrow({
      where: { id: BigInt(booked.id) },
      select: { customerId: true, carrierId: true, polId: true, podId: true },
    });
    await owner.shipment.create({
      data: { tenantId, code: `BKG-${booked.code}`, seriesYear: 2026, quotationId: BigInt(booked.id), shipmentType: 'SEA', ...header },
    });
    await owner.quotation.update({ where: { id: BigInt(booked.id) }, data: { status: 'ACCEPTED' } });
    const live = await post(`${url(booked.id)}/cancel`, { reason: 'Changed mind.' }).expect(409);
    expect(live.body.error.code).toBe('BOOKINGS_LIVE');
    expect(live.body.error.message).toContain(`BKG-${booked.code}`);
  });

  it('needs CANCEL, which EDIT does not carry', async () => {
    const q = (await quote(await freshInquiry())).body.data as { id: string };
    await send(q.id);
    await request(app)
      .post(`${url(q.id)}/cancel`)
      .set('Authorization', `Bearer ${tokenNoPdf}`)
      .set('X-Tenant-Slug', SLUG)
      .send({ reason: 'Not mine to cancel.' })
      .expect(403);
    expect((await as(url(q.id)).expect(200)).body.data.status).toBe('SENT');
  });
});

describe('a price list in two currencies (owner, 2026-12-22)', () => {
  /*
   * The way rates ordinarily come in: the freight in dollars, the local
   * charges in taka. Here the freight is in QTD (129 of the base a unit) and
   * two charges are in the base itself, QBT — a seal per 20ft box and one per
   * document — beside a third already in QTD. Raising the quotation used to be
   * refused; the odd charges are now converted into the freight's currency.
   */
  let mixedCarrierId: bigint;
  let mixedRateId: bigint;
  let baseId: bigint;

  async function laneRate(code: string, carrier: bigint): Promise<bigint> {
    // The same lane as the first rate, under another carrier.
    const lane = await owner.freightRate.findFirstOrThrow({
      where: { tenantId, code: 'QRATE-1' },
      select: { polId: true, podId: true, goodsTypeId: true },
    });
    const rate = await owner.freightRate.create({
      data: {
        tenantId,
        code,
        mode: 'SEA_FCL',
        polId: lane.polId,
        podId: lane.podId,
        carrierId: carrier,
        goodsTypeId: lane.goodsTypeId,
        currencyId,
        validFrom: new Date(Date.now() - 86_400_000),
        validTo: new Date(Date.now() + 30 * 86_400_000),
        status: 'PUBLISHED',
        purchaseSourceType: 'CARRIER',
        purchaseCarrierId: carrier,
      },
      select: { id: true },
    });
    const tiers = await owner.rateTier.findMany({
      where: { mode: 'SEA_FCL', containerSizeId: { in: [size20, size40] } },
      select: { id: true, containerSizeId: true },
    });
    for (const tier of tiers) {
      await owner.freightRateLine.create({
        data: {
          tenantId,
          rateId: rate.id,
          tierId: tier.id,
          buyPrice: tier.containerSizeId === size20 ? '1000.0000' : '2000.0000',
          profitType: 'FLAT',
          profitValue: '0',
        },
      });
    }
    return rate.id;
  }

  async function newCarrier(code: string): Promise<bigint> {
    const type = await owner.carrierType.findFirstOrThrow({ select: { id: true } });
    return (
      await owner.carrier.create({
        data: { tenantId, code, name: `${code} Lines`, typeId: type.id },
        select: { id: true },
      })
    ).id;
  }

  const raise = (carrier: bigint) =>
    post('/api/tenant/cs/quotations', {
      inquiryId: inquiryId.toString(),
      carrierId: carrier.toString(),
      quotationDate: '2026-08-27',
      freightCostHeadId: freightHeadId.toString(),
    });

  beforeAll(async () => {
    baseId = (
      await owner.tenant.findFirstOrThrow({ where: { id: tenantId }, select: { currencyId: true } })
    ).currencyId!;
    mixedCarrierId = await newCarrier('CAR-QMIX');
    mixedRateId = await laneRate('QRATE-MIX', mixedCarrierId);
    for (const charge of [
      // 2580 / 129 = 20 exactly; 1000 / 129 = 7.7519…, printed as 7.75.
      { amount: '2580.0000', currency: baseId, size: size20, side: 'POL' as const },
      { amount: '1000.0000', currency: baseId, size: null, side: 'POD' as const },
      { amount: '5.0000', currency: currencyId, size: null, side: 'POL' as const },
    ]) {
      await owner.rateLocalCharge.create({
        data: {
          tenantId,
          rateId: mixedRateId,
          costHeadId: sealHeadId,
          side: charge.side,
          amount: charge.amount,
          currencyId: charge.currency,
          containerSizeId: charge.size,
        },
      });
    }
  });

  it('raises it in the freight currency instead of refusing', async () => {
    const res = await raise(mixedCarrierId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const lines = res.body.data.lines as QuotationLineDto[];
    expect([...new Set(lines.map((l) => l.currencyId))]).toEqual([currencyId.toString()]);

    const price = (head: string, size: string | null, from?: string) =>
      lines
        .filter((l) => l.costHeadName === head && l.containerSizeName === size)
        .map((l) => l.sellingPrice)
        .filter((p) => from === undefined || p === from);
    // The freight is untouched, and so is the charge that was already in QTD.
    expect(price('Ocean Freight', "20' Standard")).toEqual(['1000']);
    expect(price('Ocean Freight', "40' Standard")).toEqual(['2000']);
    expect(price('Seal Charge', "20' Standard")).toEqual(['20']);
    expect(price('Seal Charge', null).sort()).toEqual(['5', '7.75']);
    // Still marked as coming from the price list, not typed by hand.
    for (const line of lines) expect(line.source).toBe('AUTO');
    expect(res.body.data.totalCurrencyCode).toBe('QTD');
  });

  it('says which charges it converted, and at what rate', async () => {
    const res = await raise(mixedCarrierId).expect(201);
    const converted = res.body.data.convertedCharges;
    expect(converted).toHaveLength(2);
    expect(converted).toEqual(
      expect.arrayContaining([
        {
          costHeadName: 'Seal Charge',
          containerSizeName: "20' Standard",
          fromCurrencyCode: 'QBT',
          fromAmount: '2580',
          toCurrencyCode: 'QTD',
          toAmount: '20',
          rateUnit: 'QTD',
          rate: '129',
          rateOf: 'QBT',
        },
        {
          costHeadName: 'Seal Charge',
          containerSizeName: null,
          fromCurrencyCode: 'QBT',
          fromAmount: '1000',
          toCurrencyCode: 'QTD',
          toAmount: '7.75',
          rateUnit: 'QTD',
          rate: '129',
          rateOf: 'QBT',
        },
      ]),
    );

    // And keeps what the price list said with the record — on the route's own
    // entry, beside the row snapshot the database writes for every insert.
    const audit = await owner.auditLog.findMany({
      where: { tenantId, tableName: 'quotation', recordId: BigInt(res.body.data.id), action: 'CREATE' },
      select: { newValues: true },
    });
    expect(JSON.stringify(audit.map((a) => a.newValues))).toContain(
      'QBT 2580 → QTD 20 at 1 QTD = 129 QBT',
    );
  });

  it('leaves the price list as it was', async () => {
    const charges = await owner.rateLocalCharge.findMany({
      where: { rateId: mixedRateId, currencyId: baseId },
      select: { amount: true },
    });
    expect(charges.map((c) => c.amount.toString()).sort()).toEqual(['1000', '2580']);
  });

  it('converts nothing on a lane priced in one currency', async () => {
    const res = await raise(carrierId).expect(201);
    expect(res.body.data.convertedCharges).toEqual([]);
  });

  it('refuses, naming the currency, when there is no rate to convert at', async () => {
    const noRate = await owner.currency.create({
      data: { tenantId, code: 'QNOR', currency: 'QNR — No Rate Coin', conversion: '0.0000' },
      select: { id: true },
    });
    const carrier = await newCarrier('CAR-QNOR');
    const rateId = await laneRate('QRATE-NOR', carrier);
    await owner.rateLocalCharge.create({
      data: {
        tenantId,
        rateId,
        costHeadId: sealHeadId,
        side: 'POL',
        amount: '10.0000',
        currencyId: noRate.id,
      },
    });

    const res = await raise(carrier);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('charges in QNR');
    expect(res.body.error.message).toContain('Settings → Currency');
  });
});
