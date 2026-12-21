import { z } from 'zod';

import { linkedIdsField, listQuerySchema } from './api';
import { RATE_MODES, type RateMode } from './rate-lookups';

/**
 * Freight rates — docs/MODULE_PURCHASE_SALES.md §3.2, §4.
 *
 * A rate is a parent row plus one price line per tier, so the same schema
 * serves Sea FCL, Sea LCL and Air. Which tiers a screen offers comes from
 * rate_tier filtered by mode, never from a hardcoded list of four columns.
 */

// ------------------------------------------------------------------ vocabulary

export const PURCHASE_SOURCE_TYPES = ['CARRIER', 'VENDOR', 'AGENT'] as const;
export type PurchaseSourceType = (typeof PURCHASE_SOURCE_TYPES)[number];

export const PURCHASE_SOURCE_LABEL: Record<PurchaseSourceType, string> = {
  CARRIER: 'Carrier',
  VENDOR: 'Vendor',
  AGENT: 'Agent',
};

export const RATE_STATUSES = ['DRAFT', 'PUBLISHED', 'EXPIRED'] as const;
export type RateStatus = (typeof RATE_STATUSES)[number];

export const RATE_STATUS_LABEL: Record<RateStatus, string> = {
  DRAFT: 'Draft',
  PUBLISHED: 'Published',
  EXPIRED: 'Expired',
};

export const PROFIT_TYPES = ['FLAT', 'PERCENT'] as const;
export type ProfitType = (typeof PROFIT_TYPES)[number];

export const PROFIT_TYPE_LABEL: Record<ProfitType, string> = {
  FLAT: 'Flat',
  PERCENT: 'Percent',
};

export const CHARGE_SIDES = ['POL', 'POD'] as const;
export type ChargeSide = (typeof CHARGE_SIDES)[number];

// ----------------------------------------------------------------- primitives

const idField = z.string().regex(/^\d+$/, 'Choose an option.');
const optionalIdField = z.union([idField, z.literal('')]).optional();

/** Money travels as a string — §4 rule 6 forbids float anywhere near a rate. */
const moneyField = (message: string) =>
  z
    .string()
    .trim()
    .refine((v) => /^\d{1,14}(\.\d{1,4})?$/.test(v), message);

const optionalMoneyField = (message: string) =>
  z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{1,14}(\.\d{1,4})?$/.test(v), message)
    .optional();

/**
 * A purchase price rendered for reading (client, 2026-09-12: "round figure, no
 * decimal needed").
 *
 * NUMERIC(18,4) comes back as "112.0000", and a screen of those is four digits
 * of noise on every price. A whole number renders whole. One that genuinely
 * carries paisa keeps it — a per-CBM LCL rate of 1450.50 is a real price, and
 * rounding it on screen would show a figure the database does not hold.
 *
 * Air always shows two places (2026-09-24). It is priced per KG, where 3.00 and
 * 2.65 are both prices and a bare "3" reads like a rounding.
 */
export function purchasePrice(value: string | null | undefined, mode?: RateMode): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  return Number.isInteger(n) && mode !== 'AIR'
    ? n.toLocaleString('en-US')
    : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

/** `YYYY-MM-DD`. Dates are stored UTC and displayed Asia/Dhaka (CLAUDE.md §9). */
const dateField = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date.');

// ----------------------------------------------------------------- rate lines

export const rateLineInputSchema = z.object({
  tierId: idField,
  buyPrice: moneyField('Enter a buy price, e.g. 1450 or 1450.50.'),
  profitType: z.enum(PROFIT_TYPES).default('FLAT'),
  profitValue: optionalMoneyField('Enter a profit amount.'),
  /** §9 Q6: the floor this line bills at. Blank means no floor. */
  minCharge: optionalMoneyField('Enter a minimum charge.'),
});

export type RateLineInput = z.input<typeof rateLineInputSchema>;

