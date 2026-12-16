import { execFile } from 'node:child_process';
import { std } from '../../lib/quickjs.manifest.js';
import { os } from '../../lib/quickjs.manifest.js';
import { path, fileURLToPath, exists, readTextFile, readBinaryFile, mkdirp, writeTextFile } from '../../lib/quickjs.manifest.js';
import { readJson, sendJson, wantMethod } from '../http.mjs';
import {
  NetworkCommandError,
  bluetoothConnect,
  bluetoothDisconnect,
  bluetoothForget,
  bluetoothPair,
  bluetoothScan,
  bluetoothSetPower,
  bluetoothStatus,
  wifiConnect,
  wifiDisconnect,
  wifiPower,
  wifiScan,
  wifiStatus,
} from '../../lib/network-system.server.js';

/* Public-network diagnostics for the Runtime app.
 *
 * This route is intentionally server-side: ICMP and third-party IP lookups are
 * not available to page JavaScript, and the local server shares the machine's
 * network path. Targets are a fixed allow-list; nothing from the query string
 * reaches ping or the network.
 */

const CACHE_MS = 15_000;
const PING_COUNT = 3;
const PING_TIMEOUT_SECONDS = 1;
const PING_DEADLINE_SECONDS = 5;

const targets = [
  {
    id: 'singapore',
    label: 'Singapore',
    continent: 'Asia',
    countryCode: 'SG',
    provider: 'AWS S3 · ap-southeast-1',
    host: 's3.ap-southeast-1.amazonaws.com',
    latitude: 1.3521,
    longitude: 103.8198,
  },
  {
    id: 'hong-kong',
    label: 'Hong Kong',
    continent: 'Asia',
    countryCode: 'HK',
    provider: 'AWS S3 · ap-east-1',
    host: 's3.ap-east-1.amazonaws.com',
    latitude: 22.3193,
    longitude: 114.1694,
  },
  {
    id: 'mumbai',
    label: 'Mumbai',
    continent: 'Asia',
    countryCode: 'IN',
    provider: 'AWS S3 · ap-south-1',
    host: 's3.ap-south-1.amazonaws.com',
    latitude: 19.076,
    longitude: 72.8777,
  },
  {
    id: 'tokyo',
    label: 'Tokyo',
    continent: 'Asia',
    countryCode: 'JP',
    provider: 'AWS S3 · ap-northeast-1',
    host: 's3.ap-northeast-1.amazonaws.com',
    latitude: 35.6762,
    longitude: 139.6503,
  },
  {
    id: 'sydney',
    label: 'Sydney',
    continent: 'Oceania',
    countryCode: 'AU',
    provider: 'AWS S3 · ap-southeast-2',
    host: 's3.ap-southeast-2.amazonaws.com',
    latitude: -33.8688,
    longitude: 151.2093,
  },
  {
    id: 'frankfurt',
    label: 'Frankfurt',
    continent: 'Europe',
    countryCode: 'DE',
    provider: 'AWS S3 · eu-central-1',
    host: 's3.eu-central-1.amazonaws.com',
    latitude: 50.1109,
    longitude: 8.6821,
  },
  {
    id: 'dublin',
    label: 'Dublin',
    continent: 'Europe',
    countryCode: 'IE',
    provider: 'AWS S3 · eu-west-1',
    host: 's3.eu-west-1.amazonaws.com',
    latitude: 53.3498,
    longitude: -6.2603,
  },
  {
    id: 'oregon',
    label: 'Oregon',
    continent: 'North America',
    countryCode: 'US',
    provider: 'AWS S3 · us-west-2',
    host: 's3.us-west-2.amazonaws.com',
    latitude: 45.5946,
    longitude: -121.1787,
  },
  {
    id: 'virginia',
    label: 'Virginia',
    continent: 'North America',
    countryCode: 'US',
    provider: 'AWS S3 · us-east-1',
    host: 's3.us-east-1.amazonaws.com',
    latitude: 39.0438,
    longitude: -77.4874,
  },
  {
    id: 'sao-paulo',
    label: 'São Paulo',
    continent: 'South America',
    countryCode: 'BR',
    provider: 'AWS S3 · sa-east-1',
    host: 's3.sa-east-1.amazonaws.com',
    latitude: -23.5505,
    longitude: -46.6333,
  },
  {
    id: 'cape-town',
    label: 'Cape Town',
    continent: 'Africa',
    countryCode: 'ZA',
    provider: 'AWS S3 · af-south-1',
    host: 's3.af-south-1.amazonaws.com',
    latitude: -33.9249,
    longitude: 18.4241,
  },
  {
    id: 'dubai',
    label: 'Dubai',
    continent: 'Middle East',
    countryCode: 'AE',
    provider: 'AWS S3 · me-central-1',
    host: 's3.me-central-1.amazonaws.com',
    latitude: 25.2048,
    longitude: 55.2708,
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare edge',
    continent: 'Global',
    countryCode: null,
    provider: 'Anycast · 1.1.1.1',
    host: '1.1.1.1',
    latitude: null,
    longitude: null,
  },
];

