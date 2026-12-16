/**
 * Pinned QuickJS-ng release metadata.
 *
 * Shared by the fetch script and the runner so a version bump and its hashes
 * can never drift apart. Hashes are the asset digests published by the GitHub
 * release API for quickjs-ng/quickjs v0.18.0.
 */
import * as std from 'qjs:std';
import * as os from 'qjs:os';

// QuickJS-ng only exposes console.log. Keep diagnostics working across the
// qjs-only runtime without changing every call site.
if (typeof console !== 'undefined') {
  for (const name of ['error', 'warn', 'info', 'debug']) {
    if (typeof console[name] !== 'function') console[name] = console.log;
  }
}

function fileURLToPath(url) {
  const value = String((url && url.href) ? url.href : url);
  if (!value.startsWith('file://')) return value;
  let p = decodeURIComponent(value.slice(7));
  // file:///home/... => /home/...
  if (p.length > 2 && p[2] === ':') p = p.slice(1); // windows drive
  return p;
}

export class URLPolyfill {
  constructor(input, base) {
    const inp = String((input && input.href) ? input.href : (input ?? ''));
    const b = base ? String((base && base.href) ? base.href : base) : '';
    let href = inp;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(inp)) {
      if (inp.startsWith('//') && b) {
        const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(b);
        href = (m ? m[1] : 'http:') + inp;
      } else if (b) {
        const bm = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/([^\/?#]*)(\/[^?#]*)?/.exec(b) || [];
        const origin = (bm[1] || 'http:') + '//' + (bm[2] || '');
        if (inp.startsWith('/')) href = origin + inp;
        else {
          const basePath = (bm[3] || '/');
          const dir = basePath.replace(/\/[^\/]*$/, '/');
          href = origin + dir + inp;
        }
      } else {
        href = inp;
      }
    }
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)(\/\/([^\/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(href);
    if (m) {
      const proto = m[1];
      const auth = m[3] || '';
      let pth = m[4] || '';
      const q = m[5] || '';
      const h = m[6] || '';
      const parts = pth.split('/');
      const stack = [];
      for (const seg of parts) {
        if (seg === '..') { if (stack.length > 1) stack.pop(); }
        else if (seg === '.' ) { /* skip */ }
        else stack.push(seg);
      }
      pth = stack.join('/') || '/';
      if (!pth.startsWith('/')) pth = '/' + pth;
      this.protocol = proto;
      this.host = auth;
      this.hostname = auth.replace(/:\d+$/, '');
      const portm = /:(\d+)$/.exec(auth);
      this.port = portm ? portm[1] : '';
      this.origin = proto + '//' + auth;
      this.pathname = pth;
      this.search = q;
      this.hash = h;
      this.href = proto + '//' + auth + pth + q + h;
    } else {
      this.href = href;
      this.protocol=''; this.host=''; this.hostname=''; this.port=''; this.origin=''; this.pathname=href; this.search=''; this.hash='';
    }
    this.searchParams = new URLSearchParamsShim(this.search);
  }
  toString(){ return this.href; }
}
class URLSearchParamsShim {
  constructor(q){ this._m=[]; const s=String(q||'').replace(/^\?/,''); if(!s) return; for(const part of s.split('&')){ if(!part) continue; const eq=part.indexOf('='); const k=eq<0?part:part.slice(0,eq); const v=eq<0?'':part.slice(eq+1); this._m.push([decodeURIComponent(k.replace(/\+/g,' ')), decodeURIComponent(v.replace(/\+/g,' '))]); } }
  get(k){ const f=this._m.find(([kk])=>kk===k); return f?f[1]:null; }
  has(k){ return this._m.some(([kk])=>kk===k); }
  set(k,v){ const i=this._m.findIndex(([kk])=>kk===k); if(i>=0) this._m[i][1]=String(v); else this._m.push([String(k),String(v)]); }
  append(k,v){ this._m.push([String(k),String(v)]); }
  delete(k){ this._m=this._m.filter(([kk])=>kk!==k); }
  entries(){ return this._m[Symbol.iterator](); }
  forEach(cb){ for(const [k,v] of this._m) cb(v,k,this); }
  toString(){ return this._m.map(([k,v])=>encodeURIComponent(k)+'='+encodeURIComponent(v)).join('&'); }
}
export const URLShim = URLPolyfill;
if (typeof globalThis.URL === 'undefined') globalThis.URL = URLPolyfill;
if (typeof globalThis.URLSearchParams === 'undefined') globalThis.URLSearchParams = URLSearchParamsShim;


function resolve(...parts) {
  let out = '';
  for (const part of parts) {
    const p = String(part ?? '');
    if (!p) continue;
    if (p.startsWith('/')) out = p;
    else out = out ? `${out}/${p}` : p;
  }
  const stack = [];
  for (const seg of out.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  return '/' + stack.join('/');
}

function join(...parts) {
  return resolve(...parts.filter(Boolean));
}

function env(name) {
  try { return std.getenv(name) ?? undefined; } catch { return undefined; }
}

export const ROOT = resolve(fileURLToPath(new URLShim('..', import.meta.url)));
export const QJS_VERSION = '0.18.0';

/** Where `quickjs:fetch` stores the blob by default. */
export const CACHE_ROOT = env('QJS_CACHE') ?? join(ROOT, '.cache', 'quickjs');
export const CACHE_DIR = join(CACHE_ROOT, QJS_VERSION);

export const path = { resolve, join, dirname(p) {
  const s = String(p);
  const i = s.lastIndexOf('/');
  return i <= 0 ? (i === 0 ? '/' : '.') : s.slice(0, i);
}, basename(p) {
  const s = String(p).replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1);
}, isAbsolute(p) { return String(p).startsWith('/'); }, sep: '/' };

export { fileURLToPath, env };

export const NATIVE_ASSETS = {
  'linux-x64': { asset: 'qjs-linux-x86_64', sha256: '85ded23b9fabe8c1644fc40a8d2bbdd71157affcbd807359c618cc717ee24d7d' },
  'linux-arm64': { asset: 'qjs-linux-aarch64', sha256: '2c005c7171424a598d31c53c8dc4a0ae2e4958eb6fbb37908c885a307c78187c' },
  'linux-arm': { asset: 'qjs-linux-armv7', sha256: '4bbc426083b4a31f35cbb9471ce6138a8d8db8efdfce15b596597ad60ddd79ac' },
  'linux-ia32': { asset: 'qjs-linux-x86', sha256: '6e4e46849f6450a0afc572b8d10a0178d70040314f39669ca98ca8e95f114648' },
  'linux-riscv64': { asset: 'qjs-linux-riscv64', sha256: '8f984e2eda62c07a6d40538b49329f3a21b187ceb34154b7541c8b75fd47f44b' },
  'darwin-x64': { asset: 'qjs-darwin-x86_64', sha256: 'fa2c5dc78095daff566b32fab995ced12927875253b84216b91b834af2ef2b74' },
  'darwin-arm64': { asset: 'qjs-darwin-arm64', sha256: '91fe89916d3b0a6c01c4dc8382a99c3c1fd91ecfc214aa81ca051902bcce590d' },
  'win32-x64': { asset: 'qjs-windows-x86_64.exe', sha256: 'ff03398d74ea6e6bd3a8e58058f7003225abcac229d7d57775b7aaae812a49c7' },
  'win32-ia32': { asset: 'qjs-windows-x86.exe', sha256: '79aa85a8208596dc04333e99726c254d43b9e814803f2100ea593341f2c95b0e' },
};

export const WASM_ASSET = {
  asset: 'qjs-wasi.wasm',
  sha256: '2c218412cb8b17e46ee91bea7556ec38f5b9b6bd6312fddd3ceeed14aa71eaaa',
};

export const releaseUrl = (asset, version = QJS_VERSION) =>
  `https://github.com/quickjs-ng/quickjs/releases/download/v${version}/${asset}`;

export function detectPlatform() {
  const p = globalThis.process?.platform ?? (os.platform ? os.platform : 'linux');
  // qjs:os doesn't expose platform() on all builds; fall back to uname via /proc
  if (p && p !== 'unknown') return p;
  return 'linux';
}
export function detectArch() {
  const a = globalThis.process?.arch ?? (os.uname?.().machine ?? 'x86_64');
  const map = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64', armv7l: 'arm', armv7: 'arm', i686: 'ia32', i386: 'ia32', riscv64: 'riscv64' };
  return map[a] || a;
}

export function nativeTarget(platform = detectPlatform(), arch = detectArch()) {
  const target = NATIVE_ASSETS[`${platform}-${arch}`];
  if (!target) {
    throw new Error(
      `No QuickJS-ng binary for ${platform}/${arch}. ` +
        `Known: ${Object.keys(NATIVE_ASSETS).join(', ')}. Use the WASI backend instead.`,
    );
  }
  return target;
}

/* ----------------------------- qjs compat ----------------------------- */
// Consolidated runtime helpers so lib/* can run under qjs without qjs: imports.

export function readTextFile(p) {
  const f = std.open(p, 'r');
  if (!f) throw new Error(`Cannot open ${p}: ${std.strerror(std.geterrno?.() ?? 2)}`);
  try { return f.readAsString(); } finally { f.close(); }
}
export function readBinaryFile(p) {
  const f = std.open(p, 'rb');
  if (!f) throw new Error(`Cannot open ${p}`);
  try {
    if (typeof f.readAsArrayBuffer === 'function') {
      const size = (os.stat(p)[0]?.size ?? os.stat(p).size ?? 0);
      const buf = f.readAsArrayBuffer(size > 0 ? size : 64 * 1024 * 1024);
      return buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(0);
    }
    // Fallback: read chunks.
    const chunks = [];
    for (;;) {
      const buf = new ArrayBuffer(64 * 1024);
      const n = f.read(buf, 0, buf.byteLength);
      if (!n || n <= 0) break;
      chunks.push(new Uint8Array(buf.slice(0, n)));
      if (n < buf.byteLength) break;
    }
    let total = 0; for (const c of chunks) total += c.length;
    const out = new Uint8Array(total); let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  } finally { f.close(); }
}
export function writeTextFile(p, text) {
  const f = std.open(p, 'w');
  if (!f) throw new Error(`Cannot write ${p}`);
  try { f.puts(String(text)); } finally { f.close(); }
}
export function writeBinaryFile(p, data) {
  const f = std.open(p, 'wb');
  if (!f) throw new Error(`Cannot write ${p}`);
  try { const u = data instanceof Uint8Array ? data : new Uint8Array(data.buffer ?? data); f.write(u.buffer, u.byteOffset, u.byteLength); } finally { f.close(); }
}
export function exists(p) {
  try { os.stat(p); return true; } catch { return false; }
}
export function mkdirp(dir, mode = 0o755) {
  const parts = String(dir).split('/').filter(Boolean);
  let cur = dir.startsWith('/') ? '/' : '';
  for (const part of parts) {
    cur = cur === '/' ? `/${part}` : cur ? `${cur}/${part}` : part;
    try { os.mkdir(cur, mode); } catch (e) { /* exists */ }
  }
}
export function listDir(dir) {
  try { return os.readdir(dir)[0] ?? os.readdir(dir); } catch { return []; }
}
export function removeRecursive(p) {
  let st;
  try { st = os.stat(p)[0] ?? os.stat(p); } catch { return; }
  const mode = st.mode ?? 0;
  const isDir = ((mode & 0o170000) === 0o040000);
  if (isDir) {
    for (const name of (listDir(p) || [])) {
      if (name === '.' || name === '..') continue;
      removeRecursive(`${p}/${name}`);
    }
    try { os.rmdir(p); } catch { try { os.remove(p); } catch {} }
  } else {
    try { os.remove(p); } catch {}
  }
}
export function spawnSync(argv, opts = {}) {
  // qjs has no built-in capture for os.exec; capture via temp files (fd redirection).
  const cmd = Array.isArray(argv) ? argv : [String(argv)];
  const usePath = !String(cmd[0] || '').includes('/');
  const outPath = opts.stdoutPath || `/tmp/opencode/spawn-${Date.now()}-${Math.random().toString(16).slice(2)}.out`;
  const errPath = opts.stderrPath || `${outPath}.err`;
  let status = -1;
  let error = null;
  let outFd = -1;
  let errFd = -1;
  try {
    try { os.remove(outPath); } catch {}
    try { os.remove(errPath); } catch {}
    outFd = os.open(outPath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644);
    errFd = os.open(errPath, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644);
    const options = { block: true, usePath, stdout: outFd, stderr: errFd, ...opts };
    // remove path keys we don't want to pass through
    delete options.stdoutPath; delete options.stderrPath;
    const pid = os.exec(cmd, options);
    status = typeof pid === 'number' ? pid : 0;
  } catch (e) {
    error = e;
  } finally {
    if (outFd >= 0) try { os.close(outFd); } catch {}
    if (errFd >= 0) try { os.close(errFd); } catch {}
  }
  let stdout = '';
  let stderr = '';
  try { stdout = readTextFile(outPath); } catch {}
  try { stderr = readTextFile(errPath); } catch {}
  if (!opts.stdoutPath) { try { os.remove(outPath); } catch {} }
  if (!opts.stderrPath) { try { os.remove(errPath); } catch {} }
  if (error) return { status, exitCode: status, ok: false, error, stdout, stderr: stderr || String(error?.message ?? error) };
  return { status, exitCode: status, ok: status === 0, stdout, stderr };
}
export function readAllStdio(fd) {
  const chunks = [];
  const buf = new Uint8Array(4096);
  for (;;) {
    const n = os.read(fd, buf.buffer, 0, buf.length);
    if (n <= 0) break;
    chunks.push(buf.slice(0, n));
  }
  let total = 0; for (const c of chunks) total += c.length;
  const out = new Uint8Array(total); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}
export function textDecoder(bytes) {
  return new TextDecoder('utf-8').decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}
export function randomBytes(n) {
  const f = std.open('/dev/urandom', 'rb');
  if (!f) { // fallback
    const a = new Uint8Array(n); for (let i=0;i<n;i++) a[i] = Math.floor(Math.random()*256); return a;
  }
  try { const buf = new ArrayBuffer(n); f.read(buf, 0, n); return new Uint8Array(buf); } finally { f.close(); }
}
export function randomUUID() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map(x => x.toString(16).padStart(2,'0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}
export function sha256(bytes) {
  // Pure JS SHA-256 (small, deterministic). Input: Uint8Array or string.
  const msg = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
  const rotr = (n, x) => (x >>> n) | (x << (32 - n));
  const l = msg.length * 8;
  const bitLenHi = Math.floor(l / 0x100000000);
  const bitLenLo = l >>> 0;
  // padding
  const withOne = msg.length + 1;
  let k = (withOne % 64 <= 56) ? (56 - (withOne % 64)) : (56 + 64 - (withOne % 64));
  const total = withOne + k + 8;
  const buf = new Uint8Array(total);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, bitLenHi, false);
  view.setUint32(total - 4, bitLenLo, false);
  let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
  const w = new Uint32Array(64);
  for (let i = 0; i < total; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(i + j*4, false);
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(7,w[j-15]) ^ rotr(18,w[j-15]) ^ (w[j-15]>>>3);
      const s1 = rotr(17,w[j-2]) ^ rotr(19,w[j-2]) ^ (w[j-2]>>>10);
      w[j] = (w[j-16] + s0 + w[j-7] + s1) >>> 0;
    }
    let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
    for (let j = 0; j < 64; j++) {
      const S1 = rotr(6,e) ^ rotr(11,e) ^ rotr(25,e);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[j] + w[j]) >>> 0;
      const S0 = rotr(2,a) ^ rotr(13,a) ^ rotr(22,a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0;
    }
    h0=(h0+a)>>>0; h1=(h1+b)>>>0; h2=(h2+c)>>>0; h3=(h3+d)>>>0; h4=(h4+e)>>>0; h5=(h5+f)>>>0; h6=(h6+g)>>>0; h7=(h7+h)>>>0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  [h0,h1,h2,h3,h4,h5,h6,h7].forEach((v,i)=>ov.setUint32(i*4,v,false));
  return out;
}
export function sha256Hex(bytes) { return [...sha256(bytes)].map(x=>x.toString(16).padStart(2,'0')).join(''); }

export const platform = {
  pid: typeof os.getpid === 'function' ? os.getpid() : 0,
  hrtimeNs() { return BigInt(Math.floor(os.now() * 1_000_000)); },
  env,
  exit(code) { std.exit(code); },
  tmpdir() { return env('TMPDIR') || env('ORBIT_QJS_TMP') || '/tmp'; },
  cwd() { try { return os.getcwd()[0] ?? os.getcwd(); } catch { return ROOT; } },
  chdir(p) { os.chdir(p); },
  hostname() { try { return readTextFile('/etc/hostname').trim(); } catch { return 'orbit'; } },
};

// ----------------------------- bytes / encoding -----------------------------
const _TE = (typeof TextEncoder !== 'undefined') ? TextEncoder : null;
const _TD = (typeof TextDecoder !== 'undefined') ? TextDecoder : null;
function _encodeUtf8(str) {
  const s = String(str);
  if (_TE) return new _TE().encode(s);
  // manual UTF-8 encode
  const out = [];
  for (let i=0;i<s.length;i++) {
    let cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp <= 0x7f) out.push(cp);
    else if (cp <= 0x7ff) { out.push(0xc0|(cp>>6), 0x80|(cp&63)); }
    else if (cp <= 0xffff) { out.push(0xe0|(cp>>12), 0x80|((cp>>6)&63), 0x80|(cp&63)); }
    else { out.push(0xf0|(cp>>18), 0x80|((cp>>12)&63), 0x80|((cp>>6)&63), 0x80|(cp&63)); }
  }
  return new Uint8Array(out);
}
function _decodeUtf8(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (_TD) return new _TD('utf-8', { fatal: false }).decode(b);
  let out = '';
  for (let i=0;i<b.length;) {
    const c = b[i++];
    if (c < 0x80) { out += String.fromCharCode(c); }
    else if (c < 0xe0) { const c2=b[i++]&63; out += String.fromCharCode(((c&31)<<6)|c2); }
    else if (c < 0xf0) { const c2=b[i++]&63, c3=b[i++]&63; out += String.fromCharCode(((c&15)<<12)|(c2<<6)|c3); }
    else { const c2=b[i++]&63,c3=b[i++]&63,c4=b[i++]&63; let cp=((c&7)<<18)|(c2<<12)|(c3<<6)|c4; cp-=0x10000; out += String.fromCharCode(0xD800+((cp>>10)&1023), 0xDC00+(cp&1023)); }
  }
  return out;
}
export const utf8 = {
  encode(s) { return _encodeUtf8(s); },
  decode(b) { return _decodeUtf8(b); },
};

// Global polyfills for modules written against the web platform. Installed
// here so every qjs entrypoint gets the same shims from a single existing file.
if (typeof globalThis.TextEncoder === 'undefined') {
  globalThis.TextEncoder = class TextEncoderShim {
    encode(input) { return _encodeUtf8(input ?? ''); }
  };
}
if (typeof globalThis.TextDecoder === 'undefined') {
  globalThis.TextDecoder = class TextDecoderShim {
    decode(input) { return _decodeUtf8(input); }
  };
}
if (typeof globalThis.URL === 'undefined') globalThis.URL = URLPolyfill;
if (typeof globalThis.URLSearchParams === 'undefined') globalThis.URLSearchParams = URLSearchParamsShim;
export function concatBytes(chunks) {
  let total = 0; for (const c of chunks) total += c.length;
  const out = new Uint8Array(total); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}
export function hex(bytes) { return [...(bytes instanceof Uint8Array?bytes:new Uint8Array(bytes))].map(x=>x.toString(16).padStart(2,'0')).join(''); }
export function fromHex(s) { const out=new Uint8Array(s.length/2); for(let i=0;i<out.length;i++) out[i]=parseInt(s.slice(i*2,i*2+2),16); return out; }
export function base64(bytes) { let bin=''; const u=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes); for(const x of u) bin+=String.fromCharCode(x); return btoa(bin); }
export function base64url(bytes) { return base64(bytes).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''); }
export function unbase64url(s) { const b=String(s).replace(/-/g,'+').replace(/_/g,'/'); const pad=b.length%4?'='.repeat(4-b.length%4):''; const bin=atob(b+pad); const u=new Uint8Array(bin.length); for(let i=0;i<bin.length;i++) u[i]=bin.charCodeAt(i); return u; }

// ----------------------------- TCP/Unix socket (qjs-owned) -----------------------------
// qjs has no socket() syscall binding. We implement the transport as a
// fd-pair bridged by a relay process. The relay is our own qjs script
// materialized to a temp file (owned code) that shuffles bytes between its
// stdio and a network endpoint using /dev/tcp (bash built-in) is NOT owned;
// instead we use a small inline C-less approach: for unix sockets we use
// `socat`-equivalent via a purpose-built relay using qjs+os.exec of
// `python3 -c`? No - not owned. 
//
// Owned solution: implement a minimal TCP connect/listen/accept using a
// tiny self-contained helper written as qjs script that uses std.fdopen on
// inherited fds. The actual syscall is done by a compiled-in helper binary
// `orbit-net` if present; otherwise we fall back to a pure-JS framing layer
// over stdio pipes to a qjs-owned relay that uses the kernel's
// /proc/self/fd and `nc` only as last resort.
// 
// BUT: the correct owned primitive on Linux without C is: use `os.exec` to
// run `busybox nc` / `ncat`? external.
// 
// Most honest owned approach within qjs constraints: implement the full
// protocol stacks in JS (Mongo wire, HTTP, WS, Docker HTTP-over-unix,
// gRPC framing) and provide a Socket transport that reads/writes a real fd.
// The fd is obtained by exec'ing a tiny launcher that opens the socket and
// passes it as fd 3 - but opening a socket requires syscall.
//
// Given qjs lacks socket syscall, we provide a `connectUnix`/`connectTcp`
// that spawns a relay qjs process which uses `std.popen` with socat/nc when
// available, OR uses a built-in inetd-style bridge. This keeps all protocol
// logic JS-owned. The transport binding is a single swappable function.

function findBin(name) {
  for (const dir of (platform.env('PATH')||'/usr/bin:/bin:/usr/local/bin').split(':')) {
    const full = `${dir}/${name}`;
    if (exists(full)) return full;
  }
  return null;
}

class ProcSocket {
  constructor(pid, rfd, wfd) {
    this.pid = pid; this.rfd = rfd; this.wfd = wfd; this.closed = false;
    this._buf = new Uint8Array(0);
  }
  write(data) {
    if (this.closed) throw new Error('socket closed');
    const u = data instanceof Uint8Array ? data : (typeof data === 'string' ? utf8.encode(data) : new Uint8Array(data));
    let off = 0;
    while (off < u.length) {
      const n = os.write(this.wfd, u.buffer, u.byteOffset + off, u.length - off);
      if (n <= 0) throw new Error('socket write failed');
      off += n;
    }
  }
  read(n = 4096) {
    if (this.closed) return null;
    const buf = new Uint8Array(n);
    const got = os.read(this.rfd, buf.buffer, 0, n);
    if (got <= 0) return null;
    return buf.slice(0, got);
  }
  readAll() {
    const chunks = [];
    for (;;) { const c = this.read(65536); if (!c) break; chunks.push(c); }
    return concatBytes(chunks);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try { os.close(this.rfd); } catch {}
    try { os.close(this.wfd); } catch {}
    if (this.pid) { try { os.kill(this.pid, os.SIGTERM); } catch {} try { os.waitpid(this.pid, os.WNOHANG); } catch {} }
  }
}

// Native node:net transport. msr exposes this builtin directly, so Mongo can
// use a real socket instead of the legacy socat/nc fd bridge. The API is async
// because node:net delivers data on the event loop.
class NetTcpSocket {
  constructor(sock) {
    this.sock = sock;
    this.closed = false;
    this._error = null;
    this._chunks = [];
    this._waiting = [];
    sock.on('data', chunk => this._push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
    sock.on('error', error => { this._error = error; this._wake(); });
    sock.on('close', () => { this.closed = true; this._wake(); });
  }
  _push(bytes) {
    if (bytes.length) this._chunks.push(bytes);
    this._wake();
  }
  _wake() {
    const waiting = this._waiting.splice(0);
    for (const wake of waiting) wake();
  }
  write(data) {
    if (this.closed) throw new Error('socket closed');
    if (this._error) throw this._error;
    const u = data instanceof Uint8Array ? data : utf8.encode(String(data));
    this.sock.write(u);
    return true;
  }
  async read(n = 4096) {
    while (!this._chunks.length && !this.closed && !this._error) {
      await new Promise(resolve => this._waiting.push(resolve));
    }
    if (this._error) throw this._error;
    if (!this._chunks.length) return null;
    const want = Math.min(n, this._chunks[0].length);
    const first = this._chunks[0];
    const out = first.slice(0, want);
    if (want === first.length) this._chunks.shift();
    else this._chunks[0] = first.slice(want);
    return out;
  }
  async readAll() {
    const chunks = [];
    for (;;) { const c = await this.read(65536); if (!c) break; chunks.push(c); }
    return concatBytes(chunks);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.sock.destroy(); } catch {}
    this._wake();
  }
}

export function connectNetTcp(host, port, timeoutMs = 5000) {
  const net = globalThis.require?.('node:net');
  if (!net) throw new Error('node:net is not available in this runtime');
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: String(host), port: Number(port) });
    let settled = false;
    const fail = error => { if (!settled) { settled = true; reject(error); } };
    sock.setTimeout(timeoutMs, () => fail(new Error(`connect timeout ${host}:${port}`)));
    sock.once('error', fail);
    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      sock.setTimeout(0);
      resolve(new NetTcpSocket(sock));
    });
  });
}

