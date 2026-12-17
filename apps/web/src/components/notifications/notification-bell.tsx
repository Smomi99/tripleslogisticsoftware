'use client';

import type { NotificationListDto } from '@ff/shared';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Bell } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { useSession } from '@/lib/session';
import { cn } from '@/lib/utils';

import { NOTIFICATIONS_API, type NotificationDto, useUnreadCount, whenOf } from './use-notifications';

/**
 * The bell in the top bar (owner request, 2026-12-17): how many are unread,
 * and the latest few a tap away. Tapping one marks it read and opens its
 * screen. Everything is also on /notifications, with the settings.
 */
export function NotificationBell() {
  const { authorizedRequest, user } = useSession();
  const router = useRouter();
  const { unread, setUnread } = useUnreadCount();
  const [rows, setRows] = useState<NotificationDto[] | null>(null);
  const [failed, setFailed] = useState(false);

  if (user === null || user.isExternal) return null;

  const load = () => {
    setFailed(false);
    authorizedRequest<NotificationListDto>(`${NOTIFICATIONS_API}?limit=8`)
      .then((data) => {
        setRows(data.rows);
        setUnread(data.unread);
      })
      .catch(() => setFailed(true));
  };

  const open = (row: NotificationDto) => {
    if (row.readAt === null) {
      setRows((current) => current?.map((r) => (r.id === row.id ? { ...r, readAt: new Date().toISOString() } : r)) ?? null);
      authorizedRequest<{ unread: number }>(`${NOTIFICATIONS_API}/${row.id}/read`, { method: 'POST' })
        .then((data) => setUnread(data.unread))
        .catch(() => undefined);
    }
    router.push(row.url as Route);
  };

  const readAll = () => {
    setRows((current) => current?.map((r) => ({ ...r, readAt: r.readAt ?? new Date().toISOString() })) ?? null);
    setUnread(0);
    void authorizedRequest(`${NOTIFICATIONS_API}/read-all`, { method: 'POST' }).catch(() => undefined);
  };

  const label = unread === 0 ? 'Notifications' : `Notifications, ${unread} unread`;

  return (
    <DropdownMenu.Root onOpenChange={(isOpen) => isOpen && load()}>
      <DropdownMenu.Trigger
        aria-label={label}
        data-tour="bell"
        className={cn(
          'relative flex size-9 items-center justify-center rounded-full text-hull',
          'transition-colors duration-[120ms] hover:bg-paper',
          'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-harbour',
        )}
      >
        <Bell className="size-5" aria-hidden="true" />
        {unread > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-alert px-1 font-mono text-[11px] font-semibold text-white ring-2 ring-surface"
            data-numeric=""
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 flex max-h-[min(32rem,80dvh)] w-[min(24rem,calc(100vw-16px))] flex-col rounded-card border border-line bg-surface shadow-raised animate-fade-in"
        >
          <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <p className="text-section text-hull">Notifications</p>
            {unread > 0 && (
              <button
                type="button"
                onClick={readAll}
                className="rounded-manifest px-1.5 py-1 text-cell font-medium text-harbour hover:underline focus-visible:outline-2 focus-visible:outline-harbour"
              >
                Mark all read
              </button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {rows === null && !failed && <p className="px-3 py-6 text-center text-body text-steel">Loading…</p>}
            {failed && (
              <p className="px-3 py-6 text-center text-body text-steel">
                Could not load your notifications.{' '}
                <button type="button" onClick={load} className="font-medium text-harbour hover:underline">
                  Try again
                </button>
              </p>
            )}
            {rows !== null && rows.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
                <span aria-hidden="true" className="flex size-10 items-center justify-center rounded-full bg-module-soft text-harbour">
                  <Bell className="size-5" />
                </span>
                <p className="text-body font-medium text-hull">Nothing yet</p>
                <p className="text-cell text-steel">
                  Follow-ups, cut-offs and customer replies show up here. Reminders arrive at 9:00 each morning.
                </p>
              </div>
            )}
            {rows?.map((row) => (
              <DropdownMenu.Item
                key={row.id}
                onSelect={() => open(row)}
                className={cn(
                  'flex cursor-pointer gap-2.5 rounded-manifest px-2.5 py-2 outline-none',
                  'data-[highlighted]:bg-row-hover',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn('mt-1.5 size-2 shrink-0 rounded-full', row.readAt === null ? 'bg-harbour' : 'bg-transparent')}
                />
                <span className="min-w-0 flex-1">
                  <span className={cn('block text-body text-hull', row.readAt === null && 'font-medium')}>
                    {row.title}
                    {row.readAt === null && <span className="sr-only"> (unread)</span>}
                  </span>
                  {row.body !== '' && <span className="mt-0.5 block text-cell text-steel">{row.body}</span>}
                  <span className="mt-0.5 block font-mono text-[11px] text-steel" data-numeric="">
                    {whenOf(row.createdAt)}
                  </span>
                </span>
              </DropdownMenu.Item>
            ))}
          </div>

          <div className="border-t border-line p-1.5">
            <DropdownMenu.Item asChild>
              <Link
                href="/notifications"
                className="block rounded-manifest px-3 py-2 text-center text-body font-medium text-harbour outline-none data-[highlighted]:bg-row-hover"
              >
                See all · Notification settings
              </Link>
            </DropdownMenu.Item>
          </div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
