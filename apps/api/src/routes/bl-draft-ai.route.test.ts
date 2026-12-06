import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Env from '../config/env';
import type { BlExtraction } from '../lib/ai/bl-reader';
import type * as OpenRouter from '../lib/ai/openrouter';

/**
 * Fill from shipping instruction through HTTP (owner request, 2026-12-06).
 *
 * The AI is a stand-in that records what it was sent and answers the same
 * thing every time. What is pinned is the road to it: who may take it (CREATE
 * before a draft exists, EDIT after), that a draft past editing or a booking
 * not ready is turned away before any AI call, that the booking is compared
 * and never sent, and that one workspace cannot read against another's
 * booking (CLAUDE.md §7A rule 4).
 */

const sent: OpenRouter.ChatJsonRequest[] = [];

const ANSWER: BlExtraction = {
  shipper: 'NEW SHIPPER LTD\nPLOT 9, EPZ',
  consignee: 'TO ORDER',
  notifyParty: 'NORD TEXTIL GMBH',
  alsoNotifyParty: null,
  exportReferences: 'EXP NO 1234',
  pointCountryOfOrigin: 'BANGLADESH',
  placeOfReceipt: null,
  portOfLoading: 'PORT CEDAR',
  portOfDischarge: null,
  placeOfDelivery: null,
  serviceMode: null,
  vesselVoyage: null,
  marksAndNumbers: 'NORD',
  goodsDescription: '1,250 CARTONS T-SHIRTS',
  totalPackages: 1250,
  grossWeightKg: 12500,
  measurementCbm: null,
  chargeableWeightKg: null,
  containerCount: 2,
  containers: [
    { containerNo: 'ZZZU1000001', sealNo: 'S-1', size: '40HC', packages: null, grossWeightKg: null, cbm: null },
    { containerNo: 'ZZZU1000002', sealNo: 'S-9', size: '40HC', packages: null, grossWeightKg: null, cbm: null },
  ],
  freightTerms: 'PREPAID',
  freightPayableAt: null,
  originalBlCount: 3,
  billCount: null,
  otherInstructions: ['Telex release at destination.'],
};

vi.mock('../config/env', async (original) => ({
  ...(await original<typeof Env>()),
  AI_CONFIG: { apiKey: 'sk-test', model: 'a/b', fallbackModel: null, dataCollection: 'deny' },
}));
vi.mock('../lib/ai/openrouter', async (original) => ({
  ...(await original<typeof OpenRouter>()),
  chatJson: async (_config: unknown, req: OpenRouter.ChatJsonRequest, parse: (s: string) => unknown) => {
    sent.push(req);
    return { value: parse(JSON.stringify(ANSWER)), model: 'a/b', promptTokens: 1, completionTokens: 1 };
  },
}));
// A queued letter would be picked up by a running dev server's worker.
vi.mock('../lib/email-queue', async (original) => ({
  ...(await original<typeof import('../lib/email-queue')>()),
  queueMail: vi.fn(async () => ({ queued: true })),
}));

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUG_A = 'blai-alpha';
const SLUG_B = 'blai-beta';
const YEAR = new Date().getUTCFullYear();
const TODAY = new Date().toISOString().slice(0, 10);

interface World {
  slug: string;
  tenantId: bigint;
  superToken: string;
  /** BL draft VIEW and CREATE. */
  creatorToken: string;
  /** BL draft VIEW and EDIT. */
  editorToken: string;
  viewerToken: string;
  polId: bigint;
  podId: bigint;
  /** Its advise has gone out: a bill can be drafted. */
  ready: bigint;
  /** No advise yet: nothing to draft. */
  early: bigint;
}