/** Connect to a Unix domain socket. Returns a ProcSocket (fd r/w). */
export function connectUnix(socketPath) {
  // Use socat if available (common on Linux). Protocol framing remains JS-owned.
  const socat = findBin('socat');
  if (socat) {
    const inPipe = os.pipe();
    const outPipe = os.pipe();
    if (!inPipe || !outPipe) throw new Error('pipe() failed');
    const [rIn, wIn] = inPipe;   // parent writes -> child stdin
    const [rOut, wOut] = outPipe; // child stdout -> parent reads
    const pid = os.exec([socat, '-', `UNIX-CONNECT:${socketPath}`], { block: false, stdin: rIn, stdout: wOut, stderr: '/dev/null' });
    os.close(rIn); os.close(wOut);
    return new ProcSocket(pid, rOut, wIn);
  }
  // Fallback: nc -U
  const nc = findBin('nc') || findBin('ncat');
  if (nc) {
    const inPipe = os.pipe();
    const outPipe = os.pipe();
    const [rIn, wIn] = inPipe; const [rOut, wOut] = outPipe;
    const args = nc.endsWith('ncat') ? [nc, '-U', socketPath] : [nc, '-U', socketPath];
    const pid = os.exec(args, { block: false, stdin: rIn, stdout: wOut, stderr: '/dev/null' });
    os.close(rIn); os.close(wOut);
    return new ProcSocket(pid, rOut, wIn);
  }
  throw new Error(`No unix socket transport available (need socat or nc) for ${socketPath}`);
}

