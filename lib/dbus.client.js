import * as os from 'qjs:os';
/**
 * A very small D-Bus client, just enough for the system bus services the OS
 * already runs (fprintd today, NetworkManager and BlueZ can follow).
 *
 * Why hand-write the wire protocol? Because the alternative is a native
 * dbus library or shelling out to `dbus-send`/`dbus-monitor`. The daemon only
 * needs method calls and signals, and the marshalling rules are compact:
 * little-endian, 8-byte aligned messages, a `(yv)` header array and a body
 * described by a D-Bus signature. No external dependency is involved.
 *
 * Only the types this project uses are implemented: y b n q i u x t d s o g a
 * and structs/variants for headers.
 */
import * as std from 'qjs:std';
import * as osmod from 'qjs:os';
import { connectUnix, utf8, concatBytes } from './quickjs.manifest.js';
const os = { homedir: () => std.getenv('HOME') || '/root', userInfo: () => ({ username: std.getenv('USER') || 'root' }) };
const net = { connect: (opts, cb) => { try { const sock = connectUnix(opts.path); const s = makeNetShim(sock); if(cb) Promise.resolve().then(()=>cb()); return s; } catch(e){ const s=makeNetShim(null); Promise.resolve().then(()=>s._emit('error',e)); return s; } } };
function makeNetShim(sock){
  const handlers = {};
  const s = {
    on(ev,cb){ (handlers[ev]=handlers[ev]||[]).push(cb); return s; },
    _emit(ev,...a){ for(const cb of (handlers[ev]||[])) cb(...a); },
    write(data){ try { sock.write(data instanceof Uint8Array?data:utf8.encode(String(data))); } catch(e){ s._emit('error',e); } },
    end(){ try{ sock.close(); }catch{} s._emit('end'); },
    destroy(){ try{ sock.close(); }catch{} },
  };
  // async read pump
  if (sock) {
    (async () => {
      try { for(;;){ const chunk = sock.read(65536); if(!chunk) break; s._emit('data', BufferShim(chunk)); } } catch(e){ s._emit('error',e); } finally { s._emit('end'); }
    })();
  }
  return s;
}
function BufferShim(u){ const b = u instanceof Uint8Array ? u : new Uint8Array(u); b.toString=(enc)=> enc==='hex'?[...b].map(x=>x.toString(16).padStart(2,'0')).join('') : utf8.decode(b); b.slice=(a,c)=>BufferShim(b.subarray(a,c)); b.readUInt32LE=(o)=> (b[o]|(b[o+1]<<8)|(b[o+2]<<16)|(b[o+3]<<24))>>>0; b.readInt32LE=(o)=> (b[o]|(b[o+1]<<8)|(b[o+2]<<16)|(b[o+3]<<24))|0; b.readUInt16LE=(o)=> (b[o]|(b[o+1]<<8)); b.readInt16LE=(o)=> { const v=b[o]|(b[o+1]<<8); return v&0x8000?v-0x10000:v; }; b.readBigUInt64LE=(o)=>{ let v=0n; for(let i=7;i>=0;i--) v=(v<<8n)|BigInt(b[o+i]); return v; }; b.readBigInt64LE=(o)=>{ let v=b.readBigUInt64LE(o); const max=1n<<63n; if(v>=max) v=v-(1n<<64n); return v; }; b.readDoubleLE=(o)=> new DataView(b.buffer,b.byteOffset,b.byteLength).getFloat64(o,true); return b; }


const DEFAULT_SOCKET = '/run/dbus/system_bus_socket';
const BUS_NAME = 'org.freedesktop.DBus';
const BUS_PATH = '/org/freedesktop/DBus';
const BUS_INTERFACE = 'org.freedesktop.DBus';

/** Message types. */
const METHOD_CALL = 1;
const METHOD_RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;

/** Header field codes. */
const FIELD_PATH = 1;
const FIELD_INTERFACE = 2;
const FIELD_MEMBER = 3;
const FIELD_ERROR_NAME = 4;
const FIELD_REPLY_SERIAL = 5;
const FIELD_DESTINATION = 6;
const FIELD_SENDER = 7;
const FIELD_SIGNATURE = 8;

/** A D-Bus method error, carrying the remote error name. */
export class DBusError extends Error {
  constructor(message, { name, body } = {}) {
    super(message);
    this.name = name ?? 'org.freedesktop.DBus.Error.Failed';
    this.body = body ?? [];
  }
}

