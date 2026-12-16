/**
 * Browser-owned lambdas and their verification history.
 *
 * This mirrors `lib/code.server.js` on top of the IndexedDB filesystem
 * (`browser-fs.js`): functions are `lambda` nodes under `/fn/<name>`, runs and
 * test verdicts live in the `documents` collection as `code_runs` and
 * `code_tests`. Evaluation uses the same pure evaluator as the Node bridge
 * (`client/lib/lambda-eval.js`), so source edits and test expectations behave
 * the same in both modes.
 */
import {
  STORES,
  dbDelete,
  dbGetAll,
  dbPut,
} from './browser-db.js';
import {
  BrowserFsError,
  deleteNode,
  ensureDir,
  getNode,
  listChildren,
  putNode,
} from './browser-fs.js';
import { LambdaError, evaluateLambda, lambdaTarget } from './lambda-eval.js';
import { evaluateResult } from './test-eval.js';

export const CODE_ROOT = '/fn';
export const MAX_CALL_DEPTH = 8;
export const MAX_RUN_TEXT = 8 * 1024;
export const MAX_RUN_BODY_PREVIEW = 2 * 1024;
export const MAX_RUNS_PER_FUNCTION = 500;

const BACKENDS = new Set(['native', 'wasm']);
const RUNS_COLLECTION = 'code_runs';
const TESTS_COLLECTION = 'code_tests';

const STATUS_BY_CODE = {
  BAD_NAME: 400,
  BAD_SOURCE: 400,
  SOURCE_TOO_LARGE: 413,
  BAD_BACKEND: 400,
  BAD_PATH: 400,
  BAD_KIND: 400,
  BAD_CONTENT: 400,
  BAD_PROPS: 400,
  CONTENT_TOO_LARGE: 413,
  NOT_FOUND: 404,
  DISABLED: 403,
  FORBIDDEN: 403,
  NOT_EMPTY: 409,
  ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 409,
  NOT_A_DIRECTORY: 409,
  CALL_DEPTH: 400,
};

export class CodeError extends Error {
  constructor(message, code = 'CODE_ERROR') {
    super(message);
    this.name = 'CodeError';
    this.code = code;
    this.status = STATUS_BY_CODE[code] ?? 500;
  }
}

function lambdaName(name) {
  try {
    return lambdaTarget(name);
  } catch (error) {
    throw new CodeError(error.message, error.code ?? 'BAD_NAME');
  }
}

function lambdaPath(name) {
  return `${CODE_ROOT}/${lambdaName(name)}`;
}

function translate(error) {
  if (error instanceof CodeError) return error;
  if (error instanceof BrowserFsError) return new CodeError(error.message, error.code);
  if (error instanceof LambdaError) return new CodeError(error.message, error.code);
  return error;
}

async function ensureRoot() {
  return ensureDir(CODE_ROOT);
}

const summary = node => ({
  name: node.name,
  backend: node.props?.backend === 'wasm' ? 'wasm' : 'native',
  enabled: node.props?.enabled !== false,
  bytes: node.bytes ?? 0,
  hash: node.hash ?? null,
  version: node.version,
  createdAt: node.createdAt,
  updatedAt: node.updatedAt,
});

export async function listFunctions() {
  await ensureRoot();
  const nodes = await listChildren(CODE_ROOT, { includeContent: false });
  return nodes.filter(node => node.kind === 'lambda').map(summary);
}

export async function getFunction(name) {
  await ensureRoot();
  const node = await getNode(lambdaPath(name));
  if (!node || node.kind !== 'lambda') {
    throw new CodeError(`No function named ${lambdaName(name)}.`, 'NOT_FOUND');
  }
  return { ...summary(node), source: node.content, props: node.props ?? {} };
}

export async function saveFunction(
  name,
  { source, backend = 'native', enabled = true, version } = {},
) {
  const key = lambdaName(name);
  if (typeof source !== 'string' || source.trim() === '') {
    throw new CodeError('Function source must be a non-empty string.', 'BAD_SOURCE');
  }
  if (!BACKENDS.has(backend)) {
    throw new CodeError('Backend must be "native" or "wasm".', 'BAD_BACKEND');
  }
  await ensureRoot();
  try {
    await putNode(
      lambdaPath(key),
      {
        kind: 'lambda',
        content: source,
        props: { backend, enabled: enabled !== false },
      },
      version === undefined ? {} : { version },
    );
  } catch (error) {
    throw translate(error);
  }
  return getFunction(key);
}

