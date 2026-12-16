import { atom } from 'nanostores';
import { getOsStateRecord, putOsState } from './data-client.js';
import {
  cacheState,
  clearLocalMirror,
  countOutbox,
  failOutbox,
  listOutbox,
  localMirrorAvailable,
  queueStateWrite,
  readCachedState,
  settleOutbox,
} from './local-db.js';
import { isStaticMode } from './runtime.js';

const unreachableMessage = () =>
  isStaticMode() ? 'Browser storage is unreachable; writes stay queued.' : 'MongoDB is unreachable; writes stay queued.';

/**
 * A nanostores atom backed by MongoDB and a local IndexedDB mirror.
 *
 * The loop is:
 *
 *   IndexedDB (paint + queue) → HTTP → MongoDB → HTTP → IndexedDB (confirm)
 *
 * Reads paint the cached value immediately, then refresh from Mongo. Writes
 * update IndexedDB in the same tick, so a reload or a dead bridge cannot lose
 * a toggle; the outbox replays them when the server is reachable. MongoDB
 * stays authoritative: a value without a queued write is replaced by the
 * server copy on the next refresh.
 *
 * The atom is created once per key, so every element that imports it sees the
 * same value. Writes are debounced because toggles and sliders change faster
 * than a round trip.
 */
const atoms = new Map();
const SAVE_DELAY = 220;

/** Sync state for the Storage panel. */
export const localMirror = atom({
  available: localMirrorAvailable(),
  pending: 0,
  status: 'idle', // idle | syncing | synced | pending | offline | error
  error: '',
  lastSyncAt: null,
});

const syncers = new Set();
let lastQueuedAt = 0;

/**
 * A wall-clock timestamp is not unique enough: a rapid second edit in the
 * same millisecond would overwrite the outbox row with an identical
 * `queuedAt`, and a flush already in flight could settle the newer value
 * against the older request. Keep the value monotonic per page.
 */
function nextQueuedAt() {
  lastQueuedAt = Math.max(Date.now(), lastQueuedAt + 1);
  return lastQueuedAt;
}

const TAB =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

let channel = null;
if (typeof BroadcastChannel === 'function') {
  channel = new BroadcastChannel('orbit-state');
  channel.addEventListener('message', event => {
    const message = event.data;
    if (!message || message.tab === TAB) return;
    for (const notify of syncers) notify(message);
  });
}

function publish(message) {
  channel?.postMessage({ ...message, tab: TAB });
}

function setMirror(patch) {
  localMirror.set({ ...localMirror.get(), ...patch });
}