function icmpPing(host) {
  return new Promise(resolve => {
    execFile(
      'ping',
      ['-n', '-c', String(PING_COUNT), '-W', String(PING_TIMEOUT_SECONDS), '-w', String(PING_DEADLINE_SECONDS), host],
      { timeout: 8_000, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout = '') => {
        const stats = /=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+)\s*ms/.exec(stdout);
        const lossMatch = /([\d.]+)%\s*packet loss/.exec(stdout);
        const missing = error?.code === 'ENOENT';
        if (!stats) {
          resolve({
            reachable: false,
            loss: lossMatch ? Number(lossMatch[1]) : 100,
            method: 'icmp',
            toolMissing: missing,
            error: missing ? 'ping not installed' : lossMatch?.length ? 'no reply' : 'probe failed',
          });
          return;
        }
        resolve({
          reachable: true,
          minMs: Number(stats[1]),
          avgMs: Number(stats[2]),
          maxMs: Number(stats[3]),
          jitterMs: Number(stats[4]),
          loss: lossMatch ? Number(lossMatch[1]) : 0,
          method: 'icmp',
        });
      },
    );
  });
}

function tcpPing(host) {
  return new Promise(resolve => {
    const started = performance.now();
    const socket = net.connect({ host, port: 443, family: 4 });
    let settled = false;
    const finish = (reachable, error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const ms = Math.round(performance.now() - started);
      resolve({
        reachable,
        avgMs: reachable ? ms : null,
        minMs: reachable ? ms : null,
        maxMs: reachable ? ms : null,
        jitterMs: null,
        loss: reachable ? 0 : 100,
        method: 'tcp',
        error,
      });
    };
    socket.setTimeout(3_000, () => finish(false, 'timeout'));
    socket.once('connect', () => finish(true));
    socket.once('error', error => finish(false, error.code || 'unreachable'));
  });
}

async function probeTarget(target) {
  const icmp = await icmpPing(target.host);
  if (icmp.toolMissing) return { ...target, ...(await tcpPing(target.host)) };
  if (!icmp.reachable) {
    // ICMP is often filtered even when the host serves traffic; a TCP connect
    // keeps the reachability column honest on those networks.
    const tcp = await tcpPing(target.host);
    if (tcp.reachable) return { ...target, ...tcp, icmpBlocked: true };
    return { ...target, ...icmp, ...tcp };
  }
  return { ...target, ...icmp };
}

async function fetchJson(url, timeout = 5_000) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers: {
      accept: 'application/json',
      'user-agent': 'OrbitRuntime/1.0',
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function flagEmoji(code) {
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return '';
  return String.fromCodePoint(...code.toUpperCase().split('').map(char => 127397 + char.charCodeAt(0)));
}

const identityProviders = [
  {
    name: 'ipwho.is',
    url: 'https://ipwho.is/',
    parse: data => {
      if (!data?.success || !data.ip) return null;
      return {
        ip: data.ip,
        city: data.city || '',
        region: data.region || '',
        country: data.country || '',
        countryCode: data.country_code || '',
        continent: data.continent || '',
        asn: data.connection?.asn || null,
        org: data.connection?.org || data.connection?.isp || '',
        timezone: data.timezone?.id || '',
        latitude: Number.isFinite(data.latitude) ? data.latitude : null,
        longitude: Number.isFinite(data.longitude) ? data.longitude : null,
      };
    },
  },
  {
    name: 'ipapi.co',
    url: 'https://ipapi.co/json/',
    parse: data => {
      if (!data?.ip) return null;
      return {
        ip: data.ip,
        city: data.city || '',
        region: data.region || '',
        country: data.country_name || '',
        countryCode: data.country_code || '',
        continent: data.continent_code || '',
        asn: null,
        org: data.org || '',
        timezone: data.timezone || '',
        latitude: Number.isFinite(data.latitude) ? data.latitude : null,
        longitude: Number.isFinite(data.longitude) ? data.longitude : null,
      };
    },
  },
  {
    name: 'ipify',
    url: 'https://api.ipify.org?format=json',
    parse: data => (data?.ip ? { ip: data.ip, countryCode: '' } : null),
  },
];

async function lookupIdentity() {
  for (const provider of identityProviders) {
    try {
      const data = await fetchJson(provider.url);
      const identity = provider.parse(data);
      if (identity) return { ...identity, source: provider.name, flag: flagEmoji(identity.countryCode) };
    } catch {
      // Try the next provider.
    }
  }
  return null;
}

function haversineKm(a, b) {
  if (!Number.isFinite(a?.latitude) || !Number.isFinite(a?.longitude)) return null;
  if (!Number.isFinite(b?.latitude) || !Number.isFinite(b?.longitude)) return null;
  const toRadians = degrees => (degrees * Math.PI) / 180;
  const radius = 6371;
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * radius * Math.asin(Math.min(1, Math.sqrt(h))));
}

