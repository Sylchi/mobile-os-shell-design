import 'fake-indexeddb/auto';
import test, { beforeEach, afterEach } from './harness.mjs';
import assert from 'node:assert/strict';

// Keep the browser event bridge from opening a cross-tab channel in Node.
globalThis.BroadcastChannel = undefined;

const { clearBrowserDb, dbGet, dbGetAll, dbPut, STORES } = await import('../client/lib/browser-db.js');
const manager = await import('../client/lib/service-manager.js');
const { PIPELINES } = await import('../client/lib/service-pipelines.js');
const { createFakeWorkerFactory, jsonResponse, waitFor } = await import('./fake-service-worker.mjs');

beforeEach(async () => {
  manager.resetServiceManagerForTests();
  await clearBrowserDb();
});

afterEach(() => {
  manager.resetServiceManagerForTests();
});

test('seeds catalog services into IndexedDB and preserves legacy preferences', async () => {
  await dbPut(STORES.documents, {
    key: 'ingest_sources/google.drive',
    collection: 'ingest_sources',
    id: 'google.drive',
    doc: { id: 'google.drive', enabled: false },
  });

  await manager.ensureServiceManager();
  const services = await manager.listServices();
  assert.equal(services.length, 11);
  assert.equal((await dbGetAll(STORES.services)).length, 11);

  const drive = services.find(service => service.id === 'ingest.google.drive');
  assert.equal(drive.sourceId, 'google.drive');
  assert.equal(drive.label, 'Drive');
  assert.equal(drive.desired, 'stopped');
  assert.equal(drive.autoStart, false);

  const discover = services.find(service => service.id === 'ingest.github.discover');
  assert.equal(discover.desired, 'running');
  assert.equal(discover.autoStart, false);
  assert.equal(discover.runnable, true);
  assert.equal(discover.pipeline, 'github.discover');
  assert.equal(discover.alive, false);

  const wiki = services.find(service => service.id === 'ingest.wiki.articles');
  assert.equal(wiki.runnable, false);
  assert.equal(manager.serviceIdForSource('wiki.articles'), 'ingest.wiki.articles');
  assert.equal(manager.sourceIdForService('ingest.wiki.articles'), 'wiki.articles');
  assert.equal(manager.getServiceDefinitionForSource('github.fetch').pipeline, 'github.fetch');

  await assert.rejects(
    () => manager.startService('ingest.google.photos'),
    error => error.code === 'NOT_RUNNABLE' && error.status === 400,
  );

  await manager.setServiceInterval('ingest.github.discover', 120_000);
  await manager.updateServiceConfig('ingest.github.discover', { perPage: 10 });
  await manager.setServiceEnabled('ingest.google.drive', true);

  // Simulate a page reload: in-memory manager resets, IndexedDB stays.
  manager.resetServiceManagerForTests();
  await manager.ensureServiceManager();
  const persisted = await manager.getService('ingest.github.discover');
  assert.equal(persisted.intervalMs, 120_000);
  assert.equal(persisted.config.perPage, 10);
  assert.equal(persisted.desired, 'running');
  assert.equal(persisted.autoStart, false);

  const enabledDrive = await waitFor(async () => {
    const current = await manager.getService('ingest.google.drive');
    return current?.status === 'error' ? current : null;
  });
  assert.equal(enabledDrive.desired, 'running');
  assert.match(enabledDrive.lastError, /Dedicated workers are unavailable/);

  await assert.rejects(
    () => manager.setServiceEnabled('ingest.github.discover', 'yes'),
    error => error.code === 'BAD_REQUEST',
  );
  await assert.rejects(
    () => manager.getService('does.not.exist').then(service => {
      if (!service) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND', status: 404 });
      return service;
    }),
    error => error.code === 'NOT_FOUND',
  );
});

