
/**
 * A small RFC 6455 server, just enough for the shell's own bridges.
 *
 * JS-owned handshake and frame codec (Uint8Array/DataView). No Node deps.
 * Implements: text/binary messages, fragmentation, ping/pong, close handshake.
 */

import { utf8, base64, concatBytes } from '../lib/quickjs.manifest.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const CLOSE_TIMEOUT_MS = 2000;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const STATUS_TEXT = { 101:'Switching Protocols',400:'Bad Request',403:'Forbidden',404:'Not Found',426:'Upgrade Required',429:'Too Many Requests',503:'Service Unavailable' };

const utf8Encode = (s) => utf8.encode(String(s));
const utf8Decode = (u) => utf8.decode(u);
const concat = concatBytes;

// --- SHA-1 (pure JS) for Sec-WebSocket-Accept ---
function sha1bytes(msg){
  const m = msg instanceof Uint8Array ? msg : utf8Encode(msg);
  const len = m.length;
  const bitLen = len * 8;
  const withOne = len + 1;
  let k = (withOne % 64 <= 56) ? (56 - (withOne % 64)) : (56 + 64 - (withOne % 64));
  const total = withOne + k + 8;
  const buf = new Uint8Array(total);
  buf.set(m);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 4, bitLen >>> 0, false);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000) >>> 0, false);
  let h0=0x67452301|0,h1=0xEFCDAB89|0,h2=0x98BADCFE|0,h3=0x10325476|0,h4=0xC3D2E1F0|0;
  const w = new Int32Array(80);
  const rotl = (n,x)=>((x<<n)|(x>>> (32-n)))|0;
  for(let i=0;i<total;i+=64){
    for(let j=0;j<16;j++) w[j]=dv.getInt32(i+j*4,false);
    for(let j=16;j<80;j++) w[j]=rotl(1, w[j-3]^w[j-8]^w[j-14]^w[j-16]);
    let a=h0,b=h1,c=h2,d=h3,e=h4;
    for(let j=0;j<80;j++){
      let f,kc;
      if(j<20){ f=(b&c)|((~b)&d); kc=0x5A827999; }
      else if(j<40){ f=b^c^d; kc=0x6ED9EBA1; }
      else if(j<60){ f=(b&c)|(b&d)|(c&d); kc=0x8F1BBCDC; }
      else { f=b^c^d; kc=0xCA62C1D6; }
      const temp=(rotl(5,a)+f+e+kc+w[j])|0;
      e=d; d=c; c=rotl(30,b); b=a; a=temp;
    }
    h0=(h0+a)|0; h1=(h1+b)|0; h2=(h2+c)|0; h3=(h3+d)|0; h4=(h4+e)|0;
  }
  const out=new Uint8Array(20); const ov=new DataView(out.buffer);
  ov.setInt32(0,h0,false); ov.setInt32(4,h1,false); ov.setInt32(8,h2,false); ov.setInt32(12,h3,false); ov.setInt32(16,h4,false);
  return out;
}
const b64 = (u) => base64(u);

/** Finish the HTTP upgrade on a raw socket/fd-like object. */
export function upgrade(req, socket, head, { protocol = '' } = {}) {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  const connection = String(req.headers.connection ?? '').toLowerCase();
  if (req.method !== 'GET' || !key || String(version) !== '13' || !connection.includes('upgrade')) {
    rejectUpgrade(socket, 400, 'Expected a WebSocket upgrade');
    return null;
  }
  const accept = b64(sha1bytes(`${key}${GUID}`));
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  const offered = String(req.headers['sec-websocket-protocol'] ?? '');
  if (protocol && offered.split(',').some(name => name.trim() === protocol)) {
    lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  }
  socket.write(utf8Encode(`${lines.join('\r\n')}\r\n\r\n`));
  return new WebSocketConnection(socket, head);
}

