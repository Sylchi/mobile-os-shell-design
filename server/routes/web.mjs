import { std } from '../../lib/quickjs.manifest.js';
import http from 'node:http';
import https from 'node:https';
import * as net from 'node:net';
import { sendJson, readJson, wantMethod, methodNotAllowed } from '../http.mjs';
import { isUnlocked } from '../../lib/auth.server.js';
import { invokeFunction } from '../../lib/code.server.js';
import { ensureWebLambdas } from '../../lib/web-lambdas.js';
import { cookieHeaderFor, storeSetCookies } from '../../lib/data/browser.server.js';
import { assertPublicHost, isPrivateAddress, safeLookup } from '../net-guard.mjs';
import { gunzip, zlibInflate } from '../../lib/quickjs.manifest.js';

/**
 * Framing proxy for the Browser app.
 *
 *   GET  /api/web/config                     search engine + proxy metadata
 *   GET  /api/web/p/<base64url(origin)>/...  fetch a page through the proxy
 *   POST /api/web/p/<base64url(origin)>/...  forward a simple form submission
 *   POST /api/web/fetch                      load one or more resources (JSON)
 *
 * A browser inside a browser is mostly a framing problem: many sites send
 * `X-Frame-Options` or `frame-ancestors`. This route fetches the document on
 * the machine, drops those response headers, injects `<base>` so relative
 * assets load straight from the origin, and adds a tiny bridge so link clicks
 * and GET forms come back to the shell instead of escaping the frame.
 *
 * Assets are never proxied. `<base>` points at the real origin, so images,
 * stylesheets and scripts load directly from the site, which keeps the proxy
 * small and avoids rewriting every URL.
 *
 * The shell serves this route on a second port (`ORBIT_WEB_PROXY_PORT`), so the
 * iframe gets its own origin and keeps `allow-same-origin`; sites that need
 * storage or cookies behave normally, while the page still cannot read shell
 * state or `/api/*` on the main port. When that second listener is disabled the
 * client falls back to an opaque-origin sandbox on the shell port.
 *
 * This is a loopback-only development surface. The server rejects private and
 * link-local addresses so the proxy cannot be pointed at the host network or a
 * cloud metadata endpoint.
 *
 * The fetcher now shares the shell's Mongo cookie jar: each top-level request
 * carries the cookies that apply to the target, and every `Set-Cookie` the
 * upstream sends is written back. That is what keeps a login alive between
 * pages. Cookies never reach the page script; only the proxy sees them.
 */

const PREFIX = '/api/web/p/';
const SEARCH_URL = (std.getenv('ORBIT_SEARCH_URL')) || 'https://html.duckduckgo.com/html/?q=';
const USER_AGENT =
  (std.getenv('ORBIT_WEB_USER_AGENT')) ||
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 6;
const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_FETCH_BYTES = 32 * 1024 * 1024;
const MAX_FETCH_URLS = 32;
const FETCH_CONCURRENCY = 6;
const MAX_BODY_BYTES = 1 * 1024 * 1024;
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

class WebError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'WebError';
    this.status = status;
  }
}

let proxyPort = null;

/**
 * Tell the config endpoint which port serves proxied pages on their own
 * origin. A separate origin lets the iframe keep `allow-same-origin` (many
 * sites break without storage/cookies) without giving the page access to the
 * shell's APIs.
 */
export function configureWeb(options = {}) {
  if ('proxyPort' in options) proxyPort = options.proxyPort ? Number(options.proxyPort) : null;
}

export function webConfig() {
  return { searchUrl: SEARCH_URL, proxy: true, proxyPort };
}

