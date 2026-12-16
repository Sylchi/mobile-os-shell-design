import { ObjectId } from '../mongo.server.js';
import * as std from 'qjs:std';
import { mkdirp, path, readBinaryFile } from '../quickjs.manifest.js';
const join = path.join;
const extname = (p) => { const b = String(p||''); const i=b.lastIndexOf('.'); return i<0?'':b.slice(i); };
async function mkdir(dir){ mkdirp(dir); }
async function readFile(file){ return readBinaryFile(file); }
async function writeFile(file, data){
  mkdirp(path.dirname(file));
  const f = std.open(file, 'wb'); if(!f) throw new Error(`Cannot write ${file}`);
  try { const u = data instanceof Uint8Array ? data : (typeof data==='string'?new TextEncoder().encode(data):new Uint8Array(data)); f.write(u.buffer,u.byteOffset,u.byteLength); } finally { f.close(); }
}
import { getDataDb } from '../mongo.server.js';
import {
  asText,
  cleanPreview,
  decodeCursor,
  encodeCursor,
  iso,
  keysetAfter,
  normalizeSpace,
  parseDate,
  searchRegExp,
} from './shared.server.js';
import { listThreads } from './inbox.server.js';
import { listContacts } from './people.server.js';
import { isTextMime, readDriveBlobText } from '../drive-blobs.server.js';

/** Photos, Drive files, Wikipedia and standards documents. */

/** Lazily-populated disk cache for generated photo previews. */
const PHOTO_CACHE_DIR = (std.getenv('ORBIT_PHOTO_CACHE')) || '/data/orbit-media/thumbs';

/** File MIME types for locally archived media. */
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.3gp': 'video/3gpp',
};

/** Guess a content type from a file extension. */
function mimeForPath(file) {
  return MIME_BY_EXT[extname(String(file || '')).toLowerCase()] || 'application/octet-stream';
}

/** Rewrite a Google Photos thumbnail URL to a different size token. */
function resizePhoto(url, size) {
  if (!url) return null;
  const token = size === 'full' ? 'w1600-h1600-no' : 'w400-h400-no';
  return url.replace(/=w\d+-h\d+-no([?&]|$)/, `=${token}$1`);
}