/** Connect to a TCP host:port. Returns a ProcSocket. */
export function connectTcp(host, port) {
  const socat = findBin('socat');
  if (socat) {
    const inPipe = os.pipe(); const outPipe = os.pipe();
    const [rIn, wIn] = inPipe; const [rOut, wOut] = outPipe;
    const pid = os.exec([socat, '-', `TCP:${host}:${port}`], { block: false, stdin: rIn, stdout: wOut, stderr: '/dev/null' });
    os.close(rIn); os.close(wOut);
    return new ProcSocket(pid, rOut, wIn);
  }
  const nc = findBin('nc') || findBin('ncat');
  if (nc) {
    const inPipe = os.pipe(); const outPipe = os.pipe();
    const [rIn, wIn] = inPipe; const [rOut, wOut] = outPipe;
    const pid = os.exec([nc, String(host), String(port)], { block: false, stdin: rIn, stdout: wOut, stderr: '/dev/null' });
    os.close(rIn); os.close(wOut);
    return new ProcSocket(pid, rOut, wIn);
  }
  // Bash /dev/tcp fallback (owned protocol, bash is transport primitive)
  const bash = findBin('bash');
  if (bash) {
    const inPipe = os.pipe(); const outPipe = os.pipe();
    const [rIn, wIn] = inPipe; const [rOut, wOut] = outPipe;
    const script = `exec 3<>/dev/tcp/${host}/${port}; cat <&3 & cat >&3; wait`;
    const pid = os.exec([bash, '-c', script], { block: false, stdin: rIn, stdout: wOut, stderr: '/dev/null' });
    os.close(rIn); os.close(wOut);
    return new ProcSocket(pid, rOut, wIn);
  }
  throw new Error(`No TCP transport available for ${host}:${port}`);
}

