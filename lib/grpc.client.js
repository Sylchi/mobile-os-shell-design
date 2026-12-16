
/**
 * gRPC client over h2c (HTTP/2 prior knowledge), JS-owned.
 *
 * Implements the small gRPC subset used by containerd:
 * - HTTP/2 connection preface + frame codec (Uint8Array/DataView)
 * - minimal HPACK (static table + literal strings; Huffman decode supported)
 * - 5-byte gRPC message framing
 * - unary and server-stream calls over a unix socket transport
 *
 * No Node HTTP/2/net/buffer deps. Transport is a qjs fd socket from connectUnix().
 */
import { connectUnix, utf8, concatBytes } from './quickjs.manifest.js';

export class GrpcError extends Error {
  constructor(message, { code = 2, status = 0, details = null } = {}) {
    super(message);
    this.name = 'GrpcError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export const STATUS_NAMES = {
  0:'OK',1:'CANCELLED',2:'UNKNOWN',3:'INVALID_ARGUMENT',4:'DEADLINE_EXCEEDED',
  5:'NOT_FOUND',6:'ALREADY_EXISTS',7:'PERMISSION_DENIED',8:'RESOURCE_EXHAUSTED',
  9:'FAILED_PRECONDITION',10:'ABORTED',11:'OUT_OF_RANGE',12:'UNIMPLEMENTED',
  13:'INTERNAL',14:'UNAVAILABLE',15:'DATA_LOSS',16:'UNAUTHENTICATED',
};

const DEFAULT_MAX_MESSAGE = 16 * 1024 * 1024;

function u8(v){ if(v instanceof Uint8Array) return v; if(typeof v==='string') return utf8.encode(v); if(Array.isArray(v)) return new Uint8Array(v); return new Uint8Array(v||0); }
function u8alloc(n){ return new Uint8Array(n); }
function view(u){ return new DataView(u.buffer, u.byteOffset, u.byteLength); }
function readU32BE(u, off=0){ return ((u[off]<<24)|(u[off+1]<<16)|(u[off+2]<<8)|u[off+3])>>>0; }
function writeU32BE(u, off, v){ u[off]=(v>>>24)&255; u[off+1]=(v>>>16)&255; u[off+2]=(v>>>8)&255; u[off+3]=v&255; }
function writeU16BE(u, off, v){ u[off]=(v>>>8)&255; u[off+1]=v&255; }
function readU24BE(u, off=0){ return ((u[off]<<16)|(u[off+1]<<8)|u[off+2])>>>0; }
function writeU24BE(u, off, v){ u[off]=(v>>>16)&255; u[off+1]=(v>>>8)&255; u[off+2]=v&255; }
function eqBytes(a,b){ if(a.length!==b.length) return false; for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return false; return true; }

export function frameMessage(payload) {
  const body = payload === undefined || payload === null ? u8alloc(0) : u8(payload);
  const frame = u8alloc(5 + body.length);
  frame[0] = 0;
  writeU32BE(frame, 1, body.length);
  frame.set(body, 5);
  return frame;
}

export function unpackMessages(buffer, maxMessage = DEFAULT_MAX_MESSAGE) {
  const b = u8(buffer);
  const messages = [];
  let offset = 0;
  while (offset + 5 <= b.length) {
    if (b[offset] !== 0) throw new GrpcError('Compressed gRPC messages are not supported.', { code: 12 });
    const length = readU32BE(b, offset + 1);
    if (length > maxMessage) throw new GrpcError(`gRPC message is larger than ${maxMessage} bytes.`, { code: 8 });
    if (offset + 5 + length > b.length) break;
    messages.push(b.subarray(offset + 5, offset + 5 + length));
    offset += 5 + length;
  }
  return { messages, rest: b.subarray(offset) };
}

// ----------------------------- HPACK (minimal) -----------------------------
// Static table (RFC 7541 Appendix A) - 1-based
const STATIC_TABLE = [
  null,
  [':authority',''], [':method','GET'], [':method','POST'], [':path','/'], [':path','/index.html'],
  [':scheme','http'], [':scheme','https'], [':status','200'], [':status','204'], [':status','206'],
  [':status','304'], [':status','400'], [':status','404'], [':status','500'],
  ['accept-charset',''], ['accept-encoding','gzip, deflate'], ['accept-language',''], ['accept-ranges',''],
  ['accept',''], ['access-control-allow-origin',''], ['age',''], ['allow',''], ['authorization',''],
  ['cache-control',''], ['content-disposition',''], ['content-encoding',''], ['content-language',''],
  ['content-length',''], ['content-location',''], ['content-range',''], ['content-type',''],
  ['cookie',''], ['date',''], ['etag',''], ['expect',''], ['expires',''], ['from',''], ['host',''],
  ['if-match',''], ['if-modified-since',''], ['if-none-match',''], ['if-range',''], ['if-unmodified-since',''],
  ['last-modified',''], ['link',''], ['location',''], ['max-forwards',''], ['proxy-authenticate',''],
  ['proxy-authorization',''], ['range',''], ['referer',''], ['refresh',''], ['retry-after',''],
  ['server',''], ['set-cookie',''], ['strict-transport-security',''], ['transfer-encoding',''],
  ['user-agent',''], ['vary',''], ['via',''], ['www-authenticate',''],
];

function hpackGet(index, dyn) {
  if (index <= 0) return null;
  if (index < STATIC_TABLE.length) return STATIC_TABLE[index];
  const di = index - STATIC_TABLE.length;
  return dyn[di] || null;
}

function encodeInteger(value, prefixBits, prefixByte) {
  const max = (1 << prefixBits) - 1;
  if (value < max) return [prefixByte | value];
  const out = [prefixByte | max];
  let v = value - max;
  while (v >= 128) { out.push((v % 128) + 128); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}

function decodeInteger(u, off, prefixBits) {
  const max = (1 << prefixBits) - 1;
  let value = u[off] & max;
  off += 1;
  if (value < max) return { value, off };
  let m = 0;
  while (off < u.length) {
    const b = u[off++];
    value += (b & 127) * Math.pow(2, m);
    m += 7;
    if ((b & 128) === 0) break;
  }
  return { value, off };
}

function encodeString(s) {
  const bytes = utf8.encode(String(s));
  // no Huffman
  return u8([...encodeInteger(bytes.length, 7, 0x00), ...bytes]);
}

function encodeHeader(name, value) {
  // Literal header field without indexing (0000)
  const n = String(name).toLowerCase();
  const v = String(value);
  // try static name index
  let nameIndex = 0;
  for (let i=1;i<STATIC_TABLE.length;i++) { if (STATIC_TABLE[i][0] === n) { nameIndex = i; break; } }
  if (nameIndex > 0) {
    return concatBytes([u8(encodeInteger(nameIndex, 4, 0x00)), encodeString(v)]);
  }
  return concatBytes([u8([0x00]), encodeString(n), encodeString(v)]);
}

export function hpackEncode(headers) {
  const parts = [];
  for (const [k,v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    parts.push(encodeHeader(k, v));
  }
  return concatBytes(parts);
}

// Minimal Huffman decoder (RFC 7541 Appendix B) - build tree from codes
// For compactness, we decode by walking a generated table.
// Codes table: [code, bits] for sym 0..256 (256 = EOS)
const HUFF_CODES = [
  [0x1ff8,13],[0x7fffd8,23],[0xfffffe2,28],[0xfffffe3,28],[0xfffffe4,28],[0xfffffe5,28],[0xfffffe6,28],[0xfffffe7,28],
  [0xfffffe8,28],[0xffffea,24],[0x3ffffffc,30],[0xfffffe9,28],[0xfffffea,28],[0x3ffffffd,30],[0xfffffeb,28],[0xfffffec,28],
  [0xfffffed,28],[0xfffffee,28],[0xfffffef,28],[0xffffff0,28],[0xffffff1,28],[0xffffff2,28],[0x3ffffffe,30],[0xffffff3,28],
  [0xffffff4,28],[0xffffff5,28],[0xffffff6,28],[0xffffff7,28],[0xffffff8,28],[0xffffff9,28],[0xffffffa,28],[0xffffffb,28],
  [0x14,6],[0x3f8,10],[0x3f9,10],[0xffa,12],[0x1ff9,13],[0x15,6],[0xf8,8],[0x7fa,11],[0x3fa,10],[0x3fb,10],[0xf9,8],[0x7fb,11],[0xfa,8],[0x16,6],[0x17,6],[0x18,6],
  [0x0,5],[0x1,5],[0x2,5],[0x19,6],[0x1a,6],[0x1b,6],[0x1c,6],[0x1d,6],[0x1e,6],[0x1f,6],[0x5c,7],[0xfb,8],[0x7ffc,15],[0x20,6],[0xffb,12],[0x3fc,10],
  [0x1ffa,13],[0x21,6],[0x5d,7],[0x5e,7],[0x5f,7],[0x60,7],[0x61,7],[0x62,7],[0x63,7],[0x64,7],[0x65,7],[0x66,7],[0x67,7],[0x68,7],[0x69,7],[0x6a,7],
  [0x6b,7],[0x6c,7],[0x6d,7],[0x6e,7],[0x6f,7],[0x70,7],[0x71,7],[0x72,7],[0xfc,8],[0x73,7],[0xfd,8],[0x1ffb,13],[0x7fff0,19],[0x1ffc,13],[0x3ffc,14],[0x22,6],
  [0x7ffd,15],[0x3,5],[0x23,6],[0x4,5],[0x24,6],[0x5,5],[0x25,6],[0x26,6],[0x27,6],[0x6,5],[0x74,7],[0x75,7],[0x28,6],[0x29,6],[0x2a,6],[0x7,5],
  [0x2b,6],[0x76,7],[0x2c,6],[0x8,5],[0x9,5],[0x2d,6],[0x77,7],[0x78,7],[0x79,7],[0x7a,7],[0x7b,7],[0x7ffe,15],[0x7fc,11],[0x3ffd,14],[0x1ffd,13],[0xffffffc,28],
  [0xfffe6,20],[0x3fffd2,22],[0xfffe7,20],[0xfffe8,20],[0x3fffd3,22],[0x3fffd4,22],[0x3fffd5,22],[0x7fffd9,23],[0x3fffd6,22],[0x7fffda,23],[0x7fffdb,23],[0x7fffdc,23],[0x7fffdd,23],[0x7fffde,23],[0xffffeb,24],[0x7fffdf,23],
  [0xffffec,24],[0xffffed,24],[0x3fffd7,22],[0x7fffe0,23],[0xffffee,24],[0x7fffe1,23],[0x7fffe2,23],[0x7fffe3,23],[0x7fffe4,23],[0x1fffdc,21],[0x3fffd8,22],[0x7fffe5,23],[0x3fffd9,22],[0x7fffe6,23],[0x7fffe7,23],[0xffffef,24],
  [0x3fffda,22],[0x1fffdd,21],[0xfffe9,20],[0x3fffdb,22],[0x3fffdc,22],[0x7fffe8,23],[0x7fffe9,23],[0x1fffde,21],[0x7fffea,23],[0x3fffdd,22],[0x3fffde,22],[0xfffff0,24],[0x1fffdf,21],[0x3fffdf,22],[0x7fffeb,23],[0x7fffec,23],
  [0x1fffe0,21],[0x1fffe1,21],[0x3fffe0,22],[0x1fffe2,21],[0x7fffed,23],[0x3fffe1,22],[0x7fffee,23],[0x7fffef,23],[0xfffea,20],[0x3fffe2,22],[0x3fffe3,22],[0x3fffe4,22],[0x7ffff0,23],[0x3fffe5,22],[0x3fffe6,22],[0x7ffff1,23],
  [0x3ffffe0,26],[0x3ffffe1,26],[0xfffeb,20],[0x7fff1,19],[0x3fffe7,22],[0x7ffff2,23],[0x3fffe8,22],[0x1ffffec,25],[0x3ffffe2,26],[0x3ffffe3,26],[0x3ffffe4,26],[0x7ffffde,27],[0x7ffffdf,27],[0x3ffffe5,26],[0xfffff1,24],[0x1ffffed,25],
  [0x7fff2,19],[0x1fffe3,21],[0x3ffffe6,26],[0x7ffffe0,27],[0x7ffffe1,27],[0x3ffffe7,26],[0x7ffffe2,27],[0xfffff2,24],[0x1fffe4,21],[0x1fffe5,21],[0x3ffffe8,26],[0x3ffffe9,26],[0xffffffd,28],[0x7ffffe3,27],[0x7ffffe4,27],[0x7ffffe5,27],
  [0xfffec,20],[0xfffff3,24],[0xfffed,20],[0x1fffe6,21],[0x3fffe9,22],[0x1fffe7,21],[0x1fffe8,21],[0x7ffff3,23],[0x3fffea,22],[0x3fffeb,22],[0x1ffffee,25],[0x1ffffef,25],[0xfffff4,24],[0xfffff5,24],[0x3ffffea,26],[0x7ffff4,23],
  [0x3ffffeb,26],[0x7ffffe6,27],[0x3ffffec,26],[0x3ffffed,26],[0x7ffffe7,27],[0x7ffffe8,27],[0x7ffffe9,27],[0x7ffffea,27],[0x7ffffeb,27],[0xffffffe,28],[0x7ffffec,27],[0x7ffffed,27],[0x7ffffee,27],[0x7ffffef,27],[0x7fffff0,27],[0x3ffffee,26],
  [0x3fffffff,30],
];

function huffDecode(bytes) {
  // Build a simple decode tree by walking bits. For simplicity/correctness,
  // use a stepwise node tree.
  if (!bytes.length) return bytes;
  // build root
  const root = {};
  for (let sym=0; sym<HUFF_CODES.length; sym++) {
    const [code,bits] = HUFF_CODES[sym];
    let node = root;
    for (let i=bits-1;i>=0;i--) {
      const bit = (code>>i)&1;
      node[bit] = node[bit] || {};
      node = node[bit];
    }
    node.sym = sym;
  }
  const out = [];
  let node = root;
  let bitsSeen = 0;
  for (let i=0;i<bytes.length;i++) {
    const b = bytes[i];
    for (let bit=7; bit>=0; bit--) {
      const v = (b>>bit)&1;
      node = node[v];
      if (!node) throw new Error('invalid huffman code');
      bitsSeen++;
      if (node.sym !== undefined) {
        if (node.sym === 256) return new Uint8Array(out); // EOS
        out.push(node.sym);
        node = root;
        bitsSeen = 0;
      }
    }
  }
  // padding bits must be all 1s and < 8 bits
  return new Uint8Array(out);
}

function decodeString(u, off) {
  const h = (u[off] & 0x80) !== 0;
  const lenRes = decodeInteger(u, off, 7);
  const len = lenRes.value;
  const start = lenRes.off;
  const raw = u.slice(start, start + len);
  const next = start + len;
  if (h) return { value: utf8.decode(huffDecode(raw)), off: next };
  return { value: utf8.decode(raw), off: next };
}

function hpackDecode(block) {
  const u = u8(block);
  const out = [];
  const dyn = []; // dynamic table (front-insert)
  let off = 0;
  while (off < u.length) {
    const b = u[off];
    if ((b & 0x80) !== 0) {
      // indexed header field
      const r = decodeInteger(u, off, 7);
      const entry = hpackGet(r.value, dyn);
      if (entry) out.push([entry[0], entry[1]]);
      off = r.off;
    } else if ((b & 0xC0) === 0x40) {
      // literal with incremental indexing
      const r = decodeInteger(u, off, 6);
      let name, next;
      if (r.value === 0) { const ns = decodeString(u, r.off); name = ns.value; next = ns.off; }
      else { const e = hpackGet(r.value, dyn); name = e ? e[0] : ''; next = r.off; }
      const vs = decodeString(u, next);
      out.push([name, vs.value]);
      dyn.unshift([name, vs.value]);
      off = vs.off;
    } else if ((b & 0xF0) === 0x00) {
      // literal without indexing
      const r = decodeInteger(u, off, 4);
      let name, next;
      if (r.value === 0) { const ns = decodeString(u, r.off); name = ns.value; next = ns.off; }
      else { const e = hpackGet(r.value, dyn); name = e ? e[0] : ''; next = r.off; }
      const vs = decodeString(u, next);
      out.push([name, vs.value]);
      off = vs.off;
    } else if ((b & 0xF0) === 0x10) {
      // literal never indexed
      const r = decodeInteger(u, off, 4);
      let name, next;
      if (r.value === 0) { const ns = decodeString(u, r.off); name = ns.value; next = ns.off; }
      else { const e = hpackGet(r.value, dyn); name = e ? e[0] : ''; next = r.off; }
      const vs = decodeString(u, next);
      out.push([name, vs.value]);
      off = vs.off;
    } else if ((b & 0xE0) === 0x20) {
      // dynamic table size update
      const r = decodeInteger(u, off, 5);
      off = r.off;
      // ignore size changes (we don't enforce)
    } else {
      throw new Error(`Unknown HPACK byte 0x${b.toString(16)} at ${off}`);
    }
  }
  return out;
}


// ----------------------------- HTTP/2 frames -----------------------------
const FRAME = { DATA:0x0, HEADERS:0x1, PRIORITY:0x2, RST_STREAM:0x3, SETTINGS:0x4, PUSH_PROMISE:0x5, PING:0x6, GOAWAY:0x7, WINDOW_UPDATE:0x8, CONTINUATION:0x9 };
const FLAG_END_STREAM = 0x1;
const FLAG_END_HEADERS = 0x4;
const FLAG_ACK = 0x1;

function encodeFrame(type, flags, streamId, payload) {
  const p = payload ? u8(payload) : u8alloc(0);
  const out = u8alloc(9 + p.length);
  writeU24BE(out, 0, p.length);
  out[3] = type & 0xff;
  out[4] = flags & 0xff;
  writeU32BE(out, 5, streamId >>> 0);
  out.set(p, 9);
  return out;
}

function decodeFrameHeader(header9) {
  const u = u8(header9);
  return { length: readU24BE(u,0), type: u[3], flags: u[4], streamId: readU32BE(u,5) & 0x7fffffff };
}

class H2Connection {
  constructor(sock) {
    this.sock = sock;
    this.nextStreamId = 1; // client odd
    this.streams = new Map();
    this.buf = u8alloc(0);
    this.closed = false;
    this.window = 65535;
    this.maxFrameSize = 16384;
  }

  send(frameBytes) {
    this.sock.write(frameBytes);
  }
  sendFrame(type, flags, streamId, payload) {
    this.send(encodeFrame(type, flags, streamId, payload));
  }

  start() {
    // client preface
    this.sock.write(utf8.encode('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'));
    // SETTINGS
    this.sendFrame(FRAME.SETTINGS, 0, 0, u8alloc(0));
    // WINDOW_UPDATE for connection
    const wu = u8alloc(4); writeU32BE(wu,0, (1024*1024) & 0x7fffffff); this.sendFrame(FRAME.WINDOW_UPDATE, 0, 0, wu);
  }

  readMore() {
    const chunk = this.sock.read(65536);
    if (!chunk) return false;
    this.buf = concatBytes([this.buf, u8(chunk)]);
    return true;
  }

  pump() {
    while (this.buf.length >= 9) {
      const fh = decodeFrameHeader(this.buf.subarray(0,9));
      const total = 9 + fh.length;
      if (this.buf.length < total) break;
      const payload = this.buf.subarray(9, total);
      this.buf = this.buf.subarray(total);
      this._handleFrame(fh, payload);
    }
  }

  _handleFrame(fh, payload) {
    switch (fh.type) {
      case FRAME.SETTINGS: {
        if ((fh.flags & FLAG_ACK) === 0) {
          // ACK
          this.sendFrame(FRAME.SETTINGS, FLAG_ACK, 0, u8alloc(0));
        }
        break;
      }
      case FRAME.PING: {
        if ((fh.flags & FLAG_ACK) === 0) {
          this.sendFrame(FRAME.PING, FLAG_ACK, 0, payload);
        }
        break;
      }
      case FRAME.GOAWAY: {
        this.closed = true;
        const err = readU32BE(payload, 4);
        for (const st of this.streams.values()) { st.error = new GrpcError(`HTTP/2 GOAWAY (${err})`, { code: 14 }); st.done = true; }
        break;
      }
      case FRAME.WINDOW_UPDATE:
        break;
      case FRAME.RST_STREAM: {
        const st = this.streams.get(fh.streamId);
        if (st) { st.error = new GrpcError(`HTTP/2 stream reset`, { code: 14 }); st.done = true; }
        break;
      }
      case FRAME.HEADERS:
      case FRAME.CONTINUATION: {
        const st = this.streams.get(fh.streamId);
        if (!st) break;
        let p = payload;
        // skip padding/priority if HEADERS
        if (fh.type === FRAME.HEADERS) {
          let off = 0;
          if (fh.flags & 0x8) { const pad = p[0]; off = 1; p = p.subarray(off, p.length - pad); }
          else p = p.subarray(off);
          if (fh.flags & 0x20) { p = p.subarray(5); } // priority
        }
        st._headerBlocks.push(p);
        if (fh.flags & FLAG_END_HEADERS) {
          const block = concatBytes(st._headerBlocks);
          st._headerBlocks = [];
          const headers = hpackDecode(block);
          for (const [k,v] of headers) {
            if (k === ':status') st.status = Number(v);
            else if (k.startsWith(':')) st.pseudo[k]=v;
            else st.trailers ? (st.trailers[k]=v) : (st.headers[k]=v);
          }
          // grpc trailers may come in headers frame with endStream and grpc-status
          if (fh.flags & FLAG_END_STREAM) { st.done = true; }
        } else if (fh.flags & FLAG_END_STREAM) { st.done = true; }
        // if we got grpc-status in a HEADERS-only response (trailers-only)
        if ((fh.flags & FLAG_END_STREAM) && (fh.flags & FLAG_END_HEADERS)) {
          // headers decoded above
        }
        if (fh.flags & FLAG_END_STREAM && st._headerBlocks.length === 0) st.done = true;
        break;
      }
      case FRAME.DATA: {
        const st = this.streams.get(fh.streamId);
        if (!st) break;
        let p = payload;
        if (fh.flags & 0x8) { const pad = p[0]; p = p.subarray(1, p.length - pad); }
        st.dataChunks.push(p);
        // send WINDOW_UPDATE to keep flow
        const wuConn = u8alloc(4); writeU32BE(wuConn,0, p.length & 0x7fffffff); this.sendFrame(FRAME.WINDOW_UPDATE,0,0,wuConn);
        const wuStr = u8alloc(4); writeU32BE(wuStr,0, p.length & 0x7fffffff); this.sendFrame(FRAME.WINDOW_UPDATE,0,fh.streamId,wuStr);
        if (fh.flags & FLAG_END_STREAM) st.done = true;
        break;
      }
      default:
        break;
    }
  }

  request(headers, { endStream=false } = {}) {
    const id = this.nextStreamId; this.nextStreamId += 2;
    const st = { id, headers:{}, pseudo:{}, trailers:null, dataChunks:[], _headerBlocks:[], done:false, error:null, status:0 };
    // determine if these are trailers later: for gRPC server may send headers then trailers-as-headers
    this.streams.set(id, st);
    const block = hpackEncode(headers);
    // split into HEADERS (+ CONTINUATION) respecting maxFrameSize
    let off = 0;
    const firstMax = this.maxFrameSize;
    const first = block.subarray(0, Math.min(block.length, firstMax));
    let flags = FLAG_END_HEADERS;
    // we don't know endStream on headers alone here
    if (endStream) flags |= FLAG_END_STREAM;
    this.sendFrame(FRAME.HEADERS, (block.length <= firstMax ? (FLAG_END_HEADERS | (endStream?FLAG_END_STREAM:0)) : (endStream?FLAG_END_STREAM:0)), id, first);
    off = first.length;
    while (off < block.length) {
      const chunk = block.subarray(off, Math.min(block.length, off + this.maxFrameSize));
      off += chunk.length;
      const contFlags = (off >= block.length ? FLAG_END_HEADERS : 0);
      this.sendFrame(FRAME.CONTINUATION, contFlags, id, chunk);
    }
    return id;
  }

  sendData(streamId, data, endStream=true) {
    const p = u8(data||[]);
    this.sendFrame(FRAME.DATA, endStream ? FLAG_END_STREAM : 0, streamId, p);
  }

  close() { this.closed = true; try { this.sock.close(); } catch {} }
}

function connectH2(socketPath) {
  const sock = connectUnix(socketPath);
  const conn = new H2Connection(sock);
  conn.start();
  return conn;
}

function statusError(headers, trailers) {
  // gRPC status may be in headers (trailers-only) or trailers
  const source = trailers || headers || {};
  const raw = source['grpc-status'];
  if (raw === undefined) return new GrpcError('The gRPC call ended without a status.', { code: 2 });
  const code = Number(raw);
  if (code === 0) return null;
  const message = String(source['grpc-message'] ?? '');
  const name = STATUS_NAMES[code] ?? `STATUS_${code}`;
  try { return new GrpcError(decodeURIComponent(message) || `gRPC ${name}`, { code }); }
  catch { return new GrpcError(message || `gRPC ${name}`, { code }); }
}

function connectionError(error, socketPath) {
  const text = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`;
  if (error?.code === 'ENOENT' || /\bENOENT\b/.test(text)) return new GrpcError(`The containerd socket ${socketPath} does not exist.`, { code: 14 });
  if (error?.code === 'EACCES' || /\bEACCES\b/.test(text) || /permission denied/i.test(text)) return new GrpcError(`Permission denied opening ${socketPath}.`, { code: 14 });
  return new GrpcError(error?.message ?? 'The gRPC connection failed.', { code: 14 });
}

function collectHeaders(st) {
  // when trailers arrive as a second HEADERS block, they were merged into st.headers by our parser
  // but gRPC trailers contain grpc-status; split them out.
  const headers = {};
  const trailers = {};
  for (const [k,v] of Object.entries(st.headers)) {
    if (k === 'grpc-status' || k === 'grpc-message') trailers[k]=v;
    else headers[k]=v;
  }
  // if no explicit trailers but status exists in headers, treat as trailers
  return { headers, trailers: Object.keys(trailers).length ? trailers : (st.headers['grpc-status'] !== undefined ? st.headers : null) };
}

export function unary({ socketPath, service, method, request, metadata, timeout = 8000 }) {
  let conn;
  try {
    conn = connectH2(socketPath);
  } catch (e) {
    return Promise.reject(connectionError(e, socketPath));
  }
  return new Promise((resolve, reject) => {
    try {
      const headers = {
        ':method':'POST', ':path':`/${service}/${method}`, ':scheme':'http', ':authority':'containerd',
        'content-type':'application/grpc', 'te':'trailers', 'user-agent':'orbit-grpc/1',
        'grpc-timeout':`${Math.max(1, Math.trunc(timeout))}m`,
      };
      for (const [k,v] of Object.entries(metadata||{})) { if (v !== undefined && v !== null) headers[String(k).toLowerCase()] = String(v); }
      const id = conn.request(headers, { endStream:false });
      conn.sendData(id, frameMessage(request), true);
      const deadline = Date.now() + Math.max(1, Math.trunc(timeout));
      const st = conn.streams.get(id);
      // pump until done
      const step = () => {
        try {
          while (!st.done && !st.error) {
            if (Date.now() > deadline) { throw new GrpcError('The gRPC call timed out.', { code: 4 }); }
            if (!conn.readMore()) break;
            conn.pump();
          }
          // if socket closed but not done, keep trying once
          if (!st.done && !st.error) {
            // try one more read cycle
            if (!conn.readMore()) {
              // connection ended
              conn.pump();
            } else {
              conn.pump();
            }
          }
          if (st.error) { conn.close(); reject(st.error); return; }
          if (!st.done) { /* blocking read should have filled; retry */ 
            if (Date.now() > deadline) { conn.close(); reject(new GrpcError('The gRPC call timed out.', { code: 4 })); return; }
            // one more blocking read
            if (conn.readMore()) { conn.pump(); if (st.done || st.error) return step(); }
            conn.close(); reject(new GrpcError('gRPC stream ended unexpectedly', { code: 14 })); return;
          }
          const { headers: hdrs, trailers } = collectHeaders(st);
          const err = statusError(st.headers, trailers);
          if (err) { conn.close(); reject(err); return; }
          const data = concatBytes(st.dataChunks);
          const { messages } = unpackMessages(data);
          conn.close();
          resolve(messages[0] ?? u8alloc(0));
        } catch (e) {
          conn.close();
          reject(e instanceof GrpcError ? e : connectionError(e, socketPath));
        }
      };
      step();
    } catch (e) {
      try{conn.close();}catch{}
      reject(e instanceof GrpcError ? e : connectionError(e, socketPath));
    }
  });
}

export async function* serverStream({ socketPath, service, method, request, metadata, timeout = 30000, signal }) {
  let conn;
  try { conn = connectH2(socketPath); } catch (e) { throw connectionError(e, socketPath); }
  const headers = {
    ':method':'POST', ':path':`/${service}/${method}`, ':scheme':'http', ':authority':'containerd',
    'content-type':'application/grpc', 'te':'trailers', 'user-agent':'orbit-grpc/1',
    'grpc-timeout':`${Math.max(1, Math.trunc(timeout))}m`,
  };
  for (const [k,v] of Object.entries(metadata||{})) { if (v !== undefined && v !== null) headers[String(k).toLowerCase()] = String(v); }
  const id = conn.request(headers, { endStream:false });
  conn.sendData(id, frameMessage(request), true);
  const st = conn.streams.get(id);
  let buffer = u8alloc(0);
  const deadline = () => Date.now() + Math.max(1, Math.trunc(timeout));
  let idleDeadline = deadline();
  try {
    while (true) {
      if (signal?.aborted) throw new GrpcError('The stream was cancelled.', { code: 1 });
      // unpack available
      while (buffer.length >= 5) {
        const { messages, rest } = unpackMessages(buffer, DEFAULT_MAX_MESSAGE);
        if (messages.length === 0) break;
        buffer = rest;
        for (const m of messages) yield m;
        idleDeadline = deadline();
      }
      if (st.error) throw st.error;
      if (st.done) {
        if (st.dataChunks.length) { buffer = concatBytes([buffer, ...st.dataChunks.splice(0)]); continue; }
        if (buffer.length) throw new GrpcError('The gRPC stream ended mid-message.', { code: 13 });
        const { trailers } = collectHeaders(st);
        const err = statusError(st.headers, trailers);
        if (err) throw err;
        return;
      }
      if (Date.now() > idleDeadline) throw new GrpcError('The gRPC call timed out.', { code: 4 });
      if (!conn.readMore()) { conn.pump(); if (st.dataChunks.length) { buffer = concatBytes([buffer, ...st.dataChunks.splice(0)]); continue; } if (st.done || st.error) continue; break; }
      conn.pump();
      if (st.dataChunks.length) { buffer = concatBytes([buffer, ...st.dataChunks.splice(0)]); idleDeadline = deadline(); }
    }
  } finally {
    try { conn.close(); } catch {}
  }
}
