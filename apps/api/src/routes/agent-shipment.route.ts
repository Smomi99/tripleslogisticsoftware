import { Router } from 'express';

import {
  AGENT_PRINTABLE_DRAFT,
  type AgentBillRow,
  type ApiSuccess,
  type PortalAdviseRow,
  type PortalCargoReceiptRow,
  type PortalShipmentRow,
  type PortalShippingOrderRow,
} from '@ff/shared';

import { loadBlDraftById } from '../lib/bl-draft-view';
import { HttpError } from '../lib/http-error';
import { parseId } from '../lib/request';
import { type TenantDb, withAgent, withTenant } from '../lib/tenant-client';
import { type AuthContext, authenticateAgent } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';
import { blDraftDocument } from './bl-draft.route';
import { approvedBill, blPrintDocument } from './bl-print.route';
import { adviseDocument, loadById as loadAdviseById } from './shipment-advise.route';
import { shippingOrderDocument } from './shipping-order.route';

/**
 * Nominated Shipments — a nominee agent's own panel (owner, 2026-12-23).
 *
 * An inquiry that ticks "Nominated by an agent" names one agent, and every
 * booking made from it is that agent's to follow: Booking, Shipping Order,
 * Cargo Receipt, Shipment Advise and BL, the same rows the customer portal
 * shows the customer. The shipment only, by the owner's choice: never the
 * quotation or the invoice (what the customer is charged), and nothing to act
 * on — approving the vessel and writing the BL draft stay with the customer.
 *
 * Held shut the way the customer portal is (customer-portal.route.ts):
 *
 *   1. `authenticateAgent`, which refuses any session that is not an agent's;
 *   2. AGENT.SHIPMENT, which no staff or customer role should hold;
 *   3. RLS: `withAgent` declares the session, and the `agent_nominee_read`
 *      policies of migration 20261223100000 open only the bookings whose
 *      inquiry names this agent.
 *
 * Every list reads an `agent_*_v` view, which names the columns an agent may
 * see. Nothing here writes.
 */
export const agentShipmentRouter: Router = Router();

agentShipmentRouter.use(authenticateAgent);

const VIEW = 'AGENT.SHIPMENT.VIEW';
const PRINT = 'AGENT.SHIPMENT.EXPORT_PDF';

/** Years of one agent's nominations. */
const LIST_CAP = 200;

const day = (d: Date | null): string | null => (d === null ? null : d.toISOString().slice(0, 10));
const stamp = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const dec = (d: { toString(): string } | null): string | null => (d === null ? null : d.toString());

/** Runs one read in the signed-in agent's own session. */
function asAgent<T>(
  auth: AuthContext,
  fn: (db: TenantDb) => Promise<T>,
): Promise<T> {
  if (auth.agentId === null) throw HttpError.forbidden('This area is for agent accounts.');
  return withAgent(auth.tenantId, auth.agentId, fn);
}

function sendList<T>(res: { json: (body: ApiSuccess<T[]>) => void }, data: T[]): void {
  res.json({ success: true, data });
}

/**
 * Prints a document the agent has just been shown to be nominee on.
 *
 * Two sessions, as `printOwned` in the customer portal: the agent's proves the
 * row through its `agent_*_v` view (RLS and the view's state gate decide), and
 * only then a forwarder session renders it with the renderer staff use, since
 * the letterhead, carrier and vessel it reads are closed to an agent. The
 * forwarder session receives nothing but the id the first one proved.
 */
async function printOwned<T>(
  auth: AuthContext,
  own: (db: TenantDb) => Promise<T | undefined>,
  notFound: string,
  render: (db: TenantDb, owned: T) => Promise<{ pdf: Buffer; filename: string }>,
): Promise<{ pdf: Buffer; filename: string }> {
  const owned = await asAgent(auth, own);
  if (owned === undefined) throw HttpError.notFound(notFound);
  return withTenant(auth.tenantId, (db) => render(db, owned));
}

