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
 *   - navigation        → network first, cached scope root as the SPA fallback
 *   - shell assets      → network first, cached copy offline
 *   - photo thumbs/avatars → cache first (immutable URLs), capped
 *   - every other /api/ → untouched; the data layer has its own local store
 *
 * API JSON is never stored here. That keeps auth, vault and mutation responses
 * out of Cache Storage.
 *
 * All cache keys and URLs derive from `self.registration.scope`, so the same
 * worker runs at `/` next to the Node bridge and under `/<repo>/` on GitHub
 * Pages.
 */

const SCOPE = new URL(self.registration.scope);
const BASE_PATH = SCOPE.pathname;
const SHELL_CACHE = 'orbit-shell-v2';
const MEDIA_CACHE = 'orbit-media-v1';
const SIGNAL_CACHE = 'orbit-signals-v1';

/** Resolve a path relative to the worker's scope as an absolute URL. */
function scopeUrl(relative = '') {
  return new URL(String(relative).replace(/^\/+/, ''), SCOPE).href;
}

/** Path inside the worker scope, without a leading slash, or null. */
function relativePath(pathname) {
  if (pathname === BASE_PATH) return '';
  if (!pathname.startsWith(BASE_PATH)) return null;
  return pathname.slice(BASE_PATH.length).replace(/^\/+/, '');
}

const CORE_REL = [
  '',
  'styles.css',
  'elements.css',
  'manifest.webmanifest',
  'icon.svg',
  'icons.svg',
  'icon-light-32x32.png',
  'icon-dark-32x32.png',
  'apple-icon.png',
  'orbit-wallpaper.png',
  'cursors/arrow.png',
  'cursors/pointer.png',
  'cursors/text.png',
  'cursors/not-allowed.png',
  'client/main.js',
  'client/os-shell.js',
  'textures/earth-day.jpg',
  'textures/earth-night.jpg',
  'textures/earth-clouds.png',
  'textures/earth-water.jpg',
];

const SHELL_FILES = new Set(CORE_REL);
const SHELL_PREFIXES = ['client/', 'textures/', 'vendor/', 'media/', 'wallpapers/', 'cursors/'];

function isShellAsset(pathname) {
  const rel = relativePath(pathname);
  if (rel === null) return false;
  return SHELL_FILES.has(rel) || SHELL_PREFIXES.some(prefix => rel.startsWith(prefix));
}

function apiPath(pathname) {
  const rel = relativePath(pathname);
  if (rel === null) return null;
  return rel.startsWith('api/') || rel === 'api' ? rel : null;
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
    const excess = keys.length - 180;
    for (let index = 0; index < excess; index += 1) await cache.delete(keys[index]);
  } catch {
    // Pruning is advisory; a full cache still works.
  }
}

async function fetchIntoSelf(absoluteUrl) {
  const response = await fetch(new Request(absoluteUrl, { cache: 'no-cache' }));
  if (!response.ok || response.type !== 'basic') return;
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(absoluteUrl, response);
}

async function warm(urls) {
  const origin = self.location.origin;
  const allowed = [];
  const seen = new Set();
  for (const value of Array.isArray(urls) ? urls.slice(0, 500) : []) {
    let url;
    try {
      url = new URL(value, SCOPE);
    } catch {
      continue;
    }
    if (url.origin !== origin) continue;
    if (relevantToScope(url.pathname) === false) continue;
    const rel = relativePath(url.pathname);
    if (rel === null) continue;
    if (rel.startsWith('api/')) continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    allowed.push(url.href);
  }
  await Promise.all(
    allowed.map(url =>
      fetchIntoSelf(url).catch(() => {
        // One missing module should not abort the rest of the shell.
      }),
    ),
  );
}

