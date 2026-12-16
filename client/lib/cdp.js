/**
 * Direct Chrome DevTools Protocol client for page code.
 *
 * In the browser-first shell there is no server-side browser bridge: a page
 * (or a service worker, or a worker launched by a service worker) opens a
 * WebSocket straight to a Chrome/Chromium instance started with
 * `--remote-debugging-port` and speaks CDP itself.
 *
 * The connection is intentionally small: JSON requests with numeric ids,
 * promise per request, and a listener for unsolicited events. Target discovery
 * uses the ordinary HTTP `/json/version` and `/json/list` endpoints.
 */

const DEFAULT_TIMEOUT_MS = 15000;

export class CdpError extends Error {
  constructor(message, code = 'CDP_ERROR') {
    super(message);
    this.name = 'CdpError';
    this.code = code;
  }
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Browsers refuse insecure `ws://`/`http://` requests from an HTTPS page
 * (mixed content). Surface that plainly instead of looking like a dead CDP
 * port; an HTTPS deployment needs a local loopback shell or a TLS tunnel.
 */
function assertCdpScheme(url) {
  if (typeof location === 'undefined' || location.protocol !== 'https:') return;
  if (/^(ws|http):\/\//i.test(String(url))) {
    throw new CdpError(
      'An HTTPS shell cannot connect to a ws:// or http:// CDP endpoint. Use a WSS/HTTPS tunnel or open the shell from http://localhost.',
      'INSECURE_CDP',
    );
  }
}

async function messageText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (data && typeof data.text === 'function') return await data.text();
  return String(data ?? '');
}

export class CdpConnection {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #eventHandlers = new Map();
  #closeHandlers = new Set();
  #closed = false;
  #onEvent;

  constructor(socket, { onEvent = null } = {}) {
    this.#socket = socket;
    this.#onEvent = typeof onEvent === 'function' ? onEvent : null;
    socket.addEventListener('message', event => {
      void this.#receive(event.data);
    });
    socket.addEventListener('close', () => {
      this.#failAll(new CdpError('The CDP connection closed.', 'DISCONNECTED'));
    });
    socket.addEventListener('error', () => {
      this.#failAll(new CdpError('The CDP connection failed.', 'DISCONNECTED'));
    });
  }

