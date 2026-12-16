/**
 * Browser-owned state for the in-shell Browser: saved logins, the cookie jar
 * and the search/proxy configuration.
 *
 * In static mode there is no server-side framing proxy, so the Browser app
 * loads sites directly and the cookie jar is advisory/bookkeeping data stored
 * in IndexedDB. The routes and file semantics mirror
 * `lib/data/browser.server.js` so the same UI works in both deployments:
 *
 *   - `secrets` collection  password rows (`type: "password"`) keyed by
 *                           `domain/username`
 *   - `cookies` collection  one row per `domain/name`
 *
 * Passwords are only returned through `/api/vault/:id/reveal`; list requests
 * carry metadata only.
 */
import { STORES, dbDelete, dbGetAll, dbPut, mutate } from './browser-db.js';

export const DEFAULT_SEARCH_URL = 'https://html.duckduckgo.com/html/?q=';
const MAX_COOKIE_BYTES = 8 * 1024;
const MAX_COOKIE_VALUE = 8 * 1024;
const MAX_LOGINS = 30;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const MULTI_LABEL_SUFFIXES = new Set([
  'ac.jp', 'ac.uk', 'appspot.com', 'cloudfront.net', 'co.id', 'co.in', 'co.jp', 'co.kr',
  'co.nz', 'co.uk', 'co.za', 'com.ar', 'com.au', 'com.br', 'com.eg', 'com.hk', 'com.mx',
  'com.my', 'com.ph', 'com.pk', 'com.pl', 'com.ru', 'com.sa', 'com.sg', 'com.tr', 'com.tw',
  'com.ua', 'edu.au', 'github.io', 'go.jp', 'gov.au', 'gov.br', 'gov.uk', 'gov.za',
  'govt.nz', 'herokuapp.com', 'id.au', 'ltd.uk', 'me.uk', 'ne.jp', 'net.au', 'net.br',
  'net.in', 'net.nz', 'net.uk', 'netlify.app', 'or.id', 'or.jp', 'or.kr', 'org.au', 'org.br',
  'org.in', 'org.uk', 'org.za', 'pages.dev', 'plc.uk', 'vercel.app',
]);

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

export function isIpHost(host) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  return host.includes(':');
}

