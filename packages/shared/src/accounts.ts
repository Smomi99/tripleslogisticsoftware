import { z } from 'zod';

import { DAY_RANGE_ORDER_ISSUE, dayRangeInOrder, linkedIdsField, listDay, listQuerySchema } from './api';
import { type LoadingType, SHIPMENT_TYPES, type ShipmentType } from './inquiry';
import type { ShipmentStatus } from './shipment';

/**
 * Accounts — Awaiting Freight Inv, Debit Invoice, Receivable-Payable list
 * (docs/MODULE_ACCOUNTS.md).
 *
 * Transcribed from the client's `Design.xlsx` sheets `Awaiting Debit Note`,
 * `Debit note (Other)`, `Receiveable-Payable list` and `Ledger.`. Every field
 * is a cell on one of them; what no sheet answers is an open question in §12
 * of the spec, with the default used here named there.
 */

// ------------------------------------------------------------------- enums

/** §3.2: FREIGHT is made from a booking; OTHER is `Create New`. */
export const DEBIT_INVOICE_KINDS = ['FREIGHT', 'OTHER'] as const;
export type DebitInvoiceKind = (typeof DEBIT_INVOICE_KINDS)[number];

export const DEBIT_INVOICE_STATUSES = ['DRAFT', 'ISSUED', 'CANCELLED'] as const;
export type DebitInvoiceStatus = (typeof DEBIT_INVOICE_STATUSES)[number];

/** Derived from the receipts, never stored (§3.7). */
export const PAYMENT_STATUSES = ['UNPAID', 'PARTIAL', 'PAID'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_STATUS_LABEL: Record<PaymentStatus, string> = {
  UNPAID: 'Unpaid',
  // The Ledger sheet's "Partial Paid", in the product's voice.
  PARTIAL: 'Partially received',
  PAID: 'Received',
};

/**
 * What the Debit Invoice list's Status column says (sheet M7): the document's
 * state and its money folded into one word, because a reader scanning for who
 * still owes wants one column, not two.
 */
export const DEBIT_INVOICE_DISPLAY_STATUSES = [
  'DRAFT',
  'UNPAID',
  'PARTIAL',
  'PAID',
  'CANCELLED',
] as const;
export type DebitInvoiceDisplayStatus = (typeof DEBIT_INVOICE_DISPLAY_STATUSES)[number];

export const DEBIT_INVOICE_DISPLAY_STATUS_LABEL: Record<DebitInvoiceDisplayStatus, string> = {
  DRAFT: 'Draft',
  UNPAID: 'Unpaid',
  PARTIAL: 'Partially received',
  PAID: 'Received',
  CANCELLED: 'Cancelled',
};

export function debitInvoiceDisplayStatus(
  status: DebitInvoiceStatus,
  payment: PaymentStatus,
): DebitInvoiceDisplayStatus {
  if (status === 'DRAFT') return 'DRAFT';
  if (status === 'CANCELLED') return 'CANCELLED';
  return payment;
}

/** Which supplier a "Buying from …" block is owed to (sheet B21, B30, B38). */
export const SUPPLIER_PARTY_TYPES = ['CARRIER', 'AGENT', 'VENDOR'] as const;
export type SupplierPartyType = (typeof SUPPLIER_PARTY_TYPES)[number];

export const SUPPLIER_PARTY_LABEL: Record<SupplierPartyType, string> = {
  CARRIER: 'Carrier',
  AGENT: 'Agent',
  VENDOR: 'Vendor',
};

export const INVOICE_LINE_SOURCES = ['QUOTATION', 'LOAD_PLAN', 'MANUAL'] as const;
export type InvoiceLineSource = (typeof INVOICE_LINE_SOURCES)[number];

/**
 * Everyone the Receivable-Payable list can name. The sheet heads the column
 * "Agent / Carrier / Vendor name"; customers are listed too, because the
 * invoice creates their receivable (sheet K17) — §12 Q3.
 */
export const LEDGER_PARTY_TYPES = ['CUSTOMER', 'AGENT', 'CARRIER', 'VENDOR'] as const;
export type LedgerPartyType = (typeof LEDGER_PARTY_TYPES)[number];

export const LEDGER_PARTY_LABEL: Record<LedgerPartyType, string> = {
  CUSTOMER: 'Customer',
  AGENT: 'Agent',
  CARRIER: 'Carrier',
  VENDOR: 'Vendor',
};

// ------------------------------------------------ the awaiting list's scope

/**
 * §3.1: a booking waits for its debit note from the moment it is confirmed.
 * Not yet confirmed, rejected and cancelled bookings never do.
 */
export const INVOICEABLE_SHIPMENT_STATUSES = [
  'APPROVED_FOR_SHIPMENT',
  'SO_ISSUED',
  'SO_SKIPPED',
  'PART_RECEIVED',
  'CARGO_RECEIVED',
  'ADVISED',
  'BL_DRAFTED',
  'BL_ISSUED',
  'BL_SKIPPED',
  'SHORT_CLOSED',
] as const satisfies readonly ShipmentStatus[];

/**
 * The stages at which the chain in Menu F22 has reached its end: the advise
 * has gone to the customer, the BL has been drafted, or it has been issued —
 * F22's own last step before the Debit Note. A filter, not a gate — an
 * accountant may bill a prepaid job earlier (§12 Q1).
 */
export const READY_TO_INVOICE_STATUSES = [
  'ADVISED',
  'BL_DRAFTED',
  'BL_ISSUED',
  // An import whose BL was skipped for the agent's (owner, 2026-12-01): as far along as an issued bill.
  'BL_SKIPPED',
] as const satisfies readonly ShipmentStatus[];

export const AWAITING_STAGES = ['READY', 'EARLIER'] as const;
export type AwaitingStage = (typeof AWAITING_STAGES)[number];

export const AWAITING_STAGE_LABEL: Record<AwaitingStage, string> = {
  READY: 'Advised, BL drafted, issued or skipped',
  EARLIER: 'Earlier stages',
};

// ------------------------------------------------------------------ fields

const idString = (message: string) => z.string().trim().regex(/^\d+$/, message);
const optionalId = z
  .string()
  .trim()
  .regex(/^\d*$/, 'Choose one from the list.')
  .nullish()
  .transform((v) => (v === '' || v === undefined ? null : v));

/** §4 rule 6: money travels as a string, never a float. */
const money = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'Use digits, up to four decimal places.');

