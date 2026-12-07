/* eslint-disable no-console */
import 'dotenv/config';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../apps/api/src/generated/prisma/client';

/**
 * Demo data, part 2 — the bookings prisma/demo-data.ts does not make.
 *
 * DEMO BRANCH ONLY (see DEMO_BRANCH.md). Never merged into main.
 *
 * demo-data.ts makes outbound sea work only. Four screens need more than that
 * before they have anything on them:
 *
 *   IGM Submission, DO Issue        inbound bookings, sea and air
 *   Arrival (Depart / Arrive)       an inbound booking that has landed
 *   Shipment Booking - Air          air bookings, outbound and inbound
 *   Agent portal                    inquiries shared with the demo agent
 *
 * These are the starting rows, written directly the way demo-data.ts and the
 * route tests write theirs: an accepted quotation, a booking, an approved
 * schedule. Everything an operator does to them afterwards (IGM, DO, invoices,
 * milestones, the agent's quote) is done through the API by
 * scripts/demo-full.mjs, so it is the product's own logic that records it.
 *
 * It also gives every demo booking without one its Terms of Shipment
 * (setTerms below), which the BB Report and the bill of lading need to tell
 * prepaid from collect.
 *
 * Every row here has a code starting DEMO-MORE-, so `pnpm db:demo:clear`
 * takes it out with the rest of the DEMO- rows — until demo-full.mjs has put
 * work on top of it, after which the workspace is reset by recreating the
 * database (docs/DEPLOY_VPS.md §16).
 *
 *   pnpm db:demo          first: the masters these rows stand on
 *   pnpm db:demo:more     then this; a second run changes nothing
 */

const connectionString = process.env['DATABASE_URL'];
if (connectionString === undefined || connectionString === '') {
  throw new Error('DATABASE_URL is not set. Copy .env.example to .env first.');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

const P = 'DEMO-';
const M = `${P}MORE-`;
const SLUG = process.env['DEMO_TENANT_SLUG'] ?? 'demo';

// --------------------------------------------------------------------- dates

const now = new Date();

/** N days before today at 09:00 UTC; negative is after today. */
function daysAgo(n: number): Date {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - n);
  d.setUTCHours(9, 0, 0, 0);
  return d;
}

