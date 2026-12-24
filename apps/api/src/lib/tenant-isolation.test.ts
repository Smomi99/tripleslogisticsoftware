import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaPg } from '@prisma/adapter-pg';

import { env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';
import { prisma } from './prisma';
import {
  PLATFORM_MODELS,
  requireTenantId,
  SYSTEM_CAPABLE_MODELS,
  TENANT_OWNED_MODELS,
  tierOf,
} from './tenancy';
import { resolveTenantBySlug, withTenant } from './tenant-client';

/**
 * The two-tenant isolation suite CLAUDE.md §7A rule 4 makes mandatory before
 * any module ships.
 *
 * It seeds two tenants, then asserts that acting as tenant A never yields a row
 * of tenant B — through the Prisma extension (layer one) and independently
 * through raw SQL (layer two, RLS), so a bug in either layer is still caught.
 */

const SLUG_A = 'test-alpha';
const SLUG_B = 'test-beta';

let tenantA: bigint;
let tenantB: bigint;

/**
 * Owner connection (ff_erp). Bypasses RLS because it owns the tables, which is
 * exactly why the API must NOT use it — see DATABASE_URL_APP. Used here only to
 * seed both tenants and to assert from outside the tenant boundary.
 */
const owner = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});

async function seedTenant(name: string, slug: string): Promise<bigint> {
  const row = await owner.tenant.create({
    data: { name, slug, country: 'Bangladesh' },
    select: { id: true },
  });
  return row.id;
}

beforeAll(async () => {
  await cleanup();

  tenantA = await seedTenant('Alpha Freight', SLUG_A);
  tenantB = await seedTenant('Beta Logistics', SLUG_B);

  // A system row: no tenant, visible to everybody (§7A rule 7).
  await owner.port.create({
    data: {
      code: 'PL-SYS-TEST',
      name: 'Test System Port',
      portCode: 'TSTSYS',
      country: 'Singapore',
      type: 'SEAPORT',
    },
  });

  // One private port each, same shape, so only tenancy distinguishes them.
  await owner.port.createMany({
    data: [
      {
        tenantId: tenantA,
        code: 'PL-A-001',
        name: 'Alpha Private Port',
        portCode: 'ALPHAP',
        country: 'Bangladesh',
        type: 'SEAPORT',
      },
      {
        tenantId: tenantB,
        code: 'PL-B-001',
        name: 'Beta Private Port',
        portCode: 'BETAPP',
        country: 'Bangladesh',
        type: 'SEAPORT',
      },
    ],
  });

  // Tenant-owned data on both sides.
  for (const [tenantId, label] of [
    [tenantA, 'Alpha'],
    [tenantB, 'Beta'],
  ] as const) {
    const sector = await owner.industrySector.create({
      data: { tenantId, code: `ISC-${label}`, name: `${label} Garments` },
      select: { id: true },
    });
    await owner.customer.create({
      data: {
        tenantId,
        code: `CUS-${label}`,
        name: `${label} Apparel Ltd`,
        country: 'Bangladesh',
        customerType: 'EXPORTER',
        businessArea: 'OUTBOUND',
        industrySectorId: sector.id,
      },
    });
  }
});

/**
 * Scoped to this suite's own tenants, NOT to a code prefix.
 *
 * It originally matched `code LIKE 'CUS-%'` and `'ISC-%'`, which were unique to
 * this test until those became the real business-code prefixes in Phase 6 — at
 * which point the suite started deleting live application rows. A foreign key
 * caught it, which is the argument for §4 rule 5 in one line.
 *
 * The only rows not covered by tenant scope are the deliberately shared test
 * rows (tenant_id IS NULL), which carry a code no real row uses.
 */
async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  await owner.$executeRawUnsafe(`DELETE FROM customer WHERE tenant_id IN ${scope}`);
  await owner.$executeRawUnsafe(`DELETE FROM commodity_item WHERE tenant_id IN ${scope}`);
  await owner.$executeRawUnsafe(`DELETE FROM industry_sector WHERE tenant_id IN ${scope}`);
  await owner.$executeRawUnsafe(`DELETE FROM port WHERE tenant_id IN ${scope}`);
  await owner.$executeRaw`DELETE FROM port WHERE tenant_id IS NULL AND code = 'PL-SYS-TEST'`;
  await owner.$executeRaw`DELETE FROM tenant WHERE slug IN (${SLUG_A}, ${SLUG_B})`;
}

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
  await prisma.$disconnect();
});