let A: World;
let B: World;
let bdt: bigint;
let modeId: bigint;
let fob: bigint;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  for (const table of [
    'audit_log',
    'bl_draft_container',
    'bl_draft',
    'shipment_advise_booking',
    'shipment_advise',
    'shipment',
    'vessel',
    'quotation',
    'inquiry',
    'customer',
    'carrier',
    'port',
    'industry_sector',
    'email_log',
    'user',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRaw`DELETE FROM tenant WHERE slug IN (${SLUG_A}, ${SLUG_B})`;
}

async function makeWorld(slug: string, tag: string): Promise<World> {
  const { id: tenantId } = await owner.tenant.create({
    data: { name: `BL AI ${tag}`, slug, country: 'Bangladesh', currencyId: bdt },
    select: { id: true },
  });
  const token = async (code: string, isSuperadmin: boolean, permissions: string[]) => {
    const { id } = await owner.user.create({
      data: {
        tenantId,
        code,
        username: `${code.toLowerCase()}-${slug}`,
        email: `${code.toLowerCase()}@${slug}.test`,
        passwordHash: 'x',
        isSuperadmin,
      },
      select: { id: true },
    });
    return signAccessToken({
      sub: id.toString(),
      tenantId: tenantId.toString(),
      isSuperadmin,
      permissions,
      tokenVersion: 0,
    });
  };

  const sector = await owner.industrySector.create({
    data: { tenantId, code: `ISC-${tag}`, name: `Garments ${tag}` },
    select: { id: true },
  });
  const customer = await owner.customer.create({
    data: {
      tenantId,
      code: `CUS-${tag}`,
      name: `Secret Exporter ${tag}`,
      country: 'Bangladesh',
      customerType: 'EXPORTER',
      businessArea: 'OUTBOUND',
      industrySectorId: sector.id,
    },
    select: { id: true },
  });
  const port = async (n: string, name: string) =>
    (
      await owner.port.create({
        data: {
          tenantId,
          code: `PL-${tag}${n}`,
          name,
          portCode: `Q${tag}${n}`,
          country: 'Bangladesh',
          type: 'SEAPORT',
        },
        select: { id: true },
      })
    ).id;
  const polId = await port('1', `Port Alder ${tag}`);
  const podId = await port('2', `Port Birch ${tag}`);
  // Where the stand-in's instruction says the cargo loads: on the list, and not this bill's.
  await port('3', 'Port Cedar');

  const carrierType = await owner.carrierType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const carrier = await owner.carrier.create({
    data: { tenantId, code: `CAR-${tag}`, name: `Ocean Line ${tag}`, typeId: carrierType.id },
    select: { id: true },
  });
  const vessel = await owner.vessel.create({
    data: { tenantId, code: `VSL-${tag}`, name: `Mariner ${tag}`, carrierId: carrier.id },
    select: { id: true },
  });
  const source = await owner.inquirySource.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const inquiry = await owner.inquiry.create({
    data: {
      tenantId,
      code: `INQ-${YEAR}-7${tag}0001`,
      seriesYear: YEAR,
      inquiryDate: new Date(`${TODAY}T00:00:00Z`),
      sourceId: source.id,
      shipmentType: 'SEA',
      customerId: customer.id,
      movementType: 'OUTBOUND',
      polId,
      podId,
    },
    select: { id: true },
  });
  const quotation = await owner.quotation.create({
    data: {
      tenantId,
      code: `QTN-${YEAR}-7${tag}0001`,
      seriesYear: YEAR,
      inquiryId: inquiry.id,
      quotationDate: new Date(`${TODAY}T00:00:00Z`),
      customerId: customer.id,
      shipmentType: 'SEA',
      movementType: 'OUTBOUND',
      polId,
      podId,
      carrierId: carrier.id,
      localCurrencyId: bdt,
      conversionRate: '1',
      status: 'ACCEPTED',
    },
    select: { id: true },
  });

  const booking = async (n: number, status: 'ADVISED' | 'CARGO_RECEIVED') =>
    (
      await owner.shipment.create({
        data: {
          tenantId,
          code: `BKG-${YEAR}-7${tag}000${n}`,
          seriesYear: YEAR,
          quotationId: quotation.id,
          shipmentType: 'SEA',
          customerId: customer.id,
          carrierId: carrier.id,
          polId,
          podId,
          loadingType: 'FCL',
          tosId: fob,
          modeId,
          placeOfReceipt: 'Dhaka CFS',
          exporterName: `Secret Exporter ${tag}`,
          exporterAddress: '12 Hidden Road, Dhaka',
          importerName: `Hamburg Import ${tag}`,
          importerAddress: '4 Hafenstrasse, Hamburg',
          status,
        },
        select: { id: true },
      })
    ).id;
  const ready = await booking(1, 'ADVISED');
  const early = await booking(2, 'CARGO_RECEIVED');

  // Made the way the advise route makes one: a draft, its booking, then sent.
  const advise = await owner.shipmentAdvise.create({
    data: {
      tenantId,
      code: `SA-${YEAR}-7${tag}0001`,
      seriesYear: YEAR,
      shipmentId: ready,
      carrierId: carrier.id,
      transitType: 'DIRECT',
      firstVesselId: vessel.id,
      voyageNo: `V-${tag}1`,
      polId,
      podId,
      houseBlNo: `HBLSECRET${tag}${YEAR}1`,
      mblNo: `MBL-${tag}-1`,
      status: 'DRAFT',
    },
    select: { id: true },
  });
  await owner.shipmentAdviseBooking.create({ data: { tenantId, adviseId: advise.id, shipmentId: ready } });
  await owner.shipmentAdvise.update({ where: { id: advise.id }, data: { status: 'SENT', sentAt: new Date() } });

  return {
    slug,
    tenantId,
    superToken: await token(`USR-S${tag}`, true, []),
    creatorToken: await token(`USR-C${tag}`, false, ['DOCUMENTATION.BL_DRAFT.VIEW', 'DOCUMENTATION.BL_DRAFT.CREATE']),
    editorToken: await token(`USR-E${tag}`, false, ['DOCUMENTATION.BL_DRAFT.VIEW', 'DOCUMENTATION.BL_DRAFT.EDIT']),
    viewerToken: await token(`USR-V${tag}`, false, ['DOCUMENTATION.BL_DRAFT.VIEW']),
    polId,
    podId,
    ready,
    early,
  };
}

beforeAll(async () => {
  bdt = (
    await owner.currency.findFirstOrThrow({
      where: { tenantId: null, currency: { startsWith: 'BDT' } },
      select: { id: true },
    })
  ).id;
  modeId = (await owner.mode.findFirstOrThrow({ where: { tenantId: null, code: 'CY/CY' }, select: { id: true } })).id;
  fob = (await owner.tos.findFirstOrThrow({ where: { tenantId: null, code: 'FOB' }, select: { id: true } })).id;
  await cleanup();
  A = await makeWorld(SLUG_A, 'A');
  B = await makeWorld(SLUG_B, 'B');
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

beforeEach(() => {
  sent.length = 0;
});

const as = (world: World, token: string) => ({
  get: (path: string) =>
    request(app).get(`/api/tenant${path}`).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', world.slug),
  post: (path: string) =>
    request(app).post(`/api/tenant${path}`).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', world.slug),
});

const readPath = (booking: bigint) => `/documentation/bookings/${booking}/bl-draft/read-message`;
const INSTRUCTION = 'SHIPPING INSTRUCTION\nShipper: NEW SHIPPER LTD\nPort of loading: PORT CEDAR\nFreight prepaid';

describe('GET /documentation/bl-draft-reader', () => {
  it('tells who may fill a draft whether the button shows, and no one else', async () => {
    const res = await as(A, A.creatorToken).get('/documentation/bl-draft-reader');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ aiEnabled: true });
    expect((await as(A, A.editorToken).get('/documentation/bl-draft-reader')).status).toBe(200);
    expect((await as(A, A.viewerToken).get('/documentation/bl-draft-reader')).status).toBe(403);
  });
});

describe('POST /documentation/bookings/:id/bl-draft/read-message', () => {
  it('reads the instruction against the booking, and sends nothing of the booking', async () => {
    const res = await as(A, A.creatorToken).post(readPath(A.ready)).field('text', INSTRUCTION);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.data.values).toEqual({
      shipperText: 'NEW SHIPPER LTD\nPLOT 9, EPZ',
      consigneeText: 'TO ORDER',
      notifyText: 'NORD TEXTIL GMBH',
      exportReferences: 'EXP NO 1234',
      pointCountryOfOrigin: 'BANGLADESH',
      marksAndNumbers: 'NORD',
      packagesDescription: '1,250 CARTONS T-SHIRTS',
      grossWeightKg: '12500',
      originalBlCount: '3',
    });
    expect(res.body.data.notes).toEqual([
      "Port of loading: the instruction says Port Cedar, but this bill's is Port Alder A, from the shipment advise.",
      'The instruction lists 2 containers. This booking has no final load plan yet, so the containers and seals could not be checked.',
      "Freight: the instruction says prepaid, but the booking's terms of shipment (FOB) print it as collect. Change the terms on the booking if the instruction is right.",
    ]);
    expect(res.body.data.instructions).toEqual(['Telex release at destination.']);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.user).toContain('Shipper: NEW SHIPPER LTD');
    const everything = JSON.stringify(sent[0]);
    for (const secret of ['Secret Exporter', 'Hidden Road', 'Port Alder', 'HBLSECRET', 'FOB', 'Mariner A']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('turns away whoever could not save the result, before any AI call', async () => {
    expect((await as(A, A.viewerToken).post(readPath(A.ready)).field('text', INSTRUCTION)).status).toBe(403);
    // No draft yet: filling one in is creating it.
    expect((await as(A, A.editorToken).post(readPath(A.ready)).field('text', INSTRUCTION)).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('turns away a booking with nothing to draft yet, saying why', async () => {
    const res = await as(A, A.creatorToken).post(readPath(A.early)).field('text', INSTRUCTION);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('BL_NOT_READY');
    expect(res.body.error.message).toContain('has no sent shipment advise yet');
    expect(sent).toHaveLength(0);
  });

  it('asks for the instruction when nothing came', async () => {
    const res = await as(A, A.creatorToken).post(readPath(A.ready)).field('text', '  ');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("Paste the shipper's instruction or add a file first.");
    expect(sent).toHaveLength(0);
  });

  it("cannot read against another workspace's booking (§7A rule 4)", async () => {
    const res = await as(A, A.creatorToken).post(readPath(B.ready)).field('text', INSTRUCTION);
    expect(res.status).toBe(404);
    const superRes = await as(A, A.superToken).post(readPath(B.ready)).field('text', INSTRUCTION);
    expect(superRes.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it('once a draft exists: compares its containers, needs EDIT, and stops at approval', async () => {
    const made = await as(A, A.superToken).post(`/documentation/bookings/${A.ready}/bl-draft`).send({
      shipperText: 'Secret Exporter A\n12 Hidden Road, Dhaka',
      consigneeText: 'Hamburg Import A',
      notifyText: 'Same as consignee',
      preCarriageByModeId: modeId.toString(),
      placeOfReceipt: 'Dhaka CFS',
      polId: A.polId.toString(),
      podId: A.podId.toString(),
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const draftId = BigInt(made.body.data.id as string);
    // The load plans' snapshot, as Make BL draft writes it from a final plan.
    await owner.blDraftContainer.createMany({
      data: [
        { tenantId: A.tenantId, blDraftId: draftId, containerNo: 'ZZZU1000001', sealNo: 'S-1', ctnQty: 600 },
        { tenantId: A.tenantId, blDraftId: draftId, containerNo: 'ZZZU1000002', sealNo: 'S-2', ctnQty: 650 },
      ],
    });

    expect((await as(A, A.creatorToken).post(readPath(A.ready)).field('text', INSTRUCTION)).status).toBe(403);

    const res = await as(A, A.editorToken).post(readPath(A.ready)).field('text', INSTRUCTION);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.notes).toContain("ZZZU1000002: the instruction's seal is S-9, the load plan's is S-2.");
    expect(res.body.data.notes.join(' ')).not.toContain('no final load plan');
    expect(res.body.data.notes.join(' ')).not.toContain('Packages:');

    const approved = await as(A, A.superToken).post(`/documentation/bl-drafts/${draftId}/approve`).send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    sent.length = 0;
    const late = await as(A, A.editorToken).post(readPath(A.ready)).field('text', INSTRUCTION);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('BL_DRAFT_SETTLED');
    expect(sent).toHaveLength(0);
  });
});
