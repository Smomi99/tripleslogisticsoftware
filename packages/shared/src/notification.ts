import { z } from 'zod';

/**
 * Notifications — the bell in the top bar and push to an installed app or a
 * browser (owner request, 2026-12-17).
 *
 * A notification is one thing one person is told: a reminder made from a date
 * on a record (a follow-up due, a cut-off tomorrow) or something that just
 * happened (a customer approved the vessel). Reminders are checked from 9:00 in
 * the workspace's time zone; events go at once. Each is its own push and opens
 * the record it names (owner, 2026-12-20). Everything pushed is also in the bell.
 *
 * Who is told is the record's own person for personal items (the lead owner,
 * the inquiry's salesperson, whoever made the quotation) and everyone who can
 * open the screen for team items — checked against §7 when it is made.
 */

/** The groups a person switches on or off, each a line on the settings screen. */
export const NOTIFICATION_TOPICS = [
  'FOLLOWUPS',
  'QUOTATIONS',
  'CUTOFFS',
  'SAILING',
  'DOCUMENTS',
  'RATES',
  'INVOICING',
  'CUSTOMERS_AGENTS',
  'INQUIRIES',
  'TA_DA',
  'EMAIL',
] as const;
export type NotificationTopic = (typeof NOTIFICATION_TOPICS)[number];

export const NOTIFICATION_TOPIC_INFO: Record<NotificationTopic, { label: string; description: string }> = {
  FOLLOWUPS: {
    label: 'Follow-ups due',
    description: 'Your sales lead, inquiry and quotation follow-ups, on the day and the morning after if missed.',
  },
  QUOTATIONS: { label: 'Quotations about to end', description: 'Your sent quotations, 3 days before their validity ends.' },
  CUTOFFS: {
    label: 'Cut-offs and cargo handover',
    description: 'Cargo, SI and VGM cut-offs the day before and on the day; cargo handed over today.',
  },
  SAILING: {
    label: 'Sailing and arrival',
    description: 'A sailing with no on-board confirmation; an import arriving in 2 days, or not confirmed arrived.',
  },
  DOCUMENTS: {
    label: 'Documents to send',
    description: 'A booking that sailed without its Shipment Advise, or whose bill is not issued 2 days after ETD.',
  },
  RATES: { label: 'Purchase rates ending', description: 'Rates ending in 7 days, and the ones that ended last night.' },
  INVOICING: { label: 'Shipments to invoice', description: 'Shipments that have waited 3 days or more for their freight invoice.' },
  CUSTOMERS_AGENTS: {
    label: 'Customer and agent replies',
    description: 'A customer approves or rejects the proposed vessel or sends a BL draft; an agent sends a quote.',
  },
  INQUIRIES: { label: 'New inquiries for you', description: 'An inquiry that names you as its salesperson.' },
  TA_DA: { label: 'TA/DA claims', description: 'Claims waiting for your approval, and what was decided on yours.' },
  EMAIL: { label: 'Emails that could not be sent', description: 'A letter you sent that failed after every retry.' },
};

/**
 * Every kind of notification, with its group and whether it waits for the
 * day's reminder run before it is pushed. A new kind is a line here and the
 * code that makes it.
 */
export const NOTIFICATION_KINDS = {
  // Date reminders: checked from 9:00, each pushed once the run is done.
  LEAD_FOLLOWUP_DUE: { topic: 'FOLLOWUPS', instant: false },
  LEAD_FOLLOWUP_OVERDUE: { topic: 'FOLLOWUPS', instant: false },
  INQUIRY_FOLLOWUP_DUE: { topic: 'FOLLOWUPS', instant: false },
  QUOTATION_FOLLOWUP_DUE: { topic: 'FOLLOWUPS', instant: false },
  QUOTATION_ENDING: { topic: 'QUOTATIONS', instant: false },
  CUTOFF: { topic: 'CUTOFFS', instant: false },
  GOODS_HANDOVER: { topic: 'CUTOFFS', instant: false },
  ON_BOARD_MISSING: { topic: 'SAILING', instant: false },
  ARRIVAL_SOON: { topic: 'SAILING', instant: false },
  ARRIVAL_MISSING: { topic: 'SAILING', instant: false },
  ADVISE_NOT_SENT: { topic: 'DOCUMENTS', instant: false },
  BL_NOT_ISSUED: { topic: 'DOCUMENTS', instant: false },
  RATES_ENDING: { topic: 'RATES', instant: false },
  RATES_ENDED: { topic: 'RATES', instant: false },
  READY_TO_INVOICE: { topic: 'INVOICING', instant: false },
  TA_DA_WAITING: { topic: 'TA_DA', instant: false },
  // Something happened: pushed at once.
  VESSEL_DECIDED: { topic: 'CUSTOMERS_AGENTS', instant: true },
  BL_DRAFT_SUBMITTED: { topic: 'CUSTOMERS_AGENTS', instant: true },
  AGENT_QUOTE: { topic: 'CUSTOMERS_AGENTS', instant: true },
  INQUIRY_ASSIGNED: { topic: 'INQUIRIES', instant: true },
  TA_DA_SUBMITTED: { topic: 'TA_DA', instant: true },
  TA_DA_DECIDED: { topic: 'TA_DA', instant: true },
  EMAIL_FAILED: { topic: 'EMAIL', instant: true },
} as const satisfies Record<string, { topic: NotificationTopic; instant: boolean }>;
export type NotificationKind = keyof typeof NOTIFICATION_KINDS;

/**
 * The combined 9:00 push used until 2026-12-20, when each reminder became its
 * own push. No longer made; kept so the bell still leaves out the old rows.
 */
export const MORNING_SUMMARY_KIND = 'MORNING_SUMMARY';

/** When the morning's reminders go out, in the workspace's own time zone. */
export const REMINDER_HOUR = 9;

export interface NotificationDto {
  id: string;
  kind: string;
  topic: string;
  title: string;
  body: string;
  /** A path inside the app. */
  url: string;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationListDto {
  rows: NotificationDto[];
  unread: number;
  /** More, older ones: pass the last id as `before`. */
  hasMore: boolean;
}

export const notificationListQuerySchema = z.object({
  before: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  unread: z.enum(['true', 'false']).optional(),
});
export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;

/** What the browser's PushManager hands over, plus a label for the settings screen. */
export const pushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .url('The browser sent no push address.')
    .max(2000)
    .refine((v) => v.startsWith('https://'), 'The push address must be https.'),
  keys: z.object({
    p256dh: z.string().min(1).max(200),
    auth: z.string().min(1).max(100),
  }),
  deviceLabel: z.string().trim().max(100).optional(),
});
export type PushSubscribeInput = z.infer<typeof pushSubscribeSchema>;

export const pushUnsubscribeSchema = z.object({ endpoint: z.string().max(2000) });

export const notificationPreferenceSchema = z.object({
  topic: z.enum(NOTIFICATION_TOPICS),
  enabled: z.boolean(),
});
export type NotificationPreferenceInput = z.infer<typeof notificationPreferenceSchema>;

export interface PushDeviceDto {
  id: string;
  label: string | null;
  createdAt: string;
  lastSuccessAt: string | null;
}

/** The settings screen: each group on or off, and push on this server. */
export interface NotificationSettingsDto {
  topics: { topic: NotificationTopic; label: string; description: string; enabled: boolean }[];
  push: {
    /** False when the server has no push keys: the bell still works. */
    configured: boolean;
    /** The VAPID public key a browser subscribes with. */
    publicKey: string | null;
    devices: PushDeviceDto[];
  };
}