  static connect(url, { onEvent = null, timeoutMs = DEFAULT_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket } = {}) {
    if (typeof WebSocketImpl !== 'function') {
      return Promise.reject(new CdpError('This runtime has no WebSocket implementation.', 'NO_WEBSOCKET'));
    }
    try {
      assertCdpScheme(url);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      let socket;
      try {
        socket = new WebSocketImpl(url);
      } catch (error) {
        reject(new CdpError(`Could not open CDP WebSocket: ${error?.message ?? error}`, 'CONNECT_FAILED'));
        return;
      }
      socket.binaryType = 'arraybuffer';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // Ignore close failures on a dead socket.
        }
        reject(new CdpError('Timed out connecting to CDP.', 'CONNECT_TIMEOUT'));
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      socket.addEventListener('open', () => finish(resolve, new CdpConnection(socket, { onEvent })));
      socket.addEventListener('error', () =>
        finish(reject, new CdpError('Could not connect to CDP.', 'CONNECT_FAILED')),
      );
      socket.addEventListener('close', () =>
        finish(reject, new CdpError('CDP closed before the connection opened.', 'CONNECT_FAILED')),
      );
    });
  }

  get closed() {
    return this.#closed;
  }

  /** Send one CDP command and resolve with its `result` object. */
  send(method, params = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (this.#closed) return Promise.reject(new CdpError('The CDP connection is closed.', 'DISCONNECTED'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError(`CDP command ${method} timed out.`, 'TIMEOUT'));
      }, timeoutMs);
      if (typeof timer?.unref === 'function') timer.unref();
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new CdpError(`Could not send CDP command ${method}: ${error?.message ?? error}`, 'SEND_FAILED'));
      }
    });
  }

  /** Subscribe to an unsolicited CDP event. Returns an unsubscribe function. */
  on(method, handler) {
    let set = this.#eventHandlers.get(method);
    if (!set) {
      set = new Set();
      this.#eventHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.#eventHandlers.delete(method);
    };
  }

  onClose(handler) {
    this.#closeHandlers.add(handler);
    return () => this.#closeHandlers.delete(handler);
  }

  /** Evaluate JS in the page's default (or a specific) execution context. */
  async evaluate(
    expression,
    { awaitPromise = true, returnByValue = true, contextId, timeoutMs } = {},
  ) {
    const params = { expression: String(expression), awaitPromise, returnByValue };
    if (contextId !== undefined) params.contextId = contextId;
    const response = await this.send('Runtime.evaluate', params, timeoutMs ? { timeoutMs } : {});
    if (response?.exceptionDetails) {
      const detail =
        response.exceptionDetails.exception?.description ??
        response.exceptionDetails.text ??
        'Evaluation threw';
      throw new CdpError(detail, 'EVALUATION_FAILED');
    }
    return response?.result?.value;
  }

  close() {
    try {
      this.#socket.close();
    } catch {
      // The socket may already be closed.
    }
    this.#failAll(new CdpError('The CDP connection closed.', 'DISCONNECTED'));
  }

  async #receive(raw) {
    let text;
    try {
      text = await messageText(raw);
    } catch {
      return;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new CdpError(
            message.error.message || `CDP command ${pending.method} failed`,
            message.error.code ? String(message.error.code) : 'CDP_ERROR',
          ),
        );
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) {
      const handlers = this.#eventHandlers.get(message.method);
      if (handlers) {
        for (const handler of [...handlers]) {
          try {
            handler(message.params ?? {}, message);
          } catch {
            // One event listener must not break the connection.
          }
        }
      }
      try {
        this.#onEvent?.(message);
      } catch {
        // Ignore event callback failures.
      }
    }
  }

  #failAll(error) {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const handler of [...this.#closeHandlers]) {
      try {
        handler(error);
      } catch {
        // Ignore close listener failures.
      }
    }
    this.#closeHandlers.clear();
  }
}

/** Open a CDP WebSocket. `url` is typically a target's `webSocketDebuggerUrl`. */
export function connectCdp(url, options = {}) {
  return CdpConnection.connect(url, options);
}

async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') throw new CdpError('No fetch implementation available.', 'NO_FETCH');
  assertCdpScheme(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer?.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) throw new CdpError(`CDP discovery failed (${response.status}).`, 'DISCOVERY_FAILED');
    return await response.json();
  } catch (error) {
    if (error instanceof CdpError) throw error;
    throw new CdpError(`CDP discovery failed: ${error?.message ?? error}`, 'DISCOVERY_FAILED');
  } finally {
    clearTimeout(timer);
  }
}

/** Browser-level version and WebSocket URL from `/json/version`. */
export function cdpVersion(baseUrl = 'http://127.0.0.1:9222', options = {}) {
  const url = new URL('/json/version', baseUrl).href;
  return fetchJson(url, options);
}

/** Page/worker targets from `/json/list`. */
export function listCdpTargets(baseUrl = 'http://127.0.0.1:9222', options = {}) {
  const url = new URL('/json/list', baseUrl).href;
  return fetchJson(url, options);
}

/** Convenience: connect to the first page target on a Chrome debugging port. */
export async function connectFirstPage(baseUrl = 'http://127.0.0.1:9222', options = {}) {
  const targets = await listCdpTargets(baseUrl, options);
  const page = targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl) ?? targets[0];
  if (!page?.webSocketDebuggerUrl) {
    throw new CdpError('No CDP target with a WebSocket URL was found.', 'NO_TARGET');
  }
  const connection = await connectCdp(page.webSocketDebuggerUrl, options);
  return { connection, target: page };
}

export { nowMs };
