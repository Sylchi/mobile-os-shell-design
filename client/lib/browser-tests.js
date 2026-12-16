/**
 * Repository test-run history for the static shell.
 *
 * `test/run.mjs` records suite runs in MongoDB; the static shell has no test
 * runner process, so these routes read the same shapes from the browser
 * `documents` collection (`test_runs`, `test_cases`) when a worker or import
 * puts them there. An empty database simply reports no runs.
 */
import { STORES, dbGetAll } from './browser-db.js';

export const TEST_RUNS_COLLECTION = 'test_runs';
export const TEST_CASES_COLLECTION = 'test_cases';

async function listCollection(collection) {
  const rows = await dbGetAll(STORES.documents);
  return rows.filter(row => row.collection === collection).map(row => structuredClone(row.doc));
}

const publicRun = doc => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return { ...rest, id: String(doc.id ?? _id ?? '') };
};

const publicCase = doc => {
  if (!doc) return null;
  const { _id, runId, ...rest } = doc;
  return { ...rest, id: String(doc.id ?? _id ?? '') };
};

function newestFirst(a, b) {
  return (
    String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) ||
    String(b.id ?? '').localeCompare(String(a.id ?? ''))
  );
}

/** Recent suite runs, newest first. */
export async function listBrowserTestRuns({ limit = 20, ok } = {}) {
  const max = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 20));
  const rows = (await listCollection(TEST_RUNS_COLLECTION))
    .filter(row => ok === undefined || Boolean(row.ok) === Boolean(ok))
    .sort(newestFirst);
  return rows.slice(0, max).map(publicRun);
}

/** One run with all of its cases. */
export async function getBrowserTestRun(id) {
  const key = String(id ?? '');
  if (!key) return null;
  const runs = await listCollection(TEST_RUNS_COLLECTION);
  const run = runs.find(row => String(row.id ?? row._id ?? '') === key);
  if (!run) return null;
  const cases = (await listCollection(TEST_CASES_COLLECTION))
    .filter(row => String(row.runId ?? '') === key)
    .sort(
      (a, b) =>
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
        String(a.id ?? '').localeCompare(String(b.id ?? '')),
    );
  return { run: publicRun(run), cases: cases.map(publicCase) };
}

/** Latest run plus run-level trend. */
export async function browserTestRunSummary() {
  const runs = (await listCollection(TEST_RUNS_COLLECTION)).sort(newestFirst);
  const totalRuns = runs.length;
  const passedRuns = runs.filter(row => row.ok).length;
  const durations = runs
    .map(row => Number(row.durationMs))
    .filter(value => Number.isFinite(value));
  const recent = runs.slice(0, 20);
  let streak = 0;
  for (const row of recent) {
    if (!row.ok) break;
    streak += 1;
  }
  const lastRunAt = runs.reduce(
    (latest, row) => (!latest || String(row.createdAt ?? '') > latest ? row.createdAt ?? latest : latest),
    null,
  );
  return {
    totalRuns,
    passedRuns,
    failedRuns: totalRuns - passedRuns,
    passRate: totalRuns === 0 ? null : passedRuns / totalRuns,
    avgDurationMs: durations.length
      ? Math.round(durations.reduce((total, value) => total + value, 0) / durations.length)
      : null,
    lastRunAt,
    streak,
    latest: recent[0] ? publicRun(recent[0]) : null,
    recent: recent.map(publicRun),
  };
}