/** Alignment of a single complete type. */
function alignmentOf(signature) {
  const code = signature[0];
  switch (code) {
    case 'y':
    case 'g':
    case 'v':
      return 1;
    case 'n':
    case 'q':
      return 2;
    case 'b':
    case 'i':
    case 'u':
    case 's':
    case 'o':
    case 'a':
      return 4;
    case 'x':
    case 't':
    case 'd':
    case '(':
    case '{':
      return 8;
    default:
      throw new Error(`DBus: unsupported type "${signature}"`);
  }
}

/** Split a signature into its complete types. */
export function splitSignature(signature) {
  const types = [];
  let index = 0;
  const readOne = () => {
    const start = index;
    let code = signature[index++];
    if (code === 'a') {
      code += readOne();
    } else if (code === '(' || code === '{') {
      const close = code === '(' ? ')' : '}';
      let depth = 1;
      while (index < signature.length && depth > 0) {
        if (signature[index] === '(' || signature[index] === '{') depth += 1;
        else if (signature[index] === ')' || signature[index] === '}') depth -= 1;
        index += 1;
      }
      if (signature[index - 1] !== close) throw new Error(`DBus: unbalanced type "${signature}"`);
      return signature.slice(start, index);
    }
    return signature.slice(start, index);
  };
  while (index < signature.length) types.push(readOne());
  return types;
}

/** Growable little-endian writer with D-Bus alignment. */
class Writer {
  constructor(size = 1024) {
    this.buffer = Buffer.alloc(size);
    this.offset = 0;
  }

  ensure(bytes) {
    if (this.offset + bytes <= this.buffer.length) return;
    let size = this.buffer.length * 2;
    while (size < this.offset + bytes) size *= 2;
    const next = Buffer.alloc(size);
    this.buffer.copy(next, 0, 0, this.offset);
    this.buffer = next;
  }

  align(bytes) {
    const padding = (bytes - (this.offset % bytes)) % bytes;
    if (!padding) return;
    this.ensure(padding);
    this.buffer.fill(0, this.offset, this.offset + padding);
    this.offset += padding;
  }

  byte(value) {
    this.ensure(1);
    this.buffer[this.offset++] = value & 0xff;
  }

  uint32(value) {
    this.align(4);
    this.ensure(4);
    this.buffer.writeUInt32LE(value >>> 0, this.offset);
    this.offset += 4;
  }

  int32(value) {
    this.align(4);
    this.ensure(4);
    this.buffer.writeInt32LE(value | 0, this.offset);
    this.offset += 4;
  }

  uint16(value) {
    this.align(2);
    this.ensure(2);
    this.buffer.writeUInt16LE(value & 0xffff, this.offset);
    this.offset += 2;
  }

  int16(value) {
    this.align(2);
    this.ensure(2);
    this.buffer.writeInt16LE(value | 0, this.offset);
    this.offset += 2;
  }

  uint64(value) {
    this.align(8);
    this.ensure(8);
    this.buffer.writeBigUInt64LE(BigInt(value), this.offset);
    this.offset += 8;
  }

  int64(value) {
    this.align(8);
    this.ensure(8);
    this.buffer.writeBigInt64LE(BigInt(value), this.offset);
    this.offset += 8;
  }

  double(value) {
    this.align(8);
    this.ensure(8);
    this.buffer.writeDoubleLE(Number(value), this.offset);
    this.offset += 8;
  }

  raw(buffer) {
    this.ensure(buffer.length);
    buffer.copy(this.buffer, this.offset);
    this.offset += buffer.length;
  }

  string(value) {
    const bytes = Buffer.from(String(value), 'utf8');
    this.uint32(bytes.length);
    this.raw(bytes);
    this.byte(0);
  }

  signature(value) {
    const bytes = Buffer.from(String(value), 'utf8');
    this.byte(bytes.length);
    this.raw(bytes);
    this.byte(0);
  }

  variant(signature, value) {
    this.signature(signature);
    this.align(alignmentOf(signature));
    this.value(signature, value);
  }

