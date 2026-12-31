import { Router } from 'express';

import {
  type ApiSuccess,
  type AwaitingFreightInvRow,
  awaitingFreightInvQuerySchema,
  buildMeta,
  type CostOptionsDto,
  type CreditInvoiceCreatedDto,
  creditInvoiceCreateSchema,
  type CreditInvoiceDto,
  type CreditInvoiceRow,
  creditInvoiceListQuerySchema,
  type CreditInvoiceTargetDto,
  creditInvoiceTargetQuerySchema,
  type DebitInvoiceDto,
  type DebitInvoiceListRow,
  type DebitInvoiceOptionsDto,
  type DebitInvoicePrefillDto,
  debitInvoiceCancelSchema,
  debitInvoiceCostsSaveSchema,
  debitInvoiceDiscountSchema,
  debitInvoiceDisplayStatus,
  debitInvoiceListQuerySchema,
  debitInvoiceSaveSchema,
  debitInvoiceSendSchema,
  INVOICEABLE_SHIPMENT_STATUSES,
  LEDGER_PARTY_TYPES,
  type LedgerDto,
  type LedgerPartyType,
  READY_TO_INVOICE_STATUSES,
  type ReceivablePayableRow,
  receivablePayableQuerySchema,
  type ShipmentProfitabilityRow,
  shipmentProfitabilityQuerySchema,
  type ShipmentStatus,
  type SupplierPartyType,
} from '@ff/shared';

import { Prisma } from '../generated/prisma/client';
import { liveAdviseOf } from '../lib/advise-group';
import { amountInWords } from '../lib/amount-in-words';
import { containersForShipments } from '../lib/bl-draft-view';
import { CODE_RETRY_LIMIT, isUniqueViolation } from '../lib/codes';
import { costOptionsFor } from '../lib/cost-options';
import { type BaseCurrency, baseCurrency } from '../lib/currency-rate';
import {
  addCostBlock,
  assertInvoiceable,
  BANK_ACCOUNT_SELECT,
  bankAccountDto,
  BOOKING_SELECT,
  type BookingRow,
  cancellable,
  costEditable,
  currencyOf,
  dec,
  describeLines,
  discountOf,
  type InvoiceRow,
  invoiceDto,
  isoOf,
  LINE_SELECT,
  lineDto,
  loadInvoice,
  money,
  paymentCountOf,
  paymentOf,
  prefillFor,
  quotedAmount,
  rateFor,
  retotalInvoice,
  saveCostSide,
  saveSellSide,
  sellEditable,
  standingAgainst,
  day,
} from '../lib/debit-invoice';
import { renderDebitInvoicePdf, shipmentReferences } from '../lib/debit-invoice-pdf';
import { queueMail } from '../lib/email-queue';
import { HttpError } from '../lib/http-error';
import { nextDebitInvoiceNo, seriesYearOf } from '../lib/inquiry-no';
import { giveDiscount } from '../lib/ledger';
import { letterheadOf, logoOf } from '../lib/letterhead';
import { logger } from '../lib/logger';
import {
  emptyBalance,
  isOpen,
  ledgerEntries,
  ledgerTotals,
  partyBalances,
  partyKey,
  totalsOf,
  unbilledBalances,
} from '../lib/receivable-payable';
import { renderRequiredContainer } from '../lib/render-volumes';
import { parseId } from '../lib/request';
import { gpPercentOf, profitabilityPage } from '../lib/shipment-profitability';
import { displayNameFromKey, openFile, putFile, removeFile } from '../lib/storage';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { type AuthContext, authenticate } from '../middleware/authenticate';
import { requireAnyPermission, requirePermission } from '../middleware/require-permission';
import { uploadSingle } from '../middleware/upload';

/**
 * Accounts — docs/MODULE_ACCOUNTS.md §7.
 *
 *   Awaiting Freight Inv      the queue of confirmed bookings not yet invoiced
 *   Debit Invoice             the invoice itself, from a booking or `Create New`
 *   Credit Invoice            the suppliers' invoices those carry (§14.2)
 *   Receivable-Payable list   who owes whom, and each party's ledger
 *   Shipment Profitability    each booking's revenue, cost and GP
 *                             (docs/DESIGN-UPDATE-2026-10-04.md §8)
 *
 * Money in and out is the books' (ledger.route.ts): `Receive` and `Make
 * Payment` open the Income and Expense vouchers, which settle what they name.
 *
 * Every write re-reads the invoice inside its transaction and applies §3.7
 * there — never trusting the state the browser last saw.
 */
export const accountsRouter: Router = Router();
accountsRouter.use(authenticate);

const AWAITING = 'ACCOUNTS.AWAITING_FREIGHT_INV';
const INVOICE = 'ACCOUNTS.DEBIT_INVOICE';
const LEDGER = 'ACCOUNTS.RECEIVABLE_PAYABLE';
const CREDIT = 'ACCOUNTS.NEW_CREDIT_INVOICE';
const PROFITABILITY = 'ACCOUNTS.SHIPMENT_PROFITABILITY';

type Auth = AuthContext;

/** §3.9: cost blocks, cost totals and margin are this grant's, and only this grant's. */
function canViewBuyPrice(auth: Auth): boolean {
  return auth.isSuperadmin || auth.permissions.has(`${INVOICE}.VIEW_BUY_PRICE`);
}

async function requireBase(db: TenantDb, tenantId: bigint): Promise<BaseCurrency> {
  const base = await baseCurrency(db, tenantId);
  if (base === null) {
    throw new HttpError(
      409,
      'NO_BASE_CURRENCY',
      'This workspace has no base currency. Set one on Settings → Currency before invoicing.',
    );
  }
  return base;
}

/**
 * The bill and box numbers a booking's debit note names — one lookup for the
 * printed page and the screen, so the two cannot disagree. Null when the
 * invoice has no booking (an OTHER invoice).
 *
 * The container numbers cost a query of their own, so the screen, which does
 * not show them, leaves them out.
 */
async function bookingReferences(
  db: TenantDb,
  b: BookingRow | null,
  opts: { withContainers: boolean },
): Promise<ReturnType<typeof shipmentReferences> | null> {
  if (b === null) return null;
  const isAir = b.shipmentType === 'AIR';
  const [advise, containers] = await Promise.all([
    liveAdviseOf(db, b.id, 'SENT'),
    opts.withContainers && !isAir ? containersForShipments(db, [b.id]) : [],
  ]);
  return shipmentReferences({
    inbound: b.quotation.movementType === 'INBOUND',
    isAir,
    advise,
    containerNos: containers.map((c) => c.containerNo),
  });
}

async function dtoFor(db: TenantDb, auth: Auth, id: bigint): Promise<DebitInvoiceDto> {
  const row = await loadInvoice(db, id);
  const [base, refs] = await Promise.all([
    baseCurrency(db, auth.tenantId),
    bookingReferences(db, row.shipment, { withContainers: false }),
  ]);
  return invoiceDto(
    row,
    {
      canViewBuyPrice: canViewBuyPrice(auth),
      baseCurrencyCode: base === null ? '' : isoOf(base),
      references: refs === null ? null : { houseBillNo: refs.houseBillNo, masterBillNo: refs.masterBillNo },
    },
    displayNameFromKey,
  );
}

/**
 * Allocates DN-<year>-<n> and inserts the header, retrying a lost race on the
 * number (UNIQUE(tenant_id, code) is the real guarantee, as with every
 * document number here). A clash on the one-live-freight-invoice index is not
 * a race to retry: somebody invoiced the booking first.
 */
