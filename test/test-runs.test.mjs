import test, { before, after } from './harness.mjs';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';

const TEST_DB = `os_shell_test_runs_${process.pid}_${Date.now()}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
process.env.MONGODB_DB = TEST_DB;

let runs;
let mongo;

async function dropTestDb() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
}

before(async () => {
  await dropTestDb();
  runs = await import('../lib/test-runs.server.js');
  mongo = await import('../lib/mongo.server.js');
});

after(async () => {
  await mongo?.closeMongo?.().catch(() => undefined);
  await dropTestDb().catch(() => undefined);
});

test('suite runs persist their cases and expose a trend', async () => {
  const startedAt = new Date(Date.now() - 1000);
  const finishedAt = new Date();
  const cases = [
    { file: 'a.test.mjs', name: 'passes', ok: true, durationMs: 4 },
    {
      file: 'a.test.mjs',
      name: 'fails',
      ok: false,
      durationMs: 9,
      error: { name: 'AssertionError', message: 'nope' },
    },
    { file: 'b.test.mjs', name: 'skips', ok: true, skipped: true, durationMs: 0 },
    { file: 'b.test.mjs', name: 'later', ok: true, todo: true, durationMs: 0 },
  ];

  const saved = await runs.recordTestRun({
    cases,
    files: ['a.test.mjs', 'b.test.mjs'],
    runtime: '/usr/bin/node',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: 42,
    args: [],
    environment: { node: process.version },
  });

  assert.equal(saved.ok, false);
  assert.deepEqual(saved.totals, { total: 4, passed: 1, failed: 1, skipped: 1, todo: 1 });

  const list = await runs.listTestRuns({ limit: 5 });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, saved.id);
  assert.equal(list[0].total, 4);
  assert.equal(list[0].failed, 1);
  assert.equal(list[0].durationMs, 42);

  const detail = await runs.getTestRun(saved.id);
  assert.equal(detail.cases.length, 4);
  assert.equal(detail.cases.find(item => item.name === 'fails').error.message, 'nope');
  assert.equal(detail.cases.find(item => item.name === 'later').todo, true);

  const second = await runs.recordTestRun({
    cases: [{ file: 'a.test.mjs', name: 'passes', ok: true, durationMs: 3 }],
    files: ['a.test.mjs'],
    durationMs: 10,
  });
  assert.equal(second.ok, true);

  const summary = await runs.testRunSummary();
  assert.equal(summary.totalRuns, 2);
  assert.equal(summary.passedRuns, 1);
  assert.equal(summary.failedRuns, 1);
  assert.equal(summary.passRate, 0.5);
  assert.equal(summary.streak, 1);
  assert.equal(summary.latest.id, second.id);
  assert.equal(summary.recent.length, 2);

  const passing = await runs.listTestRuns({ ok: true });
  assert.equal(passing.length, 1);
  assert.equal(passing[0].id, second.id);

  assert.equal(await runs.getTestRun('not-an-id'), null);
  assert.equal(await runs.getTestRun('507f1f77bcf86cd799439011'), null);
});
