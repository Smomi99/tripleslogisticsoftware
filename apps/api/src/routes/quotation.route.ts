import {
  type ApiSuccess,
  buildMeta,
  inquiryFollowupInputSchema,
  type InquiryFollowupDto,
  type QuotationCommodityDto,
  type QuotationCostsDto,
  quotationCostsSaveSchema,
  quotationCreateSchema,
  type QuotationCreatedDto,
  type QuotationDto,
  quotationCanCancel,
  quotationCanChange,
  quotationCancelSchema,
  type QuotationLineDto,
  type QuotationListItemDto,
  quotationListQuerySchema,
  type QuotationRecipientDto,
  quotationSendSchema,
  type QuotationStatus,
  quotationUpdateSchema,
  quotationNotes,
  QUOTATION_ONE_CURRENCY,
  loadingTypeLabel,
} from '@ff/shared';
import { Router } from 'express';

import { amountInWords } from '../lib/amount-in-words';
import { recordAudit } from '../lib/audit';
import { CODE_RETRY_LIMIT, isUniqueViolation } from '../lib/codes';
import { isoCurrency } from '../lib/currency-label';
import { baseCurrency, resolveRate, resolveRates } from '../lib/currency-rate';
import { excludeInactive, inactiveMasters } from '../lib/master-visibility';
import { nextQuotationNo, seriesYearOf } from '../lib/inquiry-no';
import { HttpError } from '../lib/http-error';
import { Prisma } from '../generated/prisma/client';
import { costOptionsFor } from '../lib/cost-options';
import {
  copyQuotationCosts,
  loadQuotationCosts,
  quotationCostDto,
  quotationCostPrefill,
  writeQuotationCosts,
} from '../lib/quotation-cost';
import { pullQuotationLines } from '../lib/quotation-pull';
import { parseId, parseRefId } from '../lib/request';
import { queueMail } from '../lib/email-queue';
import { letterheadOf, logoOf } from '../lib/letterhead';
import { renderQuotationPdf } from '../lib/quotation-pdf';
import { renderRequiredContainer } from '../lib/render-volumes';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { type AuthContext, authenticate } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';

/**
 * §6.5 and §6.7 — the quotation, and the list of them.
 *
 * The document that leaves the building. Three rules run through every handler
 * here and are worth stating once:
 *
 *  1. Money is snapshotted onto the line, never joined (§2.2). A quotation
 *     issued today must read the same next year.
 *  2. The conversion rate is frozen at creation and editable only before the
 *     quotation is sent (§5.4). After that it is part of an offer somebody
 *     holds us to.
 *  3. Editing a SENT quotation does not edit it — it issues revision 2 and
 *     supersedes revision 1 (§5.3 rule 8). Both are kept and the number is
 *     never reused. An ACCEPTED quotation is revised the same way once every
 *     booking raised from it has been cancelled (MODULE_BOOKING_CARGO §5.6).
 */

export const quotationRouter: Router = Router();
quotationRouter.use(authenticate);

const FEATURE = 'CUSTOMER_SERVICE.QUOTATION';
const LINE_FEATURE = 'CUSTOMER_SERVICE.QUOTATION_LINE';

const QUOTATION_INCLUDE = {
  inquiry: { select: { code: true } },
  customer: { select: { name: true } },
  pol: { select: { name: true, portCode: true } },
  pod: { select: { name: true, portCode: true } },
  goodsType: { select: { name: true } },
  tos: { select: { name: true } },
  mode: { select: { name: true } },
  carrier: { select: { name: true } },
  firstVessel: { select: { name: true } },
  localCurrency: { select: { currency: true } },
  commodities: {
    where: { isActive: true },
    select: { id: true, commodityItemId: true, commodityName: true, hsCode: true },
  },
  recipients: {
    where: { isActive: true },
    select: { id: true, email: true, kind: true, source: true },
  },
  lines: {
    where: { deletedAt: null },
    orderBy: [{ lineGroup: 'asc' }, { sortOrder: 'asc' }],
    select: {
      id: true,
      lineGroup: true,
      sortOrder: true,
      costHeadId: true,
      costHeadName: true,
      containerSizeId: true,
      containerSizeName: true,
      costUnitId: true,
      unitName: true,
      quantity: true,
      sellingPrice: true,
      currencyId: true,
      currencyCode: true,
      totalAmount: true,
      conversionRate: true,
      billAmountLocal: true,
      source: true,
      // Carried so a revision, and a save that round-trips the grid, can keep
      // an AUTO line's provenance. Without it the line is indistinguishable
      // from one somebody typed — and quotation_line_auto_has_source_ck, quite
      // rightly, refuses to store it as AUTO.
      priceSourceRateLineId: true,
      priceSourceLocalChargeId: true,
      remarks: true,
    },
  },
  // The bookings raised from this revision decide whether it can still change.
  shipments: {
    where: { deletedAt: null },
    orderBy: { id: 'asc' },
    select: { id: true, code: true, status: true },
  },
} satisfies Prisma.QuotationInclude;

type QuotationRow = Prisma.QuotationGetPayload<{ include: typeof QUOTATION_INCLUDE }>;

const day = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;
const num = (value: Prisma.Decimal | null) => value?.toString() ?? null;

function lineToDto(row: QuotationRow['lines'][number]): QuotationLineDto {
  return {
    id: row.id.toString(),
    lineGroup: row.lineGroup,
    sortOrder: row.sortOrder,
    costHeadId: row.costHeadId.toString(),
    costHeadName: row.costHeadName,
    containerSizeId: row.containerSizeId?.toString() ?? null,
    containerSizeName: row.containerSizeName,
    costUnitId: row.costUnitId?.toString() ?? null,
    unitName: row.unitName,
    quantity: row.quantity.toString(),
    sellingPrice: row.sellingPrice.toString(),
    currencyId: row.currencyId.toString(),
    currencyCode: row.currencyCode,
    totalAmount: num(row.totalAmount) ?? '0',
    conversionRate: row.conversionRate.toString(),
    billAmountLocal: num(row.billAmountLocal) ?? '0',
    source: row.source,
    remarks: row.remarks,
  };
}

function toDto(row: QuotationRow): QuotationDto {
  const totals = currencyTotals(row.lines);
  /*
    Stored words win; computed words fill the gap.

    The migration cleared the words on quotations that named the wrong
    currency — they read "US Dollars" on charges that were never dollars.
    Rather than leaving those documents with a blank line until somebody
    happens to re-save them, they are spelled here from the stored total,
    which is deterministic: same figure in, same words out, so nothing on an
    issued document moves (§2.2).
  */
  const words =
    totals.totalCurrencyCode === null
      ? // No single currency, so no single amount to spell — whatever is
        // stored names a currency this quotation is not wholly in, and stale
        // words on a document are worse than none.
        null
      : (row.amountInWords ??
        amountInWords(num(row.totalAmountUsd) ?? '0', totals.totalCurrencyCode));

  return {
    id: row.id.toString(),
    code: row.code,
    revisionNo: row.revisionNo,
    inquiryId: row.inquiryId.toString(),
    inquiryCode: row.inquiry.code,
    quotationDate: day(row.quotationDate) ?? '',
    validityDate: day(row.validityDate),

    customerId: row.customerId.toString(),
    customerName: row.customer.name,
    shipmentType: row.shipmentType,
    movementType: row.movementType,
    polId: row.polId.toString(),
    polName: row.pol?.name ?? null,
    polCode: row.pol?.portCode ?? null,
    podId: row.podId.toString(),
    podName: row.pod?.name ?? null,
    podCode: row.pod?.portCode ?? null,
    goodsTypeId: row.goodsTypeId?.toString() ?? null,
    goodsTypeName: row.goodsType?.name ?? null,
    placeOfReceipt: row.placeOfReceipt,
    loadingType: row.loadingType,
    tosId: row.tosId?.toString() ?? null,
    tosName: row.tos?.name ?? null,
    modeId: row.modeId?.toString() ?? null,
    modeName: row.mode?.name ?? null,

    carrierId: row.carrierId.toString(),
    carrierName: row.carrier?.name ?? null,
    firstVesselId: row.firstVesselId?.toString() ?? null,
    firstVesselName: row.firstVessel?.name ?? null,
    transitType: row.transitType,
    etd: day(row.etd),
    eta: day(row.eta),

    localCurrencyId: row.localCurrencyId.toString(),
    localCurrencyCode: isoCurrency(row.localCurrency?.currency ?? '') ?? null,
    conversionRate: row.conversionRate.toString(),
    printsConvertedTotal: row.printsConvertedTotal,

    sourceAgentQuoteId: row.sourceAgentQuoteId?.toString() ?? null,

    totalAmountUsd: num(row.totalAmountUsd),
    totalAmountLocal: num(row.totalAmountLocal),
    amountInWords: words,
    ...totals,

    status: row.status,
    sentAt: row.sentAt?.toISOString() ?? null,

    bookings: row.shipments.map((b) => ({ id: b.id.toString(), code: b.code, status: b.status })),
    editable: quotationCanChange(
      row.status,
      row.shipments.map((b) => b.status),
    ),
    cancellable: quotationCanCancel(
      row.status,
      row.shipments.map((b) => b.status),
    ),
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancelReason: row.cancelReason,

    commodities: row.commodities.map<QuotationCommodityDto>((c) => ({
      id: c.id.toString(),
      commodityItemId: c.commodityItemId.toString(),
      commodityName: c.commodityName,
      hsCode: c.hsCode,
    })),
    lines: row.lines.map(lineToDto),
    recipients: row.recipients.map<QuotationRecipientDto>((r) => ({
      id: r.id.toString(),
      email: r.email,
      kind: r.kind,
      source: r.source,
    })),
  };
}

