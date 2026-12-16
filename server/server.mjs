import { std } from '../lib/quickjs.manifest.js';
import http from 'node:http';
import https from 'node:https';
import { path, fileURLToPath, readTextFile, URLPolyfill } from '../lib/quickjs.manifest.js';
if (typeof globalThis.URL === 'undefined') globalThis.URL = URLPolyfill;
import { sendJson, wantMethod } from './http.mjs';
import { ensureDataIndexes } from '../lib/mongo.server.js';
import { migrateLegacyState } from '../lib/state.server.js';
import { ensureBuiltinLambdas } from '../lib/builtin-lambdas.js';
import { getThreadSummaries } from '../lib/data/inbox.server.js';
import { createStaticHandler } from './static.mjs';
import { handleBrightness, handleHardware, handleSystem } from './routes/system.mjs';
import { handleAssistant } from './routes/assistant.mjs';
import {
  handleAvatarMedia,
  handleDataList,
  handleDriveMedia,
  handleInbox,
  handleKnowledge,
  handleMessageMedia,
  handlePhotoMedia,
  handlePhotoThumb,
  handleVault,
} from './routes/data.mjs';
import {
  handleCommand,
  handleCommands,
  handleEventById,
  handleEventStream,
  handleEvents,
  handleLogs,
  handleState,
} from './routes/events.mjs';
import { handleIngest } from './routes/ingest.mjs';
import { handleNetwork } from './routes/network.mjs';
import { handleAuth } from './routes/auth.mjs';
import { handleDocker } from './routes/docker.mjs';
import { handleContainerd } from './routes/containerd.mjs';
import { handleCode } from './routes/code.mjs';
import { handleTests } from './routes/tests.mjs';
import { handleFs } from './routes/fs.mjs';
import { handleCameraCapture } from './routes/camera.mjs';
import { configureWeb, handleWeb } from './routes/web.mjs';
import { attachSocketBridge, handleSocket } from './routes/socket.mjs';
import { handleBrowser } from './routes/browser.mjs';
import { attachTerminal, handleTerminal } from './routes/terminal.mjs';
import { handleIconFile, handleIconList, handleIconSprite } from './routes/icons.mjs';
import { handleKeyboard } from './routes/input.mjs';
import { handleCodeDb } from './routes/code-db.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createHttpServer(handler, tlsOptions) {
  // msr owns HTTP transport natively. The JS handler and WebSocket codec stay
  // unchanged; no socat process, socket activator or external binary is needed.
  const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  return server;
}

const port = Number(std.getenv('PORT') ?? 3000);
const host = std.getenv('HOST') ?? '127.0.0.1';
/*
 * Proxied web pages get their own origin so the Browser app can keep
 * `allow-same-origin` (sites need storage) without sharing an origin with the
 * shell's `/api/*`. Set the port to 0 to keep the proxy on the shell origin.
 */
const webProxyPort = Number(std.getenv('ORBIT_WEB_PROXY_PORT') ?? (port + 1));
let proxyAvailable = webProxyPort > 0 && webProxyPort !== port;

/*
 * One process is the ingress: it serves `public/`, the hand-written `client/`
 * modules and `/api/*`, plus an optional second listener that only serves the
 * web-framing proxy. TLS is optional and only needed when the shell is opened
 * from a name other than `localhost` (WebAuthn requires a secure context).
 *
 * `/api/net/socket` is the one WebSocket surface: it upgrades to a raw TCP/TLS
 * tunnel for shell modules and lives beside the HTTP routes.
 */
const publicDir = path.join(root, 'public');
const clientDir = path.join(root, 'client');
const serveStatic = createStaticHandler(publicDir, { fallback: '/index.html' });
// Hand-written ESM, served straight from disk with revalidation, so an edit is
// one refresh away.
const serveClient = createStaticHandler(clientDir, { cache: 'no-cache' });

