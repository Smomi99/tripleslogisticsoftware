import { LINKED_IDS_MAX, NOTIFICATION_KINDS, type NotificationKind, type NotificationTopic } from '@ff/shared';

import { logger } from './logger';
import { hasPermission, loadAccount, type ResolvedAccess, resolvePermissions } from './permissions';
import { type TenantDb, withTenant } from './tenant-client';

/**
 * Making notifications (owner request, 2026-12-17): who is told, and the row
 * that tells them. The bell reads these rows; the push worker sends the
 * instant ones (lib/push.ts), and the reminder check makes the dated ones
 * (lib/reminders.ts).
 *
 * Who is told follows §7 exactly as the screens do. Nobody hears about a record
 * they could not open: the screen's VIEW is required, and on a screen with row
 * scope (inquiries, quotations, bookings) someone without VIEW_ALL hears only
 * about their own records. Access is resolved when the notification is made,
 * with resolvePermissions — the same function a request is checked with.
 */

/** One staff login that may be told, with its §7 access. */
export interface Staff {
  userId: bigint;
  employeeId: bigint | null;
  access: ResolvedAccess;
}

/**
 * The workspace's staff who can receive anything: active, not deleted, and not
 * an agent's, customer's or vendor's login. Resolved once per run.
 */
export async function loadStaff(db: TenantDb): Promise<Staff[]> {
  const users = await db.user.findMany({
    where: { deletedAt: null, isActive: true, agentId: null, customerId: null, vendorId: null },
    select: { id: true, employeeId: true },
    orderBy: { id: 'asc' },
  });
  const staff: Staff[] = [];
  for (const user of users) {
    const account = await loadAccount(db, user.id);
    if (account === null || account.isExternal) continue;
    const access = await resolvePermissions(db, account);
    // An inactive role resolves to nothing: such a login can open no screen.
    if (!access.isSuperadmin && access.permissions.size === 0) continue;
    staff.push({ userId: user.id, employeeId: user.employeeId, access });
  }
  return staff;
}

/** Who a notification is about, in the terms a screen's row scope uses. */
export interface Target {
  /**
   * The screen's feature, e.g. "SALES.INQUIRY". Its VIEW is required. Left out
   * only for what is the person's own and on no screen (their own email that
   * failed), and then only its owners are told.
   */
  feature?: string;
  /**
   * "OWNER": only the record's own people. "TEAM": everyone who can open the
   * screen — on a row-scoped screen, its VIEW_ALL holders plus the owners.
   */
  audience: 'OWNER' | 'TEAM';
  /** The screen keeps rows to their owners unless VIEW_ALL (§4 rule 10). */
  rowScoped?: boolean;
  /** Logins that own the record: who made it. */
  ownerUserIds?: readonly (bigint | null | undefined)[];
  /** Employees who own it: the salesperson, the lead owner. */
  ownerEmployeeIds?: readonly (bigint | null | undefined)[];
  /** A permission needed on top of VIEW, e.g. a TA/DA approver's APPROVE. */
  alsoRequires?: string;
}

export function recipientsOf(staff: readonly Staff[], target: Target): bigint[] {
  const ownerUsers = new Set((target.ownerUserIds ?? []).filter((v): v is bigint => v != null));
  const ownerEmployees = new Set((target.ownerEmployeeIds ?? []).filter((v): v is bigint => v != null));
  const out: bigint[] = [];
  for (const person of staff) {
    const can = (key: string) => hasPermission(person.access, key);
    if (target.feature === undefined) {
      if (ownerUsers.has(person.userId)) out.push(person.userId);
      continue;
    }
    if (!can(`${target.feature}.VIEW`)) continue;
    if (target.alsoRequires !== undefined && !can(target.alsoRequires)) continue;
    const owns =
      ownerUsers.has(person.userId) || (person.employeeId !== null && ownerEmployees.has(person.employeeId));
    if (target.audience === 'OWNER') {
      if (owns) out.push(person.userId);
      continue;
    }
    if (target.rowScoped === true && !owns && !can(`${target.feature}.VIEW_ALL`)) continue;
    out.push(person.userId);
  }
  return out;
}