const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,3})?$/, 'Use digits, up to three decimal places.');

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.');

/**
 * A conversion rate: base units per 1 unit (lib/currency-rate). NUMERIC(18,10),
 * so eight integer digits and ten decimals — the same limits Settings →
 * Currency enforces.
 */
const rate = z
  .string()
  .trim()
  .regex(/^\d{1,8}(\.\d{1,10})?$/, 'Enter a rate with up to 8 digits and 10 decimal places.')
  .refine((value) => Number(value) > 0, 'The rate must be greater than zero.');

const email = z.string().trim().toLowerCase().email('Check this email address.');

// ------------------------------------------------------------- the inputs

/** One row of a Selling Price or Buying grid (sheet rows 23, 32, 40, 52). */
export const invoiceLineInputSchema = z.object({
  costHeadId: idString('Choose a cost head.'),
  containerSizeId: optionalId,
  costUnitId: optionalId,
  quantity,
  /** Selling price on the Selling Price grid, buying price on a cost block. */
  unitPrice: money,
  source: z.enum(INVOICE_LINE_SOURCES).default('MANUAL'),
});
export type InvoiceLineInput = z.input<typeof invoiceLineInputSchema>;

/**
 * One "Buying from Carrier / Agent / Vendor" block.
 *
 * `id` names a block that already exists, so its uploaded invoice file is kept
 * rather than orphaned when the grid is saved again.
 */
