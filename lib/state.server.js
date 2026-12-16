import { COLLECTIONS, ensureSchema } from './mongo.server.js';
import { appendEvent } from './events.mjs';

/**
 * Small key/value state is a projection of `state.set` events in the single
 * event log. The projection lives in `os_state` (same collection existing UI
 * data already uses), so existing values are preserved and new writes are
 * always appended to the log first.
 */

const KEY_RE = /^[a-z0-9][a-z0-9._:-]{0,120}$/i;

function validateKey(key) {
  const value = String(key || '');
  if (!KEY_RE.test(value)) throw new Error('Invalid state key');
  return value;
}

let migrating = null;

export function migrateLegacyState() {
  // Migration is a once-per-process startup step. Later callers (state reads)
  // join the completed-cache path without scanning the collection again.
  if (migrating) return Promise.resolve(0);
  migrating = (async () => {
    const db = await ensureSchema();
    const rows = await db
      .collection(COLLECTIONS.osState)
      .find({ eventId: { $exists: false } })
      .toArray();
    for (const row of rows) {
      const updatedAt = row.updatedAt instanceof Date
        ? row.updatedAt
        : row.updatedAt ? new Date(row.updatedAt) : new Date();
      const stamp = Number.isNaN(updatedAt.getTime()) ? 0 : updatedAt.getTime();
      await appendEvent({
        type: 'state.set',
        source: 'migration:os_state',
        subject: `state:${row._id}`,
        idempotencyKey: `legacy:os_state:${row._id}:${stamp}`,
        at: updatedAt,
        payload: { key: row._id, value: row.value ?? null },
      });
    }
    return rows.length;
  })().catch(error => {
    migrating = null;
    throw error;
  });
  return migrating;
}

export async function getState(key) {
  const id = validateKey(key);
  await migrateLegacyState();
  const db = await ensureSchema();
  const doc = await db.collection(COLLECTIONS.osState).findOne({ _id: id });
  return doc
    ? {
        key: doc._id,
        value: doc.value ?? null,
        updatedAt: doc.updatedAt?.toISOString?.() ?? null,
        eventId: doc.eventId ? String(doc.eventId) : null,
      }
    : null;
}

export async function listState(prefix = '') {
  await migrateLegacyState();
  const db = await ensureSchema();
  const q = prefix
    ? { _id: { $regex: `^${String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }
    : {};
  const rows = await db.collection(COLLECTIONS.osState).find(q).sort({ _id: 1 }).limit(1000).toArray();
  const state = {};
  const updatedAt = {};
  for (const row of rows) {
    state[row._id] = row.value ?? null;
    updatedAt[row._id] = row.updatedAt?.toISOString?.() ?? null;
  }
  return { state, updatedAt };
}

export async function setState(key, value, options = {}) {
  const id = validateKey(key);
  const event = await appendEvent({
    type: 'state.set',
    source: options.source || 'system',
    subject: `state:${id}`,
    idempotencyKey: options.idempotencyKey,
    correlationId: options.correlationId,
    at: options.at,
    payload: { key: id, value: value ?? null },
  });
  return {
    key: id,
    value: event.payload.value ?? null,
    updatedAt: event.at,
    eventId: event.id,
    source: event.source,
  };
}

export async function deleteState(key, options = {}) {
  const id = validateKey(key);
  const event = await appendEvent({
    type: 'state.deleted',
    source: options.source || 'system',
    subject: `state:${id}`,
    idempotencyKey: options.idempotencyKey,
    payload: { key: id },
  });
  return { key: id, deleted: true, deletedAt: event.at, eventId: event.id };
}
