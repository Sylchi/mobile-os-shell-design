/**
 * Blocking-socket worker.
 *
 * The shell's transport clients (Docker, D-Bus, gRPC) were written against a
 * synchronous fd socket. Node has no synchronous socket API, so a worker owns
 * the real async socket and hands bytes to the main thread through a shared
 * ring buffer. The main thread blocks in `Atomics.wait` until data arrives,
 * which reproduces the single-threaded qjs contract these clients expect.
 *
 * Control block layout (Int32Array over a SharedArrayBuffer):
 *   0 seq          worker increments on every data/eof/error event
 *   1 state        0 open, 1 eof, 2 error
 *   2 readPos      main-thread write cursor
 *   3 writePos     worker write cursor
 *   4 consumedSeq  main increments after freeing ring space
 */
import { parentPort, workerData } from 'node:worker_threads';
import * as net from 'node:net';
import * as tls from 'node:tls';

const { kind, path: socketPath, host, port, secure, ctrl: ctrlBuf, data: dataBuf } = workerData;
const RING = dataBuf.byteLength;
const ctrl = new Int32Array(ctrlBuf);
const data = new Uint8Array(dataBuf);
const SEQ = 0;
const STATE = 1;
const READ = 2;
const WRITE = 3;
const CONSUMED = 4;

let socket = null;
let done = false;
let pending = null; // { bytes, off }
let resumeTimer = null;

function signal() {
  Atomics.add(ctrl, SEQ, 1);
  Atomics.notify(ctrl, SEQ);
}

function freeSpace() {
  const r = Atomics.load(ctrl, READ);
  const w = Atomics.load(ctrl, WRITE);
  // One slot is reserved so a full ring is never mistaken for an empty one.
  return (r - w + RING - 1) % RING;
}

function push(bytes, offset = 0) {
  let off = offset;
  while (off < bytes.length) {
    const free = freeSpace();
    if (free <= 0) {
      pending = { bytes, off };
      pause();
      return;
    }
    const w = Atomics.load(ctrl, WRITE);
    const n = Math.min(free, bytes.length - off, RING - w);
    data.set(bytes.subarray(off, off + n), w);
    Atomics.store(ctrl, WRITE, (w + n) % RING);
    off += n;
    signal();
  }
  pending = null;
}

function pause() {
  if (!socket || resumeTimer) return;
  try { socket.pause(); } catch {}
  scheduleResume();
}

function scheduleResume() {
  if (resumeTimer || done) return;
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    if (done || !pending) return;
    const free = freeSpace();
    if (free <= 0) { scheduleResume(); return; }
    try {
      push(pending.bytes, pending.off);
      if (!pending) {
        pending = null;
        try { socket.resume(); } catch {}
      }
    } catch {
      scheduleResume();
    }
  }, 10);
}

function fail(error) {
  Atomics.store(ctrl, STATE, 2);
  signal();
  parentPort.postMessage({ type: 'error', message: String(error?.message || error) });
}

function finish() {
  if (done) return;
  done = true;
  if (pending) {
    // Nothing consumes after EOF; drop unread overflow rather than deadlock.
    pending = null;
  }
  Atomics.store(ctrl, STATE, 1);
  signal();
  try { parentPort.close(); } catch {}
}

function open() {
  if (kind === 'unix') {
    socket = net.connect({ path: socketPath });
  } else if (kind === 'tcp') {
    socket = net.connect({ host: String(host), port: Number(port) });
  } else if (kind === 'tls') {
    socket = tls.connect({ host: String(host), port: Number(port), rejectUnauthorized: false });
  } else {
    throw new Error(`unknown socket kind ${kind}`);
  }
  socket.on('data', (chunk) => push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
  socket.on('end', finish);
  socket.on('close', finish);
  socket.on('error', (error) => { fail(error); finish(); });
}

parentPort.on('message', (message) => {
  if (!message) return;
  if (message.type === 'write') {
    if (done || !socket) return;
    try { socket.write(Buffer.from(message.data)); } catch (error) { fail(error); }
  } else if (message.type === 'close') {
    done = true;
    try { socket?.end(); } catch {}
    try { socket?.destroy(); } catch {}
    try { parentPort.close(); } catch {}
  }
});

try {
  open();
} catch (error) {
  fail(error);
  finish();
}
