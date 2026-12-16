#!/usr/bin/env node
/**
 * Repository test runner.
 *
 * Runs one test file per child process, prints a readable report, and records
 * the run in MongoDB (`test_runs` + `test_cases`) so results outlive the
 * terminal and can be read through `/api/tests/*`.
 *
 * Usage:
 *   node test/run.mjs                     # every test/*.test.mjs
 *   node test/run.mjs test/core.test.mjs  # selected files
 *   node test/run.mjs --no-record         # skip the database write
 *
 * Environment:
 *   ORBIT_TEST_FILE_TIMEOUT_MS  per-file timeout (default 120000)
 *   ORBIT_TEST_NO_RECORD=1      same as --no-record
 *   MONGODB_URI / MONGODB_DB    where results are recorded
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULT_MARKER } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const RUN_FILE = path.join(HERE, 'run-file.mjs');
const FILE_TIMEOUT_MS = Number(process.env.ORBIT_TEST_FILE_TIMEOUT_MS) || 120_000;

const argv = process.argv.slice(2);
const record = !argv.includes('--no-record') && process.env.ORBIT_TEST_NO_RECORD !== '1';
const selected = argv.filter(arg => !arg.startsWith('--'));

function discover() {
  if (selected.length > 0) {
    return selected.map(item => path.resolve(process.cwd(), item));
  }
  return readdirSync(HERE)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => path.join(HERE, name));
}

function countCases(cases) {
  const totals = { total: cases.length, passed: 0, failed: 0, skipped: 0, todo: 0 };
  for (const item of cases) {
    if (item.todo) totals.todo += 1;
    else if (item.skipped) totals.skipped += 1;
    else if (item.ok) totals.passed += 1;
    else totals.failed += 1;
  }
  return totals;
}

function missingFile(file) {
  return {
    file,
    durationMs: 0,
    cases: [
      {
        name: `load ${path.basename(file)}`,
        ok: false,
        durationMs: 0,
        error: {
          name: 'RunnerError',
          message: `Test file does not exist: ${file}`,
          stack: '',
        },
      },
    ],
  };
}

function runFile(file) {
  if (!existsSync(file)) return Promise.resolve(missingFile(file));

  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(process.execPath, [RUN_FILE], {
      cwd: ROOT,
      env: { ...process.env, ORBIT_TEST_FILE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Results ride back on stdout; keep the buffer until exit so the marker
    // line never leaks into the report.
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
    });
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // The child may already be gone; the exit handler reports the result.
      }
    }, FILE_TIMEOUT_MS);

    const finish = (code, signal, spawnError) => {
      clearTimeout(timer);
      let payload = null;
      let noise = output;
      const markerAt = output.lastIndexOf(RESULT_MARKER);
      if (markerAt >= 0) {
        const rest = output.slice(markerAt + RESULT_MARKER.length);
        const newline = rest.indexOf('\n');
        const line = newline >= 0 ? rest.slice(0, newline) : rest;
        try {
          payload = JSON.parse(line);
        } catch {
          payload = null;
        }
        noise =
          output.slice(0, markerAt) + (newline >= 0 ? rest.slice(newline + 1) : '');
      }
      if (noise.trim()) process.stdout.write(noise.endsWith('\n') ? noise : `${noise}\n`);
      if (payload && Array.isArray(payload.cases)) {
        resolve(payload);
        return;
      }
      const reason = spawnError
        ? `could not start: ${spawnError.message}`
        : timedOut
          ? `timed out after ${FILE_TIMEOUT_MS} ms`
          : `exited with ${code ?? signal} before reporting a result`;
      resolve({
        file,
        durationMs: Date.now() - started,
        cases: [
          {
            name: `run ${path.basename(file)}`,
            ok: false,
            durationMs: Date.now() - started,
            error: {
              name: 'RunnerError',
              message: reason,
              stack: output.slice(-8000),
            },
          },
        ],
      });
    };

    child.once('error', error => finish(null, null, error));
    child.once('exit', (code, signal) => finish(code, signal, null));
  });
}

function printCase(item) {
  const mark = item.todo || item.skipped ? '○' : item.ok ? '✔' : '✖';
  const label = item.todo ? 'todo' : item.skipped ? 'skipped' : null;
  const suffix = label ? ` (${label})` : Number.isFinite(item.durationMs) ? ` (${item.durationMs}ms)` : '';
  console.log(`  ${mark} ${item.name}${suffix}`);
  if (!item.ok && item.error) {
    const detail = item.error.stack || item.error.message || String(item.error);
    console.error(
      detail
        .split('\n')
        .map(line => `      ${line}`)
        .join('\n'),
    );
  }
}

async function main() {
  const files = discover();
  if (files.length === 0) {
    console.error('No test files found.');
    process.exit(2);
  }

  const startedAt = new Date();
  const results = [];

  for (const file of files) {
    console.log(`\n▶ ${path.relative(ROOT, file) || file}`);
    const result = await runFile(file);
    results.push(result);
    for (const item of result.cases) printCase(item);
  }

  const finishedAt = new Date();
  const cases = results.flatMap(result =>
    result.cases.map(item => ({
      ...item,
      file: path.relative(ROOT, result.file) || result.file,
    })),
  );
  const totals = countCases(cases);
  const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

  console.log(
    `\n${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped, ` +
      `${totals.todo} todo — ${durationMs}ms`,
  );

  let runId = null;
  if (record) {
    try {
      const { recordTestRun } = await import('../lib/test-runs.server.js');
      const { closeMongo } = await import('../lib/mongo.server.js');
      const saved = await recordTestRun({
        cases,
        files: files.map(file => path.relative(ROOT, file) || file),
        runtime: process.execPath,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs,
        args: argv,
        environment: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
        },
      });
      runId = saved.id;
      await closeMongo().catch(() => undefined);
    } catch (error) {
      console.error(`Could not record this run in MongoDB: ${error.message}`);
    }
  }

  if (runId) console.log(`recorded run ${runId}`);
  process.exit(totals.failed > 0 ? 1 : 0);
}

await main();