/** `/api/web/...` entry point; `url` is the parsed request URL. */
export async function handleWeb(req, res, url, { pages = true, compute = false } = {}) {
  if (url.pathname === '/api/web/config') {
    sendJson(res, 200, webConfig());
    return;
  }

  // Resource loading stays on the shell origin. The proxied-page origin must
  // not expose a fetcher to page script, so `compute` is false there.
  if (url.pathname === '/api/web/fetch') {
    if (!compute) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    await handleFetch(req, res);
    return;
  }

  if (!url.pathname.startsWith(PREFIX)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  if (!pages) {
    // Untrusted page HTML only ever comes from the dedicated proxy origin.
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  let target;
  let token = '';
  try {
    ({ target, token } = parseProxyTarget(url));
  } catch (error) {
    sendErrorPage(res, error.status ?? 400, error.message ?? 'Bad address');
    return;
  }

  const method = String(req.method ?? 'GET').toUpperCase();
  if (!['GET','HEAD','POST'].includes(method)) { methodNotAllowed(res, 'GET, HEAD, POST'); return; }

  let body = null;
  if (method === 'POST') {
    try {
      body = await readLimited(req, MAX_BODY_BYTES);
    } catch {
      sendErrorPage(res, 413, 'That form is too large to send');
      return;
    }
  }

  try {
    await proxy(target, { req, res, method, body, token });
  } catch (error) {
    const status = Number(error?.status) || 502;
    const message = error?.status ? error.message : 'The site could not be reached';
    if (!res.headersSent) sendErrorPage(res, status, message);
    else res.end();
  }
}

/* ------------------------------------------------------------- target parsing */

function parseProxyTarget(url) {
  const rest = url.pathname.slice(PREFIX.length);
  const slash = rest.indexOf('/');
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const suffix = slash === -1 ? '/' : rest.slice(slash);

  let origin;
  try {
    origin = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    throw new WebError(400, 'Bad proxy address');
  }

  let originUrl;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new WebError(400, 'Bad proxy address');
  }

  if (originUrl.origin !== origin || originUrl.pathname !== '/' || originUrl.search || originUrl.hash) {
    throw new WebError(400, 'Bad proxy address');
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    throw new WebError(400, 'Only http and https pages open here');
  }

  const params = new URLSearchParams(url.search);
  const navigation = params.get('__orbit') ?? '';
  params.delete('__orbit');
  const search = params.toString();
  const target = new URL(`${origin}${suffix}${search ? `?${search}` : ''}`);
  if (target.origin !== origin) throw new WebError(400, 'Bad proxy address');
  return { target, token: navigation };
}

/* -------------------------------------------------------------- HTTP plumbing */

function requestOnce(target, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) {
      if (isPrivateAddress(host)) {
        reject(new WebError(403, 'Local addresses are not available through the browser'));
        return;
      }
    } else {
      try {
        assertPublicHost(host);
      } catch (error) {
        reject(error);
        return;
      }
    }

    const transport = target.protocol === 'https:' ? https : http;
    const port = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80;
    if (!ALLOWED_PORTS.has(port)) {
      reject(new WebError(403, 'That port is not available through the browser'));
      return;
    }

    cookieHeaderFor(target)
      .catch(() => '')
      .then(cookie => {
        try {
          const request = transport.request(
            {
              method,
              // `target.hostname` keeps IPv6 brackets; `net` wants the bare address.
              hostname: host,
              port,
              path: `${target.pathname}${target.search}`,
              headers: { ...headers, ...(cookie ? { cookie } : {}), host: target.host },
              lookup: safeLookup,
              timeout: TIMEOUT_MS,
            },
            resolve,
          );
          request.on('timeout', () => request.destroy(new WebError(504, 'The site took too long to answer')));
          request.on('error', error => {
            reject(error?.status ? error : new WebError(502, 'The site could not be reached'));
          });
          request.end(body ?? undefined);
        } catch (error) {
          reject(error?.status ? error : new WebError(502, 'The site could not be reached'));
        }
      });
  });
}

