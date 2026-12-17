'use client';

import type { NotificationListDto, NotificationSettingsDto, NotificationTopic, PushDeviceDto } from '@ff/shared';
import { Bell, BellOff, Download, Smartphone } from 'lucide-react';
import type { Route } from 'next';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { NOTIFICATIONS_API, type NotificationDto, whenOf } from '@/components/notifications/use-notifications';
import { getInstallOffer, type InstallOffer, onInstallOfferChange } from '@/components/pwa/service-worker';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/form-layout';
import { ConfirmDialog } from '@/components/ui/modal';
import { Segmented } from '@/components/ui/segmented';
import { ApiError } from '@/lib/api-client';
import {
  currentSubscription,
  isIos,
  isStandalone,
  NOTIFICATION_EVENT,
  pushSupport,
  type PushSupport,
  subscribeThisDevice,
  unsubscribeThisDevice,
} from '@/lib/push-client';
import { useSession } from '@/lib/session';
import { cn } from '@/lib/utils';

/**
 * Notifications (owner request, 2026-12-17): everything the bell has held,
 * and the settings — push on this device, the app installed, and which groups
 * to be told about. Every signed-in staff member has this screen; it shows
 * only their own.
 */

const PAGE = 20;

const messageOf = (error: unknown, fallback: string) => (error instanceof ApiError ? error.message : fallback);