const requestHandler = async (req, res) => {
  let url;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.replace(/\/+$/, '');

  try {
    if (pathname === '/api/system') {
      await handleSystem(res);
    } else if (pathname === '/api/system/brightness') {
      await handleBrightness(req, res);
    } else if (pathname === '/api/system/hardware') {
      await handleHardware(req, res, url);
    } else if (pathname === '/api/inbox' || pathname.startsWith('/api/inbox/')) {
      await handleInbox(req, res, url, pathname);
    } else if (pathname === '/api/contacts') {
      await handleDataList(req, res, url, 'contacts');
    } else if (pathname === '/api/calendar') {
      await handleDataList(req, res, url, 'calendar');
    } else if (pathname === '/api/photos') {
      await handleDataList(req, res, url, 'photos');
    } else if (pathname === '/api/files') {
      await handleDataList(req, res, url, 'files');
    } else if (pathname === '/api/library/search') {
      await handleDataList(req, res, url, 'library');
    } else if (pathname === '/api/vault') {
      await handleVault(req, res, pathname, url);
    } else if (pathname.startsWith('/api/vault/') && pathname.endsWith('/reveal')) {
      await handleVault(req, res, pathname, url);
    } else if (pathname === '/api/notifications') {
      await handleDataList(req, res, url, 'notifications');
    } else if (pathname === '/api/stats') {
      await handleDataList(req, res, url, 'stats');
    } else if (pathname === '/api/dashboard') {
      await handleDataList(req, res, url, 'dashboard');
    } else if (
      pathname === '/api/knowledge/search' ||
      pathname === '/api/knowledge/wiki' ||
      pathname.startsWith('/api/knowledge/doc/')
    ) {
      await handleKnowledge(req, res, url, pathname);
    } else if (pathname.startsWith('/api/media/drive/')) {
      await handleDriveMedia(req, res, pathname.slice('/api/media/drive/'.length), url);
    } else if (pathname.startsWith('/api/media/photo-thumb/')) {
      if (wantMethod(req, res, 'GET', 'HEAD')) await handlePhotoThumb(req, res, pathname.slice('/api/media/photo-thumb/'.length), url);
    } else if (pathname.startsWith('/api/media/avatar/')) {
      if (wantMethod(req, res, 'GET', 'HEAD')) await handleAvatarMedia(req, res, pathname.slice('/api/media/avatar/'.length));
    } else if (pathname.startsWith('/api/media/message/')) {
      if (wantMethod(req, res, 'GET', 'HEAD')) await handleMessageMedia(req, res, pathname.slice('/api/media/message/'.length));
    } else if (pathname.startsWith('/api/media/photo/')) {
      if (wantMethod(req, res, 'GET', 'HEAD')) await handlePhotoMedia(req, res, pathname.slice('/api/media/photo/'.length));
    } else if (pathname === '/api/assistant') {
      await handleAssistant(req, res, url);
    } else if (pathname === '/api/ingest' || pathname.startsWith('/api/ingest/')) {
      await handleIngest(req, res, url, pathname);
    } else if (pathname === '/api/network/status') {
      await handleNetwork(req, res, url);
    } else if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) {
      await handleAuth(req, res, url, pathname);
    } else if (pathname === '/api/docker' || pathname.startsWith('/api/docker/')) {
      await handleDocker(req, res, url, pathname);
    } else if (pathname === '/api/containerd' || pathname.startsWith('/api/containerd/')) {
      await handleContainerd(req, res, url, pathname);
    } else if (pathname === '/api/code-db' || pathname.startsWith('/api/code-db/')) {
      await handleCodeDb(req, res, url, pathname);
    } else if (pathname.startsWith('/api/code/') || pathname.startsWith('/api/fn/')) {
      await handleCode(req, res, url, pathname);
    } else if (pathname === '/api/tests' || pathname.startsWith('/api/tests/')) {
      await handleTests(req, res, url, pathname);
    } else if (pathname === '/api/fs' || pathname.startsWith('/api/fs/')) {
      await handleFs(req, res, url, pathname);
    } else if (pathname === '/api/camera/captures') {
      await handleCameraCapture(req, res);
    } else if (pathname === '/api/net/config' || pathname === '/api/net/socket') {
      handleSocket(req, res, pathname);
    } else if (pathname === '/api/terminal/config' || pathname === '/api/terminal/stream') {
      handleTerminal(req, res, pathname);
    } else if (pathname === '/api/input/keyboard' || pathname.startsWith('/api/input/keyboard/')) {
      await handleKeyboard(req, res, url);
    } else if (pathname === '/api/browser' || pathname.startsWith('/api/browser/')) {
      await handleBrowser(req, res, url, pathname);
    } else if (pathname === '/api/web' || pathname.startsWith('/api/web/')) {
      // Proxied documents are untrusted third-party HTML. When the dedicated
      // origin is available, refuse to serve them from the shell origin.
      await handleWeb(req, res, url, { pages: !proxyAvailable, compute: true });
    } else if (pathname === '/api/icons.svg') {
      await handleIconSprite(req, res, url);
    } else if (pathname === '/api/icons.json') {
      await handleIconList(req, res, url);
    } else if (pathname.startsWith('/api/icons/') && pathname.endsWith('.svg')) {
      await handleIconFile(req, res, pathname.slice('/api/icons/'.length, -'.svg'.length));
    } else if (pathname === '/api/events/stream') {
      await handleEventStream(req, res, url);
    } else if (pathname === '/api/events') {
      await handleEvents(req, res, url);
    } else if (pathname.startsWith('/api/events/')) {
      await handleEventById(req, res, pathname.slice('/api/events/'.length));
    } else if (pathname === '/api/state' || pathname.startsWith('/api/state/')) {
      await handleState(req, res, url, pathname);
    } else if (pathname === '/api/logs') {
      await handleLogs(req, res, url);
    } else if (pathname === '/api/commands') {
      await handleCommands(req, res, url);
    } else if (pathname.startsWith('/api/commands/')) {
      await handleCommand(req, res, pathname.slice('/api/commands/'.length));
    } else if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Not found' });
    } else if (!wantMethod(req, res, 'GET', 'HEAD')) {
      // methodNotAllowed already sent
    } else if (pathname === '/client' || pathname.startsWith('/client/')) {
      await serveClient(req, res, pathname.slice('/client'.length) || '/');
    } else {
      await serveStatic(req, res, pathname);
    }
  } catch (error) {
    console.error(new Date().toISOString(), 'request failed', pathname, error);
    // best-effort append-only log (never break response path)
    try {
      const { log } = await import('../lib/events.mjs');
      await log('error', `request failed: ${pathname}`, { error: String(error?.message || error), stack: String(error?.stack || '').slice(0, 2000) }, 'http');
    } catch {}
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.end();
  }
};

