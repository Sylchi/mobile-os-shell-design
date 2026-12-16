/**
 * Minimal test API for this repository.
 *
 * `node:test` does not exist under `bin/msr`, and the suite should report into
 * Mongo instead of only printing to a terminal. This harness implements the
 * parts the suite uses — `test`, `describe`/`it`, `before`, `after`,
 * `beforeEach`, `afterEach`, plus skip/todo — with no runtime dependencies.
 *
 * Tests register synchronously at import time; `runRegistered()` executes them
 * in registration order and returns serializable results. `test/run-file.mjs`
 * runs one file per process, so hooks stay file-scoped exactly like Node's
 * runner.
 */

const registry = {
  cases: [],
  before: [],
  after: [],
  beforeEach: [],
  afterEach: [],
};

let prefix = '';

/** Marks the single JSON line a child process sends back to the runner. */
export const RESULT_MARKER = '@@ORBIT_TEST_RESULT@@';

/** Error details small enough for a Mongo document and a terminal. */
export function serializeError(error) {
  if (!error) return null;
  const message = String(error.message ?? error);
  return {
    name: String(error.name ?? 'Error'),
    message: message.slice(0, 4000),
    stack: String(error.stack ?? `${error.name ?? 'Error'}: ${message}`).slice(0, 8000),
  };
}

/**
 * Register a test.
 *
 * @param {string} name
 * @param {Object|Function} [options] - `{ skip, todo, timeoutMs }` or the test body.
 * @param {Function} [fn]
 */
export function test(name, options, fn) {
  if (typeof options === 'function') {
    fn = options;
    options = {};
  }
  const config = options && typeof options === 'object' ? options : {};
  if (typeof fn !== 'function' && !config.skip && !config.todo) {
    throw new TypeError(`Test ${JSON.stringify(String(name))} needs a function body.`);
  }
  registry.cases.push({
    name: `${prefix}${String(name)}`,
    fn: typeof fn === 'function' ? fn : null,
    skip: Boolean(config.skip),
    todo: Boolean(config.todo),
    timeoutMs: Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : null,
  });
}

test.skip = (name, fn) => test(name, { skip: true }, fn);
test.todo = name => test(name, { todo: true });

/** Alias for `test`. */
export const it = test;

export default test;

/**
 * Group tests under a name prefix. The callback runs immediately so it may
 * contain `test` calls; async group callbacks are rejected because registration
 * happens at import time.
 */
export function describe(name, fn) {
  const previous = prefix;
  prefix = `${previous}${String(name)} > `;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      throw new TypeError('describe callbacks must register tests synchronously.');
    }
  } finally {
    prefix = previous;
  }
}

const addHook = kind => fn => {
  if (typeof fn !== 'function') throw new TypeError(`${kind} hook needs a function.`);
  registry[kind].push(fn);
};

export const before = addHook('before');
export const after = addHook('after');
export const beforeEach = addHook('beforeEach');
export const afterEach = addHook('afterEach');

/** Reset the registry (only useful when a process reuses this module). */
export function reset() {
  registry.cases.length = 0;
  for (const kind of ['before', 'after', 'beforeEach', 'afterEach']) {
    registry[kind].length = 0;
  }
  prefix = '';
}

function withTimeout(promise, timeoutMs, name) {
  if (!timeoutMs) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Test ${JSON.stringify(name)} timed out after ${timeoutMs} ms.`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const DEFAULT_TIMEOUT_MS = Number(process.env.ORBIT_TEST_TIMEOUT_MS) || 30_000;

/**
 * Execute every registered case.
 *
 * Hook failures are reported as synthetic failed cases so a broken suite is
 * never green. Todos and skips count as neither passed nor failed.
 *
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ cases: Array<Object>, ok: boolean }>}
 */
export async function runRegistered({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const results = [];
  let setupError = null;

  for (const hook of registry.before) {
    try {
      await hook();
    } catch (error) {
      setupError = error;
      break;
    }
  }

  if (setupError) {
    results.push({
      name: 'before hook',
      ok: false,
      durationMs: 0,
      error: serializeError(setupError),
    });
  }

  for (const item of registry.cases) {
    if (item.todo) {
      results.push({ name: item.name, ok: true, todo: true, durationMs: 0 });
      continue;
    }
    if (item.skip) {
      results.push({ name: item.name, ok: true, skipped: true, durationMs: 0 });
      continue;
    }
    if (setupError) {
      results.push({ name: item.name, ok: true, skipped: true, durationMs: 0 });
      continue;
    }

    const started = Date.now();
    let failure = null;
    try {
      for (const hook of registry.beforeEach) await hook();
      await withTimeout(
        Promise.resolve().then(() => item.fn({ name: item.name })),
        item.timeoutMs ?? timeoutMs,
        item.name,
      );
    } catch (error) {
      failure = error;
    }
    try {
      for (const hook of registry.afterEach) await hook();
    } catch (error) {
      failure ??= error;
    }

    results.push({
      name: item.name,
      ok: failure === null,
      durationMs: Math.max(0, Date.now() - started),
      ...(failure ? { error: serializeError(failure) } : {}),
    });
  }

  for (const hook of registry.after) {
    try {
      await hook();
    } catch (error) {
      results.push({
        name: 'after hook',
        ok: false,
        durationMs: 0,
        error: serializeError(error),
      });
    }
  }

  return { cases: results, ok: results.every(result => result.ok) };
}