const day = (d: Date): Date => new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`);

// ------------------------------------------------------------------- lookups

async function seed(tenantId: bigint): Promise<void> {
  const t = { tenantId };
  const shared = { OR: [{ tenantId }, { tenantId: null }], deletedAt: null };

  const demo = async <T>(what: string, find: Promise<T | null>): Promise<T> => {
    const found = await find;
    if (found === null) throw new Error(`Needs the demo ${what}. Run \`pnpm db:demo\` first.`);
    return found;
  };
  const byCode = <T>(what: string, find: (code: string) => Promise<T | null>, code: string) =>
    demo(`${what} ${P}${code}`, find(`${P}${code}`));

  const employee = (code: string) =>
    byCode('employee', (c) => prisma.employee.findFirst({ where: { ...t, code: c }, select: { id: true } }), code);
  const [tanvir, farhana] = [await employee('EMP-4'), await employee('EMP-2')];
  const csUser = await byCode(
    'CS officer login',
    (c) => prisma.user.findFirst({ where: { ...t, code: c }, select: { id: true } }),
    'USR-3',
  );
  const sector = (code: string) =>
    byCode('sector', (c) => prisma.industrySector.findFirst({ where: { ...t, code: c }, select: { id: true } }), code);
  const garments = await sector('IS1');
  const commodity = (code: string) =>
    byCode(
      'commodity',
      (c) => prisma.commodityItem.findFirst({ where: { ...t, code: c }, select: { id: true, name: true, hsCode: true } }),
      code,
    );
  const [knit, tablets] = [await commodity('CI1'), await commodity('CI4')];
  const costHead = (code: string) =>
    byCode('cost head', (c) => prisma.costHead.findFirst({ where: { ...t, code: c }, select: { id: true, name: true } }), code);
  const [oceanFreight, airFreight, terminal, documentation] = [
    await costHead('CH1'),
    await costHead('CH2'),
    await costHead('CH3'),
    await costHead('CH4'),
  ];
  const customer = (code: string) =>
    byCode('customer', (c) => prisma.customer.findFirst({ where: { ...t, code: c }, select: { id: true, name: true } }), code);
  const [padma, sundarban] = [await customer('CUS-4'), await customer('CUS-5')];
  const agent = await byCode(
    'agent',
    (c) => prisma.agent.findFirst({ where: { ...t, code: c }, select: { id: true } }),
    'AGT-1',
  );
  const agentPic = await byCode(
    'agent contact',
    (c) => prisma.agentPic.findFirst({ where: { ...t, code: c }, select: { id: true } }),
    'APIC-1',
  );

  const port = (portCode: string) =>
    prisma.port.findFirstOrThrow({ where: { portCode, ...shared }, select: { id: true, name: true } });
  const [cgp, sha, sin, jea, dac, dxb, sinAir] = [
    await port('BDCGP'),
    await port('CNSHA'),
    await port('SGSIN'),
    await port('AEJEA'),
    await port('DAC'),
    await port('DXB'),
    await port('SIN'),
  ];

  const seaCarrier = await prisma.carrier.findFirstOrThrow({
    where: { ...shared, type: { name: 'MLO' } },
    orderBy: { name: 'asc' },
    select: { id: true },
  });
  // The flight numbers below are Emirates', so the airline is too when it is there.
  const airline =
    (await prisma.carrier.findFirst({
      where: { ...shared, name: 'Emirates SkyCargo' },
      select: { id: true },
    })) ??
    (await prisma.carrier.findFirstOrThrow({
      where: { ...shared, type: { name: 'Airline' } },
      orderBy: { name: 'asc' },
      select: { id: true },
    }));
  const bdt = await prisma.currency.findFirstOrThrow({
    where: { currency: { startsWith: 'BDT' }, ...shared },
    select: { id: true, conversion: true },
  });
  const goodsType = await prisma.goodsType.findFirstOrThrow({ where: shared, orderBy: { id: 'asc' }, select: { id: true } });
  const source = await prisma.inquirySource.findFirstOrThrow({ where: shared, orderBy: { id: 'asc' }, select: { id: true } });
  const hc40 = await prisma.containerSize.findFirstOrThrow({ where: { code: '40HC', ...shared }, select: { id: true, name: true } });
  const vessel =
    (await prisma.vessel.findFirst({ where: { ...t, deletedAt: null }, orderBy: { id: 'asc' }, select: { id: true } })) ??
    (await prisma.vessel.create({
      data: { ...t, code: `${M}VSL-1`, name: 'Demo Navigator', carrierId: seaCarrier.id },
      select: { id: true },
    }));

  // ------------------------------------------------------------ importers
  //
  // demo-data.ts's customers are all exporters. IGM and DO are about goods
  // coming in, so they need someone who buys from abroad.
  async function importer(n: number, name: string, address: string, salesmanId: bigint, sectorId: bigint) {
    const row = await prisma.customer.create({
      data: {
        ...t,
        code: `${M}CUS-${n}`,
        name,
        country: 'Bangladesh',
        address,
        customerType: 'IMPORTER',
        businessArea: 'INBOUND',
        industrySectorId: sectorId,
        salesmanId,
        imSeaVolumeTeuMonth: '6',
        imAirVolumeKgMonth: '1200',
        createdAt: daysAgo(75 - n * 10),
      },
      select: { id: true, name: true },
    });
    await prisma.customerPic.create({
      data: {
        ...t,
        code: `${M}PIC-${n}`,
        customerId: row.id,
        name: n === 1 ? 'Shahidul Karim' : 'Nadia Rahman',
        department: 'Commercial',
        designation: 'Import Manager',
        email: `imports@${M.toLowerCase()}cus-${n}.test`,
        mobile: `+88017130000${n}0`,
      },
    });
    return row;
  }
  const lalbagh = await importer(1, 'Lalbagh Trading Co.', '27 Islampur Road, Lalbagh, Dhaka 1100', tanvir.id, garments.id);
  const ashulia = await importer(2, 'Ashulia Machinery Ltd', 'Plot 9, BSCIC Industrial Estate, Ashulia, Savar', farhana.id, garments.id);

  // --------------------------------------------------- inquiry → quotation
  interface Lane {
    n: number;
    customer: { id: bigint; name: string };
    salesmanId: bigint;
    type: 'SEA' | 'AIR';
    movement: 'INBOUND' | 'OUTBOUND';
    load: 'FCL' | 'LCL' | null;
    pol: { id: bigint };
    pod: { id: bigint };
    carrierId: bigint;
    item: { id: bigint; name: string; hsCode: string | null };
    askedAgo: number;
    /** Selling lines, BDT. The freight line takes the container on FCL. */
    freight: { qty: string; price: string };
    weightKg: string;
    cbm?: string;
  }

  async function wonQuotation(lane: Lane): Promise<bigint> {
    const asked = daysAgo(lane.askedAgo);
    const inquiry = await prisma.inquiry.create({
      data: {
        ...t,
        code: `${M}INQ-${lane.n}`,
        seriesYear: asked.getUTCFullYear(),
        inquiryDate: day(asked),
        sourceId: source.id,
        shipmentType: lane.type,
        customerId: lane.customer.id,
        movementType: lane.movement,
        loadingType: lane.load,
        polId: lane.pol.id,
        podId: lane.pod.id,
        goodsTypeId: goodsType.id,
        salesmanId: lane.salesmanId,
        status: 'WON',
        weightKg: lane.weightKg,
        validTo: day(daysAgo(lane.askedAgo - 30)),
        remarks: 'Demo data (demo-more.ts).',
        createdAt: asked,
      },
      select: { id: true },
    });
    await prisma.inquiryVolume.create({
      data:
        lane.load === 'FCL'
          ? { ...t, inquiryId: inquiry.id, volumeKind: 'FCL', containerSizeId: hc40.id, quantity: Number(lane.freight.qty) }
          : lane.load === 'LCL'
            ? { ...t, inquiryId: inquiry.id, volumeKind: 'LCL', cbm: lane.cbm ?? '10', weightKg: lane.weightKg }
            : { ...t, inquiryId: inquiry.id, volumeKind: 'AIR', weightKg: lane.weightKg },
    });
    await prisma.inquiryCommodity.create({
      data: { ...t, inquiryId: inquiry.id, commodityItemId: lane.item.id, hsCode: lane.item.hsCode },
    });

    const quoted = daysAgo(lane.askedAgo - 1);
    const quotation = await prisma.quotation.create({
      data: {
        ...t,
        code: `${M}QTN-${lane.n}`,
        seriesYear: quoted.getUTCFullYear(),
        inquiryId: inquiry.id,
        quotationDate: day(quoted),
        validityDate: day(daysAgo(-30)),
        customerId: lane.customer.id,
        shipmentType: lane.type,
        movementType: lane.movement,
        loadingType: lane.load,
        polId: lane.pol.id,
        podId: lane.pod.id,
        carrierId: lane.carrierId,
        localCurrencyId: bdt.id,
        conversionRate: bdt.conversion,
        status: 'ACCEPTED',
        sentAt: quoted,
        createdAt: quoted,
      },
      select: { id: true },
    });
    const lines = [
      {
        head: lane.type === 'AIR' ? airFreight : oceanFreight,
        group: 'STANDARD' as const,
        size: lane.load === 'FCL' ? hc40 : null,
        ...lane.freight,
      },
      { head: terminal, group: 'ADDITIONAL' as const, size: null, qty: '1', price: lane.type === 'AIR' ? '4500.0000' : '18500.0000' },
      { head: documentation, group: 'ADDITIONAL' as const, size: null, qty: '1', price: '3500.0000' },
    ];
    for (const [j, line] of lines.entries()) {
      await prisma.quotationLine.create({
        data: {
          ...t,
          quotationId: quotation.id,
          lineGroup: line.group,
          sortOrder: j + 1,
          costHeadId: line.head.id,
          costHeadName: line.head.name,
          containerSizeId: line.size?.id ?? null,
          containerSizeName: line.size?.name ?? null,
          quantity: line.qty,
          sellingPrice: line.price,
          currencyId: bdt.id,
          currencyCode: 'BDT',
          conversionRate: bdt.conversion,
          // Built by hand, which is what MANUAL means (see demo-data.ts).
          source: 'MANUAL',
        },
      });
    }
    await prisma.quotationCommodity.create({
      data: { ...t, quotationId: quotation.id, commodityItemId: lane.item.id, commodityName: lane.item.name, hsCode: lane.item.hsCode },
    });
    return quotation.id;
  }

  // -------------------------------------------------------------- bookings
  interface Booking {
    tag: string;
    lane: Lane;
    exporter: { name: string; address: string };
    importer: { name: string; address: string };
    status: 'BOOKING_RECEIVED' | 'APPROVED_FOR_SHIPMENT';
    /** Days ago it sails and lands; null = no schedule yet. */
    sail: { etd: number; eta: number; voyageOrFlight: string } | null;
    po: { poNo: string; ctn: number; gwt: number; cbm: number };
  }

  async function booking(b: Booking): Promise<void> {
    const quotationId = await wonQuotation(b.lane);
    const booked = daysAgo(b.lane.askedAgo - 3);
    const isAir = b.lane.type === 'AIR';
    const shipment = await prisma.shipment.create({
      data: {
        ...t,
        code: `${M}${b.tag}`,
        seriesYear: booked.getUTCFullYear(),
        quotationId,
        shipmentType: b.lane.type,
        customerId: b.lane.customer.id,
        exporterName: b.exporter.name,
        exporterAddress: b.exporter.address,
        importerName: b.importer.name,
        importerAddress: b.importer.address,
        goodsTypeId: goodsType.id,
        carrierId: b.lane.carrierId,
        polId: b.lane.pol.id,
        podId: b.lane.pod.id,
        loadingType: b.lane.load,
        transitType: 'DIRECT',
        etd: b.sail === null ? null : day(daysAgo(b.sail.etd)),
        eta: b.sail === null ? null : day(daysAgo(b.sail.eta)),
        status: b.status,
        submittedBy: csUser.id,
        submittedAt: booked,
        createdAt: booked,
      },
      select: { id: true },
    });
    await prisma.shipmentCommodity.create({
      data: { ...t, shipmentId: shipment.id, commodityItemId: b.lane.item.id, hsCode: b.lane.item.hsCode },
    });
    const approved = b.status !== 'BOOKING_RECEIVED';
    const po = await prisma.shipmentPo.create({
      data: {
        ...t,
        shipmentId: shipment.id,
        poNo: b.po.poNo,
        approvalStatus: approved ? 'APPROVED' : 'PENDING',
        // shipment_po_decision_ck: a decision says who made it, and when.
        approvedBy: approved ? csUser.id : null,
        approvedAt: approved ? booked : null,
        approvedOnBehalf: approved,
      },
      select: { id: true },
    });
    // Sized to give the PO's CBM back exactly — volume_cbm is generated.
    await prisma.shipmentCargoLine.create({
      data: {
        ...t,
        shipmentId: shipment.id,
        shipmentPoId: po.id,
        itemCode: `${b.po.poNo}-1`,
        sku: `${b.po.poNo}-S1`,
        ctnQty: b.po.ctn,
        pcsQty: b.po.ctn * 10,
        netWeightKg: String(Math.round(b.po.gwt * 0.92)),
        grossWeightKg: String(b.po.gwt),
        cartonLengthCm: '100',
        cartonWidthCm: '100',
        cartonHeightCm: String(Math.round((b.po.cbm / b.po.ctn) * 10000) / 100),
      },
    });

    if (b.sail === null) return;
    const schedule = await prisma.shipmentSchedule.create({
      data: {
        ...t,
        code: `${M}SCH-${b.tag}`,
        shipmentId: shipment.id,
        carrierId: b.lane.carrierId,
        transitType: 'DIRECT',
        cutOffDate: daysAgo(b.sail.etd + 2),
        vgmDate: isAir ? null : day(daysAgo(b.sail.etd + 3)),
        siDate: isAir ? null : day(daysAgo(b.sail.etd + 4)),
        carrierBookingNo: isAir ? null : `CB${b.tag.replace(/\D/g, '')}${b.sail.voyageOrFlight}`,
        status: 'APPROVED',
        proposedBy: csUser.id,
        proposedAt: booked,
        // shipment_schedule_decision_ck: past PROPOSED it names who decided.
        decidedBy: csUser.id,
        decidedAt: booked,
        decidedOnBehalf: true,
      },
      select: { id: true },
    });
    await prisma.shipmentScheduleLeg.create({
      data: {
        ...t,
        scheduleId: schedule.id,
        legNo: 1,
        vesselId: isAir ? null : vessel.id,
        voyageNo: isAir ? null : b.sail.voyageOrFlight,
        flightNo: isAir ? b.sail.voyageOrFlight : null,
        originPortId: b.lane.pol.id,
        destinationPortId: b.lane.pod.id,
        etd: day(daysAgo(b.sail.etd)),
        eta: day(daysAgo(b.sail.eta)),
      },
    });
  }

  const shanghaiShipper = { name: 'Shanghai Hengli Textile Machinery Co.', address: '88 Jiangchang Road, Jing’an, Shanghai, China' };
  const singaporeShipper = { name: 'Straits Industrial Supplies Pte Ltd', address: '12 Tuas Avenue 3, Singapore 639412' };
  const dubaiShipper = { name: 'Al Noor Trading FZE', address: 'Warehouse 14, Jebel Ali Free Zone, Dubai' };
  const addressOf = { lalbagh: '27 Islampur Road, Lalbagh, Dhaka 1100', ashulia: 'Plot 9, BSCIC Industrial Estate, Ashulia, Savar' };

  // 1. Inbound sea FCL, already landed — IGM, DO and Arrival all have work.
  await booking({
    tag: 'BKG-1',
    lane: {
      n: 1, customer: lalbagh, salesmanId: tanvir.id, type: 'SEA', movement: 'INBOUND', load: 'FCL',
      pol: sha, pod: cgp, carrierId: seaCarrier.id, item: knit, askedAgo: 40,
      freight: { qty: '2', price: '265000.0000' }, weightKg: '38000',
    },
    exporter: shanghaiShipper,
    importer: { name: lalbagh.name, address: addressOf.lalbagh },
    status: 'APPROVED_FOR_SHIPMENT',
    sail: { etd: 24, eta: 3, voyageOrFlight: '214W' },
    po: { poNo: 'PO-IMP-8801', ctn: 120, gwt: 38000, cbm: 110 },
  });
  // 2. Inbound sea LCL, still at sea — on IGM Submission, waiting.
  await booking({
    tag: 'BKG-2',
    lane: {
      n: 2, customer: ashulia, salesmanId: farhana.id, type: 'SEA', movement: 'INBOUND', load: 'LCL',
      pol: sin, pod: cgp, carrierId: seaCarrier.id, item: knit, askedAgo: 22,
      freight: { qty: '12', price: '7800.0000' }, weightKg: '4200', cbm: '12',
    },
    exporter: singaporeShipper,
    importer: { name: ashulia.name, address: addressOf.ashulia },
    status: 'APPROVED_FOR_SHIPMENT',
    sail: { etd: 5, eta: -6, voyageOrFlight: '051N' },
    po: { poNo: 'PO-IMP-8802', ctn: 40, gwt: 4200, cbm: 12 },
  });
  // 3. Inbound air, landed yesterday — IGM and DO for air.
  await booking({
    tag: 'BKG-3',
    lane: {
      n: 3, customer: lalbagh, salesmanId: tanvir.id, type: 'AIR', movement: 'INBOUND', load: null,
      pol: dxb, pod: dac, carrierId: airline.id, item: knit, askedAgo: 9,
      freight: { qty: '650', price: '520.0000' }, weightKg: '650',
    },
    exporter: dubaiShipper,
    importer: { name: lalbagh.name, address: addressOf.lalbagh },
    status: 'APPROVED_FOR_SHIPMENT',
    sail: { etd: 2, eta: 1, voyageOrFlight: 'EK 584' },
    po: { poNo: 'PO-IMP-8803', ctn: 26, gwt: 650, cbm: 3.9 },
  });
  // 4. Outbound air, flown — Departure, Pre-Alert (air) and an air invoice.
  await booking({
    tag: 'BKG-4',
    lane: {
      n: 4, customer: padma, salesmanId: farhana.id, type: 'AIR', movement: 'OUTBOUND', load: null,
      pol: dac, pod: dxb, carrierId: airline.id, item: tablets, askedAgo: 12,
      freight: { qty: '480', price: '610.0000' }, weightKg: '480',
    },
    exporter: { name: padma.name, address: 'Tongi Industrial Area, Gazipur' },
    importer: { name: 'Gulf Pharma Distribution LLC', address: 'Al Quoz Industrial Area 3, Dubai' },
    status: 'APPROVED_FOR_SHIPMENT',
    sail: { etd: 3, eta: 2, voyageOrFlight: 'EK 585' },
    po: { poNo: 'PO-PH-3301', ctn: 32, gwt: 480, cbm: 2.4 },
  });
  // 5. Outbound air, just booked — Shipment Approval has an air row.
  await booking({
    tag: 'BKG-5',
    lane: {
      n: 5, customer: sundarban, salesmanId: tanvir.id, type: 'AIR', movement: 'OUTBOUND', load: null,
      pol: dac, pod: sinAir, carrierId: airline.id, item: tablets, askedAgo: 4,
      freight: { qty: '300', price: '585.0000' }, weightKg: '300',
    },
    exporter: { name: sundarban.name, address: 'Rupsha, Khulna' },
    importer: { name: 'Lion City Foods Pte Ltd', address: '5 Fishery Port Road, Singapore' },
    status: 'BOOKING_RECEIVED',
    sail: null,
    po: { poNo: 'PO-SF-7701', ctn: 20, gwt: 300, cbm: 1.6 },
  });

  // ------------------------------------------- inquiries for the agent portal
  //
  // Shared with Gulf Freight Partners, whose login is demo-agent. demo-full.mjs
  // signs in as them and quotes the first; the second waits for a quote.
  const forAgent = [
    { n: 'A1', type: 'SEA' as const, load: 'FCL' as const, pol: jea, pod: cgp, weight: '22000', ago: 6 },
    { n: 'A2', type: 'AIR' as const, load: null, pol: dxb, pod: dac, weight: '900', ago: 2 },
  ];
  for (const q of forAgent) {
    const asked = daysAgo(q.ago);
    const inquiry = await prisma.inquiry.create({
      data: {
        ...t,
        code: `${M}INQ-${q.n}`,
        seriesYear: asked.getUTCFullYear(),
        inquiryDate: day(asked),
        sourceId: source.id,
        shipmentType: q.type,
        customerId: ashulia.id,
        movementType: 'INBOUND',
        loadingType: q.load,
        polId: q.pol.id,
        podId: q.pod.id,
        goodsTypeId: goodsType.id,
        salesmanId: farhana.id,
        status: 'OPEN',
        weightKg: q.weight,
        expectedShipmentDate: day(daysAgo(-14)),
        validTo: day(daysAgo(-21)),
        remarks: 'Demo data (demo-more.ts): shared with the demo agent for a rate.',
        createdAt: asked,
      },
      select: { id: true },
    });
    await prisma.inquiryVolume.create({
      data:
        q.load === 'FCL'
          ? { ...t, inquiryId: inquiry.id, volumeKind: 'FCL', containerSizeId: hc40.id, quantity: 1 }
          : { ...t, inquiryId: inquiry.id, volumeKind: 'AIR', weightKg: q.weight },
    });
    await prisma.inquiryCommodity.create({
      data: { ...t, inquiryId: inquiry.id, commodityItemId: knit.id, hsCode: knit.hsCode },
    });
    await prisma.inquiryParty.create({
      data: { ...t, inquiryId: inquiry.id, agentId: agent.id, status: 'SHARED', notifiedAt: asked },
    });
    await prisma.inquiryPartyContact.create({
      data: { ...t, inquiryId: inquiry.id, agentPicId: agentPic.id },
    });
  }
}