export const invoiceCostInputSchema = z
  .object({
    id: optionalId,
    partyType: z.enum(SUPPLIER_PARTY_TYPES),
    /** '' until somebody chooses one from the block's combo box. */
    partyId: optionalId,
    supplierInvoiceNo: z.string().trim().max(100, 'That invoice number is too long.').nullish(),
    currencyId: idString('Choose the currency this supplier billed in.'),
    conversionRate: rate,
    lines: z.array(invoiceLineInputSchema).max(200, 'That is too many lines for one block.'),
  })
  .superRefine((block, ctx) => {
    // §5 rule 3: a cost owed to nobody cannot be posted to a ledger.
    const used =
      block.lines.length > 0 || (block.supplierInvoiceNo ?? '').trim() !== '' || block.id !== null;
    if (used && block.partyId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['partyId'],
        message: `Choose the ${SUPPLIER_PARTY_LABEL[block.partyType].toLowerCase()} this cost is owed to.`,
      });
    }
  });
export type InvoiceCostInput = z.input<typeof invoiceCostInputSchema>;

/**
 * Everything `Draft` and `Save & Send` save.
 *
 * `costs` absent means "leave the cost side as it is" — what a caller without
 * VIEW_BUY_PRICE sends, and must never be read as "delete every cost" (§3.9).
 */
export const debitInvoiceSaveSchema = z.object({
  invoiceDate: isoDate,
  /** Required for an OTHER invoice; a FREIGHT invoice takes the booking's. */
  customerId: optionalId,
  /** An OTHER invoice may name a booking for reference (§3.2). */
  shipmentId: optionalId,
  currencyId: idString('Choose the currency this invoice is in.'),
  conversionRate: rate,
  lines: z.array(invoiceLineInputSchema).max(200, 'That is too many lines for one invoice.'),
  costs: z.array(invoiceCostInputSchema).max(20, 'That is too many cost blocks.').optional(),
  recipientEmails: z.array(email).max(20, 'That is too many addresses.').default([]),
  /**
   * "Select Bank" (client, 2026-11-09): the Account Set up row printed on the
   * invoice. Null or '' prints none; absent keeps the one already chosen, so
   * a caller that does not know the field never wipes it.
   */
  bankAccountId: z
    .string()
    .trim()
    .regex(/^\d*$/, 'Choose a bank account from the list.')
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v)),
});
export type DebitInvoiceSaveInput = z.input<typeof debitInvoiceSaveSchema>;

/**
 * The cost side alone — §3.7: once money is received the sell side is fixed,
 * but a carrier's invoice that arrives later still has to be recorded.
 */
export const debitInvoiceCostsSaveSchema = z.object({
  costs: z.array(invoiceCostInputSchema).max(20, 'That is too many cost blocks.'),
});

/** `Save & Send` (sheet C64). Needs somebody to send it to (§5 rule 2). */
export const debitInvoiceSendSchema = z.object({
  to: z.array(email).min(1, 'Add at least one address to send it to.').max(20, 'That is too many addresses.'),
});
export type DebitInvoiceSendInput = z.input<typeof debitInvoiceSendSchema>;

/** `Cancel invoice` (sheet E64) and the list's `Cancel` (P8). */
export const debitInvoiceCancelSchema = z.object({
  reason: z.string().trim().min(1, 'Say why this invoice is being cancelled.').max(2000, 'That reason is too long.'),
});

/**
 * `Give discount` (owner, 2026-12-31; §23): part or all of what is still due,
 * let go. In the invoice's own currency; more than is due is refused by the
 * server, which alone knows what that is.
 */
export const debitInvoiceDiscountSchema = z.object({
  amount: z
    .string()
    .trim()
    .regex(/^\d{1,14}(\.\d{1,4})?$/, 'Use digits, up to four decimal places.')
    .refine((v) => Number(v) > 0, 'Enter an amount greater than zero.'),
  discountDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.'),
  reason: z.string().trim().min(1, 'Say why the discount is given.').max(500, 'That reason is too long.'),
});
export type DebitInvoiceDiscountInput = z.input<typeof debitInvoiceDiscountSchema>;
export type DebitInvoiceDiscountData = z.output<typeof debitInvoiceDiscountSchema>;

