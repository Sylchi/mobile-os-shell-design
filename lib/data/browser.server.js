import { isIP } from 'node:net';
import { getDataDb } from '../mongo.server.js';
import { assertPublicHost, isPrivateAddress } from '../../server/net-guard.mjs';

/**
 * MongoDB-backed state for the in-shell Browser.
 *
 * The proxy used to be stateless: it dropped `Set-Cookie` and never sent a
 * `Cookie` header, so logging in through a framed page was impossible. The
 * shell already imports the host browser's passwords (`db.secrets`) and
 * decrypted cookies (`db.cookies`), so the proxy now reads and writes those
 * same collections:
 *
 *   - `db.cookies`   one document per `domain/name`, used for Cookie headers
 *                     and updated from every `Set-Cookie` the proxy sees.
 *   - `db.secrets`   `type: "password"` rows for autofill and for logins the
 *                     bridge captures when a page submits a password form.
 *
 * Everything stays on this machine. The browser never receives the raw cookie
 * jar; it can only read counts and ask the shell to fill a specific login.
 */

const MAX_COOKIE_BYTES = 8 * 1024;
const MAX_COOKIE_VALUE = 8 * 1024;
const MAX_SET_COOKIE = 80;
const MAX_LOGINS = 30;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Lower-case a URL hostname without IPv6 brackets or a trailing dot. */
export function normalizeHost(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

// A compact stand-in for the Public Suffix List: enough to keep a lookup from
// treating `co.uk`, `com.au` or `github.io` as a site someone can log in to.
const MULTI_LABEL_SUFFIXES = new Set([
  'ac.jp', 'ac.uk', 'appspot.com', 'cloudfront.net', 'co.id', 'co.in', 'co.jp', 'co.kr',
  'co.nz', 'co.uk', 'co.za', 'com.ar', 'com.au', 'com.br', 'com.eg', 'com.hk', 'com.mx',
  'com.my', 'com.ph', 'com.pk', 'com.pl', 'com.ru', 'com.sa', 'com.sg', 'com.tr', 'com.tw',
  'com.ua', 'edu.au', 'github.io', 'go.jp', 'gov.au', 'gov.br', 'gov.uk', 'gov.za',
  'govt.nz', 'herokuapp.com', 'id.au', 'ltd.uk', 'me.uk', 'ne.jp', 'net.au', 'net.br',
  'net.in', 'net.nz', 'net.uk', 'netlify.app', 'or.id', 'or.jp', 'or.kr', 'org.au', 'org.br',
  'org.in', 'org.uk', 'org.za', 'pages.dev', 'plc.uk', 'vercel.app',
]);

/** Host plus every parent domain a cookie or login can belong to. */
function domainChain(host) {
  if (isIP(host)) return [host];
  const labels = host.split('.').filter(Boolean);
  const suffixes = labels
    .map((_, index) => labels.slice(index).join('.'))
    .filter(suffix => (suffix === host || suffix.includes('.')) && !MULTI_LABEL_SUFFIXES.has(suffix));
  return suffixes.length ? suffixes : [host];
}

/** Domains to query in `db.cookies`: host-only plus dotted parents. */
function cookieDomains(host) {
  const chain = domainChain(host);
  return [chain[0], `.${chain[0]}`, ...chain.slice(1).map(name => `.${name}`)];
}

/**
 * Domains to query in `db.secrets`. Stored passwords never use a leading dot,
 * but imports are host-keyed, so include the `www` spelling of every level;
 * a login saved at `www.example.com` should also autofill at `example.com`.
 */
function loginDomains(host) {
  const names = domainChain(host).flatMap(name =>
    name.startsWith('www.') ? [name, name.slice(4)] : [name, `www.${name}`],
  );
  return [...new Set(names)];
}

function defaultPath(pathname) {
  if (!pathname || pathname[0] !== '/') return '/';
  const slash = pathname.lastIndexOf('/');
  return slash <= 0 ? '/' : pathname.slice(0, slash);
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

/** True when `host` is `domain` or a subdomain of it. */
function domainMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

function liveCookieFilter() {
  return { $or: [{ expires: null }, { expires: { $gt: new Date() } }] };
}

/**
 * A `Cookie` header for `target` from `db.cookies`, or an empty string.
 * Expired, secure-on-HTTP and out-of-path cookies are skipped.
 */
export async function cookieHeaderFor(target) {
  const host = normalizeHost(target.hostname);
  if (!host || (isIP(host) && isPrivateAddress(host))) return '';
  const db = await getDataDb();
  const rows = await db
    .collection('cookies')
    .find({ domain: { $in: cookieDomains(host) }, ...liveCookieFilter() })
    .project({ domain: 1, name: 1, value: 1, path: 1, secure: 1 })
    .toArray();
  const secure = target.protocol === 'https:';
  const requestPath = target.pathname || '/';
  const selected = rows
    .filter(cookie => {
      const domain = String(cookie.domain ?? '').replace(/^\./, '');
      return isIP(domain) || (domain.includes('.') && !MULTI_LABEL_SUFFIXES.has(domain));
    })
    .filter(cookie => COOKIE_NAME.test(cookie.name) && (!cookie.secure || secure))
    .filter(cookie => pathMatches(requestPath, cookie.path))
    .sort((left, right) => {
      const pathOrder = (right.path?.length ?? 1) - (left.path?.length ?? 1);
      if (pathOrder) return pathOrder;
      // For the same name and path, prefer the host-only cookie over a parent
      // domain's copy so a refreshed session wins over a stale imported one.
      const hostOnly = cookie =>
        String(cookie.domain ?? '').replace(/^\./, '') === host ? 1 : 0;
      return hostOnly(right) - hostOnly(left) || left.name.localeCompare(right.name);
    });

  let header = '';
  const seen = new Set();
  for (const cookie of selected) {
    const key = `${cookie.name}\u0000${cookie.path ?? '/'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const value = String(cookie.value ?? '').replace(/[\r\n;]/g, '');
    const pair = `${cookie.name}=${value}`;
    if (header.length + pair.length + 2 > MAX_COOKIE_BYTES) break;
    header += header ? `; ${pair}` : pair;
  }
  return header;
}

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
  let path = defaultPath(requestPath);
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
      // Reject public suffixes (`com`, `co.uk`) and subdomain widening on IP
      // literals; a page must not be able to mint a cookie for all of `.com`.
      if (isIP(host)) {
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
      if (!Number.isNaN(time)) expires = new Date(time);
    }
  }

  if (maxAge !== null) expires = new Date(Date.now() + maxAge * 1000);
  // A prefixed cookie has stricter rules; a site cannot loosen them through us.
  if (name.startsWith('__Host-') && (!secure || !hostOnly || path !== '/')) return null;
  if (name.startsWith('__Secure-') && !secure) return null;

  const id = `${domain}/${name}`;
  if ((maxAge !== null && maxAge <= 0) || (expires && expires.getTime() <= Date.now())) {
    return { remove: true, id, alternate: `${alternateDomain(domain)}/${name}` };
  }
  return { id, domain, name, value, path, expires, secure, httpOnly, sameSite };
}

/** Persist every `Set-Cookie` in a response; returns how many were written. */
export async function storeSetCookies(target, headers) {
  const list = Array.isArray(headers) ? headers : headers ? [headers] : [];
  if (!list.length) return 0;
  const host = normalizeHost(target.hostname);
  if (!host || (isIP(host) && isPrivateAddress(host))) return 0;

  const db = await getDataDb();
  const now = new Date();
  const requestPath = target.pathname || '/';
  const operations = [];

  for (const header of list.slice(0, MAX_SET_COOKIE)) {
    const parsed = parseSetCookie(header, host, requestPath);
    if (!parsed) continue;
    if (parsed.remove) {
      operations.push({
        deleteMany: { filter: { _id: { $in: [parsed.id, parsed.alternate] } } },
      });
      continue;
    }
    operations.push({
      updateOne: {
        filter: { _id: parsed.id },
        update: {
          $set: {
            domain: parsed.domain,
            name: parsed.name,
            value: parsed.value,
            path: parsed.path,
            expires: parsed.expires,
            secure: parsed.secure,
            httpOnly: parsed.httpOnly,
            sameSite: parsed.sameSite,
            lastAccess: now,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now, source: 'browser' },
        },
        upsert: true,
      },
    });
  }

  if (!operations.length) return 0;
  await db.collection('cookies').bulkWrite(operations, { ordered: false });
  return operations.length;
}

/** Saved passwords that apply to `host`, without their values. */
export async function loginsForHost(host) {
  const name = normalizeHost(host);
  if (!name) return [];
  const db = await getDataDb();
  const rows = await db
    .collection('secrets')
    .find(
      { type: 'password', domain: { $in: loginDomains(name) } },
      { projection: { value: 0 } },
    )
    .sort({ updatedAt: -1 })
    .limit(MAX_LOGINS)
    .toArray();
  return rows.map(row => ({
    id: String(row._id),
    domain: String(row.domain ?? ''),
    username: String(row.username ?? ''),
    updated: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : null,
  }));
}

/** Number of live cookies the browser would send to `host`. */
export async function cookieCount(host) {
  const name = normalizeHost(host);
  if (!name) return 0;
  const db = await getDataDb();
  return db
    .collection('cookies')
    .countDocuments({ domain: { $in: cookieDomains(name) }, ...liveCookieFilter() });
}

/** Kinds and counts for the start-page card. */
export async function browserTotals() {
  const db = await getDataDb();
  const [logins, cookies] = await Promise.all([
    db.collection('secrets').countDocuments({ type: 'password' }),
    db.collection('cookies').countDocuments(liveCookieFilter()),
  ]);
  return { logins, cookies };
}

/**
 * Upsert a login captured from a proxied form. The ID matches the shape the
 * host-browser importer uses (`domain/username`), so a fresh sign-in updates
 * the imported row instead of creating a duplicate.
 */
export async function saveLogin({ url, username = '', password = '' }) {
  let target;
  try {
    target = new URL(String(url ?? ''));
  } catch {
    throw Object.assign(new Error('A valid page address is required'), { status: 400 });
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw Object.assign(new Error('Only web logins can be saved'), { status: 400 });
  }

  const host = normalizeHost(target.hostname);
  if (!host) throw Object.assign(new Error('A valid page address is required'), { status: 400 });
  let blocked = isIP(host) ? isPrivateAddress(host) : false;
  if (!isIP(host)) {
    try {
      assertPublicHost(host);
    } catch {
      blocked = true;
    }
  }
  if (blocked) throw Object.assign(new Error('Local addresses are not stored'), { status: 403 });

  const secret = String(password ?? '');
  if (!secret) throw Object.assign(new Error('A password is required'), { status: 400 });
  const user = String(username ?? '').trim().slice(0, 200);
  const now = new Date();

  const db = await getDataDb();
  // Reuse an imported row for the same account on this site (including the
  // `www.` spelling) so signing in updates it instead of creating a twin.
  let id = user ? `${host}/${user}` : host;
  let domain = host;
  if (user) {
    const existing = await db.collection('secrets').findOne(
      { type: 'password', username: user, domain: { $in: loginDomains(host) } },
      { projection: { domain: 1 }, sort: { updatedAt: -1 } },
    );
    if (existing) {
      id = String(existing._id);
      domain = String(existing.domain ?? host);
    }
  }

  const result = await db.collection('secrets').updateOne(
    { _id: id },
    {
      $set: {
        domain,
        type: 'password',
        username: user,
        value: secret,
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now, meta: { source: 'browser' } },
    },
    { upsert: true },
  );
  return {
    id,
    domain,
    username: user,
    updated: now.toISOString(),
    created: result.upsertedCount > 0,
  };
}

export async function removeLogin(id) {
  const value = String(id ?? '');
  if (!value) return false;
  const db = await getDataDb();
  const result = await db.collection('secrets').deleteOne({ _id: value, type: 'password' });
  return result.deletedCount > 0;
}

/** Delete every cookie that applies to `host`; returns the removed count. */
export async function clearCookies(host) {
  const name = normalizeHost(host);
  if (!name) throw Object.assign(new Error('A site is required'), { status: 400 });
  const db = await getDataDb();
  const result = await db
    .collection('cookies')
    .deleteMany({ domain: { $in: cookieDomains(name) } });
  return result.deletedCount;
}
