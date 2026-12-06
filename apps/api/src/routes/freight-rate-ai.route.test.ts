import type { RateReadResultDto } from '@ff/shared';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Env from '../config/env';
import type * as OpenRouter from '../lib/ai/openrouter';
import type { BreakOffer, FclOffer } from '../lib/ai/rate-reader';
import type * as Storage from '../lib/storage';

/**
 * Purchase "Fill from message" through HTTP (owner request, 2026-12-03), with
 * a stand-in for the AI that answers the same offer every time.
 *
 * Two workspaces hold a port, carrier, agent and cost head each, and the offer
 * names the other one's (CLAUDE.md §7A rule 4, §14): what is read for Alpha
 * may only ever point at rows Alpha can see.
 */

const sent: OpenRouter.ChatJsonRequest[] = [];
const putFile = vi.fn();
let answer: FclOffer | BreakOffer;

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
vi.mock('../lib/storage', async (original) => ({ ...(await original<typeof Storage>()), putFile }));

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUGS = { alpha: 'rate-read-alpha', beta: 'rate-read-beta' } as const;
type Workspace = keyof typeof SLUGS;

/** Everything one workspace has of its own, all named after it. */
interface Own {
  tenantId: bigint;
  polId: string;
  podId: string;
  carrierId: string;
  agentId: string;
  costHeadId: string;
  goodsTypeId: string;
}
const own = {} as Record<Workspace, Own>;
let buyer: string;
let seller: string;
let viewer: string;
let betaBuyer: string;

