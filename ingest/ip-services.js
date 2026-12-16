import { IPv4DB } from "./ipv4.js";

/**
 * @file Query observed services Shodan-style: filter by port, server, org,
 * ASN, country, protocol or banner text, or print aggregate stats (top ports,
 * servers, operators, live hosts).
 */

const option = (name, fallback) => {
  const prefix = `--${name}=`;
  const arg = process.argv.find((value) => value.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : fallback;
};

const STATS = process.argv.includes("--stats");
const JSON_OUT = process.argv.includes("--json");
const LIMIT = Math.max(1, Number(option("limit", 40)));

const db = await IPv4DB.create();
try {
  if (STATS) {
    const services = await db.services.estimatedDocumentCount();
    const liveHosts = await db.liveness.countDocuments({ up: true });
    const scanned = await db.liveness.estimatedDocumentCount();
    const topPorts = await db.services
      .aggregate([{ $group: { _id: "$port", count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 10 }])
      .toArray();
    const topServers = await db.services
      .aggregate([
        { $match: { server: { $ne: null } } },
        { $group: { _id: "$server", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ])
      .toArray();
    const topOrgs = await db.services
      .aggregate([
        { $match: { org: { $ne: null } } },
        { $group: { _id: "$org", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ])
      .toArray();

    console.log("Observed Services\n");
    console.log(`  Addresses scanned: ${scanned.toLocaleString()}`);
    console.log(`  Live hosts:        ${liveHosts.toLocaleString()}`);
    console.log(`  Open services:     ${services.toLocaleString()}`);
    console.log("\n  Top ports:");
    for (const row of topPorts) console.log(`    ${String(row._id).padEnd(6)} ${row.count.toLocaleString()}`);
    console.log("\n  Top servers:");
    for (const row of topServers) console.log(`    ${row.count.toLocaleString().padStart(5)}  ${row._id}`);
    console.log("\n  Top operators:");
    for (const row of topOrgs) console.log(`    ${row.count.toLocaleString().padStart(5)}  ${row._id}`);
    process.exitCode = 0;
  } else {
    const query = {};
    const port = option("port", null);
    const server = option("server", null);
    const org = option("org", null);
    const asn = option("asn", null);
    const cc = option("cc", null);
    const protocol = option("protocol", null);
    const status = option("status", null);
    const text = option("text", null);
    if (port) query.port = Number(port);
    if (server) query.server = { $regex: server, $options: "i" };
    if (org) query.org = { $regex: org, $options: "i" };
    if (asn) query.asn = Number(asn);
    if (cc) query.$or = [{ asn_cc: cc.toUpperCase() }, { rir_cc: cc.toUpperCase() }];
    if (protocol) query.protocol = protocol;
    if (status) query.status = Number(status);
    if (text) {
      const rx = { $regex: text, $options: "i" };
      query.$and = [{ $or: [{ banner: rx }, { server: rx }, { "tls.subject_cn": rx }, { org: rx }] }];
    }

    const docs = await db.services.find(query).sort({ port: 1, ip: 1 }).limit(LIMIT).toArray();
    if (JSON_OUT) {
      console.log(JSON.stringify(docs, null, 2));
    } else {
      for (const doc of docs) {
        const parts = [
          `${doc.ip_text}:${doc.port}`.padEnd(22),
          (doc.protocol ?? "tcp").padEnd(6),
          String(doc.status ?? "").padEnd(4),
          (doc.server ?? "").slice(0, 30).padEnd(30),
          `AS${doc.asn ?? "?"}`.padEnd(9),
          (doc.org ?? "").slice(0, 32),
        ];
        console.log(parts.join(" "));
        if (doc.banner) console.log(`    banner: ${doc.banner.slice(0, 120)}`);
        if (doc.tls?.subject_cn) {
          console.log(
            `    tls: ${doc.tls.subject_cn} issuer=${doc.tls.issuer_o || doc.tls.issuer_cn || "?"} valid_to=${doc.tls.valid_to ?? "?"}`
          );
        }
      }
      console.log(`\n${docs.length} result(s) shown (limit ${LIMIT})`);
    }
  }
} finally {
  await db.close();
}
