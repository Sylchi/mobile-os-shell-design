/**
 * Browser-local backing for MongoDB.
 *
 * MongoDB stays the source of truth; IndexedDB is the fast, durable copy the
 * shell can boot from. Reads hydrate from `state` first and then refresh from
 * Mongo. Writes land in `state` and `outbox` in one transaction, so a reload
 * keeps the change even when the bridge is unreachable; `outbox` is replayed
 * to `/api/state/:key` when the network returns.
 *
 * Nothing here knows about HTTP or UI. `store.js` owns the sync loop,
 * `apps/local-mirror.js` renders the status, and `read-cache.js` stores the
 * last successful JSON page for offline list/detail reads.
 */

const DB_NAME = 'orbit-local';
const DB_VERSION = 2;
export const STATE_STORE = 'state';
export const OUTBOX_STORE = 'outbox';
export const PAGE_STORE = 'pages';

const MAX_PAGE_ENTRIES = 240;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

let ready = null;

export function localMirrorAvailable() {
  return typeof indexedDB !== 'undefined';
}

/** One shared connection. `versionchange` closes it so another tab can upgrade. */
export function openLocalMirror() {
  if (!localMirrorAvailable()) return Promise.resolve(null);
  if (!ready) {
    ready = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STATE_STORE)) {
          db.createObjectStore(STATE_STORE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          db.createObjectStore(OUTBOX_STORE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(PAGE_STORE)) {
          db.createObjectStore(PAGE_STORE, { keyPath: 'url' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB could not be opened.'));
      request.onblocked = () => reject(new Error('IndexedDB upgrade is blocked by another tab.'));
    }).catch(error => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

function readStore(name, key) {
  return openLocalMirror().then(db => {
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readonly');
      const request = tx.objectStore(name).get(key);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed.'));
    });
  });
}

function readAll(name) {
  return openLocalMirror().then(db => {
    if (!db) return [];
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readonly');
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result ?? []);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed.'));
    });
  });
}

/** Run `work` inside one transaction and resolve when it commits. */
async function transact(names, mode, work) {
  const db = await openLocalMirror();
  if (!db) return false;
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(names, mode);
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    tx.oncomplete = () => finish(resolve);
    tx.onerror = () => finish(reject, tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => finish(reject, tx.error ?? new Error('IndexedDB transaction aborted.'));
    try {
      work(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // The transaction may already have aborted itself.
      }
      finish(reject, error);
    }
  });
  return true;
}

/** Latest local copy: `{ key, value, updatedAt, queuedAt, cachedAt }`. */
export function readCachedState(key) {
  return readStore(STATE_STORE, key);
}

/** Store a value without queueing it for Mongo (hydration from the server). */
export async function cacheState(key, value, { updatedAt = null, queuedAt = null } = {}) {
  const now = Date.now();
  return transact(STATE_STORE, 'readwrite', tx => {
    tx.objectStore(STATE_STORE).put({ key, value, updatedAt, queuedAt, cachedAt: now });
  });
}

/**
 * Write through to both stores. The last value per key wins: the outbox is a
 * coalescing map, not an append-only log, so slider drags do not queue fifty
 * HTTP requests.
 */
export async function queueStateWrite(key, value, queuedAt = Date.now()) {
  if (!localMirrorAvailable()) return false;
  return transact([STATE_STORE, OUTBOX_STORE], 'readwrite', tx => {
    const now = Date.now();
    tx.objectStore(STATE_STORE).put({ key, value, updatedAt: null, queuedAt, cachedAt: now });
    tx.objectStore(OUTBOX_STORE).put({ key, value, queuedAt, attempts: 0, lastError: null });
  });
}

export function readOutboxEntry(key) {
  return readStore(OUTBOX_STORE, key);
}

export async function listOutbox() {
  const rows = await readAll(OUTBOX_STORE);
  return rows.sort((a, b) => a.queuedAt - b.queuedAt);
}

export async function countOutbox() {
  const db = await openLocalMirror();
  if (!db) return 0;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OUTBOX_STORE, 'readonly');
    const request = tx.objectStore(OUTBOX_STORE).count();
    request.onsuccess = () => resolve(Number(request.result ?? 0));
    request.onerror = () => reject(request.error ?? new Error('IndexedDB count failed.'));
  });
}

/**
 * A successful PUT clears the entry only if no newer write arrived while the
 * request was in flight. The state row keeps the queued value so a reload
 * still paints what the user chose.
 */
