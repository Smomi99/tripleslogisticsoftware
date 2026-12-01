import { type RequestHandler, Router } from 'express';

import {
  type ApiSuccess,
  BL_DRAFT_STATUS_LABEL,
  billTerms,
  buildMeta,
  SHIPMENT_WORKLISTS,
  type ShipmentStatus,
  type ShipmentType,
  type ShipmentWorklistId,
  type ShipmentWorklistRow,
  shipmentWorklistQuerySchema,
  worklistStatuses,
  worklistView,
} from '@ff/shared';

import { Prisma } from '../generated/prisma/client';
import { efrGroupTags, LIVE_ADVISE, LIVE_MEMBERSHIP, sharedEfrNotes } from '../lib/advise-group';
import { efrsOfBookings } from '../lib/clp-efr';
import { HttpError } from '../lib/http-error';
import { renderRequiredContainer } from '../lib/render-volumes';
import { tenantDayOf } from '../lib/tenant-day';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { authenticate } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';

/**
 * The three direct list screens — client decision, 2026-09-03.
 *
 * Approval, Shipping Order and Cargo Receipt were reachable only as tabs on a
 * booking, which meant an operator had to already know which booking they
 * wanted before the product would tell them anything. These answer the
 * question they actually start the day with: what is waiting on me?
 *
 * Every row is a BOOKING, not a new record. The worklist is the booking list
 * narrowed to the states where this stage is the next thing that happens, and
 * §5.1's status machine decides which those are — so a worklist cannot drift
 * from the tab it leads to.
 *
 * Three endpoints rather than one with a parameter, because each carries a
 * different §7 permission and a permission is not something to pass in a query
 * string. The work behind them is one function.
 */

export const shipmentWorklistRouter: Router = Router();
export const opsWorklistRouter: Router = Router();
export const docWorklistRouter: Router = Router();

shipmentWorklistRouter.use(authenticate);
opsWorklistRouter.use(authenticate);
docWorklistRouter.use(authenticate);