export async function deleteFunction(name) {
  const key = lambdaName(name);
  await ensureRoot();
  try {
    await deleteNode(lambdaPath(key));
  } catch (error) {
    throw translate(error);
  }
}

/** Read one lambda's source and evaluate it in this process. */
function composeCaller(trace, depth, from) {
  return async function call(target, nextRequest = {}) {
    if (depth >= MAX_CALL_DEPTH) {
      throw new CodeError(`Lambda call depth exceeded ${MAX_CALL_DEPTH}.`, 'CALL_DEPTH');
    }
    let doc;
    try {
      doc = await getFunction(target);
    } catch (error) {
      throw translate(error);
    }
    if (doc.enabled === false) {
      throw new CodeError(`Function ${doc.name} is disabled.`, 'DISABLED');
    }
    trace.push({ from, target: doc.name });
    return await evaluateLambda({
      source: doc.source,
      request: nextRequest && typeof nextRequest === 'object' ? nextRequest : {},
      call: composeCaller(trace, depth + 1, doc.name),
    });
  };
}

/* ------------------------------------------------------------- run history */

const docKey = (collection, id) => `${collection}/${id}`;

let idSequence = 0;

function newId() {
  idSequence += 1;
  const stamp = Date.now().toString(36).padStart(10, '0');
  const seq = idSequence.toString(36).padStart(5, '0');
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `code-${stamp}-${seq}-${random}`;
}

async function listCollection(collection) {
  const rows = await dbGetAll(STORES.documents);
  return rows
    .filter(row => row.collection === collection)
    .map(row => structuredClone(row.doc))
    .sort(
      (a, b) =>
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) ||
        String(b.id ?? '').localeCompare(String(a.id ?? '')),
    );
}

async function addDoc(collection, doc) {
  const id = doc.id ? String(doc.id) : newId();
  const record = { ...doc, id };
  await dbPut(STORES.documents, {
    key: docKey(collection, id),
    collection,
    id,
    doc: record,
  });
  return record;
}

async function pruneCollection(collection, name) {
  const rows = (await listCollection(collection)).filter(row => row.name === name);
  for (const row of rows.slice(MAX_RUNS_PER_FUNCTION)) {
    await dbDelete(STORES.documents, docKey(collection, row.id)).catch(() => undefined);
  }
}

function byteLength(text) {
  return new TextEncoder().encode(String(text)).length;
}

function requestSummary(request = {}) {
  const rawBody =
    typeof request.body === 'string'
      ? request.body
      : request.body == null
        ? ''
        : JSON.stringify(request.body);
  return {
    method: String(request.method ?? 'GET').toUpperCase(),
    path: String(request.path ?? '/'),
    query: request.query ?? {},
    bodyBytes: byteLength(rawBody),
    bodyPreview: rawBody.slice(0, MAX_RUN_BODY_PREVIEW),
  };
}

async function recordRun({ doc, request, result, error, durationMs }) {
  try {
    const stderr = String(result?.stderr ?? error?.stack ?? '').slice(0, MAX_RUN_TEXT);
    const detail =
      stderr
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean) ??
      result?.parseError ??
      error?.message ??
      null;
    const createdAt = new Date().toISOString();
    const run = await addDoc(RUNS_COLLECTION, {
      name: doc.name,
      version: doc.version,
      hash: doc.hash ?? null,
      backend: doc.backend,
      ok: Boolean(result?.ok),
      status: Number(result?.status ?? 500),
      timedOut: Boolean(result?.timedOut),
      error: detail,
      durationMs: Math.max(0, Math.round(durationMs)),
      steps: Number(result?.steps ?? 0),
      trace: Array.isArray(result?.trace) ? result.trace : [],
      request: requestSummary(request),
      responseBytes: typeof result?.body === 'string' ? byteLength(result.body) : 0,
      stdout: String(result?.stdout ?? '').slice(0, MAX_RUN_TEXT),
      stderr,
      createdAt,
    });
    await pruneCollection(RUNS_COLLECTION, doc.name);
    return run;
  } catch (warn) {
    console.warn('could not record browser code run', doc?.name, warn?.message ?? warn);
    return null;
  }
}

/** Recent invocation history, newest first. */
export async function listRuns({ name, limit = 20 } = {}) {
  const filter = name === undefined ? null : lambdaName(name);
  const max = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 20));
  const rows = await listCollection(RUNS_COLLECTION);
  return rows.filter(row => filter === null || row.name === filter).slice(0, max);
}

