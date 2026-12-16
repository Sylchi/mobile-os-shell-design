/**
 * Bootstrap relay client (`ws-bridge` on the relay host).
 *
 * The relay box runs a WebSocket -> Tor SOCKS bridge. A static page that
 * cannot reach an onion service (or needs a Tor egress path for bootstrap)
 * opens a WebSocket to the bridge, sends `{ host, port }` as JSON, waits for
 * `{ "event": "open" }`, and from then on every frame is raw tunnelled bytes to
 * that TCP target. `{"cmd":"ping"}` answers `{"event":"pong"}`.
 *
 * This file only provides the transport: target selection, credentials and
 * policy stay in the shell.
 */

export const RELAY_DEFAULTS = {
  relayUrl: 'ws://172.245.67.49:9002',
  torHost: '127.0.0.1',
  torPort: 9050,
};

/**
 * Resolve the configured relay endpoint. A static build can inject
 * `<meta name="orbit-relay-url" content="...">` without editing this module.
 */
export function resolveRelayUrl() {
  if (typeof document !== 'undefined') {
    try {
      const value = document.querySelector('meta[name="orbit-relay-url"]')?.content?.trim();
      if (value) return value;
    } catch {
      // Fall through to the built-in default.
    }
  }
  return RELAY_DEFAULTS.relayUrl;
}

export class RelayError extends Error {
  constructor(message, code = 'RELAY_ERROR') {
    super(message);
    this.name = 'RelayError';
    this.code = code;
  }
}

/**
 * Browsers block `ws://` from an HTTPS page (mixed content). Surface that
 * clearly instead of letting it look like a dead relay.
 */
function assertRelayScheme(relayUrl) {
  if (typeof location !== 'undefined' && location.protocol === 'https:' && /^ws:\/\//i.test(String(relayUrl))) {
    throw new RelayError(
      'An HTTPS shell cannot connect to a ws:// relay. Terminate the relay with TLS and build with ORBIT_RELAY_URL=wss://…',
      'INSECURE_RELAY',
    );
  }
}

async function normalizeMessage(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data && typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
  return String(data ?? '');
}

function decodeText(value) {
  if (typeof value === 'string') return value;
  return new TextDecoder().decode(value);
}

/**
 * Open a raw TCP tunnel through the relay to `host:port`.
 *
 * Resolves once the bridge reports `open`; rejects on bridge errors or timeout.
 */
export async function openRelayTunnel({
  relayUrl = resolveRelayUrl(),
  host,
  port,
  timeoutMs = 25000,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  if (!host) return Promise.reject(new RelayError('A target host is required.', 'BAD_HOST'));
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    return Promise.reject(new RelayError('A valid target port is required.', 'BAD_PORT'));
  }
  if (typeof WebSocketImpl !== 'function') {
    return Promise.reject(new RelayError('This runtime has no WebSocket implementation.', 'NO_WEBSOCKET'));
  }
  try {
    assertRelayScheme(relayUrl);
  } catch (error) {
    return Promise.reject(error);
  }

  let socket;
  try {
    socket = new WebSocketImpl(relayUrl);
  } catch (error) {
    throw new RelayError(`Could not open relay WebSocket: ${error?.message ?? error}`, 'CONNECT_FAILED');
  }
  socket.binaryType = 'arraybuffer';

  const dataListeners = new Set();
  const closeListeners = new Set();
  let opened = false;
  let closed = false;
  const notifyClose = () => {
    if (closed) return;
    closed = true;
    for (const listener of [...closeListeners]) {
      try {
        listener();
      } catch {
        // Ignore close listener failures.
      }
    }
  };
  const deliver = data => {
    for (const listener of [...dataListeners]) {
      try {
        listener(data);
      } catch {
        // Ignore data listener failures.
      }
    }
  };

  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // Socket is probably already gone.
      }
      reject(new RelayError('Timed out waiting for the relay target.', 'TIMEOUT'));
    }, timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ host: String(host), port: targetPort }));
      } catch (error) {
        settle(reject, new RelayError(`Could not request tunnel: ${error?.message ?? error}`, 'SEND_FAILED'));
      }
    });

    socket.addEventListener('message', event => {
      void (async () => {
        let data;
        try {
          data = await normalizeMessage(event.data);
        } catch {
          return;
        }
        if (!opened) {
          let message;
          try {
            message = JSON.parse(decodeText(data));
          } catch {
            return;
          }
          if (message?.event === 'open') {
            opened = true;
            settle(resolve);
            return;
          }
          if (message?.event === 'error') {
            const reason = String(message.reason ?? 'unknown');
            settle(reject, new RelayError(`Relay could not open ${host}:${targetPort} (${reason}).`, 'TARGET_FAILED'));
            try {
              socket.close();
            } catch {
              // Ignore close failures.
            }
          }
          return;
        }
        deliver(data);
      })();
    });

    socket.addEventListener('error', () => {
      settle(reject, new RelayError('Relay connection failed.', 'CONNECT_FAILED'));
    });
    socket.addEventListener('close', () => {
      if (!opened) settle(reject, new RelayError('Relay closed before the tunnel opened.', 'CONNECT_FAILED'));
      notifyClose();
    });
  });

  return {
    host: String(host),
    port: targetPort,
    get open() {
      return !closed;
    },
    send(data) {
      if (closed) throw new RelayError('The relay tunnel is closed.', 'CLOSED');
      socket.send(data);
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      try {
        socket.close();
      } catch {
        // Ignore close failures.
      }
      notifyClose();
    },
  };
}

