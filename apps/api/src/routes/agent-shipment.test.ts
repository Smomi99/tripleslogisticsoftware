import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

import { PERMISSIONS } from '@ff/shared';

import { env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';
import { hashPassword } from '../lib/password';
import { withAgent } from '../lib/tenant-client';

/**
 * Nominated Shipments (owner, 2026-12-23), through the real application:
 * sign-in, session kind, permission, RLS and the agent_*_v views.
 *
 * §7A rule 4 in the shape this needs. Two agents share workspace A, because
 * the boundary that matters most is between two agents of the same forwarder;
 * a third sits in workspace B, and a fourth in A nominated nothing. Each file
 * (an inquiry through to an issued bill) is nominated by one of them, and one
 * file in A is nominated by nobody. Signed in as each agent, every tab must
 * return that agent's rows and nothing else — and never the quotation, the
 * invoice or a column the forwarder keeps to itself.
 */

vi.mock('../lib/mailer', () => ({
  sendMail: () => Promise.resolve({ sent: true }),
  parseAddressList: () => [],
}));

const { createApp } = await import('../app');

const owner = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});
const app = createApp();

const SLUG_A = 'nominee-alpha';
const SLUG_B = 'nominee-beta';
const PASSWORD = 'Correct-Horse-Battery';

const SENTINEL_REMARK = 'SENTINEL-nominee-remark';
const SENTINEL_TOTAL = '737373.7373';

let tenantA: bigint;
let tenantB: bigint;

const ids: Record<string, bigint> = {};

