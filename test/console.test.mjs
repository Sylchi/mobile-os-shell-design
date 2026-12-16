import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  evaluateInWindow,
  formatError,
  formatResult,
  formatValue,
} from '../client/lib/console-eval.js';

test('expressions evaluate in the global context and await promises', async () => {
  const marker = `orbit-console-${Date.now()}`;
  const result = await evaluateInWindow('1 + 2');
  assert.equal(result.ok, true);
  assert.equal(result.value, 3);

  const assigned = await evaluateInWindow(`(() => { globalThis.__orbitTest = ${JSON.stringify(marker)}; return globalThis.__orbitTest; })()`);
  assert.equal(assigned.ok, true);
  assert.equal(globalThis.__orbitTest, marker);
  assert.equal((await evaluateInWindow('await Promise.resolve(globalThis.__orbitTest)')).value, marker);
  delete globalThis.__orbitTest;
});

test('scripts return completion values and async bodies support return', async () => {
  const script = await evaluateInWindow('const a = 4; const b = 5; a * b');
  assert.equal(script.ok, true);
  assert.equal(script.value, 20);

  const returned = await evaluateInWindow('const x = await Promise.resolve(7); return x * 6');
  assert.equal(returned.ok, true);
  assert.equal(returned.value, 42);
  assert.equal(returned.mode, 'function');
});

test('console output is captured per log level and restored afterwards', async () => {
  const original = console.log;
  const live = [];
  const result = await evaluateInWindow(
    `console.log('hello', 42); console.warn('careful'); console.error(new Error('nope')); 'done'`,
    { onConsole: entry => live.push(entry) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.value, 'done');
  assert.equal(console.log, original);
  assert.deepEqual(
    result.logs.map(log => log.level),
    ['log', 'warn', 'error'],
  );
  assert.equal(result.logs[0].text, 'hello 42');
  assert.equal(result.logs[1].text, 'careful');
  assert.match(result.logs[2].text, /^Error: nope/);
  assert.equal(live.length, 3);
});

test('runtime errors and syntax errors are returned with formatting helpers', async () => {
  const thrown = await evaluateInWindow('throw new TypeError("bad value")');
  assert.equal(thrown.ok, false);
  assert.match(formatError(thrown.error), /TypeError: bad value/);

  const syntax = await evaluateInWindow('function (');
  assert.equal(syntax.ok, false);
  assert.match(formatError(syntax.error), /SyntaxError/);
});

test('formatting handles primitives, circular objects and DOM-free values', () => {
  assert.equal(formatValue(undefined), 'undefined');
  assert.equal(formatValue(null), 'null');
  assert.equal(formatResult('hi'), '"hi"');
  assert.equal(formatValue({ a: 1 }), '{\n  "a": 1\n}');
  const circular = { name: 'loop' };
  circular.self = circular;
  assert.match(formatValue(circular), /Circular|loop/);
  const big = formatValue({ nested: { a: { b: { c: { d: 1 } } } } });
  assert.match(big, /"a"/);
});
