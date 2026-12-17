import {
  type ApiSuccess,
  MORNING_SUMMARY_KIND,
  NOTIFICATION_TOPIC_INFO,
  NOTIFICATION_TOPICS,
  type NotificationDto,
  type NotificationListDto,
  notificationListQuerySchema,
  notificationPreferenceSchema,
  type NotificationSettingsDto,
  pushSubscribeSchema,
  pushUnsubscribeSchema,
} from '@ff/shared';
import { Router } from 'express';

import { PUSH_CONFIG } from '../config/env';
import { HttpError } from '../lib/http-error';
import { pushToUser } from '../lib/push';
import { type TenantDb, withTenant } from '../lib/tenant-client';
import { authenticate } from '../middleware/authenticate';

/**
 * The bell and push settings (owner request, 2026-12-17).
 *
 *   GET  /notifications                     your notifications, newest first
 *   GET  /notifications/unread              the bell's count
 *   POST /notifications/:id/read            mark one read
 *   POST /notifications/read-all            mark all read
 *   GET  /notifications/settings            your groups on or off, push on this server, your devices
 *   PUT  /notifications/preferences         switch one group on or off
 *   POST /notifications/push/subscribe      turn push on for this device
 *   POST /notifications/push/unsubscribe    turn it off (and on sign-out)
 *   POST /notifications/push/devices/:id/remove
 *   POST /notifications/push/test           a test push to your own devices
 *
 * Every route reads and writes only the signed-in person's own rows — like
 * /auth/me, there is no screen permission to check: what someone is told was
 * checked against §7 when it was made (lib/notify.ts). Staff only: an agent's
 * or customer's session is refused by `authenticate`.
 */

export const notificationRouter: Router = Router();
notificationRouter.use(authenticate);

const toDto = (row: {
  id: bigint;
  kind: string;
  topic: string;
  title: string;
  body: string;
  url: string;
  createdAt: Date;
  readAt: Date | null;
}): NotificationDto => ({
  id: row.id.toString(),
  kind: row.kind,
  topic: row.topic,
  title: row.title,
  body: row.body,
  url: row.url,
  createdAt: row.createdAt.toISOString(),
  readAt: row.readAt?.toISOString() ?? null,
});

/** The rows the bell lists: never the morning summary, which only pushes. */
const listed = (userId: bigint) => ({ userId, deletedAt: null, kind: { not: MORNING_SUMMARY_KIND } });

const unreadOf = (db: TenantDb, userId: bigint) =>
  db.notification.count({ where: { ...listed(userId), readAt: null } });

const idParam = (value: string | undefined): bigint => {
  if (value === undefined || !/^\d{1,18}$/.test(value)) throw HttpError.notFound('Notification not found.');
  return BigInt(value);
};

