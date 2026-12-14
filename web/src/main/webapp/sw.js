const CACHE_NAME = 'shpd-web-4.0.3-v5';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Cloud Save & Live Spectate APIs must always bypass Service Worker cache
  if (url.pathname.includes('/api/cloud') || url.pathname.includes('/api/live') || url.pathname.includes('/ws/live') || url.pathname.endsWith('.php')) return;

  // On localhost/127.0.0.1 use network-first so dev rebuilds are always fresh
  const isLocalDev = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (isLocalDev) {
    event.respondWith(
      fetch(req).catch(() => caches.match(req))
    );
    return;
  }

  // In production: cache-first for heavy immutable assets/wasm/app.js, network-first for HTML & small glue scripts
  const isGlueScript =
    url.pathname.endsWith('/cloud-sync.js') ||
    url.pathname.endsWith('/live-spectate.js');
  const isAssetOrCode =
    !isGlueScript && (
      url.pathname.includes('/assets/') ||
      url.pathname.includes('/scripts/') ||
      url.pathname.endsWith('.wasm') ||
      url.pathname.endsWith('.js') ||
      url.pathname.endsWith('.png')
    );

  if (isAssetOrCode) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((resp) => {
            if (resp && resp.status === 200 && resp.type === 'basic') {
              cache.put(req, resp.clone());
            }
            return resp;
          });
        })
      )
    );
  } else {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.status === 200 && resp.type === 'basic') {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return resp;
        })
        .catch(() => caches.match(req))
    );
  }
});
