import type { MetadataRoute } from 'next';

/**
 * The installed app (owner request, 2026-12-17). Installing puts the ERP on a
 * phone's home screen or a computer's dock in its own window, and on an iPhone
 * it is what allows push at all (iOS 16.4+ pushes only to an installed app).
 *
 * The icon is the sidebar's brand mark; the colours are §12's tokens — the
 * splash in --paper, the title bar in --hull.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Freight Forwarding ERP',
    short_name: 'FF ERP',
    description: 'Freight forwarding and logistics operations platform',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#F5F7FB',
    theme_color: '#10243A',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