function privateHost(host) {
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (!isIpHost(host)) return false;
  if (host.includes(':')) {
    return host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80');
  }
  const parts = host.split('.').map(Number);
  if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && parts[2] === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Lower-case a URL hostname without IPv6 brackets or a trailing dot. */
export function normalizeHost(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** Accept a bare host or a full URL from the client. */
export function browserHostFrom(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    return normalizeHost(new URL(raw.includes('://') ? raw : `https://${raw}`).hostname);
  } catch {
    return normalizeHost(raw);
  }
}

function domainChain(host) {
  if (isIpHost(host)) return [host];
  const labels = host.split('.').filter(Boolean);
  const suffixes = labels
    .map((_, index) => labels.slice(index).join('.'))
    .filter(suffix => (suffix === host || suffix.includes('.')) && !MULTI_LABEL_SUFFIXES.has(suffix));
  return suffixes.length ? suffixes : [host];
}

function cookieDomains(host) {
  const chain = domainChain(host);
  return [chain[0], `.${chain[0]}`, ...chain.slice(1).map(name => `.${name}`)];
}

function loginDomains(host) {
  const names = domainChain(host).flatMap(name =>
    name.startsWith('www.') ? [name, name.slice(4)] : [name, `www.${name}`],
  );
  return [...new Set(names)];
}

function pathMatches(requestPath, cookiePath) {
  const path = cookiePath || '/';
  if (path === '/') return true;
  if (requestPath === path) return true;
  return requestPath.startsWith(path.endsWith('/') ? path : `${path}/`);
}

function alternateDomain(domain) {
  return domain.startsWith('.') ? domain.slice(1) : `.${domain}`;
}

function domainMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function liveCookie(row, now = Date.now()) {
  if (!row?.expires) return true;
  const time = new Date(row.expires).getTime();
  return !Number.isFinite(time) || time > now;
}

async function listCollection(collection) {
  const rows = await dbGetAll(STORES.documents);
  return rows.filter(row => row.collection === collection).map(row => row.doc);
}

const docKey = (collection, id) => `${collection}/${id}`;
const saveDoc = (collection, id, doc) =>
  dbPut(STORES.documents, { key: docKey(collection, id), collection, id: String(id), doc });

export function webConfig() {
  return { searchUrl: DEFAULT_SEARCH_URL, proxy: false, proxyPort: null, direct: true };
}

/* ---------------------------------------------------------------- cookies */

function parseSetCookie(header, host, requestPath) {
  const parts = String(header ?? '').split(';');
  const pair = parts.shift() ?? '';
  const equals = pair.indexOf('=');
  if (equals <= 0) return null;

  const name = pair.slice(0, equals).trim();
  let value = pair.slice(equals + 1).trim();
  if (!COOKIE_NAME.test(name) || name.length > 256 || value.length > MAX_COOKIE_VALUE) return null;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (/[\r\n;]/.test(value)) return null;

  let domain = host;
  let hostOnly = true;
  let path = '/';
  const slash = String(requestPath || '/').lastIndexOf('/');
  if (slash > 0) path = String(requestPath).slice(0, slash);
  let expires = null;
  let maxAge = null;
  let secure = false;
  let httpOnly = false;
  let sameSite = '';

  for (const attr of parts) {
    const equalsAt = attr.indexOf('=');
    const key = (equalsAt === -1 ? attr : attr.slice(0, equalsAt)).trim().toLowerCase();
    const raw = equalsAt === -1 ? '' : attr.slice(equalsAt + 1).trim();
    if (key === 'domain') {
      const candidate = raw.toLowerCase().replace(/^\./, '');
      if (isIpHost(host)) {
        if (candidate !== host) return null;
      } else if (
        !candidate ||
        !candidate.includes('.') ||
        MULTI_LABEL_SUFFIXES.has(candidate) ||
        !domainMatches(host, candidate)
      ) {
        return null;
      }
      domain = `.${candidate}`;
      hostOnly = false;
    } else if (key === 'path') {
      if (raw.startsWith('/')) path = raw;
    } else if (key === 'secure') {
      secure = true;
    } else if (key === 'httponly') {
      httpOnly = true;
    } else if (key === 'samesite') {
      sameSite = raw.toLowerCase();
    } else if (key === 'max-age') {
      const seconds = Number(raw);
      if (Number.isFinite(seconds)) maxAge = seconds;
    } else if (key === 'expires') {
      const time = Date.parse(raw);
      if (!Number.isNaN(time)) expires = time;
    }
  }

  if (maxAge !== null) expires = Date.now() + maxAge * 1000;
  if (name.startsWith('__Host-') && (!secure || !hostOnly || path !== '/')) return null;
  if (name.startsWith('__Secure-') && !secure) return null;

  const id = `${domain}/${name}`;
  if ((maxAge !== null && maxAge <= 0) || (expires && expires <= Date.now())) {
    return { remove: true, id, alternate: `${alternateDomain(domain)}/${name}` };
  }
  return {
    id,
    domain,
    name,
    value,
    path,
    expires: expires ? new Date(expires).toISOString() : null,
    secure,
    httpOnly,
    sameSite,
  };
}

/** Persist `Set-Cookie` headers for a target URL (used by browser workers). */
export async function storeSetCookies(url, headers) {
  let target;
  try {
    target = new URL(String(url ?? ''));
  } catch {
    return 0;
  }
  const host = normalizeHost(target.hostname);
  if (!host || privateHost(host)) return 0;
  const list = Array.isArray(headers) ? headers : headers ? [headers] : [];
  if (!list.length) return 0;

  return mutate('browser-cookies', async () => {
    const now = new Date().toISOString();
    let changed = 0;
    for (const header of list.slice(0, 80)) {
      const parsed = parseSetCookie(header, host, target.pathname || '/');
      if (!parsed) continue;
      if (parsed.remove) {
        await dbDelete(STORES.documents, docKey('cookies', parsed.id)).catch(() => undefined);
        await dbDelete(STORES.documents, docKey('cookies', parsed.alternate)).catch(() => undefined);
        changed += 1;
        continue;
      }
      const existing = (await listCollection('cookies')).find(row => row.id === parsed.id);
      await saveDoc('cookies', parsed.id, {
        ...existing,
        ...parsed,
        source: existing?.source ?? 'browser',
        createdAt: existing?.createdAt ?? now,
        lastAccess: now,
        updatedAt: now,
      });
      changed += 1;
    }
    return changed;
  });
}

/** Cookie header a same-origin/browser worker would send to `url`. */
export async function cookieHeaderFor(url) {
  let target;
  try {
    target = new URL(String(url ?? ''));
  } catch {
    return '';
  }
  const host = normalizeHost(target.hostname);
  if (!host) return '';
  const domains = new Set(cookieDomains(host));
  const secure = target.protocol === 'https:';
  const rows = (await listCollection('cookies'))
    .filter(row => domains.has(String(row.domain ?? '')) && liveCookie(row))
    .filter(row => COOKIE_NAME.test(String(row.name ?? '')) && (!row.secure || secure))
    .filter(row => pathMatches(target.pathname || '/', row.path))
    .sort((left, right) => {
      const order = (right.path?.length ?? 1) - (left.path?.length ?? 1);
      if (order) return order;
      const hostOnly = row => (String(row.domain ?? '').replace(/^\./, '') === host ? 1 : 0);
      return hostOnly(right) - hostOnly(left) || String(left.name).localeCompare(String(right.name));
    });

  let header = '';
  const seen = new Set();
  for (const row of rows) {
    const key = `${row.name}\u0000${row.path ?? '/'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pair = `${row.name}=${String(row.value ?? '').replace(/[\r\n;]/g, '')}`;
    if (header.length + pair.length + 2 > MAX_COOKIE_BYTES) break;
    header += header ? `; ${pair}` : pair;
  }
  return header;
}

export async function cookieCount(host) {
  const name = normalizeHost(host);
  if (!name) return 0;
  const domains = new Set(cookieDomains(name));
  const now = Date.now();
  return (await listCollection('cookies')).filter(
    row => domains.has(String(row.domain ?? '')) && liveCookie(row, now),
  ).length;
}

/** Delete every cookie that applies to `host`; returns the removed count. */
export async function clearCookies(host) {
  const name = normalizeHost(host);
  if (!name) fail('A site is required', 400);
  const domains = new Set(cookieDomains(name));
  return mutate('browser-cookies', async () => {
    const rows = (await listCollection('cookies')).filter(row => domains.has(String(row.domain ?? '')));
    for (const row of rows) {
      await dbDelete(STORES.documents, docKey('cookies', row.id)).catch(() => undefined);
    }
    return rows.length;
  });
}

/* ----------------------------------------------------------------- logins */

/** Saved passwords that apply to `host`, without their values. */
export async function loginsForHost(host) {
  const name = normalizeHost(host);
  if (!name) return [];
  const domains = new Set(loginDomains(name));
  const rows = (await listCollection('secrets'))
    .filter(row => row.type === 'password' && domains.has(String(row.domain ?? '')))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, MAX_LOGINS);
  return rows.map(row => ({
    id: String(row.id),
    domain: String(row.domain ?? ''),
    username: String(row.username ?? ''),
    updated: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  }));
}

/** Upsert a login captured from a page or the vault UI. */
export async function saveLogin({ url, username = '', password = '' } = {}) {
  let target;
  try {
    target = new URL(String(url ?? ''));
  } catch {
    fail('A valid page address is required', 400);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    fail('Only web logins can be saved', 400);
  }
  const host = normalizeHost(target.hostname);
  if (!host) fail('A valid page address is required', 400);
  if (privateHost(host)) fail('Local addresses are not stored', 403);

  const secret = String(password ?? '');
  if (!secret) fail('A password is required', 400);
  const user = String(username ?? '').trim().slice(0, 200);
  const now = new Date().toISOString();

  return mutate('browser-logins', async () => {
    const secrets = await listCollection('secrets');
    let id = user ? `${host}/${user}` : host;
    let domain = host;
    if (user) {
      const existing = secrets.find(
        row =>
          row.type === 'password' &&
          String(row.username ?? '') === user &&
          loginDomains(host).includes(String(row.domain ?? '')),
      );
      if (existing) {
        id = String(existing.id);
        domain = String(existing.domain ?? host);
      }
    }
    const previous = secrets.find(row => String(row.id) === id);
    const created = !previous;
    const doc = {
      ...(previous ?? {}),
      id,
      type: 'password',
      title: previous?.title || domain,
      domain,
      username: user,
      value: secret,
      secret,
      updatedAt: now,
      createdAt: previous?.createdAt ?? now,
      meta: previous?.meta ?? { source: 'browser' },
    };
    await saveDoc('secrets', id, doc);
    return { id, domain, username: user, updated: now, created };
  });
}

export async function removeLogin(id) {
  const value = String(id ?? '');
  if (!value) return false;
  return mutate('browser-logins', async () => {
    const rows = await listCollection('secrets');
    const row = rows.find(item => String(item.id) === value && item.type === 'password');
    if (!row) return false;
    await dbDelete(STORES.documents, docKey('secrets', row.id));
    return true;
  });
}

/** Kinds and counts for the start-page card. */
export async function browserTotals() {
  const [secrets, cookies] = await Promise.all([listCollection('secrets'), listCollection('cookies')]);
  const now = Date.now();
  return {
    logins: secrets.filter(row => row.type === 'password').length,
    cookies: cookies.filter(row => liveCookie(row, now)).length,
  };
}

/** Combined `/api/browser/logins` response. */
export async function browserLoginSnapshot(host) {
  const name = normalizeHost(host);
  const [logins, cookies, totals] = await Promise.all([
    loginsForHost(name),
    cookieCount(name),
    browserTotals(),
  ]);
  return { host: name, logins, cookies, totals };
}