async function recordTest(doc) {
  try {
    const createdAt = doc.createdAt ?? new Date().toISOString();
    const test = await addDoc(TESTS_COLLECTION, { ...doc, createdAt });
    await pruneCollection(TESTS_COLLECTION, doc.name);
    return test;
  } catch (warn) {
    console.warn('could not record browser code test', doc?.name, warn?.message ?? warn);
    return { ...doc, id: 'unrecorded', createdAt: doc.createdAt ?? new Date().toISOString(), recorded: false };
  }
}

/**
 * Run a stored lambda as a test, saving `source` first when supplied. Mirrors
 * `/api/code/test`: one call edits, invokes and checks against `expect`.
 */
export async function runFunctionTest(
  name,
  { source, version, backend, enabled, request = {}, expect, note = '' } = {},
) {
  let doc;
  if (typeof source === 'string' && source.trim() !== '') {
    const existing = await getFunction(name).catch(() => null);
    const sameSource = existing?.source === source;
    const sameBackend = backend === undefined || backend === existing?.backend;
    const sameEnabled = enabled === undefined || Boolean(enabled) === Boolean(existing?.enabled);
    doc =
      existing && sameSource && sameBackend && sameEnabled
        ? existing
        : await saveFunction(name, {
            source,
            backend: backend ?? existing?.backend ?? 'native',
            enabled: enabled ?? existing?.enabled ?? true,
            version: version ?? existing?.version,
          });
  } else {
    doc = await getFunction(name);
  }
  const started = Date.now();
  let result;
  let error = null;
  try {
    result = await invokeFunction(doc.name, request);
  } catch (failure) {
    error = translate(failure);
    result = {
      ok: false,
      status: 500,
      body: '',
      durationMs: Date.now() - started,
      timedOut: failure?.code === 'QJS_TIMEOUT' || failure?.code === 'TIMEOUT',
      steps: 0,
      trace: [],
      stderr: String(failure?.stack ?? failure?.message ?? failure),
    };
  }

  const verdict = evaluateResult(result, expect);
  const test = await recordTest({
    name: doc.name,
    version: doc.version,
    hash: doc.hash ?? null,
    backend: doc.backend,
    ok: verdict.ok,
    status: Number(result?.status ?? 500),
    timedOut: Boolean(result?.timedOut),
    durationMs: Math.max(0, Math.round(result?.durationMs ?? Date.now() - started)),
    checks: verdict.checks,
    expect: expect ?? null,
    note: String(note ?? '').slice(0, 200),
    error: error?.message ?? null,
    request: requestSummary(request),
    responseBytes: typeof result?.body === 'string' ? byteLength(result.body) : 0,
    bodyPreview: String(result?.body ?? '').slice(0, MAX_RUN_BODY_PREVIEW),
    stderr: String(result?.stderr ?? '').slice(0, MAX_RUN_TEXT),
  });

  return {
    test,
    result: {
      ok: Boolean(result?.ok),
      status: Number(result?.status ?? 500),
      durationMs: Number(result?.durationMs ?? 0),
      timedOut: Boolean(result?.timedOut),
      body: String(result?.body ?? '').slice(0, MAX_RUN_TEXT),
      stderr: String(result?.stderr ?? '').slice(0, MAX_RUN_TEXT),
      steps: Number(result?.steps ?? 0),
      trace: Array.isArray(result?.trace) ? result.trace : [],
    },
  };
}

/** Recent test verdicts, newest first. */
export async function listTests({ name, limit = 20 } = {}) {
  const filter = name === undefined ? null : lambdaName(name);
  const max = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 20));
  const rows = await listCollection(TESTS_COLLECTION);
  return rows.filter(row => filter === null || row.name === filter).slice(0, max);
}

/** Pass rate and trend for one function (or all functions when name is omitted). */
export async function testSummary({ name } = {}) {
  const filter = name === undefined ? null : lambdaName(name);
  const all = (await listCollection(TESTS_COLLECTION)).filter(
    row => filter === null || row.name === filter,
  );
  const total = all.length;
  const passed = all.filter(row => row.ok).length;
  const avg =
    total === 0
      ? null
      : all.reduce((sum, row) => sum + Number(row.durationMs ?? 0), 0) / total;
  let streak = 0;
  for (const row of all) {
    if (!row.ok) break;
    streak += 1;
  }
  const recent = all.slice(0, 20);
  return {
    name: name === undefined ? null : filter,
    total,
    passed,
    failed: total - passed,
    passRate: total === 0 ? null : passed / total,
    avgDurationMs: avg == null ? null : Math.round(avg),
    lastTestedAt: all.reduce((latest, row) => {
      const at = String(row.createdAt ?? '');
      return at && (!latest || at > latest) ? at : latest;
    }, null),
    streak,
    latest: recent[0] ?? null,
    recent,
  };
}