async function requestFollowingRedirects(target, options) {
  let current = target;
  let method = options.method;
  let body = options.body;
  const headers = { ...options.headers };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await requestOnce(current, { method, headers, body });
    // Persist cookies before following a redirect so the next hop sees them,
    // and before rendering the final document so the next page load does too.
    await storeSetCookies(current, response.headers['set-cookie']).catch(() => 0);
    const location = response.headers.location;

    if (!REDIRECT_STATUS.has(response.statusCode) || !location) {
      return { response, finalUrl: current };
    }

    let next;
    try {
      next = new URL(location, current);
    } catch {
      response.resume();
      throw new WebError(502, 'The site sent a bad redirect');
    }
    response.resume();

    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new WebError(403, 'That redirect is not allowed');
    }

    // Browsers turn a redirected POST into GET unless the server says 307/308.
    if (
      response.statusCode === 303 ||
      ((response.statusCode === 301 || response.statusCode === 302) && method !== 'GET' && method !== 'HEAD')
    ) {
      method = 'GET';
      body = null;
      delete headers['content-type'];
      delete headers['content-length'];
    }

    current = next;
  }

  throw new WebError(508, 'Too many redirects');
}

/**
 * Resource loading for the local pipeline.
 *
 * Body: `{ url | urls: [...], method?, headers?, maxBytes?, concurrency? }`.
 * The host still owns the cookie jar and the SSRF guard; the caller gets
 * decoded text or base64 bytes plus the metadata the next pass needs. This is
 * the only stage that touches the network, so the tokenizer/select/rewrite
 * passes stay pure and cheap.
 */
async function handleFetch(req, res) {
  if (!(await isUnlocked(req))) {
    sendJson(res, 401, { error: 'Unlock the shell first.', code: 'LOCKED' });
    return;
  }
  // SameSite=Lax still sends the cookie on some top-level navigations, so a
  // cross-site page must not be able to drive fetches through the cookie jar.
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    sendJson(res, 403, { error: 'Cross-site resource loading is not allowed.', code: 'CROSS_SITE' });
    return;
  }
  if (!wantMethod(req, res, 'POST')) return;

  let body;
  try {
    body = await readJson(req, 2 * 1024 * 1024);
  } catch {
    sendJson(res, 400, { error: 'A JSON body is required.', code: 'BAD_BODY' });
    return;
  }

  const urls = (Array.isArray(body?.urls) ? body.urls : [body?.url])
    .map(value => String(value ?? '').trim())
    .filter(Boolean);
  if (urls.length === 0) {
    sendJson(res, 400, { error: 'At least one url is required.', code: 'BAD_URL' });
    return;
  }
  if (urls.length > MAX_FETCH_URLS) {
    sendJson(res, 400, {
      error: `At most ${MAX_FETCH_URLS} urls per request.`,
      code: 'TOO_MANY_URLS',
    });
    return;
  }

  const maxBytes = Math.max(
    1,
    Math.min(MAX_FETCH_BYTES, Math.trunc(Number(body?.maxBytes ?? MAX_HTML_BYTES)) || MAX_HTML_BYTES),
  );
  const concurrency = Math.max(
    1,
    Math.min(MAX_FETCH_URLS, Math.trunc(Number(body?.concurrency ?? FETCH_CONCURRENCY)) || FETCH_CONCURRENCY),
  );
  const method = String(body?.method ?? 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
  const headers =
    body?.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
      ? body.headers
      : {};

  const resources = await mapLimit(urls, concurrency, async url => {
    try {
      return await fetchResource(url, { method, headers, maxBytes });
    } catch (error) {
      return {
        url,
        status: Number(error?.status) || 0,
        error: error?.message ?? 'The resource could not be loaded.',
      };
    }
  });

  sendJson(res, 200, { resources });
}