test('GitHub discover and fetch pipelines run against fetch and return writes', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, options = {}) => {
      calls.push({ url: String(url), headers: options.headers ?? {} });
      if (String(url).includes('/repositories?')) {
        return jsonResponse([
          {
            id: 201,
            full_name: 'acme/widget',
            name: 'widget',
            owner: { login: 'acme' },
            default_branch: 'main',
            description: 'A widget',
            stargazers_count: 5,
            language: 'JavaScript',
            size: 10,
            html_url: 'https://github.com/acme/widget',
          },
        ]);
      }
      if (String(url).includes('/git/trees/main')) {
        return jsonResponse({
          sha: 'tree-sha',
          truncated: false,
          tree: [{ path: 'README.md', mode: '100644', type: 'blob', sha: 'abc123', size: 12 }],
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    };

    const logs = [];
    const controller = new AbortController();
    const baseCtx = {
      config: { githubToken: 'ghp_abcdefghijklmnop', perPage: 1 },
      state: { since: 100 },
      inputs: {},
      signal: controller.signal,
      log: (level, message, data) => logs.push({ level, message, data }),
    };

    const discovered = await PIPELINES['github.discover'].run(baseCtx);
    assert.equal(discovered.writes.length, 1);
    assert.equal(discovered.writes[0].collection, 'repos');
    assert.equal(discovered.writes[0].id, '201');
    assert.equal(discovered.writes[0].doc.full_name, 'acme/widget');
    assert.equal(discovered.state.since, 201);
    assert.equal(discovered.stats.discovered, 1);
    assert.equal(calls[0].headers.authorization, 'Bearer ghp_abcdefghijklmnop');
    assert.match(calls[0].url, /repositories\?since=100&per_page=1/);

    const repo = discovered.writes[0].doc;
    const fetched = await PIPELINES['github.fetch'].run({
      ...baseCtx,
      config: { ...baseCtx.config, maxEntries: 10 },
      inputs: { repos: [repo] },
    });
    const entry = fetched.writes.find(write => write.collection === 'tree_entries');
    assert.equal(entry.id, '201:README.md');
    assert.equal(entry.doc.repo, 'acme/widget');
    assert.equal(entry.doc.repoId, '201');
    const repoWrite = fetched.writes.find(write => write.collection === 'repos');
    assert.equal(repoWrite.doc.treeStatus, 'indexed');
    assert.equal(repoWrite.doc.fetchAttempts, 1);
    assert.equal(repoWrite.doc.entry_count, 1);
    assert.equal(fetched.stats.entries, 1);
    assert.ok(logs.some(line => /Discovered 1 repositories/.test(line.message)));

    globalThis.fetch = async () => jsonResponse({ message: 'Not Found' }, { status: 404 });
    const failed = await PIPELINES['github.fetch'].run({
      ...baseCtx,
      inputs: { repos: [{ id: 9, full_name: 'a/b', default_branch: 'main', fetchAttempts: 0 }] },
    });
    const failedRepo = failed.writes.find(write => write.collection === 'repos');
    assert.equal(failedRepo.doc.treeStatus, 'unavailable');
    assert.equal(failedRepo.doc.fetchAttempts, 1);
    assert.equal(failed.stats.failed, 1);

    controller.abort();
    await assert.rejects(
      () => PIPELINES['github.discover'].run(baseCtx),
      error => error.code === 'ABORTED',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker lifecycle persists writes, logs, state and clean stop', async () => {
  const factory = createFakeWorkerFactory(({ worker, message, send }) => {
    const id = message.service?.id ?? worker.info.serviceId;
    if (message.type === 'start') {
      const now = new Date().toISOString();
      send({ type: 'ready', serviceId: id });
      send({ type: 'phase', serviceId: id, phase: 'running', at: now });
      send({ type: 'log', serviceId: id, level: 'info', message: 'cycle started', data: { n: 1 }, at: now });
      send({
        type: 'cycle',
        serviceId: id,
        ok: true,
        at: now,
        startedAt: now,
        state: { since: 42 },
        stats: { discovered: 2 },
        note: 'Cursor 42',
        writes: [{ collection: 'repos', id: 'r1', doc: { id: 'r1', full_name: 'a/b' } }],
        intervalMs: 60_000,
      });
    } else if (message.type === 'stop') {
      send({ type: 'stopped', serviceId: id, aborted: true });
    }
  });
  manager.setServiceWorkerFactory(factory);
  await manager.ensureServiceManager();

  const started = await manager.startService('ingest.github.discover');
  assert.equal(started.desired, 'running');
  assert.equal(started.autoStart, true);
  assert.equal(started.status, 'running');
  assert.equal(factory.workers.length, 1);
  assert.equal(factory.workers[0].info.serviceId, 'ingest.github.discover');

  const service = await waitFor(async () => {
    const current = await manager.getService('ingest.github.discover');
    return current?.phase === 'success' && current.runCount === 1 ? current : null;
  });
  assert.equal(service.status, 'running');
  assert.deepEqual(service.state, { since: 42 });
  assert.deepEqual(service.stats, { discovered: 2 });
  assert.equal(service.note, 'Cursor 42');
  assert.equal(service.alive, true);
  assert.ok(service.lastHeartbeatAt);

  const repo = await dbGet(STORES.documents, 'repos/r1');
  assert.equal(repo.doc.full_name, 'a/b');

  const logs = await manager.getServiceLogs('ingest.github.discover');
  assert.ok(logs.some(line => line.msg === 'cycle started' && line.level === 'info'));
  assert.ok(logs.some(line => line.msg === 'Starting service worker.'));

  const triggered = await manager.triggerService('ingest.github.discover');
  assert.equal(triggered.triggered, true);
  assert.ok(factory.workers[0].posted.some(message => message.type === 'trigger'));

  await manager.setServiceInterval('ingest.github.discover', 30_000);
  assert.ok(factory.workers[0].posted.some(message => message.type === 'update' && message.intervalMs === 30_000));
  assert.equal((await manager.getService('ingest.github.discover')).intervalMs, 30_000);

  const stopped = await manager.stopService('ingest.github.discover');
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.desired, 'stopped');
  assert.equal(stopped.autoStart, false);
  assert.equal(stopped.alive, false);
  assert.equal(factory.workers[0].terminated, true);

  const afterLogs = await manager.getServiceLogs('ingest.github.discover');
  assert.ok(afterLogs.some(line => /Service stopped/.test(line.msg)));
  assert.equal((await manager.getService('ingest.github.discover')).phase, 'idle');

  const cleared = await manager.clearServiceLogs('ingest.github.discover');
  assert.ok(cleared.removed > 0);
  assert.equal((await manager.getServiceLogs('ingest.github.discover')).length, 0);
});

test('one-shot trigger runs a single cycle without enabling the service', async () => {
  const factory = createFakeWorkerFactory(({ worker, message, send }) => {
    const id = message.service?.id ?? worker.info.serviceId;
    if (message.type !== 'start') return;
    const now = new Date().toISOString();
    send({ type: 'ready', serviceId: id });
    send({ type: 'phase', serviceId: id, phase: 'running', at: now });
    send({
      type: 'cycle',
      serviceId: id,
      ok: true,
      at: now,
      startedAt: now,
      state: { lastFetchAt: now },
      stats: { fetched: 1 },
      writes: [],
    });
    if (message.runOnce) send({ type: 'stopped', serviceId: id, aborted: false });
  });
  manager.setServiceWorkerFactory(factory);
  await manager.ensureServiceManager();

  const result = await manager.triggerService('ingest.github.fetch');
  assert.equal(result.started, true);
  assert.equal(result.oneShot, true);
  assert.equal(result.triggered, false);

  const finished = await waitFor(async () => {
    const current = await manager.getService('ingest.github.fetch');
    return current?.status === 'stopped' && current?.lastSuccessAt ? current : null;
  });
  assert.equal(finished.desired, 'running');
  assert.equal(finished.autoStart, false);
  assert.equal(finished.phase, 'success');
  assert.equal(finished.runCount, 1);
  assert.equal(finished.alive, false);
  assert.equal((await manager.getService('ingest.github.fetch')).nextRunAt, null);
});

test('resumes desired-running services on boot and restarts crashed workers', async () => {
  const handler = ({ worker, message, send }) => {
    const id = message.service?.id ?? worker.info.serviceId;
    if (message.type === 'start') {
      send({ type: 'ready', serviceId: id });
      send({ type: 'phase', serviceId: id, phase: 'running', at: new Date().toISOString() });
    } else if (message.type === 'stop') {
      send({ type: 'stopped', serviceId: id, aborted: true });
    }
  };

  const firstFactory = createFakeWorkerFactory(handler);
  manager.setServiceWorkerFactory(firstFactory);
  await manager.ensureServiceManager();
  await manager.startService('ingest.github.discover');
  await waitFor(async () => {
    const current = await manager.getService('ingest.github.discover');
    return current?.status === 'running' && current.alive;
  });

  // Simulate a reload: in-memory manager resets, persisted state stays.
  const secondFactory = createFakeWorkerFactory(handler);
  manager.resetServiceManagerForTests();
  manager.setServiceWorkerFactory(secondFactory);
  await manager.ensureServiceManager();
  const resumed = await waitFor(async () => {
    const current = await manager.getService('ingest.github.discover');
    return current?.status === 'running' && current.alive ? current : null;
  });
  assert.equal(resumed.desired, 'running');
  assert.equal(secondFactory.workers.length, 1);
  assert.equal(secondFactory.workers[0].info.serviceId, 'ingest.github.discover');

  manager.setServiceManagerOptions({
    autoRestart: true,
    restartBaseDelayMs: 1,
    readyTimeoutMs: 500,
    stopTimeoutMs: 100,
  });
  secondFactory.workers[0].fail(new Error('boom'));

  const replacement = await waitFor(() => secondFactory.workers[1] ?? null, {
    timeoutMs: 1_500,
    label: 'replacement worker',
  });
  assert.equal(replacement.info.serviceId, 'ingest.github.discover');

  const recovered = await waitFor(async () => {
    const current = await manager.getService('ingest.github.discover');
    return current?.restartCount >= 1 && current?.status === 'running' && current?.alive ? current : null;
  }, { timeoutMs: 1_500, label: 'service recovery' });
  assert.equal(recovered.restartCount, 1);
  assert.ok(recovered.errorCount >= 1);
  assert.equal(recovered.lastError, null);
  const logs = await manager.getServiceLogs('ingest.github.discover');
  assert.ok(logs.some(line => /Service worker failed: boom/.test(line.msg)));
  assert.ok(logs.some(line => /Restarting worker in/.test(line.msg)));
});