/** Build a Cookie header from the legacy stored Photos browser session. */
async function photoCookieHeader(db) {
  const row = await db.collection('secrets').findOne({ _id: 'google_photos_cdp_cookies' });
  const cookies = row?.value?.cookies;
  if (!Array.isArray(cookies)) return '';
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

/**
 * Serve a locally archived image as-is.
 *
 * The browser decodes and scales images natively (`<img>` / `<video>`), so
 * there is no server-side resize step and no ffmpeg dependency. Videos have
 * no still frame here; the client renders them with a native `<video>` and
 * this function returns null so a remote poster can be used when available.
 */
async function localPhotoThumb(localPath) {
  const mimeType = mimeForPath(localPath);
  if (!mimeType.startsWith('image/')) return null;
  const body = await readFile(localPath);
  return { body, contentType: mimeType };
}

/**
 * Fetch a Photos thumbnail through the session captured by the scrapers.
 * Cached on disk so the grid does not hit Google for every render.
 * @param {string} id - `google_items` ObjectId.
 * @param {"thumb"|"full"} [size]
 * @returns {Promise<{body: Buffer, contentType: string}|null>}
 */
export async function getPhotoThumb(id, size = 'thumb') {
  let objectId;
  try {
    objectId = new ObjectId(id);
  } catch {
    return null;
  }
  const db = await getDataDb();
  const row = await db.collection('google_items').findOne(
    { _id: objectId, service: 'photos' },
    { projection: { externalId: 1, type: 1, thumbUrl: 1, fullUrl: 1, localPath: 1 } }
  );
  if (!row) return null;

  const localPath = asText(row.localPath);
  if (localPath) {
    try {
      const local = await localPhotoThumb(localPath);
      if (local) return local;
    } catch {
      // Fall back to the remote preview if the local file cannot be read.
    }
  }

  const source = size === 'full'
    ? asText(row.fullUrl ?? row.thumbUrl, 4000)
    : asText(row.thumbUrl ?? row.fullUrl, 4000);
  const url = resizePhoto(source, size);
  if (!url) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)(googleusercontent\.com|usercontent\.google\.com)$/i.test(parsed.hostname)) return null;

  const key = `${String(row.externalId || objectId).replace(/[^a-zA-Z0-9_-]/g, '_')}-${size}.jpg`;
  const cachePath = join(PHOTO_CACHE_DIR, key);
  try {
    const cached = await readFile(cachePath);
    if (cached.length) return { body: cached, contentType: 'image/jpeg' };
  } catch {
    // Not cached yet.
  }

  const cookie = await photoCookieHeader(db);
  let body = null;
  let contentType = 'image/jpeg';
  try {
    const response = await fetch(url, {
      headers: {
        ...(cookie ? { cookie } : {}),
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/159 Safari/537.36',
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (response.ok) {
      body = Buffer.from(await response.arrayBuffer());
      contentType = response.headers.get('content-type') || contentType;
    }
  } catch {
    // Fall through to the browser session below.
  }

  if (!body?.length) return null;
  try {
    await mkdir(PHOTO_CACHE_DIR, { recursive: true });
    await writeFile(cachePath, body);
  } catch {
    // Serving without a disk cache is fine.
  }
  return { body, contentType };
}

const PHOTO_PROJECTION = {
  title: 1,
  type: 1,
  mimeType: 1,
  width: 1,
  height: 1,
  sizeBytes: 1,
  capturedAt: 1,
  favorite: 1,
  locked: 1,
  durationSeconds: 1,
  localPath: 1,
  localBytes: 1,
  thumbUrl: 1,
  fullUrl: 1,
  label: 1,
  renderable: 1,
};

const PHOTO_SORTS = {
  newest: { field: 'capturedAt', dir: -1 },
  oldest: { field: 'capturedAt', dir: 1 },
  name: { field: 'title', dir: 1 },
  'name-desc': { field: 'title', dir: -1 },
};

function photoFilter({ q = '', favorites = false, kind = '' } = {}) {
  const clauses = [{ service: 'photos' }, { renderable: true }];
  if (favorites) clauses.push({ favorite: true });
  if (kind === 'photo' || kind === 'video') clauses.push({ type: kind });
  const rx = searchRegExp(q);
  if (rx) clauses.push({ $or: [{ title: rx }, { label: rx }] });
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}

function photoRow(row) {
  const local = asText(row.localPath);
  const id = String(row._id);
  const remote = asText(row.thumbUrl, 2000);
  const type = asText(row.type, 20) || 'photo';
  const isVideo = type === 'video';
  const media = local ? `/api/media/photo/${encodeURIComponent(id)}` : null;
  const thumbEndpoint = `/api/media/photo-thumb/${encodeURIComponent(id)}?size=thumb`;
  const fullEndpoint = `/api/media/photo-thumb/${encodeURIComponent(id)}?size=full`;
  return {
    id,
    title: asText(row.title, 200) || 'Untitled',
    type,
    mimeType: asText(row.mimeType, 80),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
    sizeBytes: Number(row.sizeBytes ?? 0),
    localBytes: Number(row.localBytes ?? 0) || null,
    capturedAt: iso(row.capturedAt),
    favorite: Boolean(row.favorite),
    locked: Boolean(row.locked),
    durationSeconds: row.durationSeconds ?? null,
    hasLocal: Boolean(local),
    src: media,
    // A local image is its own thumbnail: the browser scales the original.
    // Local videos are rendered by a native <video> element, so they do not
    // need a poster endpoint (which would otherwise pull from Google).
    thumb: isVideo
      ? (local ? null : (remote ? thumbEndpoint : null))
      : (media ?? (remote ? thumbEndpoint : null)),
    full: isVideo
      ? (local ? null : (remote ? fullEndpoint : null))
      : (media ?? (remote ? fullEndpoint : null)),
  };
}

/** Number of rows in a paged query; cached briefly because it changes rarely. */
const photoCountCache = new Map();

/** Drop cached photo totals after a photo write. */
export function invalidatePhotoCountCache() {
  photoCountCache.clear();
}

async function photoCount(db, filter, key) {
  const cached = photoCountCache.get(key);
  if (cached && Date.now() - cached.at < 15_000) return cached.value;
  const value = await db.collection('google_items').countDocuments(filter).catch(() => 0);
  photoCountCache.set(key, { at: Date.now(), value });
  if (photoCountCache.size > 40) photoCountCache.delete(photoCountCache.keys().next().value);
  return value;
}

function objectIdCursor(value) {
  try {
    return new ObjectId(value);
  } catch {
    return null;
  }
}

/**
 * Photos page. Sorted by capture time or title and resumed with a keyset
 * cursor, so scrolling reaches every archived item instead of a fixed first N.
 */
export async function listPhotosPage({
  limit = 120,
  q = '',
  cursor = '',
  favorites = false,
  kind = '',
  sort = 'newest',
} = {}) {
  const db = await getDataDb();
  const mode = PHOTO_SORTS[sort] ?? PHOTO_SORTS.newest;
  const activeSort = PHOTO_SORTS[sort] ? sort : 'newest';
  const base = photoFilter({ q, favorites, kind });
  const size = Math.max(1, Math.min(400, Math.trunc(limit) || 120));
  const decoded = decodeCursor(cursor);
  // A cursor from another sort would otherwise resume at the wrong place.
  const active = decoded?.s === activeSort ? decoded : null;
  const clauses = [base];
  const oid = active?.id ? objectIdCursor(active.id) : null;
  if (active && oid) {
    const value = mode.field === 'capturedAt' ? parseDate(active.v) : active.v;
    if (value !== null) clauses.push(keysetAfter(mode.field, mode.dir, value, oid));
  }
  const rows = await db
    .collection('google_items')
    .find({ $and: clauses }, { projection: PHOTO_PROJECTION })
    .sort({ [mode.field]: mode.dir, _id: mode.dir })
    .limit(size + 1)
    .toArray()
    .catch(() => []);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  const total = await photoCount(
    db,
    base,
    JSON.stringify({
      q: normalizeSpace(q).toLowerCase(),
      favorites: Boolean(favorites),
      kind: kind === 'photo' || kind === 'video' ? kind : '',
    }),
  );
  return {
    photos: page.map(photoRow),
    total,
    hasMore,
    nextCursor: hasMore && last
      ? encodeCursor({
        s: activeSort,
        v: mode.field === 'capturedAt' ? iso(last.capturedAt) ?? '' : last.title ?? '',
        id: String(last._id),
      })
      : '',
  };
}

/** Backwards-compatible array helper used by the dashboard and assistant. */
export async function listPhotos({ limit = 80, q = '' } = {}) {
  return (await listPhotosPage({ limit, q })).photos;
}

export async function getPhotoFile(id) {
  const db = await getDataDb();
  let _id;
  try {
    _id = new ObjectId(id);
  } catch {
    return null;
  }
  const row = await db.collection('google_items').findOne(
    { _id, service: 'photos' },
    { projection: { localPath: 1, localMime: 1, mimeType: 1 } },
  );
  const localPath = asText(row?.localPath);
  if (!localPath) return null;
  return {
    path: localPath,
    mimeType: asText(row?.localMime, 80) || asText(row?.mimeType, 80) || mimeForPath(localPath),
  };
}

/**
 * Resolve a locally stored avatar by its normalized contact-name key.
 * @param {string} key - `facebook_avatars._id`.
 * @returns {Promise<{path: string, mimeType: string}|null>}
 */
export async function getAvatarFile(key) {
  const id = String(key || '').trim().toLowerCase();
  if (!id) return null;
  const db = await getDataDb();
  const row = await db
    .collection('facebook_avatars')
    .findOne({ _id: id }, { projection: { localPath: 1 } })
    .catch(() => null);
  const localPath = asText(row?.localPath);
  if (!localPath) return null;
  return { path: localPath, mimeType: mimeForPath(localPath) };
}

/** Serve a locally archived Messenger attachment. */
export async function getMessageAttachment(id, index) {
  const db = await getDataDb();
  const row = await db
    .collection('facebook_messages')
    .findOne({ _id: String(id) }, { projection: { attachments: 1 } })
    .catch(() => null);
  const attachment = Array.isArray(row?.attachments) ? row.attachments[Number(index)] : null;
  const localPath = asText(attachment?.localPath);
  if (!localPath) return null;
  return {
    path: localPath,
    mimeType: asText(attachment?.mimeType, 120) || mimeForPath(localPath),
  };
}

const FILE_PROJECTION = {
  title: 1,
  createdAt: 1,
  updatedAt: 1,
  mimeType: 1,
  sizeBytes: 1,
  webViewLink: 1,
  contentHash: 1,
  contentPath: 1,
  contentMime: 1,
  contentBytes: 1,
  contentError: 1,
};

function fileRow(row) {
  const contentMime = asText(row.contentMime, 160);
  return {
    id: String(row._id),
    title: asText(row.title, 240) || 'Untitled',
    mimeType: asText(row.mimeType, 120),
    size: Number(row.contentBytes || row.sizeBytes || 0),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    link: asText(row.webViewLink, 500),
    source: 'drive',
    stored: Boolean(row.contentPath || row.contentHash),
    contentMime,
    editable: isTextMime(contentMime),
    contentError: asText(row.contentError, 500) || null,
  };
}

/**
 * Resolve a Drive item to a locally stored copy for preview, download or
 * import into the editor. Returns `stored: false` when only the index exists.
 * @param {string} id - `google_items` ObjectId.
 * @returns {Promise<Object|null>}
 */
export async function getDriveFile(id) {
  let objectId;
  try {
    objectId = new ObjectId(id);
  } catch {
    return null;
  }
  const db = await getDataDb();
  const row = await db.collection('google_items').findOne(
    { _id: objectId, service: 'drive' },
    {
      projection: {
        title: 1,
        mimeType: 1,
        sizeBytes: 1,
        webViewLink: 1,
        body: 1,
        contentHash: 1,
        contentPath: 1,
        contentMime: 1,
        contentBytes: 1,
        contentError: 1,
      },
    },
  );
  if (!row) return null;
  const contentMime =
    asText(row.contentMime, 160) || asText(row.mimeType, 160) || 'application/octet-stream';
  const stored = Boolean(row.contentPath || row.contentHash);
  let text = '';
  if (isTextMime(contentMime)) {
    if (row.contentPath || row.contentHash) {
      try {
        text = await readDriveBlobText(row.contentPath || row.contentHash, 512 * 1024);
      } catch {
        text = '';
      }
    }
    if (!text) text = asText(row.body);
  }
  return {
    id: String(row._id),
    title: asText(row.title, 240) || 'Untitled',
    mimeType: asText(row.mimeType, 160),
    contentMime,
    size: Number(row.contentBytes || row.sizeBytes || 0),
    stored,
    path: asText(row.contentPath, 1000) || null,
    text,
    link: asText(row.webViewLink, 500),
    contentError: asText(row.contentError, 500) || null,
  };
}

const FILE_SORTS = {
  recent: { field: 'updatedAt', dir: -1 },
  oldest: { field: 'updatedAt', dir: 1 },
  name: { field: 'title', dir: 1 },
  'name-desc': { field: 'title', dir: -1 },
};

function fileKindFilter(kind) {
  if (kind === 'images') return { mimeType: /^image\//i };
  if (kind === 'pdf') return { mimeType: /pdf/i };
  if (kind === 'documents') return { mimeType: /(document|word|text|markdown|json|csv)/i };
  if (kind === 'sheets') return { mimeType: /(spreadsheet|excel|csv)/i };
  if (kind === 'folders') return { mimeType: 'application/vnd.google-apps.folder' };
  return null;
}

export async function listFilesPage({
  q = '',
  limit = 120,
  cursor = '',
  kind = '',
  sort = 'recent',
} = {}) {
  const db = await getDataDb();
  const mode = FILE_SORTS[sort] ?? FILE_SORTS.recent;
  const activeSort = FILE_SORTS[sort] ? sort : 'recent';
  const rx = searchRegExp(q);
  const baseClauses = [{ service: 'drive' }];
  if (rx) baseClauses.push({ $or: [{ title: rx }, { mimeType: rx }] });
  const kindFilter = fileKindFilter(kind);
  if (kindFilter) baseClauses.push(kindFilter);
  const base = baseClauses.length === 1 ? baseClauses[0] : { $and: baseClauses };
  const clauses = [...baseClauses];
  const decoded = decodeCursor(cursor);
  const active = decoded?.s === activeSort ? decoded : null;
  const oid = active?.id ? objectIdCursor(active.id) : null;
  if (active && oid) {
    const value = mode.field === 'updatedAt' ? parseDate(active.v) : active.v;
    if (value !== null) clauses.push(keysetAfter(mode.field, mode.dir, value, oid));
  }
  const size = Math.max(1, Math.min(400, Math.trunc(limit) || 120));
  const filter = clauses.length === 1 ? clauses[0] : { $and: clauses };
  const rows = await db
    .collection('google_items')
    .find(filter, { projection: FILE_PROJECTION })
    .sort({ [mode.field]: mode.dir, _id: mode.dir })
    .limit(size + 1)
    .toArray()
    .catch(() => []);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  const total = await db.collection('google_items').countDocuments(base).catch(() => 0);
  return {
    files: page.map(fileRow),
    total,
    hasMore,
    nextCursor: hasMore && last
      ? encodeCursor({
        s: activeSort,
        v: mode.field === 'updatedAt' ? iso(last.updatedAt) ?? '' : last.title ?? '',
        id: String(last._id),
      })
      : '',
  };
}

/** Backwards-compatible array helper. */
export async function listFiles({ q = '', limit = 80 } = {}) {
  return (await listFilesPage({ q, limit })).files;
}

export function stripWiki(text) {
  let value = asText(text);
  if (!value) return '';
  value = value.replace(/<!--[\s\S]*?-->/g, '');
  value = value.replace(/<ref[^>]*\/>/gi, '');
  value = value.replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  // Remove nested templates from the inside out.
  for (let i = 0; i < 12; i += 1) {
    const next = value.replace(/\{\{[^{}]*\}\}/g, '');
    if (next === value) break;
    value = next;
  }
  value = value.replace(/\{\|[\s\S]*?\|\}/g, '');
  value = value.replace(/\[\[(?:File|Image|Media):[^\]]*\]\]/gi, '');
  value = value.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');
  value = value.replace(/\[\[([^\]]+)\]\]/g, '$1');
  value = value.replace(/\[(?:https?:)?\/\/[^\s\]]+\s+([^\]]+)\]/g, '$1');
  value = value.replace(/\[(?:https?:)?\/\/[^\s\]]+\]/g, '');
  value = value.replace(/^={2,6}\s*(.*?)\s*={2,6}\s*$/gm, '\n\n$1\n');
  value = value.replace(/'''?/g, '');
  value = value.replace(/<[^>]+>/g, '');
  value = value.replace(/__[A-Z]+__/g, '');
  value = value.replace(/^[#*:;]+\s*/gm, '');
  value = value.replace(/\n{3,}/g, '\n\n');
  return value.trim();
}

export async function getWikiArticle({ id = '', title = '', max = 60000 } = {}) {
  const db = await getDataDb();
  let row = null;
  if (id) {
    const numeric = Number(id);
    row = await db.collection('wiki_articles').findOne(Number.isFinite(numeric) ? { _id: numeric } : { title: asText(id, 300) });
  } else if (title) {
    const candidates = [title, title.toLowerCase(), title.toUpperCase(), title.replace(/\b\w/g, c => c.toUpperCase())];
    for (const candidate of candidates) {
      row = await db.collection('wiki_articles').findOne({ title: candidate, namespace: 0 }).catch(() => null);
      if (row) break;
    }
  }
  if (!row) return null;
  const redirect = asText(row.text).match(/^\s*#REDIRECT\s*\[\[([^\]]+)\]\]/i);
  if (redirect) {
    const target = await db.collection('wiki_articles').findOne({ title: redirect[1], namespace: 0 }).catch(() => null);
    if (target) row = target;
  }
  return {
    id: String(row._id),
    title: row.title,
    text: stripWiki(row.text).slice(0, max),
    chars: asText(row.text).length,
    updated: row.updatedAt ?? row.timestamp ?? null,
    source: 'wikipedia',
  };
}

export async function searchWiki(q, limit = 8) {
  const needle = normalizeSpace(q);
  if (!needle) return [];
  const db = await getDataDb();
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const candidates = [needle, needle.replace(/\b\w/g, c => c.toUpperCase()), needle.toLowerCase(), needle.toUpperCase()];
  const exact = [];
  for (const candidate of candidates) {
    const row = await db.collection('wiki_articles').findOne(
      { title: candidate, namespace: 0 },
      { projection: { title: 1, text: 1 } },
    ).catch(() => null);
    if (row && !exact.some(item => String(item.id) === String(row._id))) {
      exact.push({ id: String(row._id), title: row.title, snippet: cleanPreview(stripWiki(row.text), 240), source: 'wikipedia' });
    }
  }
  if (exact.length >= limit) return exact.slice(0, limit);
  const merged = [...exact];
  // Anchored, case-sensitive regexes can use the title index. Keep them to a
  // couple of common capitalisations instead of a full collection scan.
  const prefixes = [...new Set([needle, needle.replace(/\b\w/g, c => c.toUpperCase())])];
  for (const prefix of prefixes) {
    if (merged.length >= limit) break;
    const rows = await db.collection('wiki_articles')
      .find(
        { title: new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), namespace: 0 },
        { projection: { title: 1, text: 1 } },
      )
      .limit(limit * 2)
      .toArray()
      .catch(() => []);
    for (const row of rows) {
      const id = String(row._id);
      if (merged.some(item => item.id === id)) continue;
      merged.push({ id, title: row.title, snippet: cleanPreview(stripWiki(row.text), 240), source: 'wikipedia' });
      if (merged.length >= limit) break;
    }
  }
  return merged;
}

export async function searchDocs(q, limit = 10) {
  const needle = normalizeSpace(q);
  if (!needle) return [];
  const db = await getDataDb();
  const rows = await db.collection('docs')
    .find(
      { $text: { $search: needle } },
      { projection: { title: 1, source: 1, bytes: 1, rfc: 1, score: { $meta: 'textScore' } } },
    )
    .sort({ score: { $meta: 'textScore' } })
    .limit(limit)
    .toArray()
    .catch(() => []);
  return rows.map(row => ({
    id: String(row._id),
    title: asText(row.title, 240) || 'Untitled document',
    source: asText(row.source, 80),
    bytes: Number(row.bytes ?? 0),
    rfc: row.rfc ?? null,
    snippet: '',
  }));
}

export async function getDoc(id, max = 60000) {
  const db = await getDataDb();
  let _id;
  try {
    _id = new ObjectId(id);
  } catch {
    return null;
  }
  const row = await db.collection('docs').findOne({ _id }, { projection: { title: 1, source: 1, text: 1, bytes: 1, rfc: 1 } });
  if (!row) return null;
  return {
    id: String(row._id),
    title: asText(row.title, 240),
    source: asText(row.source, 80),
    text: asText(row.text, max),
    bytes: Number(row.bytes ?? 0),
    rfc: row.rfc ?? null,
  };
}

export async function searchLibrary(q, limit = 12) {
  const needle = normalizeSpace(q);
  if (!needle) return { query: '', results: [] };
  const [wiki, docs, contacts, threads, files] = await Promise.all([
    searchWiki(needle, Math.ceil(limit / 3)).catch(() => []),
    searchDocs(needle, Math.ceil(limit / 3)).catch(() => []),
    listContacts({ q: needle, limit: 4 }).catch(() => []),
    listThreads({ q: needle, limit: 4 }).catch(() => []),
    listFiles({ q: needle, limit: 4 }).catch(() => []),
  ]);
  const results = [
    ...wiki.map(item => ({ ...item, kind: 'wiki', title: item.title, subtitle: 'Wikipedia · offline' })),
    ...docs.map(item => ({ ...item, kind: 'doc', title: item.title, subtitle: `${item.source}${item.rfc ? ` · RFC ${item.rfc}` : ''}` })),
    ...contacts.map(item => ({ ...item, kind: 'contact', title: item.name, subtitle: item.detail })),
    ...threads.map(item => ({ ...item, kind: 'message', title: item.name, subtitle: item.preview })),
    ...files.map(item => ({ ...item, kind: 'file', title: item.title, subtitle: item.mimeType })),
  ];
  return { query: needle, results: results.slice(0, limit) };
}
