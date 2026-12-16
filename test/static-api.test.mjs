import 'fake-indexeddb/auto';
import test, { before } from './harness.mjs';
import assert from 'node:assert/strict';

// Keep the browser event bridge from opening a cross-tab channel in Node.
globalThis.BroadcastChannel = undefined;

const { handleStaticRequest, clearStaticStore } = await import('../client/lib/static-api.js');
const { appendBrowserEvent, subscribeBrowserEvents } = await import('../client/lib/browser-events.js');
const { dbPut, STORES } = await import('../client/lib/browser-db.js');
const { setServiceWorkerFactory, resetServiceManagerForTests } = await import('../client/lib/service-manager.js');
const { createFakeWorkerFactory, waitFor } = await import('./fake-service-worker.mjs');

before(async () => {
  await clearStaticStore();
});

test('state round-trips through IndexedDB and records a state.set event', async () => {
  const saved = await handleStaticRequest('/api/state/theme.mode', {
    method: 'PUT',
    body: { value: 'dark' },
  });
  assert.equal(saved.key, 'theme.mode');
  assert.equal(saved.value, 'dark');
  assert.ok(saved.updatedAt);

  const read = await handleStaticRequest('/api/state/theme.mode');
  assert.equal(read.value, 'dark');

  const all = await handleStaticRequest('/api/state?prefix=theme');
  assert.equal(all['theme.mode'].value, 'dark');

  const events = await handleStaticRequest('/api/events?type=state.set');
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].payload.key, 'theme.mode');
});

test('events are append-only, idempotent and visible on the local bus', async () => {
  const seen = [];
  const stop = subscribeBrowserEvents(event => seen.push(event));
  try {
    const first = await handleStaticRequest('/api/events', {
      method: 'POST',
      body: { type: 'test.ping', payload: { n: 1 }, source: 't', idempotencyKey: 'k1' },
    });
    const duplicate = await handleStaticRequest('/api/events', {
      method: 'POST',
      body: { type: 'test.ping', payload: { n: 2 }, source: 't', idempotencyKey: 'k1' },
    });
    assert.equal(first.event.id, duplicate.event.id);
    assert.equal(first.event.payload.n, 1);

    const second = await handleStaticRequest('/api/events', {
      method: 'POST',
      body: { type: 'test.ping', payload: { n: 2 }, source: 't' },
    });
    const replay = await handleStaticRequest(`/api/events?after=${first.event.id}&type=test.ping`);
    assert.equal(replay.events.length, 1);
    assert.equal(replay.events[0].id, second.event.id);

    assert.deepEqual(seen.map(event => event.payload.n), [1, 2]);
    const one = await handleStaticRequest(`/api/events/${first.event.id}`);
    assert.equal(one.event.id, first.event.id);
  } finally {
    stop();
  }
});

test('commands are fire-and-forget and derivable by correlationId', async () => {
  const created = await handleStaticRequest('/api/commands', {
    method: 'POST',
    body: { action: 'refresh', value: { all: true }, correlationId: 'corr-1' },
  });
  assert.equal(created.command.status, 'requested');
  assert.equal(created.command.correlationId, 'corr-1');

  await appendBrowserEvent({
    type: 'command.completed',
    source: 'worker',
    correlationId: 'corr-1',
    payload: { action: 'refresh', result: { ok: true } },
  });
  const status = await handleStaticRequest('/api/commands/corr-1');
  assert.equal(status.command.status, 'done');
  assert.equal(status.command.result.result.ok, true);
});

test('log.appended events surface through /api/logs', async () => {
  await appendBrowserEvent({
    type: 'log.appended',
    source: 'test',
    payload: { level: 'warn', message: 'careful', data: { code: 7 } },
  });
  const { logs } = await handleStaticRequest('/api/logs?level=warn');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].msg, 'careful');
  assert.equal(logs[0].data.code, 7);
});