/**
 * Totals, recomputed from the lines and stored on the header (§5.3 rule 6).
 *
 * Read back from the database rather than added up from what the caller sent:
 * total_amount and bill_amount_local are GENERATED columns, so Postgres is the
 * only thing that has actually done this arithmetic, and the PDF should agree
 * with it rather than with a second opinion computed here.
 */
async function retotal(db: TenantDb, quotationId: bigint): Promise<void> {
  const rows = await db.quotationLine.findMany({
    where: { quotationId, deletedAt: null },
    select: { totalAmount: true, billAmountLocal: true, currencyCode: true },
  });

  const usd = rows.reduce(
    (sum, r) => sum.plus(r.totalAmount ?? 0),
    new Prisma.Decimal(0),
  );
  const local = rows.reduce(
    (sum, r) => sum.plus(r.billAmountLocal ?? 0),
    new Prisma.Decimal(0),
  );

  /*
    The words name the currency the charges are actually in.

    They used to say "US Dollars" whatever the lines held, because
    amountInWords defaults to USD and nobody passed the second argument — so a
    quotation of BDT 1,150 went out reading "US Dollars One thousand one
    hundred and fifty only", overstating itself by two orders of magnitude on
    the one line of a document that exists to be the arbiter when the digits
    are disputed.

    When the charges do not share a currency there is no single amount to
    spell, so there are no words: the document prints a subtotal per currency
    instead, and inventing a total across them would be worse than silence.
  */
  const codes = new Set(rows.map((r) => r.currencyCode).filter((c): c is string => !!c));
  const single = codes.size === 1 ? [...codes][0]! : null;

  await db.quotation.update({
    where: { id: quotationId },
    data: {
      totalAmountUsd: usd,
      totalAmountLocal: local,
      amountInWords: single === null ? null : amountInWords(usd.toString(), single),
    },
  });
}

/**
 * The total as a line of text: "USD 2,121.0000", or every currency's subtotal
 * when the charges do not share one. Used wherever the figure is announced
 * rather than laid out — the email, and its plain-text fallback.
 */
function quotationTotalText(dto: QuotationDto): string {
  if (dto.totalsByCurrency.length === 0) return 'USD 0.0000';
  return dto.totalsByCurrency.map((t) => `${t.currencyCode} ${t.amount}`).join(' + ');
}

