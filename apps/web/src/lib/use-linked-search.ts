'use client';

import type { RateMode } from '@ff/shared';
import type { Route } from 'next';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef } from 'react';

/**
 * A link's `?search=`, which a list screen starts its search box with.
 *
 * This is how a notification opens on its own record (CLAUDE.md §15): a
 * reminder about one booking links to the list with the booking's code in the
 * search, and the list shows that one row. The list mechanics read it
 * (`useMasterList`, the worklists, the rate screens), so every list takes one.
 * A `?open=` link (below) is searched the same way.
 */
export function useLinkedSearch(): string {
  const params = useSearchParams();
  return (params.get('search') ?? params.get('open') ?? '').trim();
}

/** A link's `?open=`: the code of the one record the screen should open on. */
export function useLinkedRecord(): string {
  return useSearchParams().get('open')?.trim() ?? '';
}

/**
 * A link that opens one record with no page of its own (owner, 2026-12-21):
 * its list searched to its code, and where the list has a view of a row (an
 * inquiry's View, a rate's local charges) that view already open. `extra` is
 * anything else the list needs to find it, such as an inquiry's tab.
 */
export function recordLink(path: string, code: string, extra: Record<string, string> = {}): Route {
  const params = new URLSearchParams({ ...extra, open: code });
  return `${path}?${params.toString()}` as Route;
}

/**
 * Opens a `?open=` link's record once its row has loaded: the row whose code
 * is the link's, exactly. Once per link, so closing the view does not reopen
 * it; null `open` (no permission to view) opens nothing.
 */
export function useOpenLinkedRow<T>(
  rows: readonly T[],
  codeOf: (row: T) => string,
  open: ((row: T) => void) | null,
): void {
  const code = useLinkedRecord();
  const opened = useRef('');
  useEffect(() => {
    if (code === '') {
      opened.current = '';
      return;
    }
    if (open === null || opened.current === code) return;
    const row = rows.find((r) => codeOf(r).toLowerCase() === code.toLowerCase());
    if (row === undefined) return;
    opened.current = code;
    open(row);
  }, [code, rows, codeOf, open]);
}

/**
 * The records a reminder names, as the link carries them (`?ids=8,13,27`;
 * owner, 2026-12-21): a list sends them to its endpoint and shows just those.
 * The raw value, '' when none, so it can sit in a dependency list.
 */
export function useLinkedIds(): string {
  const raw = useSearchParams().get('ids') ?? '';
  return /^\d+(,\d+)*$/.test(raw) ? raw : '';
}

/** Each mode's Price List: where a rate opens. */
export const PRICE_LIST_PATH = {
  SEA_FCL: '/purchase/price-list-fcl',
  SEA_LCL: '/purchase/price-list-lcl',
  AIR: '/purchase/price-list-air',
} as const satisfies Record<RateMode, Route>;