/* -------------------------------------------------------------- invocation */

/** Invoke a stored function and return the normalized evaluator result. */
export async function invokeFunction(name, request = {}, { record = true } = {}) {
  const doc = await getFunction(name);
  if (doc.enabled === false) {
    throw new CodeError(`Function ${doc.name} is disabled.`, 'DISABLED');
  }
  const started = Date.now();
  const trace = [];
  let result;
  try {
    result = await evaluateLambda({
      source: doc.source,
      request,
      call: composeCaller(trace, 0, doc.name),
    });
  } catch (error) {
    const failure = translate(error);
    if (record) {
      await recordRun({
        doc,
        request,
        result: null,
        error: failure,
        durationMs: Date.now() - started,
      });
    }
    throw failure;
  }
  const normalized = {
    ...result,
    name: doc.name,
    steps: trace.length + 1,
    trace,
    stdout: '',
    stderr: '',
  };
  if (record) {
    await recordRun({
      doc,
      request,
      result: normalized,
      error: null,
      durationMs: normalized.durationMs ?? Date.now() - started,
    });
  }
  return normalized;
}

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

/**
 * Browser-side equivalent of `GET/POST /api/fn/:name`: always resolves to an
 * HTTP-like `{status, ok, headers, body, durationMs}` instead of throwing on a
 * lambda error, so the Functions console can display it.
 */
export async function invokeHttpFunction(
  name,
  { method = 'GET', body, headers = {}, url, path, query = {} } = {},
) {
  const started =
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  const elapsed = () =>
    Math.round(
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now()) - started,
    );
  let decoded = String(name ?? '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return {
      status: 400,
      ok: false,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: 'Invalid function path.', code: 'BAD_NAME' }),
      durationMs: elapsed(),
    };
  }
  const upper = String(method ?? 'GET').toUpperCase();
  const rawBody =
    upper === 'GET' || upper === 'HEAD'
      ? ''
      : body === undefined || body === null
        ? ''
        : typeof body === 'string'
          ? body
          : JSON.stringify(body);
  const requestHeaders = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    requestHeaders[String(key).toLowerCase()] = String(value);
  }
  if (rawBody && !requestHeaders['content-type']) {
    requestHeaders['content-type'] = 'application/json';
  }
  const requestPath = String(path ?? `/api/fn/${encodeURIComponent(decoded)}`);
  const request = {
    method: upper,
    url: String(url ?? requestPath),
    path: requestPath,
    query: query && typeof query === 'object' ? query : {},
    headers: requestHeaders,
    body: rawBody,
  };

  try {
    const result = await invokeFunction(decoded, request);
    if (!result.ok) {
      const payload = {
        error: result.timedOut ? 'The function timed out.' : 'The function failed.',
        code: result.timedOut ? 'FUNCTION_TIMEOUT' : 'FUNCTION_FAILED',
        stderr: String(result.stderr ?? '').slice(0, 4000),
        durationMs: result.durationMs,
      };
      return {
        status: result.timedOut ? 504 : 500,
        ok: false,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        durationMs: result.durationMs ?? elapsed(),
      };
    }
    const payload = result.status === 204 || result.status === 304 ? '' : result.body;
    const responseHeaders = safeHeaders(result.headers);
    if (payload && !responseHeaders['content-type']) {
      responseHeaders['content-type'] = 'text/plain; charset=utf-8';
    }
    responseHeaders['x-content-type-options'] = 'nosniff';
    responseHeaders['x-orbit-function'] = result.name ?? decoded;
    responseHeaders['x-orbit-steps'] = String(result.steps ?? 1);
    if (result.trace?.length) {
      responseHeaders['x-orbit-trace'] = result.trace
        .map(step => `${step.from}>${step.target}`)
        .join(' ');
    }
    return {
      status: Number(result.status ?? 200),
      ok: Number(result.status ?? 200) >= 200 && Number(result.status ?? 200) < 300,
      headers: responseHeaders,
      body: payload,
      durationMs: result.durationMs ?? elapsed(),
    };
  } catch (error) {
    const failure = translate(error);
    const status = failure?.status ?? 500;
    const payload = {
      error: failure?.message ?? 'The function request failed.',
      ...(failure?.code ? { code: failure.code } : {}),
    };
    return {
      status,
      ok: false,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      durationMs: elapsed(),
    };
  }
}

