import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../app';
import { env } from '../config/env';
import { PrismaClient } from '../generated/prisma/client';
import { signAccessToken } from '../lib/jwt';
import { extractPdfText } from '../lib/pdf-text';

/**
 * Documentation, end to end through HTTP — docs/MODULE_DOCUMENTATION.md §10.
 *
 * This is a **seam test**, and it exists because fixtures in this repo build
 * their own state, which is exactly where the joins between modules have hidden
 * bugs before. So nothing here inserts an advise line by hand: the container
 * plan is consolidated, loaded and finalised through the CLP routes, the cargo
 * is received through real cargo_receipt rows, and the advise is then asked to
 * pull its own PO grid out of all that.
 *
 *   booking + receipt -> CLP -> finalise -> advise -> send -> BL draft -> approve
 *
 * If the grid, the EFR, the stuffing date or the BL number comes back wrong,
 * the two modules disagree about what happened to the cargo, and no amount of
 * correct code inside either one makes the document true.
 */

const owner = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});
const app = createApp();
const RUN = Date.now().toString().slice(-6);

let tenantId: bigint;
let slug: string;
let superadminId: bigint;
/** A plain staff account: a superadmin bypasses §7 and proves nothing here. */
let staffId: bigint;
let size20: bigint;
/** B34 is starred on the client's sheet, so the form always sends one. */
let modeId: bigint;
let token: string;

const madeShipments: bigint[] = [];
const madeClps: bigint[] = [];
const madeQuotations: bigint[] = [];

function as(t: string) {
  const wrap = (r: request.Test) =>
    r.set('Authorization', `Bearer ${t}`).set('X-Tenant-Slug', slug);
  return {
    get: (p: string) => wrap(request(app).get(p)),
    post: (p: string) => wrap(request(app).post(p)),
    patch: (p: string) => wrap(request(app).patch(p)),
  };
}