export async function settleOutbox(key, queuedAt, saved) {
  const now = Date.now();
  return transact([STATE_STORE, OUTBOX_STORE], 'readwrite', tx => {
    const outbox = tx.objectStore(OUTBOX_STORE);
    const request = outbox.get(key);
    request.onsuccess = () => {
      const entry = request.result;
      if (!entry || entry.queuedAt !== queuedAt) return;
      outbox.delete(key);
      tx.objectStore(STATE_STORE).put({
        key,
        value: entry.value,
        updatedAt: saved?.updatedAt ?? null,
        queuedAt: null,
        cachedAt: now,
      });
    };
  });
}

export async function failOutbox(key, queuedAt, message) {
  return transact(OUTBOX_STORE, 'readwrite', tx => {
    const outbox = tx.objectStore(OUTBOX_STORE);
    const request = outbox.get(key);
    request.onsuccess = () => {
      const entry = request.result;
      if (!entry || entry.queuedAt !== queuedAt) return;
      entry.attempts = Number(entry.attempts ?? 0) + 1;
      entry.lastError = String(message ?? 'Sync failed').slice(0, 240);
      outbox.put(entry);
    };
  });
}

/* ------------------------------------------------------------ read cache */

function jsonBytes(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return 0;
  }
}

let pruning = null;

/**
 * Keep the page cache inside a small budget. Responses are only a fallback for
 * an unreachable bridge, so dropping the oldest page is always safe.
 */
function prunePages() {
  if (pruning) return pruning;
  pruning = transact(PAGE_STORE, 'readwrite', tx => {
    const store = tx.objectStore(PAGE_STORE);
    const request = store.getAll();
    request.onsuccess = () => {
      const rows = request.result ?? [];
      let count = rows.length;
      let bytes = rows.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0);
      if (count <= MAX_PAGE_ENTRIES && bytes <= MAX_PAGE_BYTES) return;
      rows.sort((a, b) => Number(a.cachedAt ?? 0) - Number(b.cachedAt ?? 0));
      for (const row of rows) {
        if (count <= MAX_PAGE_ENTRIES && bytes <= MAX_PAGE_BYTES) break;
        store.delete(row.url);
        count -= 1;
        bytes -= Number(row.bytes ?? 0);
      }
    };
  })
    .catch(() => {})
    .finally(() => {
      pruning = null;
    });
  return pruning;
}

/** Latest successful JSON page for `url`, or `null` when missing/expired. */
export async function readCachedPage(url, { maxAge = null } = {}) {
  const record = await readStore(PAGE_STORE, url);
  if (!record) return null;
  if (maxAge && Date.now() - Number(record.cachedAt ?? 0) > maxAge) return null;
  return { data: record.data, cachedAt: record.cachedAt ?? null, bytes: record.bytes ?? 0 };
}

/** Store a JSON response for offline reads. */
export async function cachePage(url, data) {
  const bytes = jsonBytes(data);
  const stored = await transact(PAGE_STORE, 'readwrite', tx => {
    tx.objectStore(PAGE_STORE).put({ url, data, cachedAt: Date.now(), bytes });
  });
  if (stored) void prunePages();
  return stored;
}

export async function pageCacheStats() {
  const rows = await readAll(PAGE_STORE);
  return {
    pages: rows.length,
    pageBytes: rows.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0),
  };
}

export async function clearPageCache() {
  return transact(PAGE_STORE, 'readwrite', tx => {
    tx.objectStore(PAGE_STORE).clear();
  });
}

export async function localMirrorStats() {
  const db = await openLocalMirror();
  if (!db) return null;
  const count = name =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readonly');
      const request = tx.objectStore(name).count();
      request.onsuccess = () => resolve(Number(request.result ?? 0));
      request.onerror = () => reject(request.error ?? new Error('IndexedDB count failed.'));
    });
  const [state, outbox, pages] = await Promise.all([
    count(STATE_STORE),
    count(OUTBOX_STORE),
    pageCacheStats().catch(() => ({ pages: 0, pageBytes: 0 })),
  ]);
  let bytes = null;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const estimate = await navigator.storage.estimate();
      bytes = Number(estimate.usage ?? 0);
    } catch {
      // Usage is advisory; the counts still work.
    }
  }
  return { state, outbox, pages: pages.pages, pageBytes: pages.pageBytes, bytes };
}

/** Drop every cached value, queued write and cached page for this origin. */
export async function clearLocalMirror() {
  return transact([STATE_STORE, OUTBOX_STORE, PAGE_STORE], 'readwrite', tx => {
    tx.objectStore(STATE_STORE).clear();
    tx.objectStore(OUTBOX_STORE).clear();
    tx.objectStore(PAGE_STORE).clear();
  });
}
