import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Notifications (owner request, 2026-12-17): the 9:00 reminders, who they
 * reach, where each opens, one push each, the push queue without keys, and the bell's
 * endpoints — through the same code the server runs.
 *
 * Workspace A (Asia/Dhaka) has:
 *   boss       superadmin, owns nothing
 *   sales      a salesperson (employee E) who may open the lead follow-ups and inquiries
 *   approver   TA/DA VIEW + APPROVE
 *   clerk      TA/DA VIEW only — sees the claims, may not approve them
 * and the records: a lead E follows up today, one E missed yesterday, a TA/DA
 * claim submitted three days ago.
 *
 * Workspace B has its own superadmin and its own lead; A must never see B's
 * notifications, nor B A's (CLAUDE.md §7A rule 4).
 */

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');
const { runReminders } = await import('../lib/reminders');
const { drainPush } = await import('../lib/push');
const { notifyInquiryAssigned, vesselDecisionWording } = await import('../lib/notify-events');
const { dayIn } = await import('../lib/tenant-day');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const ZONE = 'Asia/Dhaka';
const SLUG_A = 'ntf-alpha';
const SLUG_B = 'ntf-beta';
const API = '/api/tenant/notifications';

const today = dayIn(ZONE)(new Date());
const shift = (day: string, days: number) => {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
};

interface Login {
  id: bigint;
  token: string;
}
interface World {
  tenantId: bigint;
  slug: string;
  boss: Login;
  sales: Login;
  approver: Login;
  clerk: Login;
  employeeId: bigint;
}
let A: World;
let B: World;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  for (const table of [
    'notification',
    'notification_preference',
    'push_subscription',
    'ta_da_claim',
    'sales_lead',
    'user_permission',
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
    data: { name, slug, country: 'Bangladesh', timezone: ZONE, currencyId: bdt },
    select: { id: true },
  });
  const employee = await owner.employee.create({
    data: { tenantId, code: `EMP-${tag}1`, name: `Karim ${tag}`, country: 'Bangladesh' },
    select: { id: true },
  });
  const login = async (code: string, opts: { superadmin?: boolean; employeeId?: bigint; allow?: string[] }): Promise<Login> => {
    const isSuperadmin = opts.superadmin === true;
    const { id } = await owner.user.create({
      data: {
        tenantId,
        code: `USR-${tag}${code}`,
        username: `${code.toLowerCase()}-${slug}`,
        email: `${code.toLowerCase()}@${slug}.test`,
        passwordHash: 'x',
        isSuperadmin,
        employeeId: opts.employeeId ?? null,
      },
      select: { id: true },
    });
    for (const key of opts.allow ?? []) {
      const permission = await owner.permission.findFirstOrThrow({ where: { key }, select: { id: true } });
      await owner.userPermission.create({ data: { tenantId, userId: id, permissionId: permission.id, effect: 'ALLOW' } });
    }
    // A permission change bumps the token version (§7: bust the cache), so
    // the token is signed after the grants, at the version they left.
    const { tokenVersion } = await owner.user.findUniqueOrThrow({ where: { id }, select: { tokenVersion: true } });
    const token = await signAccessToken({
      sub: id.toString(),
      tenantId: tenantId.toString(),
      isSuperadmin,
      permissions: opts.allow ?? [],
      tokenVersion,
    });
    return { id, token };
  };
  const world: World = {
    tenantId,
    slug,
    employeeId: employee.id,
    boss: await login('BOSS', { superadmin: true }),
    sales: await login('SALES', {
      employeeId: employee.id,
      allow: ['SALES.SALES_LEAD_FOLLOWUP.VIEW', 'SALES.INQUIRY.VIEW'],
    }),
    approver: await login('APPR', { allow: ['ACCOUNTS.TA_DA.VIEW', 'ACCOUNTS.TA_DA.APPROVE'] }),
    clerk: await login('CLERK', { allow: ['ACCOUNTS.TA_DA.VIEW'] }),
  };

  await owner.salesLead.create({
    data: { tenantId, code: `SL-${tag}1`, leadDate: shift(today, -10), name: `Due Today ${tag}`, ownerId: employee.id, nextFollowupDate: shift(today, 0) },
  });
  await owner.salesLead.create({
    data: { tenantId, code: `SL-${tag}2`, leadDate: shift(today, -10), name: `Missed ${tag}`, ownerId: employee.id, nextFollowupDate: shift(today, -1) },
  });
  // Not due: next week.
  await owner.salesLead.create({
    data: { tenantId, code: `SL-${tag}3`, leadDate: shift(today, -10), name: `Later ${tag}`, ownerId: employee.id, nextFollowupDate: shift(today, 7) },
  });
  // A has one claim waiting, B two: one opens on itself, two on the list of just them.
  for (let n = 1; n <= (tag === 'B' ? 2 : 1); n++) {
    await owner.taDaClaim.create({
      data: {
        tenantId,
        code: `TADA-${tag}${n}`,
        seriesYear: 2026,
        employeeId: employee.id,
        claimDate: shift(today, -4),
        purpose: 'Port visit',
        currencyId: bdt,
        status: 'SUBMITTED',
        submittedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
      },
    });
  }
  return world;
}