/*
 * `Receive` (sheet N8) now opens the Income sheet (Design.xlsx 2026-09-27):
 * money in is banked by an Income voucher, which records the receipt — see
 * journalEntryInputSchema in ./ledger. There is no second way to say a
 * customer paid that leaves the bank balance unmoved (§14.6).
 */

/** What the server works with once a body has been parsed. */
export type InvoiceLineData = z.output<typeof invoiceLineInputSchema>;
export type InvoiceCostData = z.output<typeof invoiceCostInputSchema>;
export type DebitInvoiceSaveData = z.output<typeof debitInvoiceSaveSchema>;

// ------------------------------------------------------------ list queries

export const AWAITING_SORT_FIELDS = ['code', 'customer', 'quotationDate'] as const;

export const awaitingFreightInvQuerySchema = listQuerySchema.extend({
  shipmentType: z.enum(SHIPMENT_TYPES).optional(),
  stage: z.enum(AWAITING_STAGES).optional(),
  sortBy: z.enum(AWAITING_SORT_FIELDS).optional(),
  ids: linkedIdsField,
});

export const DEBIT_INVOICE_SORT_FIELDS = ['code', 'customer', 'invoiceDate', 'amount'] as const;

export const debitInvoiceListQuerySchema = listQuerySchema
  .extend({
    status: z.enum(DEBIT_INVOICE_DISPLAY_STATUSES).optional(),
    kind: z.enum(DEBIT_INVOICE_KINDS).optional(),
    /** The invoice date, both days included (owner, 2026-11-30). */
    fromDate: listDay,
    toDate: listDay,
    sortBy: z.enum(DEBIT_INVOICE_SORT_FIELDS).optional(),
  })
  .refine(dayRangeInOrder, DAY_RANGE_ORDER_ISSUE);

export const receivablePayableQuerySchema = listQuerySchema.extend({
  partyType: z.enum(LEDGER_PARTY_TYPES).optional(),
  /** Hide parties whose every column is zero. On unless asked otherwise. */
  openOnly: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .default(true),
});

/**
 * Shipment Profitability (docs/DESIGN-UPDATE-2026-10-04.md §8). The figures
 * are sortable because "which jobs lost money" is the question the screen is
 * opened to answer, and that is GP ascending.
 */
export const SHIPMENT_PROFITABILITY_SORT_FIELDS = ['code', 'customer', 'revenue', 'cost', 'gp', 'gpPercent'] as const;
export type ShipmentProfitabilitySortField = (typeof SHIPMENT_PROFITABILITY_SORT_FIELDS)[number];

const profitabilityDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.');

export const shipmentProfitabilityQuerySchema = listQuerySchema
  .extend({
    shipmentType: z.enum(SHIPMENT_TYPES).optional(),
    /** The booking's first issued invoice date — when the job was billed. */
    from: profitabilityDate.optional(),
    to: profitabilityDate.optional(),
    sortBy: z.enum(SHIPMENT_PROFITABILITY_SORT_FIELDS).optional(),
  })
  .refine((q) => q.from === undefined || q.to === undefined || q.from <= q.to, {
    message: 'The start date must be on or before the end date.',
    path: ['to'],
  });

// ------------------------------------------------------------------- DTOs

/** A subtotal in one currency, e.g. the quotation's "USD 2,121.00". */
export interface CurrencyAmountDto {
  currencyCode: string;
  amount: string;
}

