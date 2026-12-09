import { describe, expect, it } from 'vitest';

import { Prisma } from '../generated/prisma/client';
import {
  type CertificateInvoiceRow,
  type CertificateRow,
  convertToDollars,
  latestFor,
} from './freight-certificate';
import { renderFreightCertificatePdf } from './freight-certificate-pdf';
import type { TenantDb } from './tenant-client';

const D = (v: string) => new Prisma.Decimal(v);

describe('the certificate’s dollar figure', () => {
  it('states a taka invoice in dollars at the dollar rate, to the cent', () => {
    const figure = convertToDollars(D('100000.0000'), 7n, D('120'));
    expect(figure.currencyId).toBe(7n);
    expect(figure.amount.toFixed(2)).toBe('833.33');
    expect(figure.rate.toString()).toBe('120');
  });
});

describe('the certificate PDF', () => {
  it('prints an air certificate with no conversion line when there is nothing to convert', async () => {
    const pdf = await renderFreightCertificatePdf({
      companyName: 'Triple S Logistics',
      refNo: 'FC-2026-000001',
      certificateDate: '2026-10-18',
      isAir: true,
      shipperText: 'Shafidi Exports Ltd.',
      packages: null,
      commodity: null,
      commercialInvoiceNo: null,
      commercialInvoiceDate: null,
      expNo: null,
      expDate: null,
      blNo: null,
      lcNo: null,
      lcDate: null,
      portOfLoading: 'Dhaka',
      portOfDelivery: 'Frankfurt',
      amount: '120.0000',
      amountInWords: 'US Dollars One hundred and twenty only',
      conversionRate: null,
      baseCurrencyCode: 'USD',
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('a saved certificate the invoice or the booking has moved on from (owner, 2026-12-08)', () => {
  const invoice = (total: string) =>
    ({
      id: 1n,
      code: 'INV-2026-000001',
      kind: 'FREIGHT',
      status: 'ISSUED',
      currencyId: 5n,
      currencyCode: 'USD',
      conversionRate: D('120'),
      totalAmount: D(total),
      totalAmountBase: D(total).times(120),
      customer: { name: 'Shafidi Exports Ltd.', address: null },
      shipment: {
        id: 9n,
        code: 'BK-2026-000009',
        shipmentType: 'SEA',
        exporterName: null,
        exporterAddress: null,
        pol: { name: 'Chattogram' },
        pod: { name: 'Hamburg' },
        commodities: [{ commodityItem: { name: 'Knit garments' } }],
        cargoLines: [{ ctnQty: 1000 }],
      },
      freightCertificates: [],
    }) as unknown as CertificateInvoiceRow;

  const saved = (over: Partial<CertificateRow> = {}): CertificateRow => ({
    id: 3n,
    code: 'FC-2026-000003',
    certificateDate: new Date('2026-12-01T00:00:00.000Z'),
    shipperText: 'Shafidi Exports Ltd.',
    packages: '1,000 Cartons',
    commodity: 'Knit garments',
    commercialInvoiceNo: 'SEA/INV/101',
    commercialInvoiceDate: null,
    expNo: 'EXP-0099-2026',
    expDate: null,
    blNo: null,
    lcNo: 'LC 0001',
    lcDate: null,
    portOfLoading: 'Chattogram',
    portOfDelivery: 'Hamburg',
    amount: D('1000.0000'),
    conversionRate: D('120'),
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    ...over,
  });

  /** Only what the comparison reads: the advise's cartons and its house bill. */
  const db = (advise: { ctnQty: number }[], houseBlNo: string | null) =>
    ({
      shipmentAdviseLine: { findMany: async () => advise },
      shipmentAdviseBooking: {
        findFirst: async () => (houseBlNo === null ? null : { advise: { houseBlNo } }),
      },
    }) as unknown as TenantDb;

  it('says nothing while the certificate still says what they say', async () => {
    expect(await latestFor(db([], null), 1n, invoice('1000'), saved(), 'BDT', '2026-12-08')).toBeNull();
  });

  it('gives the total saving now would record, once a charge is added to the invoice', async () => {
    const latest = await latestFor(db([], null), 1n, invoice('1150'), saved(), 'BDT', '2026-12-08');
    expect(latest?.figure).toMatchObject({ amount: '1150.0000', baseCurrencyCode: 'BDT' });
    expect(latest?.fields).toEqual({});
  });

  it('offers what the advise says now: the cartons shipped and the house bill', async () => {
    const latest = await latestFor(db([{ ctnQty: 700 }, { ctnQty: 500 }], 'TSL-HBL-0042'), 1n, invoice('1000'), saved(), 'BDT', '2026-12-08');
    expect(latest).toEqual({ figure: null, fields: { packages: '1,200 Cartons', blNo: 'TSL-HBL-0042' } });
  });

  it('never offers to empty a box, and does not count spacing or capitals as a change', async () => {
    const typed = saved({ blNo: 'TYPED-BY-HAND', shipperText: 'SHAFIDI  Exports Ltd.' });
    expect(await latestFor(db([], null), 1n, invoice('1000'), typed, 'BDT', '2026-12-08')).toBeNull();
  });
});
