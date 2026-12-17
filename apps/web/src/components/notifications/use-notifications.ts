'use client';

import type { NotificationDto } from '@ff/shared';
import { useCallback, useEffect, useState } from 'react';

import { NOTIFICATION_EVENT } from '@/lib/push-client';
import { useSession } from '@/lib/session';

export const NOTIFICATIONS_API = '/api/tenant/notifications';

/** How often the bell asks while the page is in front. A push asks at once. */
const POLL_MS = 60_000;

/** When it happened, as people say it: "5 min ago", "Yesterday 09:12", "14 Dec 16:40". */
export function whenOf(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  const zone = { timeZone: 'Asia/Dhaka' } as const;
  const day = (d: Date) => d.toLocaleDateString('en-CA', zone);
  const time = at.toLocaleTimeString('en-GB', { ...zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (day(at) === day(now)) return `Today ${time}`;
  if (day(at) === day(new Date(now.getTime() - 86_400_000))) return `Yesterday ${time}`;
  return `${at.toLocaleDateString('en-GB', { ...zone, day: '2-digit', month: 'short' })} ${time}`;
}

/**
 * The bell's unread count, kept fresh: on a timer while the page is visible,
 * when the window comes back to the front, and at once when a push arrives.
 * Staff only — an agent's or customer's session has no bell.
 */
export function useUnreadCount(): { unread: number; setUnread: (n: number) => void; refresh: () => void } {
  const { authorizedRequest, user } = useSession();
  const [unread, setUnread] = useState(0);
  const staff = user !== null && !user.isExternal;

  const refresh = useCallback(() => {
    if (!staff) return;
    authorizedRequest<{ unread: number }>(`${NOTIFICATIONS_API}/unread`)
      .then((data) => setUnread(data.unread))
      .catch(() => undefined);
  }, [authorizedRequest, staff]);

  useEffect(() => {
    refresh();
    const tick = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(NOTIFICATION_EVENT, refresh);
    return () => {
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener(NOTIFICATION_EVENT, refresh);
    };
  }, [refresh]);

  // The installed app's icon carries the count where the system supports it.
  useEffect(() => {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    if (unread > 0) void nav.setAppBadge?.(unread).catch(() => undefined);
    else void nav.clearAppBadge?.().catch(() => undefined);
  }, [unread]);

  return { unread, setUnread, refresh };
}

export type { NotificationDto };