/** One row of Awaiting Freight Inv (sheet row 7). */
export interface AwaitingFreightInvRow {
  shipmentId: string;
  bookingCode: string;
  bookingStatus: ShipmentStatus;
  inquiryCode: string;
  quotationId: string;
  quotationCode: string;
  quotationDate: string;
  customerName: string;
  commodity: string;
  shipmentType: ShipmentType;
  polName: string;
  polCode: string;
  podName: string;
  podCode: string;
  requiredContainer: string;
  /** L5: "Quote can see by click on the amount". One entry per currency. */
  quotedAmount: CurrencyAmountDto[];
  /** Null until somebody has saved a draft. */
  invoiceId: string | null;
  invoiceCode: string | null;
  invoiceState: 'AWAITING' | 'DRAFT';
}

/**
 * One row of Shipment Profitability (sheet `Shipment Profitabilit` row 6): a
 * booking and every issued debit invoice that names it, in base currency.
 *
 * Revenue is what the invoices bill; Cost is what their cost blocks say the
 * suppliers charged — the same two figures the invoice screen derives its GP
 * from (MODULE_ACCOUNTS §3.4). The sheet's samples fix GP % as GP ÷ Revenue.
 */
export interface ShipmentProfitabilityRow {
  shipmentId: string;
  bookingCode: string;
  bookingStatus: ShipmentStatus;
  quotationId: string;
  quotationCode: string;
  /** The live advise's HBL / HAWB. Null until the booking has been advised. */
  blNo: string | null;
  customerName: string;
  shipmentType: ShipmentType;
  loadingType: LoadingType | null;
  polCode: string;
  polName: string;
  podCode: string;
  podName: string;
  /** Base currency, the code the amounts below are in. */
  currencyCode: string;
  revenue: string;
  cost: string;
  gp: string;
  /** One decimal place. Null when nothing was billed, since there is nothing to divide by. */
  gpPercent: string | null;
}

export interface DebitInvoiceLineDto {
  id: string;
  source: InvoiceLineSource;
  costHeadId: string;
  costHeadName: string;
  containerSizeId: string | null;
  containerSizeName: string | null;
  costUnitId: string | null;
  unitName: string | null;
  quantity: string;
  unitPrice: string;
  /** Quantity x price, in the grid's own currency. */
  amount: string;
  /** Sheet "Total Amount (BDT)": amount x the grid's rate. */
  amountBase: string;
}

export interface DebitInvoiceCostDto {
  id: string;
  partyType: SupplierPartyType;
  partyId: string;
  partyName: string;
  supplierInvoiceNo: string | null;
  /** The uploaded file's display name, or null when nothing is uploaded. */
  supplierInvoiceFileName: string | null;
  currencyId: string;
  currencyCode: string;
  conversionRate: string;
  totalAmount: string;
  totalAmountBase: string;
  lines: DebitInvoiceLineDto[];
  /** §14.6: what Expense vouchers have paid against this credit invoice. */
  paidAmount: string;
  outstandingAmount: string;
  paymentStatus: PaymentStatus;
}

export interface DebitInvoiceReceiptDto {
  id: string;
  paymentDate: string;
  amount: string;
  amountBase: string;
  recordedAt: string;
  /** The Income voucher that banked it; null on a receipt from before the books. */
  journalEntryId: string | null;
  journalEntryCode: string | null;
  /** A discount given, not money received (§23): its voucher is a Journal. */
  isDiscount: boolean;
  /**
   * What the bank kept of it, in the base: that voucher's Bank Service Charge
   * line (client, 2026-10-21). Read from the books, never stored here. Null
   * when there was none.
   */
  bankChargeBase: string | null;
}

/**
 * An Account Set up row as the debit invoice prints it (client, 2026-11-09):
 * the account, then its branch's details, read from Bank Set up (§14.3).
 */
export interface DebitInvoiceBankAccountDto {
  id: string;
  /** "Bank Asia Plc, Ring Road · 08633033878" — what the dropdown shows. */
  label: string;
  accountName: string;
  accountNo: string;
  bankName: string;
  branch: string;
  bankAddress: string | null;
  swiftNo: string | null;
  routingNo: string | null;
  ibanNo: string | null;
  /** False once it is switched off on Account Set up; an invoice that already names it keeps it. */
  isActive: boolean;
}

