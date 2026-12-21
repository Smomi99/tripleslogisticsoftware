import { z } from 'zod';

import { ASSISTANT_PRICE_LIST_FEATURE } from './assistant';
import { RATE_MODES, type RateMode } from './rate-lookups';

/**
 * Universal search (owner request, 2026-12-21): the top bar's one box, over
 * the records people come looking for by a number or a name — a booking by
 * its HBL, MBL, carrier booking or container number, a rate, an inquiry, a
 * quotation, an invoice, a customer, an agent, a carrier, a vendor — and the
 * screens of the menu.
 *
 * Each group is searched only for someone who may open its list, and with
 * that list's own row scope, so search never shows a record its list would
 * not. The screens are matched in the browser from the sidebar's own rule.
 */

/** Fewer letters than this match too much to be worth asking. */
export const UNIVERSAL_SEARCH_MIN = 2;
export const UNIVERSAL_SEARCH_MAX = 64;
/** Results per group; more means "keep typing". */
export const UNIVERSAL_SEARCH_LIMIT = 5;

export const universalSearchQuerySchema = z.object({
  q: z.string().trim().min(UNIVERSAL_SEARCH_MIN).max(UNIVERSAL_SEARCH_MAX),
});

/** In the order the results are shown: shipments first, the address book last. */
export const SEARCH_GROUPS = [
  'BOOKING',
  'RATE',
  'INQUIRY',
  'QUOTATION',
  'DEBIT_INVOICE',
  'CUSTOMER',
  'AGENT',
  'CARRIER',
  'VENDOR',
] as const;
export type SearchGroup = (typeof SEARCH_GROUPS)[number];

export const SEARCH_GROUP_LABEL: Record<SearchGroup, string> = {
  BOOKING: 'Shipments',
  RATE: 'Rates',
  INQUIRY: 'Inquiries',
  QUOTATION: 'Quotations',
  DEBIT_INVOICE: 'Debit invoices',
  CUSTOMER: 'Customers',
  AGENT: 'Agents',
  CARRIER: 'Carriers',
  VENDOR: 'Vendors',
};

/**
 * The list each group repeats; holding its VIEW is what lets a group be
 * searched. Rates are the Price List of each mode, each its own permission
 * (the API's PRICE_LIST_FEATURE_BY_MODE).
 */
export const SEARCH_GROUP_FEATURE: Record<Exclude<SearchGroup, 'RATE'>, string> = {
  BOOKING: 'CUSTOMER_SERVICE.CARGO_BOOKING',
  INQUIRY: 'SALES.INQUIRY',
  QUOTATION: 'CUSTOMER_SERVICE.QUOTATION',
  DEBIT_INVOICE: 'ACCOUNTS.DEBIT_INVOICE',
  CUSTOMER: 'CRM.CUSTOMER',
  AGENT: 'CRM.AGENT',
  CARRIER: 'SETTING.CARRIER',
  VENDOR: 'CRM.VENDOR',
};

/** Any one of these lets a person search records; without all of them, only the menu. */
export const UNIVERSAL_SEARCH_PERMISSIONS: readonly string[] = [
  ...Object.values(SEARCH_GROUP_FEATURE).map((feature) => `${feature}.VIEW`),
  ...RATE_MODES.map((mode) => `${ASSISTANT_PRICE_LIST_FEATURE[mode]}.VIEW`),
];

/** The number on a shipment that matched, when it is not the booking's own code. */
export const SEARCH_MATCH_LABEL = {
  HBL: 'HBL',
  HAWB: 'HAWB',
  MBL: 'MBL',
  MAWB: 'MAWB',
  AGENT_HBL: "Agent's HBL",
  CARRIER_BOOKING: 'Carrier booking',
  CONTAINER: 'Container',
  QUOTATION: 'Quotation',
  BOOKING: 'Booking',
  INQUIRY: 'Inquiry',
} as const;
export type SearchMatchKind = keyof typeof SEARCH_MATCH_LABEL;

export interface SearchHitDto {
  id: string;
  code: string;
  /** Who or what: the customer, the carrier, the company's name. */
  title: string;
  /** The lane, a date — what tells two hits apart. */
  detail: string | null;
  /** The other number that matched ("HBL BBL2612004"), when the code did not. */
  matched: { kind: SearchMatchKind; value: string } | null;
  /** The record's own status value, read with its list's labels; null when it has none. */
  status: string | null;
  /** Rates only: which Price List it is on. */
  mode?: RateMode;
  /** Masters only: false when switched off. */
  isActive?: boolean;
}

export interface SearchGroupDto {
  group: SearchGroup;
  hits: SearchHitDto[];
  /** More matched than are shown. */
  more: boolean;
}

/** Only the groups the person may search, and only those with a match. */
export interface UniversalSearchDto {
  query: string;
  groups: SearchGroupDto[];
}
