/*
 * The service worker (owner request, 2026-12-17). It does three things and
 * nothing else:
 *
 *   1. shows a push the API sent (lib/push.ts on the API: title, body, url, tag);
 *   2. opens the screen a tapped notification points at, in the app if it is
 *      already open;
 *   3. shows a small "you're offline" page when a screen cannot load.
 *
 * It caches no business data and no API response: a stale rate or booking
 * served from a cache is worse than no page. Only offline.html is kept.
 */

const OFFLINE_CACHE = 'ff-offline-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload' })))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== OFFLINE_CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_URL)));
});

/** Only a path inside this app is ever opened. */
function safePath(url) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') ? url : '/notifications';
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Freight Forwarding ERP', body: event.data ? event.data.text() : '' };
  }
  const title = typeof data.title === 'string' && data.title !== '' ? data.title : 'Freight Forwarding ERP';
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, {
        body: typeof data.body === 'string' ? data.body : '',
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-96.png',
        tag: typeof data.tag === 'string' ? data.tag : undefined,
        data: { url: safePath(data.url) },
      }),
      // An open app refreshes its bell at once.
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then((windows) => windows.forEach((client) => client.postMessage({ type: 'ff:notification' }))),
    ]),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = safePath(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open) {
        open.postMessage({ type: 'ff:open', url: path });
        return open.focus();
      }
      return self.clients.openWindow(path);
    }),
  );
});
