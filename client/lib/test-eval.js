/**
 * Expectations for the built-in test runner.
 *
 * Kept free of Mongo/QuickJS imports so it can be unit-tested with plain Node.
 * `evaluateResult` turns a lambda response into a small, stored check list:
 * the pass/fail decision and the reason are recorded, not just a boolean.
 */

/** Parse a lambda body as JSON, returning `undefined` on failure. */
export function parseJsonBody(text) {
  try {
    return JSON.parse(String(text ?? ''));
  } catch {
    return undefined;
  }
}

/** Strict-ish structural equality for JSON values. */
export function jsonEqual(left, right) {
  if (left === right) return true;
  if (typeof left !== typeof right) return false;
  if (left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key, index) => key === rightKeys[index] && jsonEqual(left[key], right[key]),
    );
  }
  return false;
}

/**
 * Evaluate a response against an expectation.
 * @param {{ok?: boolean, status?: number, body?: string, timedOut?: boolean}} result
 * @param {Object|undefined|null} expect
 * @returns {{ok: boolean, checks: Array<{ok: boolean, label: string, detail?: string}>}}
 */
export function evaluateResult(result, expect) {
  const checks = [];
  const add = (ok, label, detail) => checks.push({ ok: Boolean(ok), label, ...(detail ? { detail } : {}) });

  if (expect === undefined || expect === null) {
    add(!result?.timedOut, 'Completed', result?.timedOut ? 'The function timed out.' : '');
    add(result?.ok, 'HTTP status under 400', `status ${result?.status ?? '?'}`);
  } else {
    if (expect.ok !== undefined) {
      add(Boolean(result?.ok) === Boolean(expect.ok), `ok is ${Boolean(expect.ok)}`);
    }
    if (expect.status !== undefined) {
      add(Number(result?.status) === Number(expect.status), `status is ${expect.status}`, `got ${result?.status}`);
    }
    if (expect.contains !== undefined) {
      const needle = String(expect.contains);
      add(String(result?.body ?? '').includes(needle), `body contains ${JSON.stringify(needle)}`);
    }
    if (expect.json !== undefined) {
      const parsed = parseJsonBody(result?.body);
      add(
        parsed !== undefined && jsonEqual(parsed, expect.json),
        'JSON body matches',
        parsed === undefined ? 'Body was not JSON.' : JSON.stringify(parsed).slice(0, 300),
      );
    }
    if (checks.length === 0) {
      add(result?.ok, 'HTTP status under 400', `status ${result?.status ?? '?'}`);
    }
  }

  return { ok: checks.length > 0 && checks.every(check => check.ok), checks };
}
