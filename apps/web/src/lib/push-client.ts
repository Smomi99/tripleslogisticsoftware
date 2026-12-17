/**
 * The browser side of push (owner request, 2026-12-17): what this device can
 * do, and turning push on or off for it. The API keeps the subscription
 * (POST /notifications/push/subscribe); the service worker shows the pushes
 * (public/sw.js).
 */

export const SW_URL = '/sw.js';

/** The window event the bell listens to: a push arrived, refresh the count. */
export const NOTIFICATION_EVENT = 'ff:notification';

export type PushSupport =
  /** Push works here. */
  | 'supported'
  /** An iPhone or iPad in Safari: push needs the app installed to the Home Screen first. */
  | 'ios-needs-install'
  /** This browser cannot push at all. */
  | 'unsupported';

export function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  // iPadOS reports itself as a Mac; a touch screen gives it away.
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/** Running as the installed app rather than in a browser tab. */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return iosStandalone || window.matchMedia('(display-mode: standalone)').matches;
}

export function pushSupport(): PushSupport {
  if (typeof window === 'undefined') return 'unsupported';
  const capable = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (isIos() && !isStandalone()) return 'ios-needs-install';
  return capable ? 'supported' : 'unsupported';
}

/** The VAPID public key, URL-safe base64, as the bytes PushManager wants. */
function keyBytes(base64: string): Uint8Array<ArrayBuffer> {
  const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration('/');
  return existing ?? navigator.serviceWorker.register(SW_URL, { scope: '/', updateViaCache: 'none' });
}

/** This device's current subscription, if push is on here. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== 'supported') return null;
  const reg = await registration();
  return reg === null ? null : reg.pushManager.getSubscription();
}

/** A label for the device list: "Chrome on Android", "Safari on iPhone". */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'Browser';
  const system = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Mac OS X/.test(ua)
            ? 'Mac'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'this device';
  return `${browser} on ${system}${isStandalone() ? ' (app)' : ''}`;
}

export interface SubscriptionBody {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel: string;
}

/**
 * Asks the person's permission (the browser's own prompt) and subscribes this
 * device. Returns what the API stores, or why it could not.
 */
export async function subscribeThisDevice(
  publicKey: string,
): Promise<{ ok: true; body: SubscriptionBody } | { ok: false; reason: 'denied' | 'unsupported' }> {
  if (pushSupport() !== 'supported') return { ok: false, reason: 'unsupported' };
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return { ok: false, reason: 'denied' };
  const reg = await registration();
  if (reg === null) return { ok: false, reason: 'unsupported' };
  await navigator.serviceWorker.ready;
  const subscription =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (json.endpoint === undefined || p256dh === undefined || auth === undefined) return { ok: false, reason: 'unsupported' };
  return { ok: true, body: { endpoint: json.endpoint, keys: { p256dh, auth }, deviceLabel: deviceLabel() } };
}

/** Stops push on this device and says which address the API should forget. */
export async function unsubscribeThisDevice(): Promise<string | null> {
  const subscription = await currentSubscription().catch(() => null);
  if (subscription === null) return null;
  const endpoint = subscription.endpoint;
  await subscription.unsubscribe().catch(() => false);
  return endpoint;
}
