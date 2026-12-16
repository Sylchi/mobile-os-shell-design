import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';

/**
 * @file Shared IPv4 helpers and Mongo store. The corpus is deliberately
 * bounded: the five RIR delegation files describe who owns which address
 * blocks, and the ip2asn table maps BGP-announced ranges to the autonomous
 * system that operates them. Everything is integer-keyed (uint32 start/end)
 * so containment lookups are simple indexed range scans.
 */

/** Total IPv4 address space. */
export const ADDRESS_SPACE = 2 ** 32;

/** Authoritative RIR delegation files (extended format). */
export const RIR_SOURCES = [
  {
    registry: "arin",
    url: "https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest",
  },
  {
    registry: "ripencc",
    url: "https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest",
  },
  {
    registry: "apnic",
    url: "https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest",
  },
  {
    registry: "lacnic",
    url: "https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest",
  },
  {
    registry: "afrinic",
    url: "https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest",
  },
];

/** BGP-derived range → ASN/org table. */
export const IP2ASN_URL = "https://iptoasn.com/data/ip2asn-v4.tsv.gz";

/**
 * Parse a dotted-quad IPv4 address into an unsigned 32-bit integer.
 * @param {string} ip - e.g. "8.8.8.8".
 * @returns {number} uint32.
 */
export function ipToInt(ip) {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) throw new Error(`bad IPv4: ${ip}`);
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      throw new Error(`bad IPv4: ${ip}`);
    }
    value = value * 256 + octet;
  }
  return value >>> 0;
}

/**
 * Render an unsigned 32-bit integer as a dotted-quad IPv4 address.
 * @param {number} value - uint32.
 * @returns {string} Dotted quad.
 */
