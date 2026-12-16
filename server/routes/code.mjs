/**
 * Lambda routes.
 *
 * `/api/code/functions` stores source in MongoDB; `/api/fn/:name` invokes it
 * with the worker-style Request/Response contract. Both require an unlocked
 * shell session: writing a function and invoking it are equivalent to running
 * code, so the lock screen must actually be a boundary for this route.
 */
import { readJson, readText, sendJson, wantMethod, methodNotAllowed} from '../http.mjs';
import { isUnlocked } from '../../lib/auth.server.js';
import {
  CodeError,
  deleteFunction,
  getFunction,
  invokeFunction,
  listFunctions,
  listRuns,
  listTests,
  runFunctionTest,
  saveFunction,
  testSummary,
} from '../../lib/code.server.js';
import { ensureBuiltinLambdas } from '../../lib/builtin-lambdas.js';

const STATUS_BY_CODE = {
  BAD_NAME: 400,
  BAD_SOURCE: 400,
  SOURCE_TOO_LARGE: 413,
  BAD_BACKEND: 400,
  BAD_PATH: 400,
  BAD_KIND: 400,
  BAD_CONTENT: 400,
  BAD_PROPS: 400,
  SOURCE_TOO_LARGE: 413,
  CONTENT_TOO_LARGE: 413,
  QJS_SOURCE_TOO_LARGE: 413,
  NOT_FOUND: 404,
  DISABLED: 403,
  FORBIDDEN: 403,
  NOT_EMPTY: 409,
  ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 409,
  NOT_A_DIRECTORY: 409,
  QJS_UNAVAILABLE: 503,
  QJS_BAD_LIMIT: 400,
};

const RESERVED_HEADERS = new Set([
  'connection',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'set-cookie',
  'set-cookie2',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function fail(res, error) {
  if (error instanceof CodeError) {
    sendJson(res, STATUS_BY_CODE[error.code] ?? 500, {
      error: error.message,
      code: error.code,
    });
    return;
  }
  console.error(new Date().toISOString(), 'code route failed', error);
  sendJson(res, 500, { error: 'The function request failed.' });
}

function safeHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = String(name).toLowerCase();
    if (RESERVED_HEADERS.has(key)) continue;
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) continue;
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    if (/[\r\n\0]/.test(text)) continue;
    out[key] = text;
  }
  return out;
}

