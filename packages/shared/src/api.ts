import { z } from 'zod';

/**
 * The API response envelope from CLAUDE.md §9.
 * Every endpoint returns this shape — success and failure alike.
 */
export interface ApiMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  /**
   * How many rows sit behind each tab of a tabbed list, keyed by view id.
   *
   * Counted across the whole list rather than the page, because a tab bar that
   * reported the current page would say "Declined (0)" on page two of a screen
   * with declined work on it. Only tabbed lists send it.
   */
  counts?: Record<string, number>;
  /**
   * Money totals across the whole filtered list, for a screen whose foot row
   * adds up every page — the Receivable-Payable list's "Total =" (sheet C19).
   * Decimal strings, never floats.
   */
  totals?: Record<string, string>;
}

export interface ApiError {
  /** Stable machine-readable code, e.g. VALIDATION_ERROR, FORBIDDEN. */
  code: string;
  /** Human-readable message, safe to show the user. */
  message: string;
  /** Field-level validation errors, keyed by form field path. */
  fields?: Record<string, string[]>;
}

export interface ApiSuccess<TData> {
  success: true;
  data: TData;
  meta?: ApiMeta;
}

export interface ApiFailure {
  success: false;
  error: ApiError;
}

export type ApiResponse<TData> = ApiSuccess<TData> | ApiFailure;

/**
 * Query parameters every list endpoint supports (CLAUDE.md §9).
 * Values arrive as strings on the wire, so each one is coerced.
 *
 * `sortBy` is deliberately left as a plain string here — each entity narrows it
 * to its own sortable column set, so an unknown column can never reach Prisma.
 */
export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().min(1).optional(),
  sortBy: z.string().trim().min(1).optional(),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
  isActive: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});

export type ListQuery = z.infer<typeof listQuerySchema>;

/**
 * A notification's records, by id (`?ids=8,13,27`; owner, 2026-12-21): a
 * reminder that counts several records opens its list on just those. Ids, not
 * codes, so that ninety fit in a notification's 500-character link.
 */
export const LINKED_IDS_MAX = 100;
export const linkedIdsField = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    const ids = value
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^\d{1,18}$/.test(id));
    return ids.length > 0 ? ids.slice(0, LINKED_IDS_MAX) : undefined;
  });

/**
 * A list's From / To day (owner, 2026-11-20), or blank for no bound. A day
 * that does not parse is refused, not read as no bound.
 */
export const listDay = z
  .union([
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date picker.')
      .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)), 'Use the date picker.'),
    z.literal(''),
  ])
  .optional();

/**
 * From / To read as one range: a From after its To is refused with the fix,
 * rather than answered with an empty list nobody can explain. For `.refine`.
 */
export const dayRangeInOrder = (q: { fromDate?: string | undefined; toDate?: string | undefined }): boolean =>
  q.fromDate === undefined || q.fromDate === '' || q.toDate === undefined || q.toDate === '' || q.fromDate <= q.toDate;

export const DAY_RANGE_ORDER_ISSUE = {
  message: 'The From date must be on or before the To date.',
  path: ['toDate'],
};

/** Default page size for every list screen (CLAUDE.md §8). */
export const DEFAULT_PAGE_SIZE = 25;

export function buildMeta(page: number, limit: number, total: number): ApiMeta {
  return {
    page,
    limit,
    total,
    totalPages: limit > 0 ? Math.ceil(total / limit) : 0,
  };
}