let xToken: string;
let yToken: string;
let idleToken: string;
let foreignToken: string;
let noRightsToken: string;
let staffToken: string;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  await owner.$executeRawUnsafe(`UPDATE "user" SET role_id = NULL WHERE tenant_id IN ${scope}`);
  for (const table of [
    'audit_log',
    'email_log',
    'debit_invoice',
    'bl_draft',
    'shipment_advise_booking',
    'shipment_advise',
    'cargo_receipt_line',
    'cargo_receipt',
    'shipping_order',
    'shipment_cargo_line',
    'shipment_po',
    'shipment',
    'quotation',
    'inquiry_volume',
    'inquiry_commodity',
    'inquiry',
    'role_permission',
    'user_permission',
    '"user"',
    'role',
    'agent',
    'customer',
    'industry_sector',
    'carrier',
    'carrier_type',
    'port',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRawUnsafe(`DELETE FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}')`);
}

const get = (path: string, token: string, slug = SLUG_A) =>
  request(app).get(path).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', slug);

async function signIn(username: string, slug: string): Promise<string> {
  const res = await request(app)
    .post('/api/tenant/auth/login')
    .set('X-Tenant-Slug', slug)
    .send({ username, password: PASSWORD })
    .expect(200);
  return res.body.data.accessToken as string;
}

async function roleWith(tenantId: bigint, code: string, keys: string[]): Promise<bigint> {
  const role = await owner.role.create({
    data: { tenantId, code, name: `${code} role` },
    select: { id: true },
  });
  const permissions = await owner.permission.findMany({
    where: { key: { in: keys } },
    select: { id: true },
  });
  await owner.rolePermission.createMany({
    data: permissions.map((p) => ({ tenantId, roleId: role.id, permissionId: p.id })),
  });
  return role.id;
}

async function makeUser(
  tenantId: bigint,
  username: string,
  link: { agentId?: bigint },
  roleId: bigint,
): Promise<void> {
  await owner.user.create({
    data: {
      tenantId,
      code: `USR-${username}`,
      username,
      email: `${username}@nominee.test`,
      passwordHash: await hashPassword(PASSWORD),
      agentId: link.agentId ?? null,
      roleId,
      isActive: true,
    },
  });
}

interface Refs {
  pol: bigint;
  pod: bigint;
  carrier: bigint;
  currency: bigint;
  source: bigint;
  customer: bigint;
  desk: bigint;
}

/** One file, inquiry to issued bill, nominated by `nominee` (or by nobody). */
async function seedFile(tenantId: bigint, tag: string, nominee: bigint | null, refs: Refs): Promise<void> {
  const inquiry = await owner.inquiry.create({
    data: {
      tenantId,
      code: `INQ-${tag}`,
      seriesYear: 2026,
      inquiryDate: new Date('2026-12-01'),
      sourceId: refs.source,
      customerId: refs.customer,
      shipmentType: 'SEA',
      movementType: 'OUTBOUND',
      loadingType: 'FCL',
      polId: refs.pol,
      podId: refs.pod,
      status: 'WON',
      remarks: SENTINEL_REMARK,
      nomineeAgentId: nominee,
    },
    select: { id: true },
  });
  const quotation = await owner.quotation.create({
    data: {
      tenantId,
      code: `QTN-${tag}`,
      seriesYear: 2026,
      inquiryId: inquiry.id,
      customerId: refs.customer,
      quotationDate: new Date('2026-12-02'),
      shipmentType: 'SEA',
      movementType: 'OUTBOUND',
      polId: refs.pol,
      podId: refs.pod,
      carrierId: refs.carrier,
      localCurrencyId: refs.currency,
      conversionRate: '122.0000',
      status: 'ACCEPTED',
      sentAt: new Date('2026-12-02T06:00:00Z'),
    },
    select: { id: true },
  });
  ids[`quotation${tag}`] = quotation.id;

  const shipment = await owner.shipment.create({
    data: {
      tenantId,
      code: `BKG-${tag}`,
      seriesYear: 2026,
      quotationId: quotation.id,
      shipmentType: 'SEA',
      customerId: refs.customer,
      carrierId: refs.carrier,
      exporterName: `Exporter ${tag}`,
      importerName: `Importer ${tag}`,
      polId: refs.pol,
      podId: refs.pod,
      status: 'BL_ISSUED',
    },
    select: { id: true },
  });
  ids[`shipment${tag}`] = shipment.id;
  const po = await owner.shipmentPo.create({
    data: { tenantId, shipmentId: shipment.id, poNo: `PO-${tag}` },
    select: { id: true },
  });
  const line = await owner.shipmentCargoLine.create({
    data: { tenantId, shipmentId: shipment.id, shipmentPoId: po.id, itemCode: 'ITEM', ctnQty: 10 },
    select: { id: true },
  });

  const so = await owner.shippingOrder.create({
    data: {
      tenantId,
      code: `SO-${tag}`,
      seriesYear: 2026,
      shipmentId: shipment.id,
      issueDate: new Date('2026-12-05'),
      issuedBy: refs.desk,
      firstVesselName: `Vessel ${tag}`,
      status: 'ISSUED',
    },
    select: { id: true },
  });
  ids[`so${tag}`] = so.id;

  const receipt = await owner.cargoReceipt.create({
    data: {
      tenantId,
      code: `CR-${tag}`,
      seriesYear: 2026,
      shipmentId: shipment.id,
      shippingOrderId: so.id,
      receiveDate: new Date('2026-12-07'),
      receiptSeq: 1,
      status: 'CONFIRMED',
      receivedBy: refs.desk,
      confirmedAt: new Date('2026-12-07T06:00:00Z'),
    },
    select: { id: true },
  });
  await owner.cargoReceiptLine.create({
    data: { tenantId, cargoReceiptId: receipt.id, shipmentCargoLineId: line.id, receivedCtnQty: 10 },
  });

  const advise = await owner.shipmentAdvise.create({
    data: {
      tenantId,
      code: `ADV-${tag}`,
      seriesYear: 2026,
      shipmentId: shipment.id,
      carrierId: refs.carrier,
      transitType: 'DIRECT',
      polId: refs.pol,
      podId: refs.pod,
      houseBlNo: `HBL-${tag}`,
      status: 'DRAFT',
    },
    select: { id: true },
  });
  await owner.shipmentAdviseBooking.create({
    data: { tenantId, adviseId: advise.id, shipmentId: shipment.id },
  });
  await owner.shipmentAdvise.update({
    where: { id: advise.id },
    data: { status: 'SENT', sentAt: new Date('2026-12-10T06:00:00Z'), sentBy: refs.desk },
  });
  ids[`advise${tag}`] = advise.id;

  await owner.blDraft.create({
    data: {
      tenantId,
      code: `BLD-${tag}`,
      seriesYear: 2026,
      shipmentId: shipment.id,
      adviseId: advise.id,
      blNo: `HBL-${tag}`,
      shipperText: 'Shipper',
      consigneeText: 'Consignee',
      notifyText: 'Notify',
      polId: refs.pol,
      podId: refs.pod,
      originalBlCount: 3,
      status: 'APPROVED',
      approvedAt: new Date('2026-12-11T08:00:00Z'),
      approvedBy: refs.desk,
      issuedAt: new Date('2026-12-12T08:00:00Z'),
      issuedBy: refs.desk,
    },
  });

  // What the customer is charged: the agent must never reach it.
  await owner.debitInvoice.create({
    data: {
      tenantId,
      code: `DN-${tag}`,
      seriesYear: 2026,
      kind: 'FREIGHT',
      shipmentId: shipment.id,
      quotationId: quotation.id,
      customerId: refs.customer,
      invoiceDate: new Date('2026-12-13'),
      currencyId: refs.currency,
      currencyCode: 'USD',
      conversionRate: '122.0000',
      totalAmount: SENTINEL_TOTAL,
      status: 'ISSUED',
      issuedAt: new Date('2026-12-13T06:00:00Z'),
      issuedBy: refs.desk,
    },
  });
}

async function seedRefs(tenantId: bigint): Promise<Refs> {
  const sector = await owner.industrySector.create({
    data: { tenantId, code: `NM-SEC-${tenantId}`, name: 'Sector' },
    select: { id: true },
  });
  const carrierType = await owner.carrierType.create({
    data: { tenantId, code: `NM-CTY-${tenantId}`, name: 'NM type' },
    select: { id: true },
  });
  const carrier = await owner.carrier.create({
    data: { tenantId, code: `NM-CAR-${tenantId}`, name: 'NM Lines', typeId: carrierType.id },
    select: { id: true },
  });
  const port = async (code: string) =>
    (
      await owner.port.create({
        data: {
          tenantId,
          code: `${code}${tenantId}`,
          name: `${code} Port`,
          portCode: `${code}${tenantId}`,
          country: 'Bangladesh',
          type: 'SEAPORT',
        },
        select: { id: true },
      })
    ).id;
  const customer = await owner.customer.create({
    data: {
      tenantId,
      code: `NM-C-${tenantId}`,
      name: `Customer ${tenantId}`,
      country: 'Bangladesh',
      customerType: 'EXPORTER',
      businessArea: 'BOTH',
      industrySectorId: sector.id,
    },
    select: { id: true },
  });
  return {
    pol: await port('NMPOL'),
    pod: await port('NMPOD'),
    carrier: carrier.id,
    currency: (await owner.currency.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } }))
      .id,
    source: (await owner.inquirySource.findFirstOrThrow({ select: { id: true } })).id,
    customer: customer.id,
    desk: (
      await owner.user.create({
        data: {
          tenantId,
          code: `USR-nm-desk-${tenantId}`,
          username: `nm-desk-${tenantId}`,
          email: `desk-${tenantId}@nominee.test`,
          passwordHash: 'x',
          isActive: true,
        },
        select: { id: true },
      })
    ).id,
  };
}

