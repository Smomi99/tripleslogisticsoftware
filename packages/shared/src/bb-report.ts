import { z } from 'zod';

/**
 * Report → BB Report: the monthly return a freight forwarder files with
 * Bangladesh Bank (Guidelines for Foreign Exchange Transactions, Chapter 17,
 * Para 7, Appendix 5). The client's workbook (docs/Month of Oct 2026.xlsx) has
 * one sheet per form:
 *
 *   Appex 97  outbound shipments on a charges-collect basis
 *   Appex 98  inbound shipments on a charges-collect basis
 *   Appex 99  outbound and inbound shipments on a prepaid basis
 *
 * Prepaid or collect is the booking's TOS, the rule BL Print already uses
 * (`freightTermsOf`, MODULE_DOCUMENTATION §13 Q8): EXW, FCA, FAS and FOB are
 * collect, every other term is prepaid.
 *
 * Several of the forms' columns are recorded nowhere in the product yet (LCAF,
 * what an overseas agent owes us, encashment certificates). They are printed
 * empty rather than guessed; CLAUDE.md §11 lists them.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.');

/** A return covers a month; a year is the most one request may span. */
export const BB_REPORT_MAX_DAYS = 366;

function daysBetween(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

export const bbReportQuerySchema = z
  .object({ from: isoDate, to: isoDate })
  .refine((q) => q.from <= q.to, { message: 'The From date must be on or before the To date.', path: ['to'] })
  .refine((q) => daysBetween(q.from, q.to) < BB_REPORT_MAX_DAYS, {
    message: 'Choose a period of one year or less.',
    path: ['to'],
  });
export type BbReportQuery = z.infer<typeof bbReportQuerySchema>;

const signOffText = z.string().trim().max(120, 'Keep it to 120 characters.').optional();

/**
 * The export also prints the forms' sign-off lines. None of these is stored
 * anywhere in the product (§11), so they are typed on the screen, sent with
 * the download, and never saved.
 */
export const bbReportExportQuerySchema = z
  .object({
    from: isoDate,
    to: isoDate,
    licenceNo: signOffText,
    ainNo: signOffText,
    signatoryName: signOffText,
    designation: signOffText,
    signedOn: isoDate.optional(),
  })
  .refine((q) => q.from <= q.to, { message: 'The From date must be on or before the To date.', path: ['to'] })
  .refine((q) => daysBetween(q.from, q.to) < BB_REPORT_MAX_DAYS, {
    message: 'Choose a period of one year or less.',
    path: ['to'],
  });
export type BbReportExportQuery = z.infer<typeof bbReportExportQuerySchema>;

/** A sum in one currency. Money crosses the wire as a string (§4 rule 6). */
export interface BbAmountDto {
  currencyCode: string;
  amount: string;
}

/**
 * One line of a statement: one house bill on an outbound form, one booking on
 * an inbound one. Which money fields a form prints is the form's business;
 * an empty list or a null is a column with nothing recorded.
 */
export interface BbRowDto {
  key: string;
  /** Every booking the line covers: a house bill can cover several (CR-005). */
  bookingNos: string[];
  shipmentType: 'SEA' | 'AIR';
  /** "Name of counterpart freight forwarder": the overseas agent. */
  counterpart: string | null;
  mblNo: string | null;
  mblDate: string | null;
  hblNo: string | null;
  hblDate: string | null;
  /** Destination port (97), country of destination (99) or country of shipment (98, 99). */
  place: string | null;
  /** EXP No on an outbound form, LCAF No on an inbound one. */
  refNo: string | null;
  refDate: string | null;
  /** What the carriers billed, in base (Taka). */
  carrierBase: string | null;
  /** What the carriers billed, in the currencies they billed in. */
  carrierFc: BbAmountDto[];
  /** What the overseas agent billed us. */
  agentFc: BbAmountDto[];
  /** What is still owed to the agent at the report's date. */
  agentOutstandingFc: BbAmountDto[];
  /** Invoiced to the customer (the importer), in a foreign currency. */
  customerFc: BbAmountDto[];
  /** Invoiced to the customer, in base. */
  customerBase: string | null;
}

/** Appex 98 §2: one payment made to an overseas agent. */
export interface BbPaymentRowDto extends BbRowDto {
  paidOn: string;
  paidFc: BbAmountDto;
}

/** A booking in the period that is on neither statement, and why. */
export interface BbUnclassifiedDto {
  bookingNos: string[];
  hblNo: string | null;
  direction: 'OUTBOUND' | 'INBOUND';
  reason: string;
}

/**
 * An outbound house bill whose advise was sent with its ETD in the period, but
 * which is not issued on BL Print yet: on no form until it is, so the screen
 * names it to be issued before the return is filed (owner, 2026-12-09).
 */
export interface BbNotIssuedDto {
  /** Every booking the bill covers (CR-005). */
  bookingNos: string[];
  hblNo: string;
  /** The day it is placed by: the advise's ETD, the booking's, or the draft's Laden on Board date. */
  etd: string;
}

export interface BbReportDto {
  from: string;
  to: string;
  baseCurrencyCode: string;
  companyName: string;
  /** The Business Settings address, line by line. */
  companyAddress: string[];
  appex97: {
    /** Part B: house bills issued in the period. */
    shipments: BbRowDto[];
  };
  appex98: {
    /** Part A: earlier inbound bookings still owed to the agent at the end of the period. */
    outstanding: BbRowDto[];
    /** Part B: inbound bookings with their ETD in the period, arrived or not (owner, 2026-12-07). */
    shipments: BbRowDto[];
    /** §2: payments made to the agents in the period. */
    payments: BbPaymentRowDto[];
  };
  appex99: {
    outbound: BbRowDto[];
    outboundTotal: BbAmountDto[];
    /** Owed to agents on earlier prepaid outbound bills, as the period opened. */
    openingBalance: BbAmountDto[];
    amountPayable: BbAmountDto[];
    inbound: BbRowDto[];
    /** Paid to agents in the period on prepaid bookings, both ways. */
    remitted: BbAmountDto[];
  };
  unclassified: BbUnclassifiedDto[];
  notIssued: BbNotIssuedDto[];
}

/** The sheet names in the client's workbook, kept as they wrote them. */
export const BB_REPORT_SHEETS = ['Appex 97', 'Appex 98', 'Appex 99'] as const;
