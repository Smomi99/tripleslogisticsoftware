import { Router } from 'express';

import type { ApiSuccess } from '@ff/shared';

import { HttpError } from '../lib/http-error';
import { resolveTenant } from '../middleware/resolve-tenant';
import { adminRouter } from './admin.route';
import { agentRouter } from './agent.route';
import { assistantRouter } from './assistant.route';
import { agentPriceEmailRouter } from './agent-price-email.route';
import {
  agentInquiryRouter,
  agentQuoteRouter,
  agentReferenceRouter,
} from './agent-inquiry.route';
import { agentShipmentRouter } from './agent-shipment.route';
import { authRouter } from './auth.route';
import { carrierRouter } from './carrier.route';
import { commodityRouter } from './commodity.route';
import { costHeadRouter } from './cost-head.route';
import { customerRouter } from './customer.route';
import { customerGroupRouter } from './customer-group.route';
import { customerPriceEmailRouter } from './customer-price-email.route';
import { employeeRouter } from './employee.route';
import { currencyRouter } from './currency.route';
import { freightRateAiRouter } from './freight-rate-ai.route';
import { freightRateRouter } from './freight-rate.route';
import { inquiryAiRouter } from './inquiry-ai.route';
import { inquiryRouter } from './inquiry.route';
import { quotationRouter } from './quotation.route';
import { shipmentRouter } from './shipment.route';
import { shipmentScheduleRouter } from './shipment-schedule.route';
import { shippingOrderRouter } from './shipping-order.route';
import { cargoReceiptRouter } from './cargo-receipt.route';
import { shipmentAdviseRouter } from './shipment-advise.route';
import { blDraftAiRouter } from './bl-draft-ai.route';
import { blDraftRouter } from './bl-draft.route';
import { blSkipRouter } from './bl-skip.route';
import { blPrintRouter } from './bl-print.route';
import { copyDocRouter } from './copy-doc.route';
import { accountsRouter } from './accounts.route';
import { financialStatementsRouter } from './financial-statements.route';
import { freightCertificateRouter } from './freight-certificate.route';
import { taDaRouter } from './ta-da.route';
import { ledgerRouter } from './ledger.route';
import { customerPortalRouter } from './customer-portal.route';
import { clpRouter } from './clp.route';
import {
  docWorklistRouter,
  opsWorklistRouter,
  shipmentWorklistRouter,
} from './shipment-worklist.route';
import { inboundRouter } from './inbound.route';
import { vgmEgmRouter } from './vgm-egm.route';
import { incomeStatementRouter } from './income-statement.route';
import { milestoneRouter } from './milestone.route';
import { localSalesRouter } from './local-sales.route';
import { bbReportRouter } from './bb-report.route';
import { monthWiseShipmentRouter } from './month-wise-shipment.route';
import { businessMatrixRouter } from './business-matrix.route';
import { preAlertRouter } from './pre-alert.route';
import { tariffRouter } from './tariff.route';
import { salesLeadRouter } from './sales-lead.route';
import { portRouter } from './port.route';
import { notificationRouter } from './notification.route';
import { notificationSettingRouter } from './notification-setting.route';
import { businessProfileRouter } from './business-profile.route';
import { overviewRouter } from './overview.route';
import { rateLookupRouter } from './rate-lookup.route';
import { searchRouter } from './search.route';
import { vendorRouter } from './vendor.route';
import { userRouter } from './user.route';
import { vesselRouter } from './vessel.route';

/**
 * Every tenant-scoped route mounts under this router, so tenant resolution
 * cannot be forgotten on a new endpoint. Business routers are added here from
 * Phase 3 onward, each with its own requirePermission guard (CLAUDE.md §7).
 */
export const tenantRouter: Router = Router();

tenantRouter.use(resolveTenant);

// Sign-in happens before there is a session, so this sits inside the tenant
// router but outside `authenticate`.
tenantRouter.use('/auth', authRouter);

