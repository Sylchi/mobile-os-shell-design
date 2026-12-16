/**
 * Node runtime for the `std` / `os` surface the shell was originally written
 * against the QuickJS `qjs:std` / `qjs:os` modules.
 *
 * The shell modules call a small, stable subset of those APIs. Rather than
 * rewrite every call site, this module backs that subset with Node builtins so
 * the same source runs under `/usr/bin/node`. The only intentionally different
 * behaviour is that `os.stat`/`os.lstat`/`os.readdir`/`os.getcwd`/`os.readlink`
 * keep the QuickJS `[value, errno]` shape, because callers read `result[0]`.
 */
import * as fs from 'node:fs';
import * as nodeOs from 'node:os';
import { spawnSync as nodeSpawnSync } from 'node:child_process';

const O = fs.constants;

/** A small `qjs:std` FILE stand-in. */
class NodeFile {
  constructor(fd, mode) {
    this.fd = fd;
    this.mode = mode;
    this.closed = false;
    this.pos = 0;
  }
  _ensure() {
    if (this.closed) throw new Error('file is closed');
  }
  _readToEnd(limit) {
    this._ensure();
    const chunks = [];
    let total = 0;
    const max = limit > 0 ? limit : Infinity;
    for (;;) {
      const want = Math.min(64 * 1024, max - total);
      if (want <= 0) break;
      const buf = Buffer.allocUnsafe(want);
      const n = fs.readSync(this.fd, buf, 0, want, this.pos + total);
      if (n <= 0) break;
      chunks.push(buf.subarray(0, n));
      total += n;
      // Regular files can be sized exactly; pseudo-files (/proc) report 0 and
      // must be read until EOF.
      if (n < want) break;
    }
    this.pos += total;
    return Buffer.concat(chunks, total);
  }
  readAsString() {
    return this._readToEnd(0).toString('utf8');
  }
  readAsArrayBuffer(size) {
    const buf = this._readToEnd(Math.max(0, Number(size) || 0));
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
  }
  read(arrayBuffer, offset = 0, length = arrayBuffer.byteLength) {
    this._ensure();
    const view = Buffer.from(arrayBuffer, offset, length);
    const n = fs.readSync(this.fd, view, 0, view.length, this.pos);
    this.pos += n;
    return n;
  }
  write(arrayBuffer, offset = 0, length = arrayBuffer.byteLength) {
    this._ensure();
    const view = Buffer.from(arrayBuffer, offset, length);
    const n = fs.writeSync(this.fd, view, 0, view.length, this.pos);
    this.pos += n;
    return n;
  }
  puts(value) {
    this._ensure();
    const buf = Buffer.from(String(value), 'utf8');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(this.fd, buf, off, buf.length - off, this.pos + off);
    this.pos += buf.length;
    return buf.length;
  }
  flush() {
    this._ensure();
    fs.fsyncSync(this.fd);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    fs.closeSync(this.fd);
  }
}

function openMode(mode) {
  const m = String(mode || 'r');
  if (m.includes('w')) return 'w';
  if (m.includes('a')) return 'a';
  return 'r';
}

function statShape(st) {
  // Spread-friendly plain object: Node's Stats keeps its fields on the
  // prototype, so `{ ...stat }` would otherwise drop mode/size.
  return {
    mode: st.mode,
    size: st.size,
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    uid: st.uid,
    gid: st.gid,
    rdev: st.rdev,
    blksize: st.blksize,
    blocks: st.blocks,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
    ctime: Math.floor(st.ctimeMs / 1000),
    birthtime: Math.floor(st.birthtimeMs / 1000),
    atimeMs: st.atimeMs,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    birthtimeMs: st.birthtimeMs,
    isFile: st.isFile(),
    isDirectory: st.isDirectory(),
    isSymbolicLink: st.isSymbolicLink(),
  };
}

function sleepSync(ms) {
  const wait = Math.max(0, Number(ms) || 0);
  if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
}