describe('model tier registry', () => {
  /*
   * tenant_master_override keys a row by its table's NAME (§7A rule 7), which
   * makes it the one place a table rename can silently change what a stored
   * decision means.
   *
   * It has happened: renaming container_type to container_size left an override
   * that said "45FT is off for this workspace" pointing at the new
   * container_type, where record 4 is Reefer. A box type nobody had ever
   * switched off vanished from a dropdown, and only a browser check found it.
   *
   * Two assertions, because a rename can break this two ways: the name can stop
   * existing, or — worse, because it is silent — the name can survive while the
   * table beneath it becomes something else. The second is only catchable by
   * checking the row still exists in the table the override names.
   */
  it('has no override naming a table that does not exist', async () => {
    const orphans = await owner.$queryRaw<{ table_name: string }[]>`
      SELECT DISTINCT o.table_name
        FROM tenant_master_override o
       WHERE NOT EXISTS (
         SELECT 1 FROM information_schema.tables t
          WHERE t.table_schema = 'public' AND t.table_name = o.table_name)`;
    expect(orphans.map((o) => o.table_name)).toEqual([]);
  });

  it('has no override pointing at a row that is not there', async () => {
    // A dangling record_id is what a rename leaves behind when the new table is
    // smaller than the old one — and when it is bigger, the id lands on a
    // stranger instead, which is why the repair migration exists.
    const names = await owner.$queryRaw<{ table_name: string }[]>`
      SELECT DISTINCT table_name FROM tenant_master_override`;
    const dangling: string[] = [];
    for (const { table_name: table } of names) {
      const rows = await owner.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM tenant_master_override o
          WHERE o.table_name = $1
            AND NOT EXISTS (SELECT 1 FROM "${table}" x WHERE x.id = o.record_id)`,
        table,
      );
      if (Number(rows[0]?.n ?? 0) > 0) dangling.push(table);
    }
    expect(dangling).toEqual([]);
  });

  it('covers every table in the database', async () => {
    // Checked against the database rather than the client, so adding a table
    // and forgetting tenancy.ts fails here instead of shipping unscoped.
    const known = [...PLATFORM_MODELS, ...SYSTEM_CAPABLE_MODELS, ...TENANT_OWNED_MODELS];
    const toSnake = (s: string): string =>
      s.replace(/[A-Z]/g, (c, i: number) => (i === 0 ? c.toLowerCase() : `_${c.toLowerCase()}`));

    // BASE TABLE only: a view is not a model and has no tenancy tier. Views
    // are not waved through, though — the test below pins every one of them.
    const rows = await owner.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
        AND table_name <> '_prisma_migrations'
    `;
    const inDb = new Set(rows.map((r) => r.table_name));
    const mapped = new Set(known.map(toSnake));

    const missingFromRegistry = [...inDb].filter((t) => !mapped.has(t));
    const missingFromDb = [...mapped].filter((t) => !inDb.has(t));

    expect(missingFromRegistry, `tables absent from tenancy.ts: ${missingFromRegistry.join(', ')}`).toEqual([]);
    expect(missingFromDb, `registry names with no table: ${missingFromDb.join(', ')}`).toEqual([]);
    // 64 + the five quotation tables + mail_signature_logo + the four
    // shipment tables + the two schedule tables + shipping_order + the two
    // cargo receipt tables + commodity_business_port + the two CLP tables
    // + clp_booking (CR-002) + the five documentation tables
    // (MODULE_DOCUMENTATION §4) + the five accounts tables (MODULE_ACCOUNTS §4)
    // + the seven tables of the books (MODULE_ACCOUNTS §14)
    // + shipment_advise_booking (CR-005)
    // + shipment_milestone (DESIGN-UPDATE-2026-10-04 §2)
    // + igm_update and delivery_order (§4)
    // + notification_team_setting (§7)
    // + pre_alert_document and pre_alert (§3)
    // + tariff and tariff_line (§5)
    // + customer_activity (§6)
    // + freight_certificate (the client's sample of 2026-10-18)
    // + quotation_cost and quotation_cost_line (2026-10-18)
    // + ta_da_claim and ta_da_claim_line (2026-10-18)
    // + inquiry_rate_charge (2026-10-26)
    // + sales_lead_document (docs/SALES_LEAD_FOB.md, 2026-10-26)
    // + trade_lane and trade_lane_port (DESIGN-UPDATE-2026-10-28 §1)
    // + vgm and egm_document (§2)
    // + copy_document (§3)
    // + customer_group and customer_group_member (owner, 2026-11-01)
    // + business_profile (owner, 2026-11-17)
    // + notification, push_subscription, notification_preference (owner, 2026-12-17).
    expect(known.length).toBe(128);
  });

  it('applies the caller row level security to every view', async () => {
    // A view runs with its OWNER's privileges unless security_invoker is set,
    // and the owner here is the table owner, who bypasses RLS entirely. A view
    // added without it would hand every caller every row in the workspace —
    // silently, and only over the columns someone thought were safe.
    const views = await owner.$queryRaw<{ viewname: string; invoker: string | null }[]>`
      SELECT c.relname AS viewname,
             (SELECT option_value FROM pg_options_to_table(c.reloptions)
               WHERE option_name = 'security_invoker') AS invoker
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'v'
       ORDER BY c.relname`;

    expect(views.map((v) => v.viewname)).toEqual([
      // A nominee agent's Nominated Shipments (owner, 2026-12-23): the
      // shipment only, never the quotation or the invoice.
      'agent_advise_v',
      'agent_bill_v',
      'agent_cargo_receipt_v',
      'agent_inquiry_v',
      'agent_inquiry_volume_v',
      'agent_shipment_v',
      'agent_shipping_order_v',
      // The tabs on the customer's My Shipments page (owner, 2026-11-26),
      // each naming the columns a customer may see of their own rows.
      'customer_advise_v',
      'customer_approval_v',
      'customer_bill_v',
      'customer_cargo_receipt_v',
      'customer_inquiry_v',
      'customer_invoice_v',
      'customer_quotation_v',
      // CR-004 §5.4: the customer's own bookings, without the salesman, the
      // quotation or the forwarder's notes that sit on the same row.
      'customer_shipment_v',
      'customer_shipping_order_v',
    ]);
    for (const view of views) {
      expect(view.invoker, view.viewname).toBe('true');
    }
  });

  it('grants the application read and nothing else on a view', async () => {
    // ALTER DEFAULT PRIVILEGES grants SELECT, INSERT and UPDATE on "TABLES",
    // which in Postgres includes views — and both of these are simple enough
    // to be auto-updatable, so those grants were a write path through to the
    // base tables over columns chosen only for reading. A view that exists to
    // narrow what can be READ must never be a way to write.
    const grants = await owner.$queryRaw<{ table_name: string; privilege_type: string }[]>`
      SELECT t.table_name, p.privilege_type
        FROM information_schema.views t
        LEFT JOIN information_schema.table_privileges p
          ON p.table_name = t.table_name AND p.grantee = 'ff_app'
       WHERE t.table_schema = 'public'
       ORDER BY t.table_name, p.privilege_type`;

    const byView = new Map<string, string[]>();
    for (const row of grants) {
      byView.set(row.table_name, [...(byView.get(row.table_name) ?? []), row.privilege_type]);
    }
    expect(byView.size).toBeGreaterThan(0);
    for (const [view, privileges] of byView) {
      expect(privileges, view).toEqual(['SELECT']);
    }
  });

  it('classifies each tier correctly', () => {
    expect(tierOf('Customer')).toBe('tenant-owned');
    expect(tierOf('Port')).toBe('system-capable');
    expect(tierOf('Permission')).toBe('platform');
    expect(tierOf('NotAModel')).toBeUndefined();
  });
});

describe('§4 rule 10 — cross-tenant parent guard', () => {
  /**
   * A tenant-owned row pointing at a system-capable parent cannot have the
   * composite (tenant_id, id) foreign key the rule asks for: a shared port has
   * tenant_id NULL and the reference would never resolve. Neither the plain FK
   * nor RLS notices when such a reference names another workspace's private
   * row — the FK check bypasses RLS, and the policy tests the CHILD's tenant.
   * A trigger per edge is what closes it.
   */
  it('guards every tenant-owned reference to a system-capable parent', async () => {
    // Read from the catalogue, not from a list — a table added next month is
    // covered by this test the day it exists, which is the point.
    const edges = await owner.$queryRaw<{ child: string; col: string; guarded: boolean }[]>`
      WITH cols AS (
        SELECT c.relname AS tbl, a.attname, a.attnotnull
          FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
         WHERE c.relkind = 'r' AND a.attname = 'tenant_id' AND a.attnum > 0),
      edges AS (
        SELECT con.conrelid::regclass::text AS child,
               (SELECT att.attname FROM unnest(con.conkey) k
                  JOIN pg_attribute att
                    ON att.attrelid = con.conrelid AND att.attnum = k) AS col
          FROM pg_constraint con
         WHERE con.contype = 'f'
           AND array_length(con.conkey, 1) = 1
           AND con.conrelid::regclass::text IN (SELECT tbl FROM cols WHERE attnotnull)
           AND con.confrelid::regclass::text IN (SELECT tbl FROM cols WHERE NOT attnotnull))
      SELECT child, col, EXISTS (
               SELECT 1 FROM pg_trigger t
                WHERE t.tgrelid = child::regclass
                  AND NOT t.tgisinternal
                  AND t.tgname = child || '_' || col || '_tenant_guard') AS guarded
        FROM edges
    `;

    // Without this the test passes when the query finds nothing at all, which
    // is how a coverage check quietly stops covering anything.
    expect(edges.length).toBeGreaterThanOrEqual(28);

    const unguarded = edges.filter((e) => !e.guarded).map((e) => `${e.child}.${e.col}`);
    expect(unguarded, `references with no tenant guard: ${unguarded.join(', ')}`).toEqual([]);
  });

  it('refuses a row whose parent belongs to another tenant', async () => {
    // Written through the OWNER client, which bypasses both the Prisma
    // extension and RLS — so this exercises the database on its own, with
    // every application layer removed.
    const carrierType = await owner.carrierType.findFirstOrThrow({ where: { tenantId: null } });
    const carrierOfB = await owner.carrier.create({
      data: { tenantId: tenantB, code: 'GUARD-CAR', name: 'Beta Only Line', typeId: carrierType.id },
      select: { id: true },
    });

    await expect(
      owner.vessel.create({
        data: {
          tenantId: tenantA,
          code: 'GUARD-VSL',
          name: 'Trespasser',
          carrierId: carrierOfB.id,
        },
      }),
    ).rejects.toThrow(/cross-tenant reference/);

    // And the same reference is fine once it points at a shared carrier.
    const shared = await owner.carrier.findFirstOrThrow({ where: { tenantId: null } });
    const ok = await owner.vessel.create({
      data: { tenantId: tenantA, code: 'GUARD-VSL', name: 'Legitimate', carrierId: shared.id },
      select: { id: true },
    });

    await owner.vessel.delete({ where: { id: ok.id } });
    await owner.carrier.delete({ where: { id: carrierOfB.id } });
  });
});

describe('layer 1 — Prisma tenant extension', () => {
  it('returns only the acting tenant rows from a list query', async () => {
    const aCustomers = await withTenant(tenantA, (db) =>
      db.customer.findMany({ select: { name: true, tenantId: true } }),
    );
    expect(aCustomers).toHaveLength(1);
    expect(aCustomers[0]?.name).toBe('Alpha Apparel Ltd');
    expect(aCustomers.every((c) => c.tenantId === tenantA)).toBe(true);

    const bCustomers = await withTenant(tenantB, (db) =>
      db.customer.findMany({ select: { name: true } }),
    );
    expect(bCustomers).toHaveLength(1);
    expect(bCustomers[0]?.name).toBe('Beta Apparel Ltd');
  });

  it('counts only the acting tenant rows', async () => {
    expect(await withTenant(tenantA, (db) => db.customer.count())).toBe(1);
    expect(await withTenant(tenantB, (db) => db.customer.count())).toBe(1);
  });

  it('refuses to hand over another tenant row by id', async () => {
    const beta = await owner.customer.findFirst({
      where: { tenantId: tenantB },
      select: { id: true },
    });
    expect(beta).not.toBeNull();

    const leaked = await withTenant(tenantA, (db) =>
      db.customer.findUnique({ where: { id: beta!.id } }),
    );
    expect(leaked).toBeNull();
  });

  it('overrides a caller-supplied tenantId with the acting tenant', async () => {
    // Claims tenant B while acting as tenant A. The extension must overwrite
    // it rather than trust the caller — the §7A rule 1 failure mode, expressed
    // as a write instead of a read.
    const created = await withTenant(tenantA, (db) =>
      db.industrySector.create({
        data: { tenantId: tenantB, code: 'ISC-Alpha2', name: 'Alpha Leather' },
        select: { tenantId: true },
      }),
    );
    expect(created.tenantId).toBe(tenantA);
  });

  it('cannot update another tenant row', async () => {
    const beta = await owner.customer.findFirst({
      where: { tenantId: tenantB },
      select: { id: true },
    });
    const result = await withTenant(tenantA, (db) =>
      db.customer.updateMany({ where: { id: beta!.id }, data: { name: 'Hijacked' } }),
    );
    expect(result.count).toBe(0);

    const untouched = await owner.customer.findUnique({ where: { id: beta!.id } });
    expect(untouched?.name).toBe('Beta Apparel Ltd');
  });

  it('shows system rows to every tenant but keeps private rows private', async () => {
    const aPorts = await withTenant(tenantA, (db) =>
      db.port.findMany({ where: { OR: [{ code: 'PL-SYS-TEST' }, { code: { startsWith: 'PL-' } }] }, select: { code: true } }),
    );
    const codes = aPorts.map((p) => p.code);
    expect(codes).toContain('PL-SYS-TEST');
    expect(codes).toContain('PL-A-001');
    expect(codes).not.toContain('PL-B-001');
  });

  it('blocks hard deletes (§4 rule 3)', async () => {
    await expect(
      withTenant(tenantA, (db) => db.customer.deleteMany({ where: {} })),
    ).rejects.toThrow(/not allowed/i);
  });

  it('denies by default outside a tenant context', () => {
    // Nothing established a context, so resolving one must throw rather than
    // fall back to an unscoped read.
    expect(() => requireTenantId()).toThrow(/tenant context/i);
  });
});

describe('layer 2 — Postgres RLS, independent of the extension', () => {
  /**
   * These bypass the extension entirely and speak SQL as ff_app, proving the
   * net catches a query where a developer forgot the where clause.
   */
  it('returns only the acting tenant rows from raw SQL', async () => {
    const rows = await withTenant(tenantA, (db) =>
      db.$queryRaw<{ name: string }[]>`SELECT name FROM customer`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe('Alpha Apparel Ltd');
  });

  it('yields nothing when app.tenant_id is unset — denies, never falls open', async () => {
    const rows = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*)::bigint AS count FROM customer
    `;
    expect(rows[0]?.count).toBe(0n);
  });

  it('refuses a cross-tenant insert at the database', async () => {
    await expect(
      withTenant(tenantA, async (db) => {
        await db.$executeRaw`
          INSERT INTO industry_sector (tenant_id, code, name, updated_at)
          VALUES (${tenantB}, 'ISC-Smuggled', 'Smuggled', now())
        `;
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it('will not let a tenant create a system row', async () => {
    await expect(
      withTenant(tenantA, async (db) => {
        await db.$executeRaw`
          INSERT INTO port (tenant_id, code, name, port_code, country, type, updated_at)
          VALUES (NULL, 'PL-FAKE-SYS', 'Fake System Port', 'FAKESY', 'X', 'SEAPORT', now())
        `;
      }),
    ).rejects.toThrow(/row-level security/i);
  });

  it('grants the app role DELETE on pure join tables and nowhere else', async () => {
    /*
     * §4 rule 3 is enforced by privilege, not discipline: ff_app simply cannot
     * DELETE a business record. The exception is M:N join rows, which have no
     * is_active or deleted_at to soft-delete with and reference nothing, so
     * deselecting one can only mean removing it. The list is enumerated so that
     * granting DELETE on a real table fails this test rather than passing
     * quietly.
     */
    const allowed = [
      'agent_expert_area',
      'agent_network_member',
      'agent_port_coverage',
      // An inquiry's recipients are the same shape: a link with no is_active,
      // no deleted_at and nothing referencing it, rewritten wholesale each time
      // the inquiry is saved. Unticking an agent can only mean removing the row.
      'inquiry_party',
      'inquiry_party_contact',
      'role_permission',
      'user_permission',
    ];

    const rows = await owner.$queryRaw<{ table_name: string }[]>`
      SELECT table_name
      FROM information_schema.table_privileges
      WHERE grantee = 'ff_app' AND privilege_type = 'DELETE'
      ORDER BY table_name
    `;
    expect(rows.map((r) => r.table_name)).toEqual(allowed);
  });

  it('writes every tenant-owned policy in the form the planner can estimate', async () => {
    /*
      20260917090000_rls_estimable_tenant_check. The older form,
      `tenant_id = app_current_tenant() AND app_current_agent() IS NULL`,
      admits the same rows but is estimated at 0.5% of any table, so a query
      filtering through related tables nested full scans inside each other —
      9 s for two rows at ~90 bookings. A new table's policy copied from an
      older migration would bring that back for its table, silently.

      The 16 system-capable tables (tenant_id IS NULL rows) keep their own
      shape by design and are excluded here.
    */
    const rows = await owner.$queryRaw<{ tablename: string; qual: string; with_check: string | null }[]>`
      SELECT tablename, qual, with_check
      FROM pg_policies
      WHERE schemaname = 'public'
        AND policyname IN ('tenant_isolation', 'tenant_self')
        AND qual NOT LIKE '%tenant_id IS NULL%'
      ORDER BY tablename
    `;
    expect(rows.length).toBeGreaterThanOrEqual(65);
    const estimable = /^\((tenant_id|id) = app_staff_tenant\(\)\)$/;
    const slow = rows.filter((r) => !estimable.test(r.qual) || !estimable.test(r.with_check ?? ''));
    expect(slow.map((r) => `${r.tablename}: ${r.qual}`)).toEqual([]);
  });

  it('lets the planner see how many rows a tenant table holds', async () => {
    /*
      Why the form above matters, measured rather than asserted from the text.
      Under the older policy a tenant's table was estimated at one row however
      many it held, which is what made nested lookups degrade into nested full
      scans. Checked on the tenant with the most bookings, through the same
      tenant-scoped connection the API uses.
    */
    const [busiest] = await owner.$queryRaw<{ tenant_id: bigint; count: bigint }[]>`
      SELECT tenant_id, count(*)::bigint AS count FROM shipment GROUP BY tenant_id ORDER BY 2 DESC LIMIT 1
    `;
    expect(busiest, 'needs bookings to estimate').toBeDefined();
    const actual = Number(busiest!.count);
    expect(actual).toBeGreaterThanOrEqual(5);

    const plan = await withTenant(busiest!.tenant_id, (db) =>
      db.$queryRawUnsafe<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }[]>(
        'EXPLAIN (FORMAT JSON) SELECT id FROM shipment',
      ),
    );
    const estimated = plan[0]!['QUERY PLAN'][0]!.Plan['Plan Rows'];
    expect(estimated, `estimated ${estimated} of ${actual} rows`).toBeGreaterThanOrEqual(
      Math.max(2, Math.floor(actual * 0.1)),
    );
  });

  it('does not own any table, so policies actually bind', async () => {
    const rows = await owner.$queryRaw<{ count: bigint }[]>`
      SELECT count(*)::bigint AS count
      FROM pg_tables WHERE schemaname = 'public' AND tableowner = 'ff_app'
    `;
    expect(rows[0]?.count).toBe(0n);
  });
});

describe('tenant resolution', () => {
  it('resolves a slug to its tenant', async () => {
    const resolved = await resolveTenantBySlug(SLUG_A);
    expect(resolved?.id).toBe(tenantA);
    expect(resolved?.status).toBe('TRIAL');
  });

  it('returns null for an unknown slug', async () => {
    expect(await resolveTenantBySlug('no-such-workspace')).toBeNull();
  });
});