export const localChargeInputSchema = z.object({
  costHeadId: idField,
  side: z.enum(CHARGE_SIDES).default('POL'),
  /**
   * Which container size the charge applies to. Blank means it applies whatever
   * the equipment — the normal case for a documentation fee.
   */
  /*
   * Nullish, not merely optional. The rate DTO returns null for a charge with
   * no container size and null for empty remarks, so a screen that loaded a
   * rate and sent it straight back was rejected for echoing the API's own
   * answer. Normalised on the way in, so everything downstream still sees a
   * string or nothing.
   */
  containerSizeId: z
    .string()
    .regex(/^\d*$/, 'Choose a container size.')
    .nullish()
    .transform((v) => v ?? ''),
  amount: moneyField('Enter an amount.'),
  currencyId: idField,
  remarks: z
    .string()
    .trim()
    .max(2000, 'Remarks are too long.')
    .nullish()
    .transform((v) => v ?? undefined),
});

export type LocalChargeInput = z.input<typeof localChargeInputSchema>;

// ---------------------------------------------------------------------- rate

export const freightRateInputSchema = z
  .object({
    mode: z.enum(RATE_MODES, { message: 'Choose a freight mode.' }),
    polId: idField,
    podId: idField,
    carrierId: idField,
    goodsTypeId: idField,
    purchaseSourceType: z.enum(PURCHASE_SOURCE_TYPES, { message: 'Choose where this was bought.' }),
    /** Exactly one of these is set, matching purchaseSourceType. */
    purchaseCarrierId: optionalIdField,
    purchaseVendorId: optionalIdField,
    purchaseAgentId: optionalIdField,
    currencyId: idField,
    validFrom: dateField,
    validTo: dateField,
    /**
     * How the cargo travels between POL and POD (client request, 2026-09-06).
     *
     * "Direct", "via Singapore", "CGP-SIN-RTM". Free text: there is no closed
     * set of routings, and a lookup would make a buyer create a master row
     * before they could key in a rate they are reading off an email.
     */
    route: z.string().trim().max(200, 'That routing is too long.').optional(),
    transitDays: z
      .string()
      .trim()
      .refine((v) => v === '' || /^\d{1,4}$/.test(v), 'Enter a whole number of days.')
      .optional(),
    /** §9 Q13: free days at destination before demurrage starts. */
    freeDays: z
      .string()
      .trim()
      .refine((v) => v === '' || /^\d{1,4}$/.test(v), 'Enter a whole number of days.')
      .optional(),
    remarks: z.string().trim().max(2000, 'Remarks are too long.').optional(),
    status: z.enum(RATE_STATUSES).default('DRAFT'),
    lines: z.array(rateLineInputSchema).min(1, 'Enter a price for at least one tier.'),
    localCharges: z.array(localChargeInputSchema).default([]),
  })
  .refine((v) => v.polId !== v.podId, {
    message: 'The destination must differ from the origin.',
    path: ['podId'],
  })
  .refine((v) => v.validTo >= v.validFrom, {
    message: 'The end date cannot fall before the start date.',
    path: ['validTo'],
  })
  .refine(
    (v) => {
      // The database CHECK is authoritative; this is so the user hears about it
      // in the form rather than as a 500 from a constraint they cannot see.
      const named = {
        CARRIER: v.purchaseCarrierId,
        VENDOR: v.purchaseVendorId,
        AGENT: v.purchaseAgentId,
      }[v.purchaseSourceType];
      return named !== undefined && named !== '';
    },
    { message: 'Choose who this rate was bought from.', path: ['purchaseSourceId'] },
  )
  .refine(
    (v) => new Set(v.lines.map((l) => l.tierId)).size === v.lines.length,
    { message: 'Each tier can only be priced once.', path: ['lines'] },
  )
  .refine(
    (v) =>
      // Container size is part of the key: THC on a 20ft and THC on a 40ft are
      // two legitimate lines, not a duplicate.
      new Set(v.localCharges.map((c) => `${c.costHeadId}:${c.side}:${c.containerSizeId ?? ''}`))
        .size ===
      v.localCharges.length,
    { message: 'Each cost head can only appear once per side.', path: ['localCharges'] },
  );

export type FreightRateInput = z.input<typeof freightRateInputSchema>;

// --------------------------------------------------------------------- output

