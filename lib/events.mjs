import { COLLECTIONS, ObjectId, ensureSchema } from './mongo.server.js';
import { applyEventProjection } from './projections.mjs';

/**
 * The append-only event log.
 *
 * `at` is when the fact happened (producer supplied, normally now);
 * `recordedAt` is when the row was inserted into Mongo. `_id` is the
 * time-based record identity and replay cursor. Events are never updated or
 * deleted: corrections are new events.
 */

const MAX_TYPE = 160;
const MAX_NAME = 160;
const MAX_SUBJECT = 300;

function text(value, max) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s ? s.slice(0, max) : undefined;
}

function asDate(value, fallback) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  if (typeof value === 'string' && value) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return fallback;
}

export function serializeEvent(doc) {
  const out = {
    id: String(doc._id),
    type: String(doc.type ?? 'unknown'),
    source: doc.source ?? 'system',
    at: asDate(doc.at, null)?.toISOString?.() ?? null,
    recordedAt: asDate(doc.recordedAt, null)?.toISOString?.() ?? null,
    schemaVersion: doc.schemaVersion ?? 1,
    payload: doc.payload ?? {},
  };
  if (doc.subject != null) out.subject = doc.subject;
  if (doc.correlationId != null) out.correlationId = doc.correlationId;
  if (doc.causationId != null) out.causationId = doc.causationId;
  if (doc.idempotencyKey != null) out.idempotencyKey = doc.idempotencyKey;
  return out;
}

export async function appendEvent(input = {}) {
  const db = await ensureSchema();
  const type = text(input.type, MAX_TYPE);
  if (!type) throw new Error('An event type is required');
  const now = new Date();
  const recordedAt = now;
  const doc = {
    at: asDate(input.at, now),
    recordedAt,
    type,
    source: text(input.source, MAX_NAME) || 'system',
    schemaVersion: 1,
    payload: input.payload === undefined ? {} : input.payload,
  };
  const subject = text(input.subject, MAX_SUBJECT);
  if (subject) doc.subject = subject;
  const correlationId = text(input.correlationId, MAX_NAME);
  if (correlationId) doc.correlationId = correlationId;
  const causationId = text(input.causationId, MAX_NAME);
  if (causationId) doc.causationId = causationId;
  const idempotencyKey = text(input.idempotencyKey, MAX_NAME);
  if (idempotencyKey) doc.idempotencyKey = idempotencyKey;

  const events = db.collection(COLLECTIONS.events);
  try {
    const result = await events.insertOne(doc);
    doc._id = result.insertedId;
  } catch (error) {
    if (error?.code === 11000 && idempotencyKey) {
      const existing = await events.findOne({ source: doc.source, idempotencyKey });
      if (existing) {
        // Heal a projection that may have missed this event after a crash.
        await applyEventProjection(existing);
        return serializeEvent(existing);
      }
    }
    throw error;
  }
  await applyEventProjection(doc);
  return serializeEvent(doc);
}

// Backwards-compatible name for existing call sites that only need append.
export const emit = (type, payload = {}, meta = {}) =>
  appendEvent({
    type,
    payload,
    source: meta.source || meta.producer || 'system',
    subject: meta.subject,
    correlationId: meta.correlationId,
    causationId: meta.causationId,
    idempotencyKey: meta.idempotencyKey,
    at: meta.at,
  });

export async function getEvent(id) {
  if (!ObjectId.isValid(String(id || ''))) return null;
  const db = await ensureSchema();
  const doc = await db.collection(COLLECTIONS.events).findOne({ _id: new ObjectId(String(id)) });
  return doc ? serializeEvent(doc) : null;
}

/**
 * Replay/list events. With `after` this follows insertion order from the
 * cursor (no gaps even when events carry older occurrence timestamps).
 * Without `after`, returns the newest `limit` events in chronological order.
 */
export async function listEvents(options = {}) {
  const db = await ensureSchema();
  const limit = Math.max(1, Math.min(500, Math.round(Number(options.limit ?? 100) || 100)));
  const q = {};
  if (options.type) q.type = String(options.type);
  if (options.subject) q.subject = String(options.subject);
  if (options.source) q.source = String(options.source);
  if (options.correlationId) q.correlationId = String(options.correlationId);
  const events = db.collection(COLLECTIONS.events);

  if (options.after) {
    if (!ObjectId.isValid(String(options.after))) throw new Error('Invalid event cursor');
    q._id = { $gt: new ObjectId(String(options.after)) };
    const rows = await events.find(q).sort({ _id: 1 }).limit(limit).toArray();
    return rows.map(serializeEvent);
  }

  const rows = await events.find(q).sort({ _id: -1 }).limit(limit).toArray();
  return rows.reverse().map(serializeEvent);
}

// ---------------------------------------------------------------- logging

export async function log(level, message, data = {}, source = 'os') {
  const event = await appendEvent({
    type: 'log.appended',
    source,
    subject: `log:${source}`,
    payload: {
      level: String(level || 'info').slice(0, 16),
      message: String(message ?? '').slice(0, 8000),
      data: data === undefined ? {} : data,
    },
  });
  return {
    id: event.id,
    at: event.at,
    level: event.payload.level,
    source: event.source,
    msg: event.payload.message,
    data: event.payload.data,
  };
}

export async function recentLogs({ limit = 100, level, source } = {}) {
  const db = await ensureSchema();
  const q = { type: 'log.appended' };
  if (level) q['payload.level'] = String(level);
  if (source) q.source = String(source);
  const rows = await db
    .collection(COLLECTIONS.events)
    .find(q)
    .sort({ _id: -1 })
    .limit(Math.max(1, Math.min(500, Number(limit) || 100)))
    .toArray();
  return rows.reverse().map(doc => ({
    id: String(doc._id),
    at: doc.at?.toISOString?.() || null,
    recordedAt: doc.recordedAt?.toISOString?.() || null,
    level: doc.payload?.level || 'info',
    source: doc.source || null,
    msg: doc.payload?.message ?? '',
    data: doc.payload?.data ?? {},
  }));
}
