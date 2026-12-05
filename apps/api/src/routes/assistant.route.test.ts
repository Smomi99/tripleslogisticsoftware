import {
  ASSISTANT_TOPICS,
  type AssistantAnswerDto,
  assistantContactListPath,
  assistantContactPicsPath,
  type AssistantInfoDto,
  assistantListPath,
  type AssistantListPlan,
  type AssistantTopic,
  LEDGER_PARTY_TYPES,
} from '@ff/shared';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Env from '../config/env';
import type { AssistantReading } from '../lib/ai/assistant-reader';
import type * as OpenRouter from '../lib/ai/openrouter';

/**
 * The Assistant through HTTP (owner request, 2026-12-05), with a stand-in for
 * the AI that always reads the question the same way.
 *
 * The route itself returns a search, never rows; the rows come from the list
 * endpoint the search names. So the two-workspace test (CLAUDE.md §7A rule 4)
 * runs every search the Assistant can make, as Alpha, and finds nothing of
 * Beta's — even when the question names Beta's customer.
 */

const sent: OpenRouter.ChatJsonRequest[] = [];
let answer: AssistantReading;

vi.mock('../config/env', async (original) => ({
  ...(await original<typeof Env>()),
  AI_CONFIG: { apiKey: 'sk-test', model: 'a/b', fallbackModel: null, dataCollection: 'deny' },
}));
vi.mock('../lib/ai/openrouter', async (original) => ({
  ...(await original<typeof OpenRouter>()),
  chatJson: async (_config: unknown, req: OpenRouter.ChatJsonRequest, parse: (s: string) => unknown) => {
    sent.push(req);
    return { value: parse(JSON.stringify(answer)), model: 'a/b', promptTokens: 1, completionTokens: 1 };
  },
}));

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUGS = { alpha: 'assistant-alpha', beta: 'assistant-beta' } as const;
type Workspace = keyof typeof SLUGS;

interface Own {
  tenantId: bigint;
  customerName: string;
  inquiryCode: string;
  quotationCode: string;
  rateCode: string;
  /** A cheaper 40HC on the same lane, from another line. */
  cheapCode: string;
  /** A rate on the lane with no 40HC price. */
  no40Code: string;
  customerId: string;
  picName: string;
  /** The words a question would use for the workspace's own rows. */
  polName: string;
  salesName: string;
  pol: string;
  pod: string;
  carrier: string;
  salesman: string;
  /** Someone on the staff who is not the inquiry's salesperson. */
  colleague: string;
  ids: string[];
}
const own = {} as Record<Workspace, Own>;
const tokens = {} as Record<
  'alphaSuper' | 'alphaSales' | 'alphaColleague' | 'alphaManager' | 'alphaNone' | 'betaSuper',
  string
