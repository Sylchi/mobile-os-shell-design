/**
 * Repository test-run routes.
 *
 * `test/run.mjs` records each suite run in `test_runs` / `test_cases`; these
 * routes expose that history. They are read-only: running the suite stays a
 * deliberate command-line action, and lambda verifications live under
 * `/api/code/tests`.
 */
import { sendJson, wantMethod } from '../http.mjs';
import { isUnlocked } from '../../lib/auth.server.js';
import {
  getTestRun,
  listTestRuns,
  testRunSummary,
} from '../../lib/test-runs.server.js';

function parseOk(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

export async function handleTests(req, res, url, pathname) {
  if (!(await isUnlocked(req))) {
    sendJson(res, 401, { error: 'Unlock the shell first.', code: 'LOCKED' });
    return;
  }

  if (pathname === '/api/tests/runs') {
    if (!wantMethod(req, res, 'GET')) return;
    const limit = Number(url.searchParams.get('limit') ?? 20);
    const ok = parseOk(url.searchParams.get('ok'));
    sendJson(res, 200, { runs: await listTestRuns({ limit, ok }) });
    return;
  }

  if (pathname === '/api/tests/summary') {
    if (!wantMethod(req, res, 'GET')) return;
    sendJson(res, 200, { summary: await testRunSummary() });
    return;
  }

  const match = /^\/api\/tests\/runs\/([^/]+)$/.exec(pathname);
  if (match) {
    if (!wantMethod(req, res, 'GET')) return;
    const run = await getTestRun(decodeURIComponent(match[1]));
    if (!run) {
      sendJson(res, 404, { error: 'Test run not found.', code: 'NOT_FOUND' });
      return;
    }
    sendJson(res, 200, run);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}