// ------------------------------------------------------- terms of shipment

/**
 * Incoterms on every demo booking that has none.
 *
 * demo-data.ts leaves them blank, and the terms are what say who pays the
 * freight: without them the BB Report files every booking under "neither
 * prepaid nor collect" and the bill of lading cannot print Freight Prepaid or
 * Collect. Buyer-nominated garment exports go FOB (collect); the rest CFR
 * (prepaid); air FCA or CPT. Blanks only — a term somebody chose is kept — so
 * this is safe to run every time.
 */
async function setTerms(tenantId: bigint): Promise<number> {
  const terms = await prisma.tos.findMany({
    where: { code: { in: ['FOB', 'CFR', 'FCA', 'CPT'] }, OR: [{ tenantId }, { tenantId: null }], deletedAt: null },
    select: { id: true, code: true },
  });
  const tos = (code: string): bigint => {
    const row = terms.find((t) => t.code === code);
    if (row === undefined) throw new Error(`Terms of shipment ${code} is missing. Run \`pnpm db:seed\`.`);
    return row.id;
  };
  // A code ending in "-" is a prefix; anything else is one booking. First match
  // wins, since a booking given its terms is no longer blank.
  const plan: [codes: string[], term: string][] = [
    // Prepaid, and demo-full.mjs issues its bill: the BB Report's form 99 row.
    [['DEMO-SHEET-BKG-1'], 'CFR'],
    [['DEMO-SHEET-BKG-', 'DEMO-EFR-'], 'FOB'],
    [['DEMO-BKG-'], 'CFR'],
    [[`${M}BKG-1`], 'FOB'],
    [[`${M}BKG-2`], 'CFR'],
    [[`${M}BKG-3`, `${M}BKG-5`], 'FCA'],
    [[`${M}BKG-4`], 'CPT'],
  ];
  let changed = 0;
  for (const [codes, term] of plan) {
    const where = {
      tenantId,
      tosId: null,
      OR: codes.map((c) => (c.endsWith('-') ? { code: { startsWith: c } } : { code: c })),
    };
    const shipments = await prisma.shipment.findMany({ where, select: { id: true, quotationId: true } });
    if (shipments.length === 0) continue;
    await prisma.shipment.updateMany({ where: { id: { in: shipments.map((s) => s.id) } }, data: { tosId: tos(term) } });
    await prisma.quotation.updateMany({
      where: { tenantId, tosId: null, id: { in: shipments.map((s) => s.quotationId) } },
      data: { tosId: tos(term) },
    });
    changed += shipments.length;
  }
  return changed;
}