function relevantToScope(pathname) {
  return pathname === BASE_PATH || pathname.startsWith(BASE_PATH);
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.all(
        CORE_REL.map(async rel => {
          const url = scopeUrl(rel);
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
      const keep = new Set([SHELL_CACHE, MEDIA_CACHE, SIGNAL_CACHE]);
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

/* ---------------------------------------------------- doorbell (Web Push) */

/*
 * A push is a call or message: the payload is signed JSON that
 * the page verifies with its contact list. Store it first, then alert, so a
 * ring that arrives while the app is closed survives until it opens.
 */
async function storeSignal(signal) {
  const cache = await caches.open(SIGNAL_CACHE);
  const key = scopeUrl(`__orbit_signal__/${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await cache.put(key, new Response(JSON.stringify(signal), {
    headers: { 'content-type': 'application/json' },
  }));
  return key;
}

async function announce(signal, key) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) client.postMessage({ type: 'orbit-signal', signal, key });
}

self.addEventListener('push', event => {
  event.waitUntil(
    (async () => {
      let signal = null;
      let data = null;
      try {
        data = event.data;
        signal = data ? data.json() : null;
      } catch {
        signal = null;
      }
      if (!signal || typeof signal !== 'object') {
        // Tell an open page that a push arrived but carried no usable JSON, so
        // the transport can be diagnosed without inventing a notification.
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({
            type: 'orbit-push-empty',
            hasData: Boolean(data),
            bytes: data?.byteLength ?? 0,
          });
        }
        return;
      }
      const key = await storeSignal(signal);
      await announce(signal, key);
      const isCall = signal.type === 'offer';
      const icon = scopeUrl('icon.svg');
      await self.registration.showNotification(isCall ? 'Incoming Orbit call' : 'Orbit signal', {
        body: isCall ? 'Tap to open the call in People' : `New ${signal.type || 'signal'} in People`,
        tag: `orbit-${signal.callId || 'signal'}`,
        renotify: true,
        icon,
        badge: icon,
        data: { callId: signal.callId || null },
      });
    })(),
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = clients.find(client => new URL(client.url).origin === self.location.origin && client.url.startsWith(SCOPE.href));
      if (existing) {
        await existing.focus();
        existing.postMessage({ type: 'orbit-open-call' });
        return;
      }
      await self.clients.openWindow(new URL('?call=1', SCOPE).href);
    })(),
  );
});

/* ------------------------------------------------------- local site drafts */

/*
 * The Files -> Site editor stores source drafts in the browser's
 * `orbit-browser` IndexedDB (`site_files`) and flips `draftsActive` on the
 * `site-config` kv row. While active, this worker serves those drafts for
 * same-origin shell assets and navigations so the site can update itself
 * without a build or deploy. `?site=base` turns drafts off and `?site=draft`
 * turns them on again, which makes a broken draft recoverable from the URL.
 */
const SITE_DB_NAME = 'orbit-browser';
const SITE_CONFIG_KEY = 'site-config';
let siteDbPromise = null;

function openSiteDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (siteDbPromise) return siteDbPromise;
  siteDbPromise = new Promise(resolve => {
    let request;
    try {
      request = indexedDB.open(SITE_DB_NAME);
    } catch {
      resolve(null);
      return;
    }
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // The page is upgrading the database.
        }
        siteDbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      siteDbPromise = null;
      resolve(null);
    };
    request.onblocked = () => {
      siteDbPromise = null;
      resolve(null);
    };
  });
  return siteDbPromise;
}

function idbReq(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

async function readSiteConfig() {
  const db = await openSiteDb();
  if (!db || !db.objectStoreNames.contains('kv')) return null;
  try {
    const row = await idbReq(db.transaction('kv', 'readonly').objectStore('kv').get(SITE_CONFIG_KEY));
    return row?.value ?? null;
  } catch {
    return null;
  }
}

async function readSiteFile(rel) {
  const db = await openSiteDb();
  if (!db || !db.objectStoreNames.contains('site_files')) return null;
  try {
    return await idbReq(
      db.transaction('site_files', 'readonly').objectStore('site_files').get(rel),
    );
  } catch {
    return null;
  }
}

async function setSiteDraftsActive(enabled) {
  const db = await openSiteDb();
  if (!db || !db.objectStoreNames.contains('kv')) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      const store = tx.objectStore('kv');
      const request = store.get(SITE_CONFIG_KEY);
      request.onsuccess = () => {
        const row = request.result;
        if (!row) return;
        const value = {
          ...(row.value && typeof row.value === 'object' ? row.value : {}),
          draftsActive: Boolean(enabled),
          updatedAt: new Date().toISOString(),
        };
        store.put({ ...row, value, updatedAt: value.updatedAt });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    // Missing/upgrading database: no draft toggle is needed yet.
  }
}

function siteMimeType(rel) {
  const lower = String(rel || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.json' || ext === '.map') return 'application/json; charset=utf-8';
  if (ext === '.webmanifest') return 'application/manifest+json; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml; charset=utf-8';
  if (ext === '.xml') return 'application/xml; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

async function draftSiteResponse(rel) {
  if (!rel) return null;
  const config = await readSiteConfig();
  if (!config?.draftsActive) return null;
  const file = await readSiteFile(rel);
  if (!file || file.deleted || file.status === 'deleted' || typeof file.content !== 'string') {
    return null;
  }
  return new Response(file.content, {
    status: 200,
    headers: {
      'content-type': siteMimeType(rel),
      'cache-control': 'no-store',
    },
  });
}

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
    const fallback = scopeUrl('');
    event.respondWith(
      (async () => {
        const rel = relativePath(url.pathname);
        const siteFlag = url.searchParams.get('site');
        if (siteFlag === 'base' || siteFlag === 'draft') {
          await setSiteDraftsActive(siteFlag === 'draft');
        }
        if (siteFlag !== 'base') {
          const draft = await draftSiteResponse(rel ? rel : 'index.html');
          if (draft) return draft;
        }
        return await networkFirst(request, { timeout: 4000, fallback }).catch(
          () =>
            new Response(
              '<!doctype html><meta charset="utf-8"><title>Orbit OS offline</title><body style="font:16px system-ui;background:#090d0f;color:#e6efec;padding:2rem"><h1>Orbit OS is offline</h1><p>Open the shell once while online so it can cache its own modules.</p>',
              { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } },
            ),
        );
      })(),
    );
    return;
  }

  const rel = relativePath(url.pathname);
  if (rel === null) return;

  if (rel.startsWith('api/media/photo-thumb/')) {
    if (url.searchParams.get('size') === 'full') return;
    event.respondWith(cacheFirst(request));
    return;
  }

  if (rel.startsWith('api/media/avatar/')) {
    event.respondWith(cacheFirst(request));
    return;
  }

  if (apiPath(url.pathname)) return;

  if (isShellAsset(url.pathname)) {
    event.respondWith(
      (async () => {
        const draft = await draftSiteResponse(rel);
        if (draft) return draft;
        return networkFirst(request).catch(() => Response.error());
      })(),
    );
  }
});
