/**
 * Browser-owned database for the static shell.
 *
 * In the browser-first deployment IndexedDB is the source of truth: the
 * filesystem (`fs_nodes`/`fs_revisions`), the append-only event log, personal
 * collections (entities, messages, contacts, ...), key/value state and blobs.
 * The optional Node/Mongo process is a host bridge and import/export peer, not
 * a dependency for reading or writing local data.
 *
 * Structured clone handles the values the server would have stored as BSON
 * (plain objects, arrays, strings, numbers, booleans, null) and keeps dates as
 * ISO strings so exports stay JSON-shaped.
 *
 * If IndexedDB is unavailable (privacy mode, some tests) every helper falls
 * back to a process-local Map with the same API, so callers never branch.
 */

const DB_NAME = 'orbit-browser';
const DB_VERSION = 4;

export const STORES = {
  kv: 'kv',
  documents: 'documents',
  events: 'events',
  fsNodes: 'fs_nodes',
  fsRevisions: 'fs_revisions',
  services: 'services',
  siteFiles: 'site_files',
  siteReleases: 'site_releases',
  authCredentials: 'auth_credentials',
  authChallenges: 'auth_challenges',
  authSessions: 'auth_sessions',
  authPolicy: 'auth_policy',
  vault: 'vault',
  state: 'state_cache',
  outbox: 'outbox',
  pages: 'pages',
};

const AUTO_INCREMENT = new Set([STORES.events, STORES.fsRevisions]);
const KEY_PATHS = {
  [STORES.kv]: 'key',
  [STORES.documents]: 'key',
  [STORES.events]: 'id',
  [STORES.fsNodes]: 'path',
  [STORES.fsRevisions]: 'id',
  [STORES.services]: 'id',
  [STORES.siteFiles]: 'path',
  [STORES.siteReleases]: 'id',
  [STORES.authCredentials]: 'id',
  [STORES.authChallenges]: 'id',
  [STORES.authSessions]: 'id',
  [STORES.authPolicy]: 'id',
  [STORES.vault]: 'key',
  [STORES.state]: 'key',
  [STORES.outbox]: 'key',
  [STORES.pages]: 'url',
};

export function browserDbAvailable() {
  return typeof indexedDB !== 'undefined';
}

let ready = null;

/**
 * Open the shared database once. `versionchange` closes the handle so another
 * tab can upgrade, and a failed open is retried on the next call.
 */
export function openBrowserDb() {
  if (!browserDbAvailable()) return Promise.resolve(null);
  if (!ready) {
    ready = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORES.kv)) {
          db.createObjectStore(STORES.kv, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORES.documents)) {
          const store = db.createObjectStore(STORES.documents, { keyPath: 'key' });
          store.createIndex('collection', 'collection', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.events)) {
          db.createObjectStore(STORES.events, { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains(STORES.fsNodes)) {
          db.createObjectStore(STORES.fsNodes, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(STORES.fsRevisions)) {
          const store = db.createObjectStore(STORES.fsRevisions, { keyPath: 'id', autoIncrement: true });
          store.createIndex('path', 'path', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORES.services)) {
          db.createObjectStore(STORES.services, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.siteFiles)) {
          db.createObjectStore(STORES.siteFiles, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(STORES.siteReleases)) {
          db.createObjectStore(STORES.siteReleases, { keyPath: 'id' });
        }
        for (const name of [
          STORES.authCredentials,
          STORES.authChallenges,
          STORES.authSessions,
          STORES.authPolicy,
          STORES.vault,
          STORES.state,
          STORES.outbox,
          STORES.pages,
        ]) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, { keyPath: KEY_PATHS[name] });
          }
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB could not be opened.'));
      request.onblocked = () => reject(new Error('IndexedDB open is blocked by another tab.'));
    }).catch(error => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

/* --------------------------------------------------------- memory fallback */

const memory = new Map(Object.values(STORES).map(name => [name, new Map()]));
let memorySequence = 1;

function memoryGet(store, key) {
  const rows = memory.get(store);
  if (!rows) return null;
  return rows.get(key) ?? null;
}

function memoryAll(store) {
  return [...(memory.get(store)?.values() ?? [])];
}

function memoryPut(store, value) {
  const rows = memory.get(store);
  rows.set(value[KEY_PATHS[store]], value);
}

function memoryAdd(store, value) {
  const record = { ...value };
  if (record.id === undefined) record.id = memorySequence++;
  memoryPut(store, record);
  return record;
}

/* ----------------------------------------------------------------- helpers */

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

async function writeTransaction(store, operation) {
  const db = await openBrowserDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(store, 'readwrite');
    } catch (error) {
      reject(error);
      return;
    }
    let result = null;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
    try {
      const outcome = operation(tx.objectStore(store));
      if (outcome && typeof outcome.then === 'function') {
        outcome.then(value => {
          result = value;
        }, reject);
      }
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // The transaction may already be finished.
      }
      reject(error);
    }
  });
}

