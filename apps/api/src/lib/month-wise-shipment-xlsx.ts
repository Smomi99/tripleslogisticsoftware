import {
  type ContainerCountDto,
  MOVEMENT_TYPE_LABEL,
  type MonthWiseShipmentDto,
  SHIPMENT_MODE_LABEL,
} from '@ff/shared';
import ExcelJS from 'exceljs';

/**
 * Month-wise Shipment as a workbook: the same rows and totals as the screen
 * (lib/month-wise-shipment.ts), one sheet, the company's name on top.
 */

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** "2026-12" → "December 2026". */
export function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${MONTHS[m - 1]} ${y}`;
}

/** "2026-12-03" → a date Excel shows as a date, not as text. */
const excelDay = (day: string | null): Date | null => (day === null || day === '' ? null : new Date(`${day}T00:00:00Z`));

export const containerText = (containers: readonly ContainerCountDto[]): string =>
  containers.map((c) => `${c.count} × ${c.sizeCode}`).join(', ');

const number = (value: string | null): number | null => (value === null ? null : Number(value));

const COLUMNS: { header: string; width: number; numFmt?: string; right?: boolean }[] = [
  { header: 'SL No', width: 7, right: true },
  { header: 'ETD', width: 12, numFmt: 'dd.mm.yyyy' },
  { header: 'Booking No', width: 17 },
  { header: 'Customer', width: 30 },
  { header: 'Mode', width: 14 },
  { header: 'Movement', width: 12 },
  { header: 'POL / AOL', width: 20 },
  { header: 'POD / AOD', width: 20 },
  { header: 'Carrier', width: 22 },
  { header: 'Vessel / Flight', width: 24 },
  { header: 'ETA', width: 12, numFmt: 'dd.mm.yyyy' },
  { header: 'HBL / HAWB No', width: 18 },
  { header: 'MBL / MAWB No', width: 18 },
  { header: 'Containers', width: 18 },
  { header: 'Cartons', width: 10, numFmt: '#,##0', right: true },
  { header: 'Gross Wt (KG)', width: 14, numFmt: '#,##0.00', right: true },
  { header: 'Volume (CBM)', width: 13, numFmt: '#,##0.000', right: true },
  { header: 'Chargeable Wt (KG)', width: 17, numFmt: '#,##0.00', right: true },
  { header: 'Advise No', width: 17 },
];

export async function monthWiseShipmentWorkbook(report: MonthWiseShipmentDto, companyName: string): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Month-wise Shipment', {
    pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = COLUMNS.map((c) => ({ width: c.width }));

  sheet.addRow([companyName]).font = { bold: true, size: 13 };
  sheet.addRow(['Month-wise Shipment']).font = { bold: true, size: 12 };
  sheet.addRow([`${monthName(report.month)}, by ETD · bookings whose Shipment Advise has been sent`]);
  sheet.addRow([]);

  const header = sheet.addRow(COLUMNS.map((c) => c.header));
  header.font = { bold: true };
  header.eachCell((cell, n) => {
    cell.alignment = { horizontal: COLUMNS[n - 1]?.right === true ? 'right' : 'left' };
    cell.border = { bottom: { style: 'thin' } };
  });
  sheet.views = [{ state: 'frozen', ySplit: header.number }];

  report.rows.forEach((r, i) => {
    const line = sheet.addRow([
      i + 1,
      excelDay(r.etd),
      r.bookingNo,
      r.customerName,
      SHIPMENT_MODE_LABEL[r.mode],
      MOVEMENT_TYPE_LABEL[r.movementType],
      r.pol,
      r.pod,
      r.carrier,
      r.vesselOrFlight,
      excelDay(r.eta),
      r.hblNo,
      r.mblNo,
      containerText(r.containers) || null,
      r.cartons,
      number(r.grossWeightKg),
      number(r.volumeCbm),
      number(r.chargeableWeightKg),
      r.adviseNo,
    ]);
    COLUMNS.forEach((c, n) => {
      const cell = line.getCell(n + 1);
      if (c.numFmt !== undefined) cell.numFmt = c.numFmt;
      if (c.right === true) cell.alignment = { horizontal: 'right' };
    });
  });

  // The totals line sits under its own columns.
  const t = report.totals;
  const totalLine = sheet.addRow([
    null, null, null, 'Total', null, null, null, null, null, null, null, null, null,
    containerText(t.containers) || null,
    t.cartons,
    Number(t.grossWeightKg),
    Number(t.volumeCbm),
    Number(t.chargeableWeightKg),
    null,
  ]);
  totalLine.font = { bold: true };
  COLUMNS.forEach((c, n) => {
    const cell = totalLine.getCell(n + 1);
    cell.border = { top: { style: 'thin' } };
    if (c.numFmt !== undefined) cell.numFmt = c.numFmt;
    if (c.right === true) cell.alignment = { horizontal: 'right' };
  });

  sheet.addRow([]);
  const summary: [string, string][] = [
    ['Shipments', String(t.shipments)],
    ...t.byMode.map((m): [string, string] => [SHIPMENT_MODE_LABEL[m.mode], String(m.count)]),
    ...t.byMovement.map((m): [string, string] => [MOVEMENT_TYPE_LABEL[m.movementType], String(m.count)]),
  ];
  if (t.containers.length > 0) summary.push(['FCL containers', `${containerText(t.containers)} (${Number(t.teu)} TEU)`]);
  for (const [label, value] of summary) {
    const line = sheet.addRow([null, null, label, value]);
    line.getCell(3).font = { bold: true };
  }
  if (report.withoutEtd.length > 0) {
    sheet.addRow([]);
    sheet.addRow([null, null, `Sent, but with no ETD on the advise or the booking, so in no month: ${report.withoutEtd.join(', ')}`]);
  }

  return Buffer.from(await book.xlsx.writeBuffer());
}