async function createHeader(
  db: TenantDb,
  data: Omit<Prisma.DebitInvoiceUncheckedCreateInput, 'code' | 'seriesYear'>,
  invoiceDate: Date,
  shipmentCode: string | null,
): Promise<bigint> {
  const year = seriesYearOf(invoiceDate);
  for (let attempt = 0; attempt < CODE_RETRY_LIMIT; attempt += 1) {
    const code = await nextDebitInvoiceNo(db, BigInt(data.tenantId), year);
    try {
      const made = await db.debitInvoice.create({
        data: { ...data, code, seriesYear: year },
        select: { id: true },
      });
      return made.id;
    } catch (error) {
      if (isUniqueViolation(error, 'code')) continue;
      if (isUniqueViolation(error)) {
        throw new HttpError(
          409,
          'ALREADY_INVOICED',
          `${shipmentCode ?? 'That booking'} has just been invoiced by somebody else. Open it from the list.`,
        );
      }
      throw error;
    }
  }
  throw new HttpError(409, 'CODE_GENERATION_FAILED', 'Could not allocate a debit invoice number.');
}

// ===========================================================================
// Awaiting Freight Inv (sheet `Awaiting Debit Note`, §2.1)
// ===========================================================================

accountsRouter.get('/awaiting-freight-inv', requirePermission(`${AWAITING}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = awaitingFreightInvQuerySchema.parse(req.query);

  const ready = new Set<string>(READY_TO_INVOICE_STATUSES);
  const statuses: ShipmentStatus[] =
    query.stage === 'READY'
      ? [...READY_TO_INVOICE_STATUSES]
      : query.stage === 'EARLIER'
        ? INVOICEABLE_SHIPMENT_STATUSES.filter((s) => !ready.has(s))
        : [...INVOICEABLE_SHIPMENT_STATUSES];

  const { rows, total } = await withTenant(auth.tenantId, async (db) => {
    const where: Prisma.ShipmentWhereInput = {
      deletedAt: null,
      status: { in: statuses },
      // §3.1: awaiting until an ISSUED freight invoice exists. A draft keeps
      // the booking here, marked Draft, so it is carried on rather than lost.
      debitInvoices: { none: { kind: 'FREIGHT', status: 'ISSUED', deletedAt: null } },
      ...(query.shipmentType === undefined ? {} : { shipmentType: query.shipmentType }),
      // A reminder's bookings (`?ids=`): only these, those since invoiced gone.
      ...(query.ids === undefined ? {} : { id: { in: query.ids.map(BigInt) } }),
      ...(query.search === undefined
        ? {}
        : {
            OR: [
              { code: { contains: query.search, mode: 'insensitive' } },
              { quotation: { code: { contains: query.search, mode: 'insensitive' } } },
              { quotation: { inquiry: { code: { contains: query.search, mode: 'insensitive' } } } },
              { customer: { name: { contains: query.search, mode: 'insensitive' } } },
            ],
          }),
    };

    const sortable: Record<string, Prisma.ShipmentOrderByWithRelationInput> = {
      code: { code: query.sortOrder },
      customer: { customer: { name: query.sortOrder } },
      quotationDate: { quotation: { quotationDate: query.sortOrder } },
    };

    const [found, counted] = await Promise.all([
      db.shipment.findMany({
        where,
        // A queue: the booking waiting longest first, as every worklist here.
        orderBy: sortable[query.sortBy ?? ''] ?? { id: 'asc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          ...BOOKING_SELECT,
          customer: { select: { name: true } },
          debitInvoices: {
            where: { kind: 'FREIGHT', status: 'DRAFT', deletedAt: null },
            select: { id: true, code: true },
            take: 1,
          },
        },
      }),
      db.shipment.count({ where }),
    ]);
    return { rows: found, total: counted };
  });

  const data: AwaitingFreightInvRow[] = rows.map((row) => {
    const draft = row.debitInvoices[0] ?? null;
    return {
      shipmentId: row.id.toString(),
      bookingCode: row.code,
      bookingStatus: row.status,
      inquiryCode: row.quotation.inquiry.code,
      quotationId: row.quotation.id.toString(),
      quotationCode: row.quotation.code,
      quotationDate: day(row.quotation.quotationDate) ?? '',
      customerName: row.customer.name,
      commodity: row.commodities.map((c) => c.commodityItem.name).join(', ') || '—',
      shipmentType: row.shipmentType,
      polName: row.pol.name,
      polCode: row.pol.portCode,
      podName: row.pod.name,
      podCode: row.pod.portCode,
      requiredContainer: renderRequiredContainer(row.quotation.lines, row.quotation.inquiry.volumes),
      quotedAmount: quotedAmount(row.quotation.lines),
      invoiceId: draft?.id.toString() ?? null,
      invoiceCode: draft?.code ?? null,
      invoiceState: draft === null ? 'AWAITING' : 'DRAFT',
    };
  });

  const payload: ApiSuccess<AwaitingFreightInvRow[]> = {
    success: true,
    data,
    meta: buildMeta(query.page, query.limit, total),
  };
  res.json(payload);
});

/** What `Make invoice` opens on (§3.5). Nothing is saved by reading it. */
accountsRouter.get(
  '/shipments/:id/debit-invoice/prefill',
  requirePermission(`${AWAITING}.CREATE`),
  async (req, res) => {
    const auth = req.auth!;
    const shipmentId = parseId(req.params.id, 'booking');
    const data = await withTenant(auth.tenantId, async (db) =>
      prefillFor(db, {
        tenantId: auth.tenantId,
        shipmentId,
        base: await requireBase(db, auth.tenantId),
        canViewBuyPrice: canViewBuyPrice(auth),
        today: new Date(),
      }),
    );
    const payload: ApiSuccess<DebitInvoicePrefillDto> = { success: true, data };
    res.json(payload);
  },
);

/** `Drat` on a booking's first save (sheet B64): the freight invoice is born. */
accountsRouter.post(
  '/shipments/:id/debit-invoice',
  requirePermission(`${AWAITING}.CREATE`),
  async (req, res) => {
    const auth = req.auth!;
    const shipmentId = parseId(req.params.id, 'booking');
    const input = debitInvoiceSaveSchema.parse(req.body);

    const data = await withTenant(auth.tenantId, async (db) => {
      const base = await requireBase(db, auth.tenantId);
      const shipment = await db.shipment.findFirst({
        where: { id: shipmentId, deletedAt: null },
        select: { id: true, code: true, status: true, customerId: true, quotationId: true },
      });
      if (shipment === null) throw HttpError.notFound('Booking not found.');
      await assertInvoiceable(db, shipment);

      const invoiceDate = new Date(`${input.invoiceDate}T00:00:00.000Z`);
      const currencyId = BigInt(input.currencyId);
      const id = await createHeader(
        db,
        {
          tenantId: auth.tenantId,
          kind: 'FREIGHT',
          shipmentId: shipment.id,
          quotationId: shipment.quotationId,
          customerId: shipment.customerId,
          invoiceDate,
          currencyId,
          currencyCode: await currencyOf(db, currencyId),
          conversionRate: rateFor(currencyId, input.conversionRate, base),
          createdBy: auth.userId,
          updatedBy: auth.userId,
        },
        invoiceDate,
        shipment.code,
      );

      await saveSellSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, kind: 'FREIGHT', input, base });
      if (input.costs !== undefined && canViewBuyPrice(auth)) {
        await saveCostSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, costs: input.costs, base });
      }
      await retotalInvoice(db, id);
      return dtoFor(db, auth, id);
    });

    const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
    res.status(201).json(payload);
  },
);

// ===========================================================================
// Debit Invoice (sheet `Debit note (Other)`, §2.3)
// ===========================================================================

/** The form's lookup lists. Shared by Make invoice and Edit, hence either key. */
accountsRouter.get(
  '/debit-invoices/options',
  requireAnyPermission(`${AWAITING}.CREATE`, `${INVOICE}.VIEW`),
  async (req, res) => {
    const auth = req.auth!;
    const data = await withTenant(auth.tenantId, async (db): Promise<DebitInvoiceOptionsDto> => {
      const [costs, customers, bankAccounts] = await Promise.all([
        costOptionsFor(db, auth.tenantId),
        db.customer.findMany({
          where: { deletedAt: null, isActive: true },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
        // "Select Bank" (client, 2026-11-09): what Account Set up holds, live.
        db.bankAccount.findMany({
          where: { deletedAt: null, isActive: true },
          select: BANK_ACCOUNT_SELECT,
          orderBy: [{ bank: { bankName: 'asc' } }, { bank: { branch: 'asc' } }, { accountNo: 'asc' }],
        }),
      ]);
      return {
        ...costs,
        customers: customers.map((r) => ({ id: r.id.toString(), label: r.name })),
        bankAccounts: bankAccounts.map(bankAccountDto),
        canViewBuyPrice: canViewBuyPrice(auth),
      };
    });
    const payload: ApiSuccess<DebitInvoiceOptionsDto> = { success: true, data };
    res.json(payload);
  },
);

/**
 * PAID and PARTIAL are derived from the receipts (§3.7), so filtering on them
 * needs the sums — asked of the database here rather than by loading every
 * issued invoice to add up in memory.
 */
async function idsByPayment(db: TenantDb, tenantId: bigint, want: 'PAID' | 'PARTIAL'): Promise<bigint[]> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT i.id
      FROM debit_invoice i
      LEFT JOIN (
        SELECT debit_invoice_id, SUM(amount) AS received
          FROM debit_invoice_receipt
         WHERE deleted_at IS NULL
         GROUP BY debit_invoice_id
      ) r ON r.debit_invoice_id = i.id
     WHERE i.tenant_id = ${tenantId}
       AND i.deleted_at IS NULL
       AND i.status = 'ISSUED'
       AND ${
         want === 'PAID'
           ? Prisma.sql`COALESCE(r.received, 0) >= i.total_amount`
           : Prisma.sql`COALESCE(r.received, 0) > 0 AND COALESCE(r.received, 0) < i.total_amount`
       }
  `;
  return rows.map((r) => r.id);
}

/**
 * From / To on an invoice date (owner, 2026-11-30), both days included.
 * `invoice_date` is a plain date, so the bounds are the days themselves —
 * there is no time zone to cross. Undefined when neither end is set.
 */
function invoiceDayFilter(query: { fromDate?: string | undefined; toDate?: string | undefined }): Prisma.DateTimeFilter | undefined {
  const from = query.fromDate === undefined || query.fromDate === '' ? null : query.fromDate;
  const to = query.toDate === undefined || query.toDate === '' ? null : query.toDate;
  if (from === null && to === null) return undefined;
  return {
    ...(from === null ? {} : { gte: new Date(`${from}T00:00:00Z`) }),
    ...(to === null ? {} : { lte: new Date(`${to}T00:00:00Z`) }),
  };
}

accountsRouter.get('/debit-invoices', requirePermission(`${INVOICE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = debitInvoiceListQuerySchema.parse(req.query);

  const { rows, total } = await withTenant(auth.tenantId, async (db) => {
    let statusWhere: Prisma.DebitInvoiceWhereInput = {};
    if (query.status === 'DRAFT' || query.status === 'CANCELLED') statusWhere = { status: query.status };
    else if (query.status === 'UNPAID') {
      statusWhere = { status: 'ISSUED', receipts: { none: { deletedAt: null } } };
    } else if (query.status === 'PAID' || query.status === 'PARTIAL') {
      statusWhere = { id: { in: await idsByPayment(db, auth.tenantId, query.status) } };
    }

    const invoicedOn = invoiceDayFilter(query);
    const where: Prisma.DebitInvoiceWhereInput = {
      deletedAt: null,
      ...statusWhere,
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(invoicedOn === undefined ? {} : { invoiceDate: invoicedOn }),
      ...(query.search === undefined
        ? {}
        : {
            OR: [
              { code: { contains: query.search, mode: 'insensitive' } },
              { customer: { name: { contains: query.search, mode: 'insensitive' } } },
              { shipment: { code: { contains: query.search, mode: 'insensitive' } } },
              { quotation: { code: { contains: query.search, mode: 'insensitive' } } },
              { quotation: { inquiry: { code: { contains: query.search, mode: 'insensitive' } } } },
            ],
          }),
    };

    const sortable: Record<string, Prisma.DebitInvoiceOrderByWithRelationInput> = {
      code: { code: query.sortOrder },
      customer: { customer: { name: query.sortOrder } },
      invoiceDate: { invoiceDate: query.sortOrder },
      amount: { totalAmount: query.sortOrder },
    };

    const [found, counted] = await Promise.all([
      db.debitInvoice.findMany({
        where,
        // A register of documents, newest first — unlike the queue above.
        orderBy: sortable[query.sortBy ?? ''] ?? { id: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          code: true,
          kind: true,
          status: true,
          invoiceDate: true,
          currencyCode: true,
          totalAmount: true,
          customer: { select: { name: true } },
          shipment: {
            select: {
              code: true,
              shipmentType: true,
              pol: { select: { name: true, portCode: true } },
              pod: { select: { name: true, portCode: true } },
            },
          },
          quotation: {
            select: { id: true, code: true, quotationDate: true, inquiry: { select: { code: true } } },
          },
          receipts: { where: { deletedAt: null }, select: { amount: true, journalEntry: { select: { kind: true } } } },
          costs: {
            where: { deletedAt: null },
            select: { payments: { where: { deletedAt: null }, select: { id: true } } },
          },
        },
      }),
      db.debitInvoice.count({ where }),
    ]);
    return { rows: found, total: counted };
  });

  const data: DebitInvoiceListRow[] = rows.map((row) => {
    const payment = paymentOf(row.totalAmount, row.receipts);
    const discount = discountOf(row.receipts);
    return {
      id: row.id.toString(),
      code: row.code,
      kind: row.kind,
      inquiryCode: row.quotation?.inquiry.code ?? null,
      quotationId: row.quotation?.id.toString() ?? null,
      quotationCode: row.quotation?.code ?? null,
      quotationDate: day(row.quotation?.quotationDate ?? null),
      bookingCode: row.shipment?.code ?? null,
      customerName: row.customer.name,
      shipmentType: row.shipment?.shipmentType ?? null,
      polName: row.shipment?.pol.name ?? null,
      polCode: row.shipment?.pol.portCode ?? null,
      podName: row.shipment?.pod.name ?? null,
      podCode: row.shipment?.pod.portCode ?? null,
      invoiceDate: day(row.invoiceDate) ?? '',
      totalAmount: money(row.totalAmount),
      currencyCode: row.currencyCode,
      receivedAmount: money(payment.received.minus(discount)),
      discountAmount: money(discount),
      outstandingAmount: money(payment.outstanding),
      status: row.status,
      displayStatus: debitInvoiceDisplayStatus(row.status, payment.status),
      cancellable: cancellable(row, row.receipts.length, paymentCountOf(row)),
    };
  });

  const payload: ApiSuccess<DebitInvoiceListRow[]> = {
    success: true,
    data,
    meta: buildMeta(query.page, query.limit, total),
  };
  res.json(payload);
});

/** `Create New` (sheet O5): an OTHER invoice, raised by hand (§3.2). */
accountsRouter.post('/debit-invoices', requirePermission(`${INVOICE}.CREATE`), async (req, res) => {
  const auth = req.auth!;
  const input = debitInvoiceSaveSchema.parse(req.body);
  if (input.customerId === null) throw HttpError.badRequest('Choose the customer to bill.');

  const data = await withTenant(auth.tenantId, async (db) => {
    const base = await requireBase(db, auth.tenantId);
    const customer = await db.customer.findFirst({
      where: { id: BigInt(input.customerId!), deletedAt: null },
      select: { id: true },
    });
    if (customer === null) throw HttpError.badRequest('That customer is not available.');

    const invoiceDate = new Date(`${input.invoiceDate}T00:00:00.000Z`);
    const currencyId = BigInt(input.currencyId);
    const id = await createHeader(
      db,
      {
        tenantId: auth.tenantId,
        kind: 'OTHER',
        customerId: customer.id,
        invoiceDate,
        currencyId,
        currencyCode: await currencyOf(db, currencyId),
        conversionRate: rateFor(currencyId, input.conversionRate, base),
        createdBy: auth.userId,
        updatedBy: auth.userId,
      },
      invoiceDate,
      null,
    );

    await saveSellSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, kind: 'OTHER', input, base });
    if (input.costs !== undefined && canViewBuyPrice(auth)) {
      await saveCostSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, costs: input.costs, base });
    }
    await retotalInvoice(db, id);
    return dtoFor(db, auth, id);
  });

  const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
  res.status(201).json(payload);
});

accountsRouter.get('/debit-invoices/:id', requirePermission(`${INVOICE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'debit invoice');
  const data = await withTenant(auth.tenantId, (db) => dtoFor(db, auth, id));
  const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
  res.json(payload);
});

/** `Drat` again, or Edit from the list (§3.7). */
accountsRouter.patch('/debit-invoices/:id', requirePermission(`${INVOICE}.EDIT`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'debit invoice');
  const input = debitInvoiceSaveSchema.parse(req.body);

  if (input.costs !== undefined && !canViewBuyPrice(auth)) {
    throw HttpError.forbidden('You do not have permission to change what the suppliers charged.');
  }

  const data = await withTenant(auth.tenantId, async (db) => {
    const base = await requireBase(db, auth.tenantId);
    const row = await loadInvoice(db, id);
    if (row.status === 'CANCELLED') {
      throw new HttpError(409, 'INVOICE_CANCELLED', `${row.code} was cancelled and cannot be changed.`);
    }
    if (!sellEditable(row, row.receipts.length)) {
      const { what, vouchers } = standingAgainst(row);
      throw new HttpError(
        409,
        'SELL_SIDE_LOCKED',
        `${what}, so what the customer was billed can no longer change. The cost side can ` +
          `still be updated; to correct the bill, cancel the ${vouchers} first.`,
      );
    }

    await saveSellSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, kind: row.kind, input, base });
    if (input.costs !== undefined) {
      await saveCostSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, costs: input.costs, base });
    }
    await retotalInvoice(db, id);
    return dtoFor(db, auth, id);
  });

  const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
  res.json(payload);
});