/**
 * §4 rule 5: buyPrice, profitType, profitValue and margin are OPTIONAL on the
 * wire because the API omits them entirely when the caller lacks
 * PURCHASE.RATE.VIEW_BUY_PRICE. They are not blanked, not zeroed — absent.
 */
export interface RateLineDto {
  id: string;
  tierId: string;
  tierCode: string;
  tierLabel: string;
  sellPrice: string;
  minCharge: string | null;
  buyPrice?: string;
  profitType?: ProfitType;
  profitValue?: string;
}

export interface LocalChargeDto {
  id: string;
  costHeadId: string;
  costHeadName: string;
  side: ChargeSide;
  amount: string;
  currencyId: string;
  currencyCode: string;
  costUnitName: string | null;
  containerSizeId: string | null;
  containerSizeCode: string | null;
  remarks: string | null;
}

export interface FreightRateDto {
  id: string;
  code: string;
  mode: (typeof RATE_MODES)[number];
  polId: string;
  polName: string;
  polCode: string;
  podId: string;
  podName: string;
  podCode: string;
  carrierId: string;
  carrierName: string;
  goodsTypeId: string;
  goodsTypeName: string;
  purchaseSourceType: PurchaseSourceType;
  purchaseSourceId: string;
  purchaseSourceName: string;
  /** The source's short name, when it has one — what Purchase via shows. */
  purchaseSourceShortName: string | null;
  currencyId: string;
  currencyCode: string;
  validFrom: string;
  validTo: string;
  /** "Direct", "via Singapore" — null when the buyer did not record one. */
  route: string | null;
  transitDays: number | null;
  freeDays: number | null;
  remarks: string | null;
  status: RateStatus;
  isActive: boolean;
  /** §4 rule 3: within 7 days of expiry, so the list can flag it. */
  expiringSoon: boolean;
  /** Past its validity, whether or not the nightly job has marked it yet. */
  isExpired: boolean;
  /**
   * Replaced by a newer version before rates stopped versioning. The server
   * refuses to edit these, so the screens do not offer it.
   */
  isSuperseded: boolean;
  lines: RateLineDto[];
  localCharges: LocalChargeDto[];
  localChargeTotal: string;
  localChargeCount: number;
}

// ---------------------------------------------------------------- list query

/** A comma-joined or repeated id parameter, as a list or nothing. */
const idListField = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const raw = Array.isArray(v) ? v : v.split(',');
    const ids = raw.map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
    return ids.length > 0 ? ids : undefined;
  });

export const freightRateListQuerySchema = listQuerySchema.extend({
  mode: z.enum(RATE_MODES),
  /**
   * Kept alongside polIds because other screens still send a single polId, and
   * a query parameter that silently stopped working would be a poor trade for
   * a name.
   */
  polId: optionalIdField,
  /**
   * §4 rule 7: the Add-on and Price List screens filter many ports at once.
   *
   * Either end may be a list, but not both — see the refine below. A price
   * list is read as "these origins into one port" or "one origin out to
   * these", and a grid of both is a matrix nobody can scan.
   */
  polIds: idListField,
  podIds: idListField,
  carrierId: optionalIdField,
  goodsTypeId: optionalIdField,
  /** A reminder's rates (`?ids=`): only these. */
  ids: linkedIdsField,
  status: z.enum(RATE_STATUSES).optional(),
  /**
   * §4 rule 2: valid rates only, unless the user explicitly asks otherwise.
   * The default lives here so every rate list screen inherits it.
   */
  includeExpired: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .default(false),
  /**
   * Cheapest first (owner, 2026-12-05 — the Assistant's "cheapest 40HC to
   * Hamburg"): only rates priced for this tier, ordered by its sell price,
   * lowest first. The Price List alone reads it; other rate lists ignore it.
   */
  priceTierId: optionalIdField,
}).refine(
  /*
   * One end may be a list, never both.
   *
   * A price list answers "what does it cost from here to there", and the
   * comparison people actually make is one-sided: several origins into one
   * port, or one origin out to several. Allowing both produces a grid whose
   * rows share neither end, which is not a comparison — it is a search result
   * pretending to be one. The UI enforces this too, but a query parameter is
   * not the UI, so it is refused here as well.
   */
  (v) => (v.polIds ?? []).length < 2 || (v.podIds ?? []).length < 2,
  {
    message: 'Choose several loading ports or several discharge ports, not both.',
    path: ['polIds'],
  },
);