/** Fetch one resource, following redirects and decoding transfer encoding. */
async function fetchResource(target, { method = 'GET', headers = {}, maxBytes = MAX_HTML_BYTES } = {}) {
  let url;
  try {
    url = target instanceof URL ? target : new URL(String(target));
  } catch {
    throw new WebError(400, 'Bad address');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(400, 'Only http and https resources load here');
  }

  const requestHeaders = {
    'user-agent': USER_AGENT,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    // Ask for compression here: the proxy paths use identity because they
    // stream through, but a buffered resource can be decoded once. Brotli is
    // not in the owned stdlib, so it is not advertised.
    'accept-encoding': 'gzip, deflate',
    'cache-control': 'no-cache',
    ...headers,
  };

  const { response, finalUrl } = await requestFollowingRedirects(url, {
    method,
    headers: requestHeaders,
    body: null,
  });
  const status = response.statusCode ?? 502;
  const contentType = String(response.headers['content-type'] ?? '');
  const contentEncoding = String(response.headers['content-encoding'] ?? '').trim();

  let raw;
  if (method === 'HEAD') {
    response.resume();
    raw = Buffer.alloc(0);
  } else {
    raw = await readLimited(response, maxBytes);
  }

  let decoded = raw;
  let encoding = '';
  if (contentEncoding && raw.length > 0) {
    try {
      decoded = decompress(raw, contentEncoding);
      encoding = contentEncoding;
    } catch {
      decoded = raw;
    }
  }

  const charset = charsetOf(contentType) || (isTextual(contentType) ? 'utf-8' : null);
  const out = {
    url: url.href,
    finalUrl: finalUrl.toString(),
    status,
    headers: publicHeaders(response.headers),
    contentType,
    charset,
    encoding: encoding || null,
    bytes: decoded.length,
  };

  if (method !== 'HEAD') {
    if (isTextual(contentType)) {
      try {
        out.text = new TextDecoder(charset || 'utf-8', { fatal: false }).decode(decoded);
      } catch {
        out.text = new TextDecoder('utf-8', { fatal: false }).decode(decoded);
      }
    } else {
      out.base64 = Buffer.from(decoded).toString('base64');
    }
  }
  return out;
}

function publicHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = String(name).toLowerCase();
    if (
      key === 'set-cookie' ||
      key === 'content-encoding' ||
      key === 'transfer-encoding' ||
      key === 'connection' ||
      key === 'keep-alive'
    ) {
      continue;
    }
    out[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function isTextual(contentType) {
  const type = String(contentType ?? '').toLowerCase();
  return (
    type.startsWith('text/') ||
    /(json|xml|javascript|ecmascript|svg|x-www-form-urlencoded)/.test(type)
  );
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

async function proxy(target, { req, res, method, body, token }) {
  const headers = {
    'user-agent': USER_AGENT,
    accept: ACCEPT,
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'identity',
    'cache-control': 'no-cache',
    'upgrade-insecure-requests': '1',
  };
  // Match the mobile UA so sites that read client hints serve the same layout.
  if (USER_AGENT.includes('Mobile')) {
    headers['sec-ch-ua-mobile'] = '?1';
    headers['sec-ch-ua-platform'] = '"Android"';
  }
  if (req.headers.range) headers.range = req.headers.range;
  if (body) {
    headers['content-type'] = req.headers['content-type'] || 'application/x-www-form-urlencoded';
    headers['content-length'] = String(body.length);
  }

  const { response, finalUrl } = await requestFollowingRedirects(target, { method, headers, body });
  const status = response.statusCode ?? 502;
  const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
  const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml+xml');

  if (!isHtml) {
    streamResponse(res, response, status);
    return;
  }

  let buffer;
  try {
    buffer = await readLimited(response, MAX_HTML_BYTES);
  } catch {
    response.destroy();
    throw new WebError(502, 'That page is too large to render');
  }

  let decoded;
  try {
    decoded = decompress(buffer, response.headers['content-encoding']);
  } catch {
    throw new WebError(502, 'That page used an unsupported encoding');
  }

  const charset = charsetOf(contentType) ?? 'utf-8';
  let html;
  try {
    html = new TextDecoder(charset, { fatal: false }).decode(decoded);
  } catch {
    html = new TextDecoder('utf-8', { fatal: false }).decode(decoded);
  }

  await ensureWebLambdas();
  const rewritten = await invokeFunction(
    'web-rewrite',
    { html, base: finalUrl.href },
    { record: false },
  );
  const rendered = injectBridge(JSON.parse(rewritten.body).html, finalUrl.href, token);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(rendered),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(method === 'HEAD' ? undefined : rendered);
}

function streamResponse(res, response, status) {
  const headers = {
    'content-type': response.headers['content-type'] || 'application/octet-stream',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };
  for (const name of ['content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
    if (response.headers[name]) headers[name] = response.headers[name];
  }
  res.writeHead(status, headers);
  response.pipe(res);
}

/* ------------------------------------------------------------------- HTML */

/**
 * The document transform is a stored lambda (`web-rewrite`). The bridge is
 * shell policy, not a document transform, so it is added here after the pass.
 */
function injectBridge(html, finalUrl, token) {
  let out = String(html ?? '');
  const bridge = `<script>${bridgeScript(finalUrl, token)}</script>`;
  if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, `${bridge}\n</body>`);
  else out = `${out}\n${bridge}`;
  return out;
}

function bridgeScript(finalUrl, token) {
  return `(function () {
  var ORBIT_URL = ${safeJson(finalUrl)};
  var ORBIT_TOKEN = ${safeJson(String(token ?? ''))};
  var post = function (payload) {
    try {
      payload.source = 'orbit-web';
      payload.token = ORBIT_TOKEN;
      parent.postMessage(payload, '*');
    } catch (error) {}
  };
  var absolute = function (value) {
    try { return new URL(value, document.baseURI).href; } catch (error) { return null; }
  };
  var visible = function (input) {
    if (!input || input.disabled || input.readOnly) return false;
    var style = getComputedStyle(input);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    var rect = input.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  var setValue = function (input, value) {
    var descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  var fieldsOf = function (form) {
    var scope = form || document;
    return Array.prototype.slice.call(scope.querySelectorAll('input')).filter(visible);
  };
  var typeOf = function (input) {
    return (input.getAttribute('type') || 'text').toLowerCase();
  };
  var credentialsOf = function (form) {
    var password = fieldsOf(form).filter(function (input) {
      return typeOf(input) === 'password' && input.value;
    })[0];
    if (!password) return null;
    var inputs = fieldsOf(form);
    var user = inputs.filter(function (input) {
      if (input === password) return false;
      var type = typeOf(input);
      if (type !== 'text' && type !== 'email' && type !== 'tel') return false;
      var hint = [input.name, input.id, input.getAttribute('autocomplete') || '',
        input.getAttribute('placeholder') || ''].join(' ').toLowerCase();
      return /user|email|login|account/.test(hint);
    })[0] || inputs.filter(function (input) {
      return input !== password && (typeOf(input) === 'text' || typeOf(input) === 'email');
    })[0];
    return { username: user ? user.value : '', password: password.value };
  };
  // The shell can autofill a saved login on request. Only the parent may ask,
  // so an embedded frame cannot pull a password out of the bridge.
  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var data = event.data;
    if (!data || data.source !== 'orbit-shell' || data.type !== 'fill') return;
    var password = fieldsOf(null).filter(function (input) {
      return typeOf(input) === 'password';
    })[0];
    if (!password) return;
    var form = password.form || null;
    var inputs = fieldsOf(form);
    var user = inputs.filter(function (input) {
      if (input === password) return false;
      var type = typeOf(input);
      if (type !== 'text' && type !== 'email' && type !== 'tel') return false;
      var hint = [input.name, input.id, input.getAttribute('autocomplete') || '',
        input.getAttribute('placeholder') || ''].join(' ').toLowerCase();
      return /user|email|login|account/.test(hint);
    })[0];
    if (user && data.username) setValue(user, data.username);
    setValue(password, data.password || '');
    password.focus();
  }, false);
  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    var href = anchor.getAttribute('href');
    if (!href || href.charAt(0) === '#' || /^(javascript|mailto|tel|data|blob):/i.test(href)) return;
    var url = absolute(href);
    if (!url || !/^https?:/i.test(url)) return;
    event.preventDefault();
    // Keep target="_blank" links in this tab; the toolbar has explicit tabs.
    post({ type: 'navigate', url: url, target: 'self' });
  }, false);
  document.addEventListener('submit', function (event) {
    if (event.defaultPrevented) return;
    var form = event.target;
    if (!form || form.tagName !== 'FORM') return;
    var action = absolute(form.getAttribute('action') || document.baseURI);
    if (!action || !/^https?:/i.test(action)) return;
    var method = (form.method || 'get').toLowerCase();
    var fields = [];
    var data = new FormData(form);
    data.forEach(function (value, name) {
      if (typeof value === 'string') fields.push([name, value]);
    });
    var login = credentialsOf(form);
    event.preventDefault();
    if (login && login.password) {
      post({ type: 'login', url: action, username: login.username, password: login.password });
    }
    if (method === 'get') {
      var next = new URL(action);
      var params = new URLSearchParams();
      fields.forEach(function (pair) { params.append(pair[0], pair[1]); });
      next.search = params.toString();
      post({ type: 'navigate', url: next.href, target: 'self' });
    } else {
      post({ type: 'submit', url: action, fields: fields, target: 'self' });
    }
  }, false);
  var open = window.open;
  window.open = function (url) {
    var target = url ? absolute(String(url)) : null;
    if (target) {
      post({ type: 'navigate', url: target, target: 'blank' });
      return null;
    }
    return open.apply(window, arguments);
  };
  var report = function () {
    post({ type: 'title', title: document.title || '', url: ORBIT_URL });
  };
  window.addEventListener('load', report);
  // Single-page apps retitle themselves after the first paint; a short retry
  // window catches that without a permanent timer in every page.
  [250, 1200, 3000, 6000].forEach(function (delay) { setTimeout(report, delay); });
  post({ type: 'ready', url: ORBIT_URL });
})();`;
}

function sendErrorPage(res, status, message) {
  const safe = escapeHtml(message);
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Could not open page</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 28px;
         font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
         color: #f5f7f7; background: #080b0d; }
  main { max-width: 340px; text-align: center; }
  .mark { width: 54px; height: 54px; margin: 0 auto 18px; border-radius: 18px;
          display: grid; place-items: center; color: #73b9a2;
          border: 1px solid #ffffff1f; background: #ffffff08; font-size: 24px; }
  b { display: block; font-size: 16px; margin-bottom: 8px; }
  p { margin: 0; color: #ffffff8a; font-size: 12.5px; line-height: 1.55; }
  small { display: block; margin-top: 14px; color: #ffffff5c; font-size: 10.5px; line-height: 1.5; }
</style>
</head>
<body>
<main>
  <div class="mark">!</div>
  <b>Could not open this page</b>
  <p>${safe}</p>
  <small>Try another address, or use “Open in browser” in the toolbar.</small>
</main>
<script>try { parent.postMessage({ source: 'orbit-web', type: 'error', message: ${safeJson(
    message,
  )} }, '*'); } catch (error) {}</script>
</body>
</html>`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

/* ------------------------------------------------------------------ helpers */

async function readLimited(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new WebError(413, 'That response is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decompress(buffer, encoding) {
  switch (String(encoding ?? '').toLowerCase().trim()) {
    case 'gzip':
    case 'x-gzip':
      return Buffer.from(gunzip(buffer));
    case 'deflate':
      return Buffer.from(zlibInflate(buffer));
    default:
      return buffer;
  }
}

function charsetOf(contentType) {
  const match = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType);
  return match ? match[1] : null;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** JSON that is safe inside an inline script tag. */
function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}