async function invoke(req, res, url, pathname) {
  let name = pathname.slice('/api/fn/'.length);
  try {
    name = decodeURIComponent(name);
  } catch {
    sendJson(res, 400, { error: 'Invalid function path.', code: 'BAD_NAME' });
    return;
  }
  const body =
    req.method === 'GET' || req.method === 'HEAD' ? '' : await readText(req, 1_000_000);

  const headers = {};
  for (const [key, value] of Object.entries(req.headers ?? {})) {
    headers[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }

  const result = await invokeFunction(name, {
    method: req.method,
    url: url.href,
    path: pathname,
    query: Object.fromEntries(url.searchParams),
    headers,
    body,
  });

  if (!result.ok) {
    sendJson(res, result.timedOut ? 504 : 500, {
      error: result.timedOut ? 'The function timed out.' : 'The function failed.',
      code: result.timedOut ? 'FUNCTION_TIMEOUT' : 'FUNCTION_FAILED',
      stderr: String(result.stderr ?? '').slice(0, 4000),
      durationMs: result.durationMs,
    });
    return;
  }

  const payload = result.status === 204 || result.status === 304 ? '' : result.body;
  const responseHeaders = safeHeaders(result.headers);
  if (payload && !responseHeaders['content-type']) {
    responseHeaders['content-type'] = 'text/plain; charset=utf-8';
  }
  responseHeaders['x-content-type-options'] = 'nosniff';
  responseHeaders['x-orbit-function'] = result.name ?? name;
  responseHeaders['x-orbit-steps'] = String(result.steps ?? 1);
  if (result.trace?.length) {
    responseHeaders['x-orbit-trace'] = result.trace
      .map(step => `${step.from}>${step.tail}`)
      .join(' ');
  }
  res.writeHead(result.status, {
    'cache-control': 'no-store',
    ...responseHeaders,
  });
  res.end(payload);
}

export async function handleCode(req, res, url, pathname) {
  if (!(await isUnlocked(req))) {
    sendJson(res, 401, { error: 'Unlock the shell first.', code: 'LOCKED' });
    return;
  }
  // SameSite=Lax still sends the cookie on a top-level GET navigation, so a
  // link to /api/fn/name would run code. Block cross-site requests explicitly.
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    sendJson(res, 403, { error: 'Cross-site function calls are not allowed.', code: 'CROSS_SITE' });
    return;
  }

  try {
    // Built-in pipeline passes are seeded on demand so the Functions list and
    // direct `/api/fn/*` calls never race the asynchronous boot warmup.
    await ensureBuiltinLambdas();
    if (pathname === '/api/code/runs') {
      if (!wantMethod(req, res, 'GET')) return;
      const name = url.searchParams.get('name') || undefined;
      const limit = Number(url.searchParams.get('limit') ?? 20);
      sendJson(res, 200, { runs: await listRuns({ name, limit }) });
      return;
    }

    if (pathname === '/api/code/functions') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, { functions: await listFunctions() });
      return;
    }

    if (pathname === '/api/code/test') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req, 2 * 1024 * 1024);
      const name = String(body?.name ?? '').trim();
      if (!name) {
        sendJson(res, 400, { error: 'A function name is required.', code: 'BAD_NAME' });
        return;
      }
      const { test, result } = await runFunctionTest(name, {
        source: typeof body?.source === 'string' ? body.source : undefined,
        version: body?.version === undefined ? undefined : Number(body.version),
        backend: body?.backend,
        enabled: body?.enabled,
        expect: body?.expect,
        note: body?.note,
        request: {
          method: String(body?.request?.method ?? body?.method ?? 'GET').toUpperCase(),
          url: String(body?.request?.url ?? `/api/fn/${encodeURIComponent(name)}`),
          path: String(body?.request?.path ?? `/api/fn/${encodeURIComponent(name)}`),
          query: body?.request?.query ?? {},
          headers: body?.request?.headers ?? {},
          body: body?.request?.body ?? body?.body ?? '',
        },
      });
      sendJson(res, 200, { test, result });
      return;
    }

    if (pathname === '/api/code/tests/summary') {
      if (!wantMethod(req, res, 'GET')) return;
      const name = url.searchParams.get('name') || undefined;
      sendJson(res, 200, { summary: await testSummary({ name }) });
      return;
    }

    if (pathname === '/api/code/tests') {
      if (!wantMethod(req, res, 'GET')) return;
      const name = url.searchParams.get('name') || undefined;
      const limit = Number(url.searchParams.get('limit') ?? 20);
      sendJson(res, 200, { tests: await listTests({ name, limit }) });
      return;
    }

    if (pathname.startsWith('/api/code/functions/')) {
      const name = pathname.slice('/api/code/functions/'.length);
      if (req.method === 'GET') {
        sendJson(res, 200, { function: await getFunction(name) });
        return;
      }
      if (req.method === 'PUT') {
        const body = await readJson(req, 2 * 1024 * 1024);
        sendJson(res, 200, { function: await saveFunction(name, body) });
        return;
      }
      if (req.method === 'DELETE') {
        await deleteFunction(name);
        sendJson(res, 200, { ok: true });
        return;
      }
      methodNotAllowed(res, 'GET, HEAD, DELETE, POST, PUT');
      return;
    }

    if (pathname.startsWith('/api/fn/')) {
      await invoke(req, res, url, pathname);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    fail(res, error);
  }
}
