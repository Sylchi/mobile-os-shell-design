import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  MAX_3_BYTE_ID,
  MAX_TOKEN_ID,
  MAX_UINT32,
  decodeDeltas,
  decodeVarints,
  encodeDeltas,
  encodeVarints,
  encodedSize,
} from '../lib/varint.js';

test('the whole measured vocabulary fits in three-byte varints', () => {
  assert.equal(MAX_3_BYTE_ID, 2 ** 21 - 1);
  assert.equal(encodeVarints([MAX_3_BYTE_ID]).length, 3);
  assert.equal(encodeVarints([1_400_000]).length, 3, 'a 1.4M vocabulary stays at three bytes');
  // Only ids past the three-byte range pay a fourth byte.
  assert.equal(encodeVarints([MAX_3_BYTE_ID + 1]).length, 4);
  assert.equal(MAX_TOKEN_ID, 2 ** 24 - 1);
  assert.equal(encodeVarints([MAX_TOKEN_ID]).length, 4);
  assert.equal(
    encodedSize([0, 127, 128, 16383, 16384, MAX_3_BYTE_ID, MAX_3_BYTE_ID + 1]),
    1 + 1 + 2 + 2 + 3 + 3 + 4,
  );
});

test('varints round-trip at every boundary', () => {
  const values = [0, 1, 2, 126, 127, 128, 129, 255, 256, 16383, 16384, 2097151, 2097152, MAX_TOKEN_ID];
  const bytes = encodeVarints(values);
  assert.deepEqual(decodeVarints(bytes), values);
  assert.equal(bytes.length, encodedSize(values));
  assert.ok(bytes instanceof Uint8Array);
});

test('varints reject values the format cannot hold', () => {
  for (const bad of [-1, 1.5, NaN, Infinity, MAX_UINT32 + 1]) {
    assert.throws(() => encodeVarints([bad]), RangeError, `should reject ${bad}`);
  }
  assert.throws(() => decodeVarints([0x80]), /ended mid-value/);
  assert.throws(() => decodeVarints([0xff, 0xff, 0xff, 0xff, 0x7f]), RangeError);
});

test('random id lists round-trip', () => {
  let seed = 0x2f6e2b1;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  for (let round = 0; round < 200; round += 1) {
    const length = next() % 300;
    const ids = Array.from({ length }, () => next() % (MAX_TOKEN_ID + 1));
    assert.deepEqual(decodeVarints(encodeVarints(ids)), ids);
  }
});

test('delta postings round-trip and compress dense lists', () => {
  const ids = [];
  let value = 0;
  for (let i = 0; i < 5000; i += 1) {
    value += 1 + (i % 3);
    ids.push(value);
  }
  const bytes = encodeDeltas(ids);
  assert.deepEqual(decodeDeltas(bytes), ids);
  assert.ok(bytes.length < ids.length * 1.2, `5000 dense postings took ${bytes.length} bytes`);

  // Absolute ids are not capped, only the gaps are.
  assert.deepEqual(decodeDeltas(encodeDeltas([84_000_000, 84_000_001])), [84_000_000, 84_000_001]);
});

test('delta postings reject unsorted or duplicate ids', () => {
  assert.throws(() => encodeDeltas([5, 4]), /ascending/);
  assert.throws(() => encodeDeltas([5, 5]), /ascending/);
  assert.deepEqual(decodeDeltas(new Uint8Array()), []);
  assert.deepEqual(decodeVarints(new Uint8Array()), []);
});
