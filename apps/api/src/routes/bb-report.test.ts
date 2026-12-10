import { PrismaPg } from '@prisma/adapter-pg';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Report → BB Report, through HTTP: the Bangladesh Bank return for October
 * 2026. Every figure below is set here, so each assertion is arithmetic on the
 * fixtures rather than a copy of the code:
 *
 *   97  an outbound FOB bill on 22 Oct: carrier Tk 504,624, agent USD 100,
 *       EXP 0010-000378-2026 on its freight certificate
 *   99  an outbound CFR bill on 10 Oct: agent USD 300, USD 50 paid on 15 Oct;
 *       an earlier CFR bill on 5 Sep: agent USD 200, USD 20 paid on 9 Sep, so
 *       USD 180 was owed as October opened. Total 300 + opening 180 = 480.
 *       An inbound CFR booking arrived 12 Oct: carrier USD 50.
 *   98  an inbound FOB booking arrived 18 Oct: invoiced USD 1,000 (Tk
 *       120,000), agent USD 700, USD 300 paid 20 Oct; an earlier FOB booking
 *       arrived 2 Aug: agent USD 3,600, USD 1,000 paid 9 Sep, so USD 2,600
 *       still owed; an inbound FOB booking advised with ETD 20 Oct, not
 *       arrived yet
 *   —   an outbound bill on 23 Oct whose booking has no TOS: on no form
 *       an unissued bill, and a November one: nowhere
 *       an inbound booking neither advised nor arrived, and one advised only
 *       in draft: nowhere
 *
 * Two workspaces: B has an October FOB bill of its own, which A must never
 * see (CLAUDE.md §7A rule 4).
 */

const { createApp } = await import('../app');
const { env } = await import('../config/env');
const { PrismaClient } = await import('../generated/prisma/client');
const { signAccessToken } = await import('../lib/jwt');

const owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
const app = createApp();

const SLUG_A = 'bbr-alpha';
const SLUG_B = 'bbr-beta';
const at = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const OCTOBER = '?from=2026-10-01&to=2026-10-31';

interface World {
  slug: string;
  superToken: string;
  viewToken: string;
  bareToken: string;
  /** Every house bill number this workspace made. */
  hbl: Record<string, string>;
  /** The booking number behind each of them. */
  bk: Record<string, string>;
}
let A: World;
let B: World;

