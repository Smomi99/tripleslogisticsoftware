import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The books, end to end through HTTP — docs/MODULE_ACCOUNTS.md §14.
 *
 * Two workspaces are built from nothing, so every assertion about one is also
 * a check that the other sees none of it (CLAUDE.md §7A rule 4). The money is
 * followed through each sheet the client drew:
 *
 *   Bank Set up -> Account Set up -> the chart's Bank sub ledger
 *   Journal (opening) -> Expense -> Income -> Internal Transfer -> balances
 *   Credit Invoice -> Make Payment (Expense-Vendor) -> the supplier's ledger
 *   Receive (Income) -> the customer's ledger -> cancel the voucher -> back
 *   Receivable-Payable list's new Unbilled column
 *
 * and every figure is checked against arithmetic done here.
 */

const queueMailSpy = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ queued: true })));
vi.mock('../lib/email-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/email-queue')>();
  return { ...actual, queueMail: queueMailSpy };
});

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient, Prisma } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUG_A = 'books-alpha';
const SLUG_B = 'books-beta';
const YEAR = new Date().getUTCFullYear();
const TODAY = new Date().toISOString().slice(0, 10);

interface World {
  tenantId: bigint;
  superToken: string;
  /** May write a journal, not agree it; may record income but not against an invoice. */
  clerkToken: string;
  bareToken: string;
  customerId: bigint;
  carrierId: bigint;
  vendorId: bigint;
  freightHead: bigint;
  /** BL_DRAFTED, invoiced during the run. */
  shipmentId: bigint;
  /** APPROVED_FOR_SHIPMENT, never invoiced: its quote is unbilled. */
  unbilledShipmentId: bigint;
}

let A: World;
let B: World;
let usd: bigint;
let bdt: bigint;
let usdRate: InstanceType<typeof Prisma.Decimal>;
let size20: bigint;
let containerUnit: bigint;

const D = (v: string | number) => new Prisma.Decimal(v);
const fixed4 = (v: InstanceType<typeof Prisma.Decimal>) => v.toDecimalPlaces(4).toFixed(4);

