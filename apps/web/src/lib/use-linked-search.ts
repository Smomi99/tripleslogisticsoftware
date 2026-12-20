'use client';

import { useSearchParams } from 'next/navigation';

/**
 * A link's `?search=`, which a list screen starts its search box with.
 *
 * This is how a notification opens on its own record (CLAUDE.md §15): a
 * reminder about one booking links to the list with the booking's code in the
 * search, and the list shows that one row. The list mechanics read it
 * (`useMasterList`, the worklists, the rate screens), so every list takes one.
 */
export function useLinkedSearch(): string {
  return useSearchParams().get('search')?.trim() ?? '';
}
