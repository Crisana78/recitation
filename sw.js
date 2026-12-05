// Service worker : sert tout depuis le cache (mode hors ligne).
// Les fichiers sont téléchargés dans le cache par l'installateur de l'app (voir js/app.js).
// - assets.json : réseau d'abord (pour détecter une nouvelle version), cache en secours
// - tout le reste : cache d'abord

const NETWORK_FIRST = ['assets.json'];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (NETWORK_FIRST.some((n) => url.pathname.endsWith(n))) {
    event.respondWith(networkFirst(req));
    return;
  }
  event.respondWith(cacheFirst(req));
});

async function cacheFirst(req) {
  const hit = await caches.match(req, { ignoreSearch: true });
  if (hit) return hit;
  if (req.mode === 'navigate') {
    const shell = (await caches.match('./index.html', { ignoreSearch: true })) || (await caches.match('./', { ignoreSearch: true }));
    if (shell) return shell;
  }
  return fetch(req);
}

async function networkFirst(req) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    const res = await fetch(req, { cache: 'no-store', signal: ctl.signal });
    clearTimeout(t);
    return res;
  } catch (e) {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw e;
  }
}
