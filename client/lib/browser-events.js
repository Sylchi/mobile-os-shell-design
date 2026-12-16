/**
 * Append-only browser event log.
 *
 * This is the browser-owned counterpart of `db.events`: events are inserted
 * with a monotonically increasing numeric id and never updated. State writes,
 * commands and logs all append here, and the shell subscribes in-process
 * instead of opening an SSE connection. Other tabs receive the same event over
 * a BroadcastChannel.
 *
 * Commands keep the server's fire-and-forget shape: `requestBrowserCommand`
 * appends `command.requested` with a correlationId; a local worker or service
 * worker later appends `command.completed` / `command.failed`.
 */
import { STORES, dbAdd, dbGet, dbGetAll, dbPut, mutate } from './browser-db.js';

const MAX_TYPE = 160;
const MAX_NAME = 160;
const MAX_SUBJECT = 300;
const COMMAND_TYPES = ['command.requested', 'command.completed', 'command.failed'];

const eventListeners = new Set();
const dataListeners = new Set();

let channel = null;
if (typeof BroadcastChannel === 'function') {
  try {
    channel = new BroadcastChannel('orbit-events');
    channel.unref?.();
    channel.addEventListener('message', message => {
      const payload = message.data;
      if (payload?.kind === 'event' && payload.event) deliverEvent(payload.event);
      if (payload?.kind === 'data' && payload.change) deliverData(payload.change);
    });
  } catch {
    channel = null;
  }
}

function text(value, max) {
  if (value === undefined || value === null) return undefined;
  const clean = String(value).trim();
  return clean ? clean.slice(0, max) : undefined;
}

function asIso(value, fallback) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && value) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return fallback;
}

function publicEvent(row) {
  if (!row) return null;
  const out = {
    id: String(row.id),
    type: String(row.type ?? 'unknown'),
    source: row.source ?? 'system',
    at: row.at ?? null,
    recordedAt: row.recordedAt ?? null,
    schemaVersion: row.schemaVersion ?? 1,
    payload: row.payload ?? {},
  };
  if (row.subject != null) out.subject = row.subject;
  if (row.correlationId != null) out.correlationId = row.correlationId;
  if (row.causationId != null) out.causationId = row.causationId;
  if (row.idempotencyKey != null) out.idempotencyKey = row.idempotencyKey;
  return out;
}

function deliverEvent(event) {
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch {
      // One broken listener must not stop the rest of the shell.
    }
  }
}

function deliverData(change) {
  for (const listener of [...dataListeners]) {
    try {
      listener(change);
    } catch {
      // Ignore listener failures.
    }
  }
}

