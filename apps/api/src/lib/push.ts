import webpush, { WebPushError } from 'web-push';

import { PUSH_CONFIG } from '../config/env';
import { logger } from './logger';
import { prisma } from './prisma';
import { withTenant } from './tenant-client';

/**
 * Push to an installed app or a browser (owner request, 2026-12-17).
 *
 * The bell is the record; push is only the tap on the shoulder. A notification
 * marked instant is claimed by this worker and sent to every device its person
 * has turned push on for. Date reminders are made waiting and released once
 * the day's run is done (lib/reminders.ts), each as its own push.
 *
 * Without push keys (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY) nothing leaves the
 * server and every claimed row is marked SKIPPED, so a developer machine never
 * builds a backlog that floods out when keys are added. The bell still fills.
 */

const BATCH_SIZE = 25;
/** A claim older than this is presumed dead (the process crashed) and retaken. */
const STALE_LOCK = '2 minutes';
const TICK_MS = 10_000;
/** A push that has failed this many times is given up on: the bell still has it. */
const MAX_ATTEMPTS = 3;
/** A push service holds a message for a phone that is off; a day-old one is noise. */
const TTL_SECONDS = 12 * 60 * 60;
/** One slow push service must not hold the whole batch. */
const SEND_TIMEOUT_MS = 15_000;

/** What the service worker reads (apps/web/public/sw.js). */
export interface PushPayload {
  title: string;
  body: string;
  /** A path inside the app. */
  url: string;
  /** Replaces an earlier notification with the same tag on the device. */
  tag: string;
}

interface ClaimedPush {
  id: bigint;
  tenant_id: bigint;
  user_id: bigint;
  topic: string;
  title: string;
  body: string;
  url: string;
  push_attempts: number;
}

type DeviceOutcome = 'sent' | 'gone' | 'failed';

/**
 * Sends one payload to every live device of one person. A device whose
 * subscription the push service no longer knows (404, 410) is retired: the
 * browser dropped it, or the app was uninstalled.
 *
 * The sends happen outside any transaction — a slow push service must not
 * hold a database transaction open past its timeout — between a read of the
 * devices and a write of what happened, each in its own.
 */
export async function pushToUser(
  tenantId: bigint,
  userId: bigint,
  payload: PushPayload,
): Promise<{ devices: number; sent: number }> {
  if (PUSH_CONFIG === null) return { devices: 0, sent: 0 };
  const config = PUSH_CONFIG;
  const devices = await withTenant(tenantId, (db) =>
    db.pushSubscription.findMany({
      where: { userId, deletedAt: null, isActive: true },
      select: { id: true, endpoint: true, p256dh: true, auth: true },
    }),
  );
  if (devices.length === 0) return { devices: 0, sent: 0 };

  const body = JSON.stringify(payload);
  const outcomes = await Promise.all(
    devices.map(async (device): Promise<{ id: bigint; outcome: DeviceOutcome }> => {
      try {
        await webpush.sendNotification({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, body, {
          vapidDetails: { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey },
          TTL: TTL_SECONDS,
          timeout: SEND_TIMEOUT_MS,
        });
        return { id: device.id, outcome: 'sent' };
      } catch (error) {
        if (error instanceof WebPushError && (error.statusCode === 404 || error.statusCode === 410)) {
          return { id: device.id, outcome: 'gone' };
        }
        // The endpoint is the person's device address: never logged.
        logger.warn(
          { status: error instanceof WebPushError ? error.statusCode : undefined, subscriptionId: device.id.toString() },
          'push not delivered to one device',
        );
        return { id: device.id, outcome: 'failed' };
      }
    }),
  );

  const ids = (outcome: DeviceOutcome) => outcomes.filter((o) => o.outcome === outcome).map((o) => o.id);
  const now = new Date();
  await withTenant(tenantId, async (db) => {
    if (ids('sent').length > 0) {
      await db.pushSubscription.updateMany({ where: { id: { in: ids('sent') } }, data: { lastSuccessAt: now } });
    }
    if (ids('gone').length > 0) {
      await db.pushSubscription.updateMany({ where: { id: { in: ids('gone') } }, data: { isActive: false, deletedAt: now } });
    }
  });
  return { devices: devices.length, sent: ids('sent').length };
}

/** The tag a notification shows under: the morning summary replaces yesterday's. */
function tagOf(row: ClaimedPush): string {
  return row.topic === 'SUMMARY' ? 'morning-summary' : `n-${row.id.toString()}`;
}

async function deliver(row: ClaimedPush): Promise<'sent' | 'skipped' | 'retry' | 'failed'> {
  const finish = (pushStatus: 'SENT' | 'SKIPPED' | 'FAILED') =>
    withTenant(row.tenant_id, (db) =>
      db.notification.update({
        where: { id: row.id },
        data: { pushStatus, pushLockedAt: null, ...(pushStatus === 'SENT' ? { pushedAt: new Date() } : {}) },
      }),
    );

  if (PUSH_CONFIG === null) {
    await finish('SKIPPED');
    return 'skipped';
  }
  const result = await pushToUser(row.tenant_id, row.user_id, {
    title: row.title,
    body: row.body,
    url: row.url,
    tag: tagOf(row),
  });
  if (result.sent > 0) {
    await finish('SENT');
    return 'sent';
  }
  // No device with push on: the bell is where this one lives.
  if (result.devices === 0) {
    await finish('SKIPPED');
    return 'skipped';
  }
  if (row.push_attempts >= MAX_ATTEMPTS) {
    await finish('FAILED');
    return 'failed';
  }
  // Left locked: the claim takes it again once the lock is stale, which is
  // the wait before the next try.
  return 'retry';
}

/**
 * One pass of the push queue. Exported so a test can drive it without a timer.
 * Never throws: a worker that dies on one bad row stops every push.
 */
export async function drainPush(batchSize = BATCH_SIZE): Promise<Record<'claimed' | 'sent' | 'skipped' | 'retry' | 'failed', number>> {
  const tally = { claimed: 0, sent: 0, skipped: 0, retry: 0, failed: 0 };
  let rows: ClaimedPush[];
  try {
    rows = await prisma.$queryRawUnsafe<ClaimedPush[]>(
      'SELECT * FROM app_claim_push_batch($1::int, $2::interval)',
      batchSize,
      STALE_LOCK,
    );
  } catch (error) {
    logger.error({ err: error }, 'could not claim pushes; will try again next tick');
    return tally;
  }
  tally.claimed = rows.length;
  for (const row of rows) {
    try {
      tally[await deliver(row)] += 1;
    } catch (error) {
      logger.error({ err: error, notificationId: row.id.toString() }, 'push threw; the row will be reclaimed');
    }
  }
  if (tally.sent + tally.failed + tally.retry > 0) logger.info(tally, 'push pass');
  return tally;
}

let timer: NodeJS.Timeout | null = null;

/** Starts the push loop. Idempotent. */
export function startPushWorker(): void {
  if (timer !== null) return;
  timer = setInterval(() => {
    void drainPush();
  }, TICK_MS);
  timer.unref();
  logger.info({ everyMs: TICK_MS, configured: PUSH_CONFIG !== null }, 'push worker started');
}

export function stopPushWorker(): void {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}