function sendPdf(
  res: { setHeader: (k: string, v: string) => unknown; send: (b: Buffer) => unknown },
  doc: { pdf: Buffer; filename: string },
): void {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${doc.filename}"`);
  res.send(doc.pdf);
}

// ------------------------------------------------------------------ Booking

agentShipmentRouter.get('/shipments', requirePermission(VIEW), async (req, res) => {
  const data = await asAgent(req.auth!, async (db) => {
    const rows = await db.$queryRaw<
      {
        id: bigint;
        code: string;
        shipment_type: PortalShipmentRow['shipmentType'];
        status: PortalShipmentRow['status'];
        exporter_name: string | null;
        importer_name: string | null;
        pol_name: string | null;
        pod_name: string | null;
        etd: Date | null;
        eta: Date | null;
      }[]
    >`
      SELECT v.id, v.code, v.shipment_type::text AS shipment_type, v.status::text AS status,
             v.exporter_name, v.importer_name,
             pol.name AS pol_name, pod.name AS pod_name,
             v.etd, v.eta
        FROM agent_shipment_v v
        LEFT JOIN port pol ON pol.id = v.pol_id
        LEFT JOIN port pod ON pod.id = v.pod_id
       ORDER BY v.id DESC
       LIMIT ${LIST_CAP}
    `;
    return rows.map(
      (row): PortalShipmentRow => ({
        id: row.id.toString(),
        code: row.code,
        shipmentType: row.shipment_type,
        status: row.status,
        exporterName: row.exporter_name,
        importerName: row.importer_name,
        polName: row.pol_name ?? '—',
        podName: row.pod_name ?? '—',
        etd: day(row.etd),
        eta: day(row.eta),
      }),
    );
  });
  sendList(res, data);
});

// ----------------------------------------------------------- Shipping Order

agentShipmentRouter.get('/shipping-orders', requirePermission(VIEW), async (req, res) => {
  const data = await asAgent(req.auth!, async (db) => {
    const rows = await db.$queryRaw<
      {
        id: bigint;
        code: string;
        booking_code: string;
        shipment_type: PortalShippingOrderRow['shipmentType'];
        pol_name: string | null;
        pod_name: string | null;
        issue_date: Date | null;
        first_vessel_name: string | null;
        first_flight_no: string | null;
        cut_off: Date | null;
        etd: Date | null;
        eta: Date | null;
        warehouse_cfs: string | null;
        status: PortalShippingOrderRow['status'];
      }[]
    >`
      SELECT v.id, v.code, v.booking_code, v.shipment_type::text AS shipment_type,
             pol.name AS pol_name, pod.name AS pod_name,
             v.issue_date, v.first_vessel_name, v.first_flight_no,
             v.cut_off, v.etd, v.eta, v.warehouse_cfs, v.status::text AS status
        FROM agent_shipping_order_v v
        LEFT JOIN port pol ON pol.id = v.pol_id
        LEFT JOIN port pod ON pod.id = v.pod_id
       ORDER BY v.id DESC
       LIMIT ${LIST_CAP}
    `;
    return rows.map(
      (r): PortalShippingOrderRow => ({
        id: r.id.toString(),
        code: r.code,
        bookingCode: r.booking_code,
        shipmentType: r.shipment_type,
        polName: r.pol_name ?? '—',
        podName: r.pod_name ?? '—',
        issueDate: day(r.issue_date),
        vesselOrFlight: r.shipment_type === 'AIR' ? r.first_flight_no : r.first_vessel_name,
        cutOff: stamp(r.cut_off),
        etd: stamp(r.etd),
        eta: stamp(r.eta),
        warehouseCfs: r.warehouse_cfs,
        status: r.status,
      }),
    );
  });
  sendList(res, data);
});

