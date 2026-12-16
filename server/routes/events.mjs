import { sendJson, readJson, wantMethod } from '../http.mjs';
import { openEventStream } from '../sse.mjs';
import { COLLECTIONS, ObjectId, ensureSchema } from '../../lib/mongo.server.js';
import {
  appendEvent,
  getEvent,
  listEvents,
  recentLogs,
  serializeEvent,
} from '../../lib/events.mjs';
import {
  getCommand,
  listCommands,
  requestCommand,
  serializeCommandEvent,
} from '../../lib/commands.server.js';
import { getState, listState, setState } from '../../lib/state.server.js';
import { readLatestDeviceState } from '../../lib/device.server.js';
import { invalidateThreadCaches } from '../../lib/data/inbox.server.js';
import { invalidateStatsCache } from '../../lib/data/overview.server.js';
import { invalidatePhotoCountCache } from '../../lib/data/library.server.js';

const DATA_COLLECTIONS = [
  'google_items',
  'facebook_messages',
  'facebook_threads',
  'facebook_avatars',
  'secrets',
  'cookies',
  'os_outbox',
];
if (globalThis.process?.env?.WATCH_WIKI === '1') DATA_COLLECTIONS.push('wiki_articles');

const bad = (res, error, code = 'BAD_REQUEST') => sendJson(res, 400, { error, code });

export async function handleEvents(req, res, url) {
  try {
    if (req.method === 'GET') {
      const after = url.searchParams.get('after') || '';
      if (after && !ObjectId.isValid(after)) return bad(res, 'Invalid event cursor', 'BAD_CURSOR');
      const events = await listEvents({
        limit: Number(url.searchParams.get('limit') ?? 100),
        after,
        type: url.searchParams.get('type') || '',
        subject: url.searchParams.get('subject') || '',
        source: url.searchParams.get('source') || '',
        correlationId: url.searchParams.get('correlationId') || '',
      });
      sendJson(res, 200, { events });
      return;
    }
    if (!wantMethod(req, res, 'POST')) return;
    const body = await readJson(req).catch(() => null);
    if (!body || typeof body !== 'object') return bad(res, 'A JSON body is required');
    const type = typeof body.type === 'string' ? body.type.trim() : '';
    if (!type) return bad(res, 'An event type is required');
    if (body.payload !== undefined && (body.payload === null || typeof body.payload !== 'object')) {
      return bad(res, 'payload must be a JSON object or array');
    }
    const event = await appendEvent({
      type,
      payload: body.payload ?? {},
      source: body.source || 'api',
      subject: body.subject,
      at: body.at,
      correlationId: body.correlationId,
      causationId: body.causationId,
      idempotencyKey: body.idempotencyKey,
    });
    sendJson(res, 201, { event });
  } catch (error) {
    sendJson(res, 503, { error: 'The event log is unavailable', detail: String(error?.message || error) });
  }
}

export async function handleEventById(req, res, id) {
  if (!wantMethod(req, res, 'GET')) return;
  try {
    const event = await getEvent(id);
    if (!event) {
      sendJson(res, 404, { error: 'Event not found' });
      return;
    }
    sendJson(res, 200, { event });
  } catch (error) {
    sendJson(res, 503, { error: 'The event log is unavailable', detail: String(error?.message || error) });
  }
}