/** A booking with two POs, cargo received on one EFR, and an approved sailing. */
async function booking(
  label: string,
  movement: 'AS_SOURCE' | 'INBOUND' = 'AS_SOURCE',
): Promise<{ id: bigint; code: string }> {
  const src = await owner.shipment.findFirstOrThrow({
    where: { deletedAt: null, shipmentType: 'SEA' },
    select: {
      tenantId: true,
      quotationId: true,
      customerId: true,
      carrierId: true,
      polId: true,
      podId: true,
      transitType: true,
      seriesYear: true,
    },
  });
  const vessel = await owner.vessel.findFirstOrThrow({
    where: { deletedAt: null },
    select: { id: true, name: true },
  });

  // An import is decided by its quotation: copy the source one as INBOUND.
  let quotationId = src.quotationId;
  if (movement === 'INBOUND') {
    const { id: _id, createdAt: _c, updatedAt: _u, ...quote } = await owner.quotation.findFirstOrThrow({
      where: { id: src.quotationId },
    });
    const copy = await owner.quotation.create({
      data: { ...quote, code: `QTAD-${RUN}-${label}`, movementType: 'INBOUND' },
      select: { id: true },
    });
    madeQuotations.push(copy.id);
    quotationId = copy.id;
  }

  const code = `BKGAD-${RUN}-${label}`;
  const shipment = await owner.shipment.create({
    data: {
      tenantId: src.tenantId,
      code,
      seriesYear: src.seriesYear,
      quotationId,
      customerId: src.customerId,
      carrierId: src.carrierId,
      polId: src.polId,
      podId: src.podId,
      shipmentType: 'SEA',
      loadingType: 'FCL',
      transitType: src.transitType,
      exporterName: 'Shafidi Exports',
      exporterAddress: '12 Jute Road, Dhaka',
      importerName: 'Hamburg Import GmbH',
      importerAddress: '4 Hafenstrasse, Hamburg',
      status: 'CARGO_RECEIVED',
      createdBy: superadminId,
    },
    select: { id: true },
  });
  madeShipments.push(shipment.id);

  // The approved schedule the advise header is prefilled from (§2.1, M14).
  const schedule = await owner.shipmentSchedule.create({
    data: {
      tenantId: src.tenantId,
      code: `SCHAD-${RUN}-${label}`,
      shipmentId: shipment.id,
      carrierId: src.carrierId,
      transitType: 'DIRECT',
      status: 'APPROVED',
      proposedBy: superadminId,
      decidedBy: superadminId,
      decidedAt: new Date(),
    },
    select: { id: true },
  });
  await owner.shipmentScheduleLeg.create({
    data: {
      tenantId: src.tenantId,
      scheduleId: schedule.id,
      legNo: 1,
      vesselId: vessel.id,
      voyageNo: `V-AD-${RUN}`,
      originPortId: src.polId,
      destinationPortId: src.podId,
      etd: new Date('2026-10-02T06:00:00Z'),
      eta: new Date('2026-10-28T06:00:00Z'),
    },
  });

  // Two POs, so the totals row has something to add up (sheet row 21).
  const receipt = await owner.cargoReceipt.create({
    data: {
      tenantId: src.tenantId,
      code: `CRAD-${RUN}-${label}`,
      seriesYear: 2026,
      shipmentId: shipment.id,
      receiptSeq: 9800 + madeShipments.length,
      receiveDate: new Date('2026-09-15'),
      status: 'CONFIRMED',
      confirmedAt: new Date(),
      receivedBy: superadminId,
      // Its own EFR: bookings sharing one are advised together (CR-005).
      efrNo: `EFR-${RUN}-${label}`,
    },
    select: { id: true },
  });

  for (const [poLabel, ctn] of [
    ['A', 12],
    ['B', 8],
  ] as const) {
    const po = await owner.shipmentPo.create({
      data: {
        tenantId: src.tenantId,
        shipmentId: shipment.id,
        poNo: `PO-${RUN}-${label}${poLabel}`,
      },
      select: { id: true },
    });
    const line = await owner.shipmentCargoLine.create({
      data: {
        tenantId: src.tenantId,
        shipmentId: shipment.id,
        shipmentPoId: po.id,
        itemCode: `IT-${poLabel}`,
        ctnQty: ctn,
        pcsQty: ctn * 10,
        grossWeightKg: String(ctn * 25),
        netWeightKg: String(ctn * 20),
        cartonLengthCm: '50',
        cartonWidthCm: '50',
        cartonHeightCm: '50',
      },
      select: { id: true },
    });
    await owner.cargoReceiptLine.create({
      data: {
        tenantId: src.tenantId,
        cargoReceiptId: receipt.id,
        shipmentCargoLineId: line.id,
        receivedCtnQty: ctn,
        lineStatus: 'ACCEPTED',
      },
    });
  }

  return { id: shipment.id, code };
}