/** Subscribe to newly appended events from this tab and other tabs. */
export function subscribeBrowserEvents(listener) {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

/** Subscribe to local data-collection notifications (`{collection, operation, id}`). */
export function subscribeBrowserData(listener) {
  dataListeners.add(listener);
  return () => dataListeners.delete(listener);
}

/** Announce a local document write so open views refresh and other tabs follow. */
export function notifyBrowserData(collection, operation = 'update', id = '') {
  const change = {
    collection: String(collection),
    operation,
    id: String(id ?? ''),
    service: null,
    at: new Date().toISOString(),
  };
  deliverData(change);
  try {
    channel?.postMessage({ kind: 'data', change });
  } catch {
    // BroadcastChannel is best-effort.
  }
}

export async function appendBrowserEvent(input = {}) {
  const type = text(input.type, MAX_TYPE);
  if (!type) throw new Error('An event type is required');
  const now = new Date().toISOString();
  const source = text(input.source, MAX_NAME) || 'system';
  const doc = {
    type,
    source,
    at: asIso(input.at, now),
    recordedAt: now,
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

  const outcome = await mutate('events', async () => {
    if (idempotencyKey) {
      const pointer = await dbGet(STORES.kv, `idem/${source}/${idempotencyKey}`);
      if (pointer?.value !== undefined) {
        const existing = await dbGet(STORES.events, Number(pointer.value));
        if (existing) return { event: publicEvent(existing), duplicate: true };
      }
    }
    const saved = await dbAdd(STORES.events, doc);
    if (idempotencyKey) {
      await dbPut(STORES.kv, {
        key: `idem/${source}/${idempotencyKey}`,
        value: saved.id,
        updatedAt: now,
      });
    }
    return { event: publicEvent(saved), duplicate: false };
  });

  if (!outcome.duplicate) {
    deliverEvent(outcome.event);
    try {
      channel?.postMessage({ kind: 'event', event: outcome.event });
    } catch {
      // Cross-tab fan-out is optional.
    }
  }
  return outcome.event;
}

export async function getBrowserEvent(id) {
  const numeric = Number(id);
  if (!Number.isInteger(numeric) || numeric <= 0) return null;
  return publicEvent(await dbGet(STORES.events, numeric));
}

export async function listBrowserEvents(options = {}) {
  const limit = Math.max(1, Math.min(500, Math.round(Number(options.limit ?? 100) || 100)));
  let after = null;
  if (options.after !== undefined && options.after !== null && options.after !== '') {
    const numeric = Number(options.after);
    if (!Number.isInteger(numeric) || numeric < 0) throw new Error('Invalid event cursor');
    after = numeric;
  }
  const rows = (await dbGetAll(STORES.events)).sort((a, b) => Number(a.id) - Number(b.id));
  const matches = row => {
    if (options.type && row.type !== String(options.type)) return false;
    if (options.subject && row.subject !== String(options.subject)) return false;
    if (options.source && row.source !== String(options.source)) return false;
    if (options.correlationId && row.correlationId !== String(options.correlationId)) return false;
    if (after !== null && Number(row.id) <= after) return false;
    return true;
  };
  const filtered = rows.filter(matches);
  const page = after !== null ? filtered.slice(0, limit) : filtered.slice(-limit);
  return page.map(publicEvent);
}

export async function logBrowser(level, message, data = {}, source = 'os') {
  const event = await appendBrowserEvent({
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

export async function recentBrowserLogs({ limit = 100, level, source } = {}) {
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  const rows = (await dbGetAll(STORES.events)).sort((a, b) => Number(a.id) - Number(b.id));
  return rows
    .filter(row => row.type === 'log.appended')
    .filter(row => !level || row.payload?.level === String(level))
    .filter(row => !source || row.source === String(source))
    .slice(-max)
    .map(row => ({
      id: String(row.id),
      at: row.at ?? null,
      recordedAt: row.recordedAt ?? null,
      level: row.payload?.level || 'info',
      source: row.source || null,
      msg: row.payload?.message ?? '',
      data: row.payload?.data ?? {},
    }));
}

/* --------------------------------------------------------------- commands */

function serializeCommandEvent(event) {
  const payload = event.payload ?? {};
  const status =
    event.type === 'command.completed'
      ? 'done'
      : event.type === 'command.failed'
        ? 'failed'
        : 'requested';
  return {
    id: event.id,
    eventId: event.id,
    correlationId: event.correlationId ?? null,
    type: event.type,
    action: payload.action ?? null,
    value: payload.value ?? null,
    status,
    result: payload.result ?? null,
    error: payload.error ?? null,
    at: event.at,
    recordedAt: event.recordedAt,
    source: event.source,
  };
}

export async function requestBrowserCommand(action, value = null, options = {}) {
  const name = text(action, MAX_NAME);
  if (!name) throw new Error('An action is required');
  const correlationId =
    text(options.correlationId, 160) ||
    (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const event = await appendBrowserEvent({
    type: 'command.requested',
    source: options.source || 'api',
    subject: `command:${correlationId}`,
    correlationId,
    idempotencyKey: options.idempotencyKey,
    at: options.at,
    payload: { action: name, value: value ?? null },
  });
  return serializeCommandEvent(event);
}

export async function completeBrowserCommand(correlationId, options = {}) {
  const id = text(correlationId, 160);
  if (!id) throw new Error('A correlationId is required');
  const failed = Boolean(options.error);
  const event = await appendBrowserEvent({
    type: failed ? 'command.failed' : 'command.completed',
    source: options.source || 'worker',
    subject: `command:${id}`,
    correlationId: id,
    causationId: options.causationId,
    idempotencyKey: options.idempotencyKey,
    payload: {
      action: text(options.action, MAX_NAME),
      result: options.result ?? null,
      ...(failed ? { error: options.error } : {}),
    },
  });
  return serializeCommandEvent(event);
}

export async function getBrowserCommand(correlationId) {
  const id = text(correlationId, 160);
  if (!id) return null;
  const events = await listBrowserEvents({ correlationId: id, limit: 500 });
  if (!events.length) return null;
  const request = events.find(event => event.type === 'command.requested') ?? events[0];
  const results = events.filter(
    event => event.type === 'command.completed' || event.type === 'command.failed',
  );
  const last = results[results.length - 1] ?? null;
  return {
    correlationId: id,
    status: last ? (last.type === 'command.completed' ? 'done' : 'failed') : 'requested',
    request: serializeCommandEvent(request),
    result: last ? serializeCommandEvent(last) : null,
    events: events.map(serializeCommandEvent),
  };
}

export async function listBrowserCommands(limit = 20) {
  const safe = Math.max(1, Math.min(200, Math.round(Number(limit) || 20)));
  const rows = (await dbGetAll(STORES.events))
    .filter(row => COMMAND_TYPES.includes(row.type))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const byCorrelation = new Map();
  for (const row of rows) {
    const event = publicEvent(row);
    const id = event.correlationId || event.id;
    if (!byCorrelation.has(id)) byCorrelation.set(id, []);
    byCorrelation.get(id).push(event);
  }
  const out = [];
  for (const [id, events] of byCorrelation) {
    const request = events.find(event => event.type === 'command.requested') ?? events[0];
    const results = events.filter(event => event.type !== 'command.requested');
    const last = results[results.length - 1] ?? null;
    out.push({
      correlationId: id,
      status: last ? (last.type === 'command.completed' ? 'done' : 'failed') : 'requested',
      request: {
        id: request.id,
        correlationId: id,
        action: request.payload?.action ?? null,
        value: request.payload?.value ?? null,
        status: 'requested',
        at: request.at ?? null,
      },
      result: last
        ? {
            id: last.id,
            correlationId: id,
            type: last.type,
            status: last.type === 'command.completed' ? 'done' : 'failed',
            result: last.payload?.result ?? null,
            error: last.payload?.error ?? null,
            at: last.at ?? null,
          }
        : null,
    });
  }
  return out.reverse().slice(0, safe);
}
