import { std } from '../lib/quickjs.manifest.js';
import { mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';





import {
  ADDRESS_SPACE,
  IPv4DB,
  IP2ASN_URL,
  RIR_SOURCES,
  intToIp,
  ipToInt,
} from "./ipv4.js";
import { ADDRESS_SPACE_128, ipv6CidrToRange } from "./ipv6.js";

/**
 * @file IPv4 corpus ingestor. Pulls the five RIR delegation files (who owns
 * which blocks) and the ip2asn table (which ASN/org operates each announced
 * range), normalises them to integer start/end ranges and writes them to Mongo.
 * Then computes coverage and the largest unallocated gaps so the corpus can be
 * audited against the full 2^32 space.
 */

/** Where downloads are cached. */
const CACHE = (std.getenv('IPV4_CACHE')) || join(tmpdir(), "ipv4-cache");

/** Documents per bulk write. */
const BATCH = Number((std.getenv('IPV4_BATCH')) || 2000);

/** Statuses that mean "not delegated to anyone". */
const UNOWNED = new Set(["available", "reserved"]);

/**
 * Download a URL to a local file, falling back to curl when Node's fetch is
 * rejected (some RIR TLS endpoints do this).
 * @param {string} url - Source URL.
 * @param {string} dest - Destination path.
 * @returns {Promise<string>} Destination path.
 */
async function download(url, dest) {
  await mkdir(dirname(dest), { recursive: true });
  if (!(std.getenv('IPV4_REFRESH'))) {
    try {
      const existing = await stat(dest);
      if (existing.size > 0) return dest;
    } catch {
      // not cached yet
    }
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await writeFile(dest, Buffer.from(await response.arrayBuffer()));
    return dest;
  } catch (error) {
    console.warn(`  fetch failed (${error.name}: ${error.message}); retrying with curl`);
    await new Promise((resolve, reject) => {
      const child = spawn(
        "curl",
        ["-sSL", "--fail", "--retry", "3", "--max-time", "300", "-o", dest, url],
        { stdio: ["ignore", "ignore", "pipe"] }
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`curl exit ${code}: ${stderr.trim()}`));
      });
    });
    return dest;
  }
}

/**
 * Parse one RIR extended delegation file, yielding IPv4, IPv6 and ASN records.
 * Format: `registry|cc|type|start|value|date|status|opaque-id`; for ipv4
 * `value` is an address count, for ipv6 it is a prefix length, for asn it is
 * an ASN count.
 * @param {string} text - File contents.
 * @param {string} registry - Registry name.
 * @yields {{kind: string, doc: object}} Tagged record.
 */
function* parseRir(text, registry) {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split("|");
    if (fields.length < 7) continue;
    const type = fields[2];
    if (fields[3] === "*") continue;
    const cc = fields[1] || null;
    const date = fields[5] || null;
    const status = fields[6] || null;
    const opaqueId = fields[7] || null;

    if (type === "ipv4") {
      const count = Number(fields[4]);
      if (!Number.isInteger(count) || count <= 0) continue;
      let start;
      try {
        start = ipToInt(fields[3]);
      } catch {
        continue;
      }
      if (start + count > ADDRESS_SPACE) continue;
      const end = start + count - 1;
      yield {
        kind: "ipv4",
        doc: {
          _id: `${registry}:${start}:${count}`,
          registry,
          cc,
          start,
          end,
          count,
          start_ip: fields[3],
          end_ip: intToIp(end),
          date,
          status,
          opaque_id: opaqueId,
        },
      };
    } else if (type === "ipv6") {
      const bits = Number(fields[4]);
      if (!Number.isInteger(bits) || bits < 0 || bits > 128) continue;
      let range;
      try {
        range = ipv6CidrToRange(`${fields[3]}/${bits}`);
      } catch {
        continue;
      }
      yield {
        kind: "ipv6",
        doc: {
          _id: `${registry}:${range.startHex}:${bits}`,
          registry,
          cc,
          bits,
          start_hex: range.startHex,
          end_hex: range.endHex,
          start_ip: range.startIp,
          end_ip: range.endIp,
          date,
          status,
          opaque_id: opaqueId,
        },
      };
    } else if (type === "asn") {
      const start = Number(fields[3]);
      const count = Number(fields[4]);
      if (!Number.isInteger(start) || !Number.isInteger(count) || count <= 0) continue;
      yield {
        kind: "asn",
        doc: {
          _id: `${registry}:${start}:${count}`,
          registry,
          cc,
          start,
          end: start + count - 1,
          count,
          date,
          status,
          opaque_id: opaqueId,
        },
      };
    }
  }
}

