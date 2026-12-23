// The offline shell and push. Nothing from /api goes in this cache: lib/offline.ts keeps the little that may be read offline.
const CACHE = 'lp-shell-1';
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/theme.js', '/icon.svg'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
// Every release names its files anew, so the oldest go once there are more than two releases' worth.
async function keepAsset(request, response) {
  const cache = await caches.open(CACHE);
  await cache.put(request, response);
  const assets = (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith('/assets/'));
  await Promise.all(assets.slice(0, Math.max(0, assets.length - 120)).map((r) => cache.delete(r)));
}
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (request.mode === 'navigate' && !/^\/(api|oauth|mcp)\b/.test(url.pathname)) {
    event.respondWith(fetch(request).then((response) => {
      // Only the app's own page: /health and a missing file are answers too.
      if (response.ok && response.headers.get('content-type')?.startsWith('text/html')) { const copy = response.clone(); event.waitUntil(caches.open(CACHE).then((c) => c.put('/', copy))); }
      return response;
    }).catch(() => caches.match('/')));
  } else if (url.pathname.startsWith('/assets/')) {
    // Their names change with their contents, so a kept one is never stale.
    event.respondWith(caches.match(request).then((hit) => hit ?? fetch(request).then((response) => {
      if (response.ok) { const copy = response.clone(); event.waitUntil(keepAsset(request, copy)); }
      return response;
    })));
  }
});
// The message is a declarative one (server/src/services/push.ts): Safari shows it without asking here.
self.addEventListener('push', (event) => {
  const { app_badge: unread, notification: n } = event.data.json();
  event.waitUntil(Promise.all([
    self.registration.showNotification(n.title, { body: n.body, tag: n.tag, icon: '/icon-192.png', badge: '/badge-96.png', data: { link: n.navigate } }),
    self.navigator.setAppBadge?.(Number(unread)).catch(() => undefined),
  ]));
});
// A window that is already open goes there itself (web/src/app.tsx): loading it anew would lose what is half typed.
async function open(link) {
  const app = (await self.clients.matchAll({ type: 'window' })).find((c) => !/^\/(api|oauth|mcp)\b/.test(new URL(c.url).pathname));
  if (!app) return self.clients.openWindow(link);
  app.postMessage({ open: link });
  return app.focus();
}
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = new URL(event.notification.data?.link || '/', location.origin);
  if (link.origin === location.origin) event.waitUntil(open(link.href));
});
