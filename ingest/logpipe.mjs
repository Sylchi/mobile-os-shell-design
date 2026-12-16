#!/usr/bin/env msr
/**
 * Run a command and append its stdout/stderr to the unified event log.
 * Usage: ./bin/msr ingest/logpipe.mjs <source> -- <cmd> [args...]
 *
 * stdout goes to `source`, stderr to `source.err` with level=error. Lines are
 * buffered briefly by log.mjs. Exit status is propagated.
 */
import { spawn } from 'node:child_process';
import { log, flush } from './log.mjs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 1) {
  console.error('usage: ./bin/msr ingest/logpipe.mjs <source> -- <cmd> [args...]');
  process.exit(2);
}
const source = argv[0];
const child = spawn(argv[sep + 1], argv.slice(sep + 2), { stdio: ['inherit', 'pipe', 'pipe'] });

let outBuf = '';
let errBuf = '';
const lineSplit = (get, set, target, level) => (data) => {
  let buf = get() + data.toString();
  let index;
  while ((index = buf.indexOf('\n')) !== -1) {
    log(target, buf.slice(0, index), { level });
    buf = buf.slice(index + 1);
  }
  set(buf);
};
child.stdout.on('data', lineSplit(() => outBuf, (value) => (outBuf = value), source, 'info'));
child.stderr.on('data', lineSplit(() => errBuf, (value) => (errBuf = value), `${source}.err`, 'error'));

const done = new Promise((resolve) => child.on('close', resolve));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
const code = await done;
if (outBuf) log(source, outBuf, { level: 'info' });
if (errBuf) log(`${source}.err`, errBuf, { level: 'error' });
await flush();
process.exit(code ?? 1);