export interface NotificationDraft {
  kind: NotificationKind;
  title: string;
  body: string;
  /**
   * A path inside the app, opening the record itself: its own page
   * ("/cs/quotation/12"), or its list searched to its code (`recordInList`).
   */
  url: string;
  /** The kind, the record and the day it is about. Unique per person. */
  dedupeKey: string;
}

/**
 * A list screen opened on one record: the list searched to its code, which
 * every list reads from the link (apps/web lib/use-linked-search.ts). For a
 * record with no page of its own, so a tap lands on it and not on the list.
 */
export const recordInList = (path: string, code: string): string => `${path}?search=${encodeURIComponent(code)}`;

/** A notification's link fits its column (`notification.url`, VARCHAR 500). */
const URL_MAX = 500;

/**
 * A list screen opened on the several records a reminder counts (owner,
 * 2026-12-21): `?ids=`, which the list sends to its endpoint to show just
 * those (`linkedIdsField` in @ff/shared). One record opens on itself instead.
 * More than a link can hold — about ninety — opens the whole list.
 */
export function recordsInList(path: string, ids: readonly bigint[]): string {
  const url = `${path}?ids=${ids.map((id) => id.toString()).join(',')}`;
  return ids.length <= LINKED_IDS_MAX && url.length <= URL_MAX ? url : path;
}

/** Cut to the column, so a long customer name never fails a notification. */
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The topics each person has switched off, as "userId:TOPIC". */
async function mutedTopics(db: TenantDb, userIds: readonly bigint[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await db.notificationPreference.findMany({
    where: { userId: { in: [...userIds] }, enabled: false },
    select: { userId: true, topic: true },
  });
  return new Set(rows.map((r) => `${r.userId}:${r.topic}`));
}

/**
 * Saves one notification for each recipient who has not switched its topic
 * off. A dedupe key already used for that person is skipped, so running the
 * same check again makes nothing new. Returns how many were made.
 */
export async function createNotifications(
  db: TenantDb,
  tenantId: bigint,
  items: readonly { draft: NotificationDraft; recipients: readonly bigint[] }[],
  options: { instant?: boolean } = {},
): Promise<number> {
  const everyone = [...new Set(items.flatMap((i) => i.recipients))];
  const muted = await mutedTopics(db, everyone);
  const data = items.flatMap(({ draft, recipients }) => {
    const kind = NOTIFICATION_KINDS[draft.kind];
    const topic: NotificationTopic = kind.topic;
    return [...new Set(recipients)]
      .filter((userId) => !muted.has(`${userId}:${topic}`))
      .map((userId) => ({
        tenantId,
        userId,
        kind: draft.kind,
        topic,
        title: clip(draft.title, 200),
        body: draft.body,
        url: draft.url,
        dedupeKey: clip(draft.dedupeKey, 200),
        instant: options.instant ?? kind.instant,
      }));
  });
  if (data.length === 0) return 0;
  const made = await db.notification.createMany({ data, skipDuplicates: true });
  return made.count;
}

/** One event's notification and who it is for; null when there is nobody to tell. */
export type EventNotice = { draft: NotificationDraft; target: Target } | null;

/**
 * Tells the people a just-happened event concerns. Call it after the route's
 * own transaction has committed — as mail is queued — so a change that rolled
 * back tells nobody. It opens its own transaction for the same reason: a
 * failure here must not undo the save the person pressed. `build` reads what
 * the notification needs inside that transaction.
 *
 * Never throws. A notification that cannot be made is logged and dropped.
 */
export async function notifyAbout(
  tenantId: bigint,
  build: (db: TenantDb) => Promise<EventNotice>,
  options: { exceptUserId?: bigint | null } = {},
): Promise<void> {
  try {
    await withTenant(tenantId, async (db) => {
      const notice = await build(db);
      if (notice === null) return;
      const staff = await loadStaff(db);
      // Nobody is told about what they did themselves.
      const recipients = recipientsOf(staff, notice.target).filter((id) => id !== options.exceptUserId);
      await createNotifications(db, tenantId, [{ draft: notice.draft, recipients }], { instant: true });
    });
  } catch (error) {
    logger.error({ err: error }, 'notification not made');
  }
}
