/**
 * Mongo-backed lambdas.
 *
 * A function is a `lambda` node in the flat `fs_nodes` map at `/fn/<name>`:
 *
 *   export default {
 *     async fetch(request) {
 *       return Response.json({ ok: true });
 *     },
 *   };
 *
 * A request names a function, the source is read from Mongo, evaluated in this
 * process with `new Function`, and the normalized response is returned. No
 * source is written to disk and no runtime is spawned per call.
 *
 * Lambdas are trusted code. `call('/fn/name', request)` reads and evaluates
 * another stored lambda in the same process and returns its response.
 */
import {
  FsError,
  deleteNode as fsDelete,
  ensureDir,
  getNode,
  listChildren,
  putNode,
} from './fs.server.js';
import {
  LambdaError,
  evaluateLambda,
  lambdaTarget,
} from './lambda-eval.js';
import { evaluateResult } from './test-eval.js';
import { getDb } from './mongo.server.js';

export const CODE_ROOT = '/fn';
export const CODE_RUNS_COLLECTION = 'code_runs';
export const CODE_TESTS_COLLECTION = 'code_tests';
export const MAX_CALL_DEPTH = 8;
const MAX_RUN_TEXT = 8 * 1024;
const MAX_RUN_BODY_PREVIEW = 2 * 1024;
const MAX_RUNS_PER_FUNCTION = 500;
const BACKENDS = new Set(['native', 'wasm']);

export class CodeError extends Error {
  constructor(message, code = 'CODE_ERROR') {
    super(message);
    this.name = 'CodeError';
    this.code = code;
  }
}

function lambdaName(name) {
  try {
    return lambdaTarget(name);
  } catch (error) {
    throw new CodeError(error.message, 'BAD_NAME');
  }
}

function lambdaPath(name) {
  return `${CODE_ROOT}/${lambdaName(name)}`;
}

function translate(error) {
  if (error instanceof CodeError) return error;
  if (error instanceof FsError) return new CodeError(error.message, error.code);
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
    await fsDelete(lambdaPath(key));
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
      request:
        nextRequest && typeof nextRequest === 'object' ? nextRequest : {},
      call: composeCaller(trace, depth + 1, doc.name),
    });
  };
}

let runsReady;
async function runs() {
  if (!runsReady) {
    runsReady = (async () => {
      const db = await getDb();
      const collection = db.collection(CODE_RUNS_COLLECTION);
      await collection.createIndex({ name: 1, createdAt: -1 });
      await collection.createIndex({ createdAt: -1 });
      return collection;
    })().catch(error => {
      runsReady = undefined;
      throw error;
    });
  }
  return runsReady;
}

let testsReady;
async function tests() {
  if (!testsReady) {
    testsReady = (async () => {
      const db = await getDb();
      const collection = db.collection(CODE_TESTS_COLLECTION);
      await collection.createIndex({ name: 1, createdAt: -1 });
      await collection.createIndex({ createdAt: -1 });
      return collection;
    })().catch(error => {
      testsReady = undefined;
      throw error;
    });
  }
  return testsReady;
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
    bodyBytes: Buffer.byteLength(rawBody),
    bodyPreview: rawBody.slice(0, MAX_RUN_BODY_PREVIEW),
  };
}

/**
 * Runs are append-only history. A failed history insert must not fail the
 * invocation, because the lambda response is the user-visible result.
 */
async function recordRun({ doc, request, result, error, durationMs }) {
  try {
    const collection = await runs();
    const stderr = String(result?.stderr ?? error?.stack ?? '').slice(0, MAX_RUN_TEXT);
    const generic = !result?.parseError || /produced no response/i.test(result.parseError);
    const detail = generic
      ? stderr
          .split(/\r?\n/)
          .map(line => line.trim())
          .find(Boolean) ?? result?.parseError ?? error?.message ?? null
      : result.parseError;
    await collection.insertOne({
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
      responseBytes: typeof result?.body === 'string' ? Buffer.byteLength(result.body) : 0,
      stdout: String(result?.stdout ?? '').slice(0, MAX_RUN_TEXT),
      stderr,
      createdAt: new Date(),
    });
    const stale = await collection
      .find({ name: doc.name }, { projection: { _id: 1 } })
      .sort({ createdAt: -1 })
      .skip(MAX_RUNS_PER_FUNCTION)
      .toArray();
    if (stale.length > 0) {
      await collection.deleteMany({ _id: { $in: stale.map(run => run._id) } });
    }
  } catch (warn) {
    console.warn(new Date().toISOString(), 'could not record code run', doc?.name, warn?.message ?? warn);
  }
}