notificationRouter.get('/', async (req, res) => {
  const auth = req.auth!;
  const query = notificationListQuerySchema.parse(req.query);
  const data = await withTenant(auth.tenantId, async (db): Promise<NotificationListDto> => {
    const rows = await db.notification.findMany({
      where: {
        ...listed(auth.userId),
        ...(query.before === undefined ? {} : { id: { lt: BigInt(query.before) } }),
        ...(query.unread === 'true' ? { readAt: null } : {}),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
      select: { id: true, kind: true, topic: true, title: true, body: true, url: true, createdAt: true, readAt: true },
    });
    return {
      rows: rows.slice(0, query.limit).map(toDto),
      unread: await unreadOf(db, auth.userId),
      hasMore: rows.length > query.limit,
    };
  });
  const payload: ApiSuccess<NotificationListDto> = { success: true, data };
  res.json(payload);
});

notificationRouter.get('/unread', async (req, res) => {
  const auth = req.auth!;
  const unread = await withTenant(auth.tenantId, (db) => unreadOf(db, auth.userId));
  const payload: ApiSuccess<{ unread: number }> = { success: true, data: { unread } };
  res.json(payload);
});

notificationRouter.post('/read-all', async (req, res) => {
  const auth = req.auth!;
  await withTenant(auth.tenantId, (db) =>
    db.notification.updateMany({ where: { ...listed(auth.userId), readAt: null }, data: { readAt: new Date() } }),
  );
  const payload: ApiSuccess<{ unread: number }> = { success: true, data: { unread: 0 } };
  res.json(payload);
});

notificationRouter.post('/:id/read', async (req, res) => {
  const auth = req.auth!;
  const id = idParam(req.params.id);
  const unread = await withTenant(auth.tenantId, async (db) => {
    const row = await db.notification.findFirst({ where: { id, userId: auth.userId, deletedAt: null }, select: { readAt: true } });
    if (row === null) throw HttpError.notFound('Notification not found.');
    if (row.readAt === null) await db.notification.update({ where: { id }, data: { readAt: new Date() } });
    return unreadOf(db, auth.userId);
  });
  const payload: ApiSuccess<{ unread: number }> = { success: true, data: { unread } };
  res.json(payload);
});

async function settingsOf(db: TenantDb, userId: bigint): Promise<NotificationSettingsDto> {
  const [prefs, devices] = await Promise.all([
    db.notificationPreference.findMany({ where: { userId }, select: { topic: true, enabled: true } }),
    db.pushSubscription.findMany({
      where: { userId, deletedAt: null, isActive: true },
      orderBy: { id: 'asc' },
      select: { id: true, deviceLabel: true, createdAt: true, lastSuccessAt: true },
    }),
  ]);
  const off = new Set(prefs.filter((p) => !p.enabled).map((p) => p.topic));
  return {
    topics: NOTIFICATION_TOPICS.map((topic) => ({ topic, ...NOTIFICATION_TOPIC_INFO[topic], enabled: !off.has(topic) })),
    push: {
      configured: PUSH_CONFIG !== null,
      publicKey: PUSH_CONFIG?.publicKey ?? null,
      devices: devices.map((d) => ({
        id: d.id.toString(),
        label: d.deviceLabel,
        createdAt: d.createdAt.toISOString(),
        lastSuccessAt: d.lastSuccessAt?.toISOString() ?? null,
      })),
    },
  };
}

notificationRouter.get('/settings', async (req, res) => {
  const auth = req.auth!;
  const data = await withTenant(auth.tenantId, (db) => settingsOf(db, auth.userId));
  const payload: ApiSuccess<NotificationSettingsDto> = { success: true, data };
  res.json(payload);
});

notificationRouter.put('/preferences', async (req, res) => {
  const auth = req.auth!;
  const input = notificationPreferenceSchema.parse(req.body);
  const data = await withTenant(auth.tenantId, async (db) => {
    await db.notificationPreference.upsert({
      where: { tenantId_userId_topic: { tenantId: auth.tenantId, userId: auth.userId, topic: input.topic } },
      create: {
        tenantId: auth.tenantId,
        userId: auth.userId,
        topic: input.topic,
        enabled: input.enabled,
        createdBy: auth.userId,
        updatedBy: auth.userId,
      },
      update: { enabled: input.enabled, updatedBy: auth.userId },
    });
    return settingsOf(db, auth.userId);
  });
  const payload: ApiSuccess<NotificationSettingsDto> = { success: true, data };
  res.json(payload);
});

notificationRouter.post('/push/subscribe', async (req, res) => {
  const auth = req.auth!;
  if (PUSH_CONFIG === null) {
    throw new HttpError(503, 'PUSH_NOT_CONFIGURED', 'Push is not set up on this server yet. The bell still shows everything.');
  }
  const input = pushSubscribeSchema.parse(req.body);
  const data = await withTenant(auth.tenantId, async (db) => {
    // One device, one row: a browser signed in by someone else on this
    // workspace before now pushes to whoever turned it on last.
    const existing = await db.pushSubscription.findFirst({
      where: { endpoint: input.endpoint, deletedAt: null },
      select: { id: true },
    });
    const fields = {
      userId: auth.userId,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      deviceLabel: input.deviceLabel ?? null,
      isActive: true,
      updatedBy: auth.userId,
    };
    if (existing === null) {
      await db.pushSubscription.create({
        data: { tenantId: auth.tenantId, endpoint: input.endpoint, ...fields, createdBy: auth.userId },
      });
    } else {
      await db.pushSubscription.update({ where: { id: existing.id }, data: fields });
    }
    return settingsOf(db, auth.userId);
  });
  const payload: ApiSuccess<NotificationSettingsDto> = { success: true, data };
  res.json(payload);
});

notificationRouter.post('/push/unsubscribe', async (req, res) => {
  const auth = req.auth!;
  const input = pushUnsubscribeSchema.parse(req.body);
  const data = await withTenant(auth.tenantId, async (db) => {
    await db.pushSubscription.updateMany({
      where: { endpoint: input.endpoint, userId: auth.userId, deletedAt: null },
      data: { isActive: false, deletedAt: new Date(), updatedBy: auth.userId },
    });
    return settingsOf(db, auth.userId);
  });
  const payload: ApiSuccess<NotificationSettingsDto> = { success: true, data };
  res.json(payload);
});

notificationRouter.post('/push/devices/:id/remove', async (req, res) => {
  const auth = req.auth!;
  const id = idParam(req.params.id);
  const data = await withTenant(auth.tenantId, async (db) => {
    const removed = await db.pushSubscription.updateMany({
      where: { id, userId: auth.userId, deletedAt: null },
      data: { isActive: false, deletedAt: new Date(), updatedBy: auth.userId },
    });
    if (removed.count === 0) throw HttpError.notFound('Device not found.');
    return settingsOf(db, auth.userId);
  });
  const payload: ApiSuccess<NotificationSettingsDto> = { success: true, data };
  res.json(payload);
});

notificationRouter.post('/push/test', async (req, res) => {
  const auth = req.auth!;
  if (PUSH_CONFIG === null) {
    throw new HttpError(503, 'PUSH_NOT_CONFIGURED', 'Push is not set up on this server yet.');
  }
  const result = await pushToUser(auth.tenantId, auth.userId, {
    title: 'Notifications are on',
    body: 'This device will be told about your reminders and replies.',
    url: '/notifications',
    tag: 'test',
  });
  const payload: ApiSuccess<{ devices: number; sent: number }> = { success: true, data: result };
  res.json(payload);
});
