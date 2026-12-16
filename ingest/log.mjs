/**
 * Shared log writer. Every log line goes into the unified append-only event
 * log as a `log.appended` event, never to files or a second collection.
 *
 *   import { log, flush } from "./log.mjs";
 *   log("my-script", "something happened");
 *
 * Lines are buffered briefly and flushed at exit; no retry loop is used.
 */
import { COLLECTIONS } from '../lib/mongo.server.js';
import { appendEvent } from '../lib/events.mjs';
import { getDb } from '../lib/mongo.server.js';

let queue = [];
let timer = null;
let draining = null;

async function drain() {
  if (draining) return draining;
  draining = (async () => {
    while (queue.length) {
      const item = queue.shift();
      await appendEvent({
        type: 'log.appended',
        source: item.source,
        subject: `log:${item.source}`,
        at: item.at,
        payload: {
          level: item.level,
          message: item.line,
          data: item.data,
        },
      });
    }
  })().finally(() => {
    draining = null;
  });
  return draining;
}

export async function flush() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  await drain();
  if (queue.length) await flush();
}

/** All lines of a source, oldest first, joined with newlines. */
export async function read(source) {
  const db = await getDb();
  const rows = await db
    .collection(COLLECTIONS.events)
    .find({ type: 'log.appended', source })
    .sort({ _id: 1 })
    .toArray();
  return rows.map((row) => row.payload?.message ?? '').join('\n');
}

/** Log lines are append-only; past lines cannot be deleted. */
export async function clear() {
  throw new Error('The event log is append-only; log lines cannot be deleted');
}

/** Queue one log line. `source` is the stable name for this log stream. */
export function log(source, line, options = {}) {
  const level = typeof options === 'string' ? options : options.level || 'info';
  const data = typeof options === 'object' && options !== null ? (options.data ?? {}) : {};
  queue.push({
    source: String(source || 'script'),
    line: String(line ?? ''),
    level: String(level || 'info').slice(0, 16),
    data,
    at: new Date(),
  });
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      flush().catch((error) => {
        try { console.error('log flush failed:', error?.message || error); } catch {}
      });
    }, 500);
    timer.unref?.();
  }
}

// Flush buffered lines when the event loop drains.
process.on('beforeExit', () => {
  flush().catch(() => undefined);
});