export function rejectUpgrade(socket, status, message) {
  const text = String(message ?? STATUS_TEXT[status] ?? 'Upgrade refused');
  const body = `${text}\n`;
  const bodyBytes = utf8Encode(body);
  const head = [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${bodyBytes.length}`,
    '',
    '',
  ].join('\r\n');
  try { socket.write(utf8Encode(head)); socket.write(bodyBytes); socket.end?.(); } catch { try{ socket.destroy?.(); }catch{} }
}

export class WebSocketConnection {
  #buffer;
  #closed = false;
  #closeSent = false;
  #fragments = [];
  #fragmentBytes = 0;
  #fragmentOpcode = 0;
  #handlers = { message: [], close: [], error: [] };

  constructor(socket, head) {
    this.socket = socket;
    this.#buffer = head?.length ? (head instanceof Uint8Array ? head : new Uint8Array(head)) : new Uint8Array(0);
    socket.setNoDelay?.(true);
    socket.on?.('data', chunk => this.#receive(chunk));
    socket.on?.('close', () => this.#finish());
    socket.on?.('end', () => this.#finish());
    socket.on?.('error', error => this.#emit('error', error));
    if (this.#buffer.length) queueMicrotask(() => this.#drain());
  }

  get isOpen() { return !this.#closed && !this.#closeSent; }
  get bufferedAmount() { return this.socket.writableLength || 0; }

  on(event, handler) { (this.#handlers[event] ??= []).push(handler); return this; }
  #emit(event, ...args) { for (const h of this.#handlers[event] ?? []) { try { h(...args); } catch {} } }

  send(data) {
    if (!this.isOpen) return false;
    const payload = data instanceof Uint8Array ? data : (typeof data === 'string' ? utf8Encode(data) : new Uint8Array(data));
    return this.#frame(OP_BINARY, payload);
  }
  sendText(text) {
    if (!this.isOpen) return false;
    return this.#frame(OP_TEXT, utf8Encode(String(text)));
  }
  close(code = 1000, reason = '') {
    if (this.#closeSent) return;
    this.#closeSent = true;
    const detail = utf8Encode(String(reason)).slice(0, 123);
    const payload = new Uint8Array(2 + detail.length);
    new DataView(payload.buffer).setUint16(0, code, false);
    payload.set(detail, 2);
    this.#frame(OP_CLOSE, payload);
    const timer = setTimeout(() => { try { this.socket.destroy?.(); } catch {} }, CLOSE_TIMEOUT_MS);
    if (timer && typeof timer === 'object' && timer.unref) timer.unref();
  }

  #frame(opcode, payload) {
    if (this.socket.destroyed) return false;
    const length = payload.length;
    let header;
    if (length < 126) { header = new Uint8Array(2); header[1] = length; }
    else if (length <= 0xffff) { header = new Uint8Array(4); header[1]=126; new DataView(header.buffer).setUint16(2,length,false); }
    else { header = new Uint8Array(10); header[1]=127; const dv=new DataView(header.buffer); const big=BigInt(length); dv.setUint32(2, Number(big>>32n), false); dv.setUint32(6, Number(big&0xffffffffn), false); }
    header[0] = 0x80 | opcode;
    try { this.socket.write(header); this.socket.write(payload); return true; } catch { return false; }
  }

  #receive(chunk) {
    if (this.#closed) return;
    const u = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.#buffer = this.#buffer.length ? concat([this.#buffer, u]) : u;
    this.#drain();
  }

  #drain() {
    while (!this.#closed) {
      const buffer = this.#buffer;
      if (buffer.length < 2) return;
      const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (rsv) return this.#fail(1002, 'Reserved bits set');
      if (!masked) return this.#fail(1002, 'Client frames must be masked');
      if (length === 126) { if (buffer.length < offset+2) return; length = dv.getUint16(offset,false); offset+=2; }
      else if (length === 127) { if (buffer.length < offset+8) return; const hi=dv.getUint32(offset,false); const lo=dv.getUint32(offset+4,false); const size=(BigInt(hi)<<32n)|BigInt(lo); offset+=8; if (size > BigInt(MAX_MESSAGE_BYTES)) return this.#fail(1009,'Message too large'); length=Number(size); }
      if (length > MAX_MESSAGE_BYTES) return this.#fail(1009,'Message too large');
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset+4); offset += 4;
      const payload = new Uint8Array(length);
      for (let i=0;i<length;i++) payload[i] = buffer[offset+i] ^ mask[i&3];
      offset += length;
      this.#buffer = buffer.subarray(offset);

      if (opcode >= 0x8) {
        if (!fin || length > 125) return this.#fail(1002,'Bad control frame');
        if (opcode === OP_CLOSE) {
          const code = length >= 2 ? new DataView(payload.buffer,payload.byteOffset,payload.byteLength).getUint16(0,false) : 1000;
          if (!this.#closeSent) this.close(code===1005||code===1006 ? 1000 : code);
          try { this.socket.end?.(); } catch {}
          return;
        }
        if (opcode === OP_PING) { this.#frame(OP_PONG, payload); continue; }
        if (opcode === OP_PONG) continue;
        return this.#fail(1002,'Unknown control frame');
      }
      if (opcode === OP_TEXT || opcode === OP_BINARY) {
        if (this.#fragmentOpcode) return this.#fail(1002,'Interleaved messages');
        if (fin) { this.#emit('message', payload, opcode === OP_TEXT); continue; }
        this.#fragmentOpcode = opcode; this.#fragments=[payload]; this.#fragmentBytes=payload.length;
        if (this.#fragmentBytes > MAX_MESSAGE_BYTES) return this.#fail(1009,'Message too large');
        continue;
      }
      if (opcode === OP_CONTINUATION) {
        if (!this.#fragmentOpcode) return this.#fail(1002,'Unexpected continuation');
        this.#fragments.push(payload); this.#fragmentBytes += payload.length;
        if (this.#fragmentBytes > MAX_MESSAGE_BYTES) return this.#fail(1009,'Message too large');
        if (fin) {
          const message = concat(this.#fragments);
          const kind = this.#fragmentOpcode;
          this.#fragments=[]; this.#fragmentBytes=0; this.#fragmentOpcode=0;
          this.#emit('message', message, kind === OP_TEXT);
        }
        continue;
      }
      return this.#fail(1002,'Unknown opcode');
    }
  }

  #fail(code, reason) { try { this.close(code, reason); } catch {} this.#closed = true; try { this.socket.destroy?.(); } catch {} }
  #finish() { if (this.#closed) return; this.#closed = true; this.#emit('close'); }
}