/** The real thing: consolidate, load every line, finalise. */
async function finalisedClp(shipmentId: bigint, containerNo: string): Promise<bigint> {
  const made = await as(token)
    .post('/api/tenant/ops/clps/consolidate')
    .send({ shipmentIds: [shipmentId.toString()], containerSizeId: size20.toString() });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const clpId = BigInt(made.body.data.id as string);
  madeClps.push(clpId);

  const lines = await owner.shipmentCargoLine.findMany({
    where: { shipmentId, deletedAt: null },
    select: { id: true, ctnQty: true },
  });
  for (const line of lines) {
    const put = await as(token)
      .post(`/api/tenant/ops/clps/${clpId}/lines`)
      .send({ cargoLineId: line.id.toString(), ctnQty: line.ctnQty });
    expect(put.status, JSON.stringify(put.body)).toBe(201);
  }

  const done = await as(token).post(`/api/tenant/ops/clps/${clpId}/finalise`).send({
    containerNo,
    sealNo: `SL-AD-${RUN}`,
    loadDatetime: '2026-09-18T09:00:00.000Z',
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return clpId;
}

beforeAll(async () => {
  const any = await owner.shipment.findFirstOrThrow({
    where: { deletedAt: null },
    select: { tenantId: true },
  });
  tenantId = any.tenantId;
  slug = (
    await owner.tenant.findFirstOrThrow({ where: { id: tenantId }, select: { slug: true } })
  ).slug;
  superadminId = (
    await owner.user.findFirstOrThrow({
      where: { tenantId, isSuperadmin: true, isActive: true, deletedAt: null },
      select: { id: true },
    })
  ).id;
  staffId = (
    await owner.user.findFirstOrThrow({
      where: {
        tenantId,
        isSuperadmin: false,
        isActive: true,
        deletedAt: null,
        agentId: null,
        customerId: null,
        vendorId: null,
      },
      select: { id: true },
    })
  ).id;
  size20 = (
    await owner.containerSize.findFirstOrThrow({
      where: { code: '20STD', deletedAt: null },
      select: { id: true },
    })
  ).id;
  modeId = (
    await owner.mode.findFirstOrThrow({ where: { deletedAt: null }, select: { id: true } })
  ).id;

  token = await signAccessToken({
    sub: superadminId.toString(),
    tenantId: tenantId.toString(),
    isSuperadmin: true,
    permissions: [],
    tokenVersion: 0,
  });
});

afterAll(async () => {
  for (const id of madeShipments) {
    await owner.$executeRawUnsafe(`DELETE FROM bl_draft_container WHERE bl_draft_id IN
      (SELECT id FROM bl_draft WHERE shipment_id = ${id})`);
    await owner.$executeRawUnsafe(`DELETE FROM bl_draft WHERE shipment_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_advise_line WHERE advise_id IN
      (SELECT id FROM shipment_advise WHERE shipment_id = ${id})`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_advise_booking WHERE advise_id IN
      (SELECT id FROM shipment_advise WHERE shipment_id = ${id})`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_advise WHERE shipment_id = ${id}`);
  }
  for (const id of madeClps) {
    await owner.$executeRawUnsafe(`DELETE FROM clp_line WHERE clp_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM clp_booking WHERE clp_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM clp WHERE id = ${id}`);
  }
  for (const id of madeShipments) {
    await owner.$executeRawUnsafe(`DELETE FROM cargo_receipt_line WHERE cargo_receipt_id IN
      (SELECT id FROM cargo_receipt WHERE shipment_id = ${id})`);
    await owner.$executeRawUnsafe(`DELETE FROM cargo_receipt WHERE shipment_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_cargo_line WHERE shipment_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_po WHERE shipment_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_schedule_leg WHERE schedule_id IN
      (SELECT id FROM shipment_schedule WHERE shipment_id = ${id})`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment_schedule WHERE shipment_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM copy_document WHERE shipment_id = ${id}`);
    await owner.$executeRawUnsafe(`DELETE FROM shipment WHERE id = ${id}`);
  }
  for (const id of madeQuotations) {
    await owner.$executeRawUnsafe(`DELETE FROM quotation WHERE id = ${id}`);
  }
  await owner.$disconnect();
});

describe('the advise is built from what the operation actually did', () => {
  it('refuses to advise a booking with no finalised load plan', async () => {
    const bk = await booking('noplan');
    const pre = await as(token).get(`/api/tenant/documentation/bookings/${bk.id}/advise/prefill`);
    expect(pre.status).toBe(200);
    expect(pre.body.data.blockedReason).toMatch(/finalised container load plan/i);

    const made = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({ carrierId: '1', transitType: 'DIRECT', polId: '1', podId: '1' });
    expect(made.status).toBe(409);
    expect(JSON.stringify(made.body)).toMatch(/no finalised container load plan/i);
  });

  it('walks booking -> CLP -> advise -> BL draft', async () => {
    const bk = await booking('full');
    const containerNo = 'TCLU1234568';
    await finalisedClp(bk.id, containerNo);

    // --- 1. the prefill reads the approved schedule and the finalised plan
    const pre = await as(token).get(`/api/tenant/documentation/bookings/${bk.id}/advise/prefill`);
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    const draft = pre.body.data;
    expect(draft.blockedReason).toBeNull();
    expect(draft.voyageNo).toBe(`V-AD-${RUN}`);
    expect(draft.etd).toBe('2026-10-02T06:00:00.000Z');

    // Row 21 of the sheet: two POs, twenty cartons, from the CLP not the booking.
    expect(draft.totals.poCount).toBe(2);
    expect(draft.totals.ctnQty).toBe(20);
    expect(draft.lines).toHaveLength(2);

    // The three columns the client merges down the grid, each from its own
    // source: the receipt, the container plan, and the receipt again.
    for (const line of draft.lines) {
      expect(line.efrNo).toBe(`EFR-${RUN}-full`);
      expect(line.stuffingDate).toBe('2026-09-18');
      expect(line.cargoReceiptDate).toBe('2026-09-15');
      expect(line.containerNo).toBe(containerNo);
      // The container's seal and size lead the grid beside its number.
      expect(line.sealNo).toBe(`SL-AD-${RUN}`);
      expect(line.containerSize).toBe('20STD');
    }

    // --- 2. create it. The House BL number is allocated here (§3.3).
    const made = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({
        carrierId: draft.carrierId,
        transitType: draft.transitType,
        firstVesselId: draft.firstVesselId,
        voyageNo: draft.voyageNo,
        polId: draft.polId,
        podId: draft.podId,
        etd: draft.etd,
        eta: draft.eta,
        mblNo: 'MBL-999',
      });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const advise = made.body.data;
    expect(advise.code).toMatch(/^SA-\d{4}-\d{6}$/);
    // Q14 on the client's sheet: prefix + YY + MM + serial.
    expect(advise.houseBlNo).toMatch(/^[A-Z]{3}\d{4}\d{3,}$/);
    expect(advise.status).toBe('DRAFT');
    expect(advise.lines).toHaveLength(2);
    expect(advise.lines[0].sealNo).toBe(`SL-AD-${RUN}`);
    expect(advise.lines[0].containerSize).toBe('20STD');

    // A draft advise does not move the booking — nobody has seen it.
    expect(
      (
        await owner.shipment.findFirstOrThrow({
          where: { id: bk.id },
          select: { status: true },
        })
      ).status,
    ).toBe('CARGO_RECEIVED');

    // --- 3. a second advise on the same booking is refused
    const again = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({
        carrierId: draft.carrierId,
        transitType: 'DIRECT',
        polId: draft.polId,
        podId: draft.podId,
      });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toMatch(/already has/i);

    // --- 4. a BL draft cannot start before the advise has gone
    const early = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/bl-draft`)
      .send({
        shipperText: 'x',
        consigneeText: 'y',
        notifyText: 'z',
        preCarriageByModeId: modeId.toString(),
        placeOfReceipt: 'Dhaka',
        polId: draft.polId,
        podId: draft.podId,
      });
    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body)).toMatch(/no sent shipment advise/i);

    // --- 5. send it: the booking moves, and the document freezes
    const sent = await as(token)
      .post(`/api/tenant/documentation/shipment-advise/${advise.id}/send`)
      .send({ to: [{ email: 'ops@customer.test' }] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.data.status).toBe('SENT');
    expect(
      (
        await owner.shipment.findFirstOrThrow({
          where: { id: bk.id },
          select: { status: true },
        })
      ).status,
    ).toBe('ADVISED');

    const edit = await as(token)
      .patch(`/api/tenant/documentation/shipment-advise/${advise.id}`)
      .send({
        carrierId: draft.carrierId,
        transitType: 'INDIRECT',
        polId: draft.polId,
        podId: draft.podId,
      });
    expect(edit.status).toBe(409);
    expect(JSON.stringify(edit.body)).toMatch(/already gone to the customer/i);

    // --- 5b. the document, and what travelled with the letter
    const pdf = await as(token)
      .get(`/api/tenant/documentation/shipment-advise/${advise.id}/pdf`)
      .buffer(true)
      .parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      });
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/);
    const text = await extractPdfText(pdf.body as Buffer);
    expect(text).toContain(advise.houseBlNo);
    expect(text).toContain(bk.code);
    // Row 21: the totals line prints as the client draws it.
    expect(text).toContain('2 PO');
    // Each row carries its container, seal and size, and both bill numbers.
    expect(text).toContain(containerNo);
    expect(text).toContain(`SL-AD-${RUN}`);
    expect(text).toContain('20STD');
    expect(text).toContain('MBL-999');

    const stored = await owner.shipmentAdvise.findFirstOrThrow({
      where: { id: BigInt(advise.id as string) },
      select: { pdfFile: true },
    });
    expect(stored.pdfFile).not.toBeNull();

    const letter = await owner.emailLog.findFirstOrThrow({
      where: { relatedType: 'shipment_advise', relatedId: BigInt(advise.id as string) },
      select: { subject: true, attachments: true },
    });
    // B29, verbatim — the client's own subject line.
    expect(letter.subject).toBe(`Shipment Advise of Booking no : ${bk.code}`);
    const files = letter.attachments as unknown as { filename: string; storageKey: string }[];
    expect(files).toHaveLength(1);
    expect(files[0]?.filename).toBe(`${advise.code}.pdf`);
    expect(files[0]?.storageKey).toBe(stored.pdfFile);

    // --- 6. the BL draft now carries the advise's number and its containers
    const blPre = await as(token).get(
      `/api/tenant/documentation/bookings/${bk.id}/bl-draft/prefill`,
    );
    expect(blPre.status, JSON.stringify(blPre.body)).toBe(200);
    expect(blPre.body.data.blNo).toBe(advise.houseBlNo);
    expect(blPre.body.data.blockedReason).toBeNull();
    // §3.4: the parties are pulled from the booking and become the document's.
    expect(blPre.body.data.shipperText).toContain('Shafidi Exports');
    expect(blPre.body.data.consigneeText).toContain('Hamburg Import GmbH');
    expect(blPre.body.data.containers).toHaveLength(1);
    expect(blPre.body.data.containers[0].containerNo).toBe(containerNo);

    const bl = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/bl-draft`)
      .send({
        shipperText: blPre.body.data.shipperText,
        consigneeText: blPre.body.data.consigneeText,
        notifyText: blPre.body.data.consigneeText,
        // The prefill leaves this empty when the booking carries no mode; B34
        // is starred, so the form is where it gets chosen.
        preCarriageByModeId: modeId.toString(),
        placeOfReceipt: 'Dhaka CFS',
        polId: blPre.body.data.polId,
        podId: blPre.body.data.podId,
        originalBlCount: 3,
      });
    expect(bl.status, JSON.stringify(bl.body)).toBe(201);
    expect(bl.body.data.blNo).toBe(advise.houseBlNo);
    expect(bl.body.data.origin).toBe('STAFF');
    expect(bl.body.data.containers).toHaveLength(1);

    // --- 7. the advise cannot be cancelled out from under a live draft
    const pull = await as(token)
      .post(`/api/tenant/documentation/shipment-advise/${advise.id}/cancel`)
      .send({ reason: 'changed my mind' });
    expect(pull.status).toBe(409);
    expect(JSON.stringify(pull.body)).toMatch(/BL draft/i);

    // --- 8. approve, and the booking moves on
    const approved = await as(token)
      .post(`/api/tenant/documentation/bl-drafts/${bl.body.data.id}/approve`)
      .send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.data.status).toBe('APPROVED');
    expect(
      (
        await owner.shipment.findFirstOrThrow({
          where: { id: bk.id },
          select: { status: true },
        })
      ).status,
    ).toBe('BL_DRAFTED');

    const blPdf = await as(token)
      .get(`/api/tenant/documentation/bl-drafts/${bl.body.data.id}/pdf`)
      .buffer(true)
      .parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      });
    expect(blPdf.status).toBe(200);
    const blText = await extractPdfText(blPdf.body as Buffer);
    expect(blText).toContain(advise.houseBlNo);
    expect(blText).toContain(containerNo);
    // Approved now, so the DRAFT watermark is gone — a page that can be
    // mistaken for an original is the one way this document does damage.
    expect(blText).not.toContain('DRAFT');

    // An approved BL is the document, not a form.
    const late = await as(token)
      .patch(`/api/tenant/documentation/bl-drafts/${bl.body.data.id}`)
      .send({
        shipperText: 'changed',
        consigneeText: 'changed',
        notifyText: 'changed',
        preCarriageByModeId: modeId.toString(),
        placeOfReceipt: 'Dhaka CFS',
        polId: blPre.body.data.polId,
        podId: blPre.body.data.podId,
      });
    expect(late.status).toBe(409);
  });

  it('covers its own booking, and lets it go when cancelled (CR-005)', async () => {
    const bk = await booking('lead');
    await finalisedClp(bk.id, 'MSCU7654329');
    const pre = await as(token).get(`/api/tenant/documentation/bookings/${bk.id}/advise/prefill`);
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    const header = {
      carrierId: pre.body.data.carrierId,
      transitType: pre.body.data.transitType,
      polId: pre.body.data.polId,
      podId: pre.body.data.podId,
    };

    const first = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send(header);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const firstId = BigInt(first.body.data.id as string);

    // The booking an advise is made from is always one of the bookings it
    // covers, and every line of the grid is held to that booking.
    expect(
      await owner.shipmentAdviseBooking.findMany({
        where: { adviseId: firstId },
        select: { shipmentId: true, releasedAt: true },
      }),
    ).toEqual([{ shipmentId: bk.id, releasedAt: null }]);
    const lines = await owner.shipmentAdviseLine.findMany({
      where: { adviseId: firstId, deletedAt: null },
      select: { shipmentId: true },
    });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((l) => l.shipmentId === bk.id)).toBe(true);

    // Cancelling releases the booking — the database does it, so no cancel
    // path can forget — and the booking can be advised again.
    const cancelled = await as(token)
      .post(`/api/tenant/documentation/shipment-advise/${firstId}/cancel`)
      .send({ reason: 'Wrong vessel on the header' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const released = await owner.shipmentAdviseBooking.findFirstOrThrow({
      where: { adviseId: firstId },
      select: { releasedAt: true },
    });
    expect(released.releasedAt).not.toBeNull();

    const second = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send(header);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
  });
});

describe('Agent HBL no — inbound only (owner request, 2026-12-01)', () => {
  async function headerFor(id: bigint) {
    const pre = await as(token).get(`/api/tenant/documentation/bookings/${id}/advise/prefill`);
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    expect(pre.body.data.agentHblNo).toBeNull();
    return {
      carrierId: pre.body.data.carrierId,
      transitType: pre.body.data.transitType,
      polId: pre.body.data.polId,
      podId: pre.body.data.podId,
    };
  }

  it('is saved with an import’s advise and changed while it is a draft', async () => {
    const bk = await booking('import', 'INBOUND');
    await finalisedClp(bk.id, 'MSCU7654340');
    const header = await headerFor(bk.id);

    const made = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({ ...header, mblNo: 'SITC26SHCTG0101', agentHblNo: '  SHA-HBL-7781 ' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data).toMatchObject({ mblNo: 'SITC26SHCTG0101', agentHblNo: 'SHA-HBL-7781' });

    const changed = await as(token)
      .patch(`/api/tenant/documentation/shipment-advise/${made.body.data.id}`)
      .send({ ...header, agentHblNo: 'SHA-HBL-7782' });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.agentHblNo).toBe('SHA-HBL-7782');
  });

  it('is refused on an export, where the house bill is our own', async () => {
    const bk = await booking('export');
    await finalisedClp(bk.id, 'MSCU7654355');
    const header = await headerFor(bk.id);

    const refused = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({ ...header, agentHblNo: 'SHA-HBL-9' });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe('Agent HBL no is for inbound bookings only.');
    expect(await owner.shipmentAdvise.count({ where: { shipmentId: bk.id } })).toBe(0);

    // Blank is not a value, so the export's own form saves as before.
    const made = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({ ...header, agentHblNo: '' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.data.agentHblNo).toBeNull();
  });
});

describe("an import's BL: the agent's HBL, or Skip BL (owner request, 2026-12-01)", () => {
  const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');

  /** A booking advised and sent, with no Agent HBL typed yet. */
  async function sentAdvise(label: string, containerNo: string, movement: 'AS_SOURCE' | 'INBOUND') {
    const bk = await booking(label, movement);
    await finalisedClp(bk.id, containerNo);
    const pre = await as(token).get(`/api/tenant/documentation/bookings/${bk.id}/advise/prefill`);
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    const made = await as(token)
      .post(`/api/tenant/documentation/bookings/${bk.id}/advise`)
      .send({
        carrierId: pre.body.data.carrierId,
        transitType: pre.body.data.transitType,
        polId: pre.body.data.polId,
        podId: pre.body.data.podId,
      });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const sent = await as(token)
      .post(`/api/tenant/documentation/shipment-advise/${made.body.data.id}/send`)
      .send({ to: [{ email: 'ops@customer.test' }] });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return { ...bk, adviseId: made.body.data.id as string, houseBlNo: made.body.data.houseBlNo as string };
  }

  const statusOf = async (id: bigint) =>
    (await owner.shipment.findFirstOrThrow({ where: { id }, select: { status: true } })).status;

  async function blForm(id: bigint) {
    const pre = await as(token).get(`/api/tenant/documentation/bookings/${id}/bl-draft/prefill`);
    expect(pre.status, JSON.stringify(pre.body)).toBe(200);
    const body = {
      shipperText: 'Shams Al Modhee General Trading LLC',
      consigneeText: 'Sonali Bank PLC',
      notifyText: 'JF Popular Food and Agro Ltd',
      preCarriageByModeId: modeId.toString(),
      placeOfReceipt: 'Algeciras',
      polId: pre.body.data.polId,
      podId: pre.body.data.podId,
      originalBlCount: 3,
    };
    return { pre: pre.body.data, body };
  }

  const numbers = (adviseId: string, body: Record<string, unknown>) =>
    as(token).patch(`/api/tenant/documentation/shipment-advise/${adviseId}/bill-numbers`).send(body);

  it("drafts an import's BL under the agent's HBL, typed on the sent advise, and keeps it in step", async () => {
    const imp = await sentAdvise('imp-bl', 'MSCU7654376', 'INBOUND');

    // No Agent HBL yet: nothing to number the bill with.
    const first = await blForm(imp.id);
    expect(first.pre.blockedReason).toMatch(/Agent HBL no/);
    const early = await as(token).post(`/api/tenant/documentation/bookings/${imp.id}/bl-draft`).send(first.body);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('NO_AGENT_HBL');

    // Typed on the advise after it went out — no cancel and reissue.
    const typed = await numbers(imp.adviseId, { mblNo: '279336406', agentHblNo: 'EM1FC-30840' });
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);
    expect(typed.body.data).toMatchObject({ status: 'SENT', mblNo: '279336406', agentHblNo: 'EM1FC-30840' });

    const ready = await blForm(imp.id);
    expect(ready.pre).toMatchObject({ blNo: 'EM1FC-30840', blockedReason: null });
    const bl = await as(token).post(`/api/tenant/documentation/bookings/${imp.id}/bl-draft`).send(ready.body);
    expect(bl.status, JSON.stringify(bl.body)).toBe(201);
    expect(bl.body.data).toMatchObject({ blNo: 'EM1FC-30840', mblNo: '279336406' });
    expect(bl.body.data.blNo).not.toBe(imp.houseBlNo);

    // Corrected while the BL is a draft: the bill follows the advise.
    const fixed = await numbers(imp.adviseId, { mblNo: '279336406', agentHblNo: 'EM1FC-30841' });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    const live = await as(token).get(`/api/tenant/documentation/bookings/${imp.id}/bl-draft`);
    expect(live.body.data.blNo).toBe('EM1FC-30841');
    // Never cleared from under the draft that carries it.
    const cleared = await numbers(imp.adviseId, { mblNo: '279336406', agentHblNo: null });
    expect(cleared.status).toBe(409);

    // Once approved, the numbers are the document's.
    const approved = await as(token).post(`/api/tenant/documentation/bl-drafts/${bl.body.data.id}/approve`).send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const late = await numbers(imp.adviseId, { mblNo: '279336499', agentHblNo: 'EM1FC-30841' });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('BL_DRAFT_SETTLED');
  });

  it("skips an import's BL with the agent's BL uploaded, and cancels the skip", async () => {
    const imp = await sentAdvise('imp-skip', 'MSCU7654381', 'INBOUND');
    const skipUrl = `/api/tenant/documentation/bookings/${imp.id}/bl-skip`;

    // The upload is required: nothing on file, no skip.
    const bare = await as(token).post(skipUrl).send({});
    expect(bare.status).toBe(400);
    expect(await statusOf(imp.id)).toBe('ADVISED');

    const skipped = await as(token)
      .post(skipUrl)
      .attach('file', PDF, { filename: 'agent-bl.pdf', contentType: 'application/pdf' });
    expect(skipped.status, JSON.stringify(skipped.body)).toBe(201);
    expect(skipped.body.data.houseBl.fileName).toContain('agent-bl');
    expect(await statusOf(imp.id)).toBe('BL_SKIPPED');
    // Kept as Copy Doc Upload's House BL.
    expect(await owner.copyDocument.count({ where: { shipmentId: imp.id, kind: 'HOUSE_BL', deletedAt: null } })).toBe(1);
    const file = await as(token).get(`${skipUrl}/file`);
    expect(file.status).toBe(200);

    // Skipped: no BL is drafted, and the advise cannot be pulled from under it.
    const form = await blForm(imp.id);
    expect(form.pre.blockedReason).toMatch(/skipped/);
    const draft = await as(token).post(`/api/tenant/documentation/bookings/${imp.id}/bl-draft`).send(form.body);
    expect(draft.status).toBe(409);
    expect(draft.body.error.code).toBe('BL_SKIPPED');
    const pull = await as(token)
      .post(`/api/tenant/documentation/shipment-advise/${imp.adviseId}/cancel`)
      .send({ reason: 'Wrong vessel' });
    expect(pull.status).toBe(409);
    expect(pull.body.error.code).toBe('BL_SKIPPED');

    // Cancelling the skip goes back to the advise; the agent's BL stays on file.
    const undo = await as(token).post(`${skipUrl}/cancel`).send({});
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect(await statusOf(imp.id)).toBe('ADVISED');
    expect(undo.body.data.houseBl).not.toBeNull();

    // Skipping again needs no second upload: the agent's BL is on file.
    const again = await as(token).post(skipUrl).send({});
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(await statusOf(imp.id)).toBe('BL_SKIPPED');
  });

  it("refuses both on an export, whose BL and HBL are ours", async () => {
    const exp = await sentAdvise('exp-skip', 'MSCU7654397', 'AS_SOURCE');

    const skip = await as(token)
      .post(`/api/tenant/documentation/bookings/${exp.id}/bl-skip`)
      .attach('file', PDF, { filename: 'bl.pdf', contentType: 'application/pdf' });
    expect(skip.status).toBe(409);
    expect(skip.body.error.code).toBe('NOT_INBOUND');
    expect(await statusOf(exp.id)).toBe('ADVISED');

    const agent = await numbers(exp.adviseId, { agentHblNo: 'X-1' });
    expect(agent.status).toBe(400);
    // The carrier's MBL is still typed after sending, on an export too.
    const mbl = await numbers(exp.adviseId, { mblNo: 'SITC26CTG0101' });
    expect(mbl.status, JSON.stringify(mbl.body)).toBe(200);
    expect(mbl.body.data.mblNo).toBe('SITC26CTG0101');
  });
});

describe('the permission boundary', () => {
  it('refuses to send for a user who may only edit', async () => {
    const weak = await signAccessToken({
      sub: staffId.toString(),
      tenantId: tenantId.toString(),
      isSuperadmin: false,
      tokenVersion: 0,
      permissions: [
        'DOCUMENTATION.SHIPMENT_ADVISE.VIEW',
        'DOCUMENTATION.SHIPMENT_ADVISE.CREATE',
        'DOCUMENTATION.SHIPMENT_ADVISE.EDIT',
        // deliberately NOT SEND
      ],
    });
    const res = await as(weak)
      .post('/api/tenant/documentation/shipment-advise/1/send')
      .send({ to: [{ email: 'x@y.test' }] });
    expect(res.status).toBe(403);
  });

  it('refuses a customer session on a staff router', async () => {
    const customer = await owner.customer.findFirstOrThrow({
      where: { tenantId, deletedAt: null },
      select: { id: true },
    });
    /*
     * CR-004: the kind check sits above the permission check, so a role with
     * every documentation permission ticked onto it still opens nothing here.
     * The claim has to match a real customer-linked user, which no fixture
     * creates — so this asserts the refusal, whichever of the two fires.
     */
    const token = await signAccessToken({
      sub: superadminId.toString(),
      tenantId: tenantId.toString(),
      isSuperadmin: true,
      permissions: [],
      tokenVersion: 0,
      customerId: customer.id.toString(),
    });
    const res = await as(token).get('/api/tenant/documentation/bookings/1/advise');
    expect([401, 403]).toContain(res.status);
  });
});