/**
 * Merge ranges and report union coverage plus the largest holes.
 * @param {Array<{start: number, end: number}>} ranges - Inclusive ranges.
 * @returns {{covered: number, gaps: number, largest: number, top: Array<object>}} Coverage.
 */
function coverage(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  let covered = 0;
  let cursor = 0;
  let gaps = 0;
  let largest = 0;
  const holes = [];
  for (const range of sorted) {
    if (range.end < cursor) continue;
    const from = Math.max(range.start, cursor);
    if (range.start > cursor) {
      const size = range.start - cursor;
      gaps++;
      largest = Math.max(largest, size);
      holes.push({
        start: cursor,
        end: range.start - 1,
        size,
        start_ip: intToIp(cursor),
        end_ip: intToIp(range.start - 1),
      });
    }
    covered += range.end - from + 1;
    cursor = range.end + 1;
  }
  if (cursor < ADDRESS_SPACE) {
    const size = ADDRESS_SPACE - cursor;
    gaps++;
    largest = Math.max(largest, size);
    holes.push({
      start: cursor,
      end: ADDRESS_SPACE - 1,
      size,
      start_ip: intToIp(cursor),
      end_ip: intToIp(ADDRESS_SPACE - 1),
    });
  }
  holes.sort((a, b) => b.size - a.size);
  return { covered, gaps, largest, top: holes.slice(0, 10) };
}