// Settings. Each router authenticates and carries a requirePermission guard on
// every route — §7 calls a route without one a bug.
tenantRouter.use('/setting/ports', portRouter);
tenantRouter.use('/setting/cost-heads', costHeadRouter);
tenantRouter.use('/setting/currencies', currencyRouter);
tenantRouter.use('/setting/vessels', vesselRouter);
tenantRouter.use('/setting/carriers', carrierRouter);
tenantRouter.use('/crm/vendors', vendorRouter);
tenantRouter.use('/setting/commodity-categories', commodityRouter);
// Purchase & Sales lookups (docs/MODULE_PURCHASE_SALES.md §3.1).
tenantRouter.use('/setting/notifications', notificationSettingRouter);
// Business Settings (owner, 2026-11-17) — before '/setting', whose lookups would take the path.
tenantRouter.use('/setting/business', businessProfileRouter);
tenantRouter.use('/setting', rateLookupRouter);

// Purchase — rate entry for all three modes (MODULE_PURCHASE_SALES §5.1).
// docs/DESIGN-UPDATE-2026-10-04.md §5: before the rate router, which owns /purchase.
tenantRouter.use('/purchase/tariffs', tariffRouter);
tenantRouter.use('/purchase', freightRateRouter);
// "Fill from message": reads a carrier's offer into the add row; saves nothing.
tenantRouter.use('/purchase', freightRateAiRouter);

// Sales — inquiry capture (MODULE_PURCHASE_SALES §5.4).
// docs/DESIGN-UPDATE-2026-10-04.md §6: before the two routers that own /sales.
tenantRouter.use('/sales/local-sales', localSalesRouter);
// docs/DESIGN-UPDATE-2026-10-28.md §1, Menu D10.
tenantRouter.use('/sales/business-matrix', businessMatrixRouter);
tenantRouter.use('/sales', inquiryRouter);
// "Fill from message": reads a pasted message into the form; saves nothing.
tenantRouter.use('/sales', inquiryAiRouter);
tenantRouter.use('/cs', quotationRouter);
// Customer Service — the shipment file (MODULE_BOOKING_CARGO.md §6.1).
tenantRouter.use('/cs', shipmentRouter);
tenantRouter.use('/cs', shipmentScheduleRouter);
tenantRouter.use('/cs', shippingOrderRouter);
// The direct list screens (client decision, 2026-09-03) — each behind its
// own §7 permission, which is why they are not one endpoint.
tenantRouter.use('/cs', shipmentWorklistRouter);
// docs/DESIGN-UPDATE-2026-10-04.md §2: Depart-Arrive Confirmation.
tenantRouter.use('/cs', milestoneRouter);
// docs/DESIGN-UPDATE-2026-10-04.md §3: Pre-Alert.
tenantRouter.use('/cs', preAlertRouter);
// Operation — cargo receipt (MODULE_BOOKING_CARGO.md §6.7).
tenantRouter.use('/ops', cargoReceiptRouter);
tenantRouter.use('/ops', clpRouter);
tenantRouter.use('/ops', opsWorklistRouter);
// docs/DESIGN-UPDATE-2026-10-04.md §4: IGM Submission and DO Issue, inbound only.
tenantRouter.use('/ops', inboundRouter);
// docs/DESIGN-UPDATE-2026-10-28.md §2: Upload VGM & EGM, outbound only.
tenantRouter.use('/ops', vgmEgmRouter);

// Documentation (docs/MODULE_DOCUMENTATION.md).
tenantRouter.use('/documentation', shipmentAdviseRouter);
tenantRouter.use('/documentation', blDraftRouter);
// Fill from shipping instruction (owner, 2026-12-06): reads, saves nothing.
tenantRouter.use('/documentation', blDraftAiRouter);
// An import's Skip BL, the agent's BL uploaded instead (owner, 2026-12-01).
tenantRouter.use('/documentation', blSkipRouter);
// BL Print (Menu K7) — MODULE_DOCUMENTATION §13.
tenantRouter.use('/documentation', blPrintRouter);
// docs/DESIGN-UPDATE-2026-10-28.md §3, Menu K8.
tenantRouter.use('/documentation', copyDocRouter);
tenantRouter.use('/documentation', docWorklistRouter);