function as(token: string, slug: string) {
  const wrap = (r: request.Test) => r.set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', slug);
  return {
    get: (p: string) => wrap(request(app).get(`/api/tenant/accounts${p}`)),
    post: (p: string) => wrap(request(app).post(`/api/tenant/accounts${p}`)),
    patch: (p: string) => wrap(request(app).patch(`/api/tenant/accounts${p}`)),
    put: (p: string) => wrap(request(app).put(`/api/tenant/accounts${p}`)),
    delete: (p: string) => wrap(request(app).delete(`/api/tenant/accounts${p}`)),
  };
}

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  const wipe = (table: string, extra = '') =>
    owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id IN ${scope}${extra}`);
  for (const table of ['ta_da_claim_line', 'ta_da_claim', 'debit_invoice_receipt', 'supplier_payment', 'opening_settlement', 'journal_line', 'journal_entry', 'bank_account']) {
    await wipe(table);
  }
  await wipe('ledger_account', ' AND parent_id IS NOT NULL');
  await wipe('ledger_account');
  await wipe('bank');
  for (const table of [
    'freight_certificate',
    'debit_invoice_cost_line',
    'debit_invoice_cost',
    'debit_invoice_line',
    'debit_invoice',
    'shipment',
    'quotation_cost_line',
    'quotation_cost',
    'quotation_line',
    'quotation',
    'inquiry',
    'customer',
    'vendor',
    'cost_head',
    'carrier',
    'port',
    'industry_sector',
    'email_log',
    // A paid TA/DA claim tells its employee (owner, 2026-12-17).
    'notification',
    'user',
    'employee',
  ]) {
    await wipe(table);
  }
  await owner.$executeRaw`DELETE FROM tenant WHERE slug IN (${SLUG_A}, ${SLUG_B})`;
}

async function makeWorld(name: string, slug: string, tag: string): Promise<World> {
  const tenant = await owner.tenant.create({
    data: { name, slug, country: 'Bangladesh', currencyId: bdt },
    select: { id: true },
  });
  const tenantId = tenant.id;

  const user = async (code: string, isSuperadmin: boolean) =>
    (
      await owner.user.create({
        data: {
          tenantId,
          code,
          username: `${code.toLowerCase()}-${slug}`,
          email: `${code.toLowerCase()}@${slug}.test`,
          passwordHash: 'x',
          isSuperadmin,
        },
        select: { id: true },
      })
    ).id;
  const token = (id: bigint, isSuperadmin: boolean, permissions: string[]) =>
    signAccessToken({ sub: id.toString(), tenantId: tenantId.toString(), isSuperadmin, permissions, tokenVersion: 0 });

  const superId = await user(`USR-S${tag}`, true);
  const clerkId = await user(`USR-C${tag}`, false);
  const bareId = await user(`USR-B${tag}`, false);

  const sector = await owner.industrySector.create({
    data: { tenantId, code: `ISC-${tag}`, name: `Garments ${tag}` },
    select: { id: true },
  });
  const customer = await owner.customer.create({
    data: {
      tenantId,
      code: `CUS-${tag}`,
      name: `Shafidi Exports ${tag}`,
      country: 'Bangladesh',
      customerType: 'EXPORTER',
      businessArea: 'OUTBOUND',
      industrySectorId: sector.id,
    },
    select: { id: true },
  });
  const port = async (code: string, portName: string) =>
    (
      await owner.port.create({
        data: { tenantId, code: `PL-${tag}${code}`, name: portName, portCode: `Y${tag}${code}`, country: 'Bangladesh', type: 'SEAPORT' },
        select: { id: true },
      })
    ).id;
  const pol = await port('1', `Chittagong ${tag}`);
  const pod = await port('2', `Hamburg ${tag}`);
  const carrierType = await owner.carrierType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const carrier = await owner.carrier.create({
    data: { tenantId, code: `CAR-${tag}`, name: `CMA-CGM ${tag}`, typeId: carrierType.id },
    select: { id: true },
  });
  const vendorType = await owner.vendorType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  // §14.6: a vendor we owe BDT 20,000 from before the system — CRM's opening.
  const vendor = await owner.vendor.create({
    data: {
      tenantId,
      code: `VND-${tag}`,
      name: `Trust Cargo ${tag}`,
      country: 'Bangladesh',
      vendorTypeId: vendorType.id,
      weOwe: '20000',
      openingCurrencyId: bdt,
    },
    select: { id: true },
  });
  const freightHead = (
    await owner.costHead.create({
      data: { tenantId, code: `CH-${tag}1`, category: 'SERVICE', name: 'Ocean Freight', unitId: containerUnit },
      select: { id: true },
    })
  ).id;

  const source = await owner.inquirySource.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const quotationFor = async (n: string) => {
    const inquiry = await owner.inquiry.create({
      data: {
        tenantId,
        code: `INQ-${YEAR}-8${tag}000${n}`,
        seriesYear: YEAR,
        inquiryDate: new Date(`${TODAY}T00:00:00Z`),
        sourceId: source.id,
        shipmentType: 'SEA',
        customerId: customer.id,
        movementType: 'OUTBOUND',
        polId: pol,
        podId: pod,
      },
      select: { id: true },
    });
    const quotation = await owner.quotation.create({
      data: {
        tenantId,
        code: `QTN-${YEAR}-8${tag}000${n}`,
        seriesYear: YEAR,
        inquiryId: inquiry.id,
        quotationDate: new Date(`${TODAY}T00:00:00Z`),
        customerId: customer.id,
        shipmentType: 'SEA',
        movementType: 'OUTBOUND',
        polId: pol,
        podId: pod,
        carrierId: carrier.id,
        localCurrencyId: bdt,
        conversionRate: usdRate,
        status: 'ACCEPTED',
      },
      select: { id: true },
    });
    await owner.quotationLine.create({
      data: {
        tenantId,
        quotationId: quotation.id,
        sortOrder: 0,
        costHeadId: freightHead,
        costHeadName: 'Ocean Freight',
        containerSizeId: size20,
        containerSizeName: '20STD',
        costUnitId: containerUnit,
        unitName: 'Container',
        quantity: '1',
        sellingPrice: '1000',
        currencyId: usd,
        currencyCode: 'USD',
        conversionRate: usdRate,
      },
    });
    return quotation.id;
  };
  const shipment = async (n: string, status: 'BL_DRAFTED' | 'APPROVED_FOR_SHIPMENT') =>
    (
      await owner.shipment.create({
        data: {
          tenantId,
          code: `BKG-${YEAR}-8${tag}000${n}`,
          seriesYear: YEAR,
          quotationId: await quotationFor(n),
          shipmentType: 'SEA',
          customerId: customer.id,
          carrierId: carrier.id,
          polId: pol,
          podId: pod,
          loadingType: 'FCL',
          status,
        },
        select: { id: true },
      })
    ).id;

  return {
    tenantId,
    superToken: await token(superId, true, []),
    clerkToken: await token(clerkId, false, [
      'ACCOUNTS.JOURNAL.VIEW',
      'ACCOUNTS.JOURNAL.CREATE',
      'ACCOUNTS.INCOME.VIEW',
      'ACCOUNTS.INCOME.CREATE',
      // Sees an account's ledger, may not export it.
      'ACCOUNTS.ACCOUNT_SETUP.VIEW',
    ]),
    bareToken: await token(bareId, false, []),
    customerId: customer.id,
    carrierId: carrier.id,
    vendorId: vendor.id,
    freightHead,
    shipmentId: await shipment('1', 'BL_DRAFTED'),
    unbilledShipmentId: await shipment('2', 'APPROVED_FOR_SHIPMENT'),
  };
}

beforeAll(async () => {
  usd = (await owner.currency.findFirstOrThrow({ where: { tenantId: null, currency: { startsWith: 'USD' } } })).id;
  usdRate = (await owner.currency.findFirstOrThrow({ where: { id: usd }, select: { conversion: true } })).conversion;
  bdt = (await owner.currency.findFirstOrThrow({ where: { tenantId: null, currency: { startsWith: 'BDT' } } })).id;
  size20 = (await owner.containerSize.findFirstOrThrow({ where: { tenantId: null, code: '20STD' } })).id;
  containerUnit = (await owner.costUnit.findFirstOrThrow({ where: { tenantId: null, name: 'Container' } })).id;

  await cleanup();
  A = await makeWorld('Books Alpha', SLUG_A, 'A');
  B = await makeWorld('Books Beta', SLUG_B, 'B');
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

const asA = () => as(A.superToken, SLUG_A);
const asB = () => as(B.superToken, SLUG_B);

interface Option {
  id: string;
  label: string;
  systemKey: string | null;
  balance: string | null;
}
let bank: string;
let cash: string;
let options: { moneyAccounts: Option[]; accounts: Option[] };

const account = (key: string): string => {
  const found = options.accounts.find((a) => a.systemKey === key);
  if (found === undefined) throw new Error(`no ${key} on the chart`);
  return found.id;
};

async function refreshOptions(): Promise<void> {
  const res = await asA().get('/vouchers/options');
  expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
  options = res.body.data;
}

async function moneyBalance(id: string): Promise<string> {
  await refreshOptions();
  return options.moneyAccounts.find((a) => a.id === id)!.balance!;
}

// ---------------------------------------------------------------------------

describe('Chart of accounts (§14.1)', () => {
  it('gives a new workspace the predefined chart the first time it is opened', async () => {
    const res = await asA().get('/chart');
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    const heads = res.body.data.heads as { accountType: string; ledgers: { name: string; subLedgers: { name: string }[] }[] }[];
    // The sheet's own order: Expense, Income, Owners Equity, Liabilities, Asset.
    expect(heads.map((h) => h.accountType)).toEqual(['EXPENSE', 'INCOME', 'EQUITY', 'LIABILITY', 'ASSET']);
    const expense = heads[0]!;
    expect(expense.ledgers[0]!.name).toBe('Cost of Service');
    expect(expense.ledgers[0]!.subLedgers.map((s) => s.name)).toContain('Sea Freight-FCL');
    const asset = heads[4]!;
    expect(asset.ledgers.map((l) => l.name)).toEqual(
      expect.arrayContaining(['Bank', 'Cash', 'Expected Payments from Customers']),
    );
    // Opening it twice seeds nothing twice.
    await asA().get('/chart');
    const count = await owner.ledgerAccount.count({ where: { tenantId: A.tenantId, systemKey: 'ASSET.CASH' } });
    expect(count).toBe(1);
  });

  it('adds a sub ledger under a ledger ("+ ADD new"), and a new ledger under a head ("++")', async () => {
    const chart = (await asA().get('/chart')).body.data;
    const operating = chart.heads[0].ledgers.find((l: { name: string }) => l.name === 'Operating Expense');
    const sub = await asA().post('/chart').send({ accountType: 'EXPENSE', parentId: operating.id, name: 'Courier' });
    expect(sub.status, JSON.stringify(sub.body.error ?? {})).toBe(201);
    const ledger = await asA().post('/chart').send({ accountType: 'EXPENSE', name: 'Depreciation' });
    expect(ledger.status).toBe(201);

    const twice = await asA().post('/chart').send({ accountType: 'EXPENSE', parentId: operating.id, name: 'courier' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('DUPLICATE_NAME');
  });

  it('sends bank accounts to Account Set up, and keeps Bank and Cash switched on', async () => {
    const chart = (await asA().get('/chart')).body.data;
    const bankLedger = chart.heads[4].ledgers.find((l: { systemKey: string }) => l.systemKey === 'ASSET.BANK');
    const underBank = await asA().post('/chart').send({ accountType: 'ASSET', parentId: bankLedger.id, name: 'Bank Asia Ltd-878' });
    expect(underBank.status).toBe(400);
    expect(underBank.body.error.message).toContain('Account Set up');

    const off = await asA().post(`/chart/${bankLedger.id}/toggle-status`);
    expect(off.status).toBe(409);
    expect(off.body.error.code).toBe('STRUCTURAL_ACCOUNT');
  });

  it('refuses, in the database, a chart three levels deep', async () => {
    const sub = await owner.ledgerAccount.findFirstOrThrow({
      where: { tenantId: A.tenantId, systemKey: 'ASSET.CASH.ON_HAND' },
      select: { id: true },
    });
    await expect(
      owner.ledgerAccount.create({
        data: { tenantId: A.tenantId, code: 'ACC-DEEP', accountType: 'ASSET', parentId: sub.id, name: 'Petty cash tin' },
      }),
    ).rejects.toThrow(/two levels deep/);
  });
});

describe('Bank Set up and Account Set up (§14.3)', () => {
  it('sets up a branch, then an account at it that appears on the chart under Bank', async () => {
    const branch = await asA()
      .post('/banks')
      .send({ bankName: 'Bank Asia Plc', branch: 'Ring Road', bankAddress: 'Ring Road, Mohammadpur, Dhaka', swiftNo: 'BAHDD9876', routingNo: '07214563' });
    expect(branch.status, JSON.stringify(branch.body.error ?? {})).toBe(201);
    expect(branch.body.data.code).toBe('BNK-001');

    const again = await asA().post('/banks').send({ bankName: 'bank asia plc', branch: 'ring road' });
    expect(again.status).toBe(409);

    const acct = await asA()
      .post('/bank-accounts')
      .send({ accountName: 'Triple S Logistics', accountNo: '08633033878', bankId: branch.body.data.id });
    expect(acct.status, JSON.stringify(acct.body.error ?? {})).toBe(201);
    // Sheet Z11: "Bank Asia Ltd-878" — the bank and the last three digits.
    expect(acct.body.data.ledgerName).toBe('Bank Asia Plc-878');
    expect(acct.body.data.swiftNo).toBe('BAHDD9876');
    bank = acct.body.data.ledgerAccountId;

    await refreshOptions();
    expect(options.moneyAccounts.map((a) => a.label)).toEqual(
      expect.arrayContaining(['Bank › Bank Asia Plc-878', 'Cash › Cash on Hand']),
    );
    cash = account('ASSET.CASH.ON_HAND');
  });

  it('keeps the chart name in step with the account, and refuses to rename it from the chart', async () => {
    const chart = (await asA().get('/chart')).body.data;
    const bankLedger = chart.heads[4].ledgers.find((l: { systemKey: string }) => l.systemKey === 'ASSET.BANK');
    const sub = bankLedger.subLedgers.find((s: { id: string }) => s.id === bank);
    expect(sub.bankAccountId).not.toBeNull();
    const rename = await asA().patch(`/chart/${bank}`).send({ name: 'Something else' });
    expect(rename.status).toBe(409);
    expect(rename.body.error.code).toBe('BANK_ACCOUNT_LEDGER');
  });
});

describe('the four Transaction screens (§14.4)', () => {
  it('Journal: an opening balance agreed into the books (Save & agreed)', async () => {
    const res = await asA()
      .post('/journal')
      .send({
        entryDate: TODAY,
        description: 'Opening balance of the Bank Asia account',
        post: true,
        lines: [
          { ledgerAccountId: bank, debit: '500000', credit: '' },
          { ledgerAccountId: account('EQUITY.OWNER.OPENING_BALANCE'), debit: '', credit: '500000' },
        ],
      });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    expect(res.body.data.code).toBe(`JV-${YEAR}-000001`);
    expect(res.body.data.status).toBe('POSTED');
    expect(await moneyBalance(bank)).toBe('500000.0000');
  });

  it('Journal: refuses a difference, and a draft (Save) moves nothing until it is agreed', async () => {
    const unbalanced = await asA()
      .post('/journal')
      .send({
        entryDate: TODAY,
        lines: [
          { ledgerAccountId: account('EXPENSE.PAYROLL.SALARY'), debit: '50000', credit: '' },
          { ledgerAccountId: bank, debit: '', credit: '40000' },
        ],
      });
    expect(unbalanced.status).toBe(400);
    expect(unbalanced.body.error.message).toContain('must be equal');

    // The Journal sheet's own example: "Salary for the month of Sep 2026".
    const clerk = as(A.clerkToken, SLUG_A);
    const draft = await clerk.post('/journal').send({
      entryDate: TODAY,
      description: 'Salary for the month of Sep 2026',
      lines: [
        { ledgerAccountId: account('EXPENSE.PAYROLL.SALARY'), debit: '50000', credit: '' },
        { ledgerAccountId: bank, debit: '', credit: '50000' },
      ],
    });
    expect(draft.status, JSON.stringify(draft.body.error ?? {})).toBe(201);
    expect(draft.body.data.status).toBe('DRAFT');
    expect(draft.body.data.editable).toBe(true);
    expect(await moneyBalance(bank)).toBe('500000.0000');

    // The clerk may write it, not agree it.
    const agree = await clerk.post(`/journal/${draft.body.data.id}/post`);
    expect(agree.status).toBe(403);
    const self = await clerk.post('/journal').send({
      entryDate: TODAY,
      post: true,
      lines: [
        { ledgerAccountId: account('EXPENSE.PAYROLL.SALARY'), debit: '1', credit: '' },
        { ledgerAccountId: bank, debit: '', credit: '1' },
      ],
    });
    expect(self.status).toBe(403);

    const agreed = await asA().post(`/journal/${draft.body.data.id}/post`);
    expect(agreed.status, JSON.stringify(agreed.body.error ?? {})).toBe(200);
    expect(agreed.body.data.status).toBe('POSTED');
    expect(await moneyBalance(bank)).toBe('450000.0000');

    const edit = await asA()
      .patch(`/journal/${draft.body.data.id}`)
      .send({ entryDate: TODAY, lines: draft.body.data.lines });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('NOT_DRAFT');
  });

  it('Expense: Dr the categories, Cr "Payment from" — and the rows must add up', async () => {
    const off = await asA()
      .post('/expense')
      .send({
        entryDate: TODAY,
        moneyAccountId: bank,
        amount: '12000',
        lines: [{ ledgerAccountId: account('EXPENSE.OPERATING.RENT'), amount: '10000' }],
      });
    expect(off.status).toBe(400);
    expect(off.body.error.message).toContain('difference must be nil');

    const notExpense = await asA()
      .post('/expense')
      .send({ entryDate: TODAY, moneyAccountId: bank, amount: '1', lines: [{ ledgerAccountId: account('INCOME.OTHER.FIXED_DEPOSIT'), amount: '1' }] });
    expect(notExpense.status).toBe(400);

    const res = await asA()
      .post('/expense')
      .send({
        entryDate: TODAY,
        description: 'Office rent and internet, September',
        moneyAccountId: bank,
        amount: '12000',
        lines: [
          { ledgerAccountId: account('EXPENSE.OPERATING.RENT'), amount: '10000' },
          { ledgerAccountId: account('EXPENSE.OPERATING.INTERNET'), amount: '2000' },
        ],
      });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    expect(res.body.data.code).toBe(`PV-${YEAR}-000001`);
    expect(res.body.data.lines.map((l: { debit: string; credit: string }) => [l.debit, l.credit])).toEqual([
      ['10000.0000', '0.0000'],
      ['2000.0000', '0.0000'],
      ['0.0000', '12000.0000'],
    ]);
    expect(await moneyBalance(bank)).toBe('438000.0000');
  });

  it('Income (Other): Dr "Deposit to", Cr the categories', async () => {
    const res = await asA()
      .post('/income')
      .send({
        entryDate: TODAY,
        moneyAccountId: cash,
        amount: '3000',
        lines: [{ ledgerAccountId: account('INCOME.OTHER.FIXED_DEPOSIT'), amount: '3000' }],
      });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    expect(res.body.data.code).toBe(`RV-${YEAR}-000001`);
    expect(await moneyBalance(cash)).toBe('3000.0000');
  });

  it('Internal Transfer: out of one money account, into another — never into itself', async () => {
    const self = await asA()
      .post('/internal-transfer')
      .send({ entryDate: TODAY, moneyAccountId: bank, amount: '100', lines: [{ ledgerAccountId: bank, amount: '100' }] });
    expect(self.status).toBe(400);

    const notMoney = await asA()
      .post('/internal-transfer')
      .send({ entryDate: TODAY, moneyAccountId: bank, amount: '100', lines: [{ ledgerAccountId: account('EXPENSE.OPERATING.RENT'), amount: '100' }] });
    expect(notMoney.status).toBe(400);

    const res = await asA()
      .post('/internal-transfer')
      .send({ entryDate: TODAY, moneyAccountId: bank, amount: '8000', lines: [{ ledgerAccountId: cash, amount: '8000' }] });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    expect(res.body.data.code).toBe(`TV-${YEAR}-000001`);
    expect(await moneyBalance(bank)).toBe('430000.0000');
    expect(await moneyBalance(cash)).toBe('11000.0000');
  });

  it('shows the chart the same money, each ledger adding up its sub ledgers', async () => {
    const chart = (await asA().get('/chart')).body.data;
    const operating = chart.heads[0].ledgers.find((l: { name: string }) => l.name === 'Operating Expense');
    expect(operating.balance).toBe('12000.0000');
    const assets = chart.heads[4].ledgers;
    expect(assets.find((l: { systemKey: string }) => l.systemKey === 'ASSET.BANK').balance).toBe('430000.0000');
    // Owners Equity is credit-normal, so the opening shows positive.
    const owner_ = chart.heads[2].ledgers.find((l: { systemKey: string }) => l.systemKey === 'EQUITY.OWNER');
    expect(owner_.balance).toBe('500000.0000');
  });

  it('cancels a voucher with a reason, and takes it out of the balances', async () => {
    const list = await asA().get('/internal-transfer');
    expect(list.status).toBe(200);
    const transfer = list.body.data[0];
    expect(transfer.accounts).toBe('Bank Asia Plc-878 → Cash on Hand');

    const bare = await asA().post(`/internal-transfer/${transfer.id}/cancel`).send({ reason: ' ' });
    expect(bare.status).toBe(400);
    const done = await asA().post(`/internal-transfer/${transfer.id}/cancel`).send({ reason: 'Keyed twice' });
    expect(done.status).toBe(200);
    expect(done.body.data.status).toBe('CANCELLED');
    expect(done.body.data.code).toBe(`TV-${YEAR}-000001`);
    expect(await moneyBalance(bank)).toBe('438000.0000');
    expect(await moneyBalance(cash)).toBe('3000.0000');
  });

  it('refuses, in the database, a posted voucher that does not balance', async () => {
    await expect(
      owner.$transaction(async (tx) => {
        const entry = await tx.journalEntry.create({
          data: {
            tenantId: A.tenantId,
            code: `JV-${YEAR}-999999`,
            seriesYear: YEAR,
            kind: 'JOURNAL',
            entryDate: new Date(`${TODAY}T00:00:00Z`),
            status: 'POSTED',
          },
          select: { id: true },
        });
        await tx.journalLine.createMany({
          data: [
            { tenantId: A.tenantId, journalEntryId: entry.id, ledgerAccountId: BigInt(bank), debit: '10' },
            { tenantId: A.tenantId, journalEntryId: entry.id, ledgerAccountId: BigInt(cash), credit: '9' },
          ],
        });
      }),
    ).rejects.toThrow(/does not balance/);
  });
});

// ---------------------------------------------------------------------------

let debitInvoiceId: string;
let carrierCostId: string;

describe('Credit Invoice and Make Payment (§14.2, §14.6)', () => {
  it('lists the carrier’s invoice once the debit invoice is issued', async () => {
    const made = await asA()
      .post(`/shipments/${A.shipmentId}/debit-invoice`)
      .send({
        invoiceDate: TODAY,
        currencyId: usd.toString(),
        conversionRate: usdRate.toString(),
        recipientEmails: ['accounts@shafidi-a.test'],
        lines: [{ costHeadId: A.freightHead.toString(), containerSizeId: size20.toString(), quantity: '1', unitPrice: '1000' }],
        costs: [
          {
            partyType: 'CARRIER',
            partyId: A.carrierId.toString(),
            supplierInvoiceNo: 'Inv-CMA-001',
            currencyId: usd.toString(),
            conversionRate: usdRate.toString(),
            lines: [{ costHeadId: A.freightHead.toString(), containerSizeId: size20.toString(), quantity: '1', unitPrice: '800' }],
          },
        ],
      });
    expect(made.status, JSON.stringify(made.body.error ?? {})).toBe(201);
    debitInvoiceId = made.body.data.id;
    carrierCostId = made.body.data.costs[0].id;

    // A draft's supplier invoice is not a credit invoice yet — it is unbilled.
    const before = await asA().get('/credit-invoices');
    expect(before.body.data).toEqual([]);

    const sent = await asA().post(`/debit-invoices/${debitInvoiceId}/send`).send({ to: ['accounts@shafidi-a.test'] });
    expect(sent.status, JSON.stringify(sent.body.error ?? {})).toBe(200);

    const list = await asA().get('/credit-invoices');
    expect(list.status, JSON.stringify(list.body.error ?? {})).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      id: carrierCostId,
      supplierInvoiceNo: 'Inv-CMA-001',
      partyName: 'CMA-CGM A',
      currencyCode: 'USD',
      amount: '800.0000',
      // Sheet G8: =F8*E8.
      amountBase: fixed4(D(800).times(usdRate)),
      paymentStatus: 'UNPAID',
      deletable: true,
    });
  });

  it('offers the invoice under "Select Invoice No", with what is still owed', async () => {
    const docs = await asA().get(`/vouchers/open-documents?partyType=CARRIER&partyId=${A.carrierId}`);
    expect(docs.status, JSON.stringify(docs.body.error ?? {})).toBe(200);
    expect(docs.body.data).toEqual([
      expect.objectContaining({
        against: 'INVOICE',
        documentId: carrierCostId,
        reference: 'Inv-CMA-001',
        outstanding: '800.0000',
        serviceKey: 'SEA_FCL',
        // The block's frozen rate, to suggest what the bank will move.
        conversionRate: usdRate.toString(),
        isBaseCurrency: false,
      }),
    ]);

    // `Make Payment` names only the credit invoice; the form asks whose it is.
    const party = await asA().get(`/vouchers/document-party?creditInvoice=${carrierCostId}`);
    expect(party.status, JSON.stringify(party.body.error ?? {})).toBe(200);
    expect(party.body.data).toEqual({ partyType: 'CARRIER', partyId: A.carrierId.toString(), partyName: 'CMA-CGM A' });
    const customer = await asA().get(`/vouchers/document-party?debitInvoice=${debitInvoiceId}`);
    expect(customer.body.data).toMatchObject({ partyType: 'CUSTOMER', partyId: A.customerId.toString() });
    expect((await asB().get(`/vouchers/document-party?creditInvoice=${carrierCostId}`)).status).toBe(404);
  });

  it('pays part of it (Expense-Vendor), then the rest, and refuses a cent more', async () => {
    const pay = (amount: string) =>
      asA()
        .post('/expense')
        .send({
          entryDate: TODAY,
          moneyAccountId: bank,
          amount: fixed4(D(amount).times(usdRate)),
          lines: [{ ledgerAccountId: account('EXPENSE.COST_OF_SERVICE.SEA_FCL'), amount: fixed4(D(amount).times(usdRate)) }],
          settlement: { partyType: 'CARRIER', partyId: A.carrierId.toString(), against: 'INVOICE', documentId: carrierCostId, amount },
        });

    const part = await pay('300');
    expect(part.status, JSON.stringify(part.body.error ?? {})).toBe(201);
    expect(part.body.data.party).toMatchObject({ type: 'CARRIER', name: 'CMA-CGM A' });
    expect(part.body.data.settlement).toMatchObject({ reference: 'Inv-CMA-001', amount: '300.0000' });

    let list = await asA().get('/credit-invoices');
    expect(list.body.data[0]).toMatchObject({ paymentStatus: 'PARTIAL', paidAmount: '300.0000', outstandingAmount: '500.0000', deletable: false });

    const over = await pay('501');
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('OVER_PAID');

    const rest = await pay('500');
    expect(rest.status, JSON.stringify(rest.body.error ?? {})).toBe(201);
    list = await asA().get('/credit-invoices?payment=PAID');
    expect(list.body.data.map((r: { id: string }) => r.id)).toEqual([carrierCostId]);

    // "Pay to : ledger will update ( minus )": nothing is owed the carrier now.
    const rp = await asA().get('/receivable-payable?partyType=CARRIER&openOnly=false');
    const carrier = rp.body.data.find((r: { partyName: string }) => r.partyName === 'CMA-CGM A');
    expect(carrier.payableUsd).toBe('0.0000');
    expect(carrier.payableBase).toBe('0.0000');

    const ledger = await asA().get(`/receivable-payable/CARRIER/${A.carrierId}`);
    expect(ledger.body.data.entries.map((e: { kind: string }) => e.kind)).toEqual(['SUPPLIER_INVOICE', 'PAYMENT', 'PAYMENT']);
    expect(ledger.body.data.entries[0].paymentStatus).toBe('PAID');
    expect(ledger.body.data.entries[1].journalEntryCode).toMatch(/^PV-/);
  });

  it('opens one credit invoice with its lines and the payments made against it', async () => {
    const res = await asA().get(`/credit-invoices/${carrierCostId}`);
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    expect(res.body.data).toMatchObject({
      id: carrierCostId,
      supplierInvoiceNo: 'Inv-CMA-001',
      partyType: 'CARRIER',
      partyName: 'CMA-CGM A',
      debitInvoiceId,
      customerName: 'Shafidi Exports A',
      currencyCode: 'USD',
      totalAmount: '800.0000',
      paidAmount: '800.0000',
      outstandingAmount: '0.0000',
      paymentStatus: 'PAID',
    });
    expect(res.body.data.lines).toHaveLength(1);
    expect(res.body.data.lines[0]).toMatchObject({ amount: '800.0000', amountBase: fixed4(D(800).times(usdRate)) });
    expect(res.body.data.payments.map((p: { amount: string }) => p.amount)).toEqual(['300.0000', '500.0000']);
    expect(res.body.data.payments[0].journalEntryCode).toMatch(/^PV-/);

    expect((await asA().get('/credit-invoices/999999999')).status).toBe(404);
  });

  it('will not let a paid credit invoice be deleted, repriced below what was paid, or its debit invoice cancelled', async () => {
    const del = await asA().delete(`/credit-invoices/${carrierCostId}`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('CREDIT_INVOICE_PAID');

    const inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
    expect(inv.costs[0]).toMatchObject({ paymentStatus: 'PAID', paidAmount: '800.0000' });
    const cheaper = await asA()
      .put(`/debit-invoices/${debitInvoiceId}/costs`)
      .send({
        costs: [
          {
            id: carrierCostId,
            partyType: 'CARRIER',
            partyId: A.carrierId.toString(),
            supplierInvoiceNo: 'Inv-CMA-001',
            currencyId: usd.toString(),
            conversionRate: usdRate.toString(),
            lines: [{ costHeadId: A.freightHead.toString(), quantity: '1', unitPrice: '700' }],
          },
        ],
      });
    expect(cheaper.status).toBe(409);
    expect(cheaper.body.error.code).toBe('CREDIT_INVOICE_PAID');

    const cancel = await asA().post(`/debit-invoices/${debitInvoiceId}/cancel`).send({ reason: 'Wrong customer' });
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.code).toBe('MONEY_PAID');
  });

  it('Create New adds a supplier’s bill to an issued debit invoice and leaves its other bills alone (§14.17)', async () => {
    // The form's lists: the cost block's lookups, and the issued invoices a bill can go on.
    const options = await asA().get('/credit-invoices/options');
    expect(options.status, JSON.stringify(options.body.error ?? {})).toBe(200);
    expect(options.body.data.vendors.map((v: { id: string }) => v.id)).toContain(A.vendorId.toString());
    const targets = await asA().get(`/credit-invoices/debit-invoices?search=${encodeURIComponent('Shafidi')}`);
    expect(targets.status).toBe(200);
    expect(targets.body.data).toEqual([expect.objectContaining({ id: debitInvoiceId, customerName: 'Shafidi Exports A' })]);
    // Another workspace is offered none of them.
    expect((await asB().get('/credit-invoices/debit-invoices')).body.data.map((t: { id: string }) => t.id)).not.toContain(debitInvoiceId);

    const bill = (cost: Record<string, unknown>) =>
      asA()
        .post('/credit-invoices')
        .send({
          debitInvoiceId,
          cost: {
            partyType: 'VENDOR',
            partyId: A.vendorId.toString(),
            supplierInvoiceNo: 'KCT-77',
            currencyId: bdt.toString(),
            conversionRate: '1',
            lines: [{ costHeadId: A.freightHead.toString(), quantity: '2', unitPrice: '1500' }],
            ...cost,
          },
        });

    const noLines = await bill({ lines: [] });
    expect(noLines.status).toBe(400);
    expect(JSON.stringify(noLines.body.error)).toContain('Add at least one charge.');
    const nobody = await bill({ partyId: '' });
    expect(nobody.status).toBe(400);
    expect(JSON.stringify(nobody.body.error)).toContain('Choose the vendor this bill is from.');
    const elsewhere = await asA().post('/credit-invoices').send({ debitInvoiceId: '999999999', cost: { partyType: 'VENDOR', partyId: A.vendorId.toString(), currencyId: bdt.toString(), conversionRate: '1', lines: [{ costHeadId: A.freightHead.toString(), quantity: '1', unitPrice: '1' }] } });
    expect(elsewhere.status).toBe(400);
    // Adding a bill changes the debit invoice's cost side: the grant that does that there.
    expect((await as(A.clerkToken, SLUG_A).post('/credit-invoices').send({})).status).toBe(403);

    const made = await bill({});
    expect(made.status, JSON.stringify(made.body.error ?? {})).toBe(201);
    expect(made.body.data).toMatchObject({ debitInvoiceId });
    const id: string = made.body.data.id;

    const list = await asA().get('/credit-invoices?search=KCT-77');
    expect(list.body.data).toEqual([
      expect.objectContaining({ id, partyName: expect.any(String), currencyCode: 'BDT', amount: '3000.0000', amountBase: '3000.0000', paymentStatus: 'UNPAID' }),
    ]);
    // The carrier's paid bill is exactly as it was, and the invoice's cost total takes the new one.
    const inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
    expect(inv.costs.map((c: { id: string; paymentStatus: string }) => [c.id, c.paymentStatus])).toEqual([
      [carrierCostId, 'PAID'],
      [id, 'UNPAID'],
    ]);
    expect(inv.costTotalBase).toBe(fixed4(D(800).times(usdRate).plus(3000)));

    // Unpaid, it can be deleted again from the list — and is, so later tests see the books as they were.
    expect((await asA().delete(`/credit-invoices/${id}`)).status).toBe(200);
  });
});

describe('Receive against a debit invoice (§14.6)', () => {
  let voucherId: string;

  it('needs the Debit Invoice RECEIVE grant as well as Income', async () => {
    const clerk = as(A.clerkToken, SLUG_A);
    const res = await clerk.post('/income').send({
      entryDate: TODAY,
      moneyAccountId: cash,
      amount: '1',
      lines: [{ ledgerAccountId: account('INCOME.SERVICE.SEA_FCL'), amount: '1' }],
      settlement: { partyType: 'CUSTOMER', partyId: A.customerId.toString(), against: 'INVOICE', documentId: debitInvoiceId, amount: '1' },
    });
    expect(res.status).toBe(403);
  });

  it('banks the money, closes the invoice, and cancelling the voucher opens it again', async () => {
    const banked = fixed4(D(1000).times(usdRate));
    const res = await asA()
      .post('/income')
      .send({
        entryDate: TODAY,
        moneyAccountId: bank,
        amount: banked,
        lines: [{ ledgerAccountId: account('INCOME.SERVICE.SEA_FCL'), amount: banked }],
        settlement: { partyType: 'CUSTOMER', partyId: A.customerId.toString(), against: 'INVOICE', documentId: debitInvoiceId, amount: '1000' },
      });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    voucherId = res.body.data.id;

    let inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
    expect(inv.displayStatus).toBe('PAID');

    const cancelled = await asA().post(`/income/${voucherId}/cancel`).send({ reason: 'Cheque bounced' });
    expect(cancelled.status).toBe(200);
    inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
    expect(inv.displayStatus).toBe('UNPAID');
    expect(inv.receipts).toEqual([]);
  });

  describe('with a bank charge (§14.15)', () => {
    // USD 1,000 sent; the bank kept BDT 500 and credited the rest.
    const gross = () => D(1000).times(usdRate);
    const deposited = () => fixed4(gross().minus(500));
    const receive = (lines: { ledgerAccountId: string; amount: string }[]) =>
      asA()
        .post('/income')
        .send({
          entryDate: TODAY,
          moneyAccountId: bank,
          amount: deposited(),
          bankCharge: '500',
          lines,
          settlement: { partyType: 'CUSTOMER', partyId: A.customerId.toString(), against: 'INVOICE', documentId: debitInvoiceId, amount: '1000' },
        });

    it('wants the rows to come to the deposit and the charge together', async () => {
      const res = await receive([{ ledgerAccountId: account('INCOME.SERVICE.SEA_FCL'), amount: deposited() }]);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('the amount and the bank charge come to');
    });

    it('books the charge to Bank Service Charge, settles the invoice in full, and shows it on the debit note', async () => {
      const res = await receive([{ ledgerAccountId: account('INCOME.SERVICE.SEA_FCL'), amount: fixed4(gross()) }]);
      expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
      const lines = (res.body.data.lines as { ledgerAccountId: string; debit: string; credit: string }[]).map((l) => [
        l.ledgerAccountId,
        l.debit,
        l.credit,
      ]);
      expect(lines).toEqual([
        [bank, deposited(), '0.0000'],
        [account('EXPENSE.OPERATING.BANK_CHARGE'), '500.0000', '0.0000'],
        [account('INCOME.SERVICE.SEA_FCL'), '0.0000', fixed4(gross())],
      ]);

      let inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
      expect(inv.displayStatus).toBe('PAID');
      expect(inv.receipts).toEqual([expect.objectContaining({ amount: '1000.0000', bankChargeBase: '500.0000' })]);

      // Cancelled, the charge goes with the receipt.
      expect((await asA().post(`/income/${res.body.data.id}/cancel`).send({ reason: 'Wrong account' })).status).toBe(200);
      inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
      expect(inv.receipts).toEqual([]);
    });

    it('refuses a charge while Bank Service Charge is switched off', async () => {
      const charge = account('EXPENSE.OPERATING.BANK_CHARGE');
      expect((await asA().post(`/chart/${charge}/toggle-status`)).body.data.isActive).toBe(false);
      const res = await receive([{ ledgerAccountId: account('INCOME.SERVICE.SEA_FCL'), amount: fixed4(gross()) }]);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('switched off');
      expect((await asA().post(`/chart/${charge}/toggle-status`)).body.data.isActive).toBe(true);
      expect((await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data.receipts).toEqual([]);
    });
  });
});

describe('Give discount on a debit invoice (§23)', () => {
  // USD 1,000 billed, 982.98 paid, and the last 17.02 let go.
  const give = (body: object, on = debitInvoiceId, by = asA()) =>
    by.post(`/debit-invoices/${on}/discount`).send({ discountDate: TODAY, reason: 'Agreed by phone', ...body });
  const invoice = async () => (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
  const listRow = async () =>
    ((await asA().get('/debit-invoices')).body.data as { id: string }[]).find((r) => r.id === debitInvoiceId);
  let receiptVoucher: string;
  let discountVoucher: string;

  beforeAll(async () => {
    const banked = fixed4(D('982.98').times(usdRate));
    const res = await asA()
      .post('/income')
      .send({
        entryDate: TODAY,
        moneyAccountId: bank,
        amount: banked,
        // Not the booking's service (Sea FCL): the discount follows the money's own category.
        lines: [{ ledgerAccountId: account('INCOME.SERVICE.CUSTOMS'), amount: banked }],
        settlement: { partyType: 'CUSTOMER', partyId: A.customerId.toString(), against: 'INVOICE', documentId: debitInvoiceId, amount: '982.98' },
      });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    receiptVoucher = res.body.data.id;
  });

  it('needs its own grant: being able to receive money is not enough', async () => {
    const row = await owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'USR-CA' }, select: { id: true } });
    const token = (permissions: string[]) =>
      signAccessToken({ sub: row.id.toString(), tenantId: A.tenantId.toString(), isSuperadmin: false, permissions, tokenVersion: 0 });
    const cashier = await token(['ACCOUNTS.DEBIT_INVOICE.VIEW', 'ACCOUNTS.DEBIT_INVOICE.EDIT', 'ACCOUNTS.DEBIT_INVOICE.RECEIVE', 'ACCOUNTS.INCOME.CREATE', 'ACCOUNTS.JOURNAL.CREATE']);
    expect((await give({ amount: '1' }, debitInvoiceId, as(cashier, SLUG_A))).status).toBe(403);
    expect((await invoice()).outstandingAmount).toBe('17.0200');
  });

  it('refuses more than is due, nothing at all, and a discount with no reason', async () => {
    const over = await give({ amount: '17.03' });
    expect(over.status).toBe(409);
    expect(over.body.error).toMatchObject({ code: 'OVER_DISCOUNT', message: expect.stringContaining('USD 17.02') });
    expect((await give({ amount: '0' })).status).toBe(400);
    expect((await give({ amount: '17.02', reason: '  ' })).status).toBe(400);
    expect((await invoice()).discountAmount).toBe('0.0000');
  });

  it('closes the invoice with no money moved: Dr Discount, Cr the income category', async () => {
    const before = [await moneyBalance(bank), await moneyBalance(cash)];
    const res = await give({ amount: '17.02' });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    expect(res.body.data).toMatchObject({
      displayStatus: 'PAID',
      receivedAmount: '982.9800',
      discountAmount: '17.0200',
      outstandingAmount: '0.0000',
      sellEditable: false,
      cancellable: false,
    });
    expect(res.body.data.receipts.map((r: { isDiscount: boolean; amount: string }) => [r.isDiscount, r.amount])).toEqual([
      [false, '982.9800'],
      [true, '17.0200'],
    ]);
    expect(await listRow()).toMatchObject({ displayStatus: 'PAID', receivedAmount: '982.9800', discountAmount: '17.0200' });
    expect([await moneyBalance(bank), await moneyBalance(cash)]).toEqual(before);

    discountVoucher = res.body.data.receipts[1].journalEntryId;
    const voucher = (await asA().get(`/journal/${discountVoucher}`)).body.data;
    const base = fixed4(D(1000).times(usdRate).minus(D('982.98').times(usdRate).toDecimalPlaces(4)));
    expect(voucher).toMatchObject({
      kind: 'JOURNAL',
      status: 'POSTED',
      party: { type: 'CUSTOMER', id: A.customerId.toString() },
      settlement: { reference: res.body.data.code, amount: '17.0200', currencyCode: 'USD' },
      description: `Discount on ${res.body.data.code}: Agreed by phone`,
      totalAmount: base,
    });
    expect(voucher.lines.map((l: { ledgerAccountId: string; debit: string; credit: string }) => [l.ledgerAccountId, l.debit, l.credit])).toEqual([
      [account('EXPENSE.DISCOUNT'), base, '0.0000'],
      [account('INCOME.SERVICE.CUSTOMS'), '0.0000', base],
    ]);
  });

  it('nets the customer to exactly zero, and calls itself a discount on their ledger', async () => {
    const res = await asA().get(`/receivable-payable/CUSTOMER/${A.customerId}`);
    expect(res.status).toBe(200);
    const entries = res.body.data.entries as { kind: string; description: string; amountBase: string; debitInvoiceId: string | null; journalEntryId: string | null }[];
    const mine = entries.filter((e) => e.debitInvoiceId === debitInvoiceId);
    expect(mine.map((e) => e.kind)).toEqual(['DEBIT_INVOICE', 'RECEIPT', 'DISCOUNT']);
    expect(mine[2]).toMatchObject({ description: expect.stringMatching(/^Discount on DN-/), journalEntryId: discountVoucher });
    expect(mine.reduce((sum, e) => sum.plus(e.amountBase), D(0)).toString()).toBe('0');
  });

  it('gives nothing more once nothing is due, and names what has to be cancelled first', async () => {
    const again = await give({ amount: '1' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('NOTHING_DUE');
    const cancel = await asA().post(`/debit-invoices/${debitInvoiceId}/cancel`).send({ reason: 'x' });
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.message).toContain('a discount given');
    expect(cancel.body.error.message).toContain('Income and Journal vouchers');
  });

  it('has no money receipt, and is due again once its voucher is cancelled', async () => {
    expect((await asA().get(`/income/${discountVoucher}/money-receipt`)).status).toBe(404);
    expect((await asA().post(`/journal/${discountVoucher}/cancel`).send({ reason: 'They paid after all' })).status).toBe(200);
    expect(await invoice()).toMatchObject({ displayStatus: 'PARTIAL', discountAmount: '0.0000', outstandingAmount: '17.0200' });
  });

  it('may be part of the due, on an invoice nothing was received on: the booking’s service is the category', async () => {
    expect((await asA().post(`/income/${receiptVoucher}/cancel`).send({ reason: 'Wrong invoice' })).status).toBe(200);
    const res = await give({ amount: '40' });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    expect(res.body.data).toMatchObject({ displayStatus: 'PARTIAL', receivedAmount: '0.0000', discountAmount: '40.0000', outstandingAmount: '960.0000' });
    const id = res.body.data.receipts[0].journalEntryId;
    const base = fixed4(D(40).times(usdRate));
    const lines = (await asA().get(`/journal/${id}`)).body.data.lines as { ledgerAccountId: string; credit: string }[];
    expect(lines[1]).toMatchObject({ ledgerAccountId: account('INCOME.SERVICE.SEA_FCL'), credit: base });

    const locked = await asA().post(`/debit-invoices/${debitInvoiceId}/cancel`).send({ reason: 'x' });
    expect(locked.body.error.message).toContain('A discount has been given');
    expect((await asA().post(`/journal/${id}/cancel`).send({ reason: 'Done' })).status).toBe(200);
    expect(await invoice()).toMatchObject({ displayStatus: 'UNPAID', receipts: [], sellEditable: true });
  });

  it('refuses while Discount is switched off, and leaves the invoice as it was', async () => {
    const off = account('EXPENSE.DISCOUNT');
    expect((await asA().post(`/chart/${off}/toggle-status`)).body.data.isActive).toBe(false);
    const res = await give({ amount: '40' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('switched off');
    expect((await asA().post(`/chart/${off}/toggle-status`)).body.data.isActive).toBe(true);
    expect((await invoice()).receipts).toEqual([]);
  });

  it('lets only one of two people give the same discount', async () => {
    const both = await Promise.all([give({ amount: '1000' }), give({ amount: '1000' })]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const made = await invoice();
    expect(made.receipts).toHaveLength(1);
    expect((await asA().post(`/journal/${made.receipts[0].journalEntryId}/cancel`).send({ reason: 'Done' })).status).toBe(200);
  });

  it('is not reachable from workspace B (§7A rule 4)', async () => {
    expect((await give({ amount: '1' }, debitInvoiceId, asB())).status).toBe(404);
    expect((await invoice()).receipts).toEqual([]);
  });
});

describe('the opening balance, settled (§14.6)', () => {
  it('pays off part of what CRM says we owed the vendor before the system', async () => {
    const docs = await asA().get(`/vouchers/open-documents?partyType=VENDOR&partyId=${A.vendorId}`);
    expect(docs.body.data).toEqual([
      expect.objectContaining({ against: 'OPENING', currencyCode: 'BDT', outstanding: '20000.0000' }),
    ]);

    // In the base currency, the amount settled and the amount paid are one figure.
    const mismatch = await asA()
      .post('/expense')
      .send({
        entryDate: TODAY,
        moneyAccountId: bank,
        amount: '5000',
        lines: [{ ledgerAccountId: account('EXPENSE.COST_OF_SERVICE.SEA_LCL'), amount: '5000' }],
        settlement: { partyType: 'VENDOR', partyId: A.vendorId.toString(), against: 'OPENING', amount: '4000' },
      });
    expect(mismatch.status).toBe(400);

    const res = await asA()
      .post('/expense')
      .send({
        entryDate: TODAY,
        moneyAccountId: bank,
        amount: '5000',
        lines: [{ ledgerAccountId: account('EXPENSE.COST_OF_SERVICE.SEA_LCL'), amount: '5000' }],
        settlement: { partyType: 'VENDOR', partyId: A.vendorId.toString(), against: 'OPENING', amount: '5000' },
      });
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);

    const rp = await asA().get('/receivable-payable?partyType=VENDOR&openOnly=false');
    const vendor = rp.body.data.find((r: { partyName: string }) => r.partyName === 'Trust Cargo A');
    expect(vendor.payableBase).toBe('15000.0000');
    const ledger = await asA().get(`/receivable-payable/VENDOR/${A.vendorId}`);
    expect(ledger.body.data.entries.map((e: { kind: string }) => e.kind)).toEqual(['OPENING', 'OPENING_SETTLEMENT']);
  });
});

describe('Quotation Cost Details, pulled by the debit invoice (2026-10-18)', () => {
  const cs = (token: string, slug: string) => ({
    get: (p: string) =>
      request(app).get(`/api/tenant/cs${p}`).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', slug),
    put: (p: string) =>
      request(app).put(`/api/tenant/cs${p}`).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', slug),
  });
  let quotationId: string;
  const costsBody = () => ({
    costs: [
      {
        partyType: 'CARRIER',
        partyId: A.carrierId.toString(),
        currencyId: usd.toString(),
        conversionRate: usdRate.toString(),
        lines: [{ costHeadId: A.freightHead.toString(), containerSizeId: size20.toString(), quantity: '1', unitPrice: '800' }],
      },
      { partyType: 'AGENT', partyId: null, currencyId: usd.toString(), conversionRate: usdRate.toString(), lines: [] },
      {
        partyType: 'VENDOR',
        partyId: A.vendorId.toString(),
        currencyId: bdt.toString(),
        conversionRate: '1',
        lines: [{ costHeadId: A.freightHead.toString(), quantity: '1', unitPrice: '5000' }],
      },
    ],
  });

  beforeAll(async () => {
    const booking = await owner.shipment.findFirstOrThrow({
      where: { id: A.unbilledShipmentId },
      select: { quotationId: true },
    });
    quotationId = booking.quotationId.toString();
  });

  it('starts unsaved, one block of each kind, the quotation’s carrier named', async () => {
    const res = await cs(A.superToken, SLUG_A).get(`/quotations/${quotationId}/costs`);
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    expect(res.body.data).toMatchObject({ costs: null, costTotalBase: null, editable: true });
    expect(res.body.data.sellTotalBase).toBe(fixed4(D(1000).times(usdRate)));
    expect(res.body.data.prefill.map((b: { partyType: string }) => b.partyType)).toEqual(['CARRIER', 'AGENT', 'VENDOR']);
    expect(res.body.data.prefill[0]).toMatchObject({ partyId: A.carrierId.toString(), currencyId: usd.toString() });
  });

  it('converts the sell side at the charge currency’s rate, not the frozen one', async () => {
    // A quotation raised since Local Currency went freezes the base's own rate, 1.
    const where = { quotationId: BigInt(quotationId), deletedAt: null };
    const before = await owner.quotationLine.findMany({ where, select: { id: true, conversionRate: true } });
    await owner.quotationLine.updateMany({ where, data: { conversionRate: '1' } });
    try {
      const res = await cs(A.superToken, SLUG_A).get(`/quotations/${quotationId}/costs`);
      expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
      expect(res.body.data.sellTotalBase).toBe(fixed4(D(1000).times(usdRate)));
    } finally {
      for (const line of before) {
        await owner.quotationLine.update({ where: { id: line.id }, data: { conversionRate: line.conversionRate } });
      }
    }
  });

  it('saves in place — never a new revision — and refuses a cost owed to nobody', async () => {
    const orphan = costsBody();
    orphan.costs[2]!.partyId = null;
    expect((await cs(A.superToken, SLUG_A).put(`/quotations/${quotationId}/costs`).send(orphan)).status).toBe(400);

    const res = await cs(A.superToken, SLUG_A).put(`/quotations/${quotationId}/costs`).send(costsBody());
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    // The empty agent block is not written.
    expect(res.body.data.costs.map((c: { partyType: string }) => c.partyType)).toEqual(['CARRIER', 'VENDOR']);
    expect(res.body.data.costs[0].lines[0]).toMatchObject({ amount: '800.0000', source: 'MANUAL' });
    expect(res.body.data.costTotalBase).toBe(fixed4(D(800).times(usdRate).plus(5000)));
    expect(res.body.data.prefill).toEqual([]);

    const issued = await owner.quotation.findFirstOrThrow({ where: { id: BigInt(quotationId) }, select: { code: true } });
    expect(await owner.quotation.count({ where: { tenantId: A.tenantId, code: issued.code } })).toBe(1);
  });

  it('is where the debit invoice’s cost side starts', async () => {
    const res = await asA().get(`/shipments/${A.unbilledShipmentId}/debit-invoice/prefill`);
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    const costs = res.body.data.costs as { partyType: string; partyId: string; lines: { unitPrice: string; source: string }[] }[];
    expect(costs.map((c) => c.partyType)).toEqual(['CARRIER', 'VENDOR']);
    expect(costs[0]).toMatchObject({ partyId: A.carrierId.toString() });
    expect(costs[0]!.lines[0]).toMatchObject({ unitPrice: '800', source: 'QUOTATION' });
    expect(costs[1]).toMatchObject({ partyId: A.vendorId.toString() });
    expect(costs[1]!.lines[0]).toMatchObject({ unitPrice: '5000', source: 'QUOTATION' });
  });

  it('needs VIEW_BUY_PRICE, and shows workspace B nothing of A', async () => {
    for (const token of [A.bareToken, A.clerkToken]) {
      expect((await cs(token, SLUG_A).get(`/quotations/${quotationId}/costs`)).status).toBe(403);
      expect((await cs(token, SLUG_A).put(`/quotations/${quotationId}/costs`).send(costsBody())).status).toBe(403);
    }
    expect((await cs(B.superToken, SLUG_B).get(`/quotations/${quotationId}/costs`)).status).toBe(404);
  });
});

describe('the Receivable-Payable list’s Unbilled column (§14.7)', () => {
  it('carries the quoted amount of a confirmed booking nobody has invoiced yet', async () => {
    const rp = await asA().get('/receivable-payable?partyType=CUSTOMER');
    expect(rp.status).toBe(200);
    const customer = rp.body.data.find((r: { partyName: string }) => r.partyName === 'Shafidi Exports A');
    // The second booking's quotation: 1 x USD 1,000.
    expect(customer.unbilledUsd).toBe('1000.0000');
    expect(customer.unbilledBase).toBe(fixed4(D(1000).times(usdRate)));
    expect(rp.body.meta.totals.unbilledUsd).toBe('1000.0000');
  });

  it('moves to the draft invoice’s figures once one is started, suppliers included', async () => {
    const made = await asA()
      .post(`/shipments/${A.unbilledShipmentId}/debit-invoice`)
      .send({
        invoiceDate: TODAY,
        currencyId: usd.toString(),
        conversionRate: usdRate.toString(),
        lines: [{ costHeadId: A.freightHead.toString(), quantity: '1', unitPrice: '1100' }],
        costs: [
          {
            partyType: 'VENDOR',
            partyId: A.vendorId.toString(),
            currencyId: bdt.toString(),
            conversionRate: '1',
            lines: [{ costHeadId: A.freightHead.toString(), quantity: '1', unitPrice: '7000' }],
          },
        ],
      });
    expect(made.status, JSON.stringify(made.body.error ?? {})).toBe(201);

    const rp = await asA().get('/receivable-payable?openOnly=false');
    const byName = new Map(rp.body.data.map((r: { partyName: string }) => [r.partyName, r]));
    expect((byName.get('Shafidi Exports A') as Record<string, string>).unbilledUsd).toBe('1100.0000');
    const vendor = byName.get('Trust Cargo A') as Record<string, string>;
    expect(vendor.unbilledBase).toBe('7000.0000');
    // Unbilled is not payable yet.
    expect(vendor.payableBase).toBe('15000.0000');
  });
});

describe('Freight Certificate (the client’s sample of 2026-10-18)', () => {
  const certificate = () => `/debit-invoices/${debitInvoiceId}/freight-certificate`;
  const typed = {
    certificateDate: TODAY,
    shipperText: 'Shafidi Exports A\nPlot 7, Chittagong EPZ',
    packages: '1,250 Cartons',
    commodity: 'Knit garments',
    commercialInvoiceNo: 'SEA/INV/2026/101',
    commercialInvoiceDate: TODAY,
    expNo: 'EXP-0099-2026',
    expDate: TODAY,
    blNo: '',
    lcNo: 'LC 0001',
    lcDate: TODAY,
    portOfLoading: 'Chittagong A',
    portOfDelivery: 'Hamburg A',
  };

  it('starts from the booking, with the invoice total in dollars', async () => {
    const res = await asA().get(certificate());
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    expect(res.body.data).toMatchObject({
      debitInvoiceId,
      certificate: null,
      isAir: false,
      lockedReason: null,
      printable: false,
      // A dollar invoice states its own total at its own frozen rate.
      figure: { amount: '1000.0000', conversionRate: usdRate.toString(), baseCurrencyCode: 'BDT' },
    });
    expect(res.body.data.figure.amountInWords).toBe('US Dollars One thousand only');
    expect(res.body.data.fields).toMatchObject({
      certificateDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      shipperText: 'Shafidi Exports A',
      portOfLoading: 'Chittagong A',
      portOfDelivery: 'Hamburg A',
      commercialInvoiceNo: null,
      expNo: null,
      lcNo: null,
      lcDate: null,
    });
  });

  it('makes one, numbered, and refuses a second', async () => {
    const bad = await asA().post(certificate()).send({ ...typed, shipperText: '' });
    expect(bad.status).toBe(400);

    const made = await asA().post(certificate()).send(typed);
    expect(made.status, JSON.stringify(made.body.error ?? {})).toBe(201);
    expect(made.body.data.code).toMatch(new RegExp(`^FC-${YEAR}-\\d{6}$`));
    expect(made.body.data).toMatchObject({ amount: '1000.0000', conversionRate: usdRate.toString() });
    expect(made.body.data.fields).toMatchObject({ expNo: 'EXP-0099-2026', lcNo: 'LC 0001', lcDate: TODAY, blNo: null });

    const again = await asA().post(certificate()).send(typed);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CERTIFICATE_EXISTS');

    // The invoice's popup learns it has one.
    const inv = (await asA().get(`/debit-invoices/${debitInvoiceId}`)).body.data;
    expect(inv.freightCertificate).toEqual({ id: made.body.data.id, code: made.body.data.code });
  });

  it('saves changes, keeps the number, and prints', async () => {
    const before = (await asA().get(certificate())).body.data.certificate;
    const saved = await asA().patch(certificate()).send({ ...typed, blNo: 'TSL-HBL-0001', packages: '' });
    expect(saved.status, JSON.stringify(saved.body.error ?? {})).toBe(200);
    expect(saved.body.data.code).toBe(before.code);
    expect(saved.body.data.fields).toMatchObject({ blNo: 'TSL-HBL-0001', packages: null });

    const view = (await asA().get(certificate())).body.data;
    expect(view.printable).toBe(true);
    expect(view.fields.blNo).toBe('TSL-HBL-0001');

    const pdf = await asA().get(`${certificate()}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toContain(`${before.code}.pdf`);
  });

  it('says where it no longer matches the booking, and saving brings it up to date (owner, 2026-12-08)', async () => {
    const view = (await asA().get(certificate())).body.data;
    expect(view.latest, JSON.stringify(view.latest)).not.toBeNull();
    // The invoice has not changed since the certificate was saved.
    expect(view.latest.figure).toBeNull();
    // The booking names the shipper without the address line typed onto the certificate.
    expect(view.latest.fields.shipperText).toBe('Shafidi Exports A');
    // The ports agree, and the BL number typed by hand is not offered away: the booking has none.
    expect(view.latest.fields).not.toHaveProperty('portOfLoading');
    expect(view.latest.fields).not.toHaveProperty('blNo');

    const saved = await asA().patch(certificate()).send({ ...view.fields, ...view.latest.fields });
    expect(saved.status, JSON.stringify(saved.body.error ?? {})).toBe(200);
    expect(saved.body.data.fields).toMatchObject({ blNo: 'TSL-HBL-0001', expNo: 'EXP-0099-2026', lcNo: 'LC 0001' });
    expect((await asA().get(certificate())).body.data.latest).toBeNull();
  });

  it('will not certify an invoice raised without a booking', async () => {
    const other = await asA()
      .post('/debit-invoices')
      .send({
        invoiceDate: TODAY,
        customerId: A.customerId.toString(),
        currencyId: bdt.toString(),
        conversionRate: '1',
        lines: [{ costHeadId: A.freightHead.toString(), quantity: '1', unitPrice: '500' }],
      });
    expect(other.status, JSON.stringify(other.body.error ?? {})).toBe(201);
    const path = `/debit-invoices/${other.body.data.id}/freight-certificate`;
    expect((await asA().get(path)).status).toBe(409);
    const made = await asA().post(path).send(typed);
    expect(made.status).toBe(409);
    expect(made.body.error.code).toBe('NOT_CERTIFIABLE');
  });

  it('needs its own grant, and shows workspace B nothing of A (§7A rule 4)', async () => {
    for (const token of [A.bareToken, A.clerkToken]) {
      const who = as(token, SLUG_A);
      expect((await who.get(certificate())).status).toBe(403);
      expect((await who.post(certificate()).send(typed)).status).toBe(403);
      expect((await who.patch(certificate()).send(typed)).status).toBe(403);
      expect((await who.get(`${certificate()}/pdf`)).status).toBe(403);
    }
    expect((await asB().get(certificate())).status).toBe(404);
    expect((await asB().patch(certificate()).send(typed)).status).toBe(404);
    expect((await asB().get(`${certificate()}/pdf`)).status).toBe(404);
  });
});

