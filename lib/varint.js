/**
 * Token-id packing.
 *
 * LEB128 stores seven bits per byte, so a common term costs one byte, an
 * average term two, and the first 2^21 ids (2,097,152) always fit in three.
 * That covers the measured vocabulary (about 1.4M distinct word tokens), and
 * only the rarest tail ids pay a fourth byte. Without the frequency ordering
 * fixed 3-byte ids would be the alternative: 2^24 ids, always three bytes.
 * Ordering by frequency is what buys the 1-byte common case.
 *
 * `encodeVarints` / `decodeVarints` handle a flat sequence of ids. Postings use
 * `encodeDeltas` / `decodeDeltas`: ids are sorted and unique, so storing gaps
 * turns a dense posting list into mostly one-byte values.
 *
 * Nothing here imports anything: the same codec can be serialized into a
 * stored lambda or used from the worker.
 */

/** Last id that a 3-byte varint can hold (2^21 - 1). */
export const MAX_3_BYTE_ID = 0x1fffff;

/** Hard vocabulary ceiling: the largest id a 3-byte fixed width would hold. */
export const MAX_TOKEN_ID = 0xffffff;

/** The codec itself accepts any unsigned 32-bit value (also used for gaps). */
export const MAX_UINT32 = 0xffffffff;

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value.length === 'number') return Uint8Array.from(value);
  throw new TypeError('Expected bytes.');
}

function assertId(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new RangeError(`Value must be an integer in 0..${MAX_UINT32}, got ${value}`);
  }
}

/**
 * Encode ids as unsigned LEB128.
 *
 * @param {ArrayLike<number>} ids
 * @returns {Uint8Array}
 */
export function encodeVarints(ids) {
  const values = Array.isArray(ids) ? ids : Array.from(ids ?? []);
  // Exact size: the old 5x buffer allocated and copied 14 KB per article just
  // to return a 3 KB stream.
  let total = 0;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    assertId(value);
    total += value < 0x80 ? 1 : value < 0x4000 ? 2 : value < 0x200000 ? 3 : value < 0x10000000 ? 4 : 5;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < values.length; i += 1) {
    let value = values[i];
    while (value >= 0x80) {
      bytes[offset++] = (value & 0x7f) | 0x80;
      value >>>= 7;
    }
    bytes[offset++] = value;
  }
  return bytes;
}

/**
 * Decode unsigned LEB128. Throws on a truncated or overlong sequence instead
 * of silently returning a wrong prefix.
 *
 * @param {Uint8Array|number[]} input
 * @returns {number[]}
 */
export function decodeVarints(input) {
  const bytes = toBytes(input);
  const ids = [];
  let value = 0;
  let shift = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (value > MAX_UINT32) throw new RangeError(`Decoded value ${value} exceeds ${MAX_UINT32}`);
      ids.push(value);
      value = 0;
      shift = 0;
    } else {
      shift += 7;
      if (shift > 28) throw new RangeError('Varint is longer than five bytes.');
    }
  }
  if (shift !== 0) throw new RangeError('Varint stream ended mid-value.');
  return ids;
}

/**
 * Number of bytes `encodeVarints` would produce, without allocating.
 *
 * @param {ArrayLike<number>} ids
 * @returns {number}
 */
export function encodedSize(ids) {
  let total = 0;
  for (let i = 0; i < ids.length; i += 1) {
    const value = ids[i];
    assertId(value);
    total +=
      value < 0x80 ? 1 : value < 0x4000 ? 2 : value < 0x200000 ? 3 : value < 0x10000000 ? 4 : 5;
  }
  return total;
}

/**
 * Encode a sorted, strictly increasing id list as gap varints.
 *
 * @param {ArrayLike<number>} ids
 * @returns {Uint8Array}
 */
export function encodeDeltas(ids) {
  const values = Array.from(ids ?? []);
  const gaps = new Array(values.length);
  let previous = 0;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    assertId(value);
    if (value <= previous) throw new RangeError('Posting ids must be unique and ascending.');
    gaps[i] = value - previous;
    previous = value;
  }
  return encodeVarints(gaps);
}

/**
 * Decode gap varints back into ascending ids.
 *
 * @param {Uint8Array|number[]} input
 * @returns {number[]}
 */
export function decodeDeltas(input) {
  const gaps = decodeVarints(input);
  const ids = new Array(gaps.length);
  let previous = 0;
  for (let i = 0; i < gaps.length; i += 1) {
    previous += gaps[i];
    if (previous > MAX_UINT32) throw new RangeError(`Decoded value ${previous} exceeds ${MAX_UINT32}`);
    ids[i] = previous;
  }
  return ids;
}
