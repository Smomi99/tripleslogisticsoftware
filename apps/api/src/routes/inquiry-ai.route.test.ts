import { readFileSync } from 'node:fs';

import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Env from '../config/env';
import type { Extraction } from '../lib/ai/inquiry-reader';
import type * as OpenRouter from '../lib/ai/openrouter';
import type * as Storage from '../lib/storage';

/**
 * "Fill from message" through HTTP: text, files, or both (owner request,
 * 2026-12-03). The AI is a stand-in that records what it was sent and answers
 * the same thing every time — what is pinned is the road to it: who may take
 * it, what is turned away, and that a file is never kept.
 */

const sent: OpenRouter.ChatJsonRequest[] = [];
const putFile = vi.fn();

const ANSWER: Extraction = {
  customerName: 'Alpha Garments Ltd',
  customerCountry: null,
  shipmentType: 'SEA',
  movementHint: 'OUTBOUND',
  commodities: [],
  commonRemarks: 'From the attachment.',
  routes: [],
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
vi.mock('../lib/storage', async (original) => ({ ...(await original<typeof Storage>()), putFile }));

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUG = 'ai-read-alpha';
const DOCX = readFileSync(new URL('../lib/ai/fixtures/inquiry.docx', import.meta.url));
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

let salesToken: string;
let viewerToken: string;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug = '${SLUG}')`;
  await owner.$executeRawUnsafe(`DELETE FROM audit_log WHERE tenant_id IN ${scope}`);
  await owner.$executeRawUnsafe(`DELETE FROM "user" WHERE tenant_id IN ${scope}`);
  await owner.$executeRaw`DELETE FROM tenant WHERE slug = ${SLUG}`;
}

beforeAll(async () => {
  await cleanup();
  const { id: tenantId } = await owner.tenant.create({
    data: { name: 'AI Read Alpha', slug: SLUG, country: 'Bangladesh' },
    select: { id: true },
  });
  const token = async (code: string, permissions: string[]) => {
    const { id } = await owner.user.create({
      data: { tenantId, code, username: code.toLowerCase(), email: `${code}@ai-read.test`, passwordHash: 'x' },
      select: { id: true },
    });
    return signAccessToken({
      sub: id.toString(),
      tenantId: tenantId.toString(),
      isSuperadmin: false,
      permissions,
      tokenVersion: 0,
    });
  };
  salesToken = await token('USR-AIS', ['SALES.INQUIRY.VIEW', 'SALES.INQUIRY.CREATE']);
  viewerToken = await token('USR-AIV', ['SALES.INQUIRY.VIEW']);
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

beforeEach(() => {
  sent.length = 0;
  putFile.mockClear();
});

const post = (token = salesToken) =>
  request(app)
    .post('/api/tenant/sales/inquiries/read-message')
    .set('Authorization', `Bearer ${token}`)
    .set('X-Tenant-Slug', SLUG);

describe('POST /sales/inquiries/read-message', () => {
  it('reads pasted text alone', async () => {
    const res = await post().field('text', 'Please quote Chittagong to Santos');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.newCustomer.name).toBe('Alpha Garments Ltd');
    expect(sent[0]!.user).toContain('Please quote Chittagong to Santos');
    expect(sent[0]!.images).toEqual([]);
  });

  it('reads a file with nothing typed', async () => {
    const res = await post().attach('file', DOCX, 'inquiry.docx');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(sent[0]!.user).toContain('<attachment>\nSample Jute Spinners Ltd.');
  });

  it('reads text and several files as one request, and never sends or keeps the files themselves', async () => {
    const res = await post()
      .field('text', 'See attached')
      .attach('file', DOCX, 'জুট inquiry.docx')
      .attach('file', PNG, 'rahim-7731.png');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.user).toContain('See attached');
    expect(sent[0]!.images).toHaveLength(1);
    expect(sent[0]!.images![0]).toMatch(/^data:image\/jpeg;base64,/);
    // Not even a file's name goes to the AI service.
    expect(JSON.stringify(sent[0])).not.toMatch(/rahim-7731|inquiry\.docx/);
    expect(putFile).not.toHaveBeenCalled();
  });

  it('asks for something to read when there is neither', async () => {
    const res = await post().field('text', '   ');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("Paste the customer's message or add a file first.");
    expect(sent).toEqual([]);
  });

  it('names the file it cannot read, in its own alphabet, and asks the AI nothing', async () => {
    const res = await post().attach('file', Buffer.from('MZ program'), {
      filename: 'চালান.pdf',
      contentType: 'application/pdf',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('"চালান.pdf" cannot be read. Add a PDF, Word document, JPG or PNG.');
    expect(sent).toEqual([]);
  });

  it('turns away a sixth file and one over 10 MB', async () => {
    let six = post();
    for (let i = 0; i < 6; i += 1) six = six.attach('file', PNG, `${i}.png`);
    const many = await six;
    expect(many.status).toBe(400);
    expect(many.body.error.message).toBe('That is too many files at once.');

    const big = await post().attach('file', Buffer.alloc(10 * 1024 * 1024 + 1), 'big.pdf');
    expect(big.status).toBe(400);
    expect(big.body.error.message).toBe('That file is larger than 10 MB.');
    expect(sent).toEqual([]);
  });

  it('is closed to someone who may not raise an inquiry, and to nobody at all', async () => {
    expect((await post(viewerToken).attach('file', PNG, 'a.png')).status).toBe(403);
    const anonymous = await request(app)
      .post('/api/tenant/sales/inquiries/read-message')
      .set('X-Tenant-Slug', SLUG)
      .field('text', 'hello');
    expect(anonymous.status).toBe(401);
    expect(sent).toEqual([]);
  });
});
