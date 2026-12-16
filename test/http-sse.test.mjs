import test, { before, after } from './harness.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DB = `os_shell_test_http_${process.pid}_${Date.now()}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const MSR = path.join(ROOT, 'bin', 'msr');

let server;
let baseUrl = '';
let serverLog = '';
let dbClient;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function dropTestDb() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
}

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${serverLog}`)), 10_000);
    const onData = chunk => {
      serverLog += chunk.toString();
      if (serverLog.includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', chunk => { serverLog += chunk.toString(); });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code}):\n${serverLog}`));
    });
  });
}

async function json(method, pathname, body, headers = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { status: response.status, headers: response.headers, data };
}

const SESSION_ID = 'http-workspace-session';
const AUTH = { cookie: `orbit_session=${SESSION_ID}` };
const authedJson = (method, pathname, body) => json(method, pathname, body, AUTH);

/**
 * Minimal SSE client over a raw TCP socket.
 *
 * qnode's `fetch` resolves headers but never surfaces a response body, and its
 * `http` client does not emit body chunks, so streaming is read off the wire
 * here instead. This also exercises the chunked writer in `server/sse.mjs`
 * without hiding it behind a browser API.
 */
async function openSse(pathname, headers = {}) {
  const target = new URL(baseUrl);
  const socket = net.connect(Number(target.port), target.hostname);
  const decoder = new TextDecoder();
  const frames = [];
  const responseHeaders = new Map();
  let status = 0;
  let head = '';
  let body = '';
  let ended = false;
  let failure = null;
  let notify = null;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const readyTimer = setTimeout(() => readyReject(new Error('SSE response headers timed out')), 5000);

  const signal = () => {
    const wake = notify;
    notify = null;
    wake?.();
  };

  const drainChunks = () => {
    while (true) {
      const lineEnd = head.indexOf('\r\n');
      if (lineEnd < 0) return;
      const size = Number.parseInt(head.slice(0, lineEnd), 16);
      if (!Number.isFinite(size)) {
        failure = new Error(`Bad chunk size: ${head.slice(0, lineEnd)}`);
        ended = true;
        return;
      }
      if (head.length < lineEnd + 2 + size + 2) return;
      if (size === 0) {
        head = head.slice(lineEnd + 2);
        ended = true;
        return;
      }
      body += head.slice(lineEnd + 2, lineEnd + 2 + size);
      head = head.slice(lineEnd + 2 + size + 2);
    }
  };

  socket.on('data', chunk => {
    head += decoder.decode(chunk, { stream: true });
    if (!status) {
      const split = head.indexOf('\r\n\r\n');
      if (split < 0) return;
      const [statusLine, ...lines] = head.slice(0, split).split('\r\n');
      status = Number(statusLine.split(' ')[1] ?? 0);
      for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          responseHeaders.set(
            line.slice(0, colon).toLowerCase(),
            line.slice(colon + 1).trim(),
          );
        }
      }
      head = head.slice(split + 4);
      clearTimeout(readyTimer);
      readyResolve();
    }
    if (responseHeaders.get('transfer-encoding') === 'chunked') drainChunks();
    else {
      body += head;
      head = '';
    }
    signal();
  });
  socket.on('error', error => {
    failure = error;
    ended = true;
    clearTimeout(readyTimer);
    readyReject(error);
    signal();
  });
  socket.on('close', () => {
    ended = true;
    signal();
  });

  socket.write(
    [
      `GET ${pathname} HTTP/1.1`,
      `Host: ${target.host}`,
      'Accept: text/event-stream',
      'Connection: keep-alive',
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      '',
      '',
    ].join('\r\n'),
  );

  await ready;

  const readFrame = async (timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const split = body.indexOf('\n\n');
      if (split >= 0) {
        const block = body.slice(0, split);
        body = body.slice(split + 2);
        if (!block || block.startsWith(':')) continue;
        const frame = { event: 'message', id: null, data: null };
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon >= 0 ? line.slice(0, colon) : line;
          const value = colon >= 0 ? line.slice(colon + 1).replace(/^ /, '') : '';
          if (field === 'event') frame.event = value;
          else if (field === 'id') frame.id = value;
          else if (field === 'data') dataLines.push(value);
        }
        try {
          frame.data = dataLines.length ? JSON.parse(dataLines.join('\n')) : null;
        } catch {
          frame.data = dataLines.join('\n');
        }
        frames.push(frame);
        return frame;
      }
      if (failure) throw failure;
      if (ended) throw new Error(`SSE stream ended; frames=${JSON.stringify(frames)}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`SSE frame timeout; frames=${JSON.stringify(frames)} buffer=${body}`);
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`SSE read timeout; frames=${JSON.stringify(frames)}`)),
          remaining,
        );
        notify = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };

  return {
    response: {
      status,
      headers: { get: name => responseHeaders.get(name.toLowerCase()) ?? null },
    },
    readFrame,
    async nextEvent(predicate, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`SSE event timeout; frames=${JSON.stringify(frames)}`);
        const frame = await readFrame(remaining);
        if (frame.event === 'event' && predicate(frame.data)) return frame;
      }
    },
    close() {
      socket.destroy();
    },
  };
}

before(async () => {
  await dropTestDb();
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(MSR, ['server/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ORBIT_WEB_PROXY_PORT: '0',
      MONGODB_DB: TEST_DB,
      MONGODB_URI: MONGO_URI,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForServer(server);
  dbClient = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await dbClient.connect();
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => { try { server.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      server.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  await dbClient?.close().catch(() => undefined);
  await dropTestDb().catch(() => undefined);
});

test('state HTTP API is backed by events and keeps one source of truth', async () => {
  const initial = await json('GET', '/api/state');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.state, {});

  const put = await json('PUT', '/api/state/theme.mode', { value: 'dark' });
  assert.equal(put.status, 200);
  assert.equal(put.data.key, 'theme.mode');
  assert.equal(put.data.value, 'dark');
  assert.ok(put.data.eventId);

  const post = await json('POST', '/api/state/theme.mode', { value: 'light' });
  assert.equal(post.status, 200);
  assert.equal(post.data.value, 'light');

  const fetched = await json('GET', '/api/state/theme.mode');
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.value, 'light');
  assert.equal(fetched.data.eventId, post.data.eventId);

  const listed = await json('GET', '/api/state');
  assert.equal(listed.data.state['theme.mode'], 'light');
  assert.ok(listed.data.updatedAt['theme.mode']);

  const history = await json('GET', '/api/events?type=state.set&subject=state:theme.mode');
  assert.equal(history.status, 200);
  assert.deepEqual(history.data.events.map(e => e.payload.value), ['dark', 'light']);
  assert.equal(history.data.events[1].id, post.data.eventId);

  const bad = await json('PUT', '/api/state/bad%20key', { value: 1 });
  assert.equal(bad.status, 400);
});

test('events, logs and commands are one append-only HTTP surface', async () => {
  const oldAt = '2019-06-01T12:00:00.000Z';
  const created = await json('POST', '/api/events', {
    type: 'smoke.http',
    source: 'http-test',
    subject: 'thing:1',
    at: oldAt,
    payload: { answer: 42 },
  });
  assert.equal(created.status, 201);
  const event = created.data.event;
  assert.equal(event.at, oldAt);
  assert.notEqual(event.recordedAt, oldAt);
  assert.equal(event.payload.answer, 42);

  const byId = await json('GET', `/api/events/${event.id}`);
  assert.equal(byId.status, 200);
  assert.deepEqual(byId.data.event, event);

  const listed = await json('GET', '/api/events?source=http-test&type=smoke.http');
  assert.equal(listed.status, 200);
  assert.ok(listed.data.events.some(e => e.id === event.id));

  const badBody = await json('POST', '/api/events', { type: '' });
  assert.equal(badBody.status, 400);
  const badCursor = await json('GET', '/api/events?after=not-valid');
  assert.equal(badCursor.status, 400);
  assert.equal(badCursor.data.code, 'BAD_CURSOR');

  const key = `http-idem-${Date.now()}`;
  const a = await json('POST', '/api/events', { type: 'smoke.idem', source: 'http-test', idempotencyKey: key });
  const b = await json('POST', '/api/events', { type: 'smoke.idem', source: 'http-test', idempotencyKey: key });
  assert.equal(a.data.event.id, b.data.event.id);

  const logged = await json('POST', '/api/events', {
    type: 'log.appended',
    source: 'http-test',
    payload: { level: 'error', message: 'http boom', data: { code: 500 } },
  });
  assert.equal(logged.status, 201);
  const logs = await json('GET', '/api/logs?source=http-test&level=error');
  assert.equal(logs.status, 200);
  assert.equal(logs.data.logs.length, 1);
  assert.equal(logs.data.logs[0].msg, 'http boom');

  const requested = await json('POST', '/api/commands', { action: 'device.ping', value: { n: 1 } });
  assert.equal(requested.status, 202);
  const command = requested.data.command;
  assert.equal(command.status, 'requested');
  assert.ok(command.correlationId);

  const pending = await json('GET', `/api/commands/${command.correlationId}`);
  assert.equal(pending.status, 200);
  assert.equal(pending.data.command.status, 'requested');

  const completed = await json('POST', '/api/events', {
    type: 'command.completed',
    source: 'worker',
    correlationId: command.correlationId,
    payload: { action: 'device.ping', result: { pong: true } },
  });
  assert.equal(completed.status, 201);

  const done = await json('GET', `/api/commands/${command.correlationId}`);
  assert.equal(done.data.command.status, 'done');
  assert.equal(done.data.command.result.result.pong, true);

  const allCommands = await json('GET', '/api/commands?limit=10');
  assert.ok(allCommands.data.commands.some(c => c.correlationId === command.correlationId && c.status === 'done'));

  assert.equal((await json('POST', '/api/commands', {})).status, 400);
  assert.equal((await json('GET', '/api/commands/does-not-exist')).status, 404);
});

test('SSE streams live events and resumes from Last-Event-ID in order', async () => {
  const live = await openSse('/api/events/stream');
  try {
    assert.equal(live.response.status, 200);
    assert.match(live.response.headers.get('content-type') || '', /text\/event-stream/);
    const hello = await live.readFrame();
    assert.equal(hello.event, 'hello');
    assert.ok(hello.data.now);

    const posted = await json('POST', '/api/events', {
      type: 'sse.live',
      source: 'sse-test',
      payload: { marker: Date.now() },
    });
    const frame = await live.nextEvent(event => event.type === 'sse.live' && event.id === posted.data.event.id);
    assert.equal(frame.id, posted.data.event.id);
    assert.equal(frame.data.payload.marker, posted.data.event.payload.marker);
  } finally {
    await live.close();
  }

  const first = await json('POST', '/api/events', { type: 'sse.resume', source: 'sse-resume', payload: { n: 1 } });
  const second = await json('POST', '/api/events', { type: 'sse.resume', source: 'sse-resume', payload: { n: 2 } });
  const third = await json('POST', '/api/events', { type: 'sse.resume', source: 'sse-resume', payload: { n: 3 } });

  const resumed = await openSse('/api/events/stream', { 'last-event-id': first.data.event.id });
  try {
    const hello = await resumed.readFrame();
    assert.equal(hello.event, 'hello');
    const gotSecond = await resumed.nextEvent(e => e.type === 'sse.resume' && e.payload?.n === 2);
    const gotThird = await resumed.nextEvent(e => e.type === 'sse.resume' && e.payload?.n === 3);
    assert.equal(gotSecond.id, second.data.event.id);
    assert.equal(gotThird.id, third.data.event.id);
    assert.ok(gotSecond.id < gotThird.id);

    const fourth = await json('POST', '/api/events', { type: 'sse.resume', source: 'sse-resume', payload: { n: 4 } });
    const gotFourth = await resumed.nextEvent(e => e.type === 'sse.resume' && e.payload?.n === 4);
    assert.equal(gotFourth.id, fourth.data.event.id);
  } finally {
    await resumed.close();
  }

  const badCursor = await fetch(`${baseUrl}/api/events/stream?after=bad`);
  assert.equal(badCursor.status, 400);
  await badCursor.text();
});

test('the unified SSE stream also reports personal-data collection changes', async () => {
  const stream = await openSse('/api/events/stream');
  try {
    await stream.readFrame(); // hello
    const db = dbClient.db(TEST_DB);
    const inserted = await db.collection('google_items').insertOne({
      service: 'gmail',
      title: 'Streamed',
      createdAt: new Date(),
    });
    const deadline = Date.now() + 8000;
    let found = null;
    while (Date.now() < deadline && !found) {
      const frame = await stream.readFrame(deadline - Date.now());
      if (
        frame.event === 'data' &&
        frame.data?.collection === 'google_items' &&
        frame.data?.operation === 'insert' &&
        frame.data?.id === String(inserted.insertedId)
      ) {
        found = frame;
      }
    }
    assert.ok(found, 'expected a data frame for the google_items insert');
    assert.equal(found.data.service, 'gmail');
  } finally {
    await stream.close();
  }
});

test('Drive text can become a workspace file and lambdas can be tested over HTTP', async () => {
  const db = dbClient.db(TEST_DB);
  await db.collection('auth_sessions').insertOne({
    _id: SESSION_ID,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3600_000),
    userAgent: 'http-test',
    credentialId: null,
  });

  const drive = await db.collection('google_items').insertOne({
    service: 'drive',
    externalId: 'drive-note-1',
    title: 'Test note',
    mimeType: 'text/markdown',
    body: '# hello orbit',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const imported = await authedJson('POST', '/api/fs/import', { id: String(drive.insertedId) });
  assert.equal(imported.status, 201);
  assert.equal(imported.data.node.path, '/work/Test-note');
  assert.equal(imported.data.node.content, '# hello orbit');

  const revisions = await authedJson('GET', '/api/fs/revisions?path=/work/Test-note');
  assert.equal(revisions.status, 200);
  assert.equal(revisions.data.revisions[0].version, 1);
  assert.equal(revisions.data.revisions[0].action, 'put');

  const indexOnly = await db.collection('google_items').insertOne({
    service: 'drive',
    externalId: 'drive-pdf-1',
    title: 'Index only',
    mimeType: 'application/pdf',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const rejected = await authedJson('POST', '/api/fs/import', { id: String(indexOnly.insertedId) });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.code, 'BAD_CONTENT');

  const source = 'export default { async fetch(request) { return Response.json({ ok: true, method: request.method }); } };';
  const passing = await authedJson('POST', '/api/code/test', {
    name: 'http-tested',
    source,
    expect: { status: 200, json: { ok: true, method: 'POST' } },
    method: 'POST',
  });
  assert.equal(passing.status, 200);
  assert.equal(passing.data.test.ok, true);
  assert.equal(passing.data.test.name, 'http-tested');
  assert.ok(passing.data.result.body.includes('"ok":true'));

  const failing = await authedJson('POST', '/api/code/test', {
    name: 'http-tested',
    source: 'export default { async fetch() { return Response.json({ ok: false }); } };',
    expect: { json: { ok: true } },
  });
  assert.equal(failing.status, 200);
  assert.equal(failing.data.test.ok, false);
  assert.ok(failing.data.test.checks.some(check => check.ok === false && /JSON body/.test(check.label)));

  const repeat = await authedJson('POST', '/api/code/test', {
    name: 'http-tested',
    source: 'export default { async fetch() { return Response.json({ ok: false }); } };',
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.data.test.version, failing.data.test.version);
  assert.equal(repeat.data.test.ok, true);
  assert.ok(repeat.data.test.checks.some(check => check.label === 'HTTP status under 400'));

  const summary = await authedJson('GET', '/api/code/tests/summary?name=http-tested');
  assert.equal(summary.status, 200);
  assert.equal(summary.data.summary.total, 3);
  assert.equal(summary.data.summary.passed, 2);
  assert.equal(summary.data.summary.passRate, 2 / 3);
  assert.equal(summary.data.summary.streak, 1);

  // The path selects the lambda and the server evaluates the stored source.
  const invoked = await authedJson('GET', '/api/fn/http-tested');
  assert.equal(invoked.status, 200);
  assert.deepEqual(invoked.data, { ok: false });

  await authedJson('PUT', '/api/code/functions/http-echo', {
    source: 'export default { async fetch() { return Response.json({ ok: true }); } };',
  });
  const caller = await authedJson('POST', '/api/code/test', {
    name: 'http-caller',
    source:
      'export default { async fetch(request) {' +
      " const inner = await call('/fn/http-echo', { method: 'GET' });" +
      ' return Response.json({ innerStatus: inner.status, inner: JSON.parse(inner.body), n: request.query.n ?? null });' +
      ' } };',
    expect: { json: { innerStatus: 200, inner: { ok: true }, n: null } },
  });
  assert.equal(caller.status, 200);
  assert.equal(caller.data.test.ok, true);

  const composed = await authedJson('GET', '/api/fn/http-caller?n=7');
  assert.equal(composed.status, 200);
  assert.deepEqual(composed.data, {
    innerStatus: 200,
    inner: { ok: true },
    n: '7',
  });

  const callerRuns = await authedJson('GET', '/api/code/runs?name=http-caller&limit=1');
  assert.equal(callerRuns.status, 200);
  assert.equal(callerRuns.data.runs[0].steps, 2);
  assert.deepEqual(callerRuns.data.runs[0].trace, [
    { from: 'http-caller', target: 'http-echo' },
  ]);

  const notSelfContained = await authedJson('POST', '/api/code/test', {
    name: 'http-needs-import',
    source: "import fs from 'node:fs'; export default { async fetch() { return Response.json({}); } };",
  });
  assert.equal(notSelfContained.status, 200);
  assert.equal(notSelfContained.data.test.ok, false);
  assert.match(notSelfContained.data.test.error, /self-contained/);

  const history = await authedJson('GET', '/api/code/tests?name=http-tested&limit=5');
  assert.equal(history.status, 200);
  assert.equal(history.data.tests.length, 3);
  assert.equal(history.data.tests[0].ok, true);

  const locked = await json('POST', '/api/code/test', { name: 'http-tested' });
  assert.equal(locked.status, 401);
});

test('web resource loading is a shell-origin POST that refuses private targets', async () => {
  const db = dbClient.db(TEST_DB);
  const sessionId = 'http-web-fetch-session';
  await db.collection('auth_sessions').insertOne({
    _id: sessionId,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3600_000),
    userAgent: 'http-web-test',
    credentialId: null,
  });
  const auth = { cookie: `orbit_session=${sessionId}` };

  try {
    const locked = await json('POST', '/api/web/fetch', { url: 'https://example.com/' });
    assert.equal(locked.status, 401);

    const empty = await json('POST', '/api/web/fetch', { urls: [] }, auth);
    assert.equal(empty.status, 400);
    assert.equal(empty.data.code, 'BAD_URL');

    const blocked = await json('POST', '/api/web/fetch', { url: 'http://127.0.0.1:9/' }, auth);
    assert.equal(blocked.status, 200);
    assert.equal(blocked.data.resources.length, 1);
    assert.equal(blocked.data.resources[0].status, 403);
    assert.match(blocked.data.resources[0].error, /Local addresses/);

    // The pipelined passes are seeded and callable by path.
    const selected = await authedJson('POST', '/api/fn/web-select', {
      html: '<img src="a.png"><link rel="stylesheet" href="/a.css">',
      base: 'https://example.com/dir/page.html',
    });
    assert.equal(selected.status, 200);
    assert.deepEqual(selected.data.resources.stylesheets, ['https://example.com/a.css']);
    assert.deepEqual(selected.data.resources.images, ['https://example.com/dir/a.png']);
  } finally {
    await db.collection('auth_sessions').deleteOne({ _id: sessionId });
  }
});

test('retired duplicate bus/config/state endpoints are gone', async () => {
  assert.equal((await json('GET', '/api/bus/stream')).status, 404);
  assert.equal((await json('GET', '/api/config')).status, 404);
  assert.equal((await json('GET', '/api/os/state')).status, 404);
  assert.ok(!serverLog.includes('schema warmup failed'), serverLog);
});
