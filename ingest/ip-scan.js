

import { IPv4DB, cidrToRange, intToIp, ipToInt } from "./ipv4.js";

/**
 * @file Shodan-lite scanner for a bounded IPv4 slice. Connects to a set of
 * ports, grabs service banners (SSH/FTP/SMTP), parses HTTP response headers,
 * extracts TLS certificate details, and stores open services plus a per-address
 * liveness record enriched with RIR ownership and ASN operator.
 *
 * Scope is deliberately explicit (`--cidr` or `--targets`); large ranges force
 * `--sample=N` so an accidental full-space scan is impossible.
 */

/** Read a `--name=value` option. */
const option = (name, fallback) => {
  const prefix = `--${name}=`;
  const arg = process.argv.find((value) => value.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : fallback;
};

const CIDR = option("cidr", null);
const TARGETS = option("targets", null);
const PORTS = option("ports", "80,443")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value > 0 && value < 65536);
const TIMEOUT = Number(option("timeout", 1500));
const CONCURRENCY = Math.max(1, Number(option("concurrency", 64)));
const SAMPLE = option("sample", null);
const MAX = Number(option("max", 1024));
const OFFSET = Number(option("offset", 1));
const RESUME = process.argv.includes("--resume");

const HTTP_PORTS = new Set([80, 8000, 8008, 8080, 8888]);
const HTTPS_PORTS = new Set([443, 8443, 9443]);
const BANNER_PORTS = new Set([21, 22, 23, 25, 110, 143, 587, 993, 995]);

/**
 * Strip control bytes and collapse whitespace in a banner.
 * @param {string} text - Raw bytes as latin1.
 * @returns {string} Clean banner.
 */
function cleanBanner(text) {
  return text
    .replace(/[^\x20-\x7e\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

/**
 * Parse an HTTP response head into status and a few useful headers.
 * @param {string} text - Raw response.
 * @returns {{status: number|null, status_text: string|null, server: string|null, headers: object}} Parsed.
 */
function parseHttp(text) {
  const [head = ""] = text.split(/\r?\n\r?\n/);
  const lines = head.split(/\r?\n/);
  const statusLine = lines.shift() || "";
  const match = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)$/);
  const headers = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (!(key in headers)) headers[key] = line.slice(colon + 1).trim();
  }
  const keep = {};
  for (const key of ["server", "location", "content-type", "x-powered-by", "via", "cf-ray"]) {
    if (headers[key]) keep[key] = headers[key];
  }
  return {
    status: match ? Number(match[1]) : null,
    status_text: match ? match[2] : null,
    server: headers.server ?? null,
    headers: keep,
  };
}

/**
 * Connect only: liveness on an arbitrary port.
 * @param {string} host - IPv4 literal.
 * @param {number} port - Port.
 * @returns {Promise<object>} Probe result.
 */
function probeTcp(host, port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ port, rtt_ms: Date.now() - started, ...result });
    };
    socket.setTimeout(TIMEOUT);
    socket.once("connect", () => finish({ open: true, protocol: "tcp" }));
    socket.once("timeout", () => finish({ open: false, error: "timeout" }));
    socket.once("error", (error) => finish({ open: false, error: error.code || error.message }));
    socket.connect(host, port);
  });
}

/**
 * Read an unsolicited service banner (SSH, FTP, SMTP, …).
 * @param {string} host - IPv4 literal.
 * @param {number} port - Port.
 * @returns {Promise<object>} Probe result.
 */
function probeBanner(host, port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect(host, port);
    let settled = false;
    let data = "";
    let settleTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      socket.destroy();
      resolve({ port, rtt_ms: Date.now() - started, ...result });
    };
    socket.setTimeout(TIMEOUT);
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (!settleTimer) settleTimer = setTimeout(() => finish({ open: true, protocol: "banner", banner: cleanBanner(data) }), 150);
      if (data.length >= 1024) finish({ open: true, protocol: "banner", banner: cleanBanner(data) });
    });
    socket.once("timeout", () => finish(data ? { open: true, protocol: "banner", banner: cleanBanner(data) } : { open: false, error: "timeout" }));
    socket.once("error", (error) => finish(data ? { open: true, protocol: "banner", banner: cleanBanner(data) } : { open: false, error: error.code || error.message }));
  });
}

/**
 * Plain HTTP: send HEAD, parse status line and headers.
 * @param {string} host - IPv4 literal.
 * @param {number} port - Port.
 * @returns {Promise<object>} Probe result.
 */
function probeHttp(host, port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect(host, port);
    let settled = false;
    let data = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ port, rtt_ms: Date.now() - started, ...result });
    };
    socket.setTimeout(TIMEOUT);
    socket.once("connect", () => {
      socket.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: b0-scan/1.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.length >= 16384) finish({ open: true, protocol: "http", ...parseHttp(data) });
    });
    socket.once("timeout", () => finish(data ? { open: true, protocol: "http", ...parseHttp(data) } : { open: false, error: "timeout" }));
    socket.once("error", (error) => finish(data ? { open: true, protocol: "http", ...parseHttp(data) } : { open: false, error: error.code || error.message }));
    socket.once("end", () => finish(data ? { open: true, protocol: "http", ...parseHttp(data) } : { open: false, error: "empty" }));
  });
}

/**
 * HTTPS: TLS handshake for certificate details, then HEAD for HTTP headers.
 * @param {string} host - IPv4 literal.
 * @param {number} port - Port.
 * @returns {Promise<object>} Probe result.
 */