test('entities, messages and inbox work against IndexedDB', async () => {
  const created = await handleStaticRequest('/api/entities', {
    method: 'POST',
    body: { name: 'Alice', kind: 'person' },
  });
  const entityId = created.entity.id;
  assert.equal(created.entity.name, 'Alice');

  const sent = await handleStaticRequest(`/api/entities/${entityId}/messages`, {
    method: 'POST',
    body: { msgId: 'msg-00000001', direction: 'out', text: 'hello there' },
  });
  assert.equal(sent.message.text, 'hello there');
  assert.equal(sent.message.status, 'queued');

  const dup = await handleStaticRequest(`/api/entities/${entityId}/messages`, {
    method: 'POST',
    body: { msgId: 'msg-00000001', direction: 'out', text: 'hello there' },
  });
  assert.equal(dup.duplicate, true);

  const updated = await handleStaticRequest(
    `/api/entities/${entityId}/messages/msg-00000001/status`,
    { method: 'POST', body: { status: 'delivered', endpointId: 'ep-1' } },
  );
  assert.equal(updated.message.status, 'delivered');

  const inbox = await handleStaticRequest('/api/inbox');
  assert.equal(inbox.threads.length, 1);
  assert.equal(inbox.threads[0].preview, 'hello there');

  const thread = await handleStaticRequest(`/api/inbox/entity:${entityId}`);
  assert.equal(thread.thread.messages.length, 1);
  assert.equal(thread.thread.messages[0].status, 'delivered');

  await handleStaticRequest(`/api/inbox/entity:${entityId}/read`, { method: 'POST' });
  const unread = await handleStaticRequest('/api/inbox?unread=1');
  assert.equal(unread.threads.length, 0);
});

test('filesystem supports put/get/ls/move/revisions/revert/delete in IndexedDB', async () => {
  const first = await handleStaticRequest('/api/fs/node', {
    method: 'PUT',
    body: { path: '/work/notes.md', kind: 'file', content: 'one' },
  });
  assert.equal(first.node.path, '/work/notes.md');
  assert.equal(first.node.version, 1);
  assert.ok(first.node.hash);

  const second = await handleStaticRequest('/api/fs/node', {
    method: 'PUT',
    body: { path: '/work/notes.md', kind: 'file', content: 'two', version: 1 },
  });
  assert.equal(second.node.version, 2);

  await assert.rejects(
    () =>
      handleStaticRequest('/api/fs/node', {
        method: 'PUT',
        body: { path: '/work/notes.md', kind: 'file', content: 'stale', version: 1 },
      }),
    error => error.code === 'VERSION_CONFLICT',
  );

  const tree = await handleStaticRequest('/api/fs/tree?path=/work&content=0');
  assert.equal(tree.nodes.length, 2);
  assert.equal(tree.nodes.some(node => node.content !== undefined), false);

  const listing = await handleStaticRequest('/api/fs?path=/work');
  assert.equal(listing.node.kind, 'dir');
  assert.equal(listing.children.length, 1);

  const revisions = await handleStaticRequest('/api/fs/revisions?path=/work/notes.md');
  assert.equal(revisions.revisions.length, 2);
  assert.equal(revisions.revisions[0].version, 2);
  assert.equal(revisions.revisions[0].content, undefined);

  const reverted = await handleStaticRequest('/api/fs/revert', {
    method: 'POST',
    body: { path: '/work/notes.md', version: 1, currentVersion: 2 },
  });
  assert.equal(reverted.node.content, 'one');
  assert.equal(reverted.node.version, 3);

  const moved = await handleStaticRequest('/api/fs/move', {
    method: 'POST',
    body: { from: '/work/notes.md', to: '/work/archive/notes.md' },
  });
  assert.equal(moved.node.path, '/work/archive/notes.md');
  assert.equal(await handleStaticRequest('/api/fs/node?path=/work/notes.md').catch(e => e.code), 'NOT_FOUND');

  await handleStaticRequest('/api/fs/node?path=/work/archive/notes.md', { method: 'DELETE' });
  const remaining = await handleStaticRequest('/api/fs/tree?path=/work');
  assert.equal(remaining.nodes.some(node => node.path === '/work/archive/notes.md'), false);
});

test('collections page, vault redaction and search read browser documents', async () => {
  await dbPut(STORES.documents, {
    key: 'contacts/c1',
    collection: 'contacts',
    id: 'c1',
    doc: { id: 'c1', name: 'Bob Reach', email: 'bob@example.test', updatedAt: '2026-01-02T00:00:00.000Z' },
  });
  await dbPut(STORES.documents, {
    key: 'secrets/s1',
    collection: 'secrets',
    id: 's1',
    doc: { id: 's1', title: 'Mail', username: 'bob', secret: 'hunter2' },
  });

  const contacts = await handleStaticRequest('/api/contacts?q=bob');
  assert.equal(contacts.contacts.length, 1);
  assert.equal(contacts.contacts[0].name, 'Bob Reach');

  const vault = await handleStaticRequest('/api/vault');
  assert.equal(vault.secrets.length, 1);
  assert.equal('secret' in vault.secrets[0], false);

  const revealed = await handleStaticRequest('/api/vault/s1/reveal', { method: 'POST' });
  assert.equal(revealed.secret.value, 'hunter2');
  assert.equal(revealed.secret.username, 'bob');

  const found = await handleStaticRequest('/api/library/search?q=bob');
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].title, 'Bob Reach');
});

