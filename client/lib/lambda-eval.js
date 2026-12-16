/**
 * In-process lambda evaluator.
 *
 * A lambda is a string in `fs_nodes` (kind `lambda`). A request names one, the
 * server reads it, evaluates it with `new Function`, and returns the response.
 * Nothing is written to disk and no child process is started.
 *
 * Lambdas are trusted code. They run in the server's realm with the normal
 * globals (`fetch`, `URL`, `TextEncoder`, `Buffer`, ...) and with the injected
 * `Response` class and `call` helper. That is deliberate: this is a personal
 * shell, and the alternative — materializing source into a temp directory and
 * spawning a runtime per call — turns a function call into filesystem work.
 *
 * `call('/fn/name', request)` loads another lambda from Mongo and evaluates it
 * in the same process. It returns the same normalized result object:
 * `{ status, headers, body, ok, durationMs }`.
 */
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

export class LambdaError extends Error {
  constructor(message, code = 'LAMBDA_ERROR') {
    super(message);
    this.name = 'LambdaError';
    this.code = code;
  }
}

/**
 * Minimal Response for evaluated lambdas.
 *
 * qnode's Response constructor JSON-quotes string bodies when invoked through
 * `new Function`, which turns `Response.json({ok:true})` into a string of JSON.
 * Passing this class into the evaluated function keeps body handling identical
 * between the browser, the Node bridge and older qnode hosts.
 */
export class LambdaResponse {
  constructor(body = '', init = {}) {
    this.body = typeof body === 'string' ? body : body == null ? '' : String(body);
    this.status = Number(init.status) || 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Map(
      Object.entries(init.headers && typeof init.headers === 'object' ? init.headers : {}).map(
        ([key, value]) => [String(key).toLowerCase(), String(value)],
      ),
    );
  }

  async text() {
    return this.body;
  }

  async arrayBuffer() {
    return new TextEncoder().encode(this.body).buffer;
  }

  async json() {
    return JSON.parse(this.body);
  }

  static json(data, init = {}) {
    return new LambdaResponse(JSON.stringify(data), {
      ...init,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...(init.headers || {}),
      },
    });
  }
}

/** Normalize a lambda name to its flat `/fn/<name>` key. */
export function normalizeLambdaName(name) {
  const raw = String(name ?? '').trim().toLowerCase();
  const clean = raw.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!clean) throw new LambdaError('Function name is required', 'BAD_NAME');
  return clean;
}

/**
 * Resolve a request path (or a bare name) to a lambda name.
 *
 * `/api/fn/http-tested` -> `http-tested`
 * `/fn/http-tested`     -> `http-tested`
 * `tools/echo`          -> `tools-echo`
 */