export function intToIp(value) {
  const n = value >>> 0;
  return `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

/**
 * Parse a CIDR into an inclusive integer range.
 * @param {string} cidr - e.g. "8.8.8.0/24".
 * @returns {{start: number, end: number, count: number, bits: number}} Range.
 */
export function cidrToRange(cidr) {
  const [ip, bitsText] = cidr.trim().split("/");
  const bits = Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) throw new Error(`bad CIDR: ${cidr}`);
  const count = 2 ** (32 - bits);
  const start = ipToInt(ip) & (count === ADDRESS_SPACE ? 0 : (ADDRESS_SPACE - count) >>> 0);
  return { start: start >>> 0, end: (start + count - 1) >>> 0, count, bits };
}

/**
 * Decompose a (start, count) allocation into minimal CIDR blocks.
 * @param {number} start - First address (uint32).
 * @param {number} count - Number of addresses.
 * @returns {Array<string>} CIDR strings.
 */
export function rangeToCidrs(start, count) {
  const out = [];
  let cursor = start >>> 0;
  let remaining = count;
  while (remaining > 0) {
    let size = 1;
    while (
      size * 2 <= remaining &&
      cursor % (size * 2) === 0
    ) {
      size *= 2;
    }
    out.push(`${intToIp(cursor)}/${32 - Math.log2(size)}`);
    cursor = (cursor + size) >>> 0;
    remaining -= size;
  }
  return out;
}

/**
 * MongoDB-backed store for the IPv4 corpus.
 */
export class IPv4DB {
  /** @private */
  db;

  /** @private */
  client;

  /** @private */
  allocations;

  /** @private */
  asnRanges;

  /** @private */
  liveness;

  /** @private */
  meta;

  /**
   * @param {object} db - Connected database.
   * @param {object} client - Underlying client.
   */
  constructor(db, client) {
    this.db = db;
    this.client = client;
    this.allocations = db.collection("ipv4_allocations");
    this.asnRanges = db.collection("ipv4_asn_ranges");
    this.liveness = db.collection("ipv4_liveness");
    this.meta = db.collection("ipv4_meta");
    this.ipv6Allocations = db.collection("ipv6_allocations");
    this.asnAllocations = db.collection("asn_allocations");
    this.services = db.collection("ipv4_services");
    this.ipv6Meta = db.collection("ipv6_meta");
    this.asnMeta = db.collection("asn_meta");
  }

  /**
   * Access any collection on the underlying database.
   * @param {string} name - Collection name.
   * @returns {object} The collection.
   */
  collection(name) {
    return this.db.collection(name);
  }

  /**
   * Connect and ensure indexes exist.
   * @returns {Promise<IPv4DB>} Ready instance.
   */
  static async create() {
    const client = createMongoClient({ maxPoolSize: 20 });
    await client.connect();
    const db = client.db(DB_NAME);
    const instance = new IPv4DB(db, client);
    await Promise.all([
      instance.allocations.createIndexes([
        { key: { start: 1, end: 1 }, name: "range" },
        { key: { registry: 1, cc: 1 }, name: "registry_cc" },
        { key: { status: 1 }, name: "status" },
      ]),
      instance.asnRanges.createIndexes([
        { key: { start: 1, end: 1 }, name: "range" },
        { key: { asn: 1 }, name: "asn" },
      ]),
      instance.liveness.createIndexes([
        { key: { ip: 1 }, name: "ip", unique: true },
      ]),
      instance.ipv6Allocations.createIndexes([
        { key: { start_hex: 1, end_hex: 1 }, name: "range" },
        { key: { registry: 1, cc: 1 }, name: "registry_cc" },
      ]),
      instance.asnAllocations.createIndexes([
        { key: { start: 1, end: 1 }, name: "range" },
        { key: { registry: 1 }, name: "registry" },
      ]),
      instance.services.createIndexes([
        { key: { ip: 1, port: 1 }, name: "ip_port", unique: true },
        { key: { open: 1, port: 1 }, name: "open_port" },
        { key: { asn: 1 }, name: "asn" },
        { key: { server: 1 }, name: "server" },
        { key: { org: 1 }, name: "org" },
        { key: { cc: 1 }, name: "cc" },
      ]),
    ]);
    await instance.liveness.dropIndex("ip_port").catch(() => {});
    return instance;
  }

  /**
   * Upsert documents by `_id` into a collection.
   * @param {object} collection - Target collection.
   * @param {Array<object>} docs - Documents (each with `_id`).
   * @returns {Promise<void>}
   */
  async upsertMany(collection, docs) {
    if (docs.length === 0) return;
    await collection.bulkWrite(
      docs.map((doc) => ({ updateOne: { filter: { _id: doc._id }, update: { $set: doc }, upsert: true } })),
      { ordered: false }
    );
  }

  /**
   * Upsert RIR IPv4 delegation records.
   * @param {Array<object>} docs - Allocation documents.
   * @returns {Promise<void>}
   */
  async bulkAllocations(docs) {
    await this.upsertMany(this.allocations, docs);
  }

  /**
   * Upsert BGP range → ASN records.
   * @param {Array<object>} docs - ASN range documents.
   * @returns {Promise<void>}
   */
  async bulkAsnRanges(docs) {
    await this.upsertMany(this.asnRanges, docs);
  }

  /**
   * Upsert RIR IPv6 delegation records.
   * @param {Array<object>} docs - IPv6 allocation documents.
   * @returns {Promise<void>}
   */
  async bulkIPv6(docs) {
    await this.upsertMany(this.ipv6Allocations, docs);
  }

  /**
   * Upsert RIR ASN allocation records.
   * @param {Array<object>} docs - ASN allocation documents.
   * @returns {Promise<void>}
   */
  async bulkAsnAllocations(docs) {
    await this.upsertMany(this.asnAllocations, docs);
  }

  /**
   * Find ownership and operator records containing an address. RIR records can
   * overlap (legacy/transfer artifacts), so the smallest block is first.
   * @param {number} address - uint32.
   * @returns {Promise<{allocations: Array<object>, asn: object|null}>} Matches.
   */
  async lookup(address) {
    const ip = address >>> 0;
    const allocations = await this.allocations
      .find({ start: { $lte: ip }, end: { $gte: ip } })
      .sort({ count: 1 })
      .limit(8)
      .toArray();
    const asn = await this.asnRanges.findOne({ start: { $lte: ip }, end: { $gte: ip } });
    return { allocations, asn };
  }

  /**
   * Close the Mongo client.
   * @returns {Promise<void>}
   */
  async close() {
    await this.client.close();
  }
}