export const std = {
  getenv(name) {
    return process.env[String(name)];
  },
  exit(code = 0) {
    process.exit(Number(code) || 0);
  },
  getcwd() {
    return process.cwd();
  },
  strerror(errno) {
    return errno == null ? 'error' : `errno ${errno}`;
  },
  geterrno() {
    return 2;
  },
  open(path, mode = 'r') {
    return new NodeFile(fs.openSync(String(path), openMode(mode)), mode);
  },
  fdopen(fd, mode = 'r') {
    return new NodeFile(fd, mode);
  },
  popen(command, mode = 'r') {
    const result = nodeSpawnSync('/bin/sh', ['-c', String(command)], {
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
    });
    const out = result.stdout ?? Buffer.alloc(0);
    const err = result.stderr ?? Buffer.alloc(0);
    return {
      readAsString() { return out.toString('utf8'); },
      readAsArrayBuffer(size = out.length) { return out.buffer.slice(out.byteOffset, out.byteOffset + Math.min(size, out.length)); },
      read(arrayBuffer, offset = 0, length = arrayBuffer.byteLength) {
        const view = Buffer.from(arrayBuffer, offset, length);
        const n = Math.min(view.length, out.length);
        out.copy(view, 0, 0, n);
        return n;
      },
      write() { return 0; },
      puts() { return 0; },
      close() {},
      get stderr() { return err.toString('utf8'); },
      get status() { return result.status; },
    };
  },
};

export const os = {
  ...O,
  O_CREAT: O.O_CREAT,
  O_WRONLY: O.O_WRONLY,
  O_TRUNC: O.O_TRUNC,
  O_RDONLY: O.O_RDONLY,
  SIGTERM: 'SIGTERM',
  SIGKILL: 'SIGKILL',
  WNOHANG: 1,
  stat(p) {
    return [statShape(fs.statSync(String(p))), 0];
  },
  lstat(p) {
    return [statShape(fs.lstatSync(String(p))), 0];
  },
  readlink(p) {
    return [fs.readlinkSync(String(p)), 0];
  },
  remove(p) {
    fs.unlinkSync(String(p));
  },
  unlink(p) {
    fs.unlinkSync(String(p));
  },
  mkdir(p, mode = 0o755) {
    fs.mkdirSync(String(p), { mode });
  },
  rmdir(p) {
    fs.rmdirSync(String(p));
  },
  readdir(p) {
    return [fs.readdirSync(String(p)), 0];
  },
  uname() {
    return {
      sysname: 'Linux',
      nodename: nodeOs.hostname(),
      release: nodeOs.release(),
      version: nodeOs.version(),
      machine: nodeOs.machine(),
    };
  },
  platform() {
    return process.platform;
  },
  arch() {
    return process.arch;
  },
  cpus() {
    return nodeOs.cpus();
  },
  hostname() {
    return nodeOs.hostname();
  },
  release() {
    return nodeOs.release();
  },
  uptime() {
    return nodeOs.uptime();
  },
  getpid() {
    return process.pid;
  },
  getuid() {
    return typeof process.getuid === 'function' ? process.getuid() : 0;
  },
  userInfo() {
    return nodeOs.userInfo();
  },
  getcwd() {
    return [process.cwd(), 0];
  },
  chdir(p) {
    process.chdir(String(p));
  },
  now() {
    return Date.now();
  },
  sleep(ms) {
    sleepSync(ms);
  },
  kill(pid, sig = 'SIGTERM') {
    process.kill(Number(pid), sig);
  },
  open(p, flags, mode = 0o644) {
    return fs.openSync(String(p), flags, mode);
  },
  close(fd) {
    fs.closeSync(fd);
  },
  read(fd, arrayBuffer, offset = 0, length = arrayBuffer.byteLength) {
    return fs.readSync(fd, Buffer.from(arrayBuffer, offset, length), 0, length, null);
  },
  write(fd, arrayBuffer, offset = 0, length = arrayBuffer.byteLength) {
    return fs.writeSync(fd, Buffer.from(arrayBuffer, offset, length), 0, length, null);
  },
  setTimeout(fn, ms = 0, ...args) {
    return setTimeout(fn, ms, ...args);
  },
  setInterval(fn, ms = 0, ...args) {
    return setInterval(fn, ms, ...args);
  },
  clearTimeout(handle) {
    clearTimeout(handle);
  },
  clearInterval(handle) {
    clearInterval(handle);
  },
};

// `osmod` is the alias several modules imported from `qjs:os`.
export const osmod = os;

// Kept for parity with the QuickJS surface. The synchronous process/pipe
// primitives have no Node equivalent and are only used by the qjs transport
// helpers, which now use Node's socket layer instead.
export function unsupported(name) {
  return () => {
    throw new Error(`os.${name} is not available under Node`);
  };
}