const agentRow = (tenantId: bigint, code: string, name: string) =>
  owner.agent.create({
    data: { tenantId, code, name, country: 'Germany', agentType: 'GENERAL' },
    select: { id: true },
  });

let refsA: Refs;

beforeAll(async () => {
  await cleanup();
  tenantA = (
    await owner.tenant.create({
      data: { name: 'Nominee Alpha', slug: SLUG_A, country: 'Bangladesh' },
      select: { id: true },
    })
  ).id;
  tenantB = (
    await owner.tenant.create({
      data: { name: 'Nominee Beta', slug: SLUG_B, country: 'Bangladesh' },
      select: { id: true },
    })
  ).id;

  ids['agentX'] = (await agentRow(tenantA, 'NM-X', 'Xavier Logistics')).id;
  ids['agentY'] = (await agentRow(tenantA, 'NM-Y', 'Yonder Freight')).id;
  ids['agentIdle'] = (await agentRow(tenantA, 'NM-I', 'Idle Agent')).id;
  // One login per agent, so the login without the permission has its own.
  ids['agentR'] = (await agentRow(tenantA, 'NM-R', 'Rightless Agent')).id;
  ids['agentF'] = (await agentRow(tenantB, 'NM-F', 'Foreign Agent')).id;

  refsA = await seedRefs(tenantA);
  const refsB = await seedRefs(tenantB);
  await seedFile(tenantA, 'X', ids['agentX']!, refsA);
  await seedFile(tenantA, 'Y', ids['agentY']!, refsA);
  // Our own business: nobody nominated it, so no agent sees it.
  await seedFile(tenantA, 'N', null, refsA);
  await seedFile(tenantB, 'F', ids['agentF']!, refsB);

  const agentKeys = PERMISSIONS.filter((p) => p.key.startsWith('AGENT.')).map((p) => p.key);
  const agentRole = await roleWith(tenantA, 'NM-AGENT', agentKeys);
  const inquiryOnly = await roleWith(
    tenantA,
    'NM-INQ',
    agentKeys.filter((k) => !k.startsWith('AGENT.SHIPMENT.')),
  );
  const foreignRole = await roleWith(tenantB, 'NM-AGENT', agentKeys);
  // A staff user holding every permission there is, the agent's included.
  const staffRole = await roleWith(tenantA, 'NM-STAFF', PERMISSIONS.map((p) => p.key));

  await makeUser(tenantA, 'nm-x', { agentId: ids['agentX']! }, agentRole);
  await makeUser(tenantA, 'nm-y', { agentId: ids['agentY']! }, agentRole);
  await makeUser(tenantA, 'nm-idle', { agentId: ids['agentIdle']! }, agentRole);
  await makeUser(tenantA, 'nm-norights', { agentId: ids['agentR']! }, inquiryOnly);
  await makeUser(tenantB, 'nm-foreign', { agentId: ids['agentF']! }, foreignRole);
  await makeUser(tenantA, 'nm-staff', {}, staffRole);

  xToken = await signIn('nm-x', SLUG_A);
  yToken = await signIn('nm-y', SLUG_A);
  idleToken = await signIn('nm-idle', SLUG_A);
  noRightsToken = await signIn('nm-norights', SLUG_A);
  foreignToken = await signIn('nm-foreign', SLUG_B);
  staffToken = await signIn('nm-staff', SLUG_A);
}, 120_000);

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