/** The cost side alone — what stays editable after money is received (§3.7). */
accountsRouter.put(
  '/debit-invoices/:id/costs',
  requirePermission(`${INVOICE}.EDIT`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'debit invoice');
    const input = debitInvoiceCostsSaveSchema.parse(req.body);

    const data = await withTenant(auth.tenantId, async (db) => {
      const base = await requireBase(db, auth.tenantId);
      const row = await loadInvoice(db, id);
      if (!costEditable(row)) {
        throw new HttpError(409, 'INVOICE_CANCELLED', `${row.code} was cancelled and cannot be changed.`);
      }
      await saveCostSide(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, costs: input.costs, base });
      await retotalInvoice(db, id);
      return dtoFor(db, auth, id);
    });

    const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
    res.json(payload);
  },
);

// ------------------------------------------------------ Print, Send

/** The document, rendered from what is stored (§9). */
export async function invoiceDocument(
  db: TenantDb,
  tenantId: bigint,
  row: InvoiceRow,
): Promise<{ pdf: Buffer; filename: string }> {
  const b = row.shipment;
  const isAir = b?.shipmentType === 'AIR';
  const [letterhead, logo, base, refs] = await Promise.all([
    letterheadOf(db, tenantId),
    logoOf(db, tenantId),
    baseCurrency(db, tenantId),
    bookingReferences(db, b, { withContainers: true }),
  ]);

  const isBase = base !== null && row.currencyId === base.id;
  const pdf = await renderDebitInvoicePdf({
    ...letterhead,
    logo,
    invoiceNo: row.code,
    invoiceDate: day(row.invoiceDate) ?? '',
    status: row.status,
    customerName: row.customer.name,
    customerAddress: row.customer.address,
    booking:
      b === null
        ? null
        : {
            bookingNo: b.code,
            quotationNo: b.quotation.code,
            inquiryNo: b.quotation.inquiry.code,
            shipmentType: isAir ? 'Air' : 'Sea',
            isAir,
            polName: b.pol.name,
            podName: b.pod.name,
            carrierName: b.carrier.name,
            commodity: b.commodities.map((c) => c.commodityItem.name).join(', ') || '—',
            requiredContainer: renderRequiredContainer(b.quotation.lines, b.quotation.inquiry.volumes),
            houseBillNo: refs?.houseBillNo ?? null,
            masterBillNo: refs?.masterBillNo ?? null,
            containerNos: refs?.containerNos ?? [],
          },
    currencyCode: row.currencyCode,
    lines: row.lines.map((line) => ({
      description: line.costHeadName,
      containerSize: line.containerSizeName,
      unit: line.unitName,
      quantity: line.quantity.toString(),
      unitPrice: line.unitPrice.toFixed(2),
      amount: dec(line.amount).toFixed(2),
    })),
    total: row.totalAmount.toFixed(2),
    amountInWords: amountInWords(row.totalAmount.toFixed(2), row.currencyCode),
    baseEquivalent:
      isBase || base === null
        ? null
        : {
            baseCurrencyCode: isoOf(base),
            rate: row.conversionRate.toString(),
            totalBase: row.totalAmountBase.toFixed(2),
          },
    bank:
      row.bankAccount === null
        ? null
        : {
            accountName: row.bankAccount.accountName,
            accountNo: row.bankAccount.accountNo,
            bankName: row.bankAccount.bank.bankName,
            branch: row.bankAccount.bank.branch,
            bankAddress: row.bankAccount.bank.bankAddress,
            swiftNo: row.bankAccount.bank.swiftNo,
            routingNo: row.bankAccount.bank.routingNo,
            ibanNo: row.bankAccount.bank.ibanNo,
          },
  });
  return { pdf, filename: `${row.code}.pdf` };
}

