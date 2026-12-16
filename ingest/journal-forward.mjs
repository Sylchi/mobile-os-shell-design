#!/usr/bin/env node
/**
 * Mirror systemd-journald into the unified append-only event log as
 * `log.appended` events with source = unit or syslog identifier.
 */
import { spawn } from 'node:child_process';
import { appendEvent } from '../lib/events.mjs';
import { closeMongo } from '../lib/mongo.server.js';

const child = spawn('journalctl', ['-f', '-o', 'json', '-q', '-n', '0'], {
  stdio: ['ignore', 'pipe', 'inherit'],
});

function levelFor(priority) {
  const value = Number(priority);
  if (value <= 3) return 'error';
  if (value === 4) return 'warn';
  return 'info';
}

let buffer = '';
let chain = Promise.resolve();
let stopping = false;

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const source = entry._SYSTEMD_UNIT ?? entry.SYSLOG_IDENTIFIER ?? 'journal';
    const micros = Number(entry.__REALTIME_TIMESTAMP);
    chain = chain
      .then(() =>
        appendEvent({
          type: 'log.appended',
          source,
          subject: `log:${source}`,
          idempotencyKey: entry.__CURSOR ? String(entry.__CURSOR) : undefined,
          at: Number.isFinite(micros) ? new Date(micros / 1000) : undefined,
          payload: {
            level: levelFor(entry.PRIORITY),
            message: String(entry.MESSAGE ?? ''),
            data: {
              unit: entry._SYSTEMD_UNIT ?? null,
              identifier: entry.SYSLOG_IDENTIFIER ?? null,
              pid: entry._PID ? Number(entry._PID) : null,
              priority: entry.PRIORITY ? Number(entry.PRIORITY) : null,
            },
          },
        }),
      )
      .catch((error) => {
        try { console.error('journal forward append failed:', error?.message || error); } catch {}
      });
  }
});

child.on('error', (error) => {
  try { console.error('journalctl failed:', error?.message || error); } catch {}
});

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  try { child.kill(signal); } catch {}
  try { await chain; } catch {}
  await closeMongo().catch(() => undefined);
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