const BASE = '/api/tenant/agent/nominated';

const LISTS = [
  { path: 'shipments', code: 'BKG' },
  { path: 'shipping-orders', code: 'SO' },
  { path: 'cargo-receipts', code: 'CR' },
  { path: 'advises', code: 'ADV' },
] as const;

const codesOf = (body: { data: { code: string }[] }): string[] => body.data.map((r) => r.code);
const blNosOf = (body: { data: { blNo: string }[] }): string[] => body.data.map((r) => r.blNo);

describe('each tab lists the signed-in agent’s nominated shipments only', () => {
  it.each(LISTS)('$path: agent X sees X’s and no one else’s', async ({ path, code }) => {
    const res = await get(`${BASE}/${path}`, xToken).expect(200);
    expect(codesOf(res.body)).toEqual([`${code}-X`]);
  });

  it.each(LISTS)('$path: agent Y sees Y’s and no one else’s', async ({ path, code }) => {
    const res = await get(`${BASE}/${path}`, yToken).expect(200);
    expect(codesOf(res.body)).toEqual([`${code}-Y`]);
  });

  it.each(LISTS)('$path: an agent who nominated nothing sees nothing', async ({ path }) => {
    const res = await get(`${BASE}/${path}`, idleToken).expect(200);
    expect(res.body.data).toEqual([]);
  });

  it.each(LISTS)('$path: an agent of another workspace sees only their own', async ({ path, code }) => {
    const res = await get(`${BASE}/${path}`, foreignToken, SLUG_B).expect(200);
    expect(codesOf(res.body)).toEqual([`${code}-F`]);
  });

  it('bills: one per sent advise, with the draft to print', async () => {
    const res = await get(`${BASE}/bills`, xToken).expect(200);
    expect(blNosOf(res.body)).toEqual(['HBL-X']);
    expect(res.body.data[0]).toMatchObject({ draftStatus: 'APPROVED' });
    expect(res.body.data[0].draftId).not.toBeNull();
    expect(res.body.data[0].issuedAt).not.toBeNull();
    expect(blNosOf((await get(`${BASE}/bills`, yToken).expect(200)).body)).toEqual(['HBL-Y']);
    expect((await get(`${BASE}/bills`, idleToken).expect(200)).body.data).toEqual([]);
  });

  it('shows both sides of the booking', async () => {
    const res = await get(`${BASE}/shipments`, xToken).expect(200);
    expect(res.body.data[0]).toMatchObject({ exporterName: 'Exporter X', importerName: 'Importer X' });
  });
});