/** The charges grouped by what they are priced in — see QuotationDto. */
function currencyTotals(
  lines: { currencyCode: string | null; totalAmount: Prisma.Decimal | null }[],
): { totalCurrencyCode: string | null; totalsByCurrency: { currencyCode: string; amount: string }[] } {
  const byCode = new Map<string, Prisma.Decimal>();
  for (const line of lines) {
    const code = line.currencyCode ?? '';
    if (code === '') continue;
    byCode.set(code, (byCode.get(code) ?? new Prisma.Decimal(0)).plus(line.totalAmount ?? 0));
  }
  const totalsByCurrency = [...byCode.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    // toString, not toFixed: every other money field on this DTO is rendered
    // by `num` the same way, and a second format would show up as two
    // different-looking totals for the same figure.
    .map(([currencyCode, amount]) => ({ currencyCode, amount: amount.toString() }));

  return {
    totalCurrencyCode: totalsByCurrency.length === 1 ? totalsByCurrency[0]!.currencyCode : null,
    totalsByCurrency,
  };
}

/**
 * §7's VIEW_ALL: without it you see the quotations you raised, and the ones on
 * inquiries you are the salesman for.
 *
 * The employee id comes from the user row rather than the token, the same way
 * the inquiry's own scope clause reads it — a token outlives a reassignment.
 */
/**
 * The quotations a person may see — or, with `own`, only their own even when
 * they may see everyone's: the ones they made, or sold through the inquiry.
 */
export async function scopeFor(db: TenantDb, auth: AuthContext, own = false): Promise<Prisma.QuotationWhereInput> {
  if (!own && (auth.isSuperadmin || auth.permissions.has(`${FEATURE}.VIEW_ALL`))) return {};

  const user = await db.user.findFirst({
    where: { id: auth.userId },
    select: { employeeId: true },
  });

  if (user?.employeeId == null) return { createdBy: auth.userId };
  return {
    OR: [{ createdBy: auth.userId }, { inquiry: { salesmanId: user.employeeId } }],
  };
}

async function findScoped(db: TenantDb, auth: AuthContext, id: bigint): Promise<QuotationRow> {
  const row = await db.quotation.findFirst({
    where: { id, deletedAt: null, ...(await scopeFor(db, auth)) },
    include: QUOTATION_INCLUDE,
  });
  if (row === null) throw HttpError.notFound('That quotation no longer exists.');
  return row;
}

/**
 * POST /api/tenant/cs/quotations
 *
 * §5.3 rules 1–3: the inquiry is mandatory, its header is copied down, and the
 * lines are pulled from the price table. Copied, not referenced — §5.3 rule 2
 * says edits here do not write back to the inquiry, and §2.2 says the document
 * must not move when the inquiry does.
 */
quotationRouter.post('/quotations', requirePermission(`${FEATURE}.CREATE`), async (req, res) => {
  const auth = req.auth!;
  const input = quotationCreateSchema.parse(req.body);
  const inquiryId = parseId(input.inquiryId, 'inquiry');

  const created = await withTenant(auth.tenantId, async (db) => {
    const inquiry = await db.inquiry.findFirst({
      where: { id: inquiryId, deletedAt: null },
      select: {
        id: true,
        code: true,
        customerId: true,
        shipmentType: true,
        movementType: true,
        polId: true,
        podId: true,
        goodsTypeId: true,
        placeOfReceipt: true,
        loadingType: true,
        tosId: true,
        modeId: true,
        status: true,
        commodities: {
          where: { isActive: true },
          select: {
            commodityItemId: true,
            hsCode: true,
            commodityItem: { select: { name: true } },
          },
        },
      },
    });
    if (inquiry === null) throw HttpError.notFound('That inquiry no longer exists.');
    if (inquiry.status === 'CANCELLED') {
      throw HttpError.conflict(`${inquiry.code} was cancelled and cannot be quoted.`);
    }

    /*
     * §5.4 — the booking rate, frozen here and never re-read. The rate today
     * is what the workspace books at; the quotation is what it was worth the
     * day we committed to it.
     *
     * Through resolveRate, not `currency.conversion` (fixed 2026-09-08). That
     * column is the built-in default, and a workspace setting its own rate on
     * Settings → Currency was writing it to currency_rate_history where
     * nothing outside that screen ever read it. A team could put BDT/USD at
     * 122 and every quotation would still bill at the system's 120 — the rate
     * captured, displayed, and quietly ignored.
     */
    /*
      The form stopped asking which currency to bill in. A quotation is priced
      in whatever its charges are priced in, and anything converted is taken
      against the workspace base — so the base is what a quotation is raised
      against unless a caller names something else.
    */
    let currencyId: bigint;
    if (input.localCurrencyId == null) {
      const base = await baseCurrency(db, auth.tenantId);
      if (base === null) {
        throw HttpError.conflict(
          'This workspace has not set a base currency yet, so a quotation has ' +
            'nothing to be raised against. Set one on Settings → Currency.',
        );
      }
      currencyId = base.id;
    } else {
      currencyId = parseRefId(input.localCurrencyId, 'currency');
    }
    const currency = await db.currency.findFirst({
      where: { id: currencyId, deletedAt: null },
      select: { id: true },
    });
    if (currency === null) throw HttpError.notFound('That currency no longer exists.');
    const conversionRate = (await resolveRate(db, auth.tenantId, currencyId)).rate;

    const carrierId = parseRefId(input.carrierId, 'carrier');
    const quotationDate = new Date(`${input.quotationDate}T00:00:00.000Z`);

    const pulled = await pullQuotationLines(db, {
      tenantId: auth.tenantId,
      polId: inquiry.polId,
      podId: inquiry.podId,
      goodsTypeId: inquiry.goodsTypeId,
      carrierId,
      inquiryId: inquiry.id,
      freightCostHeadId:
        input.freightCostHeadId === null || input.freightCostHeadId === undefined
          ? null
          : parseRefId(input.freightCostHeadId, 'cost head'),
    });

    /*
      The price list can disagree with itself: freight in USD, THC in taka.
      pullQuotationLines has already put the odd charges into the freight's
      currency (owner, 2026-12-22), so the lines arrive in one; what it
      converted goes back to the screen, which says so.
    */

    // Addresses default from the customer, per the client's own note on the
    // wireframe: "email id automatically come from customer table".
    const contacts = await db.customerPic.findMany({
      where: { customerId: inquiry.customerId, deletedAt: null, isActive: true },
      select: { email: true },
    });
    const emails = [...new Set(contacts.map((c) => c.email).filter((e): e is string => !!e))];

    for (let attempt = 0; attempt < CODE_RETRY_LIMIT; attempt += 1) {
      const seriesYear = seriesYearOf(quotationDate);
      const code = await nextQuotationNo(db, auth.tenantId, seriesYear);
      try {
        const made = await db.quotation.create({
          data: {
            tenantId: auth.tenantId,
            code,
            seriesYear,
            inquiryId: inquiry.id,
            quotationDate,
            validityDate:
              input.validityDate == null ? null : new Date(`${input.validityDate}T00:00:00.000Z`),
            customerId: inquiry.customerId,
            shipmentType: inquiry.shipmentType,
            movementType: inquiry.movementType,
            polId: inquiry.polId,
            podId: inquiry.podId,
            goodsTypeId: inquiry.goodsTypeId,
            placeOfReceipt: inquiry.placeOfReceipt,
            loadingType: inquiry.loadingType,
            tosId: inquiry.tosId,
            modeId: inquiry.modeId,
            carrierId,
            firstVesselId:
              input.firstVesselId == null ? null : parseRefId(input.firstVesselId, 'vessel'),
            transitType: input.transitType ?? null,
            etd: input.etd == null ? null : new Date(`${input.etd}T00:00:00.000Z`),
            eta: input.eta == null ? null : new Date(`${input.eta}T00:00:00.000Z`),
            localCurrencyId: currency.id,
            conversionRate,
            sourceAgentQuoteId:
              input.sourceAgentQuoteId == null
                ? null
                : parseRefId(input.sourceAgentQuoteId, 'agent quote'),
            createdBy: auth.userId,
            updatedBy: auth.userId,
            commodities: {
              create: inquiry.commodities.map((c) => ({
                commodityItemId: c.commodityItemId,
                commodityName: c.commodityItem?.name ?? '—',
                hsCode: c.hsCode,
              })),
            },
            recipients: {
              create: emails.map((email) => ({
                email,
                kind: 'TO' as const,
                source: 'CUSTOMER' as const,
                createdBy: auth.userId,
              })),
            },
            lines: {
              create: pulled.lines.map((line) => ({
                lineGroup: line.lineGroup,
                sortOrder: line.sortOrder,
                costHeadId: line.costHeadId,
                costHeadName: line.costHeadName,
                containerSizeId: line.containerSizeId,
                containerSizeName: line.containerSizeName,
                costUnitId: line.costUnitId,
                unitName: line.unitName,
                quantity: line.quantity,
                sellingPrice: line.sellingPrice,
                currencyId: line.currencyId,
                currencyCode: line.currencyCode,
                conversionRate,
                source: line.source,
                priceSourceRateLineId: line.priceSourceRateLineId,
                priceSourceLocalChargeId: line.priceSourceLocalChargeId,
                createdBy: auth.userId,
                updatedBy: auth.userId,
              })),
            },
          },
          select: { id: true },
        });
        return { id: made.id, convertedCharges: pulled.convertedCharges };
      } catch (caught) {
        // Two callers raced for the same number. The unique index is the real
        // guarantee; this just goes round again.
        if (isUniqueViolation(caught) && attempt < CODE_RETRY_LIMIT - 1) continue;
        throw caught;
      }
    }
    throw HttpError.conflict('Could not allocate a quotation number. Try again.');
  });

  const converted = created.convertedCharges;
  await withTenant(auth.tenantId, (db) => retotal(db, created.id));
  const row = await withTenant(auth.tenantId, (db) => findScoped(db, auth, created.id));

  await recordAudit({
    tenantId: auth.tenantId,
    action: 'CREATE',
    tableName: 'quotation',
    recordId: created.id,
    actorId: auth.userId,
    details: {
      inquiryId: inquiryId.toString(),
      // What the price list said before it was converted, kept with the record.
      ...(converted.length === 0
        ? {}
        : {
            convertedCharges: converted.map(
              (c) =>
                `${c.costHeadName}${c.containerSizeName === null ? '' : ` (${c.containerSizeName})`}: ` +
                `${c.fromCurrencyCode} ${c.fromAmount} → ${c.toCurrencyCode} ${c.toAmount} ` +
                `at 1 ${c.rateUnit} = ${c.rate} ${c.rateOf}`,
            ),
          }),
    },
  });

  const payload: ApiSuccess<QuotationCreatedDto> = {
    success: true,
    data: {
      ...toDto(row),
      convertedCharges: converted.map((c) => ({
        costHeadName: c.costHeadName,
        containerSizeName: c.containerSizeName,
        fromCurrencyCode: c.fromCurrencyCode,
        fromAmount: c.fromAmount.toString(),
        toCurrencyCode: c.toCurrencyCode,
        toAmount: c.toAmount.toString(),
        rateUnit: c.rateUnit,
        rate: c.rate.toString(),
        rateOf: c.rateOf,
      })),
    },
  };
  res.status(201).json(payload);
});


/**
 * GET /api/tenant/cs/quotation-options
 *
 * Everything the §6.5 form needs to render its dropdowns, in one round trip.
 *
 * The inquiry list here is deliberately narrow: an inquiry that has been won,
 * lost or cancelled is not something to raise a new price against, and offering
 * it would invite exactly that mistake.
 */
quotationRouter.get(
  '/quotation-options',
  requirePermission(`${FEATURE}.VIEW`),
  async (req, res) => {
    const auth = req.auth!;

    const data = await withTenant(auth.tenantId, async (db) => {
      const active = { deletedAt: null, isActive: true } as const;

      /*
       * §7A rule 7: a workspace cannot deactivate a shared master row, so
       * switching one off writes a tenant_master_override instead of touching
       * is_active. Filtering on the column alone offered currencies, carriers
       * and sizes this workspace had already turned off in Settings — the
       * screen said inactive and the quotation grid went on listing them.
       *
       * Only the system-capable tables need it. Vessel and Cost Head are
       * tenant-owned, so nothing shared exists for an override to point at.
       */
      const hidden = await inactiveMasters(db);
      const visible = (table: string) => ({ ...active, ...excludeInactive(hidden, table) });

      /*
       * Which inquiries this person may quote against.
       *
       * VIEW_ALL widens it to the team, exactly as it does on the inquiry list
       * itself. Without it you are offered the ones you raised and the ones you
       * are the salesman for — offering more here would leak, through a
       * dropdown, the rows §7 keeps off the list screen.
       */
      const seesAll = auth.isSuperadmin || auth.permissions.has(`${FEATURE}.VIEW_ALL`);
      const me = await db.user.findFirst({
        where: { id: auth.userId },
        select: { employeeId: true },
      });
      const inquiryScope: Prisma.InquiryWhereInput = seesAll
        ? {}
        : me?.employeeId == null
          ? { createdBy: auth.userId }
          : { OR: [{ createdBy: auth.userId }, { salesmanId: me.employeeId }] };
      const label = (rows: { id: bigint; name: string }[]) =>
        rows.map((r) => ({ id: r.id.toString(), label: r.name }));

      const [inquiries, carriers, vessels, currencies, costHeads, sizes, units, tos, modes] =
        await Promise.all([
          db.inquiry.findMany({
            where: {
              deletedAt: null,
              status: { notIn: ['WON', 'LOST', 'CANCELLED', 'EXPIRED'] },
              ...inquiryScope,
            },
            orderBy: [{ inquiryDate: 'desc' }, { id: 'desc' }],
            take: 200,
            select: {
              id: true,
              code: true,
              customer: { select: { name: true } },
              pol: { select: { portCode: true } },
              pod: { select: { portCode: true } },
            },
          }),
          db.carrier.findMany({ where: visible('carrier'), orderBy: { name: 'asc' }, select: { id: true, name: true } }),
          db.vessel.findMany({ where: active, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
          db.currency.findMany({
            where: visible('currency'),
            orderBy: { currency: 'asc' },
            select: { id: true, currency: true },
          }),
          db.costHead.findMany({ where: active, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
          db.containerSize.findMany({ where: visible('container_size'), orderBy: { name: 'asc' }, select: { id: true, name: true } }),
          db.costUnit.findMany({ where: visible('cost_unit'), orderBy: { name: 'asc' }, select: { id: true, name: true } }),
          db.tos.findMany({ where: visible('tos'), orderBy: { name: 'asc' }, select: { id: true, name: true } }),
          db.mode.findMany({ where: visible('mode'), orderBy: { name: 'asc' }, select: { id: true, name: true } }),
        ]);

      // One pass for every currency on the form, resolved the way the freeze
      // will resolve it.
      const rates = await resolveRates(
        db,
        auth.tenantId,
        currencies.map((c) => c.id),
      );

      // What the form's conversion view starts on: the money this workspace
      // thinks in, so the first thing a user sees is the figure in their own
      // currency without having to pick it.
      const base = await baseCurrency(db, auth.tenantId);

      return {
        inquiries: inquiries.map((i) => ({
          id: i.id.toString(),
          // The number alone is not enough to pick from a list of two hundred.
          label: `${i.code} — ${i.customer?.name ?? ''} ${i.pol?.portCode ?? ''}→${i.pod?.portCode ?? ''}`.trim(),
        })),
        carriers: label(carriers),
        vessels: label(vessels),
        currencies: currencies.map((c) => ({
          id: c.id.toString(),
          label: isoCurrency(c.currency) ?? c.currency,
          /*
            The rate this workspace books at — the same resolveRate the freeze
            uses. It used to be the built-in default, so the figure the form
            showed and the figure the quotation stored could differ.

            A currency with no rate this workspace can use is offered as '0',
            which the form already treats as unusable and the create refuses
            with a message naming the fix.
          */
          conversion: (rates.get(c.id.toString())?.rate ?? new Prisma.Decimal(0)).toString(),
        })),
        baseCurrencyId: base?.id.toString() ?? null,
        baseCurrencyCode: base === null ? null : (isoCurrency(base.currency) ?? base.currency),
        costHeads: label(costHeads),
        containerSizes: label(sizes),
        costUnits: label(units),
        termsOfShipment: label(tos),
        modes: label(modes),
        canAddCharge:
          auth.isSuperadmin || auth.permissions.has(`${LINE_FEATURE}.ADD_ADDITIONAL`),
        canTypePrice:
          auth.isSuperadmin || auth.permissions.has(`${LINE_FEATURE}.MANUAL_PRICE`),
        canSend: auth.isSuperadmin || auth.permissions.has(`${FEATURE}.SEND`),
        canExportPdf: auth.isSuperadmin || auth.permissions.has(`${FEATURE}.EXPORT_PDF`),
      };
    });

    const payload: ApiSuccess<typeof data> = { success: true, data };
    res.json(payload);
  },
);

/** GET /api/tenant/cs/quotations — §6.7. */
quotationRouter.get('/quotations', requirePermission(`${FEATURE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = quotationListQuerySchema.parse(req.query);

  const filterDay = (value: string | undefined) => (value === undefined || value === '' ? null : new Date(value));
  const validFrom = filterDay(query.validFrom);
  const validTo = filterDay(query.validTo);

  /*
   * The row scope and the search are both an OR, so each is its own entry
   * under AND. Spread side by side, the search's OR replaced the scope's, and
   * a salesperson without VIEW_ALL who typed a customer's name saw every
   * salesperson's quotations for that customer.
   */
  const buildWhere = async (db: TenantDb): Promise<Prisma.QuotationWhereInput> => ({
    deletedAt: null,
    AND: [
      await scopeFor(db, auth, query.mine === true),
      query.search === undefined || query.search === ''
        ? {}
        : {
            OR: [
              { code: { contains: query.search, mode: 'insensitive' } },
              { inquiry: { code: { contains: query.search, mode: 'insensitive' } } },
              { customer: { name: { contains: query.search, mode: 'insensitive' } } },
            ],
          },
    ],
    ...(query.status === undefined ? {} : { status: query.status }),
    ...(query.customerId === undefined
      ? {}
      : { customerId: parseId(query.customerId, 'customer') }),
    ...(query.polId === undefined ? {} : { polId: BigInt(query.polId) }),
    ...(query.podId === undefined ? {} : { podId: BigInt(query.podId) }),
    ...(query.salesmanId === undefined ? {} : { inquiry: { salesmanId: BigInt(query.salesmanId) } }),
    ...(validFrom === null && validTo === null
      ? {}
      : {
          validityDate: {
            ...(validFrom === null ? {} : { gte: validFrom }),
            ...(validTo === null ? {} : { lte: validTo }),
          },
        }),
  });

  const { rows, total } = await withTenant(auth.tenantId, async (db) => {
    const where = await buildWhere(db);
    const [rows, total] = await Promise.all([
      db.quotation.findMany({
        where,
        orderBy: [{ quotationDate: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          code: true,
          revisionNo: true,
          inquiryId: true,
          quotationDate: true,
          validityDate: true,
          shipmentType: true,
          status: true,
          totalAmountUsd: true,
          // Which currency the total is in, and the containers that were
          // agreed — the list has no room for the charges themselves.
          lines: {
            where: { deletedAt: null },
            orderBy: { sortOrder: 'asc' },
            select: {
              currencyCode: true,
              totalAmount: true,
              containerSizeName: true,
              quantity: true,
            },
          },
          customer: { select: { name: true } },
          pol: { select: { name: true, portCode: true } },
          pod: { select: { name: true, portCode: true } },
          commodities: { where: { isActive: true }, select: { commodityName: true } },
          shipments: { where: { deletedAt: null }, select: { status: true } },
          inquiry: {
            select: {
              code: true,
              volumes: {
                where: { deletedAt: null, isActive: true },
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
      }),
      db.quotation.count({ where }),
    ]);
    return { rows, total };
  });

  const data = rows.map<QuotationListItemDto>((row) => ({
    id: row.id.toString(),
    code: row.code,
    revisionNo: row.revisionNo,
    inquiryId: row.inquiryId.toString(),
    inquiryCode: row.inquiry.code,
    quotationDate: day(row.quotationDate) ?? '',
    customerName: row.customer.name,
    commodities: row.commodities.map((c) => c.commodityName),
    shipmentType: row.shipmentType,
    polCode: row.pol?.portCode ?? null,
    polName: row.pol?.name ?? null,
    podCode: row.pod?.portCode ?? null,
    podName: row.pod?.name ?? null,
    requiredContainer: renderRequiredContainer(row.lines, row.inquiry.volumes),
    validityDate: day(row.validityDate),
    status: row.status,
    totalAmountUsd: num(row.totalAmountUsd),
    totalCurrencyCode: currencyTotals(row.lines).totalCurrencyCode,
    editable: quotationCanChange(
      row.status,
      row.shipments.map((b) => b.status),
    ),
    cancellable: quotationCanCancel(
      row.status,
      row.shipments.map((b) => b.status),
    ),
    bookingCount: row.shipments.filter((b) => b.status !== 'CANCELLED').length,
  }));

  const payload: ApiSuccess<QuotationListItemDto[]> = {
    success: true,
    data,
    meta: buildMeta(query.page, query.limit, total),
  };
  res.json(payload);
});


/** GET /api/tenant/cs/quotations/:id */
quotationRouter.get('/quotations/:id', requirePermission(`${FEATURE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'quotation');
  const row = await withTenant(auth.tenantId, (db) => findScoped(db, auth, id));
  const payload: ApiSuccess<QuotationDto> = { success: true, data: toDto(row) };
  res.json(payload);
});

/**
 * PATCH /api/tenant/cs/quotations/:id
 *
 * §5.3 rule 8 is the whole shape of this handler. Editing a DRAFT edits it.
 * Editing a SENT quotation does not: it copies the document forward as revision
 * 2, applies the edit there, and marks revision 1 SUPERSEDED. A customer
 * holding revision 1 must still be able to find the thing they were sent.
 *
 * An ACCEPTED quotation takes the same path once every booking raised from it
 * is cancelled (MODULE_BOOKING_CARGO §5.6): the customer's requirement
 * changed, so they are sent a new revision, and the accepted one stays exactly
 * as it was — the cancelled bookings still point at it, and so does anything
 * that was built on them. While any booking is live it stays locked, because
 * that booking is being worked on the accepted price.
 */
quotationRouter.patch('/quotations/:id', requirePermission(`${FEATURE}.EDIT`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'quotation');
  const input = quotationUpdateSchema.parse(req.body);

  const mayType = auth.isSuperadmin || auth.permissions.has(`${LINE_FEATURE}.MANUAL_PRICE`);
  const mayAdd = auth.isSuperadmin || auth.permissions.has(`${LINE_FEATURE}.ADD_ADDITIONAL`);

  const targetId = await withTenant(auth.tenantId, async (db) => {
    const current = await findScoped(db, auth, id);
    if (!quotationCanChange(current.status, current.shipments.map((b) => b.status))) {
      const live = current.shipments.filter((b) => b.status !== 'CANCELLED').map((b) => b.code);
      if (current.status === 'ACCEPTED' && live.length > 0) {
        throw new HttpError(
          409,
          'QUOTATION_BOOKED',
          `${current.code} is booked on ${live.join(', ')}. Cancel ${live.length === 1 ? 'that booking' : 'those bookings'} ` +
            'first to revise it, or raise a new quotation from the inquiry.',
        );
      }
      throw HttpError.conflict(
        `This quotation is ${current.status.toLowerCase()} and can no longer be changed.`,
      );
    }

    // A sent offer, or an accepted one whose bookings were all cancelled, is
    // never changed in place: the change becomes the next revision.
    const revising = current.status === 'SENT' || current.status === 'ACCEPTED';
    let workingId = current.id;

    if (revising) {
      /*
       * Supersede the original BEFORE inserting its replacement.
       *
       * `quotation_live_revision_key` allows one non-superseded issue per
       * number, and a partial unique index is checked per statement — it cannot
       * be deferred to the end of the transaction the way a constraint can. So
       * the order is forced: retire revision 1, then issue revision 2. Doing it
       * the other way round is a unique violation every time.
       */
      await db.quotation.update({
        where: { id: current.id },
        data: { status: 'SUPERSEDED', updatedBy: auth.userId },
      });

      /*
        After every issue of this number, deleted ones included. A discarded
        draft revision puts the issue before it back (DELETE below), and
        quotation_tenant_id_code_revision_no_key still counts the deleted row —
        so "current + 1" would try to issue the discarded number again.
      */
      const last = await db.quotation.findFirst({
        where: { code: current.code },
        orderBy: { revisionNo: 'desc' },
        select: { revisionNo: true },
      });

      const next = await db.quotation.create({
        data: {
          tenantId: auth.tenantId,
          code: current.code,
          seriesYear: current.seriesYear,
          revisionNo: (last?.revisionNo ?? current.revisionNo) + 1,
          inquiryId: current.inquiryId,
          quotationDate: current.quotationDate,
          validityDate: current.validityDate,
          customerId: current.customerId,
          shipmentType: current.shipmentType,
          movementType: current.movementType,
          polId: current.polId,
          podId: current.podId,
          goodsTypeId: current.goodsTypeId,
          placeOfReceipt: current.placeOfReceipt,
          loadingType: current.loadingType,
          tosId: current.tosId,
          modeId: current.modeId,
          carrierId: current.carrierId,
          firstVesselId: current.firstVesselId,
          transitType: current.transitType,
          etd: current.etd,
          eta: current.eta,
          localCurrencyId: current.localCurrencyId,
          conversionRate: current.conversionRate,
          sourceAgentQuoteId: current.sourceAgentQuoteId,
          createdBy: auth.userId,
          updatedBy: auth.userId,
          commodities: {
            create: current.commodities.map((c) => ({
              commodityItemId: c.commodityItemId,
              commodityName: c.commodityName,
              hsCode: c.hsCode,
            })),
          },
          recipients: {
            // Nested under the quotation, so tenant_id comes from the parent.
            create: current.recipients.map((r) => ({
              email: r.email,
              kind: r.kind,
              source: r.source,
              createdBy: auth.userId,
            })),
          },
        },
        select: { id: true },
      });
      workingId = next.id;

      // The cost side is the forwarder's, not the customer's: a new revision
      // keeps it whatever the edit was.
      await copyQuotationCosts(db, {
        tenantId: auth.tenantId,
        userId: auth.userId,
        fromQuotationId: current.id,
        toQuotationId: workingId,
      });

      // Carry the lines over, so an edit that only touches the header does not
      // silently issue an empty revision.
      if (input.lines === undefined) {
        for (const line of current.lines) {
          await db.quotationLine.create({
            data: {
              tenantId: auth.tenantId,
              quotationId: workingId,
              lineGroup: line.lineGroup,
              sortOrder: line.sortOrder,
              costHeadId: line.costHeadId,
              costHeadName: line.costHeadName,
              containerSizeId: line.containerSizeId,
              containerSizeName: line.containerSizeName,
              costUnitId: line.costUnitId,
              unitName: line.unitName,
              quantity: line.quantity,
              sellingPrice: line.sellingPrice,
              currencyId: line.currencyId,
              currencyCode: line.currencyCode,
              conversionRate: line.conversionRate,
              source: line.source,
              priceSourceRateLineId: line.priceSourceRateLineId,
              priceSourceLocalChargeId: line.priceSourceLocalChargeId,
              createdBy: auth.userId,
              updatedBy: auth.userId,
            },
          });
        }
      }
    }

    // §5.4: the frozen rate moves only while the quotation is still a draft.
    if (input.conversionRate !== undefined && !revising) {
      await db.quotation.update({
        where: { id: workingId },
        data: { conversionRate: new Prisma.Decimal(input.conversionRate) },
      });
      // Every line carries its own copy, and they must agree with the header.
      await db.quotationLine.updateMany({
        where: { quotationId: workingId, deletedAt: null },
        data: { conversionRate: new Prisma.Decimal(input.conversionRate) },
      });
    }

    await db.quotation.update({
      where: { id: workingId },
      data: {
        ...(input.quotationDate === undefined
          ? {}
          : { quotationDate: new Date(`${input.quotationDate}T00:00:00.000Z`) }),
        ...(input.validityDate === undefined
          ? {}
          : {
              validityDate:
                input.validityDate === null
                  ? null
                  : new Date(`${input.validityDate}T00:00:00.000Z`),
            }),
        ...(input.carrierId === undefined
          ? {}
          : { carrierId: parseRefId(input.carrierId, 'carrier') }),
        ...(input.firstVesselId === undefined
          ? {}
          : {
              firstVesselId:
                input.firstVesselId === null
                  ? null
                  : parseRefId(input.firstVesselId, 'vessel'),
            }),
        ...(input.transitType === undefined ? {} : { transitType: input.transitType ?? null }),
        ...(input.etd === undefined
          ? {}
          : { etd: input.etd === null ? null : new Date(`${input.etd}T00:00:00.000Z`) }),
        ...(input.eta === undefined
          ? {}
          : { eta: input.eta === null ? null : new Date(`${input.eta}T00:00:00.000Z`) }),
        ...(input.placeOfReceipt === undefined
          ? {}
          : { placeOfReceipt: input.placeOfReceipt ?? null }),
        ...(input.tosId === undefined
          ? {}
          : { tosId: input.tosId === null ? null : parseRefId(input.tosId, 'TOS') }),
        ...(input.modeId === undefined
          ? {}
          : { modeId: input.modeId === null ? null : parseRefId(input.modeId, 'mode') }),
        ...(input.goodsTypeId === undefined
          ? {}
          : {
              goodsTypeId:
                input.goodsTypeId === null
                  ? null
                  : parseRefId(input.goodsTypeId, 'goods type'),
            }),
        updatedBy: auth.userId,
      },
    });

    if (input.lines !== undefined) {
      /*
        One currency per quotation, checked before anything is written.

        The grid keeps the charges in step, but a hidden control is a courtesy
        and this is the control. It runs ahead of the wholesale delete below so
        a refused save leaves the stored lines exactly as they were.
      */
      const currencyIds = [...new Set(input.lines.map((l) => l.currencyId))];
      if (currencyIds.length > 1) {
        const named = await db.currency.findMany({
          where: { id: { in: currencyIds.map((id) => parseRefId(id, 'currency')) } },
          select: { currency: true },
        });
        const codes = named.map((c) => isoCurrency(c.currency) ?? c.currency).sort();
        throw HttpError.badRequest(
          `${QUOTATION_ONE_CURRENCY} These charges are in ${codes.join(' and ')}. ` +
            'Put them all in one, or raise a separate quotation for the rest.',
        );
      }

      const header = await db.quotation.findFirstOrThrow({
        where: { id: workingId },
        select: { conversionRate: true },
      });

      /*
       * §7 splits the two ways a line can leave the price table behind.
       *
       * Adding a charge nobody quoted needs ADD_ADDITIONAL; typing a price the
       * rate table does not hold needs MANUAL_PRICE. Checked here rather than
       * only in the UI, because a hidden button is a courtesy and this is the
       * control.
       */
      const existing = new Map(current.lines.map((l) => [l.id.toString(), l]));
      for (const line of input.lines) {
        const was = line.id === undefined ? undefined : existing.get(line.id);
        const isNew = was === undefined;
        if (isNew && line.lineGroup === 'ADDITIONAL' && !mayAdd) {
          throw HttpError.forbidden('You cannot add charges to a quotation.');
        }
        const typed =
          line.source === 'MANUAL' &&
          (isNew || was.sellingPrice.toString() !== line.sellingPrice);
        if (typed && !mayType) {
          throw HttpError.forbidden('You cannot type a selling price by hand.');
        }
      }

      // Replace wholesale: the grid is edited as a whole and a diff would let a
      // stale client resurrect a line somebody else deleted.
      await db.quotationLine.updateMany({
        where: { quotationId: workingId, deletedAt: null },
        data: { deletedAt: new Date(), updatedBy: auth.userId },
      });

      let sortOrder = 0;
      for (const line of input.lines) {
        const costHeadId = parseRefId(line.costHeadId, 'cost head');
        const head = await db.costHead.findFirst({
          where: { id: costHeadId, deletedAt: null },
          select: { name: true, unitId: true, unit: { select: { name: true } } },
        });
        const currencyId = parseRefId(line.currencyId, 'currency');
        const currency = await db.currency.findFirst({
          where: { id: currencyId, deletedAt: null },
          select: { currency: true },
        });
        const containerSizeId =
          line.containerSizeId == null ? null : parseRefId(line.containerSizeId, 'container size');
        const containerSize =
          containerSizeId === null
            ? null
            : await db.containerSize.findFirst({
                where: { id: containerSizeId },
                select: { name: true },
              });

        /*
         * Where this line's price came from.
         *
         * The grid does not send provenance back — it has no business carrying
         * rate ids around — so an AUTO line inherits it from the row it was
         * loaded from. One that claims AUTO and can show nothing is recorded as
         * MANUAL, because that is what it is: a number with no price list
         * behind it, and §6.5 marks it accordingly.
         */
        const was = line.id === undefined ? undefined : existing.get(line.id);
        const inherited = {
          rateLineId: was?.priceSourceRateLineId ?? null,
          localChargeId: was?.priceSourceLocalChargeId ?? null,
        };
        const provenance =
          line.source === 'AUTO' &&
          (inherited.rateLineId !== null || inherited.localChargeId !== null)
            ? { source: 'AUTO' as const, ...inherited }
            : { source: 'MANUAL' as const, rateLineId: null, localChargeId: null };

        await db.quotationLine.create({
          data: {
            tenantId: auth.tenantId,
            quotationId: workingId,
            lineGroup: line.lineGroup,
            sortOrder: (sortOrder += 1),
            costHeadId,
            // Snapshotted at write time (§2.2), not read back on display.
            costHeadName: head?.name ?? '—',
            containerSizeId,
            containerSizeName: containerSize?.name ?? null,
            costUnitId: line.costUnitId == null ? head?.unitId ?? null : parseRefId(line.costUnitId, 'unit'),
            unitName: head?.unit?.name ?? null,
            quantity: new Prisma.Decimal(line.quantity),
            sellingPrice: new Prisma.Decimal(line.sellingPrice),
            currencyId,
            currencyCode: isoCurrency(currency?.currency ?? '') ?? '',
            conversionRate: header.conversionRate,
            source: provenance.source,
            priceSourceRateLineId: provenance.rateLineId,
            priceSourceLocalChargeId: provenance.localChargeId,
            remarks: line.remarks ?? null,
            createdBy: auth.userId,
            updatedBy: auth.userId,
          },
        });
      }
    }

    await retotal(db, workingId);
    return workingId;
  });

  await recordAudit({
    tenantId: auth.tenantId,
    action: 'UPDATE',
    tableName: 'quotation',
    recordId: targetId,
    actorId: auth.userId,
    details: targetId === id ? {} : { revisedFrom: id.toString() },
  });

  const row = await withTenant(auth.tenantId, (db) => findScoped(db, auth, targetId));
  const payload: ApiSuccess<QuotationDto> = { success: true, data: toDto(row) };
  res.json(payload);
});

/**
 * DELETE /api/tenant/cs/quotations/:id — a draft raised in error.
 *
 * MODULE_INQUIRY_QUOTATION §11 Q13, answered 2026-09-29: a delete limited to
 * DRAFT. Only a draft has never left the building; anything sent is history
 * and is retired by its own status. Soft, as §4 rule 3 requires, and the
 * number is not reused — nextQuotationNo reads deleted rows too.
 *
 * A draft revision is the second half of rule 8's edit, which superseded the
 * issue the customer holds. Deleting the revision discards that edit, so the
 * issue before it goes back to what it was and is live and bookable again:
 * ACCEPTED if a booking was ever raised from it — raising one is the only
 * thing that writes ACCEPTED — and SENT otherwise.
 */
// ---------------------------------------------------------------------------
// Cost Details (client, 2026-10-18)
// ---------------------------------------------------------------------------

/*
 * The quotation's buying side: what the forwarder expects to pay the carrier,
 * agent and vendor (lib/quotation-cost.ts). Its own routes rather than part of
 * PATCH, for two reasons: it is guarded by VIEW_BUY_PRICE, which the rest of
 * the quotation is not; and it is internal, so changing it changes nothing the
 * customer was sent — a sent quotation's costs move in place, never as a new
 * revision.
 */

async function costsView(db: TenantDb, auth: AuthContext, row: QuotationRow): Promise<QuotationCostsDto> {
  const base = await baseCurrency(db, auth.tenantId);
  if (base === null) {
    throw new HttpError(409, 'NO_BASE_CURRENCY', 'This workspace has no base currency. Set one on Settings → Currency.');
  }
  const [saved, options] = await Promise.all([loadQuotationCosts(db, row.id), costOptionsFor(db, auth.tenantId)]);
  const prefill =
    saved.length > 0
      ? { blocks: [], notes: [] }
      : await quotationCostPrefill(db, { tenantId: auth.tenantId, quotationId: row.id, base, today: new Date() });
  const costTotalBase = saved.reduce((sum, c) => sum.plus(c.totalAmountBase), new Prisma.Decimal(0));
  /*
    The selling side at today's rate for each charge's currency — the rate the
    cost blocks start on and the debit invoice converts at. Not
    bill_amount_local: since Local Currency went (2026-09-11) the frozen rate is
    the base's own, 1, so a USD 2,333 quotation summed to 2,333 in base. Null
    when a charge's currency has no rate: a total missing a line looks right.
  */
  const sellRates = await resolveRates(db, auth.tenantId, [...new Set(row.lines.map((l) => l.currencyId))]);
  let sellTotalBase: Prisma.Decimal | null = new Prisma.Decimal(0);
  for (const line of row.lines) {
    const rate = sellRates.get(line.currencyId.toString())?.rate;
    if (rate === undefined) {
      sellTotalBase = null;
      break;
    }
    sellTotalBase = sellTotalBase.plus((line.totalAmount ?? new Prisma.Decimal(0)).times(rate));
  }
  const mayEdit = auth.isSuperadmin || auth.permissions.has(`${FEATURE}.EDIT`);
  return {
    quotationId: row.id.toString(),
    costs: saved.length === 0 ? null : saved.map(quotationCostDto),
    prefill: prefill.blocks,
    notes: prefill.notes,
    sellTotalBase: sellTotalBase === null ? null : sellTotalBase.toFixed(4),
    costTotalBase: saved.length === 0 ? null : costTotalBase.toFixed(4),
    // A superseded revision is history; its replacement carries the costs on.
    // A cancelled one is history too (2026-10-29).
    editable: mayEdit && row.status !== 'SUPERSEDED' && row.status !== 'CANCELLED',
    options,
  };
}

quotationRouter.get(
  '/quotations/:id/costs',
  requirePermission(`${FEATURE}.VIEW`),
  requirePermission(`${FEATURE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'quotation');
    const data = await withTenant(auth.tenantId, async (db) => costsView(db, auth, await findScoped(db, auth, id)));
    const payload: ApiSuccess<QuotationCostsDto> = { success: true, data };
    res.json(payload);
  },
);

quotationRouter.put(
  '/quotations/:id/costs',
  requirePermission(`${FEATURE}.EDIT`),
  requirePermission(`${FEATURE}.VIEW_BUY_PRICE`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'quotation');
    const input = quotationCostsSaveSchema.parse(req.body);

    const data = await withTenant(auth.tenantId, async (db) => {
      const row = await findScoped(db, auth, id);
      if (row.status === 'SUPERSEDED') {
        throw HttpError.conflict(
          `Revision ${row.revisionNo} of ${row.code} was replaced by a later one. Change the costs on the latest revision.`,
        );
      }
      if (row.status === 'CANCELLED') {
        throw HttpError.conflict(`${row.code} was cancelled, so its costs stay as they were.`);
      }
      const base = await baseCurrency(db, auth.tenantId);
      if (base === null) {
        throw new HttpError(409, 'NO_BASE_CURRENCY', 'This workspace has no base currency. Set one on Settings → Currency.');
      }
      await writeQuotationCosts(db, {
        tenantId: auth.tenantId,
        userId: auth.userId,
        quotationId: row.id,
        costs: input.costs,
        base,
      });
      return costsView(db, auth, row);
    });

    const payload: ApiSuccess<QuotationCostsDto> = { success: true, data };
    res.json(payload);
  },
);

quotationRouter.delete('/quotations/:id', requirePermission(`${FEATURE}.DELETE`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'quotation');

  const restored = await withTenant(auth.tenantId, async (db) => {
    const current = await findScoped(db, auth, id);
    if (current.status !== 'DRAFT') {
      throw HttpError.conflict(
        `${current.code} is ${current.status.toLowerCase()}, so it stays on the record. ` +
          'Only a draft can be deleted.',
      );
    }

    /*
      Retired first. quotation_live_revision_key allows one live issue per
      number and is checked per statement, so the draft has to stop being live
      before the issue it replaced can be live again — the mirror of the order
      PATCH is forced into.
    */
    await db.quotation.update({
      where: { id: current.id },
      data: { deletedAt: new Date(), isActive: false, updatedBy: auth.userId },
    });

    if (current.revisionNo === 1) return null;

    const previous = await db.quotation.findFirst({
      where: {
        code: current.code,
        revisionNo: { lt: current.revisionNo },
        status: 'SUPERSEDED',
        deletedAt: null,
      },
      orderBy: { revisionNo: 'desc' },
      select: { id: true, revisionNo: true, _count: { select: { shipments: true } } },
    });
    if (previous === null) return null;

    const status: QuotationStatus = previous._count.shipments > 0 ? 'ACCEPTED' : 'SENT';
    await db.quotation.update({
      where: { id: previous.id },
      data: { status, updatedBy: auth.userId },
    });
    return { id: previous.id, revisionNo: previous.revisionNo, status };
  });

  // No recordAudit: the table's trigger already writes the soft delete as
  // DELETE and the restored issue's status change as UPDATE.
  const payload: ApiSuccess<{
    deleted: true;
    restored: { id: string; revisionNo: number; status: QuotationStatus } | null;
  }> = {
    success: true,
    data: {
      deleted: true,
      restored:
        restored === null
          ? null
          : { id: restored.id.toString(), revisionNo: restored.revisionNo, status: restored.status },
    },
  };
  res.json(payload);
});

/**
 * The inquiry a cancelled quotation answered, quotable again (client,
 * 2026-10-29: "so that we can quote from the inquiry again").
 *
 * §5.3 rule 9 made it QUOTED when the quotation was sent, and the status
 * follows the document. So it goes back to where pricing left it — PRICED
 * with a rate picked, RFQ_SENT if agents were asked, else OPEN — with the
 * picked rate's price as its quoted price again, as Price writes it (§5.5).
 *
 * Only from QUOTED, and only when no other sent quotation still answers it.
 * WON, LOST, EXPIRED and CANCELLED say something the quotation did not.
 */
async function reopenInquiry(db: TenantDb, userId: bigint, inquiryId: bigint): Promise<void> {
  const inquiry = await db.inquiry.findFirst({ where: { id: inquiryId, deletedAt: null }, select: { status: true } });
  if (inquiry?.status !== 'QUOTED') return;
  const answered = await db.quotation.count({
    where: { inquiryId, deletedAt: null, status: { in: ['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED'] } },
  });
  if (answered > 0) return;

  const [selected, agents] = await Promise.all([
    db.inquiryRate.findFirst({ where: { inquiryId, deletedAt: null, isSelected: true }, select: { quotedPrice: true } }),
    db.inquiryParty.count({ where: { inquiryId, agentId: { not: null } } }),
  ]);
  await db.inquiry.update({
    where: { id: inquiryId },
    data: {
      status: selected !== null ? 'PRICED' : agents > 0 ? 'RFQ_SENT' : 'OPEN',
      quotedPrice: selected?.quotedPrice ?? null,
      updatedBy: userId,
    },
  });
}

/**
 * POST /api/tenant/cs/quotations/:id/cancel — `Cancel quotation` (client,
 * 2026-10-29).
 *
 * A quotation the customer has been sent is history, so it is never deleted
 * (§11 Q13): it is cancelled, with a reason, and keeps its number. Only the
 * live issue cancels (quotationCanCancel). A draft is deleted instead, an
 * earlier revision is already history, and an accepted one waits until every
 * booking raised from it is cancelled — the rule that locks its price.
 */
quotationRouter.post('/quotations/:id/cancel', requirePermission(`${FEATURE}.CANCEL`), async (req, res) => {
  const auth = req.auth!;
  const id = parseId(req.params.id, 'quotation');
  const input = quotationCancelSchema.parse(req.body);

  const data = await withTenant(auth.tenantId, async (db) => {
    const current = await findScoped(db, auth, id);
    const label = current.revisionNo > 1 ? `${current.code} revision ${current.revisionNo}` : current.code;
    if (current.status === 'CANCELLED') {
      throw new HttpError(409, 'ALREADY_CANCELLED', `${label} was already cancelled.`);
    }
    if (current.status === 'DRAFT') {
      throw new HttpError(
        409,
        'DRAFT',
        current.revisionNo > 1
          ? `${label} is a draft nobody has been sent. Delete it to go back to revision ${current.revisionNo - 1}, then cancel that.`
          : `${label} is a draft nobody has been sent. Delete it instead.`,
      );
    }
    if (current.status === 'SUPERSEDED') {
      throw new HttpError(409, 'SUPERSEDED', `${label} was replaced by a later revision. Cancel the latest one.`);
    }
    if (!quotationCanCancel(current.status, current.shipments.map((b) => b.status))) {
      const live = current.shipments.filter((b) => b.status !== 'CANCELLED').map((b) => b.code);
      throw new HttpError(
        409,
        'BOOKINGS_LIVE',
        `${label} is booked on ${live.join(', ')}. Cancel ${live.length === 1 ? 'that booking' : 'those bookings'} first.`,
      );
    }

    await db.quotation.update({
      where: { id: current.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: auth.userId,
        cancelReason: input.reason,
        updatedBy: auth.userId,
      },
    });
    await reopenInquiry(db, auth.userId, current.inquiryId);
    return toDto(await findScoped(db, auth, id));
  });

  // No recordAudit: the table's trigger writes the status change as UPDATE.
  const payload: ApiSuccess<QuotationDto> = { success: true, data };
  res.json(payload);
});

/**
 * The printed quotation — §6.6's document.
 *
 * §6.6's one structural instruction: the header "must come from the tenant, not
 * be hardcoded". So the name, the logo and the standing notes are all read from
 * the workspace here and handed to a renderer that knows nothing about any
 * particular forwarder.
 *
 * §2.2's rule holds too: every figure printed is the one the row stored. The
 * totals, the frozen conversion rate and the words are read, never recomputed —
 * a document that disagrees with the record behind it is worse than none.
 *
 * Shared by staff Print and the customer portal, so the page a customer
 * prints is the page the forwarder sent them.
 */
export async function quotationDocument(
  db: TenantDb,
  tenantId: bigint,
  row: QuotationRow,
): Promise<{ pdf: Buffer; filename: string }> {
  const dto = toDto(row);

  // §6.6's logo, when the workspace has uploaded one.
  const [settings, letterhead, logo, customer, inquiry] = await Promise.all([
    db.notificationSetting.findFirst({
      select: { quotationNotes: true },
    }),
    letterheadOf(db, tenantId),
    logoOf(db, tenantId),
    db.customer.findFirst({
      where: { id: BigInt(dto.customerId) },
      select: { address: true },
    }),
    db.inquiry.findFirst({
      where: { id: BigInt(dto.inquiryId) },
      select: { inquiryDate: true },
    }),
  ]);

  const isAir = dto.shipmentType === 'AIR';
  const pdfBuffer = await renderQuotationPdf({
    ...letterhead,
    logo,
    inquiryNo: dto.inquiryCode,
    inquiryDate: inquiry?.inquiryDate.toISOString().slice(0, 10) ?? null,
    quotationNo: dto.code,
    revisionNo: dto.revisionNo,
    quotationDate: dto.quotationDate,
    validTill: dto.validityDate,
    customerName: dto.customerName,
    customerAddress: customer?.address ?? null,
    shipmentType: isAir ? 'Air' : 'Sea',
    isAir,
    polName: dto.polName ?? '—',
    podName: dto.podName ?? '—',
    goodsTypeName: dto.goodsTypeName,
    commodity: dto.commodities.map((c) => c.commodityName).join(', ') || '—',
    // The words, not the enum — this page goes to the customer, and
    // "CONSOL_BOX" on a quotation is not a thing anybody would send.
    loadingType: loadingTypeLabel(dto.loadingType),
    tosName: dto.tosName,
    modeName: dto.modeName,
    carrierName: dto.carrierName,
    firstVesselName: dto.firstVesselName,
    transitType: dto.transitType,
    etd: dto.etd,
    eta: dto.eta,
    conversionRate: dto.conversionRate,
    localCurrencyCode: dto.localCurrencyCode ?? 'BDT',
    printsConvertedTotal: dto.printsConvertedTotal,
    lines: dto.lines.map((line) => ({
      description: line.costHeadName,
      containerSize: line.containerSizeName,
      unit: line.unitName,
      quantity: line.quantity,
      sellingPrice: line.sellingPrice,
      total: line.totalAmount,
      currencyCode: line.currencyCode,
    })),
    totalUsd: dto.totalAmountUsd ?? '0.0000',
    totalLocal: dto.totalAmountLocal ?? '0.0000',
    totalsByCurrency: dto.totalsByCurrency,
    totalCurrencyCode: dto.totalCurrencyCode,
    /*
      §5.3 rule 7 generated these words on save; printing them is reading.
      The fallback names the same currency the total does — computing them
      here in dollars was half of how "USD" ended up on a taka quotation.
    */
    amountInWords:
      dto.amountInWords ??
      (dto.totalCurrencyCode === null
        ? ''
        : amountInWords(dto.totalAmountUsd ?? '0', dto.totalCurrencyCode)),
    notes: quotationNotes(settings?.quotationNotes),
    cancelled: dto.status === 'CANCELLED',
  });

  return { pdf: pdfBuffer, filename: `${dto.code}.pdf` };
}

/**
 * A quotation by id, without the staff row scope (§4 rule 10).
 *
 * Only for a caller that has already proven, in its own session, that it may
 * print this quotation — the customer portal, which checks the row through
 * customer_quotation_v first. Every staff path goes through findScoped.
 */
export async function loadQuotationForPrint(db: TenantDb, id: bigint): Promise<QuotationRow> {
  const row = await db.quotation.findFirst({
    where: { id, deletedAt: null },
    include: QUOTATION_INCLUDE,
  });
  if (row === null) throw HttpError.notFound('That quotation no longer exists.');
  return row;
}

/** GET /api/tenant/cs/quotations/:id/pdf — §6.6's document. */
quotationRouter.get(
  '/quotations/:id/pdf',
  requirePermission(`${FEATURE}.EXPORT_PDF`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'quotation');

    const { pdf, filename } = await withTenant(auth.tenantId, async (db) =>
      // Scoped like every other read of a quotation (§4 rule 10's row scope).
      quotationDocument(db, auth.tenantId, await findScoped(db, auth, id)),
    );

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(pdf);
  },
);

/**
 * POST /api/tenant/cs/quotations/:id/send
 *
 * §5.3 rule 9: status → SENT, the inquiry → QUOTED, the addresses recorded.
 * Behind its own permission: drafting a price and committing the company to it
 * in front of a customer are different acts.
 *
 * The PDF and the mail itself are Phase J. What lands here now is the state
 * change and the recipient record, so the document is auditable from the moment
 * it is sent rather than from whenever the mailer arrives.
 */
quotationRouter.post(
  '/quotations/:id/send',
  requirePermission(`${FEATURE}.SEND`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'quotation');
    const input = quotationSendSchema.parse(req.body);

    await withTenant(auth.tenantId, async (db) => {
      const current = await findScoped(db, auth, id);
      if (current.status !== 'DRAFT') {
        throw HttpError.conflict(
          `${current.code} is already ${current.status.toLowerCase()}.`,
        );
      }
      if (current.lines.length === 0) {
        throw HttpError.conflict('Add at least one charge before sending this quotation.');
      }

      // The addresses as they were at send time, replacing the defaults.
      await db.quotationRecipient.updateMany({
        where: { quotationId: id },
        data: { isActive: false },
      });
      for (const recipient of input.recipients) {
        await db.quotationRecipient.upsert({
          where: {
            tenantId_quotationId_email_kind: {
              tenantId: auth.tenantId,
              quotationId: id,
              email: recipient.email,
              kind: recipient.kind,
            },
          },
          create: {
            tenantId: auth.tenantId,
            quotationId: id,
            email: recipient.email,
            kind: recipient.kind,
            source: 'MANUAL',
            createdBy: auth.userId,
          },
          update: { isActive: true },
        });
      }

      await db.quotation.update({
        where: { id },
        data: { status: 'SENT', sentAt: new Date(), sentBy: auth.userId, updatedBy: auth.userId },
      });
      // §5.3 rule 9, the other half: the inquiry has been answered.
      await db.inquiry.update({
        where: { id: current.inquiryId },
        data: { status: 'QUOTED', quotedPrice: current.totalAmountUsd, updatedBy: auth.userId },
      });
    });

    /*
     * §6.5's "Save & Send" — the send half, which this endpoint has never done.
     * Until now it marked the quotation SENT, rewrote the recipient list and
     * answered the inquiry, and no letter ever left the building: a customer
     * waiting on a price got nothing, and the record said it had gone.
     *
     * Queued after the transaction commits, like every other notification here.
     * A customer told about a quotation that rolled back would be reading a
     * letter about nothing.
     */
    const sent = await withTenant(auth.tenantId, (db) => findScoped(db, auth, id));
    const dto = toDto(sent);
    const to = input.recipients.filter((r) => r.kind === 'TO').map((r) => r.email);
    const cc = input.recipients.filter((r) => r.kind === 'CC').map((r) => r.email);

    if (to.length > 0) {
      await queueMail({
        tenantId: auth.tenantId,
        templateKey: 'QUOTATION_SENT',
        to,
        cc,
        variables: {
          customerName: dto.customerName,
          quotationNo:
            dto.revisionNo > 1 ? `${dto.code} (rev ${dto.revisionNo})` : dto.code,
          polName: dto.polName ?? '—',
          podName: dto.podName ?? '—',
          shipmentType: dto.shipmentType === 'AIR' ? 'Air' : 'Sea',
          commodity: dto.commodities.map((c) => c.commodityName).join(', ') || '—',
          totalUsd: quotationTotalText(dto),
          amountInWords: dto.amountInWords ?? '—',
          validityDate: dto.validityDate ?? 'on request',
        },
        relatedType: 'quotation',
        relatedId: id,
        actorId: auth.userId,
        fallback: {
          subject: `Quotation ${dto.code}`,
          bodyText:
            `Our quotation ${dto.code} for ${dto.polName ?? '—'} to ${dto.podName ?? '—'} ` +
            `comes to ${quotationTotalText(dto)}.`,
        },
      });
    }

    await recordAudit({
      tenantId: auth.tenantId,
      action: 'UPDATE',
      tableName: 'quotation',
      recordId: id,
      actorId: auth.userId,
      details: { sent: true, recipients: input.recipients.length },
    });

    const payload: ApiSuccess<QuotationDto> = { success: true, data: dto };
    res.json(payload);
  },
);

// ------------------------------------------------------- Follow up (§6.7)
// The same conversation inquiry_followup records, one step later: chasing a
// customer for an answer on a price we have already given them.

quotationRouter.get(
  '/quotations/:id/followups',
  requirePermission(`${FEATURE}.FOLLOWUP`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'quotation');

    const rows = await withTenant(auth.tenantId, async (db) => {
      await findScoped(db, auth, id);
      return db.quotationFollowup.findMany({
        where: { quotationId: id, deletedAt: null },
        orderBy: [{ followupDate: 'desc' }, { id: 'desc' }],
      });
    });

    const payload: ApiSuccess<InquiryFollowupDto[]> = {
      success: true,
      data: rows.map((row) => ({
        id: row.id.toString(),
        followupDate: day(row.followupDate) ?? '',
        contactMode: row.contactMode,
        contactPerson: row.contactPerson,
        notes: row.notes,
        nextFollowupDate: day(row.nextFollowupDate),
        createdBy: row.createdBy?.toString() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
    };
    res.json(payload);
  },
);

quotationRouter.post(
  '/quotations/:id/followups',
  requirePermission(`${FEATURE}.FOLLOWUP`),
  async (req, res) => {
    const auth = req.auth!;
    const id = parseId(req.params.id, 'quotation');
    const input = inquiryFollowupInputSchema.parse(req.body);

    const created = await withTenant(auth.tenantId, async (db) => {
      await findScoped(db, auth, id);
      return db.quotationFollowup.create({
        data: {
          tenantId: auth.tenantId,
          quotationId: id,
          followupDate: new Date(input.followupDate),
          contactMode: input.contactMode,
          contactPerson: input.contactPerson || null,
          notes: input.notes || null,
          nextFollowupDate:
            input.nextFollowupDate === undefined || input.nextFollowupDate === ''
              ? null
              : new Date(input.nextFollowupDate),
          createdBy: auth.userId,
          updatedBy: auth.userId,
        },
        select: { id: true },
      });
    });

    await recordAudit({
      tenantId: auth.tenantId,
      action: 'CREATE',
      tableName: 'quotation_followup',
      recordId: created.id,
      actorId: auth.userId,
      details: { quotationId: id.toString() },
    });

    const payload: ApiSuccess<{ id: string }> = {
      success: true,
      data: { id: created.id.toString() },
    };
    res.status(201).json(payload);
  },
);

export type { QuotationStatus };