  value(signature, value) {
    switch (signature[0]) {
      case 'y':
        return this.byte(value);
      case 'b':
        return this.uint32(value ? 1 : 0);
      case 'n':
        return this.int16(value);
      case 'q':
        return this.uint16(value);
      case 'i':
        return this.int32(value);
      case 'u':
        return this.uint32(value);
      case 'x':
        return this.int64(value);
      case 't':
        return this.uint64(value);
      case 'd':
        return this.double(value);
      case 's':
      case 'o':
        return this.string(value);
      case 'g':
        return this.signature(value);
      case 'a':
        return this.array(signature.slice(1), value);
      case '(':
        return this.struct(signature, value);
      case '{':
        return this.dictEntry(signature, value);
      default:
        throw new Error(`DBus: cannot encode "${signature}"`);
    }
  }

  array(elementSignature, values) {
    this.align(4);
    const lengthAt = this.offset;
    this.uint32(0);
    this.align(alignmentOf(elementSignature));
    const start = this.offset;
    for (const value of values ?? []) this.value(elementSignature, value);
    const length = this.offset - start;
    this.buffer.writeUInt32LE(length, lengthAt);
  }

  struct(signature, values) {
    const types = splitSignature(signature.slice(1, -1));
    this.align(8);
    values.forEach((item, index) => this.value(types[index] ?? 'y', item));
  }

  dictEntry(signature, entries) {
    const types = splitSignature(signature.slice(1, -1));
    this.align(8);
    this.value(types[0], entries?.[0]);
    this.value(types[1], entries?.[1]);
  }

  get bytes() {
    return this.buffer.subarray(0, this.offset);
  }
}

/** Bounds-checked little-endian reader. */
class Reader {
  constructor(buffer, offset = 0) {
    this.buffer = buffer;
    this.offset = offset;
  }

  align(bytes) {
    this.offset += (bytes - (this.offset % bytes)) % bytes;
  }

  byte() {
    if (this.offset + 1 > this.buffer.length) throw new Error('DBus: truncated message');
    return this.buffer[this.offset++];
  }

