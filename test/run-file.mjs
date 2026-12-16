/**
 * Child entry point for one test file.
 *
 * One process per file keeps module caches, ports, globals and database names
 * isolated, matching Node's per-file isolation. Results travel back over
 * stdout (a single marker line), so nothing is materialized on disk.
 */
import { writeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULT_MARKER, runRegistered, serializeError } from './harness.mjs';

const file = process.env.ORBIT_TEST_FILE;
const startedAt = new Date();

if (!file) {
  console.error('ORBIT_TEST_FILE is required.');
  process.exit(2);
}

const result = {
  file,
  runtime: process.execPath,
  pid: process.pid,
  startedAt: startedAt.toISOString(),
  finishedAt: null,
  durationMs: 0,
  cases: [],
};

try {
  // A relative specifier works in both Node and qnode; qnode does not resolve
  // `file://` URLs passed to dynamic import.
  const relative = path.relative(
    path.dirname(fileURLToPath(import.meta.url)),
    path.resolve(file),
  );
  await import(relative.startsWith('.') ? relative : `./${relative}`);
  const outcome = await runRegistered();
  result.cases = outcome.cases;
} catch (error) {
  result.cases = [
    {
      name: `load ${file}`,
      ok: false,
      durationMs: 0,
      error: serializeError(error),
    },
  ];
}

const finishedAt = new Date();
result.finishedAt = finishedAt.toISOString();
result.durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

try {
  writeSync(1, `${RESULT_MARKER}${JSON.stringify(result)}\n`);
} catch (error) {
  console.error(`Could not report test result: ${error.message}`);
  process.exit(2);
}

process.exit(result.cases.every(item => item.ok) ? 0 : 1);
