/**
 * Main-thread side of the blocking socket.
 *
 * Exposes the same `write(bytes)` / `read(n)` / `readAll()` / `close()` shape
 * the qjs fd socket had, so `httpRequestOverSocket` and the Docker/D-Bus/gRPC
 * clients keep working unchanged while the real I/O happens on a worker.
 */
import { Worker } from 'node:worker_threads';

const RING = 1 << 20;
const CONTROL_WORDS = 5;

function concat(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export class BlockingSocket {
  constructor(options) {
    const control = new SharedArrayBuffer(CONTROL_WORDS * 4);
    const buffer = new SharedArrayBuffer(RING);
    this.ctrl = new Int32Array(control);
    this.data = new Uint8Array(buffer);
    this.closed = false;
    this.error = null;
    this.worker = new Worker(new URL('./sync-socket.worker.mjs', import.meta.url), {
      workerData: { ...options, ctrl: control, data: buffer },
      // Do not inherit `--input-type`/`--eval` from a parent `node -e` run.
      execArgv: [],
    });
    this.worker.on('message', (message) => {
      if (message?.type === 'error') this.error = new Error(message.message);
    });
    this.worker.on('error', (error) => { this.error = error; });
    this.worker.unref();
  }

  _available() {
    const w = Atomics.load(this.ctrl, 3);
    const r = Atomics.load(this.ctrl, 2);
    return (w - r + RING) % RING;
  }

  write(data) {
    if (this.closed) throw new Error('socket closed');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const copy = bytes.slice();
    this.worker.postMessage({ type: 'write', data: copy }, [copy.buffer]);
    return true;
  }

  read(n = 4096) {
    if (this.closed) return null;
    for (;;) {
      // Load the sequence before checking availability: a write that lands
      // after this load changes it, so `Atomics.wait` cannot miss the wakeup.
      const seq = Atomics.load(this.ctrl, 0);
      const available = this._available();
      if (available > 0) break;
      const state = Atomics.load(this.ctrl, 1);
      if (state === 1) return null;
      if (state === 2) {
        if (this.error) throw this.error;
        return null;
      }
      Atomics.wait(this.ctrl, 0, seq, 50);
    }
    const r = Atomics.load(this.ctrl, 2);
    const count = Math.min(n, this._available());
    const out = new Uint8Array(count);
    const first = Math.min(count, RING - r);
    out.set(this.data.subarray(r, r + first), 0);
    if (first < count) out.set(this.data.subarray(0, count - first), first);
    Atomics.store(this.ctrl, 2, (r + count) % RING);
    Atomics.add(this.ctrl, 4, 1);
    Atomics.notify(this.ctrl, 4);
    return out;
  }

  readAll() {
    const chunks = [];
    for (;;) {
      const chunk = this.read(65536);
      if (!chunk) break;
      chunks.push(chunk);
    }
    return concat(chunks);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.worker.postMessage({ type: 'close' }); } catch {}
    try { this.worker.terminate(); } catch {}
  }
}

export function connectBlocking(options) {
  return new BlockingSocket(options);
}
