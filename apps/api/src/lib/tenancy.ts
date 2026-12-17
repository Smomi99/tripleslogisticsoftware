import { AsyncLocalStorage } from 'node:async_hooks';

import { HttpError } from './http-error';

/**
 * Which tenancy tier each Prisma model belongs to.
 *
 * These lists mirror the RLS policies in
 * prisma/migrations/*_tenant_rls_policies/migration.sql. If a model is added to
 * the schema it MUST be added here too — `assertModelTiersAreComplete` fails the
 * test suite otherwise, so a new table cannot quietly default to unscoped.
 */

/** No tenant_id column at all (CLAUDE.md §4 rule 2 exception list). */
export const PLATFORM_MODELS = ['Tenant', 'PlatformUser', 'Permission'] as const;

/**
 * Nullable tenant_id — NULL is a system row visible to every tenant
 * (CLAUDE.md §7A rule 7). Readable by all, writable only as your own.
 */
export const SYSTEM_CAPABLE_MODELS = [
  'Carrier',
  'CarrierType',
  'ContainerSize',
  'ContainerType',
  'EmailTemplate',
  'CostUnit',
  'Currency',
  'ExpertArea',
  'GoodsType',
  'InquirySource',
  'Mode',
  'Network',
  'Port',
  'RateTier',
  'Tos',
  'VendorType',
] as const;

/** tenant_id NOT NULL — visible only to the owning tenant. */
export const TENANT_OWNED_MODELS = [
  'Agent',
  'EmailLog',
  'InquiryCommodity',
  'AgentExpertArea',
  'AgentNetworkMember',
  'AgentPic',
  'AgentPortCoverage',
  // The agent portal (docs/AGENT_PORTAL_DESIGN.md). A quote is one forwarder's
  // buying position and is never shared, the same reasoning as FreightRate.
  'AgentQuote',
  'AgentQuoteOption',
  'AgentQuoteLine',
  'AgentQuoteComment',
  'AuditLog',
  'CarrierPic',
  'CarrierPortPair',
  'CarrierServicePort',
  'Clp',
  'ClpLine',
  'ClpBooking',
  'CommodityBusinessPort',
  'CommodityItem',
  'CostHead',
  'CurrencyRateHistory',
  'Customer',
  'CustomerPic',
  'CustomerGroup', // owner, 2026-11-01: CRM → Customer → custom groups
  'CustomerGroupMember',
  'Employee',
  'EmployeeCv',
  'EmployeeSalary',
  // Rate tables are never shared: a bought rate is one forwarder's commercial
  // position, and freight_rate_line.buy_price is the margin on every lane.
  'FreightRate',
  'FreightRateLine',
  'IndustrySector',
  // Sales: an inquiry is one company's pipeline, never shared.
  'Inquiry',
  'InquiryFollowup',
  'MailSignatureLogo',
  'Quotation',
  'QuotationLine',
  'QuotationCommodity',
  'QuotationRecipient',
  'QuotationFollowup',
  'InquiryParty',
  'InquiryPartyContact',
  'InquiryRate',
  'InquiryRateCharge',
  'InquiryVolume',
  'NotificationSetting',
  'BusinessProfile', // owner, 2026-11-17: Settings → Business Settings
  'RateLocalCharge',
  'RateProfitLog',
  'Role',
  'RolePermission',
  'SalesLead',
  'SalesLeadFollowup',
  'SalesLeadDocument', // docs/SALES_LEAD_FOB.md §6: attachments to a lead
  // The shipment file (docs/MODULE_BOOKING_CARGO.md §2.1). Staff-only: a row
  // carries the customer, the exporter and the importer together, and §7 says
  // an agent never learns the customer's identity.
  'Shipment',
  'ShipmentCommodity',
  'ShipmentPo',
  'ShipmentCargoLine',
  'ShipmentSchedule',
  'ShipmentScheduleLeg',
  'ShippingOrder',
  'CargoReceipt',
  'CargoReceiptLine',
  // Documentation (docs/MODULE_DOCUMENTATION.md)
  'ShipmentAdvise',
  'ShipmentAdviseLine',
  'ShipmentAdviseBooking', // CR-005: the bookings one advise covers
  'ShipmentMilestone', // DESIGN-UPDATE-2026-10-04 §2: departed, transshipped, arrived
  'IgmUpdate', // DESIGN-UPDATE-2026-10-04 §4.1: inbound only
  'DeliveryOrder', // DESIGN-UPDATE-2026-10-04 §4.2: inbound only
  'NotificationTeamSetting', // DESIGN-UPDATE-2026-10-04 §7: a sender per team
  'Notification', // owner, 2026-12-17: the bell and push, one row per person
  'PushSubscription',
  'NotificationPreference',
  'PreAlertDocument', // DESIGN-UPDATE-2026-10-04 §3
  'PreAlert', // DESIGN-UPDATE-2026-10-04 §3
  'Tariff', // DESIGN-UPDATE-2026-10-04 §5
  'TariffLine', // DESIGN-UPDATE-2026-10-04 §5
  'CustomerActivity', // DESIGN-UPDATE-2026-10-04 §6: Local Sales activity log
  'TradeLane', // DESIGN-UPDATE-2026-10-28 §1: Business Matrix
  'TradeLanePort', // DESIGN-UPDATE-2026-10-28 §1
  'Vgm', // DESIGN-UPDATE-2026-10-28 §2: one per finalised container
  'EgmDocument', // DESIGN-UPDATE-2026-10-28 §2: the EGM copies of a bill
  'CopyDocument', // DESIGN-UPDATE-2026-10-28 §3: Copy Doc Upload
  'BlDraft',
  'BlDraftContainer',
  'BlTemplate',
  // Accounts (docs/MODULE_ACCOUNTS.md)
  'DebitInvoice',
  'DebitInvoiceLine',
  'DebitInvoiceCost',
  'DebitInvoiceCostLine',
  'DebitInvoiceReceipt',
  'QuotationCost', // 2026-10-18: the quotation's buying side
  'QuotationCostLine',
  'TaDaClaim', // 2026-10-18: Accounts → TA/DA
  'TaDaClaimLine',
  'FreightCertificate', // the client's sample of 2026-10-18
  // The books (docs/MODULE_ACCOUNTS.md §14). Every workspace keeps its own
  // chart: the predefined one is copied in, never shared, because a workspace
  // renames and extends it and a shared row could do neither.
  'LedgerAccount',
  'Bank',
  'BankAccount',
  'JournalEntry',
  'JournalLine',
  'SupplierPayment',
  'OpeningSettlement',
  'TenantMasterOverride',
  'User',
  'UserPermission',
  'Vendor',
  'VendorPic',
  'Vessel',
] as const;