const tlsCert = std.getenv('ORBIT_TLS_CERT');
const tlsKey = std.getenv('ORBIT_TLS_KEY');
const tlsOptions = tlsCert && tlsKey ? { cert: readTextFile(tlsCert), key: readTextFile(tlsKey) } : null;

const server = createHttpServer(requestHandler, tlsOptions);

attachSocketBridge(server);
attachTerminal(server);

/* The proxy listener answers `/api/web/*` and nothing else. Pages served from
 * it are cross-origin to the shell, so the Browser app can sandbox them with
 * `allow-same-origin` without exposing shell storage or data routes. */
const webRequestHandler = async (req, res) => {
  let url;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${webProxyPort}`}`);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    sendJson(res, 400, { error: 'Bad request' });
    return;
  }
  if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.replace(/\/+$/, '');

  try {
    if (pathname === '/api/web' || pathname.startsWith('/api/web/')) {
      await handleWeb(req, res, url);
    } else if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Not found' });
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
  } catch (error) {
    console.error(new Date().toISOString(), 'web proxy failed', pathname, error);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.end();
  }
};

const webProxyServer = proxyAvailable ? createHttpServer(webRequestHandler) : null;

configureWeb({ enabled: proxyAvailable, proxyPort: webProxyPort, host: std.getenv('ORBIT_PUBLIC_HOST') || host });

server.listen(port, host, () => {
  console.log(`[orbit-os] server listening on http://${host}:${port}`);
});
if (webProxyServer) {
  webProxyServer.listen(webProxyPort, host, () => {
    console.log(`[orbit-os] web proxy listening on http://${host}:${webProxyPort}`);
  });
}

// Create indexes and promote any pre-event state rows into the event log.
Promise.resolve().then(async () => {
  try {
    await ensureDataIndexes();
    await migrateLegacyState();
    // Seed or upgrade the stored pipeline lambdas (web + wiki passes).
    await ensureBuiltinLambdas();
  } catch (e) {
    console.error('[orbit-os] schema warmup failed', e?.message || e);
  }
});
