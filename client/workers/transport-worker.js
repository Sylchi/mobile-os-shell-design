/**
 * Dedicated-worker transport host.
 *
 * CDP and relay sockets run off the main thread so a page stays responsive
 * while a direct connection is discovering targets or reading through the
 * Tor bootstrap relay. The worker is deliberately stateless per request:
 * the page sends `{ id, method, params }` and receives
 * `{ id, ok, result }` or `{ id, ok: false, error: { message, code } }`.
 *
 * Service workers cannot open raw WebSockets in all browsers, so this is a
 * dedicated worker rather than the offline/push service worker.
 */
import { connectCdp, cdpVersion, listCdpTargets } from '../lib/cdp.js';
import { relayHttp, relayPing, resolveRelayUrl } from '../lib/relay.js';

function transportError(message, code = 'TRANSPORT_ERROR') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function pickTarget(targets, { targetId, targetUrl, preferPage = true } = {}) {
  if (targetId) return targets.find(target => target.id === targetId) ?? null;
  if (targetUrl) {
    const wanted = String(targetUrl);
    const exact = targets.find(target => target.url === wanted);
    if (exact) return exact;
  }
  const connectable = targets.filter(target => target.webSocketDebuggerUrl);
  if (preferPage) {
    const page = connectable.find(target => target.type === 'page');
    if (page) return page;
  }
  return connectable[0] ?? targets[0] ?? null;
}

async function cdpEvaluate(params = {}) {
  const options = {};
  if (params.timeoutMs) options.timeoutMs = Number(params.timeoutMs);
  const targets = await listCdpTargets(params.baseUrl, options);
  const target = pickTarget(targets, params);
  if (!target?.webSocketDebuggerUrl) {
    throw transportError('No CDP target with a WebSocket URL was found.', 'NO_TARGET');
  }
  const connection = await connectCdp(target.webSocketDebuggerUrl, options);
  try {
    const value = await connection.evaluate(params.expression ?? '', {
      awaitPromise: params.awaitPromise ?? true,
      returnByValue: params.returnByValue ?? true,
      ...(params.contextId !== undefined ? { contextId: params.contextId } : {}),
      ...(params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {}),
    });
    return {
      target: {
        id: target.id ?? null,
        type: target.type ?? null,
        title: target.title ?? '',
        url: target.url ?? '',
      },
      value,
    };
  } finally {
    connection.close();
  }
}

async function run(method, params = {}) {
  if (method === 'relay.ping') {
    return relayPing({
      relayUrl: params.relayUrl || resolveRelayUrl(),
      ...(params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {}),
    });
  }
  if (method === 'relay.http') {
    const response = await relayHttp(
      {
        relayUrl: params.relayUrl || resolveRelayUrl(),
        host: params.host,
        port: params.port ?? 80,
        ...(params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {}),
      },
      {
        method: params.method ?? 'GET',
        path: params.path ?? '/',
        headers: params.headers ?? {},
        body: params.body ?? null,
      },
    );
    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: response.body,
      bytes: response.bytes,
    };
  }
  if (method === 'cdp.version') {
    return cdpVersion(params.baseUrl, params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {});
  }
  if (method === 'cdp.targets') {
    return listCdpTargets(params.baseUrl, params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {});
  }
  if (method === 'cdp.evaluate') {
    return cdpEvaluate(params);
  }
  throw transportError(`Unknown transport method: ${method}`, 'BAD_METHOD');
}

self.addEventListener('message', event => {
  const message = event.data ?? {};
  if (!message || typeof message !== 'object' || message.id === undefined) return;
  const { id, method, params } = message;
  Promise.resolve()
    .then(() => run(method, params ?? {}))
    .then(
      result => self.postMessage({ id, ok: true, result }),
      error =>
        self.postMessage({
          id,
          ok: false,
          error: {
            message: error?.message ?? String(error),
            code: error?.code ?? 'TRANSPORT_ERROR',
          },
        }),
    );
});