const platformSet: ReadonlySet<string> = new Set(PLATFORM_MODELS);
const systemCapableSet: ReadonlySet<string> = new Set(SYSTEM_CAPABLE_MODELS);
const tenantOwnedSet: ReadonlySet<string> = new Set(TENANT_OWNED_MODELS);

export type TenancyTier = 'platform' | 'system-capable' | 'tenant-owned';

export function tierOf(model: string): TenancyTier | undefined {
  if (platformSet.has(model)) return 'platform';
  if (systemCapableSet.has(model)) return 'system-capable';
  if (tenantOwnedSet.has(model)) return 'tenant-owned';
  return undefined;
}

// ---------------------------------------------------------------------------
// Request-scoped tenant context
// ---------------------------------------------------------------------------

export interface TenantContext {
  tenantId: bigint;
}

/**
 * Who is acting, for the audit trail.
 *
 * Set once by the authenticate middleware and read by withTenant, so no route
 * has to pass the actor down to every write. Absent on unauthenticated paths
 * (a sign-in attempt), where the trail records SYSTEM instead of inventing one.
 */
export interface ActorContext {
  userId: bigint;
}

const actorStorage = new AsyncLocalStorage<ActorContext>();

export function runWithActor<T>(context: ActorContext, fn: () => T): T {
  return actorStorage.run(context, fn);
}

export function currentActorId(): bigint | undefined {
  return actorStorage.getStore()?.userId;
}

const storage = new AsyncLocalStorage<TenantContext>();

export function runWithTenantContext<T>(context: TenantContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentTenantId(): bigint | undefined {
  return storage.getStore()?.tenantId;
}

/**
 * The default is deny. A model query outside a tenant context throws rather
 * than falling back to an unscoped read — the failure mode CLAUDE.md §4 rule 10
 * calls the worst one available.
 */
export function requireTenantId(): bigint {
  const tenantId = currentTenantId();
  if (tenantId === undefined) {
    throw new HttpError(
      500,
      'TENANT_CONTEXT_MISSING',
      'Query attempted outside a tenant context. Wrap it in withTenant().',
    );
  }
  return tenantId;
}