  uint32() {
    this.align(4);
    if (this.offset + 4 > this.buffer.length) throw new Error('DBus: truncated uint32');
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  int32() {
    this.align(4);
    if (this.offset + 4 > this.buffer.length) throw new Error('DBus: truncated int32');
    const value = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  uint16() {
    this.align(2);
    if (this.offset + 2 > this.buffer.length) throw new Error('DBus: truncated uint16');
    const value = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  int16() {
    this.align(2);
    if (this.offset + 2 > this.buffer.length) throw new Error('DBus: truncated int16');
    const value = this.buffer.readInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  uint64() {
    this.align(8);
    const value = this.buffer.readBigUInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  int64() {
    this.align(8);
    const value = this.buffer.readBigInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  double() {
    this.align(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  string() {
    const length = this.uint32();
    const start = this.offset;
    const value = this.buffer.toString('utf8', start, start + length);
    this.offset += length + 1;
    return value;
  }

  signature() {
    const length = this.byte();
    const start = this.offset;
    const value = this.buffer.toString('utf8', start, start + length);
    this.offset += length + 1;
    return value;
  }

  value(signature) {
    switch (signature[0]) {
      case 'y':
        return this.byte();
      case 'b':
        return this.uint32() !== 0;
      case 'n':
        return this.int16();
      case 'q':
        return this.uint16();
      case 'i':
        return this.int32();
      case 'u':
        return this.uint32();
      case 'x':
        return this.int64();
      case 't':
        return this.uint64();
      case 'd':
        return this.double();
      case 's':
      case 'o':
        return this.string();
      case 'g':
        return this.signature();
      case 'a': {
        const element = signature.slice(1);
        const length = this.uint32();
        this.align(alignmentOf(element));
        const end = this.offset + length;
        const values = [];
        while (this.offset < end) values.push(this.value(element));
        return values;
      }
      case '(': {
        const types = splitSignature(signature.slice(1, -1));
        this.align(8);
        return types.map(type => this.value(type));
      }
      case '{': {
        const types = splitSignature(signature.slice(1, -1));
        this.align(8);
        return [this.value(types[0]), this.value(types[1])];
      }
      case 'v': {
        const inner = this.signature();
        this.align(alignmentOf(inner));
        return this.value(inner);
      }
      default:
        throw new Error(`DBus: cannot decode "${signature}"`);
    }
  }

  /** Read all complete types in a signature. */
  values(signature) {
    return splitSignature(signature).map(type => this.value(type));
  }
}

/**
 * Encode one D-Bus message.
 * @param {Object} message
 * @returns {Buffer}
 */
function encodeMessage({
  type = METHOD_CALL,
  flags = 0,
  serial = 1,
  path,
  interface: iface,
  member,
  destination,
  errorName,
  replySerial,
  signature = '',
  values = [],
}) {
  const bodyWriter = new Writer();
  bodyWriter.value(signature ? `(${signature})` : '()', values);
  const body = bodyWriter.bytes;

  const header = new Writer();
  header.byte(0x6c); // 'l', little-endian
  header.byte(type);
  header.byte(flags);
  header.byte(1); // protocol version
  header.uint32(body.length);
  header.uint32(serial);
  const arrayLengthAt = header.offset;
  header.uint32(0); // fields array length placeholder

  const field = (code, fieldSignature, value) => {
    header.align(8);
    header.byte(code);
    header.variant(fieldSignature, value);
  };

  if (path) field(FIELD_PATH, 'o', path);
  if (iface) field(FIELD_INTERFACE, 's', iface);
  if (member) field(FIELD_MEMBER, 's', member);
  if (errorName) field(FIELD_ERROR_NAME, 's', errorName);
  if (replySerial) field(FIELD_REPLY_SERIAL, 'u', replySerial);
  if (destination) field(FIELD_DESTINATION, 's', destination);
  if (signature) field(FIELD_SIGNATURE, 'g', signature);

  header.buffer.writeUInt32LE(header.offset - (arrayLengthAt + 4), arrayLengthAt);
  header.align(8);

  return Buffer.concat([header.bytes, body]);
}

/**
 * Decode a complete message buffer.
 * @param {Buffer} buffer
 * @returns {Object}
 */
function decodeMessage(buffer) {
  if (buffer.length < 16) throw new Error('DBus: short message');
  if (buffer[0] !== 0x6c) throw new Error('DBus: only little-endian messages are supported');
  const type = buffer[1];
  const flags = buffer[2];
  const bodyLength = buffer.readUInt32LE(4);
  const serial = buffer.readUInt32LE(8);
  const fieldsLength = buffer.readUInt32LE(12);
  const reader = new Reader(buffer, 16);
  const fields = new Map();
  const endFields = 16 + fieldsLength;
  while (reader.offset < endFields) {
    reader.align(8);
    if (reader.offset >= endFields) break;
    const code = reader.byte();
    const signature = reader.signature();
    reader.align(alignmentOf(signature));
    fields.set(code, reader.value(signature));
  }
  const bodyStart = (16 + fieldsLength + 7) & ~7;
  const bodyReader = new Reader(buffer.subarray(bodyStart, bodyStart + bodyLength));
  const signature = fields.get(FIELD_SIGNATURE) ?? '';
  return {
    type,
    flags,
    serial,
    path: fields.get(FIELD_PATH),
    interface: fields.get(FIELD_INTERFACE),
    member: fields.get(FIELD_MEMBER),
    errorName: fields.get(FIELD_ERROR_NAME),
    replySerial: fields.get(FIELD_REPLY_SERIAL),
    destination: fields.get(FIELD_DESTINATION),
    sender: fields.get(FIELD_SENDER),
    signature,
    body: signature ? bodyReader.values(signature) : [],
  };
}

/** Read the SASL handshake lines before message traffic starts. */
function authenticate(socket) {
  return new Promise((resolve, reject) => {
    const uid = (typeof os.getuid === 'function' ? os.getuid() : 0);
    const buffer = [];
    const onData = chunk => {
      buffer.push(chunk);
      const text = Buffer.concat(buffer).toString('latin1');
      const end = text.indexOf('\r\n');
      if (end < 0) return;
      const line = text.slice(0, end);
      if (line.startsWith('OK ')) {
        socket.off('data', onData);
        socket.off('error', onError);
        socket.write('BEGIN\r\n');
        resolve();
        return;
      }
      socket.off('data', onData);
      socket.off('error', onError);
      reject(new Error(`DBus: the bus rejected EXTERNAL authentication (${line.slice(0, 80)})`));
    };
    const onError = error => {
      socket.off('data', onData);
      reject(error);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.write('\0');
    socket.write(`AUTH EXTERNAL ${Buffer.from(String(uid), 'ascii').toString('hex')}\r\n`);
  });
}

/**
 * A connection to the system bus. One connection can make many calls and
 * listen for signals; reconnect by creating another instance.
 */
export class SystemBus {
  #socket;
  #serial = 1;
  #pending = new Map();
  #listeners = new Set();
  #buffer = Buffer.alloc(0);
  #closed = false;

  constructor() {
    this.#socket = null;
  }

  /**
   * Connect and register with the bus daemon.
   * @param {{socketPath?: string, timeout?: number}} [options]
   * @returns {Promise<SystemBus>}
   */
  static async connect({ socketPath, timeout = 4000 } = {}) {
    const address = (std.getenv('DBUS_SYSTEM_BUS_ADDRESS')) ?? '';
    const pathFromEnv = address.startsWith('unix:path=') ? address.slice('unix:path='.length) : null;
    const socketPathFinal = socketPath || pathFromEnv || DEFAULT_SOCKET;
    const bus = new SystemBus();
    const socket = net.createConnection(socketPathFinal);
    bus.#socket = socket;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`DBus: ${socketPathFinal} did not accept a connection`)), timeout);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', error => {
        clearTimeout(timer);
        reject(new Error(`DBus: ${socketPathFinal} is unavailable (${error.code ?? error.message})`));
      });
    });

    await authenticate(socket);
    socket.on('data', chunk => bus.#onData(chunk));
    socket.on('error', error => bus.#failAll(error));
    socket.on('close', () => {
      bus.#closed = true;
      bus.#failAll(new Error('DBus: connection closed'));
    });

    await bus.call({
      destination: BUS_NAME,
      path: BUS_PATH,
      interface: BUS_INTERFACE,
      member: 'Hello',
    });
    return bus;
  }

  /** Feed bytes to the message reassembler. */
  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 16) {
      const fieldsLength = this.#buffer.readUInt32LE(12);
      const bodyLength = this.#buffer.readUInt32LE(4);
      const bodyStart = (16 + fieldsLength + 7) & ~7;
      const total = bodyStart + bodyLength;
      if (this.#buffer.length < total) return;
      const frame = this.#buffer.subarray(0, total);
      this.#buffer = this.#buffer.subarray(total);
      let message;
      try {
        message = decodeMessage(frame);
      } catch (error) {
        this.#failAll(error);
        return;
      }
      this.#dispatch(message);
    }
  }

  /** Resolve calls and forward signals. */
  #dispatch(message) {
    if (message.type === METHOD_RETURN || message.type === ERROR) {
      const pending = this.#pending.get(message.replySerial);
      if (!pending) return;
      this.#pending.delete(message.replySerial);
      if (message.type === ERROR) {
        const detail = message.body[0] ? `: ${message.body[0]}` : '';
        pending.reject(new DBusError(`${message.errorName ?? 'D-Bus error'}${detail}`, {
          name: message.errorName,
          body: message.body,
        }));
      } else {
        pending.resolve(message);
      }
      return;
    }
    if (message.type === SIGNAL) {
      for (const listener of this.#listeners) {
        try {
          listener(message);
        } catch {
          // A listener must never break the transport.
        }
      }
    }
  }

  #failAll(error) {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  /**
   * Add a signal listener. Returns a function that removes it.
   * @param {(message: Object) => void} listener
   * @returns {() => void}
   */
  onSignal(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Make a method call.
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  call({
    destination,
    path,
    interface: iface,
    member,
    signature = '',
    values = [],
    timeout = 8000,
  }) {
    if (this.#closed) return Promise.reject(new Error('DBus: not connected'));
    const serial = this.#serial++;
    const frame = encodeMessage({
      type: METHOD_CALL,
      serial,
      path,
      interface: iface,
      member,
      destination,
      signature,
      values,
    });
    return new Promise((resolve, reject) => {
      const timer = timeout > 0
        ? setTimeout(() => {
            this.#pending.delete(serial);
            reject(new Error(`DBus: ${member} timed out after ${timeout} ms`));
          }, timeout)
        : null;
      this.#pending.set(serial, {
        resolve: value => {
          if (timer) clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      });
      this.#socket.write(frame);
    });
  }

  /** Close the socket. */
  close() {
    this.#closed = true;
    this.#socket?.end();
    this.#socket?.destroy();
  }
}

/** Screen-name style owner lookup, handy for diagnostics. */
export async function currentUser() {
  return (std.getenv('ORBIT_USER')) || (std.getenv('SUDO_USER')) || os.userInfo().username;
}

export const _internal = { encodeMessage, decodeMessage, splitSignature, Writer, Reader, METHOD_CALL, METHOD_RETURN, ERROR, SIGNAL };
