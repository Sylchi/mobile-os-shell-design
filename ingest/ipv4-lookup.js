import { IPv4DB, cidrToRange, intToIp, ipToInt, rangeToCidrs } from "./ipv4.js";
import { bigIntToHex, bigIntToIpv6, ipv6CidrToRange, ipv6ToBigInt } from "./ipv6.js";

/**
 * @file Query the internet-number corpus for one address or CIDR: the
 * enclosing hierarchical blocks, the RIR delegation that owns it, the
 * ASN/org that announces it (IPv4), and any services observed by the scanner.
 */

/**
 * Enclosing IPv4 /8, /16, /24 and /32 blocks.
 * @param {number} address - uint32.
 * @returns {Array<string>} CIDR strings from coarse to fine.
 */
function enclosing4(address) {
  return [8, 16, 24, 32].map((bits) => {
    const count = 2 ** (32 - bits);
    const mask = count === 2 ** 32 ? 0 : (0xffffffff - count + 1) >>> 0;
    return `${intToIp((address & mask) >>> 0)}/${bits}`;
  });
}

/**
 * Render up to `max` IPv4 CIDRs with an ellipsis when the block is larger.
 * @param {number} start - uint32.
 * @param {number} count - Address count.
 * @param {number} [max] - Max CIDRs to print.
 * @returns {string} CIDR list.
 */
function cidrList(start, count, max = 8) {
  const list = rangeToCidrs(start, count);
  return list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} …`;
}

/**
 * Print services recorded for one IPv4 address.
 * @param {IPv4DB} db - Corpus.
 * @param {number} address - uint32.
 * @returns {Promise<void>}
 */
async function printServices(db, address) {
  const services = await db.services.find({ ip: address, open: true }).sort({ port: 1 }).toArray();
  if (services.length === 0) return;
  console.log("  Observed services:");
  for (const service of services) {
    const detail = service.server || service.banner || service.tls?.subject || "";
    console.log(
      `    ${String(service.port).padEnd(5)} ${(service.protocol || "tcp").padEnd(5)} ` +
        `${detail.slice(0, 80)}`
    );
  }
}

const arg = (process.argv[2] || "8.8.8.8").trim();
const db = await IPv4DB.create();
try {
  if (arg.includes(":")) {
    if (arg.includes("/")) {
      const range = ipv6CidrToRange(arg);
      const records = await db.ipv6Allocations
        .find({ start_hex: { $lte: range.endHex }, end_hex: { $gte: range.startHex } })
        .sort({ bits: -1 })
        .limit(50)
        .toArray();
      console.log(`CIDR ${arg} = ${range.startIp}–${range.endIp}`);
      console.log(`  Overlapping IPv6 delegations: ${records.length}${records.length === 50 ? "+" : ""}`);
      for (const record of records.slice(0, 10)) {
        console.log(
          `    ${record.registry.toUpperCase()} ${record.cc || "??"}  ${record.start_ip}/${record.bits}  status=${record.status ?? "?"}`
        );
      }
    } else {
      const value = ipv6ToBigInt(arg);
      const hex = bigIntToHex(value);
      console.log(`IP ${bigIntToIpv6(value)} (hex ${hex})`);
      const blocks = [32, 48, 64, 128].map(
        (bits) => `${ipv6CidrToRange(`${bigIntToIpv6(value)}/${bits}`).startIp}/${bits}`
      );
      console.log(`  Hierarchy: ${blocks.join("  ")}`);
      const records = await db.ipv6Allocations
        .find({ start_hex: { $lte: hex }, end_hex: { $gte: hex } })
        .sort({ bits: -1 })
        .limit(8)
        .toArray();
      if (records.length === 0) console.log("  RIR: no IPv6 delegation record");
      for (const record of records) {
        console.log(
          `  RIR ${record.registry.toUpperCase()} ${record.cc || "??"}  ${record.start_ip}/${record.bits}  ` +
            `status=${record.status ?? "?"}  date=${record.date ?? "?"}`
        );
      }
    }
  } else if (arg.includes("/")) {
    const range = cidrToRange(arg);
    const allocations = await db.allocations
      .find({ start: { $lte: range.end }, end: { $gte: range.start } })
      .sort({ count: 1 })
      .limit(50)
      .toArray();
    const asns = await db.asnRanges
      .find({ start: { $lte: range.end }, end: { $gte: range.start } })
      .sort({ start: 1 })
      .limit(50)
      .toArray();

    console.log(
      `CIDR ${arg} = ${intToIp(range.start)}–${intToIp(range.end)} (${range.count.toLocaleString()} addresses)`
    );
    console.log(`  Overlapping delegations: ${allocations.length}${allocations.length === 50 ? "+" : ""}`);
    for (const a of allocations.slice(0, 10)) {
      console.log(
        `    ${a.registry.toUpperCase()} ${a.cc || "??"}  ${cidrList(a.start, a.count)}  status=${a.status ?? "?"}`
      );
    }
    console.log(`  Overlapping ASN ranges: ${asns.length}${asns.length === 50 ? "+" : ""}`);
    for (const a of asns.slice(0, 10)) {
      console.log(`    AS${a.asn} ${a.cc || "??"}  ${a.org || "(no org)"}  ${a.start_ip}–${a.end_ip}`);
    }
  } else {
    const address = ipToInt(arg);
    console.log(`IP ${intToIp(address)} (uint32 ${address})`);
    console.log(`  Hierarchy: ${enclosing4(address).join("  ")}`);

    const { allocations, asn } = await db.lookup(address);
    if (allocations.length === 0) {
      console.log("  RIR: no delegation record (unallocated or not listed)");
    }
    for (const a of allocations) {
      console.log(
        `  RIR ${a.registry.toUpperCase()} ${a.cc || "??"}  ${a.start_ip}–${a.end_ip}  ` +
          `${a.count.toLocaleString()} addrs  status=${a.status ?? "?"}  date=${a.date ?? "?"}`
      );
      console.log(`      ${cidrList(a.start, a.count)}`);
    }
    if (asn) {
      console.log(
        `  BGP AS${asn.asn} ${asn.cc || "??"}  ${asn.org || "(no org)"}  ${asn.start_ip}–${asn.end_ip}`
      );
    } else {
      console.log("  BGP: no announcing ASN in ip2asn");
    }
    await printServices(db, address);
  }
} finally {
  await db.close();
}
