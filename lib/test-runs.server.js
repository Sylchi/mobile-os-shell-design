/**
 * Persistence for repository test runs.
 *
 * The suite reports to Mongo rather than only to the terminal, so results can
 * be read from the shell API, compared over time and kept after the process
 * that ran them exits. Two collections:
 *
 *   test_runs   one summary row per suite run
 *   test_cases  one row per test case, linked by `runId`
 *
 * Lambda verdicts live separately in `code_tests` (`lib/code.server.js`); this
 * is the repository's own test suite.
 */
import { ObjectId, getDb } from './mongo.server.js';

export const TEST_RUNS_COLLECTION = 'test_runs';
export const TEST_CASES_COLLECTION = 'test_cases';

const MAX_RUNS = 200;

let ready;
async function collections() {
  if (!ready) {
    ready = (async () => {
      const db = await getDb();
      const runs = db.collection(TEST_RUNS_COLLECTION);
      const cases = db.collection(TEST_CASES_COLLECTION);
      await runs.createIndex({ createdAt: -1 });
      await cases.createIndex({ runId: 1, name: 1 });
      await cases.createIndex({ createdAt: -1 });
      return { runs, cases };
    })().catch(error => {
      ready = undefined;
      throw error;
    });
  }
  return ready;
}

const publicRun = doc => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { id: String(_id), ...rest };
};

const publicCase = doc => {
  const { _id, runId, ...rest } = doc;
  return { id: String(_id), ...rest };
};

/**
 * Count cases into the shape the report and API use.
 * @param {Array<Object>} cases
 */
export function summarizeCases(cases = []) {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let todo = 0;
  for (const item of cases) {
    if (item.todo) todo += 1;
    else if (item.skipped) skipped += 1;
    else if (item.ok) passed += 1;
    else failed += 1;
  }
  return { total: cases.length, passed, failed, skipped, todo };
}

/**
 * Record one suite run and its cases.
 *
 * @param {Object} run
 * @param {Array<Object>} run.cases - cases, each with `file`, `name`, `ok`.
 * @param {string} [run.runtime]
 * @param {string} [run.startedAt]
 * @param {string} [run.finishedAt]
 * @param {number} [run.durationMs]
 * @param {Array<string>} [run.files]
 * @param {Array<string>} [run.args]
 * @returns {Promise<{id: string, ok: boolean, totals: Object}>}
 */
export async function recordTestRun({
  cases = [],
  files = [],
  runtime = '',
  startedAt = null,
  finishedAt = null,
  durationMs = 0,
  args = [],
  environment = {},
} = {}) {
  const totals = summarizeCases(cases);
  const now = new Date();
  const { runs, cases: caseRows } = await collections();

  const run = {
    runtime,
    files,
    args,
    environment,
    startedAt: startedAt ? new Date(startedAt) : now,
    finishedAt: finishedAt ? new Date(finishedAt) : now,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    ok: totals.failed === 0,
    ...totals,
    createdAt: now,
  };
  const { insertedId } = await runs.insertOne(run);

  if (cases.length > 0) {
    const runId = String(insertedId);
    await caseRows.insertMany(
      cases.map(item => ({
        runId,
        file: String(item.file ?? ''),
        name: String(item.name ?? ''),
        ok: Boolean(item.ok),
        skipped: Boolean(item.skipped),
        todo: Boolean(item.todo),
        durationMs: Math.max(0, Math.round(Number(item.durationMs) || 0)),
        error: item.error ?? null,
        createdAt: now,
      })),
      { ordered: false },
    );
  }

  // Keep the history bounded without touching anything outside these two
  // collections.
  const stale = await runs
    .find({}, { projection: { _id: 1 } })
    .sort({ createdAt: -1, _id: -1 })
    .skip(MAX_RUNS)
    .toArray();
  if (stale.length > 0) {
    const ids = stale.map(row => String(row._id));
    await caseRows.deleteMany({ runId: { $in: ids } });
    await runs.deleteMany({ _id: { $in: stale.map(row => row._id) } });
  }

  return { id: String(insertedId), ok: run.ok, totals };
}

/** Recent suite runs, newest first. */
export async function listTestRuns({ limit = 20, ok } = {}) {
  const { runs } = await collections();
  const max = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 20));
  const filter = ok === undefined ? {} : { ok: Boolean(ok) };
  const rows = await runs
    .find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(max)
    .toArray();
  return rows.map(publicRun);
}

/** One run with all of its cases. */
export async function getTestRun(id) {
  let objectId;
  try {
    objectId = new ObjectId(id);
  } catch {
    return null;
  }
  const { runs, cases } = await collections();
  const run = await runs.findOne({ _id: objectId });
  if (!run) return null;
  const rows = await cases
    .find({ runId: String(run._id) })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();
  return { run: publicRun(run), cases: rows.map(publicCase) };
}

/**
 * Latest run plus run-level trend. This is what the API exposes; per-case
 * detail stays in `getTestRun`.
 */
export async function testRunSummary() {
  const { runs } = await collections();
  const [totals] = await runs
    .aggregate([
      {
        $group: {
          _id: null,
          totalRuns: { $sum: 1 },
          passedRuns: { $sum: { $cond: ['$ok', 1, 0] } },
          avgDurationMs: { $avg: '$durationMs' },
          lastRunAt: { $max: '$createdAt' },
        },
      },
    ])
    .toArray();
  const recent = await runs
    .find({})
    .sort({ createdAt: -1, _id: -1 })
    .limit(20)
    .toArray();

  const totalRuns = Number(totals?.totalRuns ?? 0);
  const passedRuns = Number(totals?.passedRuns ?? 0);
  return {
    totalRuns,
    passedRuns,
    failedRuns: totalRuns - passedRuns,
    passRate: totalRuns === 0 ? null : passedRuns / totalRuns,
    avgDurationMs: totals?.avgDurationMs == null ? null : Math.round(totals.avgDurationMs),
    lastRunAt: totals?.lastRunAt ?? null,
    streak: (() => {
      let count = 0;
      for (const row of recent) {
        if (!row.ok) break;
        count += 1;
      }
      return count;
    })(),
    latest: recent[0] ? publicRun(recent[0]) : null,
    recent: recent.map(publicRun),
  };
}