export default function NotificationsPage() {
  const { authorizedRequest } = useSession();
  const router = useRouter();
  const [filter, setFilter] = useState<'' | 'unread'>('');
  const [rows, setRows] = useState<NotificationDto[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(
    (before?: string) => {
      const query = new URLSearchParams({ limit: String(PAGE) });
      if (before !== undefined) query.set('before', before);
      if (filter === 'unread') query.set('unread', 'true');
      if (before !== undefined) setLoadingMore(true);
      setFailed(false);
      authorizedRequest<NotificationListDto>(`${NOTIFICATIONS_API}?${query.toString()}`)
        .then((data) => {
          setRows((current) => (before === undefined ? data.rows : [...(current ?? []), ...data.rows]));
          setUnread(data.unread);
          setHasMore(data.hasMore);
        })
        .catch(() => setFailed(true))
        .finally(() => setLoadingMore(false));
    },
    [authorizedRequest, filter],
  );

  useEffect(() => {
    setRows(null);
    load();
  }, [load]);

  useEffect(() => {
    const onPush = () => load();
    window.addEventListener(NOTIFICATION_EVENT, onPush);
    return () => window.removeEventListener(NOTIFICATION_EVENT, onPush);
  }, [load]);

  const open = (row: NotificationDto) => {
    if (row.readAt === null) {
      setRows((current) => current?.map((r) => (r.id === row.id ? { ...r, readAt: new Date().toISOString() } : r)) ?? null);
      authorizedRequest<{ unread: number }>(`${NOTIFICATIONS_API}/${row.id}/read`, { method: 'POST' })
        .then((data) => {
          setUnread(data.unread);
          window.dispatchEvent(new Event(NOTIFICATION_EVENT));
        })
        .catch(() => undefined);
    }
    if (row.url !== '/notifications') router.push(row.url as Route);
  };

  const readAll = () => {
    authorizedRequest(`${NOTIFICATIONS_API}/read-all`, { method: 'POST' })
      .then(() => {
        setUnread(0);
        setRows((current) => current?.map((r) => ({ ...r, readAt: r.readAt ?? new Date().toISOString() })) ?? null);
        window.dispatchEvent(new Event(NOTIFICATION_EVENT));
        toast.success('All marked read');
      })
      .catch((error: unknown) => toast.error(messageOf(error, 'Could not mark them read. Try again.')));
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Notifications"
        description="Reminders come at 9:00 each morning; customer and agent replies come as they happen."
        action={
          unread > 0 ? (
            <Button variant="secondary" onClick={readAll}>
              Mark all read
            </Button>
          ) : undefined
        }
      />

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)]">
        <section className="flex min-w-0 flex-col gap-3" aria-label="Your notifications">
          <Segmented
            label="Show"
            value={filter}
            options={[
              ['', 'All'],
              ['unread', unread > 0 ? `Unread (${unread})` : 'Unread'],
            ]}
            onChange={setFilter}
          />
          <div className="rounded-card border border-line bg-surface shadow-manifest">
            {rows === null && !failed && <p className="px-4 py-10 text-center text-body text-steel">Loading…</p>}
            {failed && (
              <p className="px-4 py-10 text-center text-body text-steel">
                Could not load your notifications.{' '}
                <button type="button" onClick={() => load()} className="font-medium text-harbour hover:underline">
                  Try again
                </button>
              </p>
            )}
            {rows !== null && rows.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
                <span aria-hidden="true" className="flex size-12 items-center justify-center rounded-full bg-module-soft text-harbour">
                  <Bell className="size-6" />
                </span>
                <p className="text-section text-hull">{filter === 'unread' ? 'All caught up' : 'No notifications yet'}</p>
                <p className="max-w-md text-body text-steel">
                  {filter === 'unread'
                    ? 'Nothing unread. New reminders arrive at 9:00 each morning.'
                    : 'Follow-ups due, cut-offs, rates ending and customer replies will show up here. Turn on push to be told on your phone too.'}
                </p>
              </div>
            )}
            {rows !== null && rows.length > 0 && (
              <ul className="divide-y divide-line">
                {rows.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      onClick={() => open(row)}
                      className="flex w-full gap-3 px-4 py-3 text-left transition-colors duration-[120ms] hover:bg-row-hover focus-visible:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-harbour"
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
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-steel" data-numeric="">
                        {whenOf(row.createdAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {hasMore && rows !== null && (
              <div className="border-t border-line p-3 text-center">
                <Button variant="secondary" disabled={loadingMore} onClick={() => load(rows[rows.length - 1]?.id)}>
                  {loadingMore ? 'Loading…' : 'Show older'}
                </Button>
              </div>
            )}
          </div>
        </section>

        <Settings />
      </div>
    </div>
  );
}

// ===========================================================================
// Settings
// ===========================================================================

function Settings() {
  const { authorizedRequest } = useSession();
  const [settings, setSettings] = useState<NotificationSettingsDto | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    authorizedRequest<NotificationSettingsDto>(`${NOTIFICATIONS_API}/settings`)
      .then(setSettings)
      .catch(() => setFailed(true));
  }, [authorizedRequest]);

  if (failed) {
    return (
      <aside className="rounded-card border border-line bg-surface p-4 text-body text-steel shadow-manifest">
        Could not load your notification settings. Reload the page to try again.
      </aside>
    );
  }
  if (settings === null) {
    return (
      <aside className="rounded-card border border-line bg-surface p-4 text-body text-steel shadow-manifest">Loading settings…</aside>
    );
  }
  return (
    <aside className="flex min-w-0 flex-col gap-5" aria-label="Notification settings">
      <ThisDevice settings={settings} onChange={setSettings} />
      <Topics settings={settings} onChange={setSettings} />
    </aside>
  );
}

function Card({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-card border border-line bg-surface p-4 shadow-manifest">
      <h2 className="text-section text-hull">{title}</h2>
      {description !== undefined && <p className="mt-0.5 text-cell text-steel">{description}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** Install the app, and push on or off — both about the device in hand. */
function ThisDevice({
  settings,
  onChange,
}: {
  settings: NotificationSettingsDto;
  onChange: (next: NotificationSettingsDto) => void;
}) {
  const { authorizedRequest } = useSession();
  const [support, setSupport] = useState<PushSupport>('unsupported');
  const [standalone, setStandalone] = useState(true);
  const [ios, setIos] = useState(false);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | 'n/a'>('n/a');
  const [offer, setOffer] = useState<InstallOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const [toRemove, setToRemove] = useState<PushDeviceDto | null>(null);

  // What this browser can do is only known in the browser.
  useEffect(() => {
    setSupport(pushSupport());
    setStandalone(isStandalone());
    setIos(isIos());
    setPermission('Notification' in window ? Notification.permission : 'n/a');
    void currentSubscription()
      .then((s) => setEndpoint(s?.endpoint ?? null))
      .catch(() => setEndpoint(null));
    setOffer(getInstallOffer());
    return onInstallOfferChange(() => setOffer(getInstallOffer()));
  }, []);

  const push = settings.push;
  // On here: the browser holds a subscription, and it is one of this person's
  // live devices on the server — signed in as someone else, it is theirs.
  const onHere = endpoint !== null && push.devices.length > 0;

  const turnOn = async () => {
    if (push.publicKey === null) return;
    setBusy(true);
    try {
      const result = await subscribeThisDevice(push.publicKey);
      setPermission('Notification' in window ? Notification.permission : 'n/a');
      if (!result.ok) {
        toast.error(
          result.reason === 'denied'
            ? 'Notifications are blocked. Allow them for this site in your browser settings, then try again.'
            : 'This browser cannot receive push notifications.',
        );
        return;
      }
      onChange(
        await authorizedRequest<NotificationSettingsDto>(`${NOTIFICATIONS_API}/push/subscribe`, {
          method: 'POST',
          body: result.body,
        }),
      );
      setEndpoint(result.body.endpoint);
      toast.success('Push turned on for this device');
    } catch (error) {
      toast.error(messageOf(error, 'Could not turn on push. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    try {
      const gone = await unsubscribeThisDevice();
      if (gone !== null) {
        onChange(
          await authorizedRequest<NotificationSettingsDto>(`${NOTIFICATIONS_API}/push/unsubscribe`, {
            method: 'POST',
            body: { endpoint: gone },
          }),
        );
      }
      setEndpoint(null);
      toast.success('Push turned off for this device');
    } catch (error) {
      toast.error(messageOf(error, 'Could not turn off push. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    try {
      const result = await authorizedRequest<{ devices: number; sent: number }>(`${NOTIFICATIONS_API}/push/test`, {
        method: 'POST',
      });
      if (result.sent > 0) toast.success(`Test sent to ${result.sent === 1 ? 'your device' : `${result.sent} devices`}`);
      else toast.error('The test did not reach any device. Turn push off and on again here.');
    } catch (error) {
      toast.error(messageOf(error, 'Could not send the test. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (toRemove === null) return;
    setBusy(true);
    try {
      onChange(
        await authorizedRequest<NotificationSettingsDto>(`${NOTIFICATIONS_API}/push/devices/${toRemove.id}/remove`, {
          method: 'POST',
        }),
      );
      toast.success('Device removed');
      setToRemove(null);
    } catch (error) {
      toast.error(messageOf(error, 'Could not remove the device. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  const install = async () => {
    if (offer === null) return;
    await offer.prompt();
    const choice = await offer.userChoice;
    if (choice.outcome === 'accepted') setOffer(null);
  };

  return (
    <Card title="On this device" description="Push tells you even when the ERP is closed.">
      <div className="flex flex-col gap-4">
        {!standalone && (
          <div className="flex gap-3 rounded-manifest bg-module-soft p-3">
            <Smartphone className="mt-0.5 size-5 shrink-0 text-harbour" aria-hidden="true" />
            <div className="min-w-0 text-cell text-hull">
              <p className="font-medium">Install the app</p>
              {offer !== null ? (
                <>
                  <p className="mt-0.5 text-steel">It opens in its own window, with its own icon.</p>
                  <Button className="mt-2" onClick={() => void install()}>
                    <Download className="size-4" aria-hidden="true" />
                    Install the app
                  </Button>
                </>
              ) : ios ? (
                <p className="mt-0.5 text-steel">
                  In Safari, tap <span className="font-medium text-hull">Share</span>, then{' '}
                  <span className="font-medium text-hull">Add to Home Screen</span>. On iPhone and iPad, push works only in
                  the installed app.
                </p>
              ) : (
                <p className="mt-0.5 text-steel">
                  Use <span className="font-medium text-hull">Install</span> in your browser’s address bar or menu to add the
                  ERP to your home screen or dock.
                </p>
              )}
            </div>
          </div>
        )}

        {!push.configured ? (
          <p className="text-cell text-steel">
            Push is not set up on this server yet. Everything still appears in the bell.
          </p>
        ) : support === 'ios-needs-install' ? (
          <p className="text-cell text-steel">
            Install the app first (above), open it from your Home Screen, and turn on push there.
          </p>
        ) : support === 'unsupported' ? (
          <p className="text-cell text-steel">This browser cannot show push notifications. The bell still shows everything.</p>
        ) : onHere ? (
          <div className="flex flex-col gap-2">
            <p className="flex items-center gap-2 text-body text-hull">
              <Bell className="size-4 text-verified" aria-hidden="true" />
              Push is on for this device.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button variant="secondary" disabled={busy} onClick={() => void sendTest()}>
                Send a test
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => void turnOff()}>
                <BellOff className="size-4" aria-hidden="true" />
                Turn off here
              </Button>
            </div>
          </div>
        ) : permission === 'denied' ? (
          <p className="text-cell text-alert">
            Notifications are blocked for this site. Allow them in your browser’s site settings, then reload this page.
          </p>
        ) : (
          <Button disabled={busy} onClick={() => void turnOn()} className="max-sm:w-full sm:self-start">
            <Bell className="size-4" aria-hidden="true" />
            {busy ? 'Turning on…' : 'Turn on push for this device'}
          </Button>
        )}

        {push.devices.length > 0 && (
          <div>
            <p className="label-manifest">Your devices with push</p>
            <ul className="mt-1.5 divide-y divide-line rounded-manifest border border-line">
              {push.devices.map((device) => (
                <li key={device.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-cell font-medium text-hull">{device.label ?? 'A device'}</span>
                    <span className="block font-mono text-[11px] text-steel" data-numeric="">
                      {device.lastSuccessAt === null ? `Added ${whenOf(device.createdAt)}` : `Last push ${whenOf(device.lastSuccessAt)}`}
                    </span>
                  </span>
                  <Button variant="destructive" size="inline" onClick={() => setToRemove(device)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={toRemove !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setToRemove(null);
        }}
        title="Remove this device?"
        message={`${toRemove?.label ?? 'This device'} will stop getting push notifications. You can turn push on again from that device.`}
        confirmLabel="Remove device"
        destructive
        isPending={busy}
        onConfirm={() => void remove()}
      />
    </Card>
  );
}

/** Each group on or off. Off means not made at all: neither the bell nor a push. */
function Topics({
  settings,
  onChange,
}: {
  settings: NotificationSettingsDto;
  onChange: (next: NotificationSettingsDto) => void;
}) {
  const { authorizedRequest } = useSession();
  const [saving, setSaving] = useState<NotificationTopic | null>(null);

  const toggle = (topic: NotificationTopic, enabled: boolean) => {
    setSaving(topic);
    authorizedRequest<NotificationSettingsDto>(`${NOTIFICATIONS_API}/preferences`, {
      method: 'PUT',
      body: { topic, enabled },
    })
      .then((next) => {
        onChange(next);
        toast.success('Saved');
      })
      .catch((error: unknown) => toast.error(messageOf(error, 'Could not save. Try again.')))
      .finally(() => setSaving(null));
  };

  return (
    <Card
      title="What to tell me"
      description="You are only told about records you can open. Switching a group off stops it in the bell and on your devices."
    >
      <ul className="flex flex-col gap-1">
        {settings.topics.map((t) => (
          <li key={t.topic}>
            <label className="flex cursor-pointer items-start gap-3 rounded-manifest px-1 py-2 hover:bg-row-hover">
              <input
                type="checkbox"
                checked={t.enabled}
                disabled={saving === t.topic}
                onChange={(event) => toggle(t.topic, event.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-harbour)]"
              />
              <span className="min-w-0">
                <span className="block text-body text-hull">{t.label}</span>
                <span className="block text-cell text-steel">{t.description}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </Card>
  );
}