export async function dbGet(store, key) {
  const db = await openBrowserDb();
  if (!db) return memoryGet(store, key);
  return requestValue(db.transaction(store, 'readonly').objectStore(store).get(key));
}

export async function dbGetAll(store) {
  const db = await openBrowserDb();
  if (!db) return memoryAll(store);
  return (await requestValue(db.transaction(store, 'readonly').objectStore(store).getAll())) ?? [];
}

export async function dbPut(store, value) {
  if (!browserDbAvailable()) {
    memoryPut(store, value);
    return value;
  }
  await writeTransaction(store, objectStore => {
    objectStore.put(value);
  });
  return value;
}

/** Insert into an auto-increment store and return the row with its new id. */
export async function dbAdd(store, value) {
  const record = { ...value };
  if (!AUTO_INCREMENT.has(store)) return dbPut(store, record);
  if (!browserDbAvailable()) return memoryAdd(store, record);
  if (record.id === undefined) delete record.id;
  const db = await openBrowserDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(store, 'readwrite');
    } catch (error) {
      reject(error);
      return;
    }
    let assigned;
    const request = tx.objectStore(store).add(record);
    request.onsuccess = () => {
      assigned = request.result;
    };
    request.onerror = () => reject(request.error ?? new Error('IndexedDB add failed.'));
    tx.oncomplete = () => resolve({ ...record, id: assigned ?? record.id });
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

export async function dbDelete(store, key) {
  const db = await openBrowserDb();
  if (!db) {
    memory.get(store)?.delete(key);
    return true;
  }
  await writeTransaction(store, objectStore => {
    objectStore.delete(key);
  });
  return true;
}

export async function dbClear(store) {
  const db = await openBrowserDb();
  if (!db) {
    memory.get(store)?.clear();
    return true;
  }
  await writeTransaction(store, objectStore => {
    objectStore.clear();
  });
  return true;
}

export async function dbCount(store) {
  const db = await openBrowserDb();
  if (!db) return memory.get(store)?.size ?? 0;
  return Number(
    (await requestValue(db.transaction(store, 'readonly').objectStore(store).count())) ?? 0,
  );
}

/* ---------------------------------------------------------- mutation locks */

const locks = new Map();

/**
 * Serialize read-modify-write work per named resource inside this tab.
 * Each operation is its own IndexedDB transaction; the lock keeps two page
 * handlers from interleaving between a read and the following write.
 */
export function mutate(name, work) {
  const previous = locks.get(name) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  locks.set(
    name,
    next.catch(() => undefined),
  );
  return next;
}

/** Clear every browser-owned store. Used by tests and Settings -> Reset. */
export async function clearBrowserDb() {
  const db = await openBrowserDb();
  if (!db) {
    for (const rows of memory.values()) rows.clear();
    memorySequence = 1;
    return;
  }
  for (const store of Object.values(STORES)) await dbClear(store);
}
