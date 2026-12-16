#!/usr/bin/env node
// Loopback HTTPS/WSS host bridge for the Raspberry Pi Chromium kiosk.
//
// GitHub Pages is HTTPS, so the static shell cannot call HTTP endpoints on
// localhost or open ws:// CDP sockets. This bridge speaks TLS on 127.0.0.1,
// allows the configured Pages origin (including Private Network Access), serves
// the host radio/system routes from the existing Node handlers, and proxies
// Chromium's CDP discovery + WebSocket under the same origin.
//
// Environment:
//   ORBIT_BRIDGE_HOST=127.0.0.1
//   ORBIT_BRIDGE_PORT=8443
//   ORBIT_BRIDGE_CERT=/etc/orbit/tls/cert.pem
//   ORBIT_BRIDGE_KEY=/etc/orbit/tls/key.pem
//   ORBIT_CDP_HOST=127.0.0.1
//   ORBIT_CDP_PORT=9222
//   ORBIT_ALLOWED_ORIGINS=https://sylchi.github.io
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { handleNetwork } from '../server/routes/network.mjs';
import { handleBrightness, handleSystem, handleVolume } from '../server/routes/system.mjs';

const HOST = process.env.ORBIT_BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.ORBIT_BRIDGE_PORT || 8443);
const CERT_FILE = process.env.ORBIT_BRIDGE_CERT || '/etc/orbit/tls/cert.pem';
const KEY_FILE = process.env.ORBIT_BRIDGE_KEY || '/etc/orbit/tls/key.pem';
const CDP_HOST = process.env.ORBIT_CDP_HOST || '127.0.0.1';
const CDP_PORT = Number(process.env.ORBIT_CDP_PORT || 9222);
const ALLOWED_ORIGINS = (process.env.ORBIT_ALLOWED_ORIGINS || 'https://sylchi.github.io')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);

function originAllowed(origin) {
  return !origin || ALLOWED_ORIGINS.includes(origin);
}

function setCors(res, origin) {
  if (origin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
  } else {
    res.setHeader('access-control-allow-origin', '*');
  }
  res.setHeader('access-control-allow-private-network', 'true');
}

function respondJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function preflight(req, res, origin) {
  setCors(res, origin);
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'access-control-allow-headers',
    req.headers['access-control-request-headers'] || 'content-type',
  );
  res.setHeader('access-control-max-age', '600');
  res.writeHead(204);
  res.end();
}

function proxyCdpHttp(req, res, url, pathname, origin) {
  if (!originAllowed(origin)) {
    respondJson(res, 403, { error: 'Origin not allowed' });
    return;
  }
  const upstreamPath = pathname.startsWith('/cdp/') ? pathname.slice(4) : pathname;
  const upstream = http.request(
    {
      host: CDP_HOST,
      port: CDP_PORT,
      method: req.method,
      path: `${upstreamPath}${url.search}`,
      headers: {
        ...req.headers,
        host: `${CDP_HOST}:${CDP_PORT}`,
        'accept-encoding': 'identity',
      },
      timeout: 10_000,
    },
    upstreamRes => {
      const chunks = [];
      upstreamRes.on('data', chunk => chunks.push(chunk));
      upstreamRes.on('end', () => {
        const host = req.headers.host || `localhost:${PORT}`;
        let body = Buffer.concat(chunks).toString('utf8');
        body = body
          .replace(new RegExp(`ws://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${CDP_PORT}`, 'g'), `wss://${host}`)
          .replace(new RegExp(`http://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${CDP_PORT}`, 'g'), `https://${host}`);
        const output = Buffer.from(body);
        setCors(res, origin);
        const headers = { ...upstreamRes.headers };
        delete headers['transfer-encoding'];
        delete headers['content-encoding'];
        headers['content-length'] = String(output.length);
        res.writeHead(upstreamRes.statusCode || 502, headers);
        res.end(output);
      });
    },
  );
  upstream.on('timeout', () => upstream.destroy(new Error('CDP request timed out')));
  upstream.on('error', () => {
    if (!res.headersSent) respondJson(res, 502, { error: 'Chromium CDP is not reachable' });
    else res.destroy();
  });
  req.pipe(upstream);
}

async function handleApi(req, res, url, pathname) {
  if (pathname === '/api/system') {
    await handleSystem(res);
    return;
  }
  if (pathname === '/api/system/brightness') {
    await handleBrightness(req, res);
    return;
  }
  if (pathname === '/api/system/volume') {
    await handleVolume(req, res);
    return;
  }
  if (pathname === '/api/network' || pathname.startsWith('/api/network/')) {
    await handleNetwork(req, res, url, pathname === '/api/network' ? '/api/network/status' : pathname);
    return;
  }
  respondJson(res, 404, { error: 'Not found' });
}

const tlsOptions = {
  cert: readFileSync(CERT_FILE),
  key: readFileSync(KEY_FILE),
  minVersion: 'TLSv1.2',
};

async function handleRequest(req, res) {
  const origin = req.headers.origin || '';
  let url;
  try {
    url = new URL(req.url ?? '/', `https://${req.headers.host || `localhost:${PORT}`}`);
  } catch {
    respondJson(res, 400, { error: 'Bad request' });
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    respondJson(res, 400, { error: 'Bad request' });
    return;
  }
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.replace(/\/+$/, '');

  if (!originAllowed(origin)) {
    respondJson(res, 403, { error: 'Origin not allowed' });
    return;
  }
  if (req.method === 'OPTIONS') {
    preflight(req, res, origin);
    return;
  }

  try {
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      setCors(res, origin);
      await handleApi(req, res, url, pathname);
      return;
    }
    if (pathname === '/json' || pathname.startsWith('/json/') || pathname.startsWith('/cdp/json/')) {
      proxyCdpHttp(req, res, url, pathname, origin);
      return;
    }
    if (pathname === '/healthz') {
      setCors(res, origin);
      respondJson(res, 200, { ok: true });
      return;
    }
    respondJson(res, 404, { error: 'Not found' });
  } catch (error) {
    if (!res.headersSent) {
      setCors(res, origin);
      respondJson(res, 500, { error: error?.message || 'Host bridge request failed' });
    } else {
      res.destroy();
    }
  }
}

function handleUpgrade(req, socket, head) {
  const origin = req.headers.origin || '';
  if (!originAllowed(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  let pathname;
  try {
    pathname = new URL(req.url ?? '/', 'https://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname.startsWith('/cdp/devtools/')) pathname = pathname.slice(4);
  if (!pathname.startsWith('/devtools/')) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const upstream = net.connect(CDP_PORT, CDP_HOST, () => {
    const headerLines = [`GET ${pathname} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      if (/^host$/i.test(name)) headerLines.push(`Host: ${CDP_HOST}:${CDP_PORT}`);
      else headerLines.push(`${name}: ${value}`);
    }
    upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const closeBoth = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.on('error', closeBoth);
  socket.on('error', closeBoth);
  upstream.on('close', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
}

const servers = [];

function listenBridge(host) {
  const server = https.createServer(tlsOptions, handleRequest);
  server.on('upgrade', handleUpgrade);
  server.on('error', error => {
    if (host === '::1') return;
    console.error(`orbit-host-bridge: ${error.message}`);
    process.exit(1);
  });
  server.listen(PORT, host, () => {
    if (!servers.includes(server)) servers.push(server);
    console.log(`orbit-host-bridge listening on https://${host.includes(':') ? `[${host}]` : host}:${PORT}`);
  });
  return server;
}

listenBridge(HOST);
if (HOST === '127.0.0.1') listenBridge('::1');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const server of servers) server.close();
    process.exit(0);
  });
}
