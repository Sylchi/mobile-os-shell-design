import { COLLECTIONS, ObjectId, ensureSchema } from './mongo.server.js';
import { appendEvent, listEvents } from './events.mjs';

/**
 * Fire-and-forget commands over the event log.
 *
 * A producer appends command.requested with a correlationId and returns
 * immediately. Consumers append command.completed / command.failed with the
 * same correlationId. Nobody waits or polls in a loop.
 */

const COMMAND_TYPES = ['command.requested', 'command.completed', 'command.failed'];

function text(value, max = 120) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s ? s.slice(0, max) : undefined;
}

function serializeCommandEvent(event) {
  const payload = event.payload ?? {};
  const status =
    event.type === 'command.completed' ? 'done' :
    event.type === 'command.failed' ? 'failed' :
    'requested';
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

export async function requestCommand(action, value = null, options = {}) {
  const name = text(action);
  if (!name) throw new Error('An action is required');
  const correlationId = text(options.correlationId, 160) || new ObjectId().toHexString();
  const event = await appendEvent({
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

export async function completeCommand(correlationId, options = {}) {
  const id = text(correlationId, 160);
  if (!id) throw new Error('A correlationId is required');
  const failed = Boolean(options.error);
  const event = await appendEvent({
    type: failed ? 'command.failed' : 'command.completed',
    source: options.source || 'worker',
    subject: `command:${id}`,
    correlationId: id,
    causationId: options.causationId,
    idempotencyKey: options.idempotencyKey,
    payload: {
      action: text(options.action),
      result: options.result ?? null,
      ...(failed ? { error: options.error } : {}),
    },
  });
  return serializeCommandEvent(event);
}

export async function getCommand(correlationId) {
  const id = text(correlationId, 160);
  if (!id) return null;
  const events = await listEvents({ correlationId: id, limit: 500 });
  if (!events.length) return null;
  const request = events.find(e => e.type === 'command.requested') ?? events[0];
  const results = events.filter(e => e.type === 'command.completed' || e.type === 'command.failed');
  const last = results[results.length - 1] ?? null;
  return {
    correlationId: id,
    status: last ? (last.type === 'command.completed' ? 'done' : 'failed') : 'requested',
    request: serializeCommandEvent(request),
    result: last ? serializeCommandEvent(last) : null,
    events: events.map(serializeCommandEvent),
  };
}

export async function listCommands(limit = 20) {
  const db = await ensureSchema();
  const safe = Math.max(1, Math.min(200, Math.round(Number(limit) || 20)));
  const rows = await db
    .collection(COLLECTIONS.events)
    .find({ type: { $in: COMMAND_TYPES } })
    .sort({ _id: -1 })
    .limit(safe * 4)
    .toArray();
  const byCorrelation = new Map();
  for (const row of rows) {
    const id = row.correlationId || String(row._id);
    if (!byCorrelation.has(id)) byCorrelation.set(id, []);
    byCorrelation.get(id).push(row);
  }
  const out = [];
  for (const [id, docs] of byCorrelation) {
    docs.sort((a, b) => String(a._id).localeCompare(String(b._id)));
    const request = docs.find(d => d.type === 'command.requested') ?? docs[0];
    const results = docs.filter(d => d.type !== 'command.requested');
    const last = results[results.length - 1] ?? null;
    out.push({
      correlationId: id,
      status: last ? (last.type === 'command.completed' ? 'done' : 'failed') : 'requested',
      request: {
        id: String(request._id),
        correlationId: id,
        action: request.payload?.action ?? null,
        value: request.payload?.value ?? null,
        status: 'requested',
        at: request.at?.toISOString?.() ?? null,
      },
      result: last ? {
        id: String(last._id),
        correlationId: id,
        type: last.type,
        status: last.type === 'command.completed' ? 'done' : 'failed',
        result: last.payload?.result ?? null,
        error: last.payload?.error ?? null,
        at: last.at?.toISOString?.() ?? null,
      } : null,
    });
  }
  return out.slice(0, safe);
}

export { serializeCommandEvent };