/** The booking an invoice was raised against, as the invoice shows it. */
export interface DebitInvoiceBookingDto {
  shipmentId: string;
  bookingCode: string;
  bookingStatus: ShipmentStatus;
  shipmentType: ShipmentType;
  inquiryCode: string | null;
  quotationId: string | null;
  quotationCode: string | null;
  quotationDate: string | null;
  polName: string;
  polCode: string;
  podName: string;
  podCode: string;
  carrierName: string;
  commodity: string;
  requiredContainer: string;
}

/**
 * The bill numbers the invoice's booking is shipped under, as the printed note
 * names them (owner, 2026-12-01): HBL and MBL — HAWB and MAWB on air. On an
 * import the HBL is the overseas agent's. Each is null until the booking's
 * advise has been sent with that number on it.
 */
export interface DebitInvoiceReferencesDto {
  houseBillNo: string | null;
  masterBillNo: string | null;
}

export interface DebitInvoiceDto {
  id: string;
  code: string;
  kind: DebitInvoiceKind;
  status: DebitInvoiceStatus;
  paymentStatus: PaymentStatus;
  displayStatus: DebitInvoiceDisplayStatus;

  booking: DebitInvoiceBookingDto | null;
  /** Null when the invoice has no booking. */
  references: DebitInvoiceReferencesDto | null;
  customerId: string;
  customerName: string;

  invoiceDate: string;
  currencyId: string;
  currencyCode: string;
  conversionRate: string;
  baseCurrencyCode: string;

  lines: DebitInvoiceLineDto[];
  totalAmount: string;
  totalAmountBase: string;
  /** Money only; what was let go is `discountAmount`. */
  receivedAmount: string;
  discountAmount: string;
  outstandingAmount: string;

  /**
   * §3.9: null when the caller lacks VIEW_BUY_PRICE. Null, not an empty list,
   * so a screen cannot mistake "not shown to you" for "no costs".
   */
  costs: DebitInvoiceCostDto[] | null;
  costTotalBase: string | null;
  grossProfitBase: string | null;
  /** Null as well when there is no selling total to divide by. */
  grossProfitPercent: string | null;

  recipientEmails: string[];
  /** "Select Bank" (client, 2026-11-09): printed on the invoice. Null when none is chosen. */
  bankAccount: DebitInvoiceBankAccountDto | null;
  receipts: DebitInvoiceReceiptDto[];
  /** The Freight Certificate made from it, once there is one (2026-10-18). */
  freightCertificate: { id: string; code: string } | null;

  issuedAt: string | null;
  sentAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;

  /** §3.7, decided by the server so the screen cannot drift from the rule. */
  sellEditable: boolean;
  costEditable: boolean;
  cancellable: boolean;
}

/** One row of the Debit Invoice list (sheet `Debit note (Other)` row 7). */
export interface DebitInvoiceListRow {
  id: string;
  code: string;
  kind: DebitInvoiceKind;
  inquiryCode: string | null;
  quotationId: string | null;
  quotationCode: string | null;
  quotationDate: string | null;
  bookingCode: string | null;
  customerName: string;
  shipmentType: ShipmentType | null;
  polName: string | null;
  polCode: string | null;
  podName: string | null;
  podCode: string | null;
  invoiceDate: string;
  totalAmount: string;
  currencyCode: string;
  /** Money only; what was let go is `discountAmount`. */
  receivedAmount: string;
  discountAmount: string;
  outstandingAmount: string;
  status: DebitInvoiceStatus;
  displayStatus: DebitInvoiceDisplayStatus;
  cancellable: boolean;
}

/**
 * What `Make invoice` opens on, before anything is saved (§3.5). The same
 * shape the form saves, plus the booking's facts to read while filling it in.
 */
