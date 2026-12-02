import { describe, expect, it } from 'vitest';

import { type DebitInvoicePdfInput, renderDebitInvoicePdf, shipmentReferences } from './debit-invoice-pdf';
import { extractPdfText } from './pdf-text';

/**
 * The bill and box numbers on the debit note (owner, 2026-11-29): export
 * names the HBL, MBL and container numbers; import the same, with the HBL
 * being the overseas agent's (owner, 2026-12-01). Each "if available" — one
 * not on record is left off the page.
 */

const advise = { houseBlNo: 'TSLHBL2611190025', mblNo: 'SITC26TJCTG0412', agentHblNo: null };
const importAdvise = { ...advise, agentHblNo: 'AGT-HBL-88231' };
const boxes = ['SITU9130071', 'SITU9130086', null, '  '];

describe('which numbers the debit note names', () => {
  it('names the HBL, MBL and containers on an export', () => {
    expect(shipmentReferences({ inbound: false, isAir: false, advise, containerNos: boxes })).toEqual({
      houseBillNo: 'TSLHBL2611190025',
      masterBillNo: 'SITC26TJCTG0412',
      containerNos: ['SITU9130071', 'SITU9130086'],
    });
  });

  it('names the agent’s HBL on an import, never our own house bill number', () => {
    expect(shipmentReferences({ inbound: true, isAir: false, advise: importAdvise, containerNos: boxes })).toEqual({
      houseBillNo: 'AGT-HBL-88231',
      masterBillNo: 'SITC26TJCTG0412',
      containerNos: ['SITU9130071', 'SITU9130086'],
    });
  });

  it('leaves the house bill off an import until the Agent HBL is typed', () => {
    expect(shipmentReferences({ inbound: true, isAir: false, advise, containerNos: boxes }).houseBillNo).toBeNull();
    expect(
      shipmentReferences({
        inbound: true,
        isAir: false,
        advise: { ...advise, agentHblNo: '  ' },
        containerNos: boxes,
      }).houseBillNo,
    ).toBeNull();
  });

  it('names the agent’s HAWB and the MAWB on an air import', () => {
    expect(shipmentReferences({ inbound: true, isAir: true, advise: importAdvise, containerNos: [] })).toEqual({
      houseBillNo: 'AGT-HBL-88231',
      masterBillNo: 'SITC26TJCTG0412',
      containerNos: [],
    });
  });

  it('names no containers on air', () => {
    expect(shipmentReferences({ inbound: false, isAir: true, advise, containerNos: boxes }).containerNos).toEqual([]);
  });

  it('has nothing to name before the advise is sent and the boxes are loaded', () => {
    expect(shipmentReferences({ inbound: false, isAir: false, advise: null, containerNos: [] })).toEqual({
      houseBillNo: null,
      masterBillNo: null,
      containerNos: [],
    });
  });

  it('treats a blank MBL as not yet typed, and lists a box once', () => {
    const refs = shipmentReferences({
      inbound: false,
      isAir: false,
      advise: { houseBlNo: 'TSLHBL1', mblNo: '  ', agentHblNo: null },
      containerNos: ['SITU9130071', 'SITU9130071'],
    });
    expect(refs.masterBillNo).toBeNull();
    expect(refs.containerNos).toEqual(['SITU9130071']);
  });
});

const note = (booking: Partial<NonNullable<DebitInvoicePdfInput['booking']>>): DebitInvoicePdfInput => ({
  companyName: 'Triple S Logistics',
  companyDetails: [],
  logo: null,
  invoiceNo: 'DN-2026-000016',
  invoiceDate: '2026-11-19',
  status: 'ISSUED',
  customerName: 'DOCKYARD & ENGINEERING WORKS LTD',
  customerAddress: null,
  booking: {
    bookingNo: 'BKG-2026-000025',
    quotationNo: 'QTN-2026-000020',
    inquiryNo: 'INQ-2026-000099',
    shipmentType: 'Sea',
    isAir: false,
    polName: 'Tianjin',
    podName: 'Chattogram',
    carrierName: 'SITC',
    commodity: 'Wheel Chair',
    requiredContainer: '40HC(4)',
    houseBillNo: null,
    masterBillNo: null,
    containerNos: [],
    ...booking,
  },
  currencyCode: 'USD',
  lines: [
    { description: 'Ocean Freight', containerSize: '40HC', unit: 'Container', quantity: '4', unitPrice: '4085.00', amount: '16340.00' },
  ],
  total: '16340.00',
  amountInWords: 'US Dollars Sixteen thousand three hundred and forty only',
  baseEquivalent: null,
  bank: null,
});

describe('the printed debit note', () => {
  it('prints the numbers it is given under the shipment', async () => {
    const text = extractPdfText(
      await renderDebitInvoicePdf(
        note({
          houseBillNo: 'TSLHBL2611190025',
          masterBillNo: 'SITC26TJCTG0412',
          containerNos: ['SITU9130071', 'SITU9130086', 'SITU9130092', 'SITU9130107'],
        }),
      ),
    );
    expect(text).toContain('HBL NO');
    expect(text).toContain('TSLHBL2611190025');
    expect(text).toContain('MBL NO');
    expect(text).toContain('SITC26TJCTG0412');
    expect(text).toContain('CONTAINER NO');
    for (const box of ['SITU9130071', 'SITU9130086', 'SITU9130092', 'SITU9130107']) expect(text).toContain(box);
  });

  it('leaves off a number that is not on record', async () => {
    const text = extractPdfText(
      await renderDebitInvoicePdf(note({ masterBillNo: 'SITC26TJCTG0412', containerNos: ['SITU9130071'] })),
    );
    expect(text).not.toContain('HBL NO');
    expect(text).toContain('MBL NO');
    expect(text).toContain('CONTAINER NO');

    const bare = extractPdfText(await renderDebitInvoicePdf(note({})));
    expect(bare).not.toContain('HBL NO');
    expect(bare).not.toContain('MBL NO');
    expect(bare).not.toContain('CONTAINER NO');
    // The rest of the shipment block is untouched.
    expect(bare).toContain('REQUIRED CONTAINER');
  });

  it('says HAWB and MAWB on air', async () => {
    const text = extractPdfText(
      await renderDebitInvoicePdf(
        note({ isAir: true, shipmentType: 'Air', houseBillNo: 'TSLHAWB0091', masterBillNo: '157-12345675' }),
      ),
    );
    expect(text).toContain('HAWB NO');
    expect(text).toContain('MAWB NO');
    expect(text).not.toContain('HBL NO');
  });
});