test('functions are /fn lambda nodes with browser evaluation, runs and tests', async () => {
  const saved = await handleStaticRequest('/api/code/functions/http-echo', {
    method: 'PUT',
    body: {
      source: 'export default { async fetch() { return Response.json({ ok: true }); } };',
      backend: 'native',
      enabled: true,
    },
  });
  assert.equal(saved.function.name, 'http-echo');
  assert.equal(saved.function.version, 1);

  const callerSource =
    'export default { async fetch(request) {' +
    " const inner = await call('/fn/http-echo', { method: 'GET' });" +
    ' return Response.json({ innerStatus: inner.status, inner: JSON.parse(inner.body), n: request.query.n ?? null });' +
    ' } };';
  const caller = await handleStaticRequest('/api/code/functions/http-caller', {
    method: 'PUT',
    body: { source: callerSource },
  });
  assert.equal(caller.function.name, 'http-caller');
  assert.equal(caller.function.backend, 'native');

  const listed = await handleStaticRequest('/api/code/functions');
  assert.deepEqual(
    listed.functions.map(fn => fn.name).sort(),
    [
      'http-caller',
      'http-echo',
      'web-rewrite',
      'web-select',
      'web-tokenize',
      'wiki-strip',
      'wiki-terms',
    ],
  );

  const { invokeHttpFunction } = await import('../client/lib/browser-functions.js');
  const response = await invokeHttpFunction('http-caller', {
    method: 'GET',
    query: { n: '7' },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    innerStatus: 200,
    inner: { ok: true },
    n: '7',
  });
  assert.equal(response.headers['x-orbit-steps'], '2');
  assert.equal(response.headers['x-orbit-trace'], 'http-caller>http-echo');

  const runs = await handleStaticRequest('/api/code/runs?name=http-caller&limit=1');
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].steps, 2);
  assert.deepEqual(runs.runs[0].trace, [{ from: 'http-caller', target: 'http-echo' }]);

  const tested = await handleStaticRequest('/api/code/test', {
    method: 'POST',
    body: {
      name: 'http-tested',
      source: 'export default { async fetch() { return Response.json({ ok: true }); } };',
      expect: { json: { ok: true } },
    },
  });
  assert.equal(tested.test.ok, true);
  assert.equal(tested.result.status, 200);

  const failing = await handleStaticRequest('/api/code/test', {
    method: 'POST',
    body: {
      name: 'http-tested',
      source: 'export default { async fetch() { return Response.json({ ok: false }); } };',
      expect: { json: { ok: true } },
    },
  });
  assert.equal(failing.test.ok, false);
  assert.ok(failing.test.checks.some(check => check.ok === false && /JSON body/.test(check.label)));

  const repeat = await handleStaticRequest('/api/code/test', {
    method: 'POST',
    body: {
      name: 'http-tested',
      source: 'export default { async fetch() { return Response.json({ ok: false }); } };',
    },
  });
  assert.equal(repeat.test.version, failing.test.version);
  assert.equal(repeat.test.ok, true);

  const summary = await handleStaticRequest('/api/code/tests/summary?name=http-tested');
  assert.equal(summary.summary.total, 3);
  assert.equal(summary.summary.passed, 2);
  assert.equal(summary.summary.passRate, 2 / 3);
  assert.equal(summary.summary.streak, 1);

  const history = await handleStaticRequest('/api/code/tests?name=http-tested&limit=5');
  assert.equal(history.tests.length, 3);
  assert.equal(history.tests[0].ok, true);

  const badSource = await handleStaticRequest('/api/code/test', {
    method: 'POST',
    body: {
      name: 'http-needs-import',
      source: "import fs from 'node:fs'; export default { async fetch() { return Response.json({}); } };",
    },
  });
  assert.equal(badSource.test.ok, false);
  assert.match(badSource.test.error, /self-contained/);

  const missing = await handleStaticRequest('/api/code/functions/nope').catch(error => error);
  assert.equal(missing.code, 'NOT_FOUND');
  assert.equal(missing.status, 404);

  await handleStaticRequest('/api/code/functions/http-caller', { method: 'DELETE' });
  await assert.rejects(
    () => handleStaticRequest('/api/code/functions/http-caller'),
    error => error.code === 'NOT_FOUND',
  );
});