accountsRouter.get('/debit-invoices/:id/pdf', requirePermission(`${INVOICE}.EXPORT_PDF`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'debit invoice');
  const { pdf, filename } = await withTenant(auth.tenantId, async (db) =>
    invoiceDocument(db, auth.tenantId, await loadInvoice(db, id)),
  );
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.send(pdf);
});

/**
 * `Save & Send` (sheet C64): issues a draft, or sends an issued invoice again.
 *
 * The PDF is rendered, stored and attached — the advise's pattern — so what
 * the customer receives is the page that was printed. A render that fails
 * logs and sends the letter without it rather than failing an issue that has
 * already happened (§5 rule 6).
 */
accountsRouter.post('/debit-invoices/:id/send', requirePermission(`${INVOICE}.SEND`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'debit invoice');
  const input = debitInvoiceSendSchema.parse(req.body);

  const sent = await withTenant(auth.tenantId, async (db) => {
    const row = await loadInvoice(db, id);
    if (row.status === 'CANCELLED') {
      throw new HttpError(409, 'INVOICE_CANCELLED', `${row.code} was cancelled and cannot be sent.`);
    }
    if (row.lines.length === 0) {
      throw new HttpError(409, 'NO_LINES', 'Add at least one selling line before sending the invoice.');
    }
    const now = new Date();
    await db.debitInvoice.update({
      where: { id },
      data: {
        ...(row.status === 'DRAFT' ? { status: 'ISSUED' as const, issuedAt: now, issuedBy: auth.userId } : {}),
        sentAt: now,
        sentBy: auth.userId,
        recipientEmails: [...new Set(input.to)],
        updatedBy: auth.userId,
      },
    });
    return loadInvoice(db, id);
  });

  const attachments = await withTenant(auth.tenantId, async (db) => {
    try {
      const doc = await invoiceDocument(db, auth.tenantId, sent);
      const stored = await putFile(auth.tenantId, 'debit-invoice', {
        buffer: doc.pdf,
        originalname: doc.filename,
        mimetype: 'application/pdf',
        size: doc.pdf.length,
      });
      await db.debitInvoice.update({ where: { id }, data: { pdfFile: stored.key, updatedBy: auth.userId } });
      return [{ filename: doc.filename, contentType: 'application/pdf', storageKey: stored.key }];
    } catch (error) {
      logger.error({ err: error, debitInvoiceId: id.toString() }, 'debit invoice PDF not attached');
      return [];
    }
  });

  await queueMail({
    attachments,
    tenantId: auth.tenantId,
    templateKey: 'DEBIT_INVOICE_SENT',
    to: input.to,
    variables: {
      invoiceNo: sent.code,
      invoiceDate: day(sent.invoiceDate) ?? '',
      customerName: sent.customer.name,
      bookingNo: sent.shipment?.code ?? '—',
      total: `${sent.currencyCode} ${sent.totalAmount.toFixed(2)}`,
    },
    relatedType: 'debit_invoice',
    relatedId: id,
    actorId: auth.userId,
    fallback: {
      subject:
        sent.shipment === null
          ? `Debit Note ${sent.code}`
          : `Debit Note ${sent.code} — Booking no : ${sent.shipment.code}`,
      bodyText:
        `Dear ${sent.customer.name},\n\nPlease find attached debit note ${sent.code} dated ` +
        `${day(sent.invoiceDate) ?? ''} for ${sent.currencyCode} ${sent.totalAmount.toFixed(2)}` +
        `${sent.shipment === null ? '' : `, against booking ${sent.shipment.code}`}.`,
    },
  });

  const data = await withTenant(auth.tenantId, (db) => dtoFor(db, auth, id));
  const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
  res.json(payload);
});

