/**
 * Read-only inspection helpers for the browser databases shown in Settings.
 *
 * The UI never mutates records from the explorer; it only enumerates the two
 * IndexedDB databases the shell owns (`orbit-browser` and `orbit-local`) and
 * reads their object stores through the same connections the runtime uses.
 */
import { STORES, browserDbAvailable, openBrowserDb } from './browser-db.js';
import {
  OUTBOX_STORE,
  PAGE_STORE,
  STATE_STORE,
  localMirrorAvailable,
  openLocalMirror,
} from './local-db.js';

const requestResult = request =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });

const DATABASES = [
  {
    id: 'browser',
    label: 'orbit-browser',
    detail: 'Static shell data: kv, documents, events, files, services, site source',
    available: browserDbAvailable,
    open: openBrowserDb,
    stores: Object.values(STORES),
  },
  {
    id: 'local',
    label: 'orbit-local',
    detail: 'State cache, outbox and cached pages',
    available: localMirrorAvailable,
    open: openLocalMirror,
    stores: [STATE_STORE, OUTBOX_STORE, PAGE_STORE],
  },
];

export const IDB_DATABASES = DATABASES.map(({ id, label, detail }) => ({ id, label, detail }));
export const IDB_RECORD_LIMIT = 250;

async function describeStore(db, name) {
  const tx = db.transaction(name, 'readonly');
  const store = tx.objectStore(name);
  const count = Number((await requestResult(store.count())) ?? 0);
  return {
    name,
    count,
    keyPath: store.keyPath,
    autoIncrement: Boolean(store.autoIncrement),
  };
}

export async function listIdbDatabases() {
  const out = [];
  for (const source of DATABASES) {
    let available = false;
    let version = null;
    let stores = [];
    let error = '';
    if (!source.available()) {
      out.push({ id: source.id, label: source.label, detail: source.detail, available, version, stores, error: 'IndexedDB is unavailable in this browser.' });
      continue;
    }
    try {
      const db = await source.open();
      if (!db) throw new Error('IndexedDB could not be opened.');
      available = true;
      version = Number(db.version ?? null);
      const names = Array.from(db.objectStoreNames);
      const ordered = [
        ...source.stores.filter(name => names.includes(name)),
        ...names.filter(name => !source.stores.includes(name)),
      ];
      stores = await Promise.all(ordered.map(name => describeStore(db, name)));
    } catch (cause) {
      error = cause?.message || 'Could not read this database.';
    }
    out.push({
      id: source.id,
      label: source.label,
      detail: source.detail,
      available,
      version,
      stores,
      error,
    });
  }
  return out;
}

export function idbRecordKey(row, keyPath) {
  if (keyPath && typeof keyPath === 'string' && row && typeof row === 'object') {
    return String(row[keyPath] ?? '');
  }
  if (Array.isArray(keyPath) && row && typeof row === 'object') {
    return keyPath.map(part => String(row[part] ?? '')).join(' · ');
  }
  if (row && typeof row === 'object') {
    return String(row.id ?? row.key ?? row.url ?? row.path ?? '');
  }
  return String(row ?? '');
}

export function formatIdbRecord(row, maxLength = 0) {
  let text;
  try {
    text = JSON.stringify(row, (key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
      2,
    );
  } catch {
    text = String(row);
  }
  if (text === undefined) text = String(row);
  return maxLength > 0 && text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

export async function readIdbRecords(databaseId, storeName, { limit = IDB_RECORD_LIMIT } = {}) {
  const source = DATABASES.find(item => item.id === databaseId);
  if (!source) throw new Error(`Unknown database: ${databaseId}`);
  if (!source.available()) throw new Error('IndexedDB is unavailable in this browser.');
  const db = await source.open();
  if (!db) throw new Error('IndexedDB could not be opened.');
  if (!Array.from(db.objectStoreNames).includes(storeName)) {
    throw new Error(`Store not found: ${storeName}`);
  }
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const keyPath = store.keyPath;
  const autoIncrement = Boolean(store.autoIncrement);
  const rows = (await requestResult(store.getAll())) ?? [];
  const sorted = [...rows].sort((left, right) =>
    idbRecordKey(right, keyPath).localeCompare(idbRecordKey(left, keyPath), undefined, { numeric: true }),
  );
  const normalizedLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || IDB_RECORD_LIMIT));
  return {
    database: databaseId,
    store: storeName,
    keyPath,
    autoIncrement,
    total: sorted.length,
    rows: sorted.slice(0, normalizedLimit),
    truncated: sorted.length > normalizedLimit,
  };
}