test('assistant answers from local counts and search', async () => {
  const state = await handleStaticRequest('/api/assistant?limit=5');
  assert.equal(state.overview.stats.counts.contacts, 1);

  const answer = await handleStaticRequest('/api/assistant', {
    method: 'POST',
    body: { question: 'Bob' },
  });
  assert.equal(answer.title, 'Local browser answer');
  assert.equal(answer.sources[0].label, 'Bob Reach');
});

test('browser state, logins, vault reveal and cookie jar live in IndexedDB', async () => {
  const config = await handleStaticRequest('/api/web/config');
  assert.equal(config.proxy, false);
  assert.match(config.searchUrl, /duckduckgo/);

  const saved = await handleStaticRequest('/api/browser/logins', {
    method: 'POST',
    body: { url: 'https://www.example.com/login', username: 'alice', password: 's3cret!' },
  });
  assert.equal(saved.login.domain, 'www.example.com');
  assert.equal(saved.login.username, 'alice');
  assert.equal(saved.login.created, true);

  const snapshot = await handleStaticRequest('/api/browser/logins?host=example.com');
  assert.equal(snapshot.host, 'example.com');
  assert.equal(snapshot.logins.length, 1);
  assert.equal(snapshot.logins[0].username, 'alice');
  assert.equal('value' in snapshot.logins[0], false);
  assert.equal(snapshot.totals.logins, 1);

  const vault = await handleStaticRequest('/api/vault');
  const loginRow = vault.secrets.find(row => row.domain === 'www.example.com');
  assert.ok(loginRow);
  assert.equal('value' in loginRow, false);
  assert.equal('secret' in loginRow, false);
  assert.equal('password' in loginRow, false);

  const revealed = await handleStaticRequest(`/api/vault/${encodeURIComponent(loginRow.id)}/reveal`, {
    method: 'POST',
  });
  assert.equal(revealed.secret.value, 's3cret!');
  assert.equal(revealed.secret.username, 'alice');
  assert.equal(revealed.secret.domain, 'www.example.com');

  const { storeSetCookies, cookieHeaderFor } = await import('../client/lib/browser-web.js');
  const stored = await storeSetCookies('https://www.example.com/login', [
    'session=abc123; Path=/; HttpOnly; Secure',
    'theme=dark; Path=/',
  ]);
  assert.equal(stored, 2);
  assert.equal(await cookieHeaderFor('https://www.example.com/account'), 'session=abc123; theme=dark');

  const withCookies = await handleStaticRequest('/api/browser/logins?host=www.example.com');
  assert.equal(withCookies.cookies, 2);
  assert.equal(withCookies.totals.cookies, 2);

  const cleared = await handleStaticRequest('/api/browser/cookies/clear', {
    method: 'POST',
    body: { host: 'www.example.com' },
  });
  assert.equal(cleared.removed, 2);
  assert.equal((await handleStaticRequest('/api/browser/state')).cookies, 0);

  await handleStaticRequest(`/api/browser/logins/${encodeURIComponent(saved.login.id)}`, {
    method: 'DELETE',
  });
  assert.equal((await handleStaticRequest('/api/browser/state')).logins, 0);
  await assert.rejects(
    () =>
      handleStaticRequest(`/api/browser/logins/${encodeURIComponent(saved.login.id)}`, {
        method: 'DELETE',
      }),
    error => error.status === 404,
  );
});