/** `Cancel invoice` (E64) and the list's `Cancel` (P8). Reason mandatory. */
accountsRouter.post('/debit-invoices/:id/cancel', requirePermission(`${INVOICE}.CANCEL`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'debit invoice');
  const input = debitInvoiceCancelSchema.parse(req.body);

  const data = await withTenant(auth.tenantId, async (db) => {
    const row = await loadInvoice(db, id);
    if (row.status === 'CANCELLED') {
      throw new HttpError(409, 'INVOICE_CANCELLED', `${row.code} was already cancelled.`);
    }
    if (row.receipts.length > 0) {
      const { what, vouchers } = standingAgainst(row);
      throw new HttpError(
        409,
        'MONEY_RECEIVED',
        `${what}, so it cannot be cancelled while that stands. Cancel the ${vouchers} first.`,
      );
    }
    if (!cancellable(row, row.receipts.length, paymentCountOf(row))) {
      throw new HttpError(
        409,
        'MONEY_PAID',
        `A supplier has been paid against ${row.code}, so it cannot be cancelled while that ` +
          'payment stands. Cancel the Expense voucher that paid it first.',
      );
    }
    await db.debitInvoice.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: auth.userId,
        cancelReason: input.reason,
        updatedBy: auth.userId,
      },
    });
    return dtoFor(db, auth, id);
  });

  const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
  res.json(payload);
});

/*
 * `Receive` (sheet N8) opens the Income sheet now (Design.xlsx 2026-09-27): the
 * receipt is written by the Income voucher that banks the money, in
 * ledger.route.ts. The old form that recorded a receipt with no bank behind it
 * is gone, so there is one way for a customer to have paid, and it moves the
 * bank balance (§14.6).
 */

/**
 * `Give discount` (owner, 2026-12-31; §23): what is still due, or part of it,
 * let go. Its own grant, apart from RECEIVE: whoever banks the payments does
 * not thereby get to write off the rest of one.
 */
accountsRouter.post('/debit-invoices/:id/discount', requirePermission(`${INVOICE}.DISCOUNT`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'debit invoice');
  const input = debitInvoiceDiscountSchema.parse(req.body);

  const data = await withTenant(auth.tenantId, async (db) => {
    await giveDiscount(db, { tenantId: auth.tenantId, userId: auth.userId, invoiceId: id, input });
    return dtoFor(db, auth, id);
  });

  const payload: ApiSuccess<DebitInvoiceDto> = { success: true, data };
  res.status(201).json(payload);
});

// ------------------------------------------ the supplier's invoice file

/** "Upload Invoice" (sheet E27, E36, E44). Only the key is stored (§2). */
accountsRouter.post(
  '/debit-invoices/:id/costs/:costId/file',
  requirePermission(`${INVOICE}.EDIT`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  uploadSingle,
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'debit invoice');
    const costId = parseId(req.params.costId, 'cost block');
    const file = req.file;
    if (file === undefined) throw HttpError.badRequest('Choose a file to upload.');

    const stored = await withTenant(auth.tenantId, async (db) => {
      const row = await loadInvoice(db, id);
      if (!costEditable(row)) {
        throw new HttpError(409, 'INVOICE_CANCELLED', `${row.code} was cancelled and cannot be changed.`);
      }
      const cost = await db.debitInvoiceCost.findFirst({
        where: { id: costId, debitInvoiceId: id, deletedAt: null },
        select: { id: true, supplierInvoiceFile: true },
      });
      if (cost === null) throw HttpError.notFound('That cost block is not on this invoice. Save it first.');

      const put = await putFile(auth.tenantId, 'supplier-invoice', file);
      await db.debitInvoiceCost.update({
        where: { id: costId },
        data: { supplierInvoiceFile: put.key, updatedBy: auth.userId },
      });
      // Removed after the row points at the new one, so a failure here never
      // leaves the record naming a file that is gone.
      if (cost.supplierInvoiceFile !== null) await removeFile(auth.tenantId, cost.supplierInvoiceFile);
      return put;
    });

    const payload: ApiSuccess<{ fileName: string }> = {
      success: true,
      data: { fileName: displayNameFromKey(stored.key) },
    };
    res.status(201).json(payload);
  },
);

accountsRouter.get(
  '/debit-invoices/:id/costs/:costId/file',
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'debit invoice');
    const costId = parseId(req.params.costId, 'cost block');

    const key = await withTenant(auth.tenantId, async (db) => {
      const cost = await db.debitInvoiceCost.findFirst({
        where: { id: costId, debitInvoiceId: id, deletedAt: null, debitInvoice: { deletedAt: null } },
        select: { supplierInvoiceFile: true },
      });
      if (cost === null || cost.supplierInvoiceFile === null) {
        throw HttpError.notFound('No supplier invoice has been uploaded for this block.');
      }
      return cost.supplierInvoiceFile;
    });

    const { stream, sizeBytes } = await openFile(auth.tenantId, key);
    res.setHeader('Content-Length', sizeBytes);
    res.setHeader('Content-Disposition', `attachment; filename="${displayNameFromKey(key).replace(/"/g, '')}"`);
    stream.pipe(res);
  },
);

// ===========================================================================
// Receivable-Payable list (sheet `Receiveable-Payable list`, §2.4)
// ===========================================================================

interface PartyName {
  code: string;
  name: string;
}

/** Names and codes for the parties a page needs, one query per type. */
async function partyNames(
  db: TenantDb,
  ids: Map<LedgerPartyType, bigint[]> | 'ALL',
): Promise<Map<string, PartyName & { type: LedgerPartyType; id: bigint }>> {
  const out = new Map<string, PartyName & { type: LedgerPartyType; id: bigint }>();
  const pick = (type: LedgerPartyType) =>
    ids === 'ALL' ? { deletedAt: null } : { deletedAt: null, id: { in: ids.get(type) ?? [] } };
  const skip = (type: LedgerPartyType) => ids !== 'ALL' && (ids.get(type) ?? []).length === 0;
  const select = { id: true, code: true, name: true } as const;

  const [customers, agents, carriers, vendors] = await Promise.all([
    skip('CUSTOMER') ? Promise.resolve([]) : db.customer.findMany({ where: pick('CUSTOMER'), select }),
    skip('AGENT') ? Promise.resolve([]) : db.agent.findMany({ where: pick('AGENT'), select }),
    skip('CARRIER') ? Promise.resolve([]) : db.carrier.findMany({ where: pick('CARRIER'), select }),
    skip('VENDOR') ? Promise.resolve([]) : db.vendor.findMany({ where: pick('VENDOR'), select }),
  ]);
  for (const [type, rows] of [
    ['CUSTOMER', customers],
    ['AGENT', agents],
    ['CARRIER', carriers],
    ['VENDOR', vendors],
  ] as const) {
    for (const r of rows) out.set(partyKey(type, r.id), { type, id: r.id, code: r.code, name: r.name });
  }
  return out;
}

