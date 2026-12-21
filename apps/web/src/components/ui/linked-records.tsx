'use client';

import { Bell } from 'lucide-react';
import type { Route } from 'next';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

import { useLinkedIds } from '@/lib/use-linked-search';

/**
 * Above a list opened from a reminder about several records (owner,
 * 2026-12-21): says the list shows just those, and how many have been dealt
 * with since — a shipment invoiced leaves Awaiting Freight Inv. **Show all**
 * drops `?ids=` and the list is whole again. Nothing when the link has none.
 *
 * `shown` is the list's total for those ids, null while it loads.
 */
export function LinkedRecordsNote({
  noun,
  shown,
}: {
  /** Singular and plural: ['shipment', 'shipments']. */
  noun: readonly [string, string];
  shown: number | null;
}) {
  const ids = useLinkedIds();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  if (ids === '') return null;

  const named = ids.split(',').length;
  const word = (n: number) => (n === 1 ? noun[0] : noun[1]);
  const gone = shown === null ? 0 : Math.max(0, named - shown);

  function showAll() {
    const next = new URLSearchParams(params.toString());
    next.delete('ids');
    const query = next.toString();
    router.replace(`${pathname}${query === '' ? '' : `?${query}`}` as Route);
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-manifest bg-module-soft px-3 py-2 text-body text-hull"
    >
      <Bell aria-hidden="true" className="size-4 shrink-0 text-harbour" />
      <p className="min-w-0 flex-1">
        {shown === 0 ? (
          // Every one dealt with: said, rather than an empty list left to explain itself.
          <>
            {named === 1 ? `The ${word(1)}` : `All ${named} ${word(named)}`} from your notification{' '}
            {named === 1 ? 'has' : 'have'} been dealt with since.
          </>
        ) : (
          <>
            Showing the {named === 1 ? '' : `${named} `}
            {word(named)} from your notification.
            {gone > 0 && (
              <span className="text-steel">
                {' '}
                {gone} {gone === 1 ? 'is' : 'are'} no longer on this list: dealt with since.
              </span>
            )}
          </>
        )}
      </p>
      <button
        type="button"
        onClick={showAll}
        className="rounded-manifest px-1 font-medium text-harbour hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour"
      >
        Show all
      </button>
    </div>
  );
}