export function lambdaTarget(name) {
  const raw = String(name ?? '').trim().replace(/^\/?fn\//, '');
  return normalizeLambdaName(raw);
}

const START = 'const __orbitStarted = Date.now();';

const FINISH = `
let __orbitHandler = null;
if (typeof __default !== 'undefined') {
  __orbitHandler =
    typeof __default === 'function'
      ? __default
      : __default && typeof __default.fetch === 'function'
        ? __default.fetch.bind(__default)
        : null;
} else if (typeof fetch === 'function' && fetch !== globalThis.fetch) {
  __orbitHandler = fetch;
}
if (typeof __orbitHandler !== 'function') {
  throw new Error('lambda does not export fetch/default');
}

const __orbitResponse = await __orbitHandler(__request);
let __orbitResult;
if (
  __orbitResponse &&
  typeof __orbitResponse === 'object' &&
  typeof __orbitResponse.status === 'number' &&
  typeof __orbitResponse.text === 'function'
) {
  let __orbitBody = '';
  try {
    if (typeof __orbitResponse.arrayBuffer === 'function') {
      __orbitBody = new TextDecoder().decode(await __orbitResponse.arrayBuffer());
    } else {
      __orbitBody = await __orbitResponse.text();
    }
  } catch {}
  const __orbitHeaders = {};
  try {
    __orbitResponse.headers.forEach((value, key) => {
      __orbitHeaders[String(key).toLowerCase()] = String(value);
    });
  } catch {
    const type = __orbitResponse.headers && typeof __orbitResponse.headers.get === 'function'
      ? __orbitResponse.headers.get('content-type')
      : '';
    if (type) __orbitHeaders['content-type'] = String(type);
  }
  __orbitResult = { status: __orbitResponse.status, headers: __orbitHeaders, body: __orbitBody };
} else if (typeof __orbitResponse === 'string') {
  __orbitResult = {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    body: __orbitResponse,
  };
} else if (
  __orbitResponse &&
  typeof __orbitResponse === 'object' &&
  typeof __orbitResponse.status === 'number'
) {
  __orbitResult = {
    status: __orbitResponse.status,
    headers: __orbitResponse.headers && typeof __orbitResponse.headers === 'object'
      ? __orbitResponse.headers
      : {},
    body:
      typeof __orbitResponse.body === 'string'
        ? __orbitResponse.body
        : JSON.stringify(__orbitResponse.body ?? null),
  };
} else {
  __orbitResult = {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(__orbitResponse ?? null),
  };
}
__orbitResult.ok = __orbitResult.status >= 200 && __orbitResult.status < 400;
__orbitResult.durationMs = Math.max(0, Date.now() - __orbitStarted);
return __orbitResult;
`;

/**
 * Turn an ES-module-style lambda into a function body.
 *
 * Supported forms are the ones used in this repository:
 *   export default { async fetch(request) { ... } }
 *   export default async function fetch(request) { ... }
 *   export async function fetch(request) { ... }
 *   export const fetch = ...
 *
 * @param {string} source
 * @returns {string}
 */
export function prepareLambdaSource(source) {
  let code = String(source ?? '').replace(/^\uFEFF/, '');
  if (!code.trim()) throw new LambdaError('Lambda source is empty.', 'BAD_SOURCE');
  if (new TextEncoder().encode(code).length > MAX_SOURCE_BYTES) {
    throw new LambdaError('Lambda source exceeds 8 MB.', 'SOURCE_TOO_LARGE');
  }
  if (/^\s*import\s/m.test(code) || /^\s*export\s+\*\s+from\s/m.test(code)) {
    throw new LambdaError('Lambdas must be self-contained; imports are not available.', 'BAD_SOURCE');
  }
  if (/\brequire\s*\(/.test(code)) {
    throw new LambdaError('Lambdas must be self-contained; require() is not available.', 'BAD_SOURCE');
  }

  code = code.replace(/^\s*export\s+default\s+/m, 'const __default = ');
  code = code.replace(/^\s*export\s+(async\s+)?function\s+/gm, '$1function ');
  code = code.replace(/^\s*export\s+(const|let|var)\s+/gm, '$1 ');
  code = code.replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '');

  if (/^\s*export\b/m.test(code)) {
    throw new LambdaError('Unsupported export syntax in lambda.', 'BAD_SOURCE');
  }
  return code;
}

async function noCall() {
  throw new LambdaError('call() is not available in this context.', 'CALL_UNAVAILABLE');
}

/**
 * Evaluate a lambda and normalize its response.
 *
 * @param {{source: string, request?: Object, call?: Function}} options
 * @returns {Promise<{status: number, headers: Object, body: string, ok: boolean, durationMs: number}>}
 */
export async function evaluateLambda({ source, request = {}, call } = {}) {
  const prepared = prepareLambdaSource(source);
  const body = `"use strict";\n${START}\nreturn (async () => {\n${prepared}\n${FINISH}\n})();`;
  let fn;
  try {
    fn = new Function('__request', 'Response', 'call', body);
  } catch (error) {
    throw new LambdaError(`Lambda did not compile: ${error.message}`, 'BAD_SOURCE');
  }
  return await fn(
    request && typeof request === 'object' ? request : {},
    LambdaResponse,
    typeof call === 'function' ? call : noCall,
  );
}