/** An issued order only: a cancelled one was replaced and is not to be used. */
agentShipmentRouter.get('/shipping-orders/:id/pdf', requirePermission(PRINT), async (req, res) => {
  const id = parseId(req.params.id, 'shipping order');
  const doc = await printOwned(
    req.auth!,
    async (db) =>
      (
        await db.$queryRaw<{ id: bigint; shipment_id: bigint }[]>`
          SELECT id, shipment_id FROM agent_shipping_order_v
           WHERE id = ${id} AND status = 'ISSUED'`
      )[0],
    'Shipping order not found.',
    (db, owned) => shippingOrderDocument(db, req.auth!.tenantId, owned.shipment_id, owned.id),
  );
  sendPdf(res, doc);
});

// ------------------------------------------------------------ Cargo Receipt

agentShipmentRouter.get('/cargo-receipts', requirePermission(VIEW), async (req, res) => {
  const data = await asAgent(req.auth!, async (db) => {
    const rows = await db.$queryRaw<
      {
        id: bigint;
        code: string;
        booking_code: string;
        shipment_type: PortalCargoReceiptRow['shipmentType'];
        receipt_seq: number;
        receive_date: Date;
        ctn_qty: number;
        pcs_qty: number | null;
        gross_weight_kg: { toString(): string } | null;
        volume_cbm: { toString(): string } | null;
      }[]
    >`
      SELECT v.id, v.code, v.booking_code, v.shipment_type::text AS shipment_type,
             v.receipt_seq, v.receive_date, v.ctn_qty, v.pcs_qty,
             v.gross_weight_kg, v.volume_cbm
        FROM agent_cargo_receipt_v v
       ORDER BY v.receive_date DESC, v.id DESC
       LIMIT ${LIST_CAP}
    `;
    return rows.map(
      (r): PortalCargoReceiptRow => ({
        id: r.id.toString(),
        code: r.code,
        bookingCode: r.booking_code,
        shipmentType: r.shipment_type,
        receiptSeq: r.receipt_seq,
        receiveDate: day(r.receive_date) ?? '',
        ctnQty: r.ctn_qty,
        pcsQty: r.pcs_qty,
        grossWeightKg: dec(r.gross_weight_kg),
        volumeCbm: dec(r.volume_cbm),
      }),
    );
  });
  sendList(res, data);
});

// ---------------------------------------------------------- Shipment Advise

agentShipmentRouter.get('/advises', requirePermission(VIEW), async (req, res) => {
  const data = await asAgent(req.auth!, async (db) => {
    const rows = await db.$queryRaw<
      {
        id: bigint;
        code: string;
        shipment_type: PortalAdviseRow['shipmentType'];
        booking_codes: string | null;
        pol_name: string | null;
        pod_name: string | null;
        etd: Date | null;
        eta: Date | null;
        house_bl_no: string;
        mbl_no: string | null;
        status: PortalAdviseRow['status'];
        sent_at: Date | null;
      }[]
    >`
      SELECT v.id, v.code, v.shipment_type::text AS shipment_type, v.booking_codes,
             pol.name AS pol_name, pod.name AS pod_name,
             v.etd, v.eta, v.house_bl_no, v.mbl_no, v.status::text AS status, v.sent_at
        FROM agent_advise_v v
        LEFT JOIN port pol ON pol.id = v.pol_id
        LEFT JOIN port pod ON pod.id = v.pod_id
       ORDER BY v.sent_at DESC, v.id DESC
       LIMIT ${LIST_CAP}
    `;
    return rows.map(
      (r): PortalAdviseRow => ({
        id: r.id.toString(),
        code: r.code,
        shipmentType: r.shipment_type,
        bookingCodes: r.booking_codes ?? '—',
        polName: r.pol_name ?? '—',
        podName: r.pod_name ?? '—',
        etd: stamp(r.etd),
        eta: stamp(r.eta),
        houseBlNo: r.house_bl_no,
        mblNo: r.mbl_no,
        status: r.status,
        sentAt: stamp(r.sent_at),
      }),
    );
  });
  sendList(res, data);
});

