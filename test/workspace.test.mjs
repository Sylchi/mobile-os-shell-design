import test from './harness.mjs';
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateResult, jsonEqual, parseJsonBody } from '../lib/test-eval.js';
import { normalizeGoogleItem } from '../lib/schema.js';

test('test expectations record why a lambda passed or failed', () => {
  const passing = evaluateResult(
    { ok: true, status: 200, body: JSON.stringify({ answer: 42 }) },
    undefined,
  );
  assert.equal(passing.ok, true);
  assert.ok(passing.checks.every(check => check.ok));

  const status = evaluateResult({ ok: true, status: 200, body: '{}' }, { status: 201 });
  assert.equal(status.ok, false);
  assert.equal(status.checks[0].label, 'status is 201');

  const contains = evaluateResult({ ok: true, status: 200, body: 'hello orbit' }, { contains: 'orbit' });
  assert.equal(contains.ok, true);
  assert.equal(evaluateResult({ ok: true, status: 200, body: 'hello' }, { contains: 'orbit' }).ok, false);

  const json = evaluateResult(
    { ok: true, status: 200, body: JSON.stringify({ b: [1, 2], a: true }) },
    { json: { a: true, b: [1, 2] } },
  );
  assert.equal(json.ok, true);
  assert.equal(
    evaluateResult({ ok: true, status: 200, body: '{"a":1}' }, { json: { a: 2 } }).ok,
    false,
  );

  const timedOut = evaluateResult(
    { ok: false, status: 504, body: '', timedOut: true },
    undefined,
  );
  assert.equal(timedOut.ok, false);
  assert.ok(timedOut.checks.some(check => !check.ok && /Completed/.test(check.label)));
});

test('json comparison is structural and order independent', () => {
  assert.equal(jsonEqual({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }), true);
  assert.equal(jsonEqual([1, 2], [2, 1]), false);
  assert.equal(jsonEqual({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(jsonEqual(null, null), true);
  assert.equal(parseJsonBody('not json'), undefined);
});

test('drive rows keep the local content pointer', () => {
  const row = normalizeGoogleItem({
    service: 'drive',
    externalId: 'file-1',
    title: 'notes.md',
    mimeType: 'text/markdown',
    body: '# hello',
    contentHash: 'a'.repeat(64),
    contentPath: '/data/orbit-media/drive/file-1',
    contentMime: 'text/markdown',
    contentBytes: 7,
    contentStoredAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(row.contentHash, 'a'.repeat(64));
  assert.equal(row.contentMime, 'text/markdown');
  assert.equal(row.contentBytes, 7);
  assert.ok(row.contentStoredAt instanceof Date);
  assert.equal(row.body, '# hello');
});

test('drive files keep one stable path per Drive id', async () => {
  const dir = join(tmpdir(), `orbit-blobs-${process.pid}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  process.env.ORBIT_DRIVE_CACHE = dir;
  try {
    const { putDriveBlob, readDriveBlobText } = await import('../lib/drive-blobs.server.js');
    const encoder = new TextEncoder();
    const first = await putDriveBlob('file-one', encoder.encode('hello orbit'));
    const second = await putDriveBlob('file-two', encoder.encode('hello orbit'));

    // Identical bytes are still two logical Drive files with two identities.
    assert.equal(first.sha256, second.sha256);
    assert.notEqual(first.path, second.path);
    assert.match(first.path, /\/file-one$/);
    assert.match(second.path, /\/file-two$/);

    assert.equal(await readDriveBlobText('file-one'), 'hello orbit');
    assert.equal(await readDriveBlobText(first.path), 'hello orbit');

    // Editing a Drive file replaces its copy in place; the hash changes.
    const changed = await putDriveBlob('file-one', encoder.encode('hello again'));
    assert.equal(changed.path, first.path);
    assert.notEqual(changed.sha256, first.sha256);
    assert.equal(await readDriveBlobText('file-one'), 'hello again');

    await assert.rejects(() => putDriveBlob('../escape', encoder.encode('nope')), /Invalid Drive file id/);
    await assert.rejects(() => readDriveBlobText('missing-file'), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    delete process.env.ORBIT_DRIVE_CACHE;
  }
});

test('lambdas evaluate in memory and compose with call', async () => {
  const { evaluateLambda, lambdaTarget } = await import('../lib/lambda-eval.js');
  const calls = [];
  const call = async (target, request) => {
    calls.push({ target, request });
    return { status: 200, headers: {}, body: '{"inner":true}', ok: true, durationMs: 0 };
  };
  const out = await evaluateLambda({
    source:
      'export default { async fetch(request) {' +
      " const inner = await call('/fn/inner', { q: request.q });" +
      ' return Response.json({ got: JSON.parse(inner.body).inner, q: request.q });' +
      ' } };',
    request: { q: 'x' },
    call,
  });
  assert.equal(out.status, 200);
  assert.equal(out.ok, true);
  assert.deepEqual(JSON.parse(out.body), { got: true, q: 'x' });
  assert.deepEqual(calls, [{ target: '/fn/inner', request: { q: 'x' } }]);
  assert.equal(lambdaTarget('/fn/tools/echo'), 'tools-echo');
});

test('plain lambda results become JSON and imports are rejected', async () => {
  const { evaluateLambda } = await import('../lib/lambda-eval.js');
  const plain = await evaluateLambda({
    source: 'export default { async fetch() { return { ok: 1 }; } };',
  });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-type'], 'application/json; charset=utf-8');
  assert.deepEqual(JSON.parse(plain.body), { ok: 1 });
  let rejected;
  try {
    await evaluateLambda({ source: "import fs from 'node:fs'; export default async () => 1;" });
  } catch (error) {
    rejected = error;
  }
  assert.equal(rejected?.name, 'LambdaError');
  assert.equal(rejected?.code, 'BAD_SOURCE');
});
