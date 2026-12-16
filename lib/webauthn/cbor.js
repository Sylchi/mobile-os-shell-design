/**
 * Minimal CBOR decoder (RFC 8949) for WebAuthn payloads.
 *
 * Only what WebAuthn needs: definite-length integers, byte strings, text,
 * arrays, maps, tags, booleans, null and floats. Maps decode to `Map` so COSE
 * keys (which are integers) survive; text-keyed maps are read with `mapGet`.
 * No encoder is needed: the server verifies, it never produces attestations.
 */

const MAX_DEPTH = 32;

/**
 * @typedef {{ value: *, offset: number }} Decoded
 */

/**
 * Read the argument that follows a CBOR initial byte.
 * @param {Buffer} buffer
 * @param {number} start
 * @param {number} additional - Additional-information value.
 * @returns {{ value: number, offset: number, indefinite: boolean }}
 */
function readArgument(buffer, start, additional) {
  if (additional < 24) return { value: additional, offset: start, indefinite: false };
  if (additional === 24) {
    if (start + 1 > buffer.length) throw new Error('CBOR: truncated uint8');
    return { value: buffer[start], offset: start + 1, indefinite: false };
  }
  if (additional === 25) {
    if (start + 2 > buffer.length) throw new Error('CBOR: truncated uint16');
    return { value: buffer.readUInt16BE(start), offset: start + 2, indefinite: false };
  }
  if (additional === 26) {
    if (start + 4 > buffer.length) throw new Error('CBOR: truncated uint32');
    return { value: buffer.readUInt32BE(start), offset: start + 4, indefinite: false };
  }
  if (additional === 27) {
    if (start + 8 > buffer.length) throw new Error('CBOR: truncated uint64');
    const value = buffer.readBigUInt64BE(start);
    return {
      value: value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value,
      offset: start + 8,
      indefinite: false,
    };
  }
  if (additional === 31) return { value: 0, offset: start, indefinite: true };
  throw new Error(`CBOR: unsupported additional information ${additional}`);
}

/**
 * Decode one item starting at `offset`.
 * @param {Buffer} buffer
 * @param {number} [offset=0]
 * @param {number} [depth=0]
 * @returns {Decoded}
 */
export function decode(buffer, offset = 0, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('CBOR: nesting is too deep');
  if (offset >= buffer.length) throw new Error('CBOR: unexpected end of input');

  const initial = buffer[offset];
  const major = initial >> 5;
  const additional = initial & 0x1f;
  let cursor = offset + 1;

  if (major === 7) {
    switch (additional) {
      case 20:
        return { value: false, offset: cursor };
      case 21:
        return { value: true, offset: cursor };
      case 22:
        return { value: null, offset: cursor };
      case 23:
        return { value: undefined, offset: cursor };
      case 25: {
        if (cursor + 2 > buffer.length) throw new Error('CBOR: truncated float16');
        const half = buffer.readUInt16BE(cursor);
        const sign = half & 0x8000 ? -1 : 1;
        const exponent = (half >> 10) & 0x1f;
        const fraction = half & 0x3ff;
        let value;
        if (exponent === 0) value = fraction * 2 ** -24;
        else if (exponent === 31) value = fraction ? Number.NaN : Number.POSITIVE_INFINITY;
        else value = (fraction + 1024) * 2 ** (exponent - 25);
        return { value: sign * value, offset: cursor + 2 };
      }
      case 26: {
        if (cursor + 4 > buffer.length) throw new Error('CBOR: truncated float32');
        return { value: buffer.readFloatBE(cursor), offset: cursor + 4 };
      }
      case 27: {
        if (cursor + 8 > buffer.length) throw new Error('CBOR: truncated float64');
        return { value: buffer.readDoubleBE(cursor), offset: cursor + 8 };
      }
      default:
        throw new Error(`CBOR: unsupported simple value ${additional}`);
    }
  }

  const argument = readArgument(buffer, cursor, additional);
  cursor = argument.offset;
  if (argument.indefinite) throw new Error('CBOR: indefinite lengths are not supported');

  const length = argument.value;

  if (major === 0) return { value: length, offset: cursor };
  if (major === 1) {
    return { value: typeof length === 'bigint' ? -1n - length : -1 - length, offset: cursor };
  }
  if (major === 2) {
    if (cursor + length > buffer.length) throw new Error('CBOR: truncated byte string');
    return { value: buffer.subarray(cursor, cursor + length), offset: cursor + length };
  }
  if (major === 3) {
    if (cursor + length > buffer.length) throw new Error('CBOR: truncated text string');
    return { value: buffer.toString('utf8', cursor, cursor + length), offset: cursor + length };
  }
  if (major === 4) {
    const value = [];
    for (let index = 0; index < length; index += 1) {
      const item = decode(buffer, cursor, depth + 1);
      value.push(item.value);
      cursor = item.offset;
    }
    return { value, offset: cursor };
  }
  if (major === 5) {
    const value = new Map();
    for (let index = 0; index < length; index += 1) {
      const key = decode(buffer, cursor, depth + 1);
      cursor = key.offset;
      const item = decode(buffer, cursor, depth + 1);
      cursor = item.offset;
      value.set(key.value, item.value);
    }
    return { value, offset: cursor };
  }
  if (major === 6) {
    // Tagged value: the tag carries no meaning for WebAuthn verification.
    return decode(buffer, cursor, depth + 1);
  }
  throw new Error(`CBOR: unsupported major type ${major}`);
}

/**
 * Decode a single item that is expected to fill the whole buffer.
 * @param {Buffer} buffer
 * @returns {*}
 */
export function decodeFirst(buffer) {
  const { value, offset } = decode(buffer, 0);
  if (offset !== buffer.length) {
    throw new Error(`CBOR: ${buffer.length - offset} trailing byte(s) after the top-level item`);
  }
  return value;
}

/**
 * Read a map entry whose key is a integer or string, with a fallback.
 * @param {Map} map
 * @param {*} key
 * @param {*} [fallback]
 * @returns {*}
 */
export function mapGet(map, key, fallback = undefined) {
  return map instanceof Map && map.has(key) ? map.get(key) : fallback;
}

/**
 * Convert a decoded map with text keys to a plain object.
 * @param {Map} map
 * @returns {Record<string, *>}
 */
export function mapToObject(map) {
  const out = {};
  if (!(map instanceof Map)) return out;
  for (const [key, value] of map) {
    if (typeof key === 'string') out[key] = value;
  }
  return out;
}