function summarise(probes) {
  const reachable = probes.filter(probe => probe.reachable && Number.isFinite(probe.avgMs));
  const latencies = reachable.map(probe => probe.avgMs).sort((a, b) => a - b);
  const median = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null;
  const best = reachable.reduce((winner, probe) => (!winner || probe.avgMs < winner.avgMs ? probe : winner), null);
  const worst = reachable.reduce((loser, probe) => (!loser || probe.avgMs > loser.avgMs ? probe : loser), null);
  return {
    total: probes.length,
    reachable: reachable.length,
    medianMs: median === null ? null : Math.round(median),
    packetLoss: probes.length
      ? Math.round((probes.reduce((total, probe) => total + (probe.loss ?? 100), 0) / probes.length) * 10) / 10
      : null,
    best: best ? { label: best.label, avgMs: Math.round(best.avgMs) } : null,
    worst: worst ? { label: worst.label, avgMs: Math.round(worst.avgMs) } : null,
  };
}

async function collect() {
  const [identity, probes] = await Promise.all([
    lookupIdentity(),
    Promise.all(targets.map(probeTarget)),
  ]);
  const enriched = probes.map(probe => ({
    ...probe,
    flag: flagEmoji(probe.countryCode),
    distanceKm: haversineKm(identity, probe),
    avgMs: Number.isFinite(probe.avgMs) ? Math.round(probe.avgMs * 10) / 10 : null,
    minMs: Number.isFinite(probe.minMs) ? Math.round(probe.minMs * 10) / 10 : null,
    maxMs: Number.isFinite(probe.maxMs) ? Math.round(probe.maxMs * 10) / 10 : null,
    jitterMs: Number.isFinite(probe.jitterMs) ? Math.round(probe.jitterMs * 10) / 10 : null,
  }));
  return {
    checkedAt: new Date().toISOString(),
    identity,
    probes: enriched,
    summary: summarise(enriched),
  };
}

let cache = null;
let inFlight = null;

const NETWORK_READ = {
  '/api/network/wifi': wifiStatus,
  '/api/network/bluetooth': bluetoothStatus,
};

async function body(req) {
  try {
    return (await readJson(req)) ?? {};
  } catch {
    throw new NetworkCommandError('A JSON body is required', 400, 'INVALID_BODY');
  }
}

function sendNetworkError(res, error) {
  if (error instanceof NetworkCommandError) {
    sendJson(res, error.status, { error: error.message, code: error.code });
    return;
  }
  sendJson(res, 500, { error: error?.message || 'The network request failed' });
}

/**
 * `/api/network/status` is the public latency probe. Everything under
 * `/api/network/wifi|bluetooth` controls the host radios and returns the same
 * shape the panels render, so the UI never has to merge partial state.
 */
export async function handleNetwork(req, res, url, pathname = '/api/network/status') {
  if (pathname === '/api/network/status') return handleNetworkDiagnostics(req, res, url);

  try {
    if (NETWORK_READ[pathname]) {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, await NETWORK_READ[pathname]());
      return;
    }

    if (pathname === '/api/network/wifi/scan') {
      if (!wantMethod(req, res, 'POST')) return;
      sendJson(res, 200, await wifiScan());
      return;
    }
    if (pathname === '/api/network/wifi/connect') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await wifiConnect({ ssid: input.ssid, password: input.password }));
      return;
    }
    if (pathname === '/api/network/wifi/disconnect') {
      if (!wantMethod(req, res, 'POST')) return;
      sendJson(res, 200, await wifiDisconnect());
      return;
    }
    if (pathname === '/api/network/wifi/power') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await wifiPower(Boolean(input.on)));
      return;
    }

    if (pathname === '/api/network/bluetooth/scan') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await bluetoothScan({ seconds: input.seconds }));
      return;
    }
    if (pathname === '/api/network/bluetooth/power') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await bluetoothSetPower(Boolean(input.on)));
      return;
    }
    if (pathname === '/api/network/bluetooth/pair') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await bluetoothPair(input.address));
      return;
    }
    if (pathname === '/api/network/bluetooth/connect') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await bluetoothConnect(input.address));
      return;
    }
    if (pathname === '/api/network/bluetooth/disconnect') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await bluetoothDisconnect(input.address));
      return;
    }
    if (pathname === '/api/network/bluetooth/forget') {
      if (!wantMethod(req, res, 'POST')) return;
      const input = await body(req);
      sendJson(res, 200, await bluetoothForget(input.address));
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    sendNetworkError(res, error);
  }
}

async function handleNetworkDiagnostics(req, res, url) {
  if (!wantMethod(req, res, 'GET')) return;

  const refresh = url.searchParams.get('refresh') === '1';
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) {
    sendJson(res, 200, cache.data);
    return;
  }

  try {
    if (!inFlight) inFlight = collect().finally(() => { inFlight = null; });
    const data = await inFlight;
    cache = { at: Date.now(), data };
    sendJson(res, 200, data);
  } catch {
    sendJson(res, 500, { error: 'Network probe failed' });
  }
}