export async function handleEventStream(req, res, url) {
  if (!wantMethod(req, res, 'GET')) return;
  const requested = url.searchParams.get('after') || req.headers['last-event-id'] || '';
  if (requested && !ObjectId.isValid(String(requested))) {
    return bad(res, 'Invalid event cursor', 'BAD_CURSOR');
  }
  const after = requested ? String(requested) : '';
  const typeFilter = url.searchParams.get('type') || '';
  const subjectFilter = url.searchParams.get('subject') || '';

  let db;
  try {
    db = await ensureSchema();
  } catch {
    sendJson(res, 503, { error: 'MongoDB is unreachable' });
    return;
  }

  const stream = openEventStream(req, res, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
  });
  let closed = false;
  let heartbeat = null;
  let changeStream = null;
  let dataStream = null;
  const seen = new Set();

  const closeChangeStreams = () => {
    try { changeStream?.close?.().catch?.(() => undefined); } catch {}
    changeStream = null;
    try { dataStream?.close?.().catch?.(() => undefined); } catch {}
    dataStream = null;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    closeChangeStreams();
    stream.close();
  };

  stream.onClose(close);

  const matches = event => {
    if (typeFilter && event.type !== typeFilter) return false;
    if (subjectFilter && event.subject !== subjectFilter) return false;
    return true;
  };

  const emit = event => {
    if (closed || !matches(event) || seen.has(event.id)) return;
    seen.add(event.id);
    stream.write(`id: ${event.id}\nevent: event\ndata: ${JSON.stringify(event)}\n\n`);
  };

  // While replaying a cursor, live inserts are buffered so the client still
  // receives events in insertion order even though Mongo can push them first.
  let liveBuffer = after ? [] : null;
  const receiveLive = event => {
    if (liveBuffer) liveBuffer.push(event);
    else emit(event);
  };

  const write = (name, data) => {
    if (!closed) stream.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const device = await readLatestDeviceState().catch(() => null);
    write('hello', { now: new Date().toISOString(), device });

    changeStream = db
      .collection(COLLECTIONS.events)
      .watch([{ $match: { operationType: 'insert' } }]);

    void (async () => {
      try {
        for await (const change of changeStream) {
          if (closed) break;
          if (change.operationType === 'insert' && change.fullDocument) {
            receiveLive(serializeEvent(change.fullDocument));
          }
        }
      } catch {
        if (!closed) close();
      }
    })();

    dataStream = db.watch(
      [
        {
          $match: {
            'ns.coll': { $in: DATA_COLLECTIONS },
            operationType: { $in: ['insert', 'update', 'replace', 'delete'] },
          },
        },
      ],
      { fullDocument: 'updateLookup' },
    );
    void (async () => {
      try {
        for await (const change of dataStream) {
          if (closed) break;
          const collection = change.ns?.coll;
          if (!collection) continue;
          write('data', {
            collection,
            operation: change.operationType,
            id: String(change.documentKey?._id ?? ''),
            service: change.fullDocument?.service ?? null,
            at: new Date().toISOString(),
          });
          if (['google_items', 'facebook_messages', 'facebook_threads', 'os_outbox'].includes(collection)) {
            invalidateThreadCaches();
            invalidateStatsCache();
            if (change.fullDocument?.service === 'photos') invalidatePhotoCountCache();
          }
          if (['secrets', 'cookies'].includes(collection)) invalidateStatsCache();
        }
      } catch {
        if (!closed) close();
      }
    })();

    if (after) {
      const cursor = db
        .collection(COLLECTIONS.events)
        .find({ _id: { $gt: new ObjectId(after) } })
        .sort({ _id: 1 });
      for await (const doc of cursor) {
        if (closed) break;
        emit(serializeEvent(doc));
      }
      const buffered = liveBuffer;
      liveBuffer = null;
      if (buffered?.length) {
        buffered.sort((a, b) => String(a.id).localeCompare(String(b.id)));
        for (const event of buffered) emit(event);
      }
    }

    heartbeat = setInterval(() => {
      if (!closed) stream.write(': ping\n\n');
    }, 15000);
  } catch {
    close();
  }
}

export async function handleLogs(req, res, url) {
  if (!wantMethod(req, res, 'GET')) return;
  try {
    const logs = await recentLogs({
      limit: Number(url.searchParams.get('limit') || 100),
      level: url.searchParams.get('level') || '',
      source: url.searchParams.get('source') || '',
    });
    sendJson(res, 200, { logs });
  } catch (error) {
    sendJson(res, 503, { error: 'The event log is unavailable', detail: String(error?.message || error) });
  }
}

export async function handleCommands(req, res, url) {
  try {
    if (req.method === 'GET') {
      sendJson(res, 200, { commands: await listCommands(Number(url.searchParams.get('limit') ?? 20)) });
      return;
    }
    if (!wantMethod(req, res, 'POST')) return;
    const body = await readJson(req).catch(() => null);
    if (!body || typeof body !== 'object') return bad(res, 'A JSON body is required');
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (!action) return bad(res, 'An action is required');
    const command = await requestCommand(action, body.value ?? null, {
      source: body.source || 'api',
      correlationId: body.correlationId,
      idempotencyKey: body.idempotencyKey || req.headers['idempotency-key'],
      at: body.at,
    });
    sendJson(res, 202, { command });
  } catch (error) {
    sendJson(res, 503, { error: 'The command log is unavailable', detail: String(error?.message || error) });
  }
}

export async function handleCommand(req, res, id) {
  if (!wantMethod(req, res, 'GET')) return;
  try {
    const command = await getCommand(id);
    if (!command) {
      sendJson(res, 404, { error: 'Command not found' });
      return;
    }
    sendJson(res, 200, { command });
  } catch (error) {
    sendJson(res, 503, { error: 'The command log is unavailable', detail: String(error?.message || error) });
  }
}

export async function handleState(req, res, url, pathname) {
  try {
    if (pathname === '/api/state') {
      if (req.method === 'GET') {
        sendJson(res, 200, await listState(String(url.searchParams.get('prefix') || '')));
        return;
      }
      sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET' });
      return;
    }

    const key = pathname.slice('/api/state/'.length);
    if (!key) return bad(res, 'A state key is required');

    if (req.method === 'GET') {
      const item = await getState(key);
      sendJson(res, 200, item ?? { key, value: null, updatedAt: null });
      return;
    }
    if (!wantMethod(req, res, 'PUT', 'POST')) return;
    const body = await readJson(req).catch(() => null);
    if (!body || !Object.prototype.hasOwnProperty.call(body, 'value')) {
      return bad(res, 'A JSON body with a value is required');
    }
    const saved = await setState(key, body.value, {
      source: body.source || 'api',
      idempotencyKey: body.idempotencyKey || req.headers['idempotency-key'],
      at: body.at,
    });
    sendJson(res, 200, saved);
  } catch (error) {
    const message = String(error?.message || error);
    if (message.includes('Invalid state key') || message.includes('value is required')) {
      bad(res, message);
      return;
    }
    sendJson(res, 503, { error: 'State projection is unavailable', detail: message });
  }
}

export { serializeCommandEvent };
