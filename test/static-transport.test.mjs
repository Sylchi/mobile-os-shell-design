import test, { before, after } from './harness.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { upgrade } from '../server/websocket.mjs';
import { connectFirstPage, listCdpTargets, CdpError } from '../client/lib/cdp.js';
import { openRelayTunnel, relayHttp, relayPing, RELAY_DEFAULTS } from '../client/lib/relay.js';
import {
  cdpTargets,
  evaluateCdp,
  fetchViaRelay,
  pingRelay,
  transportConfig,
} from '../client/lib/transport.js';
import { apiGet, apiPost, ApiError } from '../client/lib/api-client.js';

const decoder = new TextDecoder();
const canWebSocket = typeof globalThis.WebSocket === 'function';

let server;
let baseUrl;
let wsUrl;

before(async () => {
  if (!canWebSocket) return;
  server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'page-1',
            type: 'page',
            title: 'Test page',
            url: 'http://example.test/',
            webSocketDebuggerUrl: `${wsUrl}/devtools/page/1`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  server.on('upgrade', (req, socket, head) => {
    const connection = upgrade(req, socket, head);
    if (!connection) return;
    const isCdp = String(req.url).startsWith('/devtools/page/');
    const pathHost = isCdp ? null : req.url;
    let tunneled = false;
    let targetHost = '';
    connection.on('message', (payload, isText) => {
      const text = decoder.decode(payload);
      if (isCdp) {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          return;
        }
        if (message.method === 'Runtime.evaluate') {
          if (message.params?.expression === 'boom') {
            connection.sendText(
              JSON.stringify({
                id: message.id,
                result: {
                  result: { type: 'object', subtype: 'error' },
                  exceptionDetails: { exception: { description: 'Error: boom' }, text: 'Uncaught' },
                },
              }),
            );
            return;
          }
          const value = message.params?.expression === '1+2' ? 3 : null;
          connection.sendText(
            JSON.stringify({ id: message.id, result: { result: { type: 'number', value } } }),
          );
          return;
        }
        if (message.method === 'Test.event') {
          connection.sendText(
            JSON.stringify({ method: 'Test.happened', params: { echo: message.params?.value ?? null } }),
          );
          connection.sendText(JSON.stringify({ id: message.id, result: {} }));
          return;
        }

        connection.sendText(JSON.stringify({ id: message.id, result: {} }));
        return;
      }

      // Emulates the real ws-bridge JSON contract.
      if (!tunneled) {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          message = null;
        }
        if (message?.cmd === 'ping') {
          connection.sendText(JSON.stringify({ event: 'pong' }));
          return;
        }
        if (message && 'host' in message) {
          targetHost = String(message.host);
          if (!message.host) {
            connection.sendText(JSON.stringify({ event: 'error', reason: 'no host' }));
            return;
          }
          if (!Number.isFinite(Number(message.port))) {
            connection.sendText(JSON.stringify({ event: 'error', reason: 'bad port' }));
            return;
          }
          if (targetHost === 'unreachable.test') {
            connection.sendText(JSON.stringify({ event: 'error', reason: 'socks failed' }));
            return;
          }
          tunneled = true;
          connection.sendText(JSON.stringify({ event: 'open' }));
          if (pathHost === '/echo') connection.sendText('ready:' + targetHost);
          return;
        }
        return;
      }

      if (text.startsWith('GET /')) {
        connection.sendText('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello');
        setTimeout(() => {
          try {
            connection.socket.end();
          } catch {
            // already closed
          }
        }, 10);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}`;
});

after(async () => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
});

test('CDP discovery and evaluate work over a direct WebSocket', async t => {
  if (!canWebSocket) return t.skip?.('WebSocket unavailable');
  const targets = await listCdpTargets(baseUrl);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].type, 'page');

  const { connection, target } = await connectFirstPage(baseUrl);
  assert.equal(target.id, 'page-1');

  const events = [];
  connection.on('Test.happened', params => events.push(params.echo));
  assert.equal(await connection.evaluate('1+2'), 3);

  await connection.send('Test.event', { value: 'roundtrip' });
  assert.deepEqual(events, ['roundtrip']);

  await assert.rejects(
    () => connection.evaluate('boom'),
    error => error instanceof CdpError && error.code === 'EVALUATION_FAILED',
  );

  connection.close();
  await assert.rejects(() => connection.send('Runtime.evaluate'), error => error.code === 'DISCONNECTED');
});

test('relay ping and tunnel handshake match the ws-bridge contract', async t => {
  if (!canWebSocket) return t.skip?.('WebSocket unavailable');
  assert.equal(await relayPing({ relayUrl: wsUrl }), true);

  const tunnel = await openRelayTunnel({
    relayUrl: wsUrl,
    host: 'luma.onion',
    port: 80,
  });
  assert.equal(tunnel.host, 'luma.onion');
  assert.equal(tunnel.open, true);

  const received = [];
  const closed = new Promise(resolve => tunnel.onClose(resolve));
  tunnel.onData(data => received.push(typeof data === 'string' ? data : decoder.decode(data)));
  tunnel.send('GET / HTTP/1.1\r\nHost: luma.onion\r\n\r\n');
  await closed;
  assert.match(received.join(''), /hello/);

  await assert.rejects(
    () => openRelayTunnel({ relayUrl: wsUrl, host: 'unreachable.test', port: 80 }),
    error => error.code === 'TARGET_FAILED',
  );
});

test('relayHttp fetches a response over the tunnel', async t => {
  if (!canWebSocket) return t.skip?.('WebSocket unavailable');
  const response = await relayHttp(
    { relayUrl: wsUrl, host: 'luma.onion', port: 80 },
    { path: '/health' },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'text/plain');
  assert.equal(response.body, 'hello');
});

test('transport helpers use the local fallback when no Worker exists', async t => {
  if (!canWebSocket) return t.skip?.('WebSocket unavailable');
  const config = transportConfig();
  assert.equal(config.relayUrl, RELAY_DEFAULTS.relayUrl);
  assert.equal(config.cdpConfigured, false);
  assert.equal(await pingRelay({ relayUrl: wsUrl }), true);

  const targets = await cdpTargets({ baseUrl });
  assert.equal(targets[0].id, 'page-1');
  const evaluated = await evaluateCdp('1+2', { baseUrl });
  assert.equal(evaluated.target.id, 'page-1');
  assert.equal(evaluated.value, 3);

  const response = await fetchViaRelay(
    { relayUrl: wsUrl, host: 'luma.onion', port: 80 },
    { path: '/health' },
  );
  assert.equal(response.status, 200);
  assert.equal(response.body, 'hello');
});

test('static host bridge forwards system and network calls from GitHub Pages', async () => {
  const seen = [];
  const bridge = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, contentType: req.headers['content-type'], body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
    });
  });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  const { port } = bridge.address();
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const metas = {
    'orbit-mode': 'static',
    'orbit-host-url': `http://127.0.0.1:${port}`,
  };
  Object.defineProperty(globalThis, 'document', {
    value: {
      querySelector(selector) {
        const match = /^meta\[name=["']([^"']+)["']\]$/.exec(selector);
        if (!match || !(match[1] in metas)) return null;
        return { content: metas[match[1]] };
      },
    },
    configurable: true,
  });
  try {
    assert.deepEqual(await apiGet('/api/system/volume'), {
      ok: true,
      method: 'GET',
      url: '/api/system/volume',
    });
    assert.deepEqual(await apiPost('/api/network/wifi/scan', {}), {
      ok: true,
      method: 'POST',
      url: '/api/network/wifi/scan',
    });
    assert.equal(seen[1].contentType, 'application/json');
    assert.equal(seen[1].body, '{}');

    metas['orbit-host-url'] = 'http://127.0.0.1:1';
    await assert.rejects(
      () => apiGet('/api/network/wifi'),
      error => error instanceof ApiError && error.code === 'HOST_BRIDGE_UNAVAILABLE',
    );
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete globalThis.document;
    bridge.closeAllConnections?.();
    await new Promise(resolve => bridge.close(resolve));
  }
});

test('HTTPS pages report mixed-content transports clearly', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { protocol: 'https:' }, configurable: true });
  try {
    await assert.rejects(
      () => listCdpTargets('http://127.0.0.1:9222'),
      error => error instanceof CdpError && error.code === 'INSECURE_CDP',
    );
    await assert.rejects(
      () => openRelayTunnel({ relayUrl: 'ws://relay.test:9002', host: 'example.onion', port: 80 }),
      error => error.code === 'INSECURE_RELAY',
    );
    assert.equal(await relayPing({ relayUrl: 'ws://relay.test:9002' }), false);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else delete globalThis.location;
  }
});
