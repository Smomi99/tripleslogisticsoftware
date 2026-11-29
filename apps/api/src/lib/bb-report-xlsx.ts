import type { BbAmountDto, BbPaymentRowDto, BbReportDto, BbRowDto } from '@ff/shared';
import ExcelJS from 'exceljs';

/**
 * The BB Report as the client files it: docs/Month of Oct 2026.xlsx, one sheet
 * per Appendix 5 form, with the same headings, column numbering, declarations
 * and sign-off lines, in Times New Roman on landscape A4.
 *
 * A column the product does not record prints empty, so the accounts officer
 * can fill it in Excel before signing — never a figure we made up.
 */

export interface BbSignOff {
  licenceNo?: string | undefined;
  ainNo?: string | undefined;
  signatoryName?: string | undefined;
  designation?: string | undefined;
  /** YYYY-MM-DD. */
  signedOn: string;
}

const FONT = 'Times New Roman';
const THIN = { style: 'thin' as const };
const BOX: Partial<ExcelJS.Borders> = { top: THIN, left: THIN, bottom: THIN, right: THIN };
const DOTS = '……………………';
const TAKA_FORMAT = '#,##0.00';
const DATE_FORMAT = 'dd.mm.yyyy';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** "2026-10-01" → "01/10/2026", the forms' period style. */
function slashed(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

/** "2026-10-25" → "25.10.2026", the sign-off date style. */
function dotted(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}.${m}.${y}`;
}

/** "the month of October 2026" for a whole calendar month, otherwise the dates. */
export function periodPhrase(from: string, to: string): string {
  const [y, m] = from.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const wholeMonth = from.endsWith('-01') && to === `${from.slice(0, 8)}${String(lastDay).padStart(2, '0')}`;
  return wholeMonth ? `the month of ${MONTHS[m - 1]} ${y}` : `the period from ${slashed(from)} to ${slashed(to)}`;
}

type CellValue = string | number | Date | null;

/** One figure in one currency is a number with its code; several are text. */
function fcCell(amounts: readonly BbAmountDto[]): { value: CellValue; numFmt?: string } {
  if (amounts.length === 0) return { value: null };
  if (amounts.length === 1) {
    const [only] = amounts as [BbAmountDto];
    return { value: Number(only.amount), numFmt: `"${only.currencyCode} "#,##0.00` };
  }
  return {
    value: amounts
      .map((a) => `${a.currencyCode} ${Number(a.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
      .join(' + '),
  };
}

function takaCell(amount: string | null): { value: CellValue; numFmt?: string } {
  return amount === null ? { value: null } : { value: Number(amount), numFmt: TAKA_FORMAT };
}

function dateCell(day: string | null): { value: CellValue; numFmt?: string } {
  return day === null ? { value: null } : { value: new Date(`${day}T00:00:00Z`), numFmt: DATE_FORMAT };
}

function textCell(text: string | null): { value: CellValue } {
  return { value: text };
}

type Cell = { value: CellValue; numFmt?: string };

/** A header column: one label over two rows, or a label over a pair of sub-labels. */
interface HeaderColumn {
  label: string;
  sub?: readonly [string, string];
  /** The pair takes one number on the numbering row (98's FC / Taka). */
  oneNumber?: boolean;
}

class Form {
  readonly sheet: ExcelJS.Worksheet;
  readonly columns: number;
  row = 1;

  constructor(book: ExcelJS.Workbook, name: string, widths: readonly number[]) {
    this.sheet = book.addWorksheet(name, {
      views: [{ showGridLines: false, zoomScale: 85 }],
      pageSetup: {
        paperSize: 9,
        orientation: 'landscape',
        scale: 80,
        horizontalCentered: true,
        margins: { left: 0.2, right: 0.2, top: 0.25, bottom: 0.25, header: 0.3, footer: 0.3 },
      },
    });
    this.columns = widths.length;
    this.sheet.columns = widths.map((width) => ({ width }));
  }

  private cell(row: number, column: number): ExcelJS.Cell {
    return this.sheet.getCell(row, column);
  }

  private style(cell: ExcelJS.Cell, font: Partial<ExcelJS.Font>, alignment?: Partial<ExcelJS.Alignment>): void {
    cell.font = { name: FONT, size: 11, ...font };
    if (alignment !== undefined) cell.alignment = alignment;
  }

  /** "See Chapter 17 | Para 7 … App 5 | 97" — the boxed reference line on row 1. */
  reference(formNo: string): void {
    const r = this.row;
    this.sheet.mergeCells(r, 1, r, 2);
    this.sheet.mergeCells(r, 3, r, 4);
    const boxes: [number, string][] = [
      [1, 'See Chapter 17'],
      [3, 'Para 7'],
      [this.columns - 1, 'App 5'],
      [this.columns, formNo],
    ];
    for (const [column, text] of boxes) {
      const cell = this.cell(r, column);
      cell.value = text;
      this.style(cell, { bold: true, size: 14 }, { horizontal: column === 1 ? 'left' : 'center', vertical: 'middle' });
      cell.border = BOX;
    }
    for (const column of [2, 4]) this.cell(r, column).border = BOX;
    this.sheet.getRow(r).height = 18;
    this.row += 2;
  }

  /** A line across the whole form, centred and bold. */
  title(text: string): void {
    this.sheet.mergeCells(this.row, 1, this.row, this.columns);
    const cell = this.cell(this.row, 1);
    cell.value = text;
    this.style(cell, { bold: true, size: 12 }, { horizontal: 'center' });
    this.row += 1;
  }

  /** A line of text starting in column A, left as Excel draws it. */
  line(text: string, font: Partial<ExcelJS.Font> = {}): void {
    const cell = this.cell(this.row, 1);
    cell.value = text;
    this.style(cell, font, { vertical: 'top' });
    this.row += 1;
  }

  gap(): void {
    this.row += 1;
  }

  /** The two header rows and the numbering row under them. */
  header(columns: readonly HeaderColumn[], heights: readonly [number, number]): void {
    const top = this.row;
    let column = 1;
    let number = 1;
    for (const h of columns) {
      const label = (r: number, c: number, text: string): void => {
        const cell = this.cell(r, c);
        cell.value = text;
        this.style(cell, { size: 10 }, { horizontal: 'center', vertical: 'top', wrapText: true });
        cell.border = BOX;
      };
      if (h.sub === undefined) {
        this.sheet.mergeCells(top, column, top + 1, column);
        label(top, column, h.label);
        this.cell(top + 1, column).border = BOX;
        this.numbered(top + 2, column, column, number);
        column += 1;
        number += 1;
      } else {
        this.sheet.mergeCells(top, column, top, column + 1);
        label(top, column, h.label);
        this.cell(top, column + 1).border = BOX;
        label(top + 1, column, h.sub[0]);
        label(top + 1, column + 1, h.sub[1]);
        if (h.oneNumber === true) {
          this.numbered(top + 2, column, column + 1, number);
          number += 1;
        } else {
          this.numbered(top + 2, column, column, number);
          this.numbered(top + 2, column + 1, column + 1, number + 1);
          number += 2;
        }
        column += 2;
      }
    }
    this.sheet.getRow(top).height = heights[0];
    this.sheet.getRow(top + 1).height = heights[1];
    this.row = top + 3;
  }

  private numbered(r: number, first: number, last: number, n: number): void {
    if (last > first) this.sheet.mergeCells(r, first, r, last);
    const cell = this.cell(r, first);
    cell.value = n;
    this.style(cell, { size: 10 }, { horizontal: 'center' });
    for (let c = first; c <= last; c += 1) this.cell(r, c).border = BOX;
  }

  /** A part heading inside a table ("Part - A: …"). */
  part(text: string): void {
    this.gap();
    this.line(text, { bold: true });
    this.gap();
  }

  /** One statement line, boxed, every column. */
  data(cells: readonly Cell[]): void {
    const r = this.row;
    for (let c = 1; c <= this.columns; c += 1) {
      const cell = this.cell(r, c);
      const given = cells[c - 1];
      cell.value = given?.value ?? null;
      if (given?.numFmt !== undefined) cell.numFmt = given.numFmt;
      // Figures right-aligned; text, dates and the SL number centred, as on the client's sheets.
      const numeric = typeof given?.value === 'number' && c > 1;
      this.style(cell, { size: 9 }, { horizontal: numeric ? 'right' : 'center', vertical: 'middle', wrapText: true });
      cell.border = BOX;
    }
    this.row += 1;
  }

  /** A part with nothing in it still shows one ruled line, as the client's sheets do. */
  rows(lines: readonly (readonly Cell[])[]): void {
    if (lines.length === 0) {
      // Sized, or an empty row collapses and its two rules draw as one thick line.
      this.sheet.getRow(this.row).height = 18;
      this.data([]);
    }
    for (const line of lines) this.data(line);
  }

  /** "Total" and the like: a label across all but the last column, the figure in it. */
  sum(label: string, amounts: readonly BbAmountDto[]): void {
    const r = this.row;
    this.sheet.mergeCells(r, 1, r, this.columns - 1);
    const head = this.cell(r, 1);
    head.value = label;
    this.style(head, { size: 10, bold: true }, { horizontal: 'left', vertical: 'middle' });
    const figure = fcCell(amounts);
    const cell = this.cell(r, this.columns);
    cell.value = figure.value ?? 0;
    cell.numFmt = figure.numFmt ?? TAKA_FORMAT;
    this.style(cell, { size: 9, bold: true }, { horizontal: 'right', vertical: 'middle' });
    for (let c = 1; c <= this.columns; c += 1) this.cell(r, c).border = BOX;
    this.row += 1;
  }

  /** "Declaration by Freight Forwarder" and its paragraph. */
  declaration(text: string): void {
    this.gap();
    this.sheet.mergeCells(this.row, 1, this.row, this.columns);
    const head = this.cell(this.row, 1);
    head.value = 'Declaration by Freight Forwarder';
    this.style(head, { bold: true, underline: true, size: 12 }, { horizontal: 'center', vertical: 'top' });
    this.sheet.getRow(this.row).height = 22;
    this.row += 1;

    this.sheet.mergeCells(this.row, 1, this.row, this.columns);
    const body = this.cell(this.row, 1);
    body.value = text;
    this.style(body, {}, { horizontal: 'left', vertical: 'top', wrapText: true });
    // Excel does not size a merged row to its text, so it is sized here.
    const width = (this.sheet.columns ?? []).reduce((sum, c) => sum + (c.width ?? 9), 0);
    const lines = Math.ceil(text.length / Math.max(40, width * 1.05));
    this.sheet.getRow(this.row).height = lines * 15 + 6;
    this.row += 2;
  }

  signature(company: string, signOff: BbSignOff, named = true): void {
    this.line('Signature: …………………………………………………………');
    this.line(
      named
        ? `Name of designated official of Freight Forwarder: ${company}  ${signOff.signatoryName ?? DOTS}`
        : `Name of designated official: ${signOff.signatoryName ?? DOTS}`,
    );
    this.line(`Designation: ${signOff.designation ?? DOTS}`);
    this.line(`Date: ${dotted(signOff.signedOn)}`);
  }
}

function forwarderLines(form: Form, report: BbReportDto, signOff: BbSignOff): void {
  const address = report.companyAddress.join(', ');
  form.line(
    `Name and address of the freight forwarder: ${report.companyName.toUpperCase()}${address === '' ? '' : `, ${address}`}, AIN NO. ${signOff.ainNo ?? DOTS}`,
  );
  form.gap();
  form.line(`Licence No. ${signOff.licenceNo ?? DOTS}`);
  form.gap();
}

const counterpartOf = (row: BbRowDto): Cell => textCell(row.counterpart);

/** SL, counterpart, MBL No + Date, HBL No + Date, place, ref No + Date: the forms' first nine columns. */
function identity(sl: number, row: BbRowDto): Cell[] {
  return [
    { value: sl },
    counterpartOf(row),
    textCell(row.mblNo),
    dateCell(row.mblDate),
    textCell(row.hblNo),
    dateCell(row.hblDate),
    textCell(row.place),
    textCell(row.refNo),
    dateCell(row.refDate),
  ];
}

const BILL_COLUMNS = (place: string, ref: string, counterpart: string): HeaderColumn[] => [
  { label: 'SL No' },
  { label: counterpart },
  { label: 'Details of MAWB/MBL', sub: ['No', 'Date'] },
  { label: 'Details of HAWB/HBL', sub: ['No', 'Date'] },
  { label: place },
  { label: ref },
  { label: 'Date' },
];

function appex97(book: ExcelJS.Workbook, report: BbReportDto, signOff: BbSignOff): void {
  const form = new Form(book, 'Appex 97', [4.9, 31.9, 19.9, 10.6, 16.1, 9.9, 15.9, 16.7, 10.7, 14, 16, 16, 12]);
  form.reference('97');
  form.title('STATEMENT SHOWING THE PARTICULARS OF SHIPMENTS UNDER');
  form.title(`OUTBOUND AIR/SEA CARGO DURING THE PERIOD FROM ${slashed(report.from)} TO ${slashed(report.to)}`);
  form.gap();
  forwarderLines(form, report, signOff);
  form.line('1. Particulars of outbound shipments on charges collect basis', { bold: true, size: 12 });
  form.gap();
  form.header(
    [
      ...BILL_COLUMNS('Destination', 'EXP No', 'Name of counterpart freight forwarder'),
      { label: 'Charges Paid to airlines/Shippinglines (Taka)' },
      { label: 'Charges recievable from overseas freight forwarder(FC)' },
      { label: 'Service charges/profit share payable to overseas freight forwarder (FC)' },
      { label: 'Net amount receivable (FC)' },
    ],
    [20, 72],
  );

  form.part('Part - A: Statement of earlier months for which receivables remain outstanding');
  // What an overseas agent owes us is not recorded in the product (§11).
  form.rows([]);

  form.part('Part - B : Statement of shipments sent during the reporting month');
  form.rows(
    report.appex97.shipments.map((row, i) => [
      ...identity(i + 1, row),
      takaCell(row.carrierBase),
      { value: null },
      fcCell(row.agentFc),
      { value: null },
    ]),
  );

  form.declaration(
    `We do hereby declare that the statement furnished above is a complete and factually correct statement of HAWBs/HBLs issued by us during ${periodPhrase(report.from, report.to)} against export made on FOB basis. We do undertake to be held responsible for false statement/declaration, if detected, under FER Act, 1947.`,
  );
  form.signature(report.companyName, signOff);
  form.gap();
  form.line('2. Particulars of payment repatriated during the reporting month', { bold: true, size: 12 });
  form.gap();
  form.header(
    [
      ...BILL_COLUMNS('Destination', 'EXP No', 'Name of counterpart freight forwarders'),
      { label: 'Amount repatriated (FC)' },
      { label: 'Encashment Certificate Ref. No.' },
      { label: 'Date of issue' },
    ],
    [20, 46],
  );
  // Money received from overseas agents is not recorded against shipments (§11).
  form.rows([]);
}

function appex98(book: ExcelJS.Workbook, report: BbReportDto, signOff: BbSignOff): void {
  const form = new Form(book, 'Appex 98', [4.6, 40, 20, 12, 18, 12, 15, 20, 12, 14, 15, 16, 18, 14]);
  form.reference('98');
  form.title('STATEMENT SHOWING THE PARTICULARS OF SHIPMENTS UNDER');
  form.title(`INBOUND AIR/SEA CARGO DURING THE PERIOD FROM ${slashed(report.from)} TO ${slashed(report.to)}`);
  form.gap();
  forwarderLines(form, report, signOff);
  form.line('1. Particulars of inbound shipments on charges collect basis', { bold: true, size: 12 });
  form.gap();
  form.header(
    [
      ...BILL_COLUMNS('Country of shipment', 'LCAF No./ Ref. No.', 'Name of counterpart freight forwarders'),
      { label: 'Charges received/receivable form importers', sub: ['FC', 'Taka'], oneNumber: true },
      { label: 'Charges Payable to overseas freight forwarder(FC)' },
      { label: 'Service charges/profit share receivable from overseas freight forwarder (FC)' },
      { label: 'Net amount Payable (FC)' },
    ],
    [60, 66],
  );

  const line = (sl: number, row: BbRowDto, net: readonly BbAmountDto[]): Cell[] => [
    ...identity(sl, row),
    fcCell(row.customerFc),
    takaCell(row.customerBase),
    fcCell(row.agentFc),
    // Profit share an agent owes us is not recorded (§11).
    { value: null },
    fcCell(net),
  ];

  form.part('Part - A: Statement of earlier months for which Payables remain outstanding');
  form.rows(report.appex98.outstanding.map((row, i) => line(i + 1, row, row.agentOutstandingFc)));
  form.part('Part - B : Statement of shipments received during the reporting month');
  form.rows(report.appex98.shipments.map((row, i) => line(i + 1, row, row.agentFc)));

  form.declaration(
    `We do hereby declare that the statement furnished above is a complete and factually correct statement of HAWBs/HBLs against inward shipment during ${periodPhrase(report.from, report.to)} against import made on FOB basis. We do undertake to be held responsible for false statement/declaration, if detected, under FER Act, 1947.`,
  );
  form.signature(report.companyName, signOff);
  form.gap();
  form.line('2. Particulars of payment made during the reporting month', { bold: true, size: 12 });
  form.gap();
  form.header(
    [
      ...BILL_COLUMNS('Country of shipment', 'LCAF No./ Ref. No.', 'Name of counterpart freight forwarders'),
      { label: 'Charges received form importers', sub: ['FC', 'Taka'] },
      { label: 'Charges paid to overseas freight forwarder (FC)' },
      { label: 'Date of remittance' },
      { label: 'Net amount payable (FC)' },
    ],
    [40, 98],
  );
  form.rows(
    report.appex98.payments.map((row: BbPaymentRowDto, i) => [
      ...identity(i + 1, row),
      fcCell(row.customerFc),
      takaCell(row.customerBase),
      fcCell([row.paidFc]),
      dateCell(row.paidOn),
      fcCell(row.agentOutstandingFc),
    ]),
  );
  form.gap();
  form.signature(report.companyName, signOff, false);
}

function appex99(book: ExcelJS.Workbook, report: BbReportDto, signOff: BbSignOff): void {
  const form = new Form(book, 'Appex 99', [4.6, 28, 16.7, 11, 15.9, 11, 14, 18, 11, 16, 19.3]);
  const { appex99: data } = report;
  form.reference('99');
  form.title('STATEMENT SHOWING THE PARTICULARS OF SHIPMENTS');
  form.title(`DURING THE PERIOD FROM ${slashed(report.from)} TO ${slashed(report.to)}`);
  form.gap();
  forwarderLines(form, report, signOff);
  form.line('1. Particulars of outbound shipments on prepaid basis', { bold: true, size: 12 });
  form.gap();
  form.header(
    [
      ...BILL_COLUMNS('Country of Destination', 'EXP No.', 'Name of counterpart freight forworders'),
      { label: 'Charges to airlines/shippinglines (Tk)' },
      { label: 'Charges Payable to overseas freight forwarder(FC)' },
    ],
    [45, 42],
  );
  form.rows(data.outbound.map((row, i) => [...identity(i + 1, row), takaCell(row.carrierBase), fcCell(row.agentFc)]));
  form.sum('Total', data.outboundTotal);
  form.sum('Add: Opening balance', data.openingBalance);
  form.sum('Amount payable', data.amountPayable);

  form.gap();
  form.line('2. Particulars of inbound shipments on prepaid basis', { bold: true, size: 12 });
  form.gap();
  form.header(
    [
      ...BILL_COLUMNS('Country of shipment', 'LCAF No./ Ref. No.', 'Name of counterpart freight forwarders'),
      { label: 'Charges to airlines/shipping lines (FC)' },
      { label: 'charges receivable from overseas freight forwarder (FC)' },
    ],
    [45, 30],
  );
  form.rows(
    data.inbound.map((row, i) => [
      ...identity(i + 1, row),
      fcCell(row.carrierFc),
      // What an overseas agent owes us is not recorded (§11).
      { value: null },
    ]),
  );
  form.gap();
  // Receivables from agents are not recorded, so the balance is what is payable.
  form.sum('Balance receivable/Payable', data.amountPayable);

  const remitted =
    data.remitted.length === 0
      ? '0.00'
      : data.remitted
          .map((a) => `${a.currencyCode} ${Number(a.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
          .join(' + ');
  form.declaration(
    `We do hereby declare that the statement furnished above is a complete and factually correct prepaid statement of HAWBs/HBLs against outward/inward shipment during ${periodPhrase(report.from, report.to)}. During the reporting month, we have repatriated/remitted ${remitted} for which necessary payment of applicable taxes of Tk ${DOTS} have been deducted/paid. We do undertake to be held responsible for false statement/declaration, if detected, under FER Act, 1947.`,
  );
  form.signature(report.companyName, signOff);
}

export async function bbReportWorkbook(report: BbReportDto, signOff: BbSignOff): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = report.companyName;
  appex97(book, report, signOff);
  appex98(book, report, signOff);
  appex99(book, report, signOff);
  return Buffer.from(await book.xlsx.writeBuffer());
}