async function cleanup(): Promise<void> {
  const scope = `(SELECT id FROM tenant WHERE slug IN ('${SLUG_A}', '${SLUG_B}'))`;
  for (const table of [
    'supplier_payment',
    'journal_line',
    'journal_entry',
    'freight_certificate',
    'debit_invoice_cost',
    'debit_invoice',
    'bl_draft',
    'shipment_advise_booking',
    'shipment_advise',
    'shipment_milestone',
    'igm_update',
    'shipment',
    'quotation',
    'inquiry',
    'customer',
    'agent',
    'carrier',
    'port',
    'industry_sector',
    'ledger_account',
    'user',
  ]) {
    await owner.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id IN ${scope}`);
  }
  await owner.$executeRaw`DELETE FROM tenant WHERE slug IN (${SLUG_A}, ${SLUG_B})`;
}

async function makeWorld(name: string, slug: string, tag: string, full: boolean): Promise<World> {
  const currency = async (prefix: string) =>
    (await owner.currency.findFirstOrThrow({ where: { tenantId: null, currency: { startsWith: prefix } } })).id;
  const bdt = await currency('BDT');
  const usd = await currency('USD');
  const tos = async (code: string) => (await owner.tos.findFirstOrThrow({ where: { tenantId: null, code } })).id;
  const fob = await tos('FOB');
  const cfr = await tos('CFR');

  const { id: tenantId } = await owner.tenant.create({
    data: { name, slug, country: 'Bangladesh', currencyId: bdt },
    select: { id: true },
  });
  const user = async (code: string, isSuperadmin: boolean, permissions: string[]) => {
    const { id } = await owner.user.create({
      data: { tenantId, code, username: `${code.toLowerCase()}-${slug}`, email: `${code.toLowerCase()}@${slug}.test`, passwordHash: 'x', isSuperadmin },
      select: { id: true },
    });
    return signAccessToken({ sub: id.toString(), tenantId: tenantId.toString(), isSuperadmin, permissions, tokenVersion: 0 });
  };

  // Whoever issues the bills (bl_draft_issue_has_issuer).
  const issuer = await owner.user.create({
    data: { tenantId, code: `USR-I${tag}`, username: `usr-i${tag.toLowerCase()}-${slug}`, email: `issuer@${slug}.test`, passwordHash: 'x' },
    select: { id: true },
  });

  const sector = await owner.industrySector.create({ data: { tenantId, code: `ISC-${tag}`, name: `Garments ${tag}` }, select: { id: true } });
  const customer = await owner.customer.create({
    data: {
      tenantId, code: `CUS-${tag}`, name: `ABC Ltd ${tag}`, country: 'Bangladesh',
      customerType: 'EXPORTER', businessArea: 'BOTH', industrySectorId: sector.id,
    },
    select: { id: true },
  });
  const port = async (code: string, portName: string, country: string) =>
    (
      await owner.port.create({
        data: { tenantId, code: `PL-${tag}${code}`, name: portName, portCode: `${tag}${code}`, country, type: 'SEAPORT' },
        select: { id: true },
      })
    ).id;
  const ctg = await port('CTG', `CHATTOGRAM ${tag}`, 'Bangladesh');
  const koper = await port('KOP', `KOPER ${tag}`, 'Slovenia');
  const shanghai = await port('SHA', `SHANGHAI ${tag}`, 'China');
  const carrierType = await owner.carrierType.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const carrier = await owner.carrier.create({ data: { tenantId, code: `CAR-${tag}`, name: `Ocean Line ${tag}`, typeId: carrierType.id }, select: { id: true } });
  const agent = async (n: number, agentName: string, country: string) =>
    (await owner.agent.create({ data: { tenantId, code: `AGT-${tag}${n}`, name: agentName, country, agentType: 'GENERAL' }, select: { id: true } })).id;
  const tpg = await agent(1, `TPG EXPRESS ${tag}`, 'Slovenia');
  const dk = await agent(2, `DK International ${tag}`, 'China');

  const expense = await owner.ledgerAccount.create({ data: { tenantId, code: `LA-${tag}1`, accountType: 'EXPENSE', name: `Agent cost ${tag}` }, select: { id: true } });
  const cash = await owner.ledgerAccount.create({ data: { tenantId, code: `LA-${tag}2`, accountType: 'ASSET', name: `Cash ${tag}` }, select: { id: true } });

  const source = await owner.inquirySource.findFirstOrThrow({ where: { tenantId: null }, select: { id: true } });
  const quotationFor = async (n: number, movementType: 'OUTBOUND' | 'INBOUND') => {
    const [polId, podId] = movementType === 'OUTBOUND' ? [ctg, koper] : [shanghai, ctg];
    const inquiry = await owner.inquiry.create({
      data: {
        tenantId, code: `INQ-2026-7${tag}0${n}`, seriesYear: 2026, inquiryDate: at('2026-07-01'), sourceId: source.id,
        shipmentType: 'SEA', customerId: customer.id, movementType, polId, podId,
      },
      select: { id: true },
    });
    return (
      await owner.quotation.create({
        data: {
          tenantId, code: `QTN-2026-7${tag}0${n}`, seriesYear: 2026, inquiryId: inquiry.id, quotationDate: at('2026-07-02'),
          customerId: customer.id, shipmentType: 'SEA', movementType, polId, podId, carrierId: carrier.id,
          localCurrencyId: bdt, conversionRate: '1', status: 'ACCEPTED',
        },
        select: { id: true },
      })
    ).id;
  };
  const outboundQuote = await quotationFor(1, 'OUTBOUND');
  const inboundQuote = await quotationFor(2, 'INBOUND');

  let n = 0;
  const booking = async (movement: 'OUTBOUND' | 'INBOUND', tosId: bigint | null, etd?: string) => {
    n += 1;
    const [polId, podId] = movement === 'OUTBOUND' ? [ctg, koper] : [shanghai, ctg];
    return owner.shipment.create({
      data: {
        tenantId, code: `BKG-2026-7${tag}${String(n).padStart(2, '0')}`, seriesYear: 2026,
        quotationId: movement === 'OUTBOUND' ? outboundQuote : inboundQuote, shipmentType: 'SEA', customerId: customer.id,
        carrierId: carrier.id, polId, podId, loadingType: 'FCL', tosId, status: 'BL_ISSUED',
        etd: etd === undefined ? null : at(etd),
      },
      select: { id: true, code: true },
    });
  };

  let inv = 0;
  /** An issued freight invoice with a carrier block and an agent block. */
  const invoice = async (
    shipmentId: bigint,
    sell: { currencyId: bigint; code: string; amount: string; base: string },
    costs: { carrierBase?: string; carrierUsd?: string; agentId?: bigint; agentUsd?: string },
  ) => {
    inv += 1;
    const created = await owner.debitInvoice.create({
      data: {
        tenantId, code: `DN-2026-7${tag}${String(inv).padStart(2, '0')}`, seriesYear: 2026, kind: 'FREIGHT', shipmentId,
        customerId: customer.id, invoiceDate: at('2026-10-01'), currencyId: sell.currencyId, currencyCode: sell.code,
        conversionRate: sell.code === 'BDT' ? '1' : '120', totalAmount: sell.amount, totalAmountBase: sell.base, status: 'ISSUED',
      },
      select: { id: true },
    });
    let agentCostId: bigint | null = null;
    if (costs.carrierBase !== undefined) {
      await owner.debitInvoiceCost.create({
        data: {
          tenantId, debitInvoiceId: created.id, partyType: 'CARRIER', carrierId: carrier.id, currencyId: bdt, currencyCode: 'BDT',
          conversionRate: '1', totalAmount: costs.carrierBase, totalAmountBase: costs.carrierBase,
        },
      });
    }
    if (costs.carrierUsd !== undefined) {
      await owner.debitInvoiceCost.create({
        data: {
          tenantId, debitInvoiceId: created.id, partyType: 'CARRIER', carrierId: carrier.id, currencyId: usd, currencyCode: 'USD',
          conversionRate: '120', totalAmount: costs.carrierUsd, totalAmountBase: String(Number(costs.carrierUsd) * 120),
        },
      });
    }
    if (costs.agentId !== undefined && costs.agentUsd !== undefined) {
      agentCostId = (
        await owner.debitInvoiceCost.create({
          data: {
            tenantId, debitInvoiceId: created.id, partyType: 'AGENT', agentId: costs.agentId, currencyId: usd, currencyCode: 'USD',
            conversionRate: '120', totalAmount: costs.agentUsd, totalAmountBase: String(Number(costs.agentUsd) * 120),
          },
          select: { id: true },
        })
      ).id;
    }
    return { id: created.id, agentCostId };
  };

  let v = 0;
  /** A posted Expense voucher paying an agent block. */
  const pay = async (costId: bigint, date: string, usdAmount: number, status: 'POSTED' | 'DRAFT' = 'POSTED') => {
    v += 1;
    const base = String(usdAmount * 120);
    const entry = await owner.journalEntry.create({
      data: { tenantId, code: `PV-2026-7${tag}${String(v).padStart(2, '0')}`, seriesYear: 2026, kind: 'EXPENSE', entryDate: at(date), status: 'DRAFT', totalAmount: base },
      select: { id: true },
    });
    await owner.journalLine.createMany({
      data: [
        { tenantId, journalEntryId: entry.id, sortOrder: 0, ledgerAccountId: expense.id, debit: base, credit: '0' },
        { tenantId, journalEntryId: entry.id, sortOrder: 1, ledgerAccountId: cash.id, debit: '0', credit: base },
      ],
    });
    if (status === 'POSTED') await owner.journalEntry.update({ where: { id: entry.id }, data: { status: 'POSTED', postedAt: new Date() } });
    await owner.supplierPayment.create({
      data: { tenantId, journalEntryId: entry.id, debitInvoiceCostId: costId, paymentDate: at(date), amount: String(usdAmount), amountBase: base },
    });
  };

  const hbl: Record<string, string> = {};
  const bk: Record<string, string> = {};
  let sa = 0;
  /** Advised (with an ETD when given), drafted and (unless told otherwise) issued, on board `date`. */
  const bill = async (shipment: { id: bigint; code: string }, key: string, date: string, issued = true, adviseEtd?: string) => {
    sa += 1;
    const houseBlNo = `TSLHBL${tag}${String(sa).padStart(3, '0')}`;
    hbl[key] = houseBlNo;
    bk[key] = shipment.code;
    const advise = await owner.shipmentAdvise.create({
      data: {
        tenantId, code: `SA-2026-7${tag}${String(sa).padStart(2, '0')}`, seriesYear: 2026, shipmentId: shipment.id, carrierId: carrier.id,
        transitType: 'DIRECT', polId: ctg, podId: koper, houseBlNo, mblNo: `MBL${tag}${sa}`, status: 'DRAFT',
        etd: adviseEtd === undefined ? null : new Date(adviseEtd),
      },
      select: { id: true },
    });
    // Bookings join an advise only while it is a draft (CR-005's trigger).
    await owner.shipmentAdviseBooking.create({ data: { tenantId, adviseId: advise.id, shipmentId: shipment.id } });
    await owner.shipmentAdvise.update({ where: { id: advise.id }, data: { status: 'SENT', sentAt: new Date() } });
    await owner.blDraft.create({
      data: {
        tenantId, code: `BLD-2026-7${tag}${String(sa).padStart(2, '0')}`, seriesYear: 2026, shipmentId: shipment.id, adviseId: advise.id,
        blNo: houseBlNo, shipperText: 'Shipper', consigneeText: 'Consignee', notifyText: 'Notify', polId: ctg, podId: koper,
        deliveryAgentId: tpg, ladenOnBoardDate: at(date), status: 'APPROVED', approvedAt: new Date(),
        issuedAt: issued ? new Date(`${date}T08:00:00.000Z`) : null,
        issuedBy: issued ? issuer.id : null,
      },
    });
  };

  /** An export's advise sent with its ETD, and no bill drafted from it yet. */
  const adviseOnly = async (shipment: { id: bigint; code: string }, key: string, etd: string) => {
    sa += 1;
    const houseBlNo = `TSLHBL${tag}${String(sa).padStart(3, '0')}`;
    hbl[key] = houseBlNo;
    bk[key] = shipment.code;
    const advise = await owner.shipmentAdvise.create({
      data: {
        tenantId, code: `SA-2026-7${tag}${String(sa).padStart(2, '0')}`, seriesYear: 2026, shipmentId: shipment.id, carrierId: carrier.id,
        transitType: 'DIRECT', polId: ctg, podId: koper, houseBlNo, status: 'DRAFT', etd: new Date(etd),
      },
      select: { id: true },
    });
    await owner.shipmentAdviseBooking.create({ data: { tenantId, adviseId: advise.id, shipmentId: shipment.id } });
    await owner.shipmentAdvise.update({ where: { id: advise.id }, data: { status: 'SENT', sentAt: new Date() } });
  };

  /**
   * An import's advise: Agent HBL No and MBL typed on it (owner, 2026-12-01).
   * Sent unless told otherwise; a draft's numbers must not reach the report.
   */
  const importAdvise = async (shipment: { id: bigint }, agentHblNo: string, etd: string, sent = true) => {
    sa += 1;
    const advise = await owner.shipmentAdvise.create({
      data: {
        tenantId, code: `SA-2026-7${tag}${String(sa).padStart(2, '0')}`, seriesYear: 2026, shipmentId: shipment.id, carrierId: carrier.id,
        transitType: 'DIRECT', polId: shanghai, podId: ctg, houseBlNo: `TSLHBL${tag}${String(sa).padStart(3, '0')}`,
        mblNo: `MBLIN${tag}${sa}`, agentHblNo, etd: new Date(etd), status: 'DRAFT',
      },
      select: { id: true },
    });
    await owner.shipmentAdviseBooking.create({ data: { tenantId, adviseId: advise.id, shipmentId: shipment.id } });
    if (sent) await owner.shipmentAdvise.update({ where: { id: advise.id }, data: { status: 'SENT', sentAt: new Date() } });
  };

  const arrived = async (shipment: { id: bigint }, date: string, hblNo: string) => {
    await owner.shipmentMilestone.create({ data: { tenantId, shipmentId: shipment.id, kind: 'ARRIVED', confirmedOn: at(date) } });
    await owner.igmUpdate.create({ data: { tenantId, shipmentId: shipment.id, hblNo } });
  };

  const BDT = (amount: string) => ({ currencyId: bdt, code: 'BDT', amount, base: amount });

  // 97: outbound, collect.
  const collectOut = await booking('OUTBOUND', fob);
  await bill(collectOut, 'collect', '2026-10-22');
  const collectInvoice = await invoice(collectOut.id, BDT('80000'), { carrierBase: '504624', agentId: tpg, agentUsd: '100' });

  if (full) {
    await owner.freightCertificate.create({
      data: {
        tenantId, code: `FC-2026-7${tag}01`, seriesYear: 2026, debitInvoiceId: collectInvoice.id, certificateDate: at('2026-10-23'),
        shipperText: 'Shipper', expNo: '0010-000378-2026', expDate: at('2026-10-02'), currencyId: usd, amount: '666.67', conversionRate: '120',
      },
    });

    // 99 §1: outbound, prepaid — this month and an earlier one.
    const prepaidOut = await booking('OUTBOUND', cfr);
    await bill(prepaidOut, 'prepaid', '2026-10-10');
    const prepaidInvoice = await invoice(prepaidOut.id, BDT('50000'), { carrierBase: '30000', agentId: tpg, agentUsd: '300' });
    await pay(prepaidInvoice.agentCostId!, '2026-10-15', 50);
    // A draft voucher pays nothing.
    await pay(prepaidInvoice.agentCostId!, '2026-10-16', 99, 'DRAFT');

    const earlierOut = await booking('OUTBOUND', cfr);
    await bill(earlierOut, 'earlier', '2026-09-05');
    const earlierInvoice = await invoice(earlierOut.id, BDT('20000'), { agentId: tpg, agentUsd: '200' });
    await pay(earlierInvoice.agentCostId!, '2026-09-09', 20);

    // On no form.
    await bill(await booking('OUTBOUND', null), 'noTos', '2026-10-23');
    await bill(await booking('OUTBOUND', fob), 'unissued', '2026-10-24', false);
    await bill(await booking('OUTBOUND', fob), 'november', '2026-11-02');
    // Advised with a November ETD, not drafted yet: on no form, named (owner, 2026-12-09).
    await adviseOnly(await booking('OUTBOUND', fob), 'advisedOnly', '2026-11-04T04:00:00.000Z');

    // Placed by ETD (owner, 2026-12-01), whatever the bill's own date.
    // 29 Sep 20:00 UTC is 30 Sep in Dhaka: September, though on board 2 Oct.
    await bill(await booking('OUTBOUND', fob), 'etdSeptember', '2026-10-02', true, '2026-09-29T20:00:00.000Z');
    // No ETD on the advise: the booking's, 28 Sep.
    await bill(await booking('OUTBOUND', fob, '2026-09-28'), 'bookingEtdSeptember', '2026-10-03');
    // 30 Sep 19:00 UTC is 1 Oct in Dhaka: October, though on board 30 Sep.
    await bill(await booking('OUTBOUND', fob), 'etdOctober', '2026-09-30', true, '2026-09-30T19:00:00.000Z');

    // 98: inbound, collect — this month and an earlier one still owed.
    const collectIn = await booking('INBOUND', fob);
    await arrived(collectIn, '2026-10-18', `DKS${tag}2610`);
    const collectInInvoice = await invoice(
      collectIn.id,
      { currencyId: usd, code: 'USD', amount: '1000', base: '120000' },
      { agentId: dk, agentUsd: '700' },
    );
    await pay(collectInInvoice.agentCostId!, '2026-10-20', 300);

    const earlierIn = await booking('INBOUND', fob);
    await arrived(earlierIn, '2026-08-02', `DKS${tag}2408`);
    // Not sent yet, so its numbers wait: the IGM Update HBL stays.
    await importAdvise(earlierIn, `AGTDRAFT${tag}`, '2026-07-20T06:00:00.000Z', false);
    const earlierInInvoice = await invoice(earlierIn.id, BDT('10000'), { agentId: dk, agentUsd: '3600' });
    await pay(earlierInInvoice.agentCostId!, '2026-09-09', 1000);

    // 99 §2: inbound, prepaid.
    const prepaidIn = await booking('INBOUND', cfr);
    await arrived(prepaidIn, '2026-10-12', `SF${tag}26003`);
    // ETD 3 Oct 20:30 UTC is 4 Oct in Dhaka: the date is the workspace's day.
    await importAdvise(prepaidIn, `AGT${tag}99`, '2026-10-03T20:30:00.000Z');

    // Arrived in October, but sailed in September: on September's 98.
    const sailedSep = await booking('INBOUND', fob);
    await arrived(sailedSep, '2026-10-08', `DKS${tag}2509`);
    await importAdvise(sailedSep, `AGT${tag}SEP`, '2026-09-25T04:00:00.000Z');
    // No advise: the booking's own ETD.
    await arrived(await booking('INBOUND', fob, '2026-09-27'), '2026-10-09', `DKS${tag}2709`);
    await invoice(prepaidIn.id, BDT('15000'), { carrierUsd: '50' });

    // Advised, not arrived: on the month of its ETD all the same (owner, 2026-12-07).
    await importAdvise(await booking('INBOUND', fob), `AGT${tag}SAILED`, '2026-10-20T04:00:00.000Z');
    // Not advised: nowhere, whatever ETD the booking was given.
    await booking('INBOUND', fob, '2026-10-21');
    // An advise still in draft has not gone out: nowhere either.
    await importAdvise(await booking('INBOUND', fob), `AGT${tag}UNSENT`, '2026-10-22T04:00:00.000Z', false);
  }

  return {
    slug,
    superToken: await user(`USR-S${tag}`, true, []),
    viewToken: await user(`USR-V${tag}`, false, ['REPORT.BB_REPORT.VIEW']),
    bareToken: await user(`USR-N${tag}`, false, ['ACCOUNTS.INCOME_STATEMENT.VIEW']),
    hbl,
    bk,
  };
}

function api(token: string, slug: string) {
  return (path: string) =>
    request(app).get(`/api/tenant/report/bb-report${path}`).set('Authorization', `Bearer ${token}`).set('X-Tenant-Slug', slug);
}

beforeAll(async () => {
  await cleanup();
  A = await makeWorld('BB Alpha', SLUG_A, 'BA', true);
  B = await makeWorld('BB Beta', SLUG_B, 'BB', false);
});

afterAll(async () => {
  await cleanup();
  await owner.$disconnect();
});

type Amount = { currencyCode: string; amount: string };
const usd = (amount: string): Amount[] => [{ currencyCode: 'USD', amount }];

describe('BB Report', () => {
  it('puts a collect outbound bill on 97, with its carrier, agent and EXP', async () => {
    const res = await api(A.viewToken, A.slug)(OCTOBER);
    expect(res.status).toBe(200);
    const rows = res.body.data.appex97.shipments;
    // In ETD order: etdOctober sailed 1 Oct; collect has no ETD and goes by its 22 Oct.
    expect(rows.map((r: { hblNo: string }) => r.hblNo)).toEqual([A.hbl['etdOctober'], A.hbl['collect']]);
    expect(rows[1]).toMatchObject({
      counterpart: 'TPG EXPRESS BA',
      mblNo: 'MBLBA1',
      mblDate: '2026-10-22',
      hblNo: A.hbl['collect'],
      hblDate: '2026-10-22',
      place: 'KOPER BA',
      refNo: '0010-000378-2026',
      refDate: '2026-10-02',
      carrierBase: '504624.00',
      agentFc: usd('100.00'),
    });
  });

  it('puts prepaid bills and arrivals on 99, with the opening balance owed as the month began', async () => {
    const res = await api(A.viewToken, A.slug)(OCTOBER);
    const data = res.body.data.appex99;
    expect(data.outbound.map((r: { hblNo: string }) => r.hblNo)).toEqual([A.hbl['prepaid']]);
    expect(data.outbound[0]).toMatchObject({ place: 'Slovenia', carrierBase: '30000.00', agentFc: usd('300.00') });
    expect(data.outboundTotal).toEqual(usd('300.00'));
    expect(data.openingBalance).toEqual(usd('180.00'));
    expect(data.amountPayable).toEqual(usd('480.00'));

    expect(data.inbound).toHaveLength(1);
    // The sent advise's Agent HBL No, not the IGM Update HBL, dated with its ETD.
    expect(data.inbound[0]).toMatchObject({
      hblNo: 'AGTBA99',
      hblDate: '2026-10-04',
      mblNo: expect.stringMatching(/^MBLINBA\d+$/),
      mblDate: '2026-10-04',
      place: 'China',
      carrierFc: usd('50.00'),
    });
    // Paid to agents on prepaid bookings in October: only the posted 50.
    expect(data.remitted).toEqual(usd('50.00'));
  });

  it('puts collect arrivals on 98: this month, earlier ones still owed, and what was paid', async () => {
    const res = await api(A.viewToken, A.slug)(OCTOBER);
    const data = res.body.data.appex98;
    // In ETD order: the first goes by its 18 Oct arrival, the second has not arrived.
    expect(data.shipments.map((r: { hblNo: string }) => r.hblNo)).toEqual(['DKSBA2610', 'AGTBASAILED']);
    expect(data.shipments[0]).toMatchObject({
      counterpart: 'DK International BA',
      // No advise: the IGM Update HBL, and nothing to date it with.
      hblNo: 'DKSBA2610',
      hblDate: null,
      place: 'China',
      mblNo: null,
      mblDate: null,
      refNo: null,
      customerFc: usd('1000.00'),
      customerBase: '120000.00',
      agentFc: usd('700.00'),
    });

    expect(data.outstanding).toHaveLength(1);
    // Its advise is still a draft, so the IGM Update HBL stands.
    expect(data.outstanding[0]).toMatchObject({
      hblNo: 'DKSBA2408',
      hblDate: null,
      mblNo: null,
      agentFc: usd('3600.00'),
      agentOutstandingFc: usd('2600.00'),
    });

    expect(data.payments).toHaveLength(1);
    expect(data.payments[0]).toMatchObject({
      hblNo: 'DKSBA2610',
      paidOn: '2026-10-20',
      paidFc: { currencyCode: 'USD', amount: '300.00' },
      agentOutstandingFc: usd('400.00'),
    });
  });

  it("places each line by its ETD: the advise's, else the booking's, else its own date (owner, 2026-12-01)", async () => {
    const sept = (await api(A.viewToken, A.slug)('?from=2026-09-01&to=2026-09-30')).body.data;
    expect(sept.appex97.shipments.map((r: { hblNo: string }) => r.hblNo)).toEqual([
      A.hbl['bookingEtdSeptember'],
      A.hbl['etdSeptember'],
    ]);
    // The ETD only places the line: an outbound HBL is still dated on board.
    expect(sept.appex97.shipments[1]).toMatchObject({ hblDate: '2026-10-02' });
    expect(sept.appex98.shipments.map((r: { hblNo: string }) => r.hblNo)).toEqual(['AGTBASEP', 'DKSBA2709']);
    expect(sept.appex98.shipments[0]).toMatchObject({ hblDate: '2026-09-25', mblDate: '2026-09-25' });

    const oct = JSON.stringify((await api(A.viewToken, A.slug)(OCTOBER)).body.data);
    for (const hbl of [A.hbl['etdSeptember'], A.hbl['bookingEtdSeptember'], 'AGTBASEP', 'DKSBA2709']) {
      expect(oct).not.toContain(hbl);
    }
  });

  it('lists a booking with no TOS instead of guessing, and leaves out unissued and later bills', async () => {
    const res = await api(A.viewToken, A.slug)(OCTOBER);
    const data = res.body.data;
    expect(data.unclassified).toHaveLength(1);
    expect(data.unclassified[0]).toMatchObject({ hblNo: A.hbl['noTos'], direction: 'OUTBOUND' });
    const forms = JSON.stringify([data.appex97, data.appex98, data.appex99, data.unclassified]);
    expect(forms).not.toContain(A.hbl['unissued']);
    const everyHbl = JSON.stringify(data);
    expect(everyHbl).not.toContain(A.hbl['november']);
    expect(everyHbl).not.toContain(A.hbl['earlier']);
  });

  it('names an outbound bill advised in the period but not issued yet (owner, 2026-12-09)', async () => {
    const oct = (await api(A.viewToken, A.slug)(OCTOBER)).body.data;
    // No ETD on its advise or booking: placed by the draft's Laden on Board date, as an issued bill would be.
    expect(oct.notIssued).toEqual([{ bookingNos: [A.bk['unissued']], hblNo: A.hbl['unissued'], etd: '2026-10-24' }]);
    // Advised with a November ETD, no draft yet: November's list, not October's.
    const nov = (await api(A.viewToken, A.slug)('?from=2026-11-01&to=2026-11-30')).body.data;
    expect(nov.notIssued).toEqual([{ bookingNos: [A.bk['advisedOnly']], hblNo: A.hbl['advisedOnly'], etd: '2026-11-04' }]);
    // Workspace B issued its one bill: nothing to name.
    expect((await api(B.viewToken, B.slug)(OCTOBER)).body.data.notIssued).toEqual([]);
  });

  it("never shows another workspace's shipments (§7A rule 4)", async () => {
    const a = await api(A.viewToken, A.slug)(OCTOBER);
    expect(JSON.stringify(a.body.data)).not.toContain(B.hbl['collect']);
    const b = await api(B.viewToken, B.slug)(OCTOBER);
    expect(b.status).toBe(200);
    expect(b.body.data.appex97.shipments.map((r: { hblNo: string }) => r.hblNo)).toEqual([B.hbl['collect']]);
    expect(b.body.data.appex98.shipments).toEqual([]);
    expect(b.body.data.appex99.openingBalance).toEqual([]);
  });

  it('is refused without the permission, and export needs EXPORT', async () => {
    expect((await request(app).get(`/api/tenant/report/bb-report${OCTOBER}`).set('X-Tenant-Slug', A.slug)).status).toBe(401);
    expect((await api(A.bareToken, A.slug)(OCTOBER)).status).toBe(403);
    expect((await api(A.viewToken, A.slug)(`/export${OCTOBER}`)).status).toBe(403);
  });

  it('rejects a period that runs backwards', async () => {
    const res = await api(A.viewToken, A.slug)('?from=2026-10-31&to=2026-10-01');
    expect(res.status).toBe(400);
  });

  it("exports the client's three sheets, filled from the same figures", async () => {
    const res = await api(A.superToken, A.slug)(`/export${OCTOBER}&licenceNo=0465%2F19&ainNo=301190465&signatoryName=A.%20Officer&designation=Accounts%20Officer&signedOn=2026-11-05`)
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');

    const book = new ExcelJS.Workbook();
    // ledger.test.ts's idiom: exceljs's typings want an ArrayBuffer, not a Node Buffer.
    const bytes = res.body as Buffer;
    await book.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(book.worksheets.map((s) => s.name)).toEqual(['Appex 97', 'Appex 98', 'Appex 99']);

    const texts = (name: string): string[] => {
      const out: string[] = [];
      book.getWorksheet(name)!.eachRow((row) => row.eachCell((cell) => out.push(String(cell.value))));
      return out;
    };
    const s97 = texts('Appex 97');
    expect(s97).toContain(A.hbl['collect']);
    expect(s97).toContain('504624');
    expect(s97).toContain('OUTBOUND AIR/SEA CARGO DURING THE PERIOD FROM 01/10/2026 TO 31/10/2026');
    expect(s97.some((t) => t.includes('AIN NO. 301190465'))).toBe(true);
    expect(s97).toContain('Licence No. 0465/19');
    expect(s97.some((t) => t.includes('during the month of October 2026'))).toBe(true);
    expect(s97).toContain('Designation: Accounts Officer');
    expect(s97).toContain('Date: 05.11.2026');

    const s98 = texts('Appex 98');
    expect(s98).toContain('DKSBA2408');
    expect(s98).toContain('2600');
    expect(texts('Appex 99')).toContain('480');
  });
});
