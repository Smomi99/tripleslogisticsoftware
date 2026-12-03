import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { env } from '../../config/env';
import { PrismaClient } from '../../generated/prisma/client';
import { withTenant } from '../tenant-client';
import { buildInquiryDrafts, loadReaderCandidates } from './inquiry-reader';

/**
 * §7A rule 4 for "Fill from message": two workspaces, and the reader working
 * for one of them may match nothing that belongs to the other.
 *
 * The reader's only reads are the three lists it matches names against, so this
 * is where the boundary is proved. The model is never shown these lists, and
 * the matching is plain code over whatever `loadReaderCandidates` returns — so
 * if the lists are right, no message, however it is worded, can reach across.
 */

const owner = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});

const SLUG_A = 'ai-iso-alpha';
const SLUG_B = 'ai-iso-beta';

let tenantA: bigint;
let tenantB: bigint;
let alphaCustomerInA: bigint;
let alphaCustomerInB: bigint;
let betaCustomerInB: bigint;
let portA: bigint;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  await owner.$executeRawUnsafe(`DELETE FROM audit_log WHERE tenant_id IN ${scope}`);
  for (const table of ['commodity_item', 'customer', 'industry_sector', 'port']) {
    await owner.$executeRawUnsafe(`DELETE FROM ${table} WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRawUnsafe(`DELETE FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}')`);
}

async function seed(
  slug: string,
  country: string,
  names: { customers: string[]; port: string; portCode: string; commodity: string },
): Promise<{ tenantId: bigint; customerIds: bigint[]; portId: bigint }> {
  const tenant = await owner.tenant.create({
    data: { name: `Iso ${slug}`, slug, country },
    select: { id: true },
  });
  const sector = await owner.industrySector.create({
    data: { tenantId: tenant.id, code: 'IS-iso', name: 'Iso sector' },
    select: { id: true },
  });
  const customerIds: bigint[] = [];
  for (const [index, name] of names.customers.entries()) {
    const customer = await owner.customer.create({
      data: {
        tenantId: tenant.id,
        code: `CUS-iso${index}`,
        name,
        country,
        customerType: 'EXPORTER',
        businessArea: 'OUTBOUND',
        industrySectorId: sector.id,
      },
      select: { id: true },
    });
    customerIds.push(customer.id);
  }
  const port = await owner.port.create({
    data: {
      tenantId: tenant.id,
      code: 'PL-iso',
      name: names.port,
      portCode: names.portCode,
      country,
      type: 'SEAPORT',
    },
    select: { id: true },
  });
  await owner.commodityItem.create({
    data: {
      tenantId: tenant.id,
      code: 'CI-iso',
      industrySectorId: sector.id,
      name: names.commodity,
    },
  });
  return { tenantId: tenant.id, customerIds, portId: port.id };
}

beforeAll(async () => {
  await cleanup();

  // The same company name exists in both workspaces, with different ids: if the
  // reader ever read across, it would be the id that gave it away.
  const a = await seed(SLUG_A, 'Bangladesh', {
    customers: ['Alpha Garments Ltd'],
    port: 'Isoalpha Harbour',
    portCode: 'ZZAHB',
    commodity: 'Isoalpha Goods',
  });
  const b = await seed(SLUG_B, 'Germany', {
    customers: ['Alpha Garments Ltd', 'Beta Garments Ltd'],
    port: 'Isobeta Harbour',
    portCode: 'ZZBHB',
    commodity: 'Isobeta Goods',
  });

  tenantA = a.tenantId;
  tenantB = b.tenantId;
  alphaCustomerInA = a.customerIds[0]!;
  alphaCustomerInB = b.customerIds[0]!;
  betaCustomerInB = b.customerIds[1]!;
  portA = a.portId;
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

describe('Fill from message — workspace isolation', () => {
  it('reads only the asking workspace’s customers, ports and commodities', async () => {
    const candidates = await withTenant(tenantA, (db) => loadReaderCandidates(db, tenantA));

    expect(candidates.customers).toEqual([{ id: alphaCustomerInA.toString(), name: 'Alpha Garments Ltd' }]);
    expect(candidates.customers.map((c) => c.id)).not.toContain(alphaCustomerInB.toString());
    expect(candidates.customers.map((c) => c.id)).not.toContain(betaCustomerInB.toString());

    const portNames = candidates.ports.map((p) => p.name);
    expect(portNames).toContain('Isoalpha Harbour');
    expect(portNames).not.toContain('Isobeta Harbour');

    const goods = candidates.commodities.map((c) => c.name);
    expect(goods).toContain('Isoalpha Goods');
    expect(goods).not.toContain('Isobeta Goods');
  });

  it('is the other workspace’s view when the other workspace asks', async () => {
    const candidates = await withTenant(tenantB, (db) => loadReaderCandidates(db, tenantB));
    expect(candidates.customers.map((c) => c.id).sort()).toEqual(
      [alphaCustomerInB.toString(), betaCustomerInB.toString()].sort(),
    );
    expect(candidates.ports.map((p) => p.name)).not.toContain('Isoalpha Harbour');
    expect(candidates.homeCountry).toBe('Germany');
  });

  it('takes its home country and today from the workspace, not from a message', async () => {
    const candidates = await withTenant(tenantA, (db) => loadReaderCandidates(db, tenantA));
    expect(candidates.homeCountry).toBe('Bangladesh');
    expect(candidates.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('cannot match a customer that only the other workspace has', async () => {
    const candidates = await withTenant(tenantA, (db) => loadReaderCandidates(db, tenantA));
    const result = buildInquiryDrafts(
      {
        customerName: 'Beta Garments Ltd',
        customerCountry: null,
        shipmentType: null,
        movementHint: null,
        commodities: ['Isobeta Goods'],
        commonRemarks: null,
        routes: [
          {
            origin: 'Isobeta Harbour',
            originCountry: null,
            destination: null,
            destinationCountry: null,
            loadingType: null,
            containers: [],
            cbm: null,
            weightKg: null,
            expectedShipmentDate: null,
            remarks: null,
          },
        ],
      },
      candidates,
    );
    const draft = result.drafts[0]!;
    expect(draft.prefill.customerId).toBeUndefined();
    expect(draft.prefill.polId).toBeUndefined();
    expect(draft.prefill.commodityItemIds).toBeUndefined();
    // Offered as a customer to ADD to this workspace, never linked to B's row.
    expect(result.newCustomer?.name).toBe('Beta Garments Ltd');
  });

  it('resolves a name both workspaces share to the asking workspace’s own row', async () => {
    const candidates = await withTenant(tenantA, (db) => loadReaderCandidates(db, tenantA));
    const result = buildInquiryDrafts(
      {
        customerName: 'Alpha Garments Ltd',
        customerCountry: null,
        shipmentType: 'SEA',
        movementHint: null,
        commodities: [],
        commonRemarks: null,
        routes: [
          {
            origin: 'Isoalpha Harbour',
            originCountry: null,
            destination: null,
            destinationCountry: null,
            loadingType: null,
            containers: [],
            cbm: null,
            weightKg: null,
            expectedShipmentDate: null,
            remarks: null,
          },
        ],
      },
      candidates,
    );
    const draft = result.drafts[0]!;
    expect(draft.prefill.customerId).toBe(alphaCustomerInA.toString());
    expect(draft.prefill.customerId).not.toBe(alphaCustomerInB.toString());
    expect(draft.prefill.polId).toBe(portA.toString());
    expect(result.newCustomer).toBeNull();
  });
});