accountsRouter.get('/receivable-payable', requirePermission(`${LEDGER}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = receivablePayableQuerySchema.parse(req.query);

  const { rows, total, totals } = await withTenant(auth.tenantId, async (db) => {
    const base = await baseCurrency(db, auth.tenantId);
    const balances = await partyBalances(db, auth.tenantId, base);

    let names: Awaited<ReturnType<typeof partyNames>>;
    if (query.openOnly) {
      const wanted = new Map<LedgerPartyType, bigint[]>();
      for (const [key, balance] of balances) {
        if (!isOpen(balance) && !balance.rateMissing) continue;
        const [type, id] = key.split(':') as [LedgerPartyType, string];
        wanted.set(type, [...(wanted.get(type) ?? []), BigInt(id)]);
      }
      names = await partyNames(db, wanted);
    } else {
      names = await partyNames(db, 'ALL');
    }

    const needle = query.search?.toLowerCase();
    const listed = [...names.values()]
      .filter((p) => query.partyType === undefined || p.type === query.partyType)
      .filter((p) => needle === undefined || p.name.toLowerCase().includes(needle) || p.code.toLowerCase().includes(needle))
      .sort((a, b) => (query.sortOrder === 'desc' ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name)));

    const withBalance = listed.map((p) => ({
      party: p,
      balance: balances.get(partyKey(p.type, p.id)) ?? emptyBalance(),
    }));
    const page = withBalance.slice((query.page - 1) * query.limit, query.page * query.limit);

    return {
      rows: page.map<ReceivablePayableRow>(({ party, balance }) => ({
        partyType: party.type,
        partyId: party.id.toString(),
        partyCode: party.code,
        partyName: party.name,
        receivableUsd: money(balance.receivableUsd),
        receivableBase: money(balance.receivableBase),
        unbilledUsd: money(balance.unbilledUsd),
        unbilledBase: money(balance.unbilledBase),
        payableUsd: money(balance.payableUsd),
        payableBase: money(balance.payableBase),
        rateMissing: balance.rateMissing,
      })),
      total: withBalance.length,
      // The sheet's "Total =" row (C19), over every page, not just this one.
      totals: totalsOf(withBalance.map((w) => w.balance)),
    };
  });

  const payload: ApiSuccess<ReceivablePayableRow[]> = {
    success: true,
    data: rows,
    meta: { ...buildMeta(query.page, query.limit, total), totals: { ...totals } },
  };
  res.json(payload);
});

/** One party's ledger — the `Ledger.` sheet (§2.5), with its payments (§14.6). */
accountsRouter.get(
  '/receivable-payable/:partyType/:partyId',
  requirePermission(`${LEDGER}.VIEW`),
  async (req, res) => {
    const auth = req.auth!;
    const rawType = String(req.params.partyType ?? '').toUpperCase();
    if (!(LEDGER_PARTY_TYPES as readonly string[]).includes(rawType)) {
      throw HttpError.badRequest('That is not a kind of party this list keeps.');
    }
    const partyType = rawType as LedgerPartyType;
    const partyId = parseId(req.params.partyId, 'party');

    const data = await withTenant(auth.tenantId, async (db): Promise<LedgerDto> => {
      const names = await partyNames(db, new Map([[partyType, [partyId]]]));
      const party = names.get(partyKey(partyType, partyId));
      if (party === undefined) throw HttpError.notFound('That party was not found.');

      const base = await baseCurrency(db, auth.tenantId);
      const party_ = { type: partyType, id: partyId };
      const [entries, unbilled] = await Promise.all([
        ledgerEntries(db, auth.tenantId, base, party_),
        unbilledBalances(db, auth.tenantId, base, party_),
      ]);
      return {
        partyType,
        partyId: partyId.toString(),
        partyCode: party.code,
        partyName: party.name,
        baseCurrencyCode: base === null ? null : isoOf(base),
        entries,
        totals: ledgerTotals(entries, unbilled.get(partyKey(partyType, partyId))),
      };
    });

    const payload: ApiSuccess<LedgerDto> = { success: true, data };
    res.json(payload);
  },
);

// ===========================================================================
// Credit Invoice (sheet `Credit Invoice`, §14.2)
// ===========================================================================

/*
 * The suppliers' invoices: every cost block of an issued debit invoice, each
 * one carrier's, agent's or vendor's bill for a job. The sheet is the old
 * `Ledger.` drill-down retitled, with the supplier's own invoice number in
 * column C — so this is that ledger, for every supplier at once.
 *
 * PAID and PARTIAL are derived from the payments, so filtering on them asks
 * the database for the sums, as the debit invoice list does for receipts.
 */
async function costIdsByPayment(db: TenantDb, tenantId: bigint, want: 'PAID' | 'PARTIAL'): Promise<bigint[]> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT c.id
      FROM debit_invoice_cost c
      JOIN debit_invoice i ON i.id = c.debit_invoice_id
      LEFT JOIN (
        SELECT debit_invoice_cost_id, SUM(amount) AS paid
          FROM supplier_payment
         WHERE deleted_at IS NULL
         GROUP BY debit_invoice_cost_id
      ) p ON p.debit_invoice_cost_id = c.id
     WHERE c.tenant_id = ${tenantId}
       AND c.deleted_at IS NULL
       AND i.deleted_at IS NULL
       AND i.status = 'ISSUED'
       AND ${
         want === 'PAID'
           ? Prisma.sql`COALESCE(p.paid, 0) >= c.total_amount`
           : Prisma.sql`COALESCE(p.paid, 0) > 0 AND COALESCE(p.paid, 0) < c.total_amount`
       }
  `;
  return rows.map((r) => r.id);
}

accountsRouter.get('/credit-invoices', requirePermission(`${CREDIT}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = creditInvoiceListQuerySchema.parse(req.query);

  const { rows, total } = await withTenant(auth.tenantId, async (db) => {
    let paymentWhere: Prisma.DebitInvoiceCostWhereInput = {};
    if (query.payment === 'UNPAID') paymentWhere = { payments: { none: { deletedAt: null } } };
    else if (query.payment !== undefined) {
      paymentWhere = { id: { in: await costIdsByPayment(db, auth.tenantId, query.payment) } };
    }

    const needle = query.search;
    const invoicedOn = invoiceDayFilter(query);
    const where: Prisma.DebitInvoiceCostWhereInput = {
      deletedAt: null,
      debitInvoice: {
        status: 'ISSUED',
        deletedAt: null,
        ...(invoicedOn === undefined ? {} : { invoiceDate: invoicedOn }),
      },
      ...paymentWhere,
      ...(query.partyType === undefined ? {} : { partyType: query.partyType }),
      ...(needle === undefined
        ? {}
        : {
            OR: [
              { supplierInvoiceNo: { contains: needle, mode: 'insensitive' } },
              { debitInvoice: { code: { contains: needle, mode: 'insensitive' } } },
              { debitInvoice: { shipment: { code: { contains: needle, mode: 'insensitive' } } } },
              { carrier: { name: { contains: needle, mode: 'insensitive' } } },
              { agent: { name: { contains: needle, mode: 'insensitive' } } },
              { vendor: { name: { contains: needle, mode: 'insensitive' } } },
            ],
          }),
    };

    const sortable: Record<string, Prisma.DebitInvoiceCostOrderByWithRelationInput> = {
      date: { debitInvoice: { invoiceDate: query.sortOrder } },
      amount: { totalAmountBase: query.sortOrder },
    };

    const [found, counted] = await Promise.all([
      db.debitInvoiceCost.findMany({
        where,
        // A register of documents: newest first.
        orderBy: sortable[query.sortBy ?? ''] ?? { id: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          partyType: true,
          carrierId: true,
          agentId: true,
          vendorId: true,
          supplierInvoiceNo: true,
          currencyCode: true,
          conversionRate: true,
          totalAmount: true,
          totalAmountBase: true,
          carrier: { select: { name: true } },
          agent: { select: { name: true } },
          vendor: { select: { name: true } },
          lines: {
            where: { deletedAt: null },
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: { costHeadName: true, quantity: true, containerSizeName: true },
          },
          debitInvoice: {
            select: { id: true, code: true, invoiceDate: true, shipment: { select: { code: true } } },
          },
          payments: { where: { deletedAt: null }, select: { amount: true } },
        },
      }),
      db.debitInvoiceCost.count({ where }),
    ]);
    return { rows: found, total: counted };
  });

  const data: CreditInvoiceRow[] = rows.map((row) => {
    const paid = paymentOf(row.totalAmount, row.payments);
    const partyType = row.partyType as SupplierPartyType;
    const partyId = row.carrierId ?? row.agentId ?? row.vendorId;
    const name =
      partyType === 'CARRIER' ? row.carrier?.name : partyType === 'AGENT' ? row.agent?.name : row.vendor?.name;
    return {
      id: row.id.toString(),
      debitInvoiceId: row.debitInvoice.id.toString(),
      debitInvoiceCode: row.debitInvoice.code,
      bookingCode: row.debitInvoice.shipment?.code ?? null,
      date: day(row.debitInvoice.invoiceDate) ?? '',
      supplierInvoiceNo: row.supplierInvoiceNo,
      partyType,
      partyId: partyId?.toString() ?? '',
      partyName: name ?? '—',
      description: `${describeLines(row.lines)} — ${row.debitInvoice.shipment?.code ?? row.debitInvoice.code}`,
      currencyCode: row.currencyCode,
      amount: money(row.totalAmount),
      conversionRate: row.conversionRate.toString(),
      amountBase: money(row.totalAmountBase),
      paidAmount: money(paid.received),
      outstandingAmount: money(paid.outstanding),
      paymentStatus: paid.status,
      deletable: row.payments.length === 0,
    };
  });

  const payload: ApiSuccess<CreditInvoiceRow[]> = {
    success: true,
    data,
    meta: buildMeta(query.page, query.limit, total),
  };
  res.json(payload);
});

/*
 * Create New (client, 2026-10-21; §14.17): a supplier's bill entered from the
 * list, onto the issued debit invoice it is for. It adds a cost block — what
 * the invoice's own Buying section does — so, like the list's Edit and
 * Delete, it takes the grant that does that there. Registered before
 * `/credit-invoices/:id`, which would otherwise read "options" as an id.
 */

/** The form's lookup lists: what a cost block draws from. */
accountsRouter.get(
  '/credit-invoices/options',
  requirePermission(`${INVOICE}.EDIT`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const data = await withTenant(auth.tenantId, (db) => costOptionsFor(db, auth.tenantId));
    const payload: ApiSuccess<CostOptionsDto> = { success: true, data };
    res.json(payload);
  },
);

/**
 * "Debit Invoice No": the issued invoices a bill can go on, newest first. A
 * draft's costs are entered on the draft, and a cancelled invoice takes none.
 */
accountsRouter.get(
  '/credit-invoices/debit-invoices',
  requirePermission(`${INVOICE}.EDIT`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const { search } = creditInvoiceTargetQuerySchema.parse(req.query);
    const rows = await withTenant(auth.tenantId, (db) =>
      db.debitInvoice.findMany({
        where: {
          deletedAt: null,
          status: 'ISSUED',
          ...(search === undefined
            ? {}
            : {
                OR: [
                  { code: { contains: search, mode: 'insensitive' } },
                  { customer: { name: { contains: search, mode: 'insensitive' } } },
                  { shipment: { code: { contains: search, mode: 'insensitive' } } },
                ],
              }),
        },
        orderBy: [{ invoiceDate: 'desc' }, { id: 'desc' }],
        take: 50,
        select: {
          id: true,
          code: true,
          invoiceDate: true,
          customer: { select: { name: true } },
          shipment: { select: { code: true } },
        },
      }),
    );
    const data: CreditInvoiceTargetDto[] = rows.map((r) => ({
      id: r.id.toString(),
      code: r.code,
      invoiceDate: day(r.invoiceDate) ?? '',
      customerName: r.customer.name,
      bookingCode: r.shipment?.code ?? null,
    }));
    const payload: ApiSuccess<CreditInvoiceTargetDto[]> = { success: true, data };
    res.json(payload);
  },
);

accountsRouter.post(
  '/credit-invoices',
  requirePermission(`${INVOICE}.EDIT`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const input = creditInvoiceCreateSchema.parse(req.body);

    const data = await withTenant(auth.tenantId, async (db): Promise<CreditInvoiceCreatedDto> => {
      const base = await requireBase(db, auth.tenantId);
      const invoice = await db.debitInvoice.findFirst({
        where: { id: BigInt(input.debitInvoiceId), deletedAt: null },
        select: { id: true, code: true, status: true },
      });
      if (invoice === null) throw HttpError.badRequest('That debit invoice is not available.');
      if (invoice.status !== 'ISSUED') {
        throw new HttpError(
          409,
          'NOT_ISSUED',
          invoice.status === 'DRAFT'
            ? `${invoice.code} is still a draft. Add the cost on the invoice itself; it becomes a credit invoice once the invoice is sent.`
            : `${invoice.code} was cancelled and cannot take a credit invoice.`,
        );
      }
      const id = await addCostBlock(db, {
        tenantId: auth.tenantId,
        userId: auth.userId,
        invoiceId: invoice.id,
        block: input.cost,
        base,
      });
      await retotalInvoice(db, invoice.id);
      return { id: id.toString(), debitInvoiceId: invoice.id.toString(), debitInvoiceCode: invoice.code };
    });

    const payload: ApiSuccess<CreditInvoiceCreatedDto> = { success: true, data };
    res.status(201).json(payload);
  },
);

/**
 * The number on the list (column C), opened: the supplier's invoice line by
 * line, and what has been paid against it. The list's own grant, and the
 * list's own rows — a block on an invoice that was never sent, or was
 * cancelled, is not a credit invoice (§14.2).
 */
accountsRouter.get('/credit-invoices/:id', requirePermission(`${CREDIT}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'credit invoice');

  const { cost, base } = await withTenant(auth.tenantId, async (db) => {
    const [found, currency] = await Promise.all([
      db.debitInvoiceCost.findFirst({
        where: { id, deletedAt: null, debitInvoice: { status: 'ISSUED', deletedAt: null } },
        select: {
          id: true,
          partyType: true,
          carrierId: true,
          agentId: true,
          vendorId: true,
          supplierInvoiceNo: true,
          supplierInvoiceFile: true,
          currencyCode: true,
          conversionRate: true,
          totalAmount: true,
          totalAmountBase: true,
          carrier: { select: { name: true } },
          agent: { select: { name: true } },
          vendor: { select: { name: true } },
          lines: {
            where: { deletedAt: null },
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: LINE_SELECT,
          },
          debitInvoice: {
            select: {
              id: true,
              code: true,
              invoiceDate: true,
              customer: { select: { name: true } },
              shipment: { select: { code: true } },
            },
          },
          payments: {
            where: { deletedAt: null },
            orderBy: [{ paymentDate: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              paymentDate: true,
              amount: true,
              amountBase: true,
              journalEntry: { select: { id: true, code: true } },
            },
          },
        },
      }),
      baseCurrency(db, auth.tenantId),
    ]);
    if (found === null) throw HttpError.notFound('Credit invoice not found.');
    return { cost: found, base: currency };
  });

  const paid = paymentOf(cost.totalAmount, cost.payments);
  const partyType = cost.partyType as SupplierPartyType;
  const partyId = cost.carrierId ?? cost.agentId ?? cost.vendorId;
  const name =
    partyType === 'CARRIER' ? cost.carrier?.name : partyType === 'AGENT' ? cost.agent?.name : cost.vendor?.name;

  const data: CreditInvoiceDto = {
    id: cost.id.toString(),
    supplierInvoiceNo: cost.supplierInvoiceNo,
    supplierInvoiceFileName: cost.supplierInvoiceFile === null ? null : displayNameFromKey(cost.supplierInvoiceFile),
    partyType,
    partyId: partyId?.toString() ?? '',
    partyName: name ?? '—',
    debitInvoiceId: cost.debitInvoice.id.toString(),
    debitInvoiceCode: cost.debitInvoice.code,
    bookingCode: cost.debitInvoice.shipment?.code ?? null,
    customerName: cost.debitInvoice.customer.name,
    date: day(cost.debitInvoice.invoiceDate) ?? '',
    currencyCode: cost.currencyCode,
    conversionRate: cost.conversionRate.toString(),
    baseCurrencyCode: base === null ? '' : isoOf(base),
    lines: cost.lines.map((l) => lineDto(l, cost.conversionRate)),
    totalAmount: money(cost.totalAmount),
    totalAmountBase: money(cost.totalAmountBase),
    paidAmount: money(paid.received),
    outstandingAmount: money(paid.outstanding),
    paymentStatus: paid.status,
    payments: cost.payments.map((p) => ({
      id: p.id.toString(),
      paymentDate: day(p.paymentDate) ?? '',
      amount: money(p.amount),
      amountBase: money(p.amountBase),
      journalEntryId: p.journalEntry.id.toString(),
      journalEntryCode: p.journalEntry.code,
    })),
  };

  const payload: ApiSuccess<CreditInvoiceDto> = { success: true, data };
  res.json(payload);
});

/**
 * The sheet's `Delete` (J8): the supplier's invoice comes off the debit
 * invoice it was recorded on — exactly what removing the block on the invoice
 * does, so it is guarded by the grant that does that (§14.2). Soft, like every
 * removed line here, and refused once anything has been paid against it.
 */
accountsRouter.delete(
  '/credit-invoices/:id',
  requirePermission(`${INVOICE}.EDIT`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'credit invoice');

    await withTenant(auth.tenantId, async (db) => {
      const cost = await db.debitInvoiceCost.findFirst({
        where: { id, deletedAt: null },
        select: {
          id: true,
          debitInvoiceId: true,
          supplierInvoiceNo: true,
          debitInvoice: { select: { code: true, status: true, deletedAt: true } },
          _count: { select: { payments: { where: { deletedAt: null } } } },
        },
      });
      if (cost === null || cost.debitInvoice.deletedAt !== null) throw HttpError.notFound('Credit invoice not found.');
      if (!costEditable(cost.debitInvoice)) {
        throw new HttpError(409, 'INVOICE_CANCELLED', `${cost.debitInvoice.code} was cancelled and cannot be changed.`);
      }
      if (cost._count.payments > 0) {
        throw new HttpError(
          409,
          'CREDIT_INVOICE_PAID',
          `${cost.supplierInvoiceNo ?? 'That supplier invoice'} has been paid against, so it cannot be ` +
            'removed. Cancel the payment voucher first.',
        );
      }
      const gone = { deletedAt: new Date(), isActive: false, updatedBy: auth.userId };
      await db.debitInvoiceCostLine.updateMany({ where: { debitInvoiceCostId: id, deletedAt: null }, data: gone });
      await db.debitInvoiceCost.update({ where: { id }, data: gone });
      await retotalInvoice(db, cost.debitInvoiceId);
    });

    const payload: ApiSuccess<{ deleted: true }> = { success: true, data: { deleted: true } };
    res.json(payload);
  },
);