>;
/** System FCL tiers (40' HC, 20'), shared by every workspace. */
let tier40hc: { id: string; code: string };
let tier20: { id: string };

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUGS.alpha}', '${SLUGS.beta}'))`;
  for (const table of [
    'audit_log',
    'quotation',
    'inquiry',
    'freight_rate_line',
    'freight_rate',
    'customer_pic',
    'customer',
    'industry_sector',
    '"user"',
    'employee',
    'carrier',
    'port',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRawUnsafe(`DELETE FROM tenant WHERE slug IN ('${SLUGS.alpha}', '${SLUGS.beta}')`);
}

/**
 * A customer, two ports, a line, a salesperson and a colleague, an open
 * inquiry, a quotation waiting on the customer and a published 40HC rate — all
 * named after the workspace.
 */
async function makeWorkspace(key: Workspace): Promise<Own> {
  const name = key === 'alpha' ? 'Alpha' : 'Beta';
  const tag = name.slice(0, 1);
  const select = { id: true } as const;
  const { id: tenantId } = await owner.tenant.create({
    data: { name: `Assistant ${name}`, slug: SLUGS[key], country: 'Bangladesh' },
    select,
  });
  const sector = await owner.industrySector.create({ data: { tenantId, code: `ISC-${tag}`, name: `${name} Garments` }, select });
  const customerName = `${name} Apparels Ltd`;
  const customer = await owner.customer.create({
    data: {
      tenantId,
      code: `CUS-${tag}`,
      name: customerName,
      country: 'Bangladesh',
      customerType: 'EXPORTER',
      businessArea: 'OUTBOUND',
      industrySectorId: sector.id,
    },
    select,
  });
  const picName = `${name} Shipping Desk`;
  await owner.customerPic.create({
    data: {
      tenantId,
      code: `CUP-AS${tag}`,
      customerId: customer.id,
      name: picName,
      designation: 'Export manager',
      mobile: tag === 'A' ? '+8801700000001' : '+8801700000002',
      email: `desk@${name.toLowerCase()}-apparels.test`,
    },
  });
  const port = (n: string, place: string) =>
    owner.port.create({
      data: { tenantId, code: `PL-${tag}${n}`, name: `${name} ${place}`, portCode: `${tag}${place}`.slice(0, 5).toUpperCase(), country: 'Bangladesh', type: 'SEAPORT' },
      select,
    });
  const pol = await port('1', 'Harbour');
  const pod = await port('2', 'Haven');
  const lineType = await owner.carrierType.findFirstOrThrow({
    where: { tenantId: null, NOT: { name: { equals: 'Airline', mode: 'insensitive' } } },
    select,
  });
  const carrier = await owner.carrier.create({ data: { tenantId, code: `CAR-${tag}`, name: `${name} Ocean Line`, typeId: lineType.id }, select });
  const budget = await owner.carrier.create({
    data: { tenantId, code: `CAR-${tag}2`, name: `${name} Budget Line`, typeId: lineType.id },
    select,
  });
  const source = await owner.inquirySource.findFirstOrThrow({ where: { tenantId: null }, select });
  const bdt = await owner.currency.findFirstOrThrow({ where: { tenantId: null, currency: { startsWith: 'BDT' } }, select });
  const person = (n: string, personName: string) =>
    owner.employee.create({ data: { tenantId, code: `EMP-AS${tag}${n}`, name: personName, country: 'Bangladesh' }, select });
  const salesName = `${name}son Rahman`;
  const salesman = await person('1', salesName);
  const colleague = await person('2', `${name}ina Begum`);

  const inquiryCode = `INQ-2026-AS${tag}1`;
  const inquiry = await owner.inquiry.create({
    data: {
      tenantId,
      code: inquiryCode,
      seriesYear: 2026,
      inquiryDate: new Date('2026-12-01T00:00:00Z'),
      sourceId: source.id,
      shipmentType: 'SEA',
      customerId: customer.id,
      movementType: 'OUTBOUND',
      polId: pol.id,
      podId: pod.id,
      salesmanId: salesman.id,
    },
    select,
  });
  const quotationCode = `QTN-2026-AS${tag}1`;
  const quotation = await owner.quotation.create({
    data: {
      tenantId,
      code: quotationCode,
      seriesYear: 2026,
      inquiryId: inquiry.id,
      quotationDate: new Date('2026-12-02T00:00:00Z'),
      customerId: customer.id,
      shipmentType: 'SEA',
      movementType: 'OUTBOUND',
      polId: pol.id,
      podId: pod.id,
      carrierId: carrier.id,
      localCurrencyId: bdt.id,
      conversionRate: '1',
      status: 'SENT',
    },
    select,
  });
  const goodsTypes = await owner.goodsType.findMany({ where: { tenantId: null }, select, take: 2, orderBy: { id: 'asc' } });
  const rateOn = (code: string, line: bigint, goodsTypeId: bigint, lines: { tierId: bigint; buyPrice: string }[]) =>
    owner.freightRate.create({
      data: {
        tenantId,
        code,
        mode: 'SEA_FCL',
        polId: pol.id,
        podId: pod.id,
        carrierId: line,
        goodsTypeId,
        purchaseSourceType: 'CARRIER',
        purchaseCarrierId: line,
        currencyId: bdt.id,
        validFrom: new Date('2026-01-01'),
        validTo: new Date('2030-12-31'),
        status: 'PUBLISHED',
        lines: { create: lines },
      },
      select,
    });
  const rateCode = `RATE-AS${tag}1`;
  const cheapCode = `RATE-AS${tag}2`;
  const no40Code = `RATE-AS${tag}3`;
  const rate = await rateOn(rateCode, carrier.id, goodsTypes[0]!.id, [{ tierId: BigInt(tier40hc.id), buyPrice: '1234.0000' }]);
  const cheap = await rateOn(cheapCode, budget.id, goodsTypes[0]!.id, [{ tierId: BigInt(tier40hc.id), buyPrice: '999.0000' }]);
  const no40 = await rateOn(no40Code, carrier.id, goodsTypes[1]!.id, [{ tierId: BigInt(tier20.id), buyPrice: '500.0000' }]);
  return {
    tenantId,
    customerName,
    inquiryCode,
    quotationCode,
    rateCode,
    cheapCode,
    no40Code,
    customerId: customer.id.toString(),
    picName,
    polName: `${name} Harbour`,
    salesName,
    pol: pol.id.toString(),
    pod: pod.id.toString(),
    carrier: carrier.id.toString(),
    salesman: salesman.id.toString(),
    colleague: colleague.id.toString(),
    ids: [customer.id, pol.id, pod.id, carrier.id, budget.id, salesman.id, colleague.id, inquiry.id, quotation.id, rate.id, cheap.id, no40.id].map(String),
  };
}

async function token(
  key: Workspace,
  code: string,
  permissions: string[],
  isSuperadmin = false,
  employeeId: string | null = null,
): Promise<string> {
  const { tenantId } = own[key];
  const { id } = await owner.user.create({
    data: {
      tenantId,
      code,
      username: code.toLowerCase(),
      email: `${code}@assistant.test`,
      passwordHash: 'x',
      isSuperadmin,
      employeeId: employeeId === null ? null : BigInt(employeeId),
    },
    select: { id: true },
  });
  return signAccessToken({ sub: id.toString(), tenantId: tenantId.toString(), isSuperadmin, permissions, tokenVersion: 0 });
}

beforeAll(async () => {
  await cleanup();
  const tier = await owner.rateTier.findFirstOrThrow({
    where: { tenantId: null, mode: 'SEA_FCL', containerSize: { code: '40HC' } },
    select: { id: true, containerSize: { select: { code: true } } },
  });
  tier40hc = { id: tier.id.toString(), code: tier.containerSize!.code };
  const small = await owner.rateTier.findFirstOrThrow({
    where: { tenantId: null, mode: 'SEA_FCL', containerSize: { code: '20STD' } },
    select: { id: true },
  });
  tier20 = { id: small.id.toString() };
  own.alpha = await makeWorkspace('alpha');
  own.beta = await makeWorkspace('beta');
  tokens.alphaSuper = await token('alpha', 'USR-ASA', [], true);
  tokens.alphaSales = await token('alpha', 'USR-ASS', ['SALES.INQUIRY.VIEW']);
  // Sees the quotations they made or sold, not everyone's (no VIEW_ALL).
  tokens.alphaColleague = await token('alpha', 'USR-ASC', ['CUSTOMER_SERVICE.QUOTATION.VIEW'], false, own.alpha.colleague);
  // The salesperson, who may see everyone's quotations.
  tokens.alphaManager = await token(
    'alpha',
    'USR-ASM',
    ['CUSTOMER_SERVICE.QUOTATION.VIEW', 'CUSTOMER_SERVICE.QUOTATION.VIEW_ALL'],
    false,
    own.alpha.salesman,
  );
  tokens.alphaNone = await token('alpha', 'USR-ASN', ['SETTING.SEA_AIR_PORT.VIEW']);
  tokens.betaSuper = await token('beta', 'USR-ASB', [], true);
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

beforeEach(() => {
  sent.length = 0;
  answer = blank('QUOTATION');
});

function blank(topic: AssistantTopic | 'NONE'): AssistantReading {
  return {
    topic,
    status: null,
    group: null,
    shipmentType: null,
    fromDate: null,
    toDate: null,
    expiresFrom: null,
    expiresTo: null,
    origin: null,
    destination: null,
    salesperson: null,
    carrier: null,
    containerSize: null,
    rateMode: null,
    cheapest: false,
    code: null,
    search: null,
    mine: false,
    partyType: null,
    due: null,
    invoiceKind: null,
    stage: null,
  };
}

const get = (path: string, bearer: string, slug: string = SLUGS.alpha) =>
  request(app).get(`/api/tenant${path}`).set('Authorization', `Bearer ${bearer}`).set('X-Tenant-Slug', slug);
const ask = (body: object, bearer = tokens.alphaSuper, slug: string = SLUGS.alpha) =>
  request(app)
    .post('/api/tenant/assistant/ask')
    .set('Authorization', `Bearer ${bearer}`)
    .set('X-Tenant-Slug', slug)
    .send(body);

const QUOTATION_BARE = {
  topic: 'QUOTATION',
  status: null,
  pol: null,
  pod: null,
  salesperson: null,
  validFrom: null,
  validTo: null,
  search: null,
  mine: false,
} as const;
const LIST_BARE = {
  tab: null,
  status: null,
  shipmentType: null,
  pol: null,
  pod: null,
  salesperson: null,
  fromDate: null,
  toDate: null,
  search: null,
  mine: false,
} as const;
const RATE_BARE = { topic: 'RATE', pol: null, pod: null, carrier: null, size: null, search: null } as const;

/**
 * Every search the Assistant can make: with no filter, and with every filter
 * it has, pointing at the rows of `rows` — the person's own workspace, or the
 * other one, as a crafted request would.
 */
function plans(rows: Own): AssistantListPlan[] {
  const ref = (id: string) => ({ id, name: 'x', asked: 'x' });
  const lane = { pol: ref(rows.pol), pod: ref(rows.pod) };
  const range = { fromDate: '2026-11-01', toDate: '2026-12-31' };
  const bare: AssistantListPlan[] = [
    QUOTATION_BARE,
    { topic: 'INQUIRY', ...LIST_BARE },
    { topic: 'BOOKING', ...LIST_BARE },
    { ...RATE_BARE, mode: 'SEA_FCL' },
    { ...RATE_BARE, mode: 'SEA_LCL' },
    { ...RATE_BARE, mode: 'AIR' },
    { topic: 'AWAITING_INVOICE', stage: null, shipmentType: null, search: null },
    { topic: 'DEBIT_INVOICE', status: null, kind: null, fromDate: null, toDate: null, search: null },
    { topic: 'BALANCE', partyType: null, search: null },
    { topic: 'LEAD_FOLLOWUP', due: null, search: null, mine: false },
  ];
  const full: AssistantListPlan[] = [
    { ...QUOTATION_BARE, status: 'SENT', ...lane, salesperson: ref(rows.salesman), validFrom: '2026-01-01', validTo: '2030-12-31', search: 'Apparels' },
    { topic: 'INQUIRY', ...LIST_BARE, tab: 'ACTIVE', shipmentType: 'SEA', ...lane, ...range, search: 'Apparels', mine: true },
    { topic: 'INQUIRY', ...LIST_BARE, status: 'OPEN', shipmentType: 'SEA', ...lane, salesperson: ref(rows.salesman), ...range, search: 'Apparels' },
    { topic: 'BOOKING', ...LIST_BARE, tab: 'ACTIVE', shipmentType: 'AIR', ...lane, ...range, search: 'Apparels', mine: true },
    { topic: 'BOOKING', ...LIST_BARE, status: 'VESSEL_PROPOSED', shipmentType: 'SEA', ...lane, salesperson: ref(rows.salesman), ...range, search: 'Apparels' },
    { ...RATE_BARE, mode: 'SEA_FCL', ...lane, carrier: ref(rows.carrier), size: ref(tier40hc.id) },
    { ...RATE_BARE, mode: 'SEA_FCL', search: 'Ocean' },
    { topic: 'AWAITING_INVOICE', stage: 'READY', shipmentType: 'SEA', search: 'Apparels' },
    { topic: 'DEBIT_INVOICE', status: 'UNPAID', kind: 'FREIGHT', ...range, search: 'Apparels' },
    { topic: 'BALANCE', partyType: 'CUSTOMER', search: 'Apparels' },
    { topic: 'LEAD_FOLLOWUP', due: 'OVERDUE', search: 'Apparels', mine: false },
    { topic: 'LEAD_FOLLOWUP', due: null, search: null, mine: true },
    { ...QUOTATION_BARE, mine: true },
    { ...QUOTATION_BARE, search: rows.quotationCode, code: rows.quotationCode },
    { ...RATE_BARE, mode: 'SEA_FCL', ...lane, size: ref(tier40hc.id), cheapest: true },
  ];
  return [...bare, ...full];
}

describe('GET /assistant', () => {
  it('names the lists each person may ask about', async () => {
    const all = await get('/assistant', tokens.alphaSuper);
    expect(all.status).toBe(200);
    expect(all.body.data as AssistantInfoDto).toEqual({
      enabled: true,
      topics: [...ASSISTANT_TOPICS],
      rateModes: ['SEA_FCL', 'SEA_LCL', 'AIR'],
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      // No employee record: nothing of their own to narrow to.
      myDayMine: false,
    });

    const sales = await get('/assistant', tokens.alphaSales);
    expect(sales.body.data as AssistantInfoDto).toMatchObject({ enabled: true, topics: ['INQUIRY'], rateModes: [] });

    // An employee who sees everyone's quotations may narrow My day to their own;
    // one who sees only their own has nothing to narrow.
    expect((await get('/assistant', tokens.alphaManager)).body.data.myDayMine).toBe(true);
    expect((await get('/assistant', tokens.alphaColleague)).body.data.myDayMine).toBe(false);
  });

  it('is closed to someone who may open none of the lists', async () => {
    expect((await get('/assistant', tokens.alphaNone)).status).toBe(403);
    expect((await ask({ question: 'Unpaid invoices' }, tokens.alphaNone)).status).toBe(403);
    expect(sent).toEqual([]);
  });
});

describe('POST /assistant/ask', () => {
  it('turns the question into a search, and sends the AI nothing but the question', async () => {
    answer = { ...blank('QUOTATION'), status: 'SENT' };
    const res = await ask({ question: 'Which quotations are waiting?' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data as AssistantAnswerDto).toEqual({
      kind: 'SEARCH',
      plan: { ...QUOTATION_BARE, status: 'SENT' },
      notes: [],
    });

    const [req] = sent;
    const everything = JSON.stringify(req);
    for (const workspace of [own.alpha, own.beta]) {
      for (const word of [
        workspace.customerName,
        workspace.inquiryCode,
        workspace.quotationCode,
        workspace.rateCode,
        workspace.polName,
        workspace.salesName,
        'Ocean Line',
        'Assistant Alpha',
      ]) {
        expect(everything).not.toContain(word);
      }
    }
  });

  it('offers the AI only the lists this person may open', async () => {
    answer = { ...blank('INQUIRY'), group: 'ACTIVE' };
    const res = await ask({ question: 'Open inquiries' }, tokens.alphaSales);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const schema = sent[0]!.schema as { properties: { topic: { enum: string[] } } };
    expect(schema.properties.topic.enum).toEqual(['NONE', 'INQUIRY']);
    expect(sent[0]!.system).not.toContain('- QUOTATION:');
  });

  it('matches the words to this workspace’s own ports, staff and lines, and never the other’s', async () => {
    answer = { ...blank('RATE'), origin: own.alpha.polName, carrier: 'Alpha Ocean Line', containerSize: '40 high cube' };
    const res = await ask({ question: `40HC rates from ${own.alpha.polName} on Alpha Ocean Line` });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data as AssistantAnswerDto).toEqual({
      kind: 'SEARCH',
      plan: {
        topic: 'RATE',
        mode: 'SEA_FCL',
        pol: { id: own.alpha.pol, name: own.alpha.polName, asked: own.alpha.polName },
        pod: null,
        carrier: { id: own.alpha.carrier, name: 'Alpha Ocean Line', asked: 'Alpha Ocean Line' },
        size: { id: tier40hc.id, name: tier40hc.code, asked: '40 high cube' },
        search: null,
      },
      notes: [],
    });

    answer = { ...blank('QUOTATION'), salesperson: 'Alphason' };
    const theirs = await ask({ question: 'Alphason’s quotations' });
    expect(theirs.body.data.plan.salesperson).toEqual({ id: own.alpha.salesman, name: own.alpha.salesName, asked: 'Alphason' });

    // Beta asks about Alpha's port and salesperson: not in Beta's lists.
    answer = { ...blank('QUOTATION'), origin: own.alpha.polName, salesperson: 'Alphason' };
    const beta = await ask({ question: 'from Alpha Harbour, Alphason’s' }, tokens.betaSuper, SLUGS.beta);
    expect(beta.status, JSON.stringify(beta.body)).toBe(200);
    expect(beta.body.data.plan).toMatchObject({ pol: null, salesperson: null });
    expect(beta.body.data.notes).toHaveLength(2);
  });

  it('says so when the question is not about a list', async () => {
    answer = blank('NONE');
    const res = await ask({ question: 'How do I make an invoice?' });
    expect(res.body.data as AssistantAnswerDto).toEqual({ kind: 'NOT_UNDERSTOOD' });
  });

  it('takes a follow-up on the last search, and refuses one that is not a search', async () => {
    const previous = { question: 'Which quotations are waiting?', plan: { ...QUOTATION_BARE, status: 'SENT' } };
    answer = { ...blank('QUOTATION'), status: 'SENT', search: 'Alpha' };
    const res = await ask({ question: 'only Alpha', previous });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(sent[0]!.user).toContain('<previous>');

    const bad = await ask({ question: 'only Alpha', previous: { ...previous, plan: { topic: 'PAYROLL' } } });
    expect(bad.status).toBe(400);
  });

  it('turns away an empty question before asking the AI', async () => {
    const res = await ask({ question: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.error.fields.question).toEqual(['Type a question first.']);
    expect((await ask({ question: 'x'.repeat(501) })).status).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe('the searches it makes (§7A rule 4)', () => {
  it('runs on every list it names, and finds nothing of the other workspace', async () => {
    for (const [bearer, slug, other] of [
      [tokens.alphaSuper, SLUGS.alpha, own.beta],
      [tokens.betaSuper, SLUGS.beta, own.alpha],
    ] as const) {
      for (const plan of [...plans(other), ...plans(own[slug === SLUGS.alpha ? 'alpha' : 'beta'])]) {
        const res = await get(`${assistantListPath(plan, 1, 10)}`, bearer, slug);
        expect(res.status, `${plan.topic}: ${JSON.stringify(res.body)}`).toBe(200);
        const body = JSON.stringify(res.body.data);
        for (const word of [other.customerName, other.inquiryCode, other.quotationCode, other.rateCode]) {
          expect(body, plan.topic).not.toContain(word);
        }
        const ids = new Set([...body.matchAll(/"(\d+)"/g)].map((m) => m[1]));
        for (const id of other.ids) expect(ids, plan.topic).not.toContain(id);
      }

      // Contacts: every contact list, asked for the other's customer, and the
      // other's customer's contact persons by id.
      for (const partyType of LEDGER_PARTY_TYPES) {
        const contact = { topic: 'CONTACT', partyType, search: other.customerName } as const;
        const list = await get(assistantContactListPath(contact, partyType, 3), bearer, slug);
        expect(list.status, `${partyType}: ${JSON.stringify(list.body)}`).toBe(200);
        expect(list.body.data, partyType).toEqual([]);
      }
      const pics = await get(assistantContactPicsPath('CUSTOMER', other.customerId), bearer, slug);
      expect(pics.status).toBe(404);
      expect(JSON.stringify(pics.body)).not.toContain(other.picName);
    }
  });

  it('finds the workspace’s own record, and none when the question names the other’s customer', async () => {
    const waiting: AssistantListPlan = { ...QUOTATION_BARE, status: 'SENT' };
    const mine = await get(assistantListPath(waiting, 1, 10), tokens.alphaSuper);
    expect(mine.body.data.map((q: { code: string }) => q.code)).toEqual([own.alpha.quotationCode]);

    const theirs = await get(assistantListPath({ ...waiting, search: own.beta.customerName }, 1, 10), tokens.alphaSuper);
    expect(theirs.body.data).toEqual([]);
    expect(theirs.body.meta.total).toBe(0);
  });
});

describe('the new filters on the lists', () => {
  const ref = (id: string) => ({ id, name: 'x', asked: 'x' });
  const codes = (res: { body: { data: { code: string }[] } }) => res.body.data.map((row) => row.code);

  it('narrows quotations, inquiries and rates by lane, salesperson and validity', async () => {
    const quotations = (plan: Partial<Extract<AssistantListPlan, { topic: 'QUOTATION' }>>) =>
      get(assistantListPath({ ...QUOTATION_BARE, ...plan }, 1, 10), tokens.alphaSuper);
    expect(codes(await quotations({ pol: ref(own.alpha.pol), salesperson: ref(own.alpha.salesman) }))).toEqual([
      own.alpha.quotationCode,
    ]);
    expect(codes(await quotations({ pol: ref(own.alpha.pod) }))).toEqual([]);
    expect(codes(await quotations({ salesperson: ref(own.alpha.colleague) }))).toEqual([]);

    const inquiries = await get(
      assistantListPath({ topic: 'INQUIRY', ...LIST_BARE, pod: ref(own.alpha.pod), salesperson: ref(own.alpha.salesman) }, 1, 10),
      tokens.alphaSuper,
    );
    expect(codes(inquiries)).toEqual([own.alpha.inquiryCode]);

    const rates = await get(
      assistantListPath({ ...RATE_BARE, mode: 'SEA_FCL', pol: ref(own.alpha.pol), carrier: ref(own.alpha.carrier) }, 1, 10),
      tokens.alphaSuper,
    );
    expect(rates.status, JSON.stringify(rates.body)).toBe(200);
    // That line's two rates on the lane; the other line's cheaper one is not among them.
    expect(codes(rates).sort()).toEqual([own.alpha.rateCode, own.alpha.no40Code].sort());
  });

  it('keeps a searcher to the quotations they may see (a search used to widen it)', async () => {
    // The colleague neither made nor sold Alpha's quotation.
    const search = assistantListPath({ ...QUOTATION_BARE, search: 'Apparels' }, 1, 10);
    expect(codes(await get(search, tokens.alphaSuper))).toEqual([own.alpha.quotationCode]);
    const colleague = await get(search, tokens.alphaColleague);
    expect(colleague.status, JSON.stringify(colleague.body)).toBe(200);
    expect(colleague.body.data).toEqual([]);
  });
});

describe('looking up, comparing and narrowing', () => {
  const ref = (id: string) => ({ id, name: 'x', asked: 'x' });
  const codes = (res: { body: { data: { code: string }[] } }) => res.body.data.map((row) => row.code);

  it('turns a code into a search for that record', async () => {
    // The seeded code is not of the series, so it is searched as typed.
    answer = { ...blank('QUOTATION'), code: own.alpha.quotationCode };
    const typed = await ask({ question: `open ${own.alpha.quotationCode}` });
    expect(typed.body.data.plan).toMatchObject({ topic: 'QUOTATION', search: own.alpha.quotationCode });

    answer = { ...blank('NONE'), code: 'BK-0123' };
    const booking = await ask({ question: 'where is BK-0123?' });
    expect(booking.status, JSON.stringify(booking.body)).toBe(200);
    expect(booking.body.data.plan).toMatchObject({ topic: 'BOOKING', code: expect.stringMatching(/^BKG-\d{4}-000123$/) });
  });

  it('finds a contact person through the company', async () => {
    answer = { ...blank('CONTACT'), search: 'Alpha Apparels' };
    const res = await ask({ question: 'phone number of Alpha Apparels' });
    expect(res.body.data).toEqual({
      kind: 'SEARCH',
      plan: { topic: 'CONTACT', partyType: null, search: 'Alpha Apparels' },
      notes: [],
    });
    const plan = res.body.data.plan;
    const companies = await get(assistantContactListPath(plan, 'CUSTOMER', 3), tokens.alphaSuper);
    expect(companies.body.data.map((c: { id: string }) => c.id)).toEqual([own.alpha.customerId]);
    const pics = await get(assistantContactPicsPath('CUSTOMER', own.alpha.customerId), tokens.alphaSuper);
    expect(pics.body.data).toEqual([
      expect.objectContaining({ name: own.alpha.picName, mobile: '+8801700000001', designation: 'Export manager' }),
    ]);
  });

  it('puts the cheapest rate first, and leaves out a rate with no price for the size', async () => {
    const lane = { pol: ref(own.alpha.pol), pod: ref(own.alpha.pod) };
    const cheapest = await get(
      assistantListPath({ ...RATE_BARE, mode: 'SEA_FCL', ...lane, size: ref(tier40hc.id), cheapest: true }, 1, 10),
      tokens.alphaSuper,
    );
    expect(cheapest.status, JSON.stringify(cheapest.body)).toBe(200);
    expect(codes(cheapest)).toEqual([own.alpha.cheapCode, own.alpha.rateCode]);
    expect(cheapest.body.meta.total).toBe(2);
    // Paged in that order.
    const second = await get(
      assistantListPath({ ...RATE_BARE, mode: 'SEA_FCL', ...lane, size: ref(tier40hc.id), cheapest: true }, 2, 1),
      tokens.alphaSuper,
    );
    expect(codes(second)).toEqual([own.alpha.rateCode]);
    // By lane, every rate is there.
    const byLane = await get(assistantListPath({ ...RATE_BARE, mode: 'SEA_FCL', ...lane }, 1, 10), tokens.alphaSuper);
    expect(codes(byLane).sort()).toEqual([own.alpha.rateCode, own.alpha.cheapCode, own.alpha.no40Code].sort());
  });

  it('narrows quotations to the person’s own on request, even for someone who may see all', async () => {
    const mine = assistantListPath({ ...QUOTATION_BARE, mine: true }, 1, 10);
    const all = assistantListPath(QUOTATION_BARE, 1, 10);
    // The salesperson of Alpha's inquiry.
    expect(codes(await get(mine, tokens.alphaManager))).toEqual([own.alpha.quotationCode]);
    expect(codes(await get(all, tokens.alphaManager))).toEqual([own.alpha.quotationCode]);
    // A superadmin with no employee record made none of them.
    expect(codes(await get(mine, tokens.alphaSuper))).toEqual([]);
    expect(codes(await get(all, tokens.alphaSuper))).toEqual([own.alpha.quotationCode]);
    // "false" is not read as true.
    expect(codes(await get('/cs/quotations?mine=false', tokens.alphaSuper))).toEqual([own.alpha.quotationCode]);
  });
});