async function main() {
  const db = await IPv4DB.create();
  try {
    for (const source of RIR_SOURCES) {
      console.log(`Fetching ${source.registry}…`);
      const dest = await download(source.url, join(CACHE, `${source.registry}.txt`));
      const text = await readFile(dest, "utf8");
      const batches = { ipv4: [], ipv6: [], asn: [] };
      const counts = { ipv4: 0, ipv6: 0, asn: 0 };
      const flush = async (kind) => {
        const batch = batches[kind];
        if (batch.length === 0) return;
        if (kind === "ipv4") await db.bulkAllocations(batch);
        else if (kind === "ipv6") await db.bulkIPv6(batch);
        else await db.bulkAsnAllocations(batch);
        counts[kind] += batch.length;
        batches[kind] = [];
      };
      for (const { kind, doc } of parseRir(text, source.registry)) {
        batches[kind].push(doc);
        if (batches[kind].length >= BATCH) await flush(kind);
      }
      await flush("ipv4");
      await flush("ipv6");
      await flush("asn");
      console.log(
        `  ${source.registry}: ${counts.ipv4.toLocaleString()} ipv4, ` +
          `${counts.ipv6.toLocaleString()} ipv6, ${counts.asn.toLocaleString()} asn`
      );
    }

    console.log("Fetching ip2asn…");
    const gz = await download(IP2ASN_URL, join(CACHE, "ip2asn-v4.tsv.gz"));
    const tsv = gunzipSync(await readFile(gz)).toString("utf8");
    let batch = [];
    let asnCount = 0;
    for (const raw of tsv.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (!line) continue;
      const [startIp, endIp, asn, cc, ...orgParts] = line.split("\t");
      if (!startIp || !endIp || !asn) continue;
      let start;
      let end;
      try {
        start = ipToInt(startIp);
        end = ipToInt(endIp);
      } catch {
        continue;
      }
      if (start > end) continue;
      batch.push({
        _id: `${start}:${end}:${asn}`,
        start,
        end,
        start_ip: startIp,
        end_ip: endIp,
        asn: Number(asn),
        cc: cc || null,
        org: orgParts.join("\t") || null,
      });
      if (batch.length >= BATCH) {
        await db.bulkAsnRanges(batch);
        asnCount += batch.length;
        batch = [];
      }
    }
    if (batch.length) {
      await db.bulkAsnRanges(batch);
      asnCount += batch.length;
    }
    console.log(`  ip2asn: ${asnCount.toLocaleString()} ranges`);

    console.log("Computing coverage…");
    const allocations = await db.allocations
      .find({}, { projection: { _id: 0, start: 1, end: 1, status: 1, registry: 1 } })
      .toArray();
    const owned = allocations.filter((doc) => !UNOWNED.has(doc.status));
    const all = coverage(allocations);
    const delegated = coverage(owned);
    const perRegistry = await db.allocations
      .aggregate([
        { $group: { _id: "$registry", records: { $sum: 1 }, addresses: { $sum: "$count" } } },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    const allocationRecords = await db.allocations.estimatedDocumentCount();
    const asnRanges = await db.asnRanges.estimatedDocumentCount();

    const v6Records = await db.ipv6Allocations.estimatedDocumentCount();
    const v6ByRegistry = await db.ipv6Allocations
      .aggregate([{ $group: { _id: "$registry", records: { $sum: 1 } } }, { $sort: { _id: 1 } }])
      .toArray();
    const v6Docs = await db.ipv6Allocations.find({}, { projection: { bits: 1 } }).toArray();
    let v6Addresses = 0n;
    for (const doc of v6Docs) v6Addresses += 1n << BigInt(128 - doc.bits);
    const v6Percent = Number((v6Addresses * 1_000_000n) / ADDRESS_SPACE_128) / 10_000;
    const v6EffectiveBits = v6Addresses === 0n ? null : 128 - (v6Addresses.toString(2).length - 1);

    const asnRecords = await db.asnAllocations.estimatedDocumentCount();
    const asnByRegistry = await db.asnAllocations
      .aggregate([
        { $group: { _id: "$registry", records: { $sum: 1 }, asns: { $sum: "$count" } } },
        { $sort: { _id: 1 } },
      ])
      .toArray();

    await db.ipv6Meta.updateOne(
      { _id: "current" },
      {
        $set: {
          updated_at: Date.now(),
          records: v6Records,
          total_addresses: v6Addresses.toString(),
          delegated_percent: v6Percent,
          effective_prefix_bits: v6EffectiveBits,
          per_registry: v6ByRegistry,
        },
      },
      { upsert: true }
    );
    await db.asnMeta.updateOne(
      { _id: "current" },
      { $set: { updated_at: Date.now(), records: asnRecords, per_registry: asnByRegistry } },
      { upsert: true }
    );

    const meta = {
      updated_at: Date.now(),
      address_space: ADDRESS_SPACE,
      allocation_records: allocationRecords,
      asn_ranges: asnRanges,
      delegated_addresses: delegated.covered,
      delegated_percent: Number(((delegated.covered / ADDRESS_SPACE) * 100).toFixed(3)),
      unowned_addresses: ADDRESS_SPACE - all.covered,
      gap_count: delegated.gaps,
      largest_gap: delegated.largest,
      largest_gaps: delegated.top,
      per_registry: perRegistry,
    };
    await db.collection("ipv4_meta").updateOne(
      { _id: "current" },
      { $set: meta },
      { upsert: true }
    );

    console.log("\nInternet number corpus ready");
    console.log(`  IPv4 delegations: ${allocationRecords.toLocaleString()}`);
    console.log(`  IPv4 ASN ranges:  ${asnRanges.toLocaleString()}`);
    console.log(
      `  IPv4 delegated:   ${delegated.covered.toLocaleString()} addresses (${meta.delegated_percent}%)`
    );
    console.log(
      `  IPv6 delegations: ${v6Records.toLocaleString()} (${v6Addresses.toString()} addresses, ${v6Percent}%, ~/${v6EffectiveBits})`
    );
    console.log(`  ASN allocations:  ${asnRecords.toLocaleString()}`);
    console.log(
      `  Largest IPv4 gap: /${32 - Math.floor(Math.log2(delegated.largest))} (${delegated.largest.toLocaleString()} addresses)`
    );
    for (const row of perRegistry) {
      console.log(
        `    ${row._id.padEnd(8)} ${row.records.toLocaleString().padStart(7)} v4 records ` +
          `${row.addresses.toLocaleString().padStart(12)} addresses`
      );
    }
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  std.exit(1);
});