// Accounts (docs/MODULE_ACCOUNTS.md) — Awaiting Freight Inv, Debit Invoice,
// Credit Invoice, Receivable-Payable list.
// docs/DESIGN-UPDATE-2026-10-04.md §9: before the routers that own /accounts.
tenantRouter.use('/accounts/income-statement', incomeStatementRouter);
// Balance Sheet and Cash Flow Statement (Menu M15, M16), 2026-10-18.
tenantRouter.use('/accounts', financialStatementsRouter);
// TA/DA claims (Menu M17), 2026-10-18.
tenantRouter.use('/accounts/ta-da', taDaRouter);
tenantRouter.use('/accounts', accountsRouter);
// The Freight Certificate, made from a debit invoice (the client's sample of 2026-10-18).
tenantRouter.use('/accounts', freightCertificateRouter);
// The books (§14): Chart of accounts, the four Transaction screens, and the
// Bank / Account set-ups.
tenantRouter.use('/accounts', ledgerRouter);

// The customer portal. Its own router, its own session kind (CR-004).
tenantRouter.use('/portal', customerPortalRouter);
tenantRouter.use('/sales', salesLeadRouter);

// CRM.
tenantRouter.use('/crm/customers', customerRouter);
// Owner, 2026-11-01: CRM → Customer → custom groups.
tenantRouter.use('/crm/customer-groups', customerGroupRouter);
// CRM → Customer → Email prices. Its own path, so no route here can be read
// as a customer id by /crm/customers/:id.
tenantRouter.use('/crm/customer-price-email', customerPriceEmailRouter);
tenantRouter.use('/crm/agents', agentRouter);
// CRM → Agent → Email prices, on its own path for the same reason.
tenantRouter.use('/crm/agent-price-email', agentPriceEmailRouter);
tenantRouter.use('/crm/employees', employeeRouter);
tenantRouter.use('/crm/users', userRouter);

// Report → BB Report (owner, 2026-11-29): the Bangladesh Bank monthly return.
tenantRouter.use('/report/bb-report', bbReportRouter);
tenantRouter.use('/report/month-wise-shipment', monthWiseShipmentRouter);

// The one module an agent account can reach. Its routers authenticate with
// authenticateAgent, which refuses a staff session — the mirror of every
// router above, all of which refuse an agent one.
tenantRouter.use('/agent/inquiries', agentInquiryRouter);
tenantRouter.use('/agent/quotes', agentQuoteRouter);
tenantRouter.use('/agent/currencies', agentReferenceRouter);
// The bookings an agent nominated (owner, 2026-12-23): view and print only.
tenantRouter.use('/agent/nominated', agentShipmentRouter);

// §7 superadmin screens.
tenantRouter.use('/admin', adminRouter);

// The Overview — the first screen after sign-in. Each of its sections is
// guarded by the permission of the screen whose figure it repeats.
tenantRouter.use('/overview', overviewRouter);
tenantRouter.use('/search', searchRouter);

// The Assistant: a question becomes a search on one list; it reads no rows.
tenantRouter.use('/assistant', assistantRouter);

// The bell and push (owner, 2026-12-17): each person's own notifications.
tenantRouter.use('/notifications', notificationRouter);

interface TenantContextPayload {
  id: string;
  status: string;
}

/** Which workspace the caller resolved to. Feeds the §12 top bar. */
tenantRouter.get('/context', (req, res) => {
  if (req.tenant === undefined) {
    throw new HttpError(500, 'TENANT_CONTEXT_MISSING', 'Tenant was not resolved.');
  }
  const payload: ApiSuccess<TenantContextPayload> = {
    success: true,
    // BigInt is not JSON-serialisable; ids cross the wire as strings.
    data: { id: req.tenant.id.toString(), status: req.tenant.status },
  };
  res.json(payload);
});