// ===========================================================================
// Shipment Profitability (sheet `Shipment Profitabilit`, Menu M14)
// docs/DESIGN-UPDATE-2026-10-04.md §8
// ===========================================================================

/**
 * Read-only. Two guards, both required: the screen's own VIEW, and §3.9's
 * VIEW_BUY_PRICE — every figure on this list but Revenue is a buy price, so a
 * user the invoice hides costs from is not shown them here either.
 *
 * A booking with no issued invoice is absent: it has billed nothing, so there
 * is no margin to measure yet. Awaiting Freight Inv is where those wait.
 */
accountsRouter.get(
  '/shipment-profitability',
  requirePermission(`${PROFITABILITY}.VIEW`),
  requirePermission(`${INVOICE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const query = shipmentProfitabilityQuerySchema.parse(req.query);

    const { figures, bookings, currencyCode } = await withTenant(auth.tenantId, async (db) => {
      const found = await profitabilityPage(
        db,
        auth.tenantId,
        { search: query.search, shipmentType: query.shipmentType, from: query.from, to: query.to },
        { by: query.sortBy ?? 'code', order: query.sortOrder },
        { page: query.page, limit: query.limit },
      );
      const [details, base] = await Promise.all([
        db.shipment.findMany({
          where: { id: { in: found.rows.map((r) => r.shipmentId) } },
          select: {
            id: true,
            code: true,
            status: true,
            shipmentType: true,
            loadingType: true,
            customer: { select: { name: true } },
            quotation: { select: { id: true, code: true } },
            pol: { select: { name: true, portCode: true } },
            pod: { select: { name: true, portCode: true } },
            // CR-005: the advise that holds the booking now. Its HBL / HAWB is
            // the number the BL draft copies, so it is the BL No either way.
            adviseBookings: {
              where: { releasedAt: null, deletedAt: null },
              select: { advise: { select: { houseBlNo: true } } },
              take: 1,
            },
          },
        }),
        baseCurrency(db, auth.tenantId),
      ]);
      return { figures: found, bookings: details, currencyCode: base === null ? '' : isoOf(base) };
    });

    const byId = new Map(bookings.map((b) => [b.id.toString(), b]));
    const data: ShipmentProfitabilityRow[] = figures.rows.flatMap((figure) => {
      const booking = byId.get(figure.shipmentId.toString());
      if (booking === undefined) return [];
      return [
        {
          shipmentId: booking.id.toString(),
          bookingCode: booking.code,
          bookingStatus: booking.status,
          quotationId: booking.quotation.id.toString(),
          quotationCode: booking.quotation.code,
          blNo: booking.adviseBookings[0]?.advise.houseBlNo ?? null,
          customerName: booking.customer.name,
          shipmentType: booking.shipmentType,
          loadingType: booking.loadingType,
          polCode: booking.pol.portCode,
          polName: booking.pol.name,
          podCode: booking.pod.portCode,
          podName: booking.pod.name,
          currencyCode,
          revenue: money(figure.revenue),
          cost: money(figure.cost),
          gp: money(figure.revenue.minus(figure.cost)),
          gpPercent: gpPercentOf(figure.revenue, figure.cost),
        },
      ];
    });

    const payload: ApiSuccess<ShipmentProfitabilityRow[]> = {
      success: true,
      data,
      meta: {
        ...buildMeta(query.page, query.limit, figures.total),
        // The foot row: the whole filtered list, so a period's GP % is its
        // total GP over its total revenue — not an average of the rows'.
        totals: {
          revenue: money(figures.revenue),
          cost: money(figures.cost),
          gp: money(figures.revenue.minus(figures.cost)),
          gpPercent: gpPercentOf(figures.revenue, figures.cost) ?? '',
        },
      },
    };
    res.json(payload);
  },
);