function dateOut(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

/** Plural that reads like English rather than like a template. */
function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * CR-005: the other bookings on the same advise, so a row says its document is
 * shared — "…, with BKG-2" — or nothing when the booking has it to itself.
 */
function sharedWith(
  shipmentId: bigint,
  bookings: { shipmentId: bigint; shipment: { code: string } }[],
): string {
  const others = bookings
    .filter((b) => b.shipmentId !== shipmentId)
    .map((b) => b.shipment.code)
    .sort();
  return others.length === 0 ? '' : `, with ${others.join(', ')}`;
}

/**
 * What this worklist needs to say about each booking, beyond its status.
 *
 * One aggregate query per page rather than one per row: a worklist is read
 * every few minutes by every operator on the floor, and N+1 on a
 * twenty-five-row page is twenty-five round trips to say one sentence each.
 */
async function detailsFor(
  db: TenantDb,
  tenantId: bigint,
  worklist: ShipmentWorklistId,
  rows: { id: bigint; shipmentType: ShipmentType }[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rows.length === 0) return out;
  const ids = rows.map((r) => r.id);
  const typeOf = new Map(rows.map((r) => [r.id.toString(), r.shipmentType]));
  /** HBL / MBL on sea, HAWB / MAWB on air (§14). */
  const termsOf = (id: bigint | string) => billTerms(typeOf.get(id.toString()) ?? 'SEA');

  if (worklist === 'APPROVAL') {
    // §5.3: the decision is per PO, so the count IS the state of play.
    const grouped = await db.shipmentPo.groupBy({
      by: ['shipmentId', 'approvalStatus'],
      where: { shipmentId: { in: ids }, deletedAt: null },
      _count: { _all: true },
    });
    const tally = new Map<string, { pending: number; approved: number; rejected: number }>();
    for (const row of grouped) {
      const key = row.shipmentId.toString();
      const seen = tally.get(key) ?? { pending: 0, approved: 0, rejected: 0 };
      if (row.approvalStatus === 'APPROVED') seen.approved += row._count._all;
      else if (row.approvalStatus === 'REJECTED') seen.rejected += row._count._all;
      else seen.pending += row._count._all;
      tally.set(key, seen);
    }
    for (const [id, t] of tally) {
      const total = t.pending + t.approved + t.rejected;
      if (t.pending === total) out.set(id, `${count(total, 'PO')} awaiting a decision`);
      else if (t.pending > 0) out.set(id, `${t.approved} approved, ${count(t.pending, 'PO')} still pending`);
      else if (t.rejected === 0) out.set(id, `All ${count(total, 'PO')} approved`);
      else out.set(id, `${t.approved} of ${count(total, 'PO')} approved`);
    }
    return out;
  }

  if (worklist === 'SHIPPING_ORDER') {
    const [orders, pos] = await Promise.all([
      db.shippingOrder.findMany({
        where: { shipmentId: { in: ids }, deletedAt: null, status: { in: ['ISSUED', 'SKIPPED'] } },
        orderBy: { id: 'desc' },
        select: { shipmentId: true, code: true, status: true, issueDate: true },
      }),
      db.shipmentPo.groupBy({
        by: ['shipmentId'],
        where: { shipmentId: { in: ids }, deletedAt: null, approvalStatus: 'APPROVED' },
        _count: { _all: true },
      }),
    ]);
    for (const order of orders) {
      const key = order.shipmentId.toString();
      // Newest first, so the first one seen for a booking is the live one.
      if (out.has(key)) continue;
      out.set(
        key,
        order.status === 'SKIPPED'
          ? 'Skipped — inbound shipment, no order needed'
          : `${order.code} issued ${dateOut(order.issueDate) ?? ''}`.trim(),
      );
    }
    for (const po of pos) {
      const key = po.shipmentId.toString();
      if (out.has(key)) continue;
      out.set(key, `${count(po._count._all, 'approved PO')} ready to instruct`);
    }
    return out;
  }

  if (worklist === 'SHIPMENT_ADVISE') {
    /*
     * MODULE_DOCUMENTATION §5 rule 1: a sea advise needs a finalised CLP,
     * because that is where the PO grid, the stuffing date and the container
     * come from. So the detail column answers the operator's real question —
     * is this one ready to advise, or still waiting on the warehouse?
     *
     * CR-005: an advise may cover several bookings of one EFR, so a booking
     * finds its advise through shipment_advise_booking and says who it shares
     * it with.
     */
    const [memberships, plans] = await Promise.all([
      db.shipmentAdviseBooking.findMany({
        where: { shipmentId: { in: ids }, ...LIVE_MEMBERSHIP, advise: LIVE_ADVISE },
        select: {
          shipmentId: true,
          advise: {
            select: {
              code: true,
              status: true,
              houseBlNo: true,
              sentAt: true,
              bookings: { where: LIVE_MEMBERSHIP, select: { shipmentId: true, shipment: { select: { code: true } } } },
            },
          },
        },
      }),
      /*
        Through clp_booking, not clp.shipment_id: a consolidated box leaves
        that column empty (CR-002) and lists its bookings in clp_booking, so
        reading the column called every booking in a shared LCL box unplanned.
      */
      db.clp.findMany({
        where: {
          deletedAt: null,
          status: 'FINAL',
          bookings: { some: { shipmentId: { in: ids }, deletedAt: null } },
        },
        orderBy: { id: 'asc' },
        select: {
          code: true,
          loadDatetime: true,
          bookings: { where: { shipmentId: { in: ids }, deletedAt: null }, select: { shipmentId: true } },
        },
      }),
    ]);

    for (const { shipmentId, advise } of memberships) {
      const key = shipmentId.toString();
      if (out.has(key)) continue;
      const shared = sharedWith(shipmentId, advise.bookings);
      const house = termsOf(shipmentId).houseShort;
      out.set(
        key,
        advise.status === 'SENT'
          ? `${advise.code} sent ${dateOut(advise.sentAt) ?? ''} — ${house} ${advise.houseBlNo}`.trim() + shared
          : `${advise.code} drafted — ${house} ${advise.houseBlNo}, not sent${shared}`,
      );
    }

    const planned = new Map<string, { codes: string[]; stuffed: Date | null }>();
    for (const plan of plans) {
      for (const { shipmentId } of plan.bookings) {
        const key = shipmentId.toString();
        const seen = planned.get(key) ?? { codes: [], stuffed: null };
        seen.codes.push(plan.code);
        if (plan.loadDatetime !== null && (seen.stuffed === null || plan.loadDatetime > seen.stuffed)) {
          seen.stuffed = plan.loadDatetime;
        }
        planned.set(key, seen);
      }
    }

    // CR-005: not advised yet, but sharing an EFR — say so before anyone
    // opens it, because the advise will be one for all of them.
    const notAdvised = ids.filter((id) => !out.has(id.toString()));
    const notes = await sharedEfrNotes(db, notAdvised);
    const withNote = (key: string, text: string): string => {
      const note = notes.get(key);
      return note === undefined ? text : `${text} · ${note}`;
    };

    for (const [key, seen] of planned) {
      if (out.has(key)) continue;
      const stuffed = dateOut(seen.stuffed);
      out.set(
        key,
        withNote(
          key,
          `${count(seen.codes.length, 'container')} planned${stuffed === null ? '' : `, stuffed ${stuffed}`}`,
        ),
      );
    }
    /*
     * Air has no load plan to wait for (Menu I23, "No need CLP for Air
     * Shipment"): its advise is built from the confirmed receipts, so what an
     * air row says is how much of the cargo those receipts hold.
     */
    const airIds = ids.filter((id) => typeOf.get(id.toString()) === 'AIR' && !out.has(id.toString()));
    const airCartons = new Map<string, number>();
    if (airIds.length > 0) {
      const received = await db.cargoReceiptLine.findMany({
        where: {
          deletedAt: null,
          lineStatus: 'ACCEPTED',
          receipt: { shipmentId: { in: airIds }, deletedAt: null, status: 'CONFIRMED' },
        },
        select: { receivedCtnQty: true, receipt: { select: { shipmentId: true } } },
      });
      for (const line of received) {
        const key = line.receipt.shipmentId.toString();
        airCartons.set(key, (airCartons.get(key) ?? 0) + line.receivedCtnQty);
      }
    }

    for (const id of ids) {
      const key = id.toString();
      if (out.has(key)) continue;
      if (typeOf.get(key) === 'AIR') {
        const ctn = airCartons.get(key) ?? 0;
        out.set(
          key,
          withNote(
            key,
            ctn === 0
              ? 'No confirmed cargo receipt yet — the air advise is built from one.'
              : `${count(ctn, 'CTN', 'CTN')} received — air needs no load plan, ready to advise`,
          ),
        );
        continue;
      }
      out.set(key, withNote(key, 'No finalised load plan yet — the advise pulls its PO grid from one.'));
    }
    return out;
  }

  if (worklist === 'BL_DRAFT') {
    // CR-005: one bill per advise, reached from every booking on it.
    const memberships = await db.shipmentAdviseBooking.findMany({
      where: { shipmentId: { in: ids }, ...LIVE_MEMBERSHIP, advise: { deletedAt: null, status: 'SENT' } },
      select: {
        shipmentId: true,
        adviseId: true,
        advise: {
          select: {
            houseBlNo: true,
            mblNo: true,
            // An import's bill is the agent's (owner, 2026-12-01).
            agentHblNo: true,
            bookings: { where: LIVE_MEMBERSHIP, select: { shipmentId: true, shipment: { select: { code: true } } } },
          },
        },
      },
    });
    const skipped = new Set(
      (await db.shipment.findMany({ where: { id: { in: ids }, status: 'BL_SKIPPED' }, select: { id: true } })).map((r) =>
        r.id.toString(),
      ),
    );
    const drafts = await db.blDraft.findMany({
      where: {
        adviseId: { in: memberships.map((m) => m.adviseId) },
        deletedAt: null,
        status: { not: 'CANCELLED' },
      },
      orderBy: { id: 'desc' },
      select: {
        adviseId: true,
        code: true,
        status: true,
        origin: true,
        blNo: true,
        issuedAt: true,
      },
    });

    for (const m of memberships) {
      const key = m.shipmentId.toString();
      if (out.has(key)) continue;
      const shared = sharedWith(m.shipmentId, m.advise.bookings);
      const draft = drafts.find((d) => d.adviseId === m.adviseId);
      const t = termsOf(m.shipmentId);
      const house = t.houseShort;
      if (draft === undefined) {
        // Only an import's advise holds an Agent HBL, and its bill carries that number.
        const houseNo = m.advise.agentHblNo?.trim() || m.advise.houseBlNo;
        const bills = `${house} ${houseNo}${m.advise.mblNo === null ? '' : `, ${t.master} ${m.advise.mblNo}`}`;
        out.set(
          key,
          skipped.has(key)
            ? `${bills} — skipped, the agent's ${t.short} is on file${shared}`
            : `${bills} — no draft yet${shared}`,
        );
        continue;
      }
      /*
       * §2.4: a draft the customer submitted is the one somebody has to act
       * on, and saying who wrote it is the difference between the two sheets.
       *
       * The status label already names them on a submitted draft ("Submitted
       * by customer"), so repeating the origin there reads as a stutter.
       */
      // Once BL Print has issued it, that is the news (§13).
      const state =
        draft.issuedAt === null ? BL_DRAFT_STATUS_LABEL[draft.status].toLowerCase() : `${t.short} issued`;
      out.set(
        key,
        (draft.origin === 'CUSTOMER'
          ? `${draft.code} ${state}`
          : `${draft.code} drafted in house — ${state}`) + shared,
      );
    }
    return out;
  }

  if (worklist === 'BL_PRINT') {
    /*
     * MODULE_DOCUMENTATION §13. What an operator at the printer needs to know
     * before loading stationery: which bill, and how many originals — or that
     * the draft left the count empty, which Issue BL will ask for.
     */
    const [memberships, dayOf] = await Promise.all([
      db.shipmentAdviseBooking.findMany({
        where: { shipmentId: { in: ids }, ...LIVE_MEMBERSHIP, advise: { deletedAt: null, status: 'SENT' } },
        select: {
          shipmentId: true,
          adviseId: true,
          advise: {
            select: {
              mblNo: true,
              bookings: { where: LIVE_MEMBERSHIP, select: { shipmentId: true, shipment: { select: { code: true } } } },
            },
          },
        },
      }),
      tenantDayOf(db, tenantId),
    ]);
    const drafts = await db.blDraft.findMany({
      where: {
        adviseId: { in: memberships.map((m) => m.adviseId) },
        deletedAt: null,
        status: { not: 'CANCELLED' },
        approvedAt: { not: null },
      },
      orderBy: { id: 'desc' },
      select: { adviseId: true, blNo: true, originalBlCount: true, issuedAt: true },
    });

    for (const m of memberships) {
      const key = m.shipmentId.toString();
      if (out.has(key)) continue;
      const draft = drafts.find((d) => d.adviseId === m.adviseId);
      if (draft === undefined) continue;
      const t = termsOf(m.shipmentId);
      const house = t.houseShort;
      const bill = `${house} ${draft.blNo}${m.advise.mblNo === null ? '' : `, ${t.master} ${m.advise.mblNo}`}`;
      const originals =
        draft.originalBlCount === null
          ? 'number of originals not set'
          : count(draft.originalBlCount, 'original');
      out.set(
        key,
        (draft.issuedAt === null
          ? `${bill} — ${originals}, not issued`
          : `${bill} — issued ${dayOf(draft.issuedAt)}, ${originals}`) +
          sharedWith(m.shipmentId, m.advise.bookings),
      );
    }
    return out;
  }

  // CARGO_RECEIPT — §5.5's balance, the figure the whole screen turns on.
  const [booked, received] = await Promise.all([
    db.shipmentCargoLine.groupBy({
      by: ['shipmentId'],
      where: { shipmentId: { in: ids }, deletedAt: null },
      _sum: { ctnQty: true },
    }),
    db.cargoReceiptLine.findMany({
      where: {
        deletedAt: null,
        lineStatus: 'ACCEPTED',
        // Only a confirmed receipt counts: a draft is somebody still counting.
        receipt: { shipmentId: { in: ids }, deletedAt: null, status: 'CONFIRMED' },
      },
      select: { receivedCtnQty: true, receipt: { select: { shipmentId: true } } },
    }),
  ]);

  const inHand = new Map<string, number>();
  for (const line of received) {
    const key = line.receipt.shipmentId.toString();
    inHand.set(key, (inHand.get(key) ?? 0) + line.receivedCtnQty);
  }
  for (const row of booked) {
    const key = row.shipmentId.toString();
    const total = row._sum.ctnQty ?? 0;
    const got = inHand.get(key) ?? 0;
    const balance = total - got;
    out.set(
      key,
      got === 0
        ? `${total} CTN booked, nothing received yet`
        : balance > 0
          ? `${got} of ${total} CTN received — ${balance} outstanding`
          : `All ${total} CTN received`,
    );
  }
  return out;
}

/** One handler; the three routes below differ only in permission and id. */
function handler(worklist: ShipmentWorklistId) {
  const config = SHIPMENT_WORKLISTS[worklist];

  const route: RequestHandler = async (req, res) => {
    const auth = req.auth!;
    const query = shipmentWorklistQuerySchema.parse(req.query);

    const covered = worklistStatuses(worklist);
    /*
     * A status filter outside this worklist is refused rather than quietly
     * ignored. Asking the Shipping Order screen for CANCELLED bookings is a
     * mistake, and an empty table would look like an answer.
     */
    if (query.status !== undefined && !covered.includes(query.status)) {
      throw new HttpError(
        400,
        'STATUS_OUT_OF_SCOPE',
        `${config.label} does not cover ${query.status} bookings. It shows: ${covered.join(', ')}.`,
      );
    }

    // Same reasoning one level up: an unknown tab is a mistake, not an empty tab.
    const view = worklistView(worklist, query.view);
    if (view === undefined) {
      throw new HttpError(
        400,
        'VIEW_OUT_OF_SCOPE',
        `${config.label} has no ${query.view} tab. It has: ${config.views.map((v) => v.id).join(', ')}.`,
      );
    }
    /*
     * A tab with no statuses is served by another endpoint entirely — Cargo
     * Receipt's Available stock counts cartons in hand, not bookings in a
     * state. Refusing it here is better than returning this screen's rows
     * under a tab name that promises different ones.
     */
    if (view.statuses.length === 0) {
      throw new HttpError(
        400,
        'VIEW_NOT_A_QUEUE',
        `${config.label}'s ${view.label} tab is not a booking queue and is served elsewhere.`,
      );
    }

    const wanted: ShipmentStatus[] =
      query.status !== undefined ? [query.status] : [...view.statuses];

    const { rows, total, details, byStatus, efrs, groups, dayOf } = await withTenant(auth.tenantId, async (db) => {
      /*
       * No ownership scope here, deliberately — the one place a worklist
       * departs from the Booking List.
       *
       * §7's VIEW_ALL asks "whose bookings are yours to look at", which is the
       * right question for a sales list and the wrong one for a queue. The
       * person who approves a schedule is hardly ever the person who raised
       * the booking, so scoping this by CARGO_BOOKING.VIEW_ALL would hand an
       * approver an empty screen with no way to tell it from a quiet day.
       *
       * Holding this screen's own §7 permission is what entitles you to work
       * its queue, and the route checks exactly that.
       */
      /*
       * Everything except the status, so the tab counts below can reuse it.
       * A count that ignored the search box would contradict the table under
       * it the moment anyone typed.
       */
      const filtered: Prisma.ShipmentWhereInput = {
        deletedAt: null,
        ...(query.shipmentType === undefined ? {} : { shipmentType: query.shipmentType }),
        ...(query.search === undefined
          ? {}
          : {
              OR: [
                { code: { contains: query.search, mode: 'insensitive' } },
                { quotation: { code: { contains: query.search, mode: 'insensitive' } } },
                { customer: { name: { contains: query.search, mode: 'insensitive' } } },
                { exporterName: { contains: query.search, mode: 'insensitive' } },
              ],
            }),
      };
      const where: Prisma.ShipmentWhereInput = { ...filtered, status: { in: wanted } };

      const sortable: Record<string, Prisma.ShipmentOrderByWithRelationInput> = {
        code: { code: query.sortOrder },
        etd: { etd: query.sortOrder },
        eta: { eta: query.sortOrder },
        status: { status: query.sortOrder },
        customer: { customer: { name: query.sortOrder } },
      };
      /*
       * Oldest first, unlike the Booking List.
       *
       * A worklist is a queue, and the thing that has been waiting longest is
       * the thing most likely to be late. Newest-first would bury it.
       */
      const orderBy = sortable[query.sortBy ?? ''] ?? { id: 'asc' as const };

      const [found, counted, byStatus] = await Promise.all([
        db.shipment.findMany({
          where,
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            code: true,
            createdAt: true,
            shipmentType: true,
            status: true,
            transitType: true,
            goodsHandoverDate: true,
            etd: true,
            eta: true,
            cancelReason: true,
            customer: { select: { name: true } },
            pol: { select: { name: true, portCode: true } },
            pod: { select: { name: true, portCode: true } },
            commodities: {
              where: { isActive: true },
              select: { commodityItem: { select: { name: true } } },
            },
            quotation: {
              select: {
                code: true,
                /* The agreed containers — see renderRequiredContainer. */
                lines: {
                  where: { deletedAt: null, isActive: true },
                  orderBy: { sortOrder: 'asc' },
                  select: { containerSizeName: true, quantity: true },
                },
                inquiry: {
                  select: {
                    volumes: {
                      where: { deletedAt: null },
                      select: {
                        quantity: true,
                        cbm: true,
                        weightKg: true,
                        containerSizeNote: true,
                        containerSize: { select: { name: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
        db.shipment.count({ where }),
        /*
         * One grouped count for the whole tab bar, rather than one count per
         * tab. The tabs are disjoint sets of statuses, so grouping by status
         * once and adding them up on the way out answers all of them.
         */
        db.shipment.groupBy({
          by: ['status'],
          where: { ...filtered, status: { in: covered } },
          _count: { _all: true },
        }),
      ]);

      const detail = await detailsFor(db, auth.tenantId, worklist, found);
      // The EFR column: what each booking's confirmed receipts say, and which
      // bookings it will share one advise with (CR-005).
      const ids = found.map((r) => r.id);
      const efrNos = await efrsOfBookings(db, ids);
      const groupTags = await efrGroupTags(db, ids);
      return {
        rows: found,
        total: counted,
        details: detail,
        byStatus,
        efrs: efrNos,
        groups: groupTags,
        dayOf: await tenantDayOf(db, auth.tenantId),
      };
    });

    const awaiting = new Set<string>(config.awaiting);
    const data: ShipmentWorklistRow[] = rows.map((row) => ({
      id: row.id.toString(),
      quotationCode: row.quotation.code,
      code: row.code,
      bookingDate: dayOf(row.createdAt),
      customerName: row.customer.name,
      commodity: row.commodities.map((c) => c.commodityItem.name).join(', ') || '—',
      shipmentType: row.shipmentType,
      polName: row.pol.name,
      polCode: row.pol.portCode,
      podName: row.pod.name,
      podCode: row.pod.portCode,
      requiredContainer: renderRequiredContainer(row.quotation.lines, row.quotation.inquiry.volumes),
      transitType: row.transitType,
      goodsHandoverDate: dateOut(row.goodsHandoverDate),
      etd: dateOut(row.etd),
      eta: dateOut(row.eta),
      status: row.status,
      cancelReason: row.cancelReason,
      efrNos: efrs.get(row.id.toString()) ?? [],
      efrGroup: groups.get(row.id.toString()) ?? null,
      awaiting: awaiting.has(row.status),
      detail: details.get(row.id.toString()) ?? '—',
    }));

    /*
     * What each tab would show, so the bar can carry its own numbers. A tab
     * served by another endpoint (Available stock) is left out rather than
     * reported as zero — this handler has not counted it and should not
     * appear to have.
     */
    const perStatus = new Map(byStatus.map((r) => [r.status, r._count._all]));
    const counts: Record<string, number> = {};
    for (const v of config.views) {
      if (v.statuses.length === 0) continue;
      counts[v.id] = v.statuses.reduce((sum, s) => sum + (perStatus.get(s) ?? 0), 0);
    }

    const payload: ApiSuccess<ShipmentWorklistRow[]> = {
      success: true,
      data,
      meta: { ...buildMeta(query.page, query.limit, total), counts },
    };
    res.json(payload);
  };
  return route;
}

shipmentWorklistRouter.get(
  '/shipment-approvals',
  requirePermission(`${SHIPMENT_WORKLISTS.APPROVAL.feature}.VIEW`),
  handler('APPROVAL'),
);

shipmentWorklistRouter.get(
  '/shipping-orders',
  requirePermission(`${SHIPMENT_WORKLISTS.SHIPPING_ORDER.feature}.VIEW`),
  handler('SHIPPING_ORDER'),
);

opsWorklistRouter.get(
  '/cargo-receipts',
  requirePermission(`${SHIPMENT_WORKLISTS.CARGO_RECEIPT.feature}.VIEW`),
  handler('CARGO_RECEIPT'),
);

/*
 * Documentation's two lists (docs/MODULE_DOCUMENTATION.md §2.1, §2.3). Both of
 * the client's screens are lists of BOOKINGS with one action — "Make Shipment
 * Advise", "Make BL draft" — so they are worklists like the three above rather
 * than lists of documents.
 */
docWorklistRouter.get(
  '/shipment-advise',
  requirePermission(`${SHIPMENT_WORKLISTS.SHIPMENT_ADVISE.feature}.VIEW`),
  handler('SHIPMENT_ADVISE'),
);

docWorklistRouter.get(
  '/bl-drafts/worklist',
  requirePermission(`${SHIPMENT_WORKLISTS.BL_DRAFT.feature}.VIEW`),
  handler('BL_DRAFT'),
);

// BL Print (Menu K7) — the approved bills, to issue and print (§13).
docWorklistRouter.get(
  '/bl-print',
  requirePermission(`${SHIPMENT_WORKLISTS.BL_PRINT.feature}.VIEW`),
  handler('BL_PRINT'),
);
