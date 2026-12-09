import { Router } from 'express';

import { type ApiSuccess, type MonthWiseShipmentDto, monthWiseShipmentQuerySchema } from '@ff/shared';

import { letterheadOf } from '../lib/letterhead';
import { monthWiseShipment } from '../lib/month-wise-shipment';
import { monthWiseShipmentWorkbook } from '../lib/month-wise-shipment-xlsx';
import { withTenant } from '../lib/tenant-client';
import { authenticate } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';

/**
 * Report → Month-wise Shipment (owner request, 2026-12-09): bookings whose
 * Shipment Advise has been sent, in the month of their ETD.
 *
 *   GET /report/month-wise-shipment?month=YYYY-MM          the month, as JSON
 *   GET /report/month-wise-shipment/export?month=YYYY-MM   the same, as a workbook
 *
 * Read-only, REPORT.MONTH_WISE_SHIPMENT (VIEW, EXPORT). What goes where is
 * lib/month-wise-shipment.ts.
 */

export const monthWiseShipmentRouter: Router = Router();
monthWiseShipmentRouter.use(authenticate);

const FEATURE = 'REPORT.MONTH_WISE_SHIPMENT';

monthWiseShipmentRouter.get('/', requirePermission(`${FEATURE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = monthWiseShipmentQuerySchema.parse(req.query);
  const data = await withTenant(auth.tenantId, (db) => monthWiseShipment(db, auth.tenantId, query));
  const payload: ApiSuccess<MonthWiseShipmentDto> = { success: true, data };
  res.json(payload);
});

monthWiseShipmentRouter.get('/export', requirePermission(`${FEATURE}.EXPORT`), async (req, res) => {
  const auth = req.auth!;
  const query = monthWiseShipmentQuerySchema.parse(req.query);
  const { report, companyName } = await withTenant(auth.tenantId, async (db) => ({
    report: await monthWiseShipment(db, auth.tenantId, query),
    companyName: (await letterheadOf(db, auth.tenantId)).companyName,
  }));
  const body = await monthWiseShipmentWorkbook(report, companyName);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="month-wise-shipment-${query.month}.xlsx"`);
  res.send(body);
});