test('ingestion catalog, managed service workers, logs and GitHub disconnect work locally', async () => {
  const factory = createFakeWorkerFactory(({ worker, message, send }) => {
    const id = message.service?.id ?? worker.info.serviceId;
    if (message.type === 'start') {
      const now = new Date().toISOString();
      send({ type: 'ready', serviceId: id });
      send({ type: 'phase', serviceId: id, phase: 'running', at: now });
      send({ type: 'log', serviceId: id, level: 'info', message: 'fake cycle complete', data: { items: 1 }, at: now });
      send({
        type: 'cycle',
        serviceId: id,
        ok: true,
        at: now,
        startedAt: now,
        state: { cursor: 1 },
        stats: { items: 1 },
        note: 'Fake cycle',
        writes: [],
      });
      if (message.runOnce) send({ type: 'stopped', serviceId: id, aborted: false });
    } else if (message.type === 'stop') {
      send({ type: 'stopped', serviceId: id, aborted: true });
    }
  });
  setServiceWorkerFactory(factory);

  const state = await handleStaticRequest('/api/ingest');
  assert.equal(state.providers.length, 4);
  assert.equal(state.sources.length, 11);
  const wikipedia = state.providers.find(provider => provider.id === 'wikipedia');
  assert.equal(wikipedia.detail, 'Offline article dump');
  const gmail = state.sources.find(source => source.id === 'google.gmail');
  assert.equal(gmail.serviceId, 'ingest.google.gmail');

  const services = await handleStaticRequest('/api/services');
  assert.equal(services.services.length, 11);
  assert.equal(services.summary.total, 11);
  assert.equal(services.summary.runnable, 7);
  assert.equal(services.summary.enabled, 11);
  assert.equal(services.services.find(service => service.id === 'ingest.google.gmail').alive, false);

  const catalog = await handleStaticRequest('/api/ingest/catalog');
  assert.equal(catalog.providers.find(provider => provider.id === 'github').sources.includes('github.fetch'), true);

  const paused = await handleStaticRequest('/api/ingest/sources/google.gmail/enabled', {
    method: 'POST',
    body: { enabled: false },
  });
  assert.equal(paused.sources.find(source => source.id === 'google.gmail').status, 'paused');
  assert.equal(paused.sources.find(source => source.id === 'google.gmail').enabled, false);

  const run = await handleStaticRequest('/api/ingest/sources/google.gmail/run', { method: 'POST' });
  assert.equal(run.started, true);
  assert.equal(run.queued, false);
  assert.equal(run.oneShot, true);
  assert.equal(run.serviceId, 'ingest.google.gmail');

  const finished = await waitFor(async () => {
    const detail = await handleStaticRequest('/api/services/ingest.google.gmail');
    return detail.service?.status === 'stopped' && detail.service?.lastSuccessAt ? detail.service : null;
  });
  assert.equal(finished.desired, 'stopped');
  assert.deepEqual(finished.state, { cursor: 1 });

  const serviceLogs = await handleStaticRequest('/api/services/ingest.google.gmail/logs?limit=50');
  assert.ok(serviceLogs.logs.some(row => row.msg === 'fake cycle complete'));
  const logEvents = await handleStaticRequest('/api/events?type=log.appended&source=service:ingest.google.gmail');
  assert.ok(logEvents.events.some(event => event.payload.message === 'fake cycle complete'));

  const cleared = await handleStaticRequest('/api/services/ingest.google.gmail/logs', { method: 'DELETE' });
  assert.ok(cleared.removed > 0);
  assert.equal((await handleStaticRequest('/api/services/ingest.google.gmail/logs')).logs.length, 0);

  const enabled = await handleStaticRequest('/api/ingest/sources/google.gmail/enabled', {
    method: 'POST',
    body: { enabled: true },
  });
  assert.equal(enabled.sources.find(source => source.id === 'google.gmail').enabled, true);
  await waitFor(async () => {
    const detail = await handleStaticRequest('/api/services/ingest.google.gmail');
    return detail.service?.status === 'running' && detail.service?.phase === 'success' ? detail.service : null;
  });
  const afterEnable = await handleStaticRequest('/api/ingest');
  const gmailSource = afterEnable.sources.find(source => source.id === 'google.gmail');
  assert.equal(gmailSource.enabled, true);
  assert.equal(gmailSource.alive, true);

  const stopped = await handleStaticRequest('/api/services/ingest.google.gmail/stop', {
    method: 'POST',
    body: { reason: 'test stop' },
  });
  assert.equal(stopped.service.status, 'stopped');
  assert.equal(stopped.service.desired, 'stopped');

  const configured = await handleStaticRequest('/api/services/ingest.github.discover/config', {
    method: 'POST',
    body: { config: { perPage: 5 } },
  });
  assert.equal(configured.service.config.perPage, 5);
  const interval = await handleStaticRequest('/api/services/ingest.github.discover/interval', {
    method: 'POST',
    body: { intervalMs: 45_000 },
  });
  assert.equal(interval.service.intervalMs, 45_000);

  await assert.rejects(
    () => handleStaticRequest('/api/services/missing.service'),
    error => error.status === 404,
  );
  await assert.rejects(
    () => handleStaticRequest('/api/ingest/sources/wiki.articles/run', { method: 'POST' }),
    error => error.status === 400,
  );

  await assert.rejects(
    () => handleStaticRequest('/api/ingest/accounts/google/connect', { method: 'POST', body: {} }),
    error => error.code === 'NO_OAUTH_CLIENT',
  );

  const disconnected = await handleStaticRequest('/api/ingest/accounts/github/disconnect', {
    method: 'POST',
  });
  assert.equal(disconnected.status, 'not_connected');

  resetServiceManagerForTests();
});

