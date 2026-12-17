'use client';

import type { Route } from 'next';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { NOTIFICATION_EVENT, SW_URL } from '@/lib/push-client';

/**
 * The browser's "Install app" offer, kept for the Notifications screen's
 * Install button (Chrome and Edge only; Safari has no such offer).
 */
export interface InstallOffer {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let installOffer: InstallOffer | null = null;
const listeners = new Set<() => void>();

export function getInstallOffer(): InstallOffer | null {
  return installOffer;
}

export function onInstallOfferChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setInstallOffer(offer: InstallOffer | null): void {
  installOffer = offer;
  listeners.forEach((l) => l());
}

/**
 * Registers the service worker (public/sw.js) once the page has loaded, keeps
 * the install offer, and acts on what the worker says: a push arrived (the
 * bell refreshes), or a notification was tapped while the app was open (go to
 * its screen here rather than in a new window).
 */
export function ServiceWorker() {
  const router = useRouter();

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const register = () => {
      void navigator.serviceWorker.register(SW_URL, { scope: '/', updateViaCache: 'none' }).catch(() => undefined);
    };
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });

    const onMessage = (event: MessageEvent<{ type?: string; url?: string }>) => {
      if (event.data?.type === 'ff:notification') window.dispatchEvent(new Event(NOTIFICATION_EVENT));
      const url = event.data?.url;
      if (event.data?.type === 'ff:open' && typeof url === 'string' && url.startsWith('/') && !url.startsWith('//')) {
        window.dispatchEvent(new Event(NOTIFICATION_EVENT));
        // A path the API wrote (lib/notify-events.ts, lib/reminders.ts).
        router.push(url as Route);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('load', register);
      navigator.serviceWorker.removeEventListener('message', onMessage);
    };
  }, [router]);

  useEffect(() => {
    const onOffer = (event: Event) => {
      event.preventDefault();
      setInstallOffer(event as unknown as InstallOffer);
    };
    const onInstalled = () => setInstallOffer(null);
    window.addEventListener('beforeinstallprompt', onOffer);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onOffer);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  return null;
}