function probeHttps(host, port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = tls.connect({ host, port, rejectUnauthorized: false, timeout: TIMEOUT });
    let settled = false;
    let data = "";
    let cert = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ port, rtt_ms: Date.now() - started, ...result });
    };
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate?.() ?? {};
      cert = {
        subject_cn: peer.subject?.CN ?? null,
        subject_o: peer.subject?.O ?? null,
        issuer_cn: peer.issuer?.CN ?? null,
        issuer_o: peer.issuer?.O ?? null,
        valid_from: peer.valid_from ?? null,
        valid_to: peer.valid_to ?? null,
        san: peer.subjectaltname ?? null,
        fingerprint256: peer.fingerprint256 ?? null,
        authorized: socket.authorized,
        protocol: socket.getProtocol(),
      };
      socket.write(`HEAD / HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: b0-scan/1.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.length >= 16384) finish({ open: true, protocol: "https", tls: cert, ...parseHttp(data) });
    });
    socket.once("timeout", () => finish(data ? { open: true, protocol: "https", tls: cert, ...parseHttp(data) } : cert ? { open: true, protocol: "https", tls: cert } : { open: false, error: "timeout" }));
    socket.once("error", (error) => finish(data ? { open: true, protocol: "https", tls: cert, ...parseHttp(data) } : cert ? { open: true, protocol: "https", tls: cert } : { open: false, error: error.code || error.message }));
    socket.once("end", () => finish({ open: true, protocol: "https", tls: cert, ...(data ? parseHttp(data) : {}) }));
  });
}

/**
 * Probe one port and pick the right banner strategy.
 * @param {string} host - IPv4 literal.
 * @param {number} port - Port.
 * @returns {Promise<object>} Probe result.
 */
function probePort(host, port) {
  if (HTTPS_PORTS.has(port)) return probeHttps(host, port);
  if (HTTP_PORTS.has(port)) return probeHttp(host, port);
  if (BANNER_PORTS.has(port)) return probeBanner(host, port);
  return probeTcp(host, port);
}

/**
 * Build the bounded address list from the CLI options.
 * @returns {Array<number>} uint32 addresses.
 */
function addressList() {
  if (TARGETS) {
    return TARGETS.split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => ipToInt(value));
  }
  if (CIDR) {
    const range = cidrToRange(CIDR);
    if (SAMPLE) {
      const count = Math.min(Number(SAMPLE), range.count);
      const step = range.count / count;
      return Array.from(
        { length: count },
        (_, index) => Math.min(range.start + Math.floor(index * step) + OFFSET, range.end) >>> 0
      );
    }
    if (range.count > MAX) {
      throw new Error(`${CIDR} has ${range.count.toLocaleString()} addresses; use --sample=N or --max=${range.count}`);
    }
    return Array.from({ length: range.count }, (_, index) => (range.start + index) >>> 0);
  }
  return ["8.8.8.8", "1.1.1.1", "9.9.9.9"].map(ipToInt);
}

/**
 * Run workers over items with a fixed concurrency.
 * @param {Array<*>} items - Work items.
 * @param {(item: *) => Promise<void>} worker - Per-item work.
 * @param {number} limit - Concurrency.
 * @returns {Promise<void>}
 */
async function pool(items, worker, limit) {
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const current = index++;
        if (current >= items.length) return;
        await worker(items[current]);
      }
    })
  );
}

let addresses = addressList();
const db = await IPv4DB.create();
try {
  if (RESUME) {
    const checked = new Set(
      (await db.liveness.find({}, { projection: { _id: 1 } }).toArray()).map((doc) => doc._id)
    );
    addresses = addresses.filter((address) => !checked.has(address));
    console.log(`Resume: ${addresses.length.toLocaleString()} address(es) remaining`);
  }
  const logEvery = Math.max(50, Math.floor(addresses.length / 100));
  console.log(
    `Scanning ${addresses.length.toLocaleString()} address(es) on ports ${PORTS.join(",")} ` +
      `(timeout ${TIMEOUT}ms, concurrency ${CONCURRENCY})`
  );
  let done = 0;
  let up = 0;
  let openServices = 0;

  await pool(
    addresses,
    async (address) => {
      const ipText = intToIp(address);
      const { allocations, asn } = await db.lookup(address);
      const owner = {
        asn: asn?.asn ?? null,
        org: asn?.org ?? null,
        asn_cc: asn?.cc ?? null,
        registry: allocations[0]?.registry ?? null,
        rir_cc: allocations[0]?.cc ?? null,
      };
      const openPorts = [];
      for (const port of PORTS) {
        const result = await probePort(ipText, port);
        if (!result.open) continue;
        openPorts.push(port);
        openServices++;
        const doc = {
          _id: `${address}:${port}`,
          ip: address,
          ip_text: ipText,
          port,
          open: true,
          protocol: result.protocol ?? "tcp",
          server: result.server ?? null,
          banner: result.banner ?? null,
          status: result.status ?? null,
          headers: result.headers ?? null,
          tls: result.tls ?? null,
          rtt_ms: result.rtt_ms ?? null,
          checked_at: Date.now(),
          ...owner,
        };
        await db.services.updateOne({ _id: doc._id }, { $set: doc }, { upsert: true });
      }
      if (openPorts.length) up++;
      await db.liveness.updateOne(
        { _id: address },
        {
          $set: {
            ip: address,
            ip_text: ipText,
            up: openPorts.length > 0,
            open_ports: openPorts,
            checked_at: Date.now(),
            ...owner,
          },
        },
        { upsert: true }
      );
      done++;
      if (done % logEvery === 0) {
        console.log(`  ${done}/${addresses.length} addresses, ${up} up, ${openServices} open services`);
      }
    },
    CONCURRENCY
  );

  console.log(
    `\nScan complete: ${done.toLocaleString()} addresses, ${up.toLocaleString()} up, ` +
      `${openServices.toLocaleString()} open services`
  );
} finally {
  await db.close();
}