test('camera captures persist as self-contained Photos documents', async () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const saved = await handleStaticRequest('/api/camera/captures', {
    method: 'POST',
    body: { dataUrl, width: 320, height: 200, kind: 'photo' },
  });
  assert.match(saved.photo.id, /^camera:/);
  assert.equal(saved.photo.type, 'photo');
  assert.equal(saved.photo.src, dataUrl);
  assert.equal(saved.photo.thumb, dataUrl);
  assert.equal(saved.photo.hasLocal, true);
  assert.equal(saved.photo.width, 320);

  const page = await handleStaticRequest('/api/photos?q=IMG_');
  assert.equal(page.photos.length, 1);
  assert.equal(page.photos[0].src, dataUrl);

  await assert.rejects(
    () =>
      handleStaticRequest('/api/camera/captures', {
        method: 'POST',
        body: { dataUrl: 'data:image/gif;base64,R0lGODlh' },
      }),
    error => error.status === 415,
  );
  await assert.rejects(
    () => handleStaticRequest('/api/camera/captures', { method: 'POST', body: { dataUrl: 'nope' } }),
    error => error.status === 400,
  );
});

test('repository test history routes read browser documents', async () => {
  await dbPut(STORES.documents, {
    key: 'test_runs/run-1',
    collection: 'test_runs',
    id: 'run-1',
    doc: {
      id: 'run-1',
      ok: true,
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
      todo: 0,
      durationMs: 120,
      createdAt: '2026-05-02T10:00:00.000Z',
      files: ['test/a.test.mjs'],
    },
  });
  await dbPut(STORES.documents, {
    key: 'test_runs/run-2',
    collection: 'test_runs',
    id: 'run-2',
    doc: {
      id: 'run-2',
      ok: false,
      total: 1,
      passed: 0,
      failed: 1,
      skipped: 0,
      todo: 0,
      durationMs: 80,
      createdAt: '2026-05-03T10:00:00.000Z',
      files: ['test/b.test.mjs'],
    },
  });
  await dbPut(STORES.documents, {
    key: 'test_cases/case-1',
    collection: 'test_cases',
    id: 'case-1',
    doc: {
      id: 'case-1',
      runId: 'run-2',
      file: 'test/b.test.mjs',
      name: 'fails',
      ok: false,
      error: 'boom',
      createdAt: '2026-05-03T10:00:01.000Z',
    },
  });

  const runs = await handleStaticRequest('/api/tests/runs?limit=10');
  assert.deepEqual(runs.runs.map(run => run.id), ['run-2', 'run-1']);
  const failed = await handleStaticRequest('/api/tests/runs?ok=false');
  assert.deepEqual(failed.runs.map(run => run.id), ['run-2']);

  const summary = await handleStaticRequest('/api/tests/summary');
  assert.equal(summary.summary.totalRuns, 2);
  assert.equal(summary.summary.passedRuns, 1);
  assert.equal(summary.summary.streak, 0);
  assert.equal(summary.summary.latest.id, 'run-2');

  const detail = await handleStaticRequest('/api/tests/runs/run-2');
  assert.equal(detail.run.ok, false);
  assert.equal(detail.cases[0].error, 'boom');
  await assert.rejects(
    () => handleStaticRequest('/api/tests/runs/missing'),
    error => error.status === 404,
  );
});

test('built-in lambdas seed once and /api/fn invokes them locally', async () => {
  const strip = await handleStaticRequest('/api/fn/wiki-strip', {
    method: 'POST',
    body: { text: "'''Hello''' [[Earth|world]]" },
  });
  assert.match(strip, /Hello/);
  assert.match(strip, /world/);

  await handleStaticRequest('/api/code/functions/json-echo', {
    method: 'PUT',
    body: {
      source:
        'export default { async fetch(request) {' +
        ' const body = request.body ? JSON.parse(request.body) : {};' +
        ' return Response.json({ echo: body, method: request.method, path: request.path });' +
        ' } };',
    },
  });
  const echoed = await handleStaticRequest('/api/fn/json-echo?x=1', {
    method: 'POST',
    body: { hello: 'world' },
  });
  assert.deepEqual(echoed.echo, { hello: 'world' });
  assert.equal(echoed.method, 'POST');
  assert.equal(echoed.path, '/api/fn/json-echo');
});
