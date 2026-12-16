#!/usr/bin/env node
/**
 * Import historical log files into the unified append-only event log.
 * Usage: node import-logs.mjs [--delete] <file>...
 *
 * Each line becomes a `log.appended` event with source = path relative to
 * $HOME. An idempotency key derived from source/line/hash makes re-runs safe.
 * Timestamps are parsed from line starts: ISO 8601, bitcoin `HH:MM:SSZ` (date
 * from file mtime), Nest `MM/DD/YYYY, h:mm:ss PM`. ANSI escapes are stripped.
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { appendEvent } from '../lib/events.mjs';
import { closeMongo } from '../lib/mongo.server.js';

const HOME = homedir();
const args = process.argv.slice(2);
const doDelete = args.includes('--delete');
const files = args.filter((arg) => arg !== '--delete');
if (!files.length) {
  console.error('usage: node import-logs.mjs [--delete] <file>...');
  process.exit(1);
}

const ANSI = /\x1b\[[0-9;]*m/g;

function parseTs(line, mtimeMs) {
  let match = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/);
  if (match) {
    const date = new Date(match[1]);
    if (!Number.isNaN(date.getTime())) return date;
  }
  match = line.match(/^(\d{2}):(\d{2}):(\d{2})Z\b/);
  if (match) {
    const date = new Date(mtimeMs);
    date.setUTCHours(+match[1], +match[2], +match[3], 0);
    return date;
  }
  match = line.match(/^(\d{2})\/(\d{2})\/(\d{4}), (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)/);
  if (match) {
    let hour = +match[4] % 12;
    if (match[7] === 'PM') hour += 12;
    const date = new Date(+match[3], +match[1] - 1, +match[2], hour, +match[5], +match[6]);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return undefined;
}

let total = 0;
for (const file of files) {
  const absolute = file.startsWith('/') ? file : `${HOME}/${file}`;
  const source = absolute.startsWith(`${HOME}/`) ? absolute.slice(HOME.length + 1) : absolute;
  const mtimeMs = statSync(absolute).mtimeMs;
  const lines = readFileSync(absolute, 'utf8').replace(ANSI, '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  let appended = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line) continue;
    const hash = createHash('sha1').update(line).digest('hex').slice(0, 16);
    const result = await appendEvent({
      type: 'log.appended',
      source,
      subject: `log:${source}`,
      at: parseTs(line, mtimeMs),
      idempotencyKey: `import:${source}:${index}:${hash}`,
      payload: { level: 'info', message: line, data: {} },
    });
    if (result?.id) appended += 1;
  }
  total += appended;
  console.log(`${source}: ${appended} lines`);
  if (doDelete && statSync(absolute).size > 0) {
    renameSync(absolute, `${absolute}.pre-mongo`);
    console.log(`  renamed -> ${absolute}.pre-mongo`);
  }
}

console.log(`imported ${total} lines into the event log`);
await closeMongo();
