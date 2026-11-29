import { Router } from 'express';

import { type ApiSuccess, type BbReportDto, bbReportExportQuerySchema, bbReportQuerySchema } from '@ff/shared';

import { bbReport } from '../lib/bb-report';
import { bbReportWorkbook } from '../lib/bb-report-xlsx';
import { dayIn, tenantZoneOf } from '../lib/tenant-day';
import { withTenant } from '../lib/tenant-client';
import { authenticate } from '../middleware/authenticate';
import { requirePermission } from '../middleware/require-permission';

/**
 * Report → BB Report: the Bangladesh Bank monthly return (Appendix 5, forms
 * 97, 98 and 99).
 *
 *   GET /report/bb-report          the three statements for a period, as JSON
 *   GET /report/bb-report/export   the same, as the client's workbook
 *
 * Read-only, REPORT.BB_REPORT (VIEW, EXPORT). What goes where is
 * lib/bb-report.ts; the sheet layout is lib/bb-report-xlsx.ts.
 */

export const bbReportRouter: Router = Router();
bbReportRouter.use(authenticate);

const FEATURE = 'REPORT.BB_REPORT';

bbReportRouter.get('/', requirePermission(`${FEATURE}.VIEW`), async (req, res) => {
  const auth = req.auth!;
  const query = bbReportQuerySchema.parse(req.query);
  const data = await withTenant(auth.tenantId, (db) => bbReport(db, auth.tenantId, query));
  const payload: ApiSuccess<BbReportDto> = { success: true, data };
  res.json(payload);
});

bbReportRouter.get('/export', requirePermission(`${FEATURE}.EXPORT`), async (req, res) => {
  const auth = req.auth!;
  const query = bbReportExportQuerySchema.parse(req.query);
  const { report, today } = await withTenant(auth.tenantId, async (db) => ({
    report: await bbReport(db, auth.tenantId, query),
    today: dayIn(await tenantZoneOf(db, auth.tenantId))(new Date()),
  }));
  const blank = (s: string | undefined): string | undefined => (s === undefined || s === '' ? undefined : s);
  const body = await bbReportWorkbook(report, {
    licenceNo: blank(query.licenceNo),
    ainNo: blank(query.ainNo),
    signatoryName: blank(query.signatoryName),
    designation: blank(query.designation),
    signedOn: query.signedOn ?? today,
  });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="bb-report-${query.from}-to-${query.to}.xlsx"`);
  res.send(body);
});