export interface DebitInvoicePrefillDto {
  booking: DebitInvoiceBookingDto;
  customerId: string;
  customerName: string;
  invoiceDate: string;
  currencyId: string;
  conversionRate: string;
  lines: (InvoiceLineInput & { costHeadName: string; containerSizeName: string | null; unitName: string | null })[];
  costs:
    | (Omit<InvoiceCostInput, 'lines'> & {
        partyName: string | null;
        lines: (InvoiceLineInput & {
          costHeadName: string;
          containerSizeName: string | null;
          unitName: string | null;
        })[];
      })[]
    | null;
  recipientEmails: string[];
  /** Anything the prefill could not do, said in words (e.g. mixed currencies). */
  notes: string[];
}

export interface InvoiceOptionDto {
  id: string;
  label: string;
}

/** What a cost-block grid draws from — the debit invoice's and the quotation's alike. */
export interface CostOptionsDto {
  baseCurrencyId: string | null;
  baseCurrencyCode: string | null;
  /** `rate` is today's workspace rate, or null where none can be resolved. */
  currencies: (InvoiceOptionDto & { code: string; rate: string | null })[];
  costHeads: (InvoiceOptionDto & { unitId: string | null; unitName: string | null })[];
  containerSizes: InvoiceOptionDto[];
  costUnits: InvoiceOptionDto[];
  carriers: InvoiceOptionDto[];
  agents: InvoiceOptionDto[];
  vendors: InvoiceOptionDto[];
}

export interface DebitInvoiceOptionsDto extends CostOptionsDto {
  customers: InvoiceOptionDto[];
  /** "Select Bank": the active Account Set up rows (client, 2026-11-09). */
  bankAccounts: DebitInvoiceBankAccountDto[];
  canViewBuyPrice: boolean;
}

// ===========================================================================
// Quotation Cost Details (client, 2026-10-18)
// ===========================================================================
//
// "On New debit invoice we have cost details. We want the same functionality on
// the quotation, and on the debit note the cost details will pull from the
// quotation." The debit invoice's cost blocks, on a quotation, less what only a
// supplier's actual bill carries (their invoice number and file). Internal:
// never printed and never sent, and saved on their own route so changing what
// the forwarder expects to pay never issues the customer a new revision.

/** AUTO is the price list's buy price for a charge the quotation pulled. */
export const QUOTATION_COST_LINE_SOURCES = ['AUTO', 'MANUAL'] as const;
export type QuotationCostLineSource = (typeof QUOTATION_COST_LINE_SOURCES)[number];

export const quotationCostLineInputSchema = invoiceLineInputSchema.extend({
  source: z.enum(QUOTATION_COST_LINE_SOURCES).default('MANUAL'),
});
export type QuotationCostLineInput = z.input<typeof quotationCostLineInputSchema>;

export const quotationCostInputSchema = z
  .object({
    partyType: z.enum(SUPPLIER_PARTY_TYPES),
    /** '' until somebody chooses one from the block's combo box. */
    partyId: optionalId,
    currencyId: idString('Choose the currency this cost is in.'),
    conversionRate: rate,
    lines: z.array(quotationCostLineInputSchema).max(200, 'That is too many lines for one block.'),
  })
  .superRefine((block, ctx) => {
    if (block.lines.length > 0 && block.partyId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['partyId'],
        message: `Choose the ${SUPPLIER_PARTY_LABEL[block.partyType].toLowerCase()} this cost is owed to.`,
      });
    }
  });
export type QuotationCostInput = z.input<typeof quotationCostInputSchema>;
export type QuotationCostData = z.output<typeof quotationCostInputSchema>;

/** `Save cost details`: the whole cost side, replaced. */
export const quotationCostsSaveSchema = z.object({
  costs: z.array(quotationCostInputSchema).max(20, 'That is too many cost blocks.'),
});
export type QuotationCostsSaveInput = z.input<typeof quotationCostsSaveSchema>;

export interface QuotationCostLineDto {
  id: string;
  source: QuotationCostLineSource;
  costHeadId: string;
  costHeadName: string;
  containerSizeId: string | null;
  containerSizeName: string | null;
  costUnitId: string | null;
  unitName: string | null;
  quantity: string;
  unitPrice: string;
  amount: string;
  amountBase: string;
}

