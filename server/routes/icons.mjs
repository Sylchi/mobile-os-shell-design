import { createHash } from 'node:crypto';
import { sendJson, wantMethod} from '../http.mjs';
import { getDb } from '../../lib/mongo.server.js';

/**
 * Icons live in `db.icons`, one document per glyph (outline and filled).
 *
 *   GET /api/icons.svg                 pinned subset used by the shell
 *   GET /api/icons.svg?names=a,b,c     exact subset (max 300)
 *   GET /api/icons/:id.svg             standalone glyph
 *   GET /api/icons.json?q=phone        searchable catalog
 *
 * The default sprite is the shell's pinned set plus a small required-glyph
 * list, not the whole catalog: all ~7k glyphs would be a multi-megabyte
 * document. Any glyph can be pinned with
 * `db.icons.updateOne({ _id }, { $set: { pinned: true } })`.
 */

const COLLECTION = 'icons';
const CACHE_MS = 60_000;
const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_NAMES = 300;
// Shell glyphs that must be present even when the catalog has not been pinned
// yet. Keeping them here avoids a blank launcher tile on a fresh install.
const SHELL_ICONS = ['terminal'];

const spriteCache = new Map();

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function symbolMarkup(doc) {
  if (!SAFE_ID.test(String(doc._id))) return '';
  const attrs = Object.entries(doc.attrs ?? {})
    .filter(([name, value]) => /^[a-zA-Z:-]+$/.test(name) && value != null)
    .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
    .join('');
  const viewBox = escapeAttr(doc.viewBox ?? '0 0 24 24');
  const source = doc.source ? `<!-- tabler:${escapeAttr(doc.source)} -->` : '';
  return `${source}<symbol id="${doc._id}" viewBox="${viewBox}"${attrs}>${doc.body ?? ''}</symbol>`;
}

function wrap(symbols) {
  const body = `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join('\n')}\n</svg>\n`;
  return { body, count: symbols.length, etag: `"${createHash('sha1').update(body).digest('base64url')}"` };
}

async function pinnedSprite() {
  const cached = spriteCache.get('pinned');
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;

  const db = await getDb();
  const docs = await db
    .collection(COLLECTION)
    .find(
      { $or: [{ pinned: true }, { _id: { $in: SHELL_ICONS } }] },
      { projection: { body: 1, attrs: 1, viewBox: 1, source: 1 } },
    )
    .sort({ _id: 1 })
    .toArray();

  const value = wrap(docs.map(symbolMarkup).filter(Boolean));
  spriteCache.set('pinned', { at: Date.now(), value });
  return value;
}

async function namedSprite(names) {
  const db = await getDb();
  const docs = await db
    .collection(COLLECTION)
    .find(
      { _id: { $in: names } },
      { projection: { body: 1, attrs: 1, viewBox: 1, source: 1 } },
    )
    .toArray();

  const byId = new Map(docs.map(doc => [doc._id, doc]));
  return wrap(names.map(name => byId.get(name)).filter(Boolean).map(symbolMarkup).filter(Boolean));
}

function sendSvg(req, res, sprite, cacheControl) {
  const headers = {
    ETag: sprite.etag,
    'Cache-Control': cacheControl,
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'X-Icon-Count': String(sprite.count),
  };

  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(tag => tag.trim() === sprite.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  headers['Content-Length'] = Buffer.byteLength(sprite.body);
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : sprite.body);
}

export async function handleIconSprite(req, res, url) {
  if (!wantMethod(req, res, 'GET', 'HEAD')) return;

  const raw = url.searchParams.get('names');
  const names = raw
    ? [...new Set(raw.split(',').map(name => name.trim()).filter(name => SAFE_ID.test(name)))].slice(
        0,
        MAX_NAMES,
      )
    : [];

  if (raw && names.length === 0) {
    sendJson(res, 400, { error: 'No valid icon names' });
    return;
  }

  try {
    if (names.length > 0) {
      const sprite = await namedSprite(names);
      if (sprite.count === 0) {
        sendJson(res, 404, { error: 'No matching icons' });
        return;
      }
      sendSvg(req, res, sprite, 'public, max-age=300');
      return;
    }

    sendSvg(req, res, await pinnedSprite(), 'public, max-age=300');
  } catch {
    sendJson(res, 503, { error: 'The icon catalog is unreachable' });
  }
}

export async function handleIconFile(req, res, id) {
  if (!wantMethod(req, res, 'GET', 'HEAD')) return;
  if (!SAFE_ID.test(id)) {
    sendJson(res, 400, { error: 'Invalid icon name' });
    return;
  }

  try {
    const db = await getDb();
    const doc = await db.collection(COLLECTION).findOne({ _id: id });
    if (!doc) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const attrs = Object.entries(doc.attrs ?? {})
      .filter(([name, value]) => /^[a-zA-Z:-]+$/.test(name) && value != null)
      .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
      .join('');
    const body = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escapeAttr(doc.viewBox ?? '0 0 24 24')}"${attrs}>${doc.body ?? ''}</svg>\n`;
    sendSvg(
      req,
      res,
      {
        body,
        count: 1,
        etag: `"${createHash('sha1').update(body).digest('base64url')}"`,
      },
      'public, max-age=3600',
    );
  } catch {
    sendJson(res, 503, { error: 'The icon catalog is unreachable' });
  }
}

export async function handleIconList(req, res, url) {
  if (!wantMethod(req, res, 'GET')) return;

  const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit')) || 200));
  const query = {};
  const q = url.searchParams.get('q')?.trim();
  const variant = url.searchParams.get('variant');
  if (q) query._id = new RegExp(escapeRegex(q), 'i');
  if (variant === 'outline' || variant === 'filled') query.variant = variant;
  if (url.searchParams.get('pinned') === '1') query.pinned = true;

  try {
    const db = await getDb();
    const collection = db.collection(COLLECTION);
    const [total, docs] = await Promise.all([
      collection.countDocuments(query),
      collection
        .find(query, { projection: { name: 1, variant: 1, pinned: 1 } })
        .sort({ _id: 1 })
        .limit(limit)
        .toArray(),
    ]);

    sendJson(res, 200, {
      total,
      returned: docs.length,
      icons: docs.map(doc => ({
        id: doc._id,
        name: doc.name,
        variant: doc.variant,
        pinned: Boolean(doc.pinned),
      })),
    });
  } catch {
    sendJson(res, 503, { error: 'The icon catalog is unreachable' });
  }
}
