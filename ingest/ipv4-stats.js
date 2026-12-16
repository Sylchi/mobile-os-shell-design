import { IPv4DB } from "./ipv4.js";

/**
 * @file Print the stored internet-number corpus summary: IPv4/IPv6 delegation
 * coverage, ASN allocations, and observed services.
 */

const db = await IPv4DB.create();
try {
  const v4 = await db.collection("ipv4_meta").findOne({ _id: "current" });
  const v6 = await db.ipv6Meta.findOne({ _id: "current" });
  const asn = await db.asnMeta.findOne({ _id: "current" });
  const services = await db.services.estimatedDocumentCount();
  const open = await db.services.countDocuments({ open: true });

  console.log("Internet Number Corpus\n");
  if (v4) {
    console.log("  IPv4");
    console.log(`    Delegation records: ${v4.allocation_records.toLocaleString()}`);
    console.log(`    Delegated:          ${v4.delegated_addresses.toLocaleString()} / ${v4.address_space.toLocaleString()} (${v4.delegated_percent}%)`);
    console.log(`    Gap count:          ${v4.gap_count.toLocaleString()}`);
    for (const row of v4.per_registry ?? []) {
      console.log(
        `      ${row._id.padEnd(8)} ${row.records.toLocaleString().padStart(8)} records ` +
          `${row.addresses.toLocaleString().padStart(13)} addresses`
      );
    }
    console.log("    Largest unallocated gaps:");
    for (const gap of (v4.largest_gaps ?? []).slice(0, 5)) {
      const bits = 32 - Math.floor(Math.log2(gap.size));
      console.log(`      ${gap.start_ip}–${gap.end_ip}  /${bits}  ${gap.size.toLocaleString()}`);
    }
  } else {
    console.log("  IPv4: not ingested");
  }

  console.log("\n  IPv6");
  if (v6) {
    console.log(`    Delegation records: ${v6.records.toLocaleString()}`);
    console.log(`    Delegated:          ${v6.total_addresses} addresses (${v6.delegated_percent}%, ~/${v6.effective_prefix_bits})`);
    for (const row of v6.per_registry ?? []) {
      console.log(`      ${row._id.padEnd(8)} ${row.records.toLocaleString().padStart(8)} records`);
    }
  } else {
    console.log("    not ingested");
  }

  console.log("\n  ASN");
  if (asn) {
    console.log(`    Allocation records: ${asn.records.toLocaleString()}`);
    for (const row of asn.per_registry ?? []) {
      console.log(
        `      ${row._id.padEnd(8)} ${row.records.toLocaleString().padStart(8)} records ` +
          `${row.asns.toLocaleString().padStart(8)} ASNs`
      );
    }
  } else {
    console.log("    not ingested");
  }

  console.log("\n  Services");
  console.log(`    Records:            ${services.toLocaleString()}`);
  console.log(`    Open:               ${open.toLocaleString()}`);
} finally {
  await db.close();
}