export type FreightRateListQuery = z.infer<typeof freightRateListQuerySchema>;

export const RATE_SORT_FIELDS = ['code', 'validFrom', 'validTo', 'status'] as const;
export type RateSortField = (typeof RATE_SORT_FIELDS)[number];

// ------------------------------------------------------ price add-on (§5.2)

/**
 * One edited margin. The line is named by id rather than by rate + tier so the
 * server never has to re-derive which row the user meant.
 */
export const marginEditSchema = z.object({
  rateLineId: idField,
  profitType: z.enum(PROFIT_TYPES),
  profitValue: moneyField('Enter a profit, e.g. 150 or 12.5.'),
});

export type MarginEdit = z.input<typeof marginEditSchema>;

/**
 * §5.2: "Save / Update price commits all edited rows in one transaction."
 *
 * All-or-nothing is the point — a half-applied margin update leaves some lanes
 * quoted at the old price and some at the new, with nothing to say which.
 */
export const marginUpdateSchema = z.object({
  mode: z.enum(RATE_MODES),
  edits: z.array(marginEditSchema).min(1, 'Nothing has been changed yet.'),
  /** Written to rate_profit_log alongside each change (§4 rule 6). */
  reason: z.string().trim().max(500, 'Keep the reason under 500 characters.').optional(),
});

export type MarginUpdateInput = z.input<typeof marginUpdateSchema>;

/**
 * Sell price, computed the same way Postgres computes it.
 *
 * §4 rule 4 puts the authoritative calculation in the database. This exists
 * only so the add-on screen can show the outcome under the input before the
 * user saves — it is a preview, never a value that gets posted.
 */
export function previewSellPrice(
  buyPrice: string,
  profitType: ProfitType,
  profitValue: string,
  mode: RateMode,
): string {
  const buy = tenThousandths(buyPrice);
  const profit = tenThousandths(profitValue);
  if (buy === null || profit === null) return '—';
  /*
    In integers, not floats. The database rounds exact decimals, and a float
    lands on the wrong side of a half-cent: 2.30 plus 15% is 2.645, which
    Postgres rounds to 2.65 and Math.round(264.49999999999997) to 2.64. A
    preview that promises one figure while the database stores another is
    worse than no preview at all.

    FLAT is buy + profit, in ten-thousandths. PERCENT is buy × (1 + profit/100),
    which is buy × (1,000,000 + profit) in units of 10^-10.
  */
  const flat = profitType === 'FLAT';
  const exact = flat ? buy + profit : buy * (BigInt(1_000_000) + profit);
  const scale = flat ? 4 : 10;
  // Rounded as the trigger rounds (20260924100000): to the cent for air, whole
  // for sea (client, 2026-09-12). Half away from zero, as ROUND() does — a
  // price is never negative.
  const places = mode === 'AIR' ? 2 : 0;
  const unit = BigInt(10) ** BigInt(scale - places);
  const digits = ((exact + unit / BigInt(2)) / unit).toString().padStart(places + 1, '0');
  return purchasePrice(
    places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`,
    mode,
  );
}

/**
 * A typed price as a whole number of ten-thousandths — NUMERIC(18,4)'s grain.
 * Null when it is not a price. A trailing point is allowed, so the preview
 * holds steady while "12." is on its way to "12.5".
 */
function tenThousandths(value: string): bigint | null {
  const match = /^(\d{1,14})(?:\.(\d{0,4}))?$/.exec(value.trim());
  if (match === null) return null;
  return BigInt(match[1]!) * BigInt(10_000) + BigInt((match[2] ?? '').padEnd(4, '0'));
}

/** How near expiry a rate has to be before the list flags it (§4 rule 3). */
export const EXPIRING_SOON_DAYS = 7;