// --------------------------------------------------------------------- main

async function main(): Promise<void> {
  const tenant = await prisma.tenant.findFirst({ where: { slug: SLUG }, select: { id: true, name: true, slug: true } });
  if (tenant === null) {
    throw new Error(`No workspace with slug "${SLUG}". Run \`pnpm db:seed\` with SEED_DEV_TENANT=true first.`);
  }
  console.log(`Workspace: ${tenant.name} (${tenant.slug})`);

  const already = await prisma.shipment.findFirst({
    where: { tenantId: tenant.id, code: `${M}BKG-1` },
    select: { id: true },
  });
  if (already === null) await seed(tenant.id);
  else console.log(`${M}* is already there — not made again.`);

  const termed = await setTerms(tenant.id);
  if (termed > 0) console.log(`  Terms of shipment set on ${termed} demo bookings that had none (FOB, CFR, FCA, CPT).`);
  if (already !== null) return;

  console.log('\n  Bookings the first demo does not make:');
  console.log(`    ${M}BKG-1  inbound sea FCL, Shanghai → Chattogram, landed      IGM · DO · Arrival`);
  console.log(`    ${M}BKG-2  inbound sea LCL, Singapore → Chattogram, at sea     IGM waiting`);
  console.log(`    ${M}BKG-3  inbound air, Dubai → Dhaka, landed                  IGM · DO (air)`);
  console.log(`    ${M}BKG-4  outbound air, Dhaka → Dubai, flown                  Departure · Pre-Alert`);
  console.log(`    ${M}BKG-5  outbound air, Dhaka → Singapore, just booked        Shipment Approval`);
  console.log(`  Inquiries shared with the demo agent: ${M}INQ-A1 (sea), ${M}INQ-A2 (air).`);
  console.log('\nDone. Next: pnpm demo:docs, then pnpm demo:full (both need the API running).');
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => {
    void prisma.$disconnect();
  });
