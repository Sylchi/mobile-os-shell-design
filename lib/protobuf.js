/**
 * A tiny protobuf wire codec.
 *
 * containerd's API is gRPC/protobuf. Adding `@grpc/grpc-js` and `protobufjs`
 * would undo the point of this repository, so this module implements only the
 * wire format: varints, length-delimited fields, little-endian fixed fields and
 * the field-number table. The message schemas live in
 * `lib/containerd.server.js` where they are used.
 *
 * This is intentionally not a general-purpose protobuf compiler. It decodes
 * unknown fields by wire type and keeps them as raw Buffers/numbers, so a
 * containerd upgrade that adds fields does not break the reader.
 */

/** Tag wire types. */
export const WIRE_VARINT = 0;
export const WIRE_FIXED64 = 1;
export const WIRE_BYTES = 2;
export const WIRE_FIXED32 = 5;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Encode an unsigned varint.
 * @param {number|bigint} value
 * @returns {Buffer}
 */
export function encodeVarint(value) {
  let current = typeof value === 'bigint' ? value : BigInt(value);
  if (current < 0n) current = BigInt.asUintN(64, current);
  const bytes = [];
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (current > 0n);
  return Buffer.from(bytes);
}

/**
 * Read a varint.
 * @param {Buffer} buffer
 * @param {number} offset
 * @returns {[bigint, number]} value and next offset
 */
function readVarint(buffer, offset) {
  let result = 0n;
  let shift = 0n;
  while (true) {
    if (offset >= buffer.length) throw new Error('protobuf: truncated varint');
    const byte = buffer[offset++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
    if (shift > 70n) throw new Error('protobuf: varint is too long');
  }
  return [result, offset];
}

/** Build a protobuf message by appending fields. */
export class Writer {
  #parts = [];

  #push(buffer) {
    this.#parts.push(buffer);
    return this;
  }

  tag(field, wire) {
    return this.#push(encodeVarint((BigInt(field) << 3n) | BigInt(wire)));
  }

  uint32(field, value) {
    return this.tag(field, WIRE_VARINT).#push(encodeVarint(Number(value) >>> 0));
  }

  int64(field, value) {
    return this.tag(field, WIRE_VARINT).#push(encodeVarint(value));
  }

  bool(field, value) {
    return this.uint32(field, value ? 1 : 0);
  }

  bytes(field, value) {
    const bytes = Buffer.from(value);
    this.tag(field, WIRE_BYTES).#push(encodeVarint(bytes.length));
    return this.#push(bytes);
  }

  string(field, value) {
    return this.bytes(field, Buffer.from(String(value), 'utf8'));
  }

  message(field, value) {
    return this.bytes(field, value instanceof Writer ? value.finish() : value);
  }

  finish() {
    return Buffer.concat(this.#parts);
  }
}

/**
 * Decode one message into a map of field number -> array of values.
 * Varint fields are BigInt, length-delimited fields are Buffers, fixed fields
 * are Buffers.
 * @param {Buffer} buffer
 * @returns {Map<number, Array<bigint|Buffer>>}
 */
export function decodeMessage(buffer) {
  const fields = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    let tag;
    [tag, offset] = readVarint(buffer, offset);
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field <= 0) throw new Error(`protobuf: invalid field ${field}`);
    let value;
    if (wire === WIRE_VARINT) {
      [value, offset] = readVarint(buffer, offset);
    } else if (wire === WIRE_FIXED64) {
      if (offset + 8 > buffer.length) throw new Error('protobuf: truncated fixed64');
      value = buffer.subarray(offset, offset + 8);
      offset += 8;
    } else if (wire === WIRE_BYTES) {
      let length;
      [length, offset] = readVarint(buffer, offset);
      const size = Number(length);
      if (offset + size > buffer.length) throw new Error('protobuf: truncated bytes');
      value = buffer.subarray(offset, offset + size);
      offset += size;
    } else if (wire === WIRE_FIXED32) {
      if (offset + 4 > buffer.length) throw new Error('protobuf: truncated fixed32');
      value = buffer.subarray(offset, offset + 4);
      offset += 4;
    } else {
      throw new Error(`protobuf: unsupported wire type ${wire}`);
    }
    const existing = fields.get(field);
    if (existing) existing.push(value);
    else fields.set(field, [value]);
  }
  return fields;
}

/** All values for a field. */
export function values(fields, field) {
  return fields.get(field) ?? [];
}

/** First value for a field, or undefined. */
export function first(fields, field) {
  return values(fields, field)[0];
}

/** Decode a length-delimited string field. */
export function stringField(fields, field, fallback = '') {
  const value = first(fields, field);
  return value === undefined ? fallback : Buffer.from(value).toString('utf8');
}

/** Decode a length-delimited bytes field. */
export function bytesField(fields, field) {
  const value = first(fields, field);
  return value === undefined ? null : Buffer.from(value);
}

/** Decode an unsigned varint field as a JS number. */
export function varintField(fields, field, fallback = 0) {
  const value = first(fields, field);
  return value === undefined ? fallback : Number(value);
}

/** Decode a signed 64-bit field as a JS number. */
export function int64Field(fields, field, fallback = 0) {
  const value = first(fields, field);
  if (value === undefined) return fallback;
  const signed = BigInt.asIntN(64, value);
  if (signed <= MAX_SAFE && signed >= -MAX_SAFE) return Number(signed);
  return Number(signed);
}

/** Decode a nested message field. */
export function messageField(fields, field) {
  const value = first(fields, field);
  return value === undefined ? null : decodeMessage(Buffer.from(value));
}

/** Decode a repeated nested message field. */
export function messagesField(fields, field) {
  return values(fields, field).map(value => decodeMessage(Buffer.from(value)));
}

/**
 * Decode a `map<string, string>` field.
 *
 * Protobuf represents a map as a repeated entry message with key=1 and
 * value=2. The keys are strings in the containerd schemas used here.
 */
export function mapField(fields, field) {
  const result = {};
  for (const value of values(fields, field)) {
    const entry = decodeMessage(Buffer.from(value));
    result[stringField(entry, 1)] = stringField(entry, 2);
  }
  return result;
}

/** Decode google.protobuf.Timestamp to an ISO string. */
export function timestampField(fields, field) {
  const message = messageField(fields, field);
  if (!message) return null;
  const seconds = int64Field(message, 1);
  const nanos = varintField(message, 2);
  // A present-but-zero Timestamp is protobuf's "unset". Go also encodes the
  // zero time as year 1 (-62135596800), which is what Docker's runtime shim
  // returns for a task that has not exited.
  if (seconds <= 0 && nanos === 0) return null;
  return new Date(seconds * 1000 + Math.floor(nanos / 1e6)).toISOString();
}

/**
 * Decode google.protobuf.Any into its type URL and raw value.
 * The value is opaque; callers that need it can parse JSON or protobuf.
 */
export function anyField(fields, field) {
  const message = messageField(fields, field);
  if (!message) return null;
  return {
    typeUrl: stringField(message, 1),
    value: bytesField(message, 2),
  };
}

export const _internal = { readVarint };