describe('TA/DA claims (2026-10-18)', () => {
  const tada = (token: string, slug: string) => {
    const wrap = (r: request.Test) => r.set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', slug);
    return {
      get: (p: string) => wrap(request(app).get(`/api/tenant/accounts/ta-da${p}`)),
      post: (p: string) => wrap(request(app).post(`/api/tenant/accounts/ta-da${p}`)),
      patch: (p: string) => wrap(request(app).patch(`/api/tenant/accounts/ta-da${p}`)),
    };
  };
  const asSuper = () => tada(A.superToken, SLUG_A);
  let employeeId: string;
  let claimId: string;
  let otherId: string;
  const claim = (overrides: Record<string, unknown> = {}) => ({
    employeeId,
    claimDate: TODAY,
    purpose: 'Customs at Chattogram port for BKG-A',
    lines: [
      { travelDate: TODAY, fromPlace: 'Agrabad office', toPlace: 'CTG port', mode: 'CNG', taAmount: '350', daAmount: '0' },
      { travelDate: TODAY, fromPlace: 'CTG port', toPlace: 'Custom House', mode: 'Rickshaw', taAmount: '80', daAmount: '500' },
    ],
    ...overrides,
  });

  beforeAll(async () => {
    const employee = await owner.employee.create({
      data: { tenantId: A.tenantId, code: 'EMP-TADA-A', name: 'Rahim Uddin', country: 'Bangladesh' },
      select: { id: true },
    });
    employeeId = employee.id.toString();
  });

  it('makes a claim, numbered, totalling its lines', async () => {
    expect((await asSuper().post('').send(claim({ lines: [] }))).status).toBe(400);
    const nothing = claim({ lines: [{ travelDate: TODAY, fromPlace: 'A', toPlace: 'B', taAmount: '0', daAmount: '0' }] });
    expect((await asSuper().post('').send(nothing)).status).toBe(400);

    const res = await asSuper().post('').send(claim());
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
    claimId = res.body.data.id;
    expect(res.body.data.code).toMatch(new RegExp(`^TADA-${YEAR}-\\d{6}$`));
    expect(res.body.data).toMatchObject({
      status: 'DRAFT',
      employeeName: 'Rahim Uddin',
      currencyCode: 'BDT',
      totalTa: '430.0000',
      totalDa: '500.0000',
      totalAmount: '930.0000',
      editable: true,
    });
    expect(res.body.data.lines[1]).toMatchObject({ mode: 'Rickshaw', amount: '580.0000' });

    const list = await asSuper().get('?search=Rahim');
    expect(list.body.data.map((r: { id: string }) => r.id)).toContain(claimId);
  });

  it('goes Draft → Submitted → Approved, and refuses a move out of turn', async () => {
    expect((await asSuper().post(`/${claimId}/approve`).send({})).status).toBe(409);
    const submitted = await asSuper().post(`/${claimId}/submit`).send({});
    expect(submitted.status, JSON.stringify(submitted.body.error ?? {})).toBe(200);
    expect(submitted.body.data).toMatchObject({ status: 'SUBMITTED', editable: false });
    expect((await asSuper().patch(`/${claimId}`).send(claim())).status).toBe(409);
    const approved = await asSuper().post(`/${claimId}/approve`).send({});
    expect(approved.status, JSON.stringify(approved.body.error ?? {})).toBe(200);
    expect(approved.body.data.status).toBe('APPROVED');
    expect(approved.body.data.decidedAt).not.toBeNull();
  });

  it('rejects with a reason; a rejected claim is changed and submitted again', async () => {
    const made = await asSuper().post('').send(claim({ purpose: 'Factory visit' }));
    otherId = made.body.data.id;
    await asSuper().post(`/${otherId}/submit`).send({}).expect(200);
    expect((await asSuper().post(`/${otherId}/reject`).send({ reason: '' })).status).toBe(400);
    const rejected = await asSuper().post(`/${otherId}/reject`).send({ reason: 'Attach the CNG receipt' });
    expect(rejected.body.data).toMatchObject({ status: 'REJECTED', rejectReason: 'Attach the CNG receipt', editable: true });

    const changed = await asSuper().patch(`/${otherId}`).send(claim({ purpose: 'Factory visit, receipts attached' }));
    expect(changed.status, JSON.stringify(changed.body.error ?? {})).toBe(200);
    const again = await asSuper().post(`/${otherId}/submit`).send({});
    expect(again.body.data).toMatchObject({ status: 'SUBMITTED', rejectReason: null });
  });

  it('pays by an Expense voucher on the TA/DA account; cancelling the voucher unpays it', async () => {
    const paid = await asSuper().post(`/${claimId}/pay`).send({ paymentDate: TODAY, moneyAccountId: bank });
    expect(paid.status, JSON.stringify(paid.body.error ?? {})).toBe(200);
    expect(paid.body.data.status).toBe('PAID');
    expect(paid.body.data.voucher.code).toMatch(/^PV-/);

    // Dr TA/DA 930, Cr the bank 930 — in the books like any Expense voucher.
    const voucher = await asA().get(`/expense/${paid.body.data.voucher.id}`);
    expect(voucher.status).toBe(200);
    expect(voucher.body.data.status).toBe('POSTED');
    const lines = voucher.body.data.lines as { ledgerAccountId: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.ledgerAccountId === account('EXPENSE.OPERATING.TA_DA'))).toMatchObject({ debit: '930.0000' });
    expect(lines.find((l) => l.ledgerAccountId === bank)).toMatchObject({ credit: '930.0000' });

    expect((await asSuper().post(`/${claimId}/pay`).send({ paymentDate: TODAY, moneyAccountId: bank })).status).toBe(409);
    expect((await asSuper().post(`/${claimId}/cancel`).send({ reason: 'Duplicate' })).status).toBe(409);

    const cancelled = await asA().post(`/expense/${paid.body.data.voucher.id}/cancel`).send({ reason: 'Wrong account' });
    expect(cancelled.status, JSON.stringify(cancelled.body.error ?? {})).toBe(200);
    const after = await asSuper().get(`/${claimId}`);
    expect(after.body.data).toMatchObject({ status: 'APPROVED', voucher: null, paidAt: null });
  });

  it('cancels an unpaid claim, with a reason', async () => {
    expect((await asSuper().post(`/${otherId}/cancel`).send({ reason: '' })).status).toBe(400);
    const res = await asSuper().post(`/${otherId}/cancel`).send({ reason: 'Trip called off' });
    expect(res.body.data).toMatchObject({ status: 'CANCELLED', cancelReason: 'Trip called off', editable: false });
  });

  it('will not let an approver approve their own claim', async () => {
    const user = await owner.user.create({
      data: {
        tenantId: A.tenantId,
        code: 'USR-TADA-A',
        username: 'tada-approver-a',
        email: 'tada-approver@books-alpha.test',
        passwordHash: 'x',
        employeeId: BigInt(employeeId),
      },
      select: { id: true },
    });
    const token = await signAccessToken({
      sub: user.id.toString(),
      tenantId: A.tenantId.toString(),
      isSuperadmin: false,
      permissions: ['ACCOUNTS.TA_DA.VIEW', 'ACCOUNTS.TA_DA.CREATE', 'ACCOUNTS.TA_DA.APPROVE'],
      tokenVersion: 0,
    });
    const own = tada(token, SLUG_A);
    const made = await own.post('').send(claim({ purpose: 'My own trip' }));
    expect(made.status).toBe(201);
    await own.post(`/${made.body.data.id}/submit`).send({}).expect(200);
    expect((await own.post(`/${made.body.data.id}/approve`).send({})).status).toBe(403);
    // Paying needs the Expense grant as well.
    expect((await own.post(`/${claimId}/pay`).send({ paymentDate: TODAY, moneyAccountId: bank })).status).toBe(403);
  });

  it('guards every route, and shows workspace B nothing of A', async () => {
    for (const token of [A.bareToken, A.clerkToken]) {
      const who = tada(token, SLUG_A);
      expect((await who.get('')).status).toBe(403);
      expect((await who.get(`/${claimId}`)).status).toBe(403);
      expect((await who.post('').send(claim())).status).toBe(403);
      expect((await who.post(`/${claimId}/approve`).send({})).status).toBe(403);
      expect((await who.post(`/${claimId}/cancel`).send({ reason: 'x' })).status).toBe(403);
    }
    const b = tada(B.superToken, SLUG_B);
    expect((await b.get(`/${claimId}`)).status).toBe(404);
    expect((await b.get('')).body.data).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('who may see what', () => {
  it('guards every books route with its own permission', async () => {
    const bare = as(A.bareToken, SLUG_A);
    for (const path of [
      '/chart',
      '/banks',
      '/bank-accounts',
      '/bank-accounts/banks',
      '/journal',
      '/expense',
      '/income',
      '/internal-transfer',
      '/credit-invoices',
      `/credit-invoices/${carrierCostId}`,
      '/vouchers/options',
      `/vouchers/open-documents?partyType=CUSTOMER&partyId=${A.customerId}`,
      `/vouchers/document-party?creditInvoice=${carrierCostId}`,
    ]) {
      expect((await bare.get(path)).status, path).toBe(403);
    }
    expect((await bare.post('/expense').send({})).status).toBe(403);
    expect((await bare.delete(`/credit-invoices/${carrierCostId}`)).status).toBe(403);
    const anon = await request(app).get('/api/tenant/accounts/journal').set('X-Tenant-Slug', SLUG_A);
    expect(anon.status).toBe(401);
  });

  it('shows workspace B none of workspace A (§7A rule 4)', async () => {
    const [journal, expense, banks, accounts, credits] = await Promise.all([
      asB().get('/journal'),
      asB().get('/expense'),
      asB().get('/banks'),
      asB().get('/bank-accounts'),
      asB().get('/credit-invoices'),
    ]);
    for (const res of [journal, expense, banks, accounts, credits]) {
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    }
    const aJournal = (await asA().get('/journal')).body.data[0].id as string;
    expect((await asB().get(`/journal/${aJournal}`)).status).toBe(404);
    expect((await asB().get(`/credit-invoices/${carrierCostId}`)).status).toBe(404);

    // B's own chart is its own, and holds none of A's money.
    const chart = (await asB().get('/chart')).body.data;
    const bankLedger = chart.heads[4].ledgers.find((l: { systemKey: string }) => l.systemKey === 'ASSET.BANK');
    expect(bankLedger.subLedgers).toEqual([]);
    expect(bankLedger.balance).toBe('0.0000');

    // A's bank account cannot be paid from in B.
    await asB().get('/vouchers/options');
    const cross = await asB()
      .post('/expense')
      .send({ entryDate: TODAY, moneyAccountId: bank, amount: '1', lines: [{ ledgerAccountId: bank, amount: '1' }] });
    expect(cross.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// `Ledger` on Account Set up (client, 2026-10-28): one bank account's
// vouchers over a period. A fresh account, so only these vouchers are on it:
//
//   15-Jan-2025  journal   in  10,000  (opening balance)
//   10-Feb-2025  expense   out  3,000  (rent)
//   20-Feb-2025  income    in   5,000  (deposit interest)
//   25-Feb-2025  journal   in  99,999  — a draft, never posted
//   26-Feb-2025  expense   out    777  — posted, then cancelled
//   05-Mar-2025  transfer  out  1,000  (to cash)
// ---------------------------------------------------------------------------

describe('a bank account’s ledger (Account Set up → Ledger)', () => {
  let accountId: string;
  let ledgerId: string;
  const ledger = (query: string, token = A.superToken, slug = SLUG_A, id = accountId) =>
    as(token, slug).get(`/bank-accounts/${id}/ledger?${query}`);

  beforeAll(async () => {
    const branch = await asA().post('/banks').send({ bankName: 'City Bank PLC', branch: 'Gulshan' });
    expect(branch.status, JSON.stringify(branch.body.error ?? {})).toBe(201);
    const acct = await asA().post('/bank-accounts').send({ accountName: 'Triple S Logistics', accountNo: '1103456789', bankId: branch.body.data.id });
    expect(acct.status, JSON.stringify(acct.body.error ?? {})).toBe(201);
    accountId = acct.body.data.id;
    ledgerId = acct.body.data.ledgerAccountId;
    await refreshOptions();

    const posted = async (path: string, body: object) => {
      const res = await asA().post(path).send(body);
      expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(201);
      return res.body.data as { id: string };
    };
    await posted('/journal', {
      entryDate: '2025-01-15',
      description: 'Opening balance of the City Bank account',
      post: true,
      lines: [
        { ledgerAccountId: ledgerId, debit: '10000', credit: '' },
        { ledgerAccountId: account('EQUITY.OWNER.OPENING_BALANCE'), debit: '', credit: '10000' },
      ],
    });
    await posted('/expense', { entryDate: '2025-02-10', moneyAccountId: ledgerId, amount: '3000', lines: [{ ledgerAccountId: account('EXPENSE.OPERATING.RENT'), amount: '3000' }] });
    await posted('/income', { entryDate: '2025-02-20', moneyAccountId: ledgerId, amount: '5000', lines: [{ ledgerAccountId: account('INCOME.OTHER.FIXED_DEPOSIT'), amount: '5000' }] });
    await posted('/journal', {
      entryDate: '2025-02-25',
      lines: [
        { ledgerAccountId: ledgerId, debit: '99999', credit: '' },
        { ledgerAccountId: account('EQUITY.OWNER.OPENING_BALANCE'), debit: '', credit: '99999' },
      ],
    });
    const wrong = await posted('/expense', { entryDate: '2025-02-26', moneyAccountId: ledgerId, amount: '777', lines: [{ ledgerAccountId: account('EXPENSE.OPERATING.RENT'), amount: '777' }] });
    expect((await asA().post(`/expense/${wrong.id}/cancel`).send({ reason: 'Entered twice' })).status).toBe(200);
    await posted('/internal-transfer', { entryDate: '2025-03-05', moneyAccountId: ledgerId, amount: '1000', lines: [{ ledgerAccountId: cash, amount: '1000' }] });
  });

  it('lists a month between the balance before it and the balance at its end', async () => {
    const res = await ledger('from=2025-02-01&to=2025-02-28');
    expect(res.status, JSON.stringify(res.body.error ?? {})).toBe(200);
    const data = res.body.data;
    expect(data.account).toMatchObject({ id: accountId, ledgerName: 'City Bank PLC-789', accountNo: '1103456789' });
    expect(data).toMatchObject({ currencyCode: 'BDT', from: '2025-02-01', to: '2025-02-28', opening: '10000.0000' });
    // The draft and the cancelled voucher never moved the account.
    expect(data.entries.map((e: { date: string; kind: string; particulars: string; debit: string; credit: string; balance: string }) => [e.date, e.kind, e.particulars, e.debit, e.credit, e.balance])).toEqual([
      ['2025-02-10', 'EXPENSE', 'Operating Expense › Office Rent', '0.0000', '3000.0000', '7000.0000'],
      ['2025-02-20', 'INCOME', 'Other Income › Fixed Deposit', '5000.0000', '0.0000', '12000.0000'],
    ]);
    expect(data).toMatchObject({ totalDebit: '5000.0000', totalCredit: '3000.0000', closing: '12000.0000' });
  });

  it('takes a year, and a day range, the same way', async () => {
    const year = (await ledger('from=2025-01-01&to=2025-12-31')).body.data;
    expect(year.opening).toBe('0.0000');
    expect(year.entries.map((e: { kind: string; particulars: string }) => [e.kind, e.particulars])).toEqual([
      ['JOURNAL', 'Business Owner Contribution and Drawing › Opening Balance Equity'],
      ['EXPENSE', 'Operating Expense › Office Rent'],
      ['INCOME', 'Other Income › Fixed Deposit'],
      ['TRANSFER', 'Cash › Cash on Hand'],
    ]);
    expect(year.closing).toBe('11000.0000');
    // The closing of the year is the balance Account Set up shows.
    const list = (await asA().get('/bank-accounts?limit=100')).body.data as { id: string; balance: string }[];
    expect(list.find((a) => a.id === accountId)!.balance).toBe('11000.0000');

    const days = (await ledger('from=2025-02-15&to=2025-03-31')).body.data;
    expect(days.opening).toBe('7000.0000');
    expect(days.entries.map((e: { code: string; balance: string }) => e.balance)).toEqual(['12000.0000', '11000.0000']);
    const empty = (await ledger('from=2024-01-01&to=2024-12-31')).body.data;
    expect(empty).toMatchObject({ opening: '0.0000', entries: [], closing: '0.0000' });
  });

  it('exports the same ledger to Excel, with real dates and numbers', async () => {
    const res = await as(A.superToken, SLUG_A)
      .get(`/bank-accounts/${accountId}/ledger/export?from=2025-02-01&to=2025-02-28`)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('ledger-city-bank-plc-789-2025-02-01-to-2025-02-28.xlsx');

    const { default: ExcelJS } = await import('exceljs');
    const bytes = res.body as Buffer;
    const book = new ExcelJS.Workbook();
    // ExcelJS wants the bytes themselves: the slice this Buffer is a view over.
    await book.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const sheet = book.getWorksheet('Ledger')!;
    const values = (n: number) => (sheet.getRow(n).values as unknown[]).slice(1);
    expect(values(2)).toEqual(['Ledger - City Bank PLC-789']);
    expect(values(4)).toEqual(['Period: 01-Feb-2025 to 28-Feb-2025']);
    expect(values(7)).toEqual(['Date', 'Voucher No', 'Type', 'Party', 'Particulars', 'Description', 'Debit (in)', 'Credit (out)', 'Balance']);
    expect(values(8)[1]).toBe('Opening balance');
    expect(values(8)[8]).toBe(10000);
    expect(values(9)).toEqual([new Date('2025-02-10T00:00:00.000Z'), expect.stringMatching(/^PV-2025-/), 'Expense', '', 'Operating Expense › Office Rent', '', undefined, 3000, 7000]);
    expect(values(10).slice(6)).toEqual([5000, undefined, 12000]);
    expect(values(11)).toEqual([new Date('2025-02-28T00:00:00.000Z'), 'Closing balance', undefined, undefined, undefined, undefined, 5000, 3000, 12000]);

    // Seeing the ledger is Account Set up's VIEW; taking it away as a file is its own grant.
    expect((await ledger('from=2025-02-01&to=2025-02-28', A.clerkToken)).status).toBe(200);
    const clerk = await as(A.clerkToken, SLUG_A).get(`/bank-accounts/${accountId}/ledger/export?from=2025-02-01&to=2025-02-28`);
    expect(clerk.status).toBe(403);
  });

  it('refuses a backwards range, a user without Account Set up, and another workspace', async () => {
    const backwards = await ledger('from=2025-03-01&to=2025-02-01');
    expect(backwards.status).toBe(400);
    expect(JSON.stringify(backwards.body.error.fields)).toContain('The start date is after the end date.');
    expect((await ledger('from=2025-02-01')).status).toBe(400);
    expect((await ledger('from=2025-02-01&to=2025-02-28', A.bareToken)).status).toBe(403);
    expect((await ledger('from=2025-02-01&to=2025-02-28', B.superToken, SLUG_B)).status).toBe(404);
  });
});
