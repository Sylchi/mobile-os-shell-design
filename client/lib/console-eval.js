/**
 * Evaluate JavaScript inside the current window/global context.
 *
 * The Console app is part of the shell page, so `Function`/indirect `eval`
 * run in exactly the same realm as the UI: globals, DOM nodes, stores and
 * dynamically imported modules are all reachable. Top-level `await` and
 * explicit `return` are supported by falling back to an async function body.
 */

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const MAX_TEXT = 50_000;

const now = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

const isSyntaxError = error =>
  error instanceof SyntaxError || error?.name === 'SyntaxError';

function formatInner(value, quoteStrings, depth, seen) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return quoteStrings ? JSON.stringify(value) : value;
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return `ƒ ${value.name || 'anonymous'}()`;
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (typeof Element !== 'undefined' && value instanceof Element) {
    const id = value.id ? `#${value.id}` : '';
    const classes =
      typeof value.className === 'string' && value.className.trim()
        ? `.${value.className.trim().split(/\s+/).join('.')}`
        : '';
    return `<${value.tagName.toLowerCase()}${id}${classes}>`;
  }
  if (typeof Node !== 'undefined' && value instanceof Node) {
    return value.nodeType === 9 ? '#document' : `[${value.nodeName.toLowerCase()}]`;
  }
  if (typeof Window !== 'undefined' && value instanceof Window) return 'Window';
  if (typeof globalThis !== 'undefined' && value === globalThis) return 'globalThis';
  if (depth >= 4) return Array.isArray(value) ? '[Array]' : '[Object]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const limit = 50;
      const items = value
        .slice(0, limit)
        .map(item => formatInner(item, true, depth + 1, seen));
      if (value.length > limit) items.push(`… ${value.length - limit} more`);
      return `[${items.join(', ')}]`;
    }
    if (typeof Map !== 'undefined' && value instanceof Map) {
      const items = [...value.entries()]
        .slice(0, 20)
        .map(
          ([key, item]) =>
            `${formatInner(key, true, depth + 1, seen)} => ${formatInner(item, true, depth + 1, seen)}`,
        );
      return `Map(${value.size}) { ${items.join(', ')}${value.size > 20 ? ', …' : ''} }`;
    }
    if (typeof Set !== 'undefined' && value instanceof Set) {
      const items = [...value.values()]
        .slice(0, 20)
        .map(item => formatInner(item, true, depth + 1, seen));
      return `Set(${value.size}) { ${items.join(', ')}${value.size > 20 ? ', …' : ''} }`;
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    }
    if (value instanceof RegExp) return String(value);
    if (typeof Promise !== 'undefined' && value instanceof Promise) return 'Promise { … }';
    try {
      const jsonSeen = new WeakSet();
      const json = JSON.stringify(
        value,
        (_key, item) => {
          if (typeof item === 'bigint') return `${item}n`;
          if (typeof item === 'function') return `ƒ ${item.name || 'anonymous'}()`;
          if (typeof item === 'symbol') return item.toString();
          if (item && typeof item === 'object') {
            if (jsonSeen.has(item)) return '[Circular]';
            jsonSeen.add(item);
          }
          return item;
        },
        2,
      );
      if (json !== undefined) return json;
    } catch {
      // Fall through to String(value).
    }
    return String(value);
  } finally {
    seen.delete(value);
  }
}

/** Human-readable value for console output. */
export function formatValue(value, { quoteStrings = false } = {}) {
  const text = formatInner(value, quoteStrings, 0, new WeakSet());
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (truncated)` : text;
}

/** Format a returned value (strings are quoted like a REPL). */
export function formatResult(value) {
  return formatValue(value, { quoteStrings: typeof value === 'string' });
}

/** Format an exception for the error line. */
export function formatError(error) {
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`;
  if (typeof error === 'string') return error;
  return formatValue(error, { quoteStrings: true });
}

/**
 * Run `source` against `target` (default: the page's window/globalThis).
 * Console calls are captured while the expression or async script runs.
 *
 * @returns {Promise<{ok: true, value: unknown, logs: object[], durationMs: number, mode: string}
 *   | {ok: false, error: unknown, logs: object[], durationMs: number, mode: string}>}
 */
export async function evaluateInWindow(source, { target = globalThis, onConsole } = {}) {
  const code = String(source ?? '');
  const logs = [];
  const consoleObj = target?.console ?? globalThis.console;
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const original = {};
  for (const method of methods) {
    original[method] = consoleObj[method];
    consoleObj[method] = (...args) => {
      const entry = {
        level: method,
        text: args.map(arg => formatValue(arg)).join(' '),
      };
      logs.push(entry);
      try {
        onConsole?.(entry);
      } catch {
        // A listener error must not break evaluation.
      }
      try {
        original[method]?.apply(consoleObj, args);
      } catch {
        // Ignore a host console that cannot be mirrored.
      }
    };
  }

  const started = now();
  let mode = 'expression';
  try {
    let value;
    let expression = null;
    try {
      // Single expressions, including `await foo()` and object literals.
      expression = new AsyncFunction(`return (\n${code}\n);`);
    } catch (error) {
      if (!isSyntaxError(error)) throw error;
    }

    if (expression) {
      value = await expression.call(target);
    } else {
      mode = 'script';
      try {
        const globalEval = target?.eval;
        if (typeof globalEval !== 'function') {
          throw new SyntaxError('eval is not available in this context');
        }
        // Indirect eval keeps the script in the global scope and returns its
        // completion value (handles multi-statement scripts).
        value = await globalEval.call(target, code);
      } catch (error) {
        const message = String(error?.message ?? '');
        if (isSyntaxError(error) && /(await|return)/i.test(message)) {
          // Top-level await / return only parse inside an async function.
          mode = 'function';
          const body = new AsyncFunction(code);
          value = await body.call(target);
        } else {
          throw error;
        }
      }
    }

    return { ok: true, value, logs, durationMs: Math.round(now() - started), mode };
  } catch (error) {
    return { ok: false, error, logs, durationMs: Math.round(now() - started), mode };
  } finally {
    for (const method of methods) consoleObj[method] = original[method];
  }
}