/** Send one HTTP/1.1 request through a relay tunnel and read the whole reply. */
export async function relayHttp(
  { relayUrl = resolveRelayUrl(), host, port = 80, timeoutMs = 25000, WebSocketImpl } = {},
  { method = 'GET', path = '/', headers = {}, body = null } = {},
) {
  const tunnel = await openRelayTunnel({ relayUrl, host, port, timeoutMs, WebSocketImpl });
  const chunks = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const requestHeaders = {
    host: Number(port) === 80 ? String(host) : `${host}:${port}`,
    connection: 'close',
    ...headers,
  };
  const payload = body == null ? null : typeof body === 'string' ? encoder.encode(body) : new Uint8Array(body);
  if (payload && !Object.keys(requestHeaders).some(key => key.toLowerCase() === 'content-length')) {
    requestHeaders['content-length'] = String(payload.length);
  }
  const head =
    `${method.toUpperCase()} ${path} HTTP/1.1\r\n` +
    Object.entries(requestHeaders)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\r\n') +
    '\r\n\r\n';

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const parse = () => {
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const raw = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        raw.set(chunk, offset);
        offset += chunk.length;
      }
      const text = decoder.decode(raw);
      const split = text.indexOf('\r\n\r\n');
      const headText = split >= 0 ? text.slice(0, split) : text;
      const bodyText = split >= 0 ? text.slice(split + 4) : '';
      const lines = headText.split('\r\n');
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/.exec(lines[0] ?? '');
      const headersOut = {};
      for (const line of lines.slice(1)) {
        const index = line.indexOf(':');
        if (index === -1) continue;
        headersOut[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
      }
      return {
        status: match ? Number(match[1]) : 0,
        statusText: match ? match[2] : '',
        headers: headersOut,
        body: bodyText,
        bytes: raw,
      };
    };
    const timer = setTimeout(() => {
      try {
        tunnel.close();
      } catch {
        // Ignore close failures.
      }
      finish(reject, new RelayError('Relay HTTP request timed out.', 'TIMEOUT'));
    }, timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();

    tunnel.onData(data => {
      const chunk =
        typeof data === 'string' ? encoder.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
      chunks.push(chunk);
    });
    tunnel.onClose(() => {
      try {
        finish(resolve, parse());
      } catch (error) {
        finish(reject, error);
      }
    });
    try {
      tunnel.send(head);
      if (payload) tunnel.send(payload);
    } catch (error) {
      finish(reject, error);
    }
  });
}

/** Health check: true when the bridge answers `ping` with `pong`. */
export async function relayPing({ relayUrl = resolveRelayUrl(), timeoutMs = 5000, WebSocketImpl } = {}) {
  const Impl = WebSocketImpl ?? globalThis.WebSocket;
  if (typeof Impl !== 'function') return false;
  try {
    assertRelayScheme(relayUrl);
  } catch {
    return false;
  }
  return new Promise(resolve => {
    let settled = false;
    let socket;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // Ignore close failures.
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
    try {
      socket = new Impl(relayUrl);
    } catch {
      finish(false);
      return;
    }
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ cmd: 'ping' }));
      } catch {
        finish(false);
      }
    });
    socket.addEventListener('message', event => {
      void (async () => {
        try {
          const message = JSON.parse(decodeText(await normalizeMessage(event.data)));
          if (message?.event === 'pong') finish(true);
        } catch {
          // Ignore malformed frames.
        }
      })();
    });
    socket.addEventListener('error', () => finish(false));
    socket.addEventListener('close', () => finish(false));
  });
}