const publicRun = doc => {
  const { _id, stdout, stderr, ...rest } = doc;
  return { id: String(_id), ...rest };
};

/** Recent invocation history, newest first. */
export async function listRuns({ name, limit = 20 } = {}) {
  const collection = await runs();
  const filter = name === undefined ? {} : { name: lambdaName(name) };
  const max = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 20));
  const cursor = collection.find(filter).sort({ createdAt: -1 }).limit(max);
  return (await cursor.toArray()).map(publicRun);
}

const publicTest = doc => {
  const { _id, ...rest } = doc;
  return { id: String(_id), ...rest };
};

/**
 * Record one test verdict. A failed history insert must not fail the test
 * response; the checks are the user-visible result.
 */
async function recordTest(doc) {
  try {
    const collection = await tests();
    const { insertedId } = await collection.insertOne({ ...doc, createdAt: new Date() });
    const stale = await collection
      .find({ name: doc.name }, { projection: { _id: 1 } })
      .sort({ createdAt: -1 })
      .skip(MAX_RUNS_PER_FUNCTION)
      .toArray();
    if (stale.length > 0) {
      await collection.deleteMany({ _id: { $in: stale.map(row => row._id) } });
    }
    return publicTest({ _id: insertedId, ...doc, createdAt: doc.createdAt ?? new Date() });
  } catch (warn) {
    console.warn(new Date().toISOString(), 'could not record code test', doc?.name, warn?.message ?? warn);
    return { ...publicTest({ _id: 'unrecorded', ...doc }), recorded: false };
  }
}

/**
 * Run a stored lambda as a test.
 *
 * `source` makes this an edit-and-test loop in one call: the source is saved
 * with optimistic concurrency first, then invoked, then checked against
 * `expect`. Every verdict is stored in `code_tests`, so progress is measurable
 * over time with `/api/code/tests/summary`.
 *
 * `expect` may contain `ok`, `status`, `contains` and/or `json`. With no
 * `expect`, the test passes when the function returns HTTP < 400.
 */
export async function runFunctionTest(
  name,
  { source, version, backend, enabled, request = {}, expect, note = '' } = {},
) {
  let doc;
  if (typeof source === 'string' && source.trim() !== '') {
    // Save first so every verdict describes exactly the bytes that ran. A new
    // function can be created and tested in a single call. Re-testing an
    // unchanged source does not create a pointless revision.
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
      timedOut: failure?.code === 'QJS_TIMEOUT',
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
    responseBytes: typeof result?.body === 'string' ? Buffer.byteLength(result.body) : 0,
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
  const collection = await tests();
  const filter = name === undefined ? {} : { name: lambdaName(name) };
  const max = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 20));
  const cursor = collection.find(filter).sort({ createdAt: -1 }).limit(max);
  return (await cursor.toArray()).map(publicTest);
}

/**
 * Pass rate and trend for one function (or all functions when `name` is
 * omitted). This is the API used to watch progress while editing.
 */
export async function testSummary({ name } = {}) {
  const collection = await tests();
  const filter = name === undefined ? {} : { name: lambdaName(name) };
  const [totals] = await collection
    .aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          passed: { $sum: { $cond: ['$ok', 1, 0] } },
          avgDurationMs: { $avg: '$durationMs' },
          lastTestedAt: { $max: '$createdAt' },
        },
      },
    ])
    .toArray();
  const recent = await collection
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(20)
    .toArray();

  const total = Number(totals?.total ?? 0);
  const passed = Number(totals?.passed ?? 0);
  return {
    name: name === undefined ? null : lambdaName(name),
    total,
    passed,
    failed: total - passed,
    passRate: total === 0 ? null : passed / total,
    avgDurationMs: totals?.avgDurationMs == null ? null : Math.round(totals.avgDurationMs),
    lastTestedAt: totals?.lastTestedAt ?? null,
    streak: (() => {
      let count = 0;
      for (const row of recent) {
        if (!row.ok) break;
        count += 1;
      }
      return count;
    })(),
    latest: recent[0] ? publicTest(recent[0]) : null,
    recent: recent.map(publicTest),
  };
}

/**
 * Invoke a stored function with an HTTP-shaped request and return the
 * normalized response. Source is read from Mongo and evaluated in this process;
 * `trace` records `call` hops between lambdas.
 */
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