const FCL = 'PURCHASE.SEA_FREIGHT_FCL';

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUGS.alpha}', '${SLUGS.beta}'))`;
  for (const table of [
    'audit_log', 'rate_profit_log', 'rate_local_charge', 'freight_rate_line', 'freight_rate',
    'cost_head', 'agent', 'carrier', 'port', 'goods_type', '"user"',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRawUnsafe(`DELETE FROM tenant WHERE slug IN ('${SLUGS.alpha}', '${SLUGS.beta}')`);
}

async function makeWorkspace(key: Workspace): Promise<Own> {
  const name = key === 'alpha' ? 'Alpha' : 'Beta';
  const { id: tenantId } = await owner.tenant.create({
    data: { name: `Rate Read ${name}`, slug: SLUGS[key], country: 'Bangladesh' },
    select: { id: true },
  });
  const select = { id: true } as const;
  const port = (code: string, place: string) =>
    owner.port.create({
      data: { tenantId, code, name: `${name} ${place}`, portCode: `${name}${code}`.toUpperCase(), country: 'Bangladesh', type: 'SEAPORT' },
      select,
    });
  const lineType = await owner.carrierType.findFirstOrThrow({ where: { name: 'MLO' }, select });
  const unit = await owner.costUnit.findFirstOrThrow({ where: { name: 'Container' }, select });

  return {
    tenantId,
    polId: (await port('PL1', 'Harbour')).id.toString(),
    podId: (await port('PL2', 'Haven')).id.toString(),
    carrierId: (
      await owner.carrier.create({ data: { tenantId, code: 'CR1', name: `${name} Ocean Line`, typeId: lineType.id }, select })
    ).id.toString(),
    agentId: (
      await owner.agent.create({ data: { tenantId, code: 'AG1', name: `${name} Forwarding`, country: 'Singapore', agentType: 'GENERAL' }, select })
    ).id.toString(),
    costHeadId: (
      await owner.costHead.create({ data: { tenantId, code: 'CH1', name: `${name} Surcharge`, category: 'SERVICE', unitId: unit.id }, select })
    ).id.toString(),
    goodsTypeId: (
      await owner.goodsType.create({ data: { tenantId, code: 'GT1', name: `${name} Goods` }, select })
    ).id.toString(),
  };
}

async function token(key: Workspace, code: string, permissions: string[]): Promise<string> {
  const { tenantId } = own[key];
  const { id } = await owner.user.create({
    data: { tenantId, code, username: code.toLowerCase(), email: `${code}@rate-read.test`, passwordHash: 'x' },
    select: { id: true },
  });
  return signAccessToken({
    sub: id.toString(),
    tenantId: tenantId.toString(),
    isSuperadmin: false,
    permissions,
    tokenVersion: 0,
  });
}

/** An offer that names everything after one workspace. */
function offerNaming(name: string): FclOffer {
  return {
    offeredBy: `${name} Forwarding`,
    carrier: `${name} Ocean Line`,
    goods: `${name} Goods`,
    currency: 'USD',
    validFrom: '2026-12-10',
    validTo: '2099-12-24',
    lanes: [
      {
        origin: `${name} Harbour`,
        originCountry: null,
        destination: `${name} Haven`,
        destinationCountry: null,
        carrier: null,
        validFrom: null,
        validTo: null,
        route: null,
        transitDays: 28,
        freeDays: 7,
        remarks: 'Subject to space.',
        minimum: null,
        prices: [{ size: '20GP', amount: 2310 }],
      },
    ],
    charges: [
      {
        name: `${name} Surcharge`,
        meaning: null,
        currency: 'USD',
        amounts: [{ size: '20GP', amount: 98 }],
        per: 'CONTAINER',
        side: null,
      },
    ],
    remarks: null,
    alsoOffers: [],
  };
}

beforeAll(async () => {
  await cleanup();
  own.alpha = await makeWorkspace('alpha');
  own.beta = await makeWorkspace('beta');
  buyer = await token('alpha', 'USR-RRB', [`${FCL}.VIEW`, `${FCL}.CREATE`, 'PURCHASE.RATE.VIEW_BUY_PRICE']);
  seller = await token('alpha', 'USR-RRS', [`${FCL}.VIEW`]);
  viewer = await token('alpha', 'USR-RRV', [`${FCL}.VIEW`, 'PURCHASE.AIR_FREIGHT_PURCHASE.CREATE']);
  betaBuyer = await token('beta', 'USR-RRX', [`${FCL}.VIEW`, `${FCL}.CREATE`]);
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

beforeEach(() => {
  sent.length = 0;
  putFile.mockClear();
  answer = offerNaming('Alpha');
});

const call = (method: 'get' | 'post', path: string, bearer: string, slug: string = SLUGS.alpha) =>
  request(app)[method](`/api/tenant/purchase/${path}`).set('Authorization', `Bearer ${bearer}`).set('X-Tenant-Slug', slug);
const read = (bearer = buyer, mode = 'SEA_FCL', slug: string = SLUGS.alpha) =>
  call('post', `rates/read-message?mode=${mode}`, bearer, slug);

describe('POST /purchase/rates/read-message', () => {
  it('fills a rate from the workspace’s own rows, and saves nothing', async () => {
    const res = await read().field('text', 'Our offer');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const result = res.body.data as RateReadResultDto;
    expect(result.drafts).toHaveLength(1);
    expect(result.charges).toEqual([]);
    const { prefill } = result.drafts[0]!;
    const { polId, podId, carrierId, agentId, goodsTypeId, costHeadId } = own.alpha;
    expect(prefill).toMatchObject({
      polId,
      podId,
      carrierId,
      goodsTypeId,
      purchaseSourceType: 'AGENT',
      purchaseSourceId: agentId,
      transitDays: '28',
      freeDays: '7',
      remarks: 'Subject to space.',
    });
    expect(Object.values(prefill.prices)).toEqual(['2310']);
    expect(prefill.localCharges.map((c) => [c.costHeadId, c.amount])).toEqual([[costHeadId, '98']]);

    expect(await owner.freightRate.count({ where: { tenantId: own.alpha.tenantId } })).toBe(0);
    expect(putFile).not.toHaveBeenCalled();
  });

  it('never points at another workspace’s rows, whatever the message names', async () => {
    for (const [name, bearer, slug, other] of [
      ['Beta', buyer, SLUGS.alpha, own.beta],
      ['Alpha', betaBuyer, SLUGS.beta, own.alpha],
    ] as const) {
      answer = offerNaming(name);
      const res = await read(bearer, 'SEA_FCL', slug).field('text', 'Our offer');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const result = res.body.data as RateReadResultDto;
      const { prefill } = result.drafts[0]!;
      expect(prefill).toMatchObject({ polId: '', podId: '', carrierId: '', goodsTypeId: '', purchaseSourceId: '' });
      expect(prefill.localCharges).toEqual([]);
      // It stays a charge to settle: the other workspace's cost head is not offered.
      expect(result.charges.map((c) => c.name)).toEqual([`${name} Surcharge`]);
      const ids = new Set([...JSON.stringify(result).matchAll(/"(\d+)"/g)].map((m) => m[1]));
      for (const id of [other.polId, other.podId, other.carrierId, other.agentId, other.costHeadId, other.goodsTypeId]) {
        expect(ids).not.toContain(id);
      }
    }
  });

  it('is closed to someone who may not add a rate on that screen', async () => {
    expect((await read(seller).field('text', 'x')).status).toBe(403);
    // May add air rates, so air alone is open to them.
    expect((await read(viewer).field('text', 'x')).status).toBe(403);
    answer = { ...offerNaming('Alpha'), lanes: [], charges: [] };
    expect((await read(viewer, 'AIR').field('text', 'x')).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('turns away a screen that does not exist, and an empty request', async () => {
    expect((await read(buyer, 'ROAD').field('text', 'x')).status).toBeGreaterThanOrEqual(400);
    const empty = await read().field('text', '  ');
    expect(empty.status).toBe(400);
    expect(empty.body.error.message).toBe('Paste the offer or add a file first.');
    expect(sent).toEqual([]);
  });

  it('tells the screen it is set up', async () => {
    const res = await call('get', 'rate-options?mode=SEA_FCL', buyer);
    expect(res.body.data.aiEnabled).toBe(true);
  });
});

describe('adding a rate that was read', () => {
  it('goes through the ordinary create, and its remarks stay with the buy price', async () => {
    const draft = ((await read().field('text', 'Our offer')).body.data as RateReadResultDto).drafts[0]!.prefill;
    const { prices, purchaseSourceId, ...rest } = draft;
    const created = await call('post', 'rates', buyer).send({
      ...rest,
      mode: 'SEA_FCL',
      status: 'PUBLISHED',
      purchaseCarrierId: '',
      purchaseVendorId: '',
      purchaseAgentId: purchaseSourceId,
      lines: Object.entries(prices).map(([tierId, buyPrice]) => ({ tierId, buyPrice })),
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const seen = async (bearer: string) =>
      (await call('get', `rates/${created.body.data.id}?mode=SEA_FCL`, bearer)).body.data;
    expect((await seen(buyer)).remarks).toBe('Subject to space.');
    // What the carrier charged, in words, is as private as the figure.
    expect((await seen(seller)).remarks).toBeNull();

    // Pressing Add twice on one lane is refused rather than doubled.
    const again = await call('post', 'rates', buyer).send({
      ...rest,
      mode: 'SEA_FCL',
      status: 'PUBLISHED',
      purchaseAgentId: purchaseSourceId,
      lines: Object.entries(prices).map(([tierId, buyPrice]) => ({ tierId, buyPrice })),
    });
    expect(again.status).toBe(409);
  });
});
