/**
 * Raw TCP/TLS from the shell, over a WebSocket.
 *
 * `TcpSocket` wraps `/api/net/socket`, which opens a normal socket on the
 * server and forwards bytes in both directions. It exists because a page can
 * only `fetch` same-origin or CORS-friendly URLs; with this pipe a module can
 * speak any protocol directly (HTTP without CORS, IRC, a game protocol, …).
 *
 *   const tcp = await TcpSocket.connect({ host: 'example.com', port: 80 });
 *   tcp.ondata = bytes => console.log(new TextDecoder().decode(bytes));
 *   tcp.send('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
 *
 * Data is always delivered as `Uint8Array`. The bridge control frames
 * (`{"type":"open"}` / `{"type":"error"}`) are consumed here, so callers only
 * see the peer's bytes. TLS is verified by the server with `tls: true`.
 */

const PROTOCOL = 'orbit-tcp';
// Matches the bridge's own pre-connect buffer; anything larger is refused
// before the server has to drop the tunnel.
const MAX_BACKLOG = 256 * 1024;

function socketUrl({ host, port, tls = false, base }) {
  const href = base ?? globalThis.location?.href;
  if (!href) throw new Error('TcpSocket needs a base URL outside the browser');
  const url = new URL('/api/net/socket', href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('host', String(host ?? ''));
  url.searchParams.set('port', String(port ?? ''));
  if (tls) url.searchParams.set('tls', '1');
  return url;
}

function bytesOf(data) {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('TcpSocket.send accepts a string, ArrayBuffer or typed array');
}

export class TcpSocket {
  #ws;
  #backlog = [];
  #backlogBytes = 0;
  #open = false;
  #closed = false;
  #resolve;
  #reject;

  /** Set once the server has connected to the peer. */
  onopen = null;
  /** `(bytes: Uint8Array) => void` for every inbound chunk. */
  ondata = null;
  /** `({ code, reason, wasClean }) => void` */
  onclose = null;
  /** `(error: Error) => void` */
  onerror = null;

  /** `host:port` of the peer, available after `onopen`. */
  remote = '';

  constructor(ws) {
    this.#ws = ws;
    ws.binaryType = 'arraybuffer';
    this.ready = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    // The promise is also returned by `connect`; a fire-and-forget caller must
    // not trigger an unhandled-rejection warning.
    this.ready.catch(() => undefined);

    ws.addEventListener('message', event => this.#message(event.data));
    ws.addEventListener('error', () => this.#fail(new Error('The socket bridge could not be reached')));
    ws.addEventListener('close', event => this.#close(event));
  }

  static connect(options = {}) {
    let ws;
    try {
      ws = new WebSocket(socketUrl(options), PROTOCOL);
    } catch (error) {
      return Promise.reject(error);
    }
    return new TcpSocket(ws).ready;
  }

  get isOpen() {
    return this.#open && !this.#closed;
  }

  /** Bytes waiting in the browser's WebSocket send buffer. */
  get bufferedAmount() {
    return this.#ws.bufferedAmount;
  }

  send(data) {
    const bytes = bytesOf(data);
    if (this.#closed) throw new Error('The socket is closed');
    if (!this.#open) {
      this.#backlogBytes += bytes.byteLength;
      if (this.#backlogBytes > MAX_BACKLOG) {
        throw new Error('Too much data queued before the tunnel opened');
      }
      this.#backlog.push(bytes);
      return true;
    }
    this.#ws.send(bytes);
    return true;
  }

  close(code = 1000, reason = '') {
    this.#ws.close(code, reason);
  }

  #message(data) {
    if (typeof data === 'string') {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.type === 'open') {
        this.#open = true;
        this.remote = String(message.remote ?? '');
        for (const chunk of this.#backlog) this.#ws.send(chunk);
        this.#backlog = [];
        this.#backlogBytes = 0;
        this.#resolve(this);
        this.onopen?.(this);
        return;
      }
      if (message?.type === 'error') {
        this.#fail(new Error(String(message.message ?? 'The connection failed')));
      }
      return;
    }
    if (!this.#open || this.#closed) return;
    this.ondata?.(new Uint8Array(data));
  }

  #fail(error) {
    if (!this.#open) this.#reject(error);
    this.onerror?.(error);
  }

  #close(event) {
    this.#closed = true;
    if (!this.#open) this.#reject(new Error('The tunnel closed before it opened'));
    this.onclose?.({ code: event.code, reason: event.reason, wasClean: event.wasClean });
  }
}

export { socketUrl };