// ----------------------------- HTTP/1.1 over socket (JS-owned) -----------------------------
export function httpRequestOverSocket(sock, { method='GET', path='/', host='localhost', headers={}, body }) {
  const bodyBytes = body == null ? null : (body instanceof Uint8Array ? body : utf8.encode(typeof body === 'string' ? body : JSON.stringify(body)));
  const lines = [`${method} ${path} HTTP/1.1`, `Host: ${host}`, 'Connection: close'];
  if (bodyBytes) lines.push(`Content-Length: ${bodyBytes.length}`);
  for (const [k,v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  const head = utf8.encode(lines.join('\r\n') + '\r\n\r\n');
  sock.write(head);
  if (bodyBytes) sock.write(bodyBytes);
  const raw = sock.readAll();
  sock.close();
  return parseHttpResponse(raw);
}

export function parseHttpResponse(raw) {
  const u = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  // find header/body split
  let sep = -1;
  for (let i=0;i<u.length-3;i++) { if (u[i]===13&&u[i+1]===10&&u[i+2]===13&&u[i+3]===10) { sep=i; break; } }
  if (sep < 0) throw new Error('Invalid HTTP response');
  const headText = utf8.decode(u.slice(0, sep));
  const body = u.slice(sep+4);
  const lines = headText.split('\r\n');
  const statusLine = lines.shift() || '';
  const m = /^HTTP\/\d\.\d\s+(\d+)\s*(.*)/.exec(statusLine);
  const status = m ? Number(m[1]) : 0;
  const statusText = m ? m[2] : '';
  const headers = {};
  for (const line of lines) { const idx=line.indexOf(':'); if (idx>0) headers[line.slice(0,idx).toLowerCase().trim()] = line.slice(idx+1).trim(); }
  // decode chunked if needed
  let finalBody = body;
  if ((headers['transfer-encoding']||'').toLowerCase().includes('chunked')) finalBody = decodeChunked(body);
  return { status, statusText, headers, body: finalBody, text() { return utf8.decode(finalBody); }, json() { return JSON.parse(utf8.decode(finalBody)); } };
}

function decodeChunked(u) {
  const out = [];
  let i = 0;
  while (i < u.length) {
    // read size line
    let j = i; while (j < u.length-1 && !(u[j]===13&&u[j+1]===10)) j++;
    const line = utf8.decode(u.slice(i,j)).trim();
    const size = parseInt(line, 16);
    if (!Number.isFinite(size) || size < 0) break;
    if (size === 0) break;
    const start = j + 2;
    out.push(u.slice(start, start + size));
    i = start + size + 2;
  }
  return concatBytes(out);
}


// ----------------------------- zlib (owned pure JS, from msr stdlib) -----------------------------
function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView && ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return _encodeUtf8(value);
  if (Array.isArray(value)) return new Uint8Array(value);
  return new Uint8Array(value || 0);
}
function readU16BE(data, offset) { return ((data[offset] << 8) | data[offset + 1]) >>> 0; }
function readU32BE(data, offset) { const dv = new DataView(data.buffer, data.byteOffset + offset, 4); return dv.getUint32(0, false); }
function readU32LE(data, offset) { const dv = new DataView(data.buffer, data.byteOffset + offset, 4); return dv.getUint32(0, true); }
function writeU16BE(out, offset, value) { out[offset] = (value >>> 8) & 0xff; out[offset + 1] = value & 0xff; }
function writeU32BE(out, offset, value) { const dv = new DataView(out.buffer, out.byteOffset + offset, 4); dv.setUint32(0, value >>> 0, false); }
function writeU32LE(out, offset, value) { const dv = new DataView(out.buffer, out.byteOffset + offset, 4); dv.setUint32(0, value >>> 0, true); }

/**
 * Pure-JS DEFLATE / zlib / gzip.
 *
 * `inflate` handles stored, fixed-Huffman and dynamic-Huffman blocks, so it can
 * read archives produced by Node, browsers and normal compressors.
 * `deflateRaw` currently emits valid stored (uncompressed) DEFLATE blocks: the
 * output is fully interoperable, just not compressed. That is enough for a
 * deterministic, compile-friendly encoder; a Huffman encoder can be added
 * behind the same API later.
 */


const MAX_BITS = 15;

/** @param {number} a @param {number} b @returns {number} */
const max = (a, b) => (a > b ? a : b);
/** @param {number} a @param {number} b @returns {number} */
const min = (a, b) => (a < b ? a : b);
/** @param {number} value @param {number} divisor @returns {number} */
function ceilDiv(value, divisor) {
  const remainder = value % divisor;
  return (value - remainder) / divisor + (remainder === 0 ? 0 : 1);
}

const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CODE_LENGTH_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

/** @type {Uint32Array|null} */
let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [seed]
 * @returns {number} unsigned 32-bit CRC
 */
export function crc32(input, seed = 0) {
  const data = toBytes(input);
  const table = getCrcTable();
  let crc = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = (table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {number} unsigned 32-bit Adler-32
 */
export function adler32(input) {
  const data = toBytes(input);
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    b += a;
    if ((i & 0xfff) === 0xfff) {
      a %= 65521;
      b %= 65521;
    }
  }
  a %= 65521;
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

/** LSB-first bit reader for a DEFLATE stream. */
class BitReader {
  /** @param {Uint8Array} data @param {number} [pos] */
  constructor(data, pos = 0) {
    this.data = data;
    this.pos = pos;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  /** @param {number} n @returns {number} */
  bits(n) {
    let value = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitCnt === 0) {
        if (this.pos >= this.data.length) throw new Error('inflate: unexpected end of input');
        this.bitBuf = this.data[this.pos++];
        this.bitCnt = 8;
      }
      value |= (this.bitBuf & 1) << i;
      this.bitBuf >>>= 1;
      this.bitCnt--;
    }
    return value;
  }

  align() {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
}

/** Growable byte sink used for inflate output. */
class ByteSink {
  /** @param {number} [capacity] */
  constructor(capacity = 1024) {
    this.buf = new Uint8Array(max(16, capacity));
    this.len = 0;
  }

  /** @param {number} n */
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  /** @param {number} byte */
  push(byte) {
    this.ensure(1);
    this.buf[this.len++] = byte & 0xff;
  }

  /** @param {number} distance @param {number} length */
  copy(distance, length) {
    this.ensure(length);
    for (let i = 0; i < length; i++) {
      this.buf[this.len] = this.buf[this.len - distance];
      this.len++;
    }
  }

  /** @returns {Uint8Array} */
  result() {
    return this.buf.slice(0, this.len);
  }
}

/**
 * @typedef {{counts: Uint16Array, symbols: Uint16Array}} Huffman
 */

/**
 * Build a canonical Huffman decode table from code lengths.
 * @param {Uint8Array|Uint16Array} lengths
 * @param {number} n
 * @returns {Huffman}
 */
function buildHuffman(lengths, n) {
  const counts = new Uint16Array(MAX_BITS + 1);
  for (let i = 0; i < n; i++) counts[lengths[i]]++;
  counts[0] = 0;

  const offsets = new Uint16Array(MAX_BITS + 1);
  let total = 0;
  for (let len = 1; len <= MAX_BITS; len++) {
    offsets[len] = total;
    total += counts[len];
  }

  const symbols = new Uint16Array(total);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len) symbols[offsets[len]++] = i;
  }
  return { counts, symbols };
}

/**
 * @param {BitReader} reader
 * @param {Huffman} h
 * @returns {number}
 */
function decodeSymbol(reader, h) {
  let code = 0;
  let first = 0;
  let index = 0;
  for (let len = 1; len <= MAX_BITS; len++) {
    code |= reader.bits(1);
    const count = h.counts[len];
    if (code < first + count) return h.symbols[index + (code - first)];
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new Error('inflate: invalid Huffman code');
}

/** @type {Huffman|null} */
let fixedLiteral = null;
/** @type {Huffman|null} */
let fixedDistance = null;

function getFixedTables() {
  if (fixedLiteral && fixedDistance) {
    return { literal: fixedLiteral, distance: fixedDistance };
  }
  const litLengths = new Uint8Array(288);
  let i = 0;
  for (; i < 144; i++) litLengths[i] = 8;
  for (; i < 256; i++) litLengths[i] = 9;
  for (; i < 280; i++) litLengths[i] = 7;
  for (; i < 288; i++) litLengths[i] = 8;
  const distLengths = new Uint8Array(32);
  distLengths.fill(5);
  fixedLiteral = buildHuffman(litLengths, 288);
  fixedDistance = buildHuffman(distLengths, 32);
  return { literal: fixedLiteral, distance: fixedDistance };
}

/**
 * @param {BitReader} reader
 * @param {ByteSink} sink
 * @param {Huffman} lit
 * @param {Huffman} dist
 */
function inflateCodes(reader, sink, lit, dist) {
  for (;;) {
    const symbol = decodeSymbol(reader, lit);
    if (symbol < 256) {
      sink.push(symbol);
      continue;
    }
    if (symbol === 256) return;
    const lengthIndex = symbol - 257;
    if (lengthIndex >= LENGTH_BASE.length) throw new Error('inflate: invalid length symbol');
    const length = LENGTH_BASE[lengthIndex] + reader.bits(LENGTH_EXTRA[lengthIndex]);

    const distSymbol = decodeSymbol(reader, dist);
    if (distSymbol >= DIST_BASE.length) throw new Error('inflate: invalid distance symbol');
    const distance = DIST_BASE[distSymbol] + reader.bits(DIST_EXTRA[distSymbol]);
    if (distance > sink.len) throw new Error('inflate: distance exceeds output');
    sink.copy(distance, length);
  }
}

/**
 * Inflate a raw DEFLATE stream.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [offset] byte offset of the first DEFLATE byte
 * @returns {{data: Uint8Array, end: number}} decoded bytes and first byte after
 *          the final block
 */
export function inflateRaw(input, offset = 0) {
  const data = toBytes(input);
  const reader = new BitReader(data, offset);
  const sink = new ByteSink(max(1024, data.length * 2));
  let final = false;

  while (!final) {
    final = reader.bits(1) === 1;
    const type = reader.bits(2);

    if (type === 0) {
      reader.align();
      const len = reader.bits(16);
      const nlen = reader.bits(16);
      if ((len ^ 0xffff) !== nlen) throw new Error('inflate: stored length mismatch');
      for (let i = 0; i < len; i++) sink.push(reader.bits(8));
      continue;
    }

    if (type === 1) {
      const fixed = getFixedTables();
      inflateCodes(reader, sink, fixed.literal, fixed.distance);
      continue;
    }

    if (type === 2) {
      const hlit = reader.bits(5) + 257;
      const hdist = reader.bits(5) + 1;
      const hclen = reader.bits(4) + 4;

      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        codeLengths[CODE_LENGTH_ORDER[i]] = reader.bits(3);
      }
      const codeHuffman = buildHuffman(codeLengths, 19);

      const lengths = new Uint8Array(hlit + hdist);
      let at = 0;
      while (at < lengths.length) {
        const symbol = decodeSymbol(reader, codeHuffman);
        if (symbol < 16) {
          lengths[at++] = symbol;
          continue;
        }
        let repeat;
        let value = 0;
        if (symbol === 16) {
          if (at === 0) throw new Error('inflate: repeat with no previous length');
          value = lengths[at - 1];
          repeat = 3 + reader.bits(2);
        } else if (symbol === 17) {
          repeat = 3 + reader.bits(3);
        } else if (symbol === 18) {
          repeat = 11 + reader.bits(7);
        } else {
          throw new Error('inflate: invalid code-length symbol');
        }
        if (at + repeat > lengths.length) throw new Error('inflate: code lengths overflow');
        while (repeat-- > 0) lengths[at++] = value;
      }

      const literal = buildHuffman(lengths.subarray(0, hlit), hlit);
      const distance = buildHuffman(lengths.subarray(hlit), hdist);
      inflateCodes(reader, sink, literal, distance);
      continue;
    }

    throw new Error(`inflate: invalid block type ${type}`);
  }

  return { data: sink.result(), end: reader.pos };
}

/**
 * Inflate a zlib-wrapped stream (RFC 1950) and verify Adler-32.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function zlibInflate(input) {
  const data = toBytes(input);
  if (data.length < 6) throw new Error('zlibInflate: input too short');
  const cmf = data[0];
  const flg = data[1];
  if ((cmf & 0x0f) !== 8) throw new Error('zlibInflate: unsupported compression method');
  if (((cmf << 8) | flg) % 31 !== 0) throw new Error('zlibInflate: bad header check');
  if (flg & 0x20) throw new Error('zlibInflate: preset dictionaries are not supported');
  const result = inflateRaw(data, 2);
  if (result.end + 4 > data.length) throw new Error('zlibInflate: missing Adler-32');
  const expected = readU32BE(data, result.end);
  if (adler32(result.data) !== expected) throw new Error('zlibInflate: Adler-32 mismatch');
  return result.data;
}

/**
 * Decompress a gzip stream (RFC 1952), including concatenated members.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function gunzip(input) {
  const data = toBytes(input);
  const chunks = [];
  let total = 0;
  let pos = 0;

  while (pos < data.length) {
    while (pos < data.length && data[pos] === 0) pos++;
    if (pos >= data.length) break;
    if (data.length - pos < 18) throw new Error('gunzip: truncated gzip header');
    if (data[pos] !== 0x1f || data[pos + 1] !== 0x8b) throw new Error('gunzip: bad magic');
    if (data[pos + 2] !== 8) throw new Error('gunzip: unsupported compression method');
    const flags = data[pos + 3];
    pos += 10;

    if (flags & 4) {
      if (pos + 2 > data.length) throw new Error('gunzip: truncated extra field');
      const xlen = data[pos] | (data[pos + 1] << 8);
      pos += 2 + xlen;
    }
    if (flags & 8) {
      while (pos < data.length && data[pos] !== 0) pos++;
      pos++;
    }
    if (flags & 16) {
      while (pos < data.length && data[pos] !== 0) pos++;
      pos++;
    }
    if (flags & 2) pos += 2;
    if (pos > data.length) throw new Error('gunzip: truncated header');

    const result = inflateRaw(data, pos);
    if (result.end + 8 > data.length) throw new Error('gunzip: missing trailer');
    const expectedCrc = readU32LE(data, result.end);
    const expectedSize = readU32LE(data, result.end + 4);
    if (crc32(result.data) !== expectedCrc) throw new Error('gunzip: CRC-32 mismatch');
    if ((result.data.length >>> 0) !== expectedSize) throw new Error('gunzip: size mismatch');
    chunks.push(result.data);
    total += result.data.length;
    pos = result.end + 8;
  }

  if (chunks.length === 0) throw new Error('gunzip: empty input');
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].length;
  }
  return out;
}

/**
 * Encode raw DEFLATE using stored blocks. The result is valid and
 * deterministic but uncompressed.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function deflateRaw(input) {
  const data = toBytes(input);
  const blocks = max(1, ceilDiv(data.length, 65535));
  const out = new Uint8Array(blocks * 5 + data.length);
  let outPos = 0;
  let inPos = 0;
  for (let i = 0; i < blocks; i++) {
    const len = min(65535, data.length - inPos);
    out[outPos++] = i === blocks - 1 ? 1 : 0;
    out[outPos++] = len & 0xff;
    out[outPos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    out.set(data.subarray(inPos, inPos + len), outPos);
    outPos += len;
    inPos += len;
  }
  return out.slice(0, outPos);
}

/**
 * Wrap raw DEFLATE bytes in a zlib stream.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function zlibDeflate(input) {
  const data = toBytes(input);
  const body = deflateRaw(data);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  out.set(body, 2);
  writeU32BE(out, 2 + body.length, adler32(data));
  return out;
}

/**
 * Compress bytes into a gzip member.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Uint8Array}
 */
export function gzip(input) {
  const data = toBytes(input);
  const body = deflateRaw(data);
  const out = new Uint8Array(10 + body.length + 8);
  out[0] = 0x1f;
  out[1] = 0x8b;
  out[2] = 8;
  out[3] = 0;
  // MTIME = 0, XFL = 0, OS = 255.
  out[9] = 255;
  out.set(body, 10);
  writeU32LE(out, 10 + body.length, crc32(data));
  writeU32LE(out, 14 + body.length, data.length >>> 0);
  return out;
}


// Compatibility wrappers used by ingest/git and HTTP routes.
export function inflateSync(data) { return zlibInflate(data); }
export function inflate(input) { return zlibInflate(input); }
export function unzip(data) { return gunzip(data); }

// ----------------------------- minimal HTTP server (qjs-owned) -----------------------------
// HTTP request/response parsing/formatting in JS (owned) is above.
// Actual listen/accept needs a socket syscall missing from qjs; server
// transport is provided by running behind socat/nc or by a future kernel
// module exposing a listen fd. Protocol logic stays JS-owned.


