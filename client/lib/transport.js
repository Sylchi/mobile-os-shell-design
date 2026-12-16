/**
 * Page-facing remote transport: direct CDP and the `ws-bridge` bootstrap relay.
 *
 * The protocol clients live in `cdp.js` and `relay.js`. This module runs them
 * in a dedicated worker when the browser exposes `Worker` (keeping sockets off
 * the UI thread) and falls back to the same functions in-page otherwise.
 * Each call has an id and timeout, so a failed worker only rejects its own
 * request.
 *
 * An HTTPS shell cannot open `ws://` sockets or `http://` discovery requests;
 * `cdp.js` and `relay.js` report `INSECURE_CDP` / `INSECURE_RELAY` instead of a
 * generic network failure. Build with `ORBIT_RELAY_URL=wss://…` and, when
 * using remote CDP, `ORBIT_CDP_URL=https://…` (or serve the shell from
 * `http://localhost`).
 */
import { connectCdp, cdpVersion, listCdpTargets } from './cdp.js';
import { relayHttp, relayPing, resolveRelayUrl } from './relay.js';

const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const RPC_TIMEOUT_MS = 60_000;

export class TransportError extends Error {
  constructor(message, code = 'TRANSPORT_ERROR') {
    super(message);
    this.name = 'TransportError';
    this.code = code;
  }
}

function metaContent(name) {
  if (typeof document === 'undefined') return '';
  try {
    return document.querySelector(`meta[name="${name}"]`)?.content?.trim() || '';
  } catch {
    return '';
  }
}

/** Resolved endpoints plus whether each was explicitly configured. */
export function transportConfig() {
  const cdpMeta = metaContent('orbit-cdp-url');
  return {
    relayUrl: resolveRelayUrl(),
    relayConfigured: Boolean(metaContent('orbit-relay-url')),
    cdpUrl: cdpMeta || DEFAULT_CDP_URL,
    cdpConfigured: Boolean(cdpMeta),
    https: typeof location !== 'undefined' && location.protocol === 'https:',
  };
}

/** Human-readable warnings for mixed-content configurations. */
export function transportWarnings() {
  const config = transportConfig();
  if (!config.https) return [];
  const warnings = [];
  if (/^ws:\/\//i.test(config.relayUrl)) {
    warnings.push('This HTTPS shell cannot reach the ws:// relay; configure a wss:// endpoint.');
  }
  if (/^(ws|http):\/\//i.test(config.cdpUrl)) {
    warnings.push('This HTTPS shell cannot reach an insecure CDP endpoint; use WSS/HTTPS or localhost over HTTP.');
  }
  return warnings;
}

function pickTarget(targets, { targetId, targetUrl, preferPage = true } = {}) {
  if (targetId) return targets.find(target => target.id === targetId) ?? null;
  if (targetUrl) {
    const exact = targets.find(target => target.url === String(targetUrl));
    if (exact) return exact;
  }
  const connectable = targets.filter(target => target.webSocketDebuggerUrl);
  if (preferPage) {
    const page = connectable.find(target => target.type === 'page');
    if (page) return page;
  }
  return connectable[0] ?? targets[0] ?? null;
}

async function runLocal(method, params = {}) {
  if (method === 'relay.ping') {
    return relayPing({
      relayUrl: params.relayUrl || resolveRelayUrl(),
      ...(params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {}),
    });
  }
  if (method === 'relay.http') {
    return relayHttp(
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
  }
  if (method === 'cdp.version') {
    return cdpVersion(params.baseUrl, params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {});
  }
  if (method === 'cdp.targets') {
    return listCdpTargets(params.baseUrl, params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {});
  }
  if (method === 'cdp.evaluate') {
    const options = params.timeoutMs ? { timeoutMs: Number(params.timeoutMs) } : {};
    const targets = await listCdpTargets(params.baseUrl, options);
    const target = pickTarget(targets, params);
    if (!target?.webSocketDebuggerUrl) {
      throw new TransportError('No CDP target with a WebSocket URL was found.', 'NO_TARGET');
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
  throw new TransportError(`Unknown transport method: ${method}`, 'BAD_METHOD');
}

let worker = null;
let workerFailed = false;
let sequence = 0;
const pending = new Map();

function rejectPending(error) {
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(error);
  }
  pending.clear();
}

function ensureWorker() {
  if (worker || workerFailed) return worker;
  if (typeof Worker !== 'function') {
    workerFailed = true;
    return null;
  }
  try {
    worker = new Worker(new URL('../workers/transport-worker.js', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
    workerFailed = true;
    return null;
  }
  worker.addEventListener('message', event => {
    const message = event.data ?? {};
    if (message.id === undefined) return;
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (message.ok) {
      item.resolve(message.result);
    } else {
      item.reject(
        new TransportError(
          message.error?.message || 'The transport worker failed.',
          message.error?.code || 'TRANSPORT_ERROR',
        ),
      );
    }
  });
  const fail = () => {
    const error = new TransportError('The transport worker stopped.', 'WORKER_STOPPED');
    rejectPending(error);
    try {
      worker?.terminate();
    } catch {
      // The worker may already be gone.
    }
    worker = null;
    workerFailed = true;
  };
  worker.addEventListener('error', fail);
  worker.addEventListener('messageerror', fail);
  return worker;
}

async function runTask(method, params = {}) {
  const instance = ensureWorker();
  if (!instance) return await runLocal(method, params);
  const id = ++sequence;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new TransportError(`Transport request ${method} timed out.`, 'TIMEOUT'));
    }, Math.max(1_000, Number(params.timeoutMs) + 5_000 || RPC_TIMEOUT_MS));
    if (typeof timer?.unref === 'function') timer.unref();
    pending.set(id, { resolve, reject, timer });
    try {
      instance.postMessage({ id, method, params });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}

/** Health check through the bootstrap relay. */
export function pingRelay(options = {}) {
  return runTask('relay.ping', options);
}

/** One HTTP/1.1 request through the relay to `host:port` (onion or clearnet). */
export function fetchViaRelay(target = {}, request = {}) {
  return runTask('relay.http', { ...target, ...request });
}

/** `/json/version` from a direct CDP endpoint. */
export function cdpVersionInfo(options = {}) {
  return runTask('cdp.version', options);
}

/** `/json/list` targets from a direct CDP endpoint. */
export function cdpTargets(options = {}) {
  return runTask('cdp.targets', options);
}

/**
 * Connect to one CDP page target and evaluate an expression.
 * Pass `targetId` or `targetUrl` to choose a specific page; otherwise the
 * first page target is used.
 */
export function evaluateCdp(expression, options = {}) {
  return runTask('cdp.evaluate', { ...options, expression });
}

/** Terminate the shared worker (tests/diagnostics). */
export function disposeTransportWorker() {
  rejectPending(new TransportError('The transport worker was disposed.', 'DISPOSED'));
  try {
    worker?.terminate();
  } catch {
    // Ignore termination failures.
  }
  worker = null;
  workerFailed = false;
}
