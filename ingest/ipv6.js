import { ipToInt } from "./ipv4.js";

/**
 * @file IPv6 helpers. Addresses are handled as 128-bit BigInts for math and as
 * fixed-width 32-character lowercase hex strings for storage — hex strings sort
 * lexicographically in numeric order, so Mongo can do containment lookups with
 * ordinary `$lte`/`$gte` range queries.
 */

/** 128-bit address ceiling. */
export const ADDRESS_SPACE_128 = 1n << 128n;

/** Largest 128-bit value. */
const MAX_128 = ADDRESS_SPACE_128 - 1n;

/**
 * Parse an IPv6 address (including `::` and embedded IPv4) into a BigInt.
 * @param {string} input - IPv6 text.
 * @returns {bigint} 0..2^128-1.
 */
export function ipv6ToBigInt(input) {
  let ip = input.trim();
  if (ip.startsWith("[") && ip.includes("]")) ip = ip.slice(1, ip.indexOf("]"));
  if (ip.includes("%")) ip = ip.split("%")[0];
  if (ip.includes(".")) {
    const colon = ip.lastIndexOf(":");
    const v4 = ipToInt(ip.slice(colon + 1));
    ip = `${ip.slice(0, colon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) throw new Error(`bad IPv6: ${input}`);
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0) throw new Error(`bad IPv6: ${input}`);
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (groups.length !== 8) throw new Error(`bad IPv6: ${input}`);
  let value = 0n;
  for (const group of groups) {
    const part = parseInt(group || "0", 16);
    if (!Number.isInteger(part) || part < 0 || part > 0xffff) throw new Error(`bad IPv6: ${input}`);
    value = (value << 16n) | BigInt(part);
  }
  return value;
}

/**
 * Render a BigInt as a canonical, `::`-compressed IPv6 address.
 * @param {bigint} value - 0..2^128-1.
 * @returns {string} IPv6 text.
 */
export function bigIntToIpv6(value) {
  const groups = [];
  let n = value;
  for (let i = 0; i < 8; i++) {
    groups.unshift((n & 0xffffn).toString(16));
    n >>= 16n;
  }
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === "0") j++;
    if (j - i > bestLen) {
      bestLen = j - i;
      bestStart = i;
    }
    i = j;
  }
  if (bestLen < 2) return groups.join(":");
  const left = groups.slice(0, bestStart).join(":");
  const right = groups.slice(bestStart + bestLen).join(":");
  return `${left}::${right}`;
}

/**
 * Fixed-width 32-character lowercase hex for a 128-bit value.
 * @param {bigint} value - 0..2^128-1.
 * @returns {string} Hex string.
 */
export function bigIntToHex(value) {
  return (value & MAX_128).toString(16).padStart(32, "0");
}

/**
 * Parse a 32-character hex string back to a BigInt.
 * @param {string} hex - Hex string.
 * @returns {bigint} Value.
 */
export function hexToBigInt(hex) {
  return BigInt(`0x${hex}`);
}

/**
 * Parse an IPv6 CIDR into its inclusive hex range.
 * @param {string} cidr - e.g. "2001:db8::/32".
 * @returns {{start: bigint, end: bigint, startHex: string, endHex: string, startIp: string, endIp: string, bits: number}} Range.
 */
export function ipv6CidrToRange(cidr) {
  const [ip, bitsText] = cidr.trim().split("/");
  const bits = Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 128) throw new Error(`bad IPv6 CIDR: ${cidr}`);
  const value = ipv6ToBigInt(ip);
  const hostBits = 128 - bits;
  const mask = hostBits === 0 ? MAX_128 : (MAX_128 << BigInt(hostBits)) & MAX_128;
  const start = value & mask;
  const end = start | (MAX_128 ^ mask);
  return {
    start,
    end,
    startHex: bigIntToHex(start),
    endHex: bigIntToHex(end),
    startIp: bigIntToIpv6(start),
    endIp: bigIntToIpv6(end),
    bits,
  };
}

/**
 * Human-readable size of an address count that may exceed 2^53.
 * @param {bigint} count - Number of addresses.
 * @returns {string} e.g. "2^32 (4.29e9)".
 */
export function describeCount(count) {
  if (count === 0n) return "0";
  const bits = count.toString(2).length - 1;
  const exponent = count.toString(2).replace(/0+$/, "").length - 1;
  const exact = count === 1n << BigInt(bits);
  const approx = Number(count) < 1e15 ? Number(count).toLocaleString() : count.toString();
  return exact ? `2^${bits} (${exact ? approx : approx})` : `${approx} (~2^${exponent})`;
}
