/**
 * Orbit OS app-shell cache.
 *
 * The shell is hand-written ESM with no build step, so there is no generated
 * asset manifest. Instead the page reports the modules, styles and fonts it
 * actually fetched (`performance.getEntriesByType('resource')`) once the worker
 * is active, and the worker stores them. The small core list below covers the
 * navigation and entry points before that warm pass arrives.
 *
 * Strategy:
 *   - navigation        → network first, cached `/` as the SPA fallback
 *   - shell assets      → network first, cached copy offline
 *   - icon sprite       → network first, cached copy offline
 *   - photo thumbs/avatars → cache first (immutable URLs), capped
 *   - every other /api/ → untouched; the data layer has its own IndexedDB cache
 *
 * API JSON is never stored here. That keeps auth, vault and mutation responses
 * out of Cache Storage.
 */

const SHELL_CACHE = 'orbit-shell-v1';
const MEDIA_CACHE = 'orbit-media-v1';
const MAX_MEDIA_ENTRIES = 180;

const CORE = [
  '/',
  '/styles.css',
  '/elements.css',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-light-32x32.png',
  '/icon-dark-32x32.png',
  '/apple-icon.png',
  '/orbit-wallpaper.png',
  '/client/main.js',
  '/client/os-shell.js',
];

const SHELL_FILES = new Set(CORE);
const SHELL_PREFIXES = ['/client/', '/vendor/', '/media/', '/wallpapers/'];

function isShellAsset(pathname) {
  return SHELL_FILES.has(pathname) || SHELL_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

async function fetchWithTimeout(request, timeout = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function networkFirst(request, { timeout = 3000, fallback = '' } = {}) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);
  try {
    const response = await fetchWithTimeout(request, timeout);
    if (response && response.ok && response.type === 'basic') {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (error) {
    if (cached) return cached;
    if (fallback) {
      const shell = await cache.match(fallback);
      if (shell) return shell;
    }
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    await cache.put(request, response.clone());
    void pruneMedia(cache);
  }
  return response;
}

async function pruneMedia(cache) {
  try {
    const keys = await cache.keys();
    const excess = keys.length - MAX_MEDIA_ENTRIES;
    for (let index = 0; index < excess; index += 1) await cache.delete(keys[index]);
  } catch {
    // Pruning is advisory; a full cache still works.
  }
}

async function fetchIntoSelf(url) {
  const response = await fetch(new Request(url, { cache: 'no-cache' }));
  if (!response.ok || response.type !== 'basic') return;
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(url, response);
}

async function warm(urls) {
  const origin = self.location.origin;
  const allowed = [];
  const seen = new Set();
  for (const value of Array.isArray(urls) ? urls.slice(0, 500) : []) {
    let url;
    try {
      url = new URL(value, origin);
    } catch {
      continue;
    }
    if (url.origin !== origin) continue;
    if (url.pathname.startsWith('/api/') && url.pathname !== '/api/icons.svg') continue;
    const key = `${url.pathname}${url.search}`;
    if (seen.has(key)) continue;
    seen.add(key);
    allowed.push(key);
  }
  await Promise.all(
    allowed.map(key =>
      fetchIntoSelf(key).catch(() => {
        // One missing module should not abort the rest of the shell.
      }),
    ),
  );
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.all(
        CORE.map(async url => {
          try {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (response.ok) await cache.put(url, response);
          } catch {
            // The shell can still install with the assets that do resolve.
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, MEDIA_CACHE]);
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(name => name.startsWith('orbit-') && !keep.has(name))
          .map(name => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', event => {
  const message = event.data ?? {};
  if (message.type === 'warm') {
    event.waitUntil(warm(message.urls));
  } else if (message.type === 'skip-waiting') {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      networkFirst(request, { timeout: 4000, fallback: '/' }).catch(
        () =>
          new Response(
            '<!doctype html><meta charset="utf-8"><title>Orbit OS offline</title><body style="font:16px system-ui;background:#090d0f;color:#e6efec;padding:2rem"><h1>Orbit OS is offline</h1><p>Open the shell once with the bridge reachable so it can cache its own modules.</p>',
            { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
          ),
      ),
    );
    return;
  }

  if (url.pathname === '/api/icons.svg') {
    event.respondWith(networkFirst(request).catch(() => Response.error()));
    return;
  }

  if (url.pathname.startsWith('/api/media/photo-thumb/')) {
    if (url.searchParams.get('size') === 'full') return;
    event.respondWith(cacheFirst(request));
    return;
  }

  if (url.pathname.startsWith('/api/media/avatar/')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  if (url.pathname.startsWith('/api/')) return;

  if (isShellAsset(url.pathname)) {
    event.respondWith(networkFirst(request).catch(() => Response.error()));
  }
});