function sameValue(left, right) {
  if (left === right) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

async function refreshPending() {
  if (!localMirrorAvailable()) {
    setMirror({ available: false, pending: 0 });
    return 0;
  }
  try {
    const pending = await countOutbox();
    setMirror({ available: true, pending });
    return pending;
  } catch {
    setMirror({ available: false });
    return 0;
  }
}

let flushing = null;

/**
 * Replay queued state writes once. A failure leaves entries in IndexedDB and
 * stops the batch; the next online/visibility event or write flushes again.
 * There is deliberately no background retry timer.
 */
export function flushStateWrites() {
  if (flushing) return flushing;
  flushing = (async () => {
    if (!localMirrorAvailable()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setMirror({ status: 'offline', error: 'This browser is offline.' });
      return;
    }

    let entries;
    try {
      entries = await listOutbox();
    } catch {
      setMirror({ status: 'error', error: 'The local mirror could not be read.' });
      return;
    }
    if (entries.length === 0) {
      setMirror({ status: 'idle', error: '' });
      return;
    }

    setMirror({ status: 'syncing', error: '' });
    let failure = null;
    for (const entry of entries) {
      try {
        const saved = await putOsState(entry.key, entry.value);
        await settleOutbox(entry.key, entry.queuedAt, saved);
        for (const notify of syncers) {
          notify({ kind: 'flushed', key: entry.key, queuedAt: entry.queuedAt });
        }
        publish({
          kind: 'flush',
          key: entry.key,
          value: entry.value,
          updatedAt: saved?.updatedAt ?? null,
          queuedAt: entry.queuedAt,
        });
      } catch (error) {
        failure = error;
        try {
          await failOutbox(entry.key, entry.queuedAt, error?.message);
        } catch {
          // The in-memory status below still reports the failure.
        }
      }
    }

    const pending = await refreshPending();
    if (failure) {
      setMirror({
        status: 'offline',
        error: failure?.message || unreachableMessage(),
      });
      return;
    }
    if (pending > 0) {
      setMirror({ status: 'pending' });
      return;
    }
    setMirror({ status: 'synced', lastSyncAt: new Date().toISOString() });
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

export function mongoAtom(key, initial) {
  const existing = atoms.get(key);
  if (existing) return existing;

  const store = atom(initial);
  atoms.set(key, store);

  let applying = false;
  let last = initial;
  let timer = null;
  let revision = 0;
  let dirty = false;
  let pendingSince = 0;

  const apply = value => {
    applying = true;
    last = value;
    store.set(value);
    applying = false;
  };

  const notify = message => {
    if (!message || message.key !== key) return;
    if (message.kind === 'flushed') {
      if (message.queuedAt >= pendingSince) dirty = false;
      return;
    }
    if (message.kind !== 'write' && message.kind !== 'flush' && message.kind !== 'remote') return;
    // An unsynced local choice wins over a peer or a server refresh.
    if (dirty) return;
    if (message.value !== undefined && !sameValue(message.value, store.get())) apply(message.value);
  };
  syncers.add(notify);

  store.subscribe(value => {
    if (applying || value === last) return;
    last = value;
    revision += 1;
    const queuedAt = nextQueuedAt();
    pendingSince = queuedAt;
    dirty = true;

    if (localMirrorAvailable()) {
      queueStateWrite(key, value, queuedAt)
        .then(queued => {
          if (!queued) throw new Error('IndexedDB is unavailable.');
          return refreshPending();
        })
        .catch(() => {
          // IndexedDB can be denied by the browser; keep the network path alive.
          setMirror({ available: false, status: 'error', error: 'The local mirror could not store this change.' });
          putOsState(key, value)
            .then(saved => {
              dirty = false;
              setMirror({ status: 'synced', lastSyncAt: saved?.updatedAt ?? new Date().toISOString(), error: '' });
            })
            .catch(error =>
              setMirror({
                status: 'offline',
                error: error?.message ?? (isStaticMode() ? 'Browser storage is unreachable.' : 'MongoDB is unreachable.'),
              }),
            );
        });
    } else {
      putOsState(key, value)
        .then(saved => {
          dirty = false;
          setMirror({ status: 'synced', lastSyncAt: saved?.updatedAt ?? new Date().toISOString(), error: '' });
        })
        .catch(error =>
          setMirror({
            status: 'offline',
            error: error?.message ?? (isStaticMode() ? 'Browser storage is unreachable.' : 'MongoDB is unreachable.'),
          }),
        );
    }

    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (localMirrorAvailable()) void flushStateWrites();
    }, SAVE_DELAY);
  });

  (async () => {
    const startedAt = revision;
    let cached = null;
    try {
      cached = await readCachedState(key);
    } catch {
      // The default stays on screen when IndexedDB is not readable.
    }
    if (cached && cached.value !== undefined && revision === startedAt) {
      if (cached.queuedAt) {
        dirty = true;
        pendingSince = cached.queuedAt;
      }
      if (!sameValue(cached.value, store.get())) apply(cached.value);
    }
    if (cached?.queuedAt) {
      void refreshPending();
      void flushStateWrites();
      // The queued value is the user's newest choice. Let the flush settle it
      // instead of racing a GET that may still return the older server copy.
      return;
    }

    if (revision !== startedAt) return;
    let remote = null;
    try {
      remote = await getOsStateRecord(key);
    } catch {
      remote = null;
    }
    if (!remote || (remote.value === null && !remote.updatedAt)) return;
    if (dirty || revision !== startedAt) return;

    if (!sameValue(remote.value, store.get())) {
      apply(remote.value);
      publish({ kind: 'remote', key, value: remote.value, updatedAt: remote.updatedAt });
    }
    try {
      await cacheState(key, remote.value, { updatedAt: remote.updatedAt });
    } catch {
      // The in-memory value is already correct; a failed cache write is not fatal.
    }
  })();

  return store;
}

/** Delete every cached value and queued write. Unsynced changes are dropped. */
export async function forgetLocalMirror() {
  await clearLocalMirror();
  await refreshPending();
  setMirror({ status: 'idle', error: '', lastSyncAt: null });
}

/** Read an atom without subscribing. */
export function value(store) {
  return store.get();
}

/** Update a list-like atom immutably. */
export function update(store, fn) {
  store.set(fn(store.get()));
}

if (typeof window !== 'undefined') {
  const kick = () => {
    void flushStateWrites();
  };
  window.addEventListener('online', kick);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void flushStateWrites();
  });
  setTimeout(() => {
    void refreshPending().then(pending => {
      if (pending > 0) void flushStateWrites();
    });
  }, 0);
}