const rowsOf = (tenantId: bigint, userId: bigint) =>
  owner.notification.findMany({ where: { tenantId, userId }, orderBy: { id: 'asc' } });

beforeAll(async () => {
  await cleanup();
  A = await makeWorld('Notify Alpha', SLUG_A, 'A');
  B = await makeWorld('Notify Beta', SLUG_B, 'B');
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

describe('the 9:00 reminders', () => {
  it('tells each person only what is theirs and what they may open', async () => {
    const made = await runReminders(A.tenantId, ZONE);
    expect(made.reminders).toBe(4);

    const sales = await rowsOf(A.tenantId, A.sales.id);
    const salesKinds = sales.map((r) => r.kind).sort();
    expect(salesKinds).toEqual(['LEAD_FOLLOWUP_DUE', 'LEAD_FOLLOWUP_OVERDUE']);
    expect(sales.find((r) => r.kind === 'LEAD_FOLLOWUP_DUE')?.title).toBe('Follow up today: Due Today A');

    // The superadmin can open every screen but owns no lead: follow-ups are
    // personal. The TA/DA queue is a team list, so it does reach them.
    const boss = await rowsOf(A.tenantId, A.boss.id);
    expect(boss.map((r) => r.kind)).toEqual(['TA_DA_WAITING']);

    const approver = await rowsOf(A.tenantId, A.approver.id);
    expect(approver.map((r) => r.kind)).toEqual(['TA_DA_WAITING']);
    expect(approver[0]?.title).toBe('1 TA/DA claim waiting for approval');

    // Sees the claims, may not approve them.
    expect(await rowsOf(A.tenantId, A.clerk.id)).toEqual([]);
  });

  it('pushes each reminder on its own, opening the record it names', async () => {
    const sales = await rowsOf(A.tenantId, A.sales.id);
    // No summary: every reminder is its own push.
    expect(sales.some((r) => r.kind === 'MORNING_SUMMARY')).toBe(false);
    expect(sales.every((r) => r.instant && r.pushStatus === 'PENDING')).toBe(true);

    // A lead has no page of its own: its list, searched to its code.
    expect(sales.find((r) => r.kind === 'LEAD_FOLLOWUP_DUE')?.url).toBe('/sales/sales-lead-followup?search=SL-A1');
    // One TA/DA claim opens on its own page.
    const claim = await owner.taDaClaim.findFirstOrThrow({ where: { tenantId: A.tenantId } });
    const single = (await rowsOf(A.tenantId, A.approver.id)).find((r) => r.kind === 'TA_DA_WAITING');
    expect(single?.url).toBe(`/accounts/ta-da/${claim.id.toString()}`);
  });

  it('makes nothing twice: a second run the same day adds no row', async () => {
    const before = await owner.notification.count({ where: { tenantId: A.tenantId } });
    const again = await runReminders(A.tenantId, ZONE);
    expect(again).toEqual({ reminders: 0, pushed: 0 });
    expect(await owner.notification.count({ where: { tenantId: A.tenantId } })).toBe(before);
  });

  it('pushes a reminder found later the same day', async () => {
    await owner.salesLead.create({
      data: { tenantId: A.tenantId, code: 'SL-A4', leadDate: shift(today, -2), name: 'Late Add A', ownerId: A.employeeId, nextFollowupDate: shift(today, 0) },
    });
    const later = await runReminders(A.tenantId, ZONE);
    expect(later).toEqual({ reminders: 1, pushed: 1 });
    const row = (await rowsOf(A.tenantId, A.sales.id)).find((r) => r.title === 'Follow up today: Late Add A');
    expect(row).toMatchObject({ instant: true, pushStatus: 'PENDING' });
  });

  it('leaves out a group the person switched off', async () => {
    const off = await request(app)
      .put(`${API}/preferences`)
      .set('X-Tenant-Slug', SLUG_A)
      .set('Authorization', `Bearer ${A.sales.token}`)
      .send({ topic: 'FOLLOWUPS', enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.data.topics.find((t: { topic: string }) => t.topic === 'FOLLOWUPS').enabled).toBe(false);

    await owner.salesLead.create({
      data: { tenantId: A.tenantId, code: 'SL-A5', leadDate: shift(today, -2), name: 'Muted A', ownerId: A.employeeId, nextFollowupDate: shift(today, 0) },
    });
    expect((await runReminders(A.tenantId, ZONE)).reminders).toBe(0);
    expect((await rowsOf(A.tenantId, A.sales.id)).some((r) => r.title.includes('Muted A'))).toBe(false);
  });
});

describe('instant notifications', () => {
  it('tells the salesperson an inquiry is theirs, never the person who did it', async () => {
    const inquiry = {
      id: '987654',
      code: 'INQ-2026-0042',
      customerName: 'ABC Apparels',
      polName: 'Chattogram',
      podName: 'Hamburg',
      salesmanId: A.employeeId.toString(),
    };
    // FOLLOWUPS is off for this person; INQUIRIES, a group of its own, is on.
    await notifyInquiryAssigned(A.tenantId, A.boss.id, inquiry, null);
    const told = (await rowsOf(A.tenantId, A.sales.id)).find((r) => r.kind === 'INQUIRY_ASSIGNED');
    expect(told).toMatchObject({ instant: true, title: 'New inquiry for you: ABC Apparels', body: 'INQ-2026-0042, Chattogram to Hamburg.' });

    // Saving it again with the same salesperson tells nobody again.
    await notifyInquiryAssigned(A.tenantId, A.boss.id, inquiry, A.employeeId.toString());
    // Assigning it to yourself tells nobody.
    await notifyInquiryAssigned(A.tenantId, A.sales.id, { ...inquiry, id: '987655' }, null);
    const all = (await rowsOf(A.tenantId, A.sales.id)).filter((r) => r.kind === 'INQUIRY_ASSIGNED');
    expect(all).toHaveLength(1);
  });

  it('without push keys, marks every due push SKIPPED rather than keeping a backlog', async () => {
    const pending = await owner.notification.count({ where: { instant: true, pushStatus: 'PENDING', tenantId: { in: [A.tenantId, B.tenantId] } } });
    expect(pending).toBeGreaterThan(0);
    for (let i = 0; i < 20; i += 1) {
      const pass = await drainPush(50);
      if (pass.claimed === 0) break;
    }
    expect(
      await owner.notification.count({ where: { instant: true, pushStatus: 'PENDING', tenantId: { in: [A.tenantId, B.tenantId] } } }),
    ).toBe(0);
    const reminder = await owner.notification.findFirstOrThrow({ where: { tenantId: A.tenantId, userId: A.sales.id, kind: 'LEAD_FOLLOWUP_DUE' } });
    expect(reminder.pushStatus).toBe('SKIPPED');
  });
});

describe('the vessel decision', () => {
  const po = (poNo: string, approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED', rejectionComments: string | null = null) => ({
    poNo,
    approvalStatus,
    rejectionComments,
  });

  it('says plainly when every PO is approved', () => {
    expect(vesselDecisionWording('BK-0123', 'ABC Apparels', [po('PO-1', 'APPROVED'), po('PO-2', 'APPROVED')])).toEqual({
      title: 'Customer approved the vessel: BK-0123',
      body: 'ABC Apparels. All 2 POs approved.',
    });
    expect(vesselDecisionWording('BK-0123', 'ABC Apparels', [po('PO-1', 'APPROVED')]).body).toBe('ABC Apparels.');
  });

  it('names the POs that did not go, with the customer’s reasons', () => {
    expect(
      vesselDecisionWording('BK-0123', 'ABC Apparels', [
        po('PO-7780', 'APPROVED'),
        po('PO-7781', 'REJECTED', 'goods not ready until 20 Dec'),
        po('PO-7782', 'REJECTED'),
        po('PO-7783', 'APPROVED'),
        po('PO-7784', 'PENDING'),
      ]),
    ).toEqual({
      title: 'Customer approved 2 of 5 POs: BK-0123',
      body: 'ABC Apparels. Rejected: PO-7781 (“goods not ready until 20 Dec”), PO-7782. Not decided yet: PO-7784.',
    });
  });

  it('gives the reason for a full rejection, and counts a long list', () => {
    expect(vesselDecisionWording('BK-0124', 'Blue Knit', [po('PO-9', 'REJECTED', 'vessel too late')])).toEqual({
      title: 'Customer rejected the vessel: BK-0124',
      body: 'Blue Knit. Rejected: PO-9 (“vessel too late”).',
    });
    const many = Array.from({ length: 7 }, (_, i) => po(`PO-${i + 1}`, 'REJECTED'));
    expect(vesselDecisionWording('BK-0125', 'Blue Knit', many).body).toBe(
      'Blue Knit. Rejected: PO-1, PO-2, PO-3, PO-4, PO-5 and 2 more.',
    );
  });
});

describe('the bell', () => {
  const as = (world: World, who: Login) => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Tenant-Slug', world.slug).set('Authorization', `Bearer ${who.token}`),
    post: (path: string, body?: object) =>
      request(app).post(`${API}${path}`).set('X-Tenant-Slug', world.slug).set('Authorization', `Bearer ${who.token}`).send(body ?? {}),
  });

  it('lists your own, newest first, without the morning summary', async () => {
    const res = await as(A, A.sales).get('?limit=50');
    expect(res.status).toBe(200);
    const kinds: string[] = res.body.data.rows.map((r: { kind: string }) => r.kind);
    expect(kinds).not.toContain('MORNING_SUMMARY');
    expect(kinds[0]).toBe('INQUIRY_ASSIGNED');
    expect(res.body.data.unread).toBe(kinds.length);
    expect(res.body.data.hasMore).toBe(false);
  });

  it('marks one read, then all, and counts what is left', async () => {
    const list = await as(A, A.sales).get('?limit=50');
    const first = list.body.data.rows[0].id as string;
    const one = await as(A, A.sales).post(`/${first}/read`);
    expect(one.status).toBe(200);
    expect(one.body.data.unread).toBe(list.body.data.unread - 1);

    // Someone else's notification is not found, not read.
    const other = await as(A, A.approver).post(`/${first}/read`);
    expect(other.status).toBe(404);

    await as(A, A.sales).post('/read-all');
    expect((await as(A, A.sales).get('/unread')).body.data.unread).toBe(0);
    // The approver's own are untouched.
    expect((await as(A, A.approver).get('/unread')).body.data.unread).toBe(1);
  });

  it('shows the settings, and refuses a push subscription when push is not set up', async () => {
    const settings = await as(A, A.sales).get('/settings');
    expect(settings.status).toBe(200);
    expect(settings.body.data.push).toEqual({ configured: false, publicKey: null, devices: [] });
    expect(settings.body.data.topics).toHaveLength(11);

    const subscribe = await as(A, A.sales).post('/push/subscribe', {
      endpoint: 'https://push.example.test/abc',
      keys: { p256dh: 'k', auth: 'a' },
    });
    expect(subscribe.status).toBe(503);
  });

  it('keeps workspaces apart (§7A rule 4)', async () => {
    await runReminders(B.tenantId, ZONE);
    const bInA = await as(A, A.boss).get('?limit=50');
    const aIds = new Set(
      (await owner.notification.findMany({ where: { tenantId: A.tenantId }, select: { id: true } })).map((r) => r.id.toString()),
    );
    expect(bInA.body.data.rows.every((r: { id: string }) => aIds.has(r.id))).toBe(true);

    const bBoss = await as(B, B.boss).get('?limit=50');
    expect(bBoss.status).toBe(200);
    expect(bBoss.body.data.rows.length).toBeGreaterThan(0);
    expect(bBoss.body.data.rows.some((r: { id: string }) => aIds.has(r.id))).toBe(false);

    // A's token on B's host is refused outright.
    const cross = await request(app).get(API).set('X-Tenant-Slug', SLUG_B).set('Authorization', `Bearer ${A.boss.token}`);
    expect([401, 403]).toContain(cross.status);

    // A's notification id, asked for in B, is not found.
    const aRow = [...aIds][0] as string;
    expect((await as(B, B.boss).post(`/${aRow}/read`)).status).toBe(404);
  });

  it('opens a reminder about several records on the list of just those', async () => {
    // Run with B's reminders in the test above.
    const claims = await owner.taDaClaim.findMany({ where: { tenantId: B.tenantId }, select: { id: true }, orderBy: { id: 'asc' } });
    expect(claims).toHaveLength(2);
    const row = (await rowsOf(B.tenantId, B.approver.id)).find((r) => r.kind === 'TA_DA_WAITING');
    expect(row?.title).toBe('2 TA/DA claims waiting for approval');
    expect(row?.url).toBe(`/accounts/ta-da?ids=${claims.map((c) => c.id.toString()).join(',')}`);

    // The list, asked for those ids, shows those and nothing else.
    const list = await request(app)
      .get('/api/tenant/accounts/ta-da')
      .query({ ids: claims.map((c) => c.id.toString()).join(',') })
      .set('X-Tenant-Slug', SLUG_B)
      .set('Authorization', `Bearer ${B.approver.token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.map((r: { code: string }) => r.code).sort()).toEqual(['TADA-B1', 'TADA-B2']);

    // A's ids on B's list find nothing: the filter never crosses the boundary.
    const aClaim = await owner.taDaClaim.findFirstOrThrow({ where: { tenantId: A.tenantId }, select: { id: true } });
    const crossed = await request(app)
      .get('/api/tenant/accounts/ta-da')
      .query({ ids: aClaim.id.toString() })
      .set('X-Tenant-Slug', SLUG_B)
      .set('Authorization', `Bearer ${B.approver.token}`);
    expect(crossed.body.data).toEqual([]);
  });
});