/** The advise as sent. A cancelled one is void and does not print. */
agentShipmentRouter.get('/advises/:id/pdf', requirePermission(PRINT), async (req, res) => {
  const id = parseId(req.params.id, 'advise');
  const doc = await printOwned(
    req.auth!,
    async (db) =>
      (
        await db.$queryRaw<{ id: bigint }[]>`
          SELECT id FROM agent_advise_v WHERE id = ${id} AND status = 'SENT'`
      )[0]?.id,
    'Shipment advise not found.',
    async (db, owned) => adviseDocument(db, req.auth!.tenantId, await loadAdviseById(db, owned)),
  );
  sendPdf(res, doc);
});

// ----------------------------------------------------------------------- BL

agentShipmentRouter.get('/bills', requirePermission(VIEW), async (req, res) => {
  const data = await asAgent(req.auth!, async (db) => {
    const rows = await db.$queryRaw<
      {
        id: bigint;
        shipment_id: bigint;
        shipment_type: AgentBillRow['shipmentType'];
        bl_no: string;
        booking_codes: string | null;
        pol_name: string | null;
        pod_name: string | null;
        draft_id: bigint | null;
        draft_status: AgentBillRow['draftStatus'];
        issued_at: Date | null;
      }[]
    >`
      SELECT v.id, v.shipment_id, v.shipment_type::text AS shipment_type, v.bl_no,
             v.booking_codes, pol.name AS pol_name, pod.name AS pod_name,
             v.draft_id, v.draft_status::text AS draft_status, v.issued_at
        FROM agent_bill_v v
        LEFT JOIN port pol ON pol.id = v.pol_id
        LEFT JOIN port pod ON pod.id = v.pod_id
       ORDER BY v.id DESC
       LIMIT ${LIST_CAP}
    `;
    return rows.map(
      (r): AgentBillRow => ({
        id: r.id.toString(),
        shipmentId: r.shipment_id.toString(),
        shipmentType: r.shipment_type,
        blNo: r.bl_no,
        bookingCodes: r.booking_codes ?? '—',
        polName: r.pol_name ?? '—',
        podName: r.pod_name ?? '—',
        draftId: r.draft_id?.toString() ?? null,
        draftStatus: r.draft_status,
        issuedAt: stamp(r.issued_at),
      }),
    );
  });
  sendList(res, data);
});

/**
 * A copy of the issued bill, keyed by its advise. Always the COPY: an original
 * BL is a document of title and its printing stays with the forwarder (§13).
 */
agentShipmentRouter.get('/bills/:id/pdf', requirePermission(PRINT), async (req, res) => {
  const id = parseId(req.params.id, 'bill');
  const doc = await printOwned(
    req.auth!,
    async (db) =>
      (
        await db.$queryRaw<{ shipment_id: bigint }[]>`
          SELECT shipment_id FROM agent_bill_v WHERE id = ${id} AND issued_at IS NOT NULL`
      )[0]?.shipment_id,
    'Bill not found, or not issued yet.',
    async (db, shipmentId) =>
      blPrintDocument(db, req.auth!.tenantId, await approvedBill(db, shipmentId), 'COPY'),
  );
  sendPdf(res, doc);
});

/**
 * The BL draft, keyed by its advise, once somebody has finished writing it
 * (SUBMITTED or later). A draft still being written is nobody's statement yet.
 */
agentShipmentRouter.get('/bills/:id/draft-pdf', requirePermission(PRINT), async (req, res) => {
  const id = parseId(req.params.id, 'bill');
  const doc = await printOwned(
    req.auth!,
    async (db) => {
      const row = (
        await db.$queryRaw<{ draft_id: bigint | null; draft_status: string | null }[]>`
          SELECT draft_id, draft_status::text AS draft_status FROM agent_bill_v WHERE id = ${id}`
      )[0];
      return row?.draft_id != null &&
        (AGENT_PRINTABLE_DRAFT as readonly string[]).includes(row.draft_status ?? '')
        ? row.draft_id
        : undefined;
    },
    'BL draft not found, or not ready yet.',
    async (db, draftId) => blDraftDocument(db, req.auth!.tenantId, await loadBlDraftById(db, draftId)),
  );
  sendPdf(res, doc);
});