describe('the shipment only', () => {
  it('never carries the forwarder’s notes or the customer’s prices', async () => {
    for (const path of [...LISTS.map((l) => l.path), 'bills']) {
      const wire = JSON.stringify((await get(`${BASE}/${path}`, xToken).expect(200)).body);
      expect(wire, path).not.toContain(SENTINEL_REMARK);
      expect(wire, path).not.toContain('737373');
      expect(wire, path).not.toMatch(/QTN-|DN-|quotation|invoice|customerId|salesman|createdBy/i);
    }
  });

  it('leaves quotation, invoice and customer closed to the agent session', async () => {
    const count = (table: string) =>
      withAgent(tenantA, ids['agentX']!, async (db) =>
        Number(
          (await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table}`))[0]!.n,
        ),
      );
    expect(await count('quotation')).toBe(0);
    expect(await count('debit_invoice')).toBe(0);
    expect(await count('customer')).toBe(0);
    expect(await count('shipment_po')).toBe(0);
    // The base table is open to exactly the nominated booking.
    expect(await count('shipment')).toBe(1);
  });

  it('names no customer or quotation column on any agent view', async () => {
    const columns = await owner.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('agent_shipment_v', 'agent_shipping_order_v', 'agent_cargo_receipt_v',
                            'agent_advise_v', 'agent_bill_v')`;
    expect(columns.length).toBeGreaterThan(0);
    for (const c of columns) {
      expect(`${c.table_name}.${c.column_name}`).not.toMatch(
        /customer|quotation|carrier|created_by|updated_by|cancel_reason|cost|total/,
      );
    }
  });

  it('cannot write anything: the views refuse it', async () => {
    await expect(
      withAgent(tenantA, ids['agentX']!, (db) =>
        db.$executeRawUnsafe(`UPDATE agent_shipment_v SET code = 'HACKED'`),
      ),
    ).rejects.toThrow();
  });
});

describe('printing', () => {
  it('prints their own shipping order, advise, BL draft and BL copy', async () => {
    for (const path of [
      `shipping-orders/${ids['soX']}/pdf`,
      `advises/${ids['adviseX']}/pdf`,
      `bills/${ids['adviseX']}/draft-pdf`,
      `bills/${ids['adviseX']}/pdf`,
    ]) {
      const res = await get(`${BASE}/${path}`, xToken);
      expect(res.status, path).toBe(200);
      expect(res.headers['content-type'], path).toContain('application/pdf');
    }
  });

  it('prints the bill as a non-negotiable copy, never the originals', async () => {
    const res = await get(`${BASE}/bills/${ids['adviseX']}/pdf?kind=ORIGINAL`, xToken).expect(200);
    expect(res.headers['content-disposition']).toContain('-copy.pdf');
  });

  it('refuses another agent’s, our own business’s and another workspace’s as not found', async () => {
    for (const tag of ['Y', 'N', 'F']) {
      for (const path of [
        `shipping-orders/${ids[`so${tag}`]}/pdf`,
        `advises/${ids[`advise${tag}`]}/pdf`,
        `bills/${ids[`advise${tag}`]}/draft-pdf`,
        `bills/${ids[`advise${tag}`]}/pdf`,
      ]) {
        expect((await get(`${BASE}/${path}`, xToken)).status, `${tag} ${path}`).toBe(404);
      }
    }
  });

  it('has no quotation or invoice to print', async () => {
    expect((await get(`${BASE}/quotations/${ids['quotationX']}/pdf`, xToken)).status).toBe(404);
    expect((await get('/api/tenant/portal/invoices', xToken)).status).toBe(403);
  });
});

describe('permissions', () => {
  it('refuses an agent whose role does not carry Nominated Shipments', async () => {
    for (const path of [...LISTS.map((l) => l.path), 'bills']) {
      expect((await get(`${BASE}/${path}`, noRightsToken)).status, path).toBe(403);
    }
  });

  it('refuses staff, even holding every agent permission', async () => {
    for (const path of [...LISTS.map((l) => l.path), 'bills']) {
      expect((await get(`${BASE}/${path}`, staffToken)).status, path).toBe(403);
    }
  });
});

describe('the inquiry form names the nominee (staff side)', () => {
  const body = (extra: object) => ({
    inquiryDate: '2026-12-23',
    sourceId: refsA.source.toString(),
    shipmentType: 'SEA',
    customerId: refsA.customer.toString(),
    movementType: 'OUTBOUND',
    polId: refsA.pol.toString(),
    podId: refsA.pod.toString(),
    loadingType: 'FCL',
    ...extra,
  });
  const post = (payload: object) =>
    request(app)
      .post('/api/tenant/sales/inquiries')
      .set('Authorization', `Bearer ${staffToken}`)
      .set('X-Tenant-Slug', SLUG_A)
      .send(payload);

  it('asks for the agent when the box is ticked', async () => {
    const res = await post(body({ nominated: true, nomineeAgentId: '' }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('nomineeAgentId');
  });

  it('saves and returns the nominee', async () => {
    const res = await post(body({ nominated: true, nomineeAgentId: ids['agentY']!.toString() }));
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      nomineeAgentId: ids['agentY']!.toString(),
      nomineeAgentName: 'Yonder Freight',
    });
  });

  it('stores nothing when the box is unticked, whatever the dropdown held', async () => {
    const res = await post(body({ nominated: false, nomineeAgentId: ids['agentY']!.toString() }));
    expect(res.status).toBe(201);
    expect(res.body.data.nomineeAgentId).toBeNull();
  });

  it('refuses another workspace’s agent', async () => {
    const res = await post(body({ nominated: true, nomineeAgentId: ids['agentF']!.toString() }));
    expect(res.status).toBe(400);
  });

  it('offers the workspace’s own agents on the form', async () => {
    const res = await get('/api/tenant/sales/inquiry-options', staffToken).expect(200);
    const names = (res.body.data.agents as { name: string }[]).map((a) => a.name);
    expect(names).toEqual(expect.arrayContaining(['Xavier Logistics', 'Yonder Freight']));
    expect(names).not.toContain('Foreign Agent');
  });
});