export interface QuotationCostDto {
  id: string;
  partyType: SupplierPartyType;
  partyId: string;
  partyName: string;
  currencyId: string;
  currencyCode: string;
  conversionRate: string;
  totalAmount: string;
  totalAmountBase: string;
  lines: QuotationCostLineDto[];
}

/** A block as an unsaved cost side starts: what the form opens on. */
export type QuotationCostDraftDto = Omit<QuotationCostInput, 'lines'> & {
  partyName: string | null;
  lines: (QuotationCostLineInput & { costHeadName: string; containerSizeName: string | null; unitName: string | null })[];
};

/** The Cost Details section of one quotation. */
export interface QuotationCostsDto {
  quotationId: string;
  /** What is saved; null until the cost side has been saved once. */
  costs: QuotationCostDto[] | null;
  /** Where an unsaved cost side starts — the price list's buy prices. Empty once saved. */
  prefill: QuotationCostDraftDto[];
  /** Anything the prefill could not do, said in words. */
  notes: string[];
  /**
   * The selling total in base at today's rate for each charge's currency, for
   * the gross profit beside the costs. Null when a charge's currency has no rate.
   */
  sellTotalBase: string | null;
  /** Null until saved. */
  costTotalBase: string | null;
  /** Decided by the server: the grant, and a quotation that is still the live revision. */
  editable: boolean;
  options: CostOptionsDto;
}

/** One row of the Receivable-Payable list (sheet row 8). */
export interface ReceivablePayableRow {
  partyType: LedgerPartyType;
  partyId: string;
  partyCode: string;
  partyName: string;
  /** §3.6: the US-dollar-denominated part. */
  receivableUsd: string;
  /** §3.6: everything, converted to the workspace base. */
  receivableBase: string;
  payableUsd: string;
  payableBase: string;
  /**
   * The sheet's new "Unbilled Amount" (Design.xlsx 2026-09-27, F7): money on
   * jobs whose debit invoice has not been issued yet — §14.7.
   */
  unbilledUsd: string;
  unbilledBase: string;
  /** True when an opening balance is in a currency with no rate to convert it. */
  rateMissing: boolean;
}

export interface ReceivablePayableTotals {
  receivableUsd: string;
  receivableBase: string;
  unbilledUsd: string;
  unbilledBase: string;
  payableUsd: string;
  payableBase: string;
}

export const LEDGER_ENTRY_KINDS = [
  'OPENING',
  'DEBIT_INVOICE',
  'RECEIPT',
  // §23: what was let go on a debit invoice, by a Journal voucher.
  'DISCOUNT',
  'SUPPLIER_INVOICE',
  // §14.6: an Expense voucher against a credit invoice, and money in or out
  // against an opening balance.
  'PAYMENT',
  'OPENING_SETTLEMENT',
] as const;
export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

/** One row of a party's Ledger (sheet `Ledger.` row 7). */
export interface LedgerEntryDto {
  date: string;
  kind: LedgerEntryKind;
  side: 'RECEIVABLE' | 'PAYABLE';
  /** "Invoice No" — ours for a debit invoice, the supplier's for a cost. */
  reference: string;
  description: string;
  currencyCode: string;
  /** Positive raises the balance on its side; a receipt or a discount is negative. */
  amount: string;
  conversionRate: string | null;
  amountBase: string | null;
  paymentStatus: PaymentStatus | null;
  debitInvoiceId: string | null;
  /** A supplier invoice's cost block — what `Make Payment` settles. */
  creditInvoiceId: string | null;
  /** The voucher behind a receipt, discount, payment or settlement. */
  journalEntryId: string | null;
  journalEntryCode: string | null;
}

export interface LedgerDto {
  partyType: LedgerPartyType;
  partyId: string;
  partyCode: string;
  partyName: string;
  baseCurrencyCode: string | null;
  entries: LedgerEntryDto[];
  totals: ReceivablePayableTotals;
}
