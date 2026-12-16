import 'fake-indexeddb/auto';
import test from './harness.mjs';
import assert from 'node:assert/strict';

// Keep the browser sync store from opening a cross-tab channel in Node.
globalThis.BroadcastChannel = undefined;

const calls = [];
const serverState = new Map();
let reachable = false;

const jsonResponse = data => new Response(JSON.stringify(data), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

globalThis.fetch = async (url, options = {}) => {
  const method = options.method || 'GET';
  const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
  calls.push({ url: String(url), method, body });
  if (!reachable) throw new TypeError('Failed to fetch');
  const pathname = String(url);
  if (pathname.startsWith('/api/state/')) {
    const key = decodeURIComponent(pathname.slice('/api/state/'.length));
    if (method === 'GET') {
      const row = serverState.get(key);
      return jsonResponse(row ?? { key, value: null, updatedAt: null });
    }
    const updatedAt = new Date().toISOString();
    const row = { key, value: body?.value ?? null, updatedAt, eventId: `evt-${Date.now()}` };
    serverState.set(key, row);
    return jsonResponse(row);
  }
  if (pathname.startsWith('/api/test/page')) {
    return jsonResponse({ items: ['cached-row'], total: 1 });
  }
  throw new Error(`unexpected fetch ${method} ${pathname}`);
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(25);
  }
  throw new Error('condition was not met before timeout');
};

const { mongoAtom, flushStateWrites, localMirror } = await import('../client/lib/store.js');
const { readCachedState, readOutboxEntry, countOutbox, listOutbox } = await import('../client/lib/local-db.js');
const { cachedGet } = await import('../client/lib/read-cache.js');

test('failed state writes stay in IndexedDB and are not retried in a loop', async () => {
  const key = `offline-${Date.now()}`;
  const store = mongoAtom(key, 'default');
  await wait(100);
  assert.equal(store.get(), 'default');

  reachable = false;
  const putsBefore = calls.filter(c => c.method !== 'GET').length;
  store.set('offline-choice');

  await waitFor(async () => {
    const entry = await readOutboxEntry(key);
    return Boolean(entry && entry.attempts >= 1);
  });
  await waitFor(() => localMirror.get().status === 'offline');
  assert.equal(await countOutbox(), 1);

  const cached = await readCachedState(key);
  assert.equal(cached.value, 'offline-choice');
  assert.ok(cached.queuedAt);
  const queued = await readOutboxEntry(key);
  assert.equal(queued.value, 'offline-choice');
  assert.ok(queued.attempts >= 1);

  const failedPuts = calls.filter(c => c.method === 'PUT' && c.url.includes(key)).length;
  assert.ok(failedPuts >= 1);
  assert.ok(failedPuts - putsBefore <= 2);

  // No background retry timer: the call count must stay put while offline.
  await wait(500);
  assert.equal(calls.filter(c => c.method === 'PUT' && c.url.includes(key)).length, failedPuts);
  assert.equal(await countOutbox(), 1);
  assert.equal(localMirror.get().status, 'offline');
});

test('reconnecting flushes queued writes and settles the local mirror', async () => {
  const key = `flush-${Date.now()}`;
  const store = mongoAtom(key, 'default');
  await wait(100);

  reachable = false;
  store.set('queued-value');
  await waitFor(async () => {
    const entry = await readOutboxEntry(key);
    return Boolean(entry && entry.attempts >= 1);
  });
  await waitFor(() => localMirror.get().status === 'offline');
  assert.equal((await listOutbox()).some(row => row.key === key), true);

  reachable = true;
  await flushStateWrites();

  assert.equal(await countOutbox(), 0);
  assert.equal(await readOutboxEntry(key), null);
  assert.equal(serverState.get(key)?.value, 'queued-value');
  const settled = await readCachedState(key);
  assert.equal(settled.value, 'queued-value');
  assert.equal(settled.queuedAt, null);
  assert.ok(settled.updatedAt);
  assert.equal(localMirror.get().status, 'synced');
});

test('cached GET pages remain readable while the bridge is unreachable', async () => {
  reachable = true;
  const online = await cachedGet('/api/test/page?offline=1');
  assert.equal(online.fromCache, false);
  assert.deepEqual(online.data.items, ['cached-row']);

  reachable = false;
  const offline = await cachedGet('/api/test/page?offline=1');
  assert.equal(offline.fromCache, true);
  assert.deepEqual(offline.data.items, ['cached-row']);
  assert.ok(offline.cachedAt);
});
