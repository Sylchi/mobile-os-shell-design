import { readFile, stat } from 'node:fs/promises';
import { sendJson, readJson, limitParam, wantMethod, methodNotAllowed } from '../http.mjs';
import {
  getAvatarFile,
  getDashboard,
  getDoc,
  getDriveFile,
  getMessageAttachment,
  getPhotoFile,
  getPhotoThumb,
  getStats,
  getThread,
  getWikiArticle,
  listCalendarPage,
  listContactsPage,
  listFilesPage,
  listNotifications,
  listPhotosPage,
  listThreadPage,
  listVaultPage,
  markThreadRead,
  revealSecret,
  searchDocs,
  searchLibrary,
  searchWiki,
  sendMessage,
} from '../../lib/data.server.js';
import { ensureDataIndexes } from '../../lib/mongo.server.js';
import { isUnlocked } from '../../lib/auth.server.js';

export async function handleInbox(req, res, url, pathname) {
  try {
    await ensureDataIndexes();
    if (pathname === '/api/inbox') {
      if (!wantMethod(req, res, 'GET')) return;
      const page = await listThreadPage({
        limit: limitParam(url, 80, 500),
        channel: String(url.searchParams.get('channel') ?? ''),
        q: String(url.searchParams.get('q') ?? ''),
        cursor: String(url.searchParams.get('cursor') ?? ''),
        sort: String(url.searchParams.get('sort') ?? ''),
        unread: ['1', 'true', 'yes'].includes(String(url.searchParams.get('unread') ?? '').toLowerCase()),
      });
      sendJson(res, 200, page);
      return;
    }

    const rest = pathname.slice('/api/inbox/'.length);
    if (!rest) {
      sendJson(res, 400, { error: 'A thread id is required' });
      return;
    }

    if (rest.endsWith('/read')) {
      if (!wantMethod(req, res, 'POST')) return;
      const id = rest.slice(0, -'/read'.length);
      sendJson(res, 200, { read: await markThreadRead(id) });
      return;
    }

    if (rest.endsWith('/send')) {
      if (!wantMethod(req, res, 'POST')) return;
      const id = rest.slice(0, -'/send'.length);
      if (id.startsWith('entity:')) {
        // Entities are reached through their endpoints, not a local outbox.
        sendJson(res, 409, {
          error: 'Send through /api/entities/:id and let the browser deliver via an endpoint',
        });
        return;
      }
      const body = await readJson(req);
      const message = await sendMessage({
        threadId: id,
        text: body?.text,
        name: body?.name,
        channel: body?.channel,
      });
      sendJson(res, 201, { message });
      return;
    }

    if (!wantMethod(req, res, 'GET')) return;
    const thread = await getThread(rest, {
      limit: limitParam(url, 200, 2000),
      cursor: String(url.searchParams.get('cursor') ?? ''),
    });
    if (!thread) {
      sendJson(res, 404, { error: 'Thread not found' });
      return;
    }
    sendJson(res, 200, { thread });
  } catch {
    unavailable(res, 'MongoDB inbox is unavailable');
  }
}

export async function handleDataList(req, res, url, kind) {
  if (!wantMethod(req, res, 'GET')) return;
  const q = String(url.searchParams.get('q') ?? '');
  const cursor = String(url.searchParams.get('cursor') ?? '');
  const sort = String(url.searchParams.get('sort') ?? '');
  const filter = String(url.searchParams.get('filter') ?? '');
  try {
    await ensureDataIndexes();
    if (kind === 'contacts') {
      sendJson(res, 200, await listContactsPage({
        q,
        cursor,
        sort,
        kind: filter,
        limit: limitParam(url, 200, 1000),
      }));
    } else if (kind === 'calendar') {
      sendJson(res, 200, await listCalendarPage({
        from: String(url.searchParams.get('from') ?? ''),
        to: String(url.searchParams.get('to') ?? ''),
        limit: limitParam(url, 500, 4000),
        cursor,
      }));
    } else if (kind === 'photos') {
      const favoritesParam = ['1', 'true', 'yes'].includes(String(url.searchParams.get('favorites') ?? '').toLowerCase());
      sendJson(res, 200, await listPhotosPage({
        q,
        cursor,
        sort,
        kind: filter === 'photo' || filter === 'video' ? filter : '',
        favorites: favoritesParam || filter === 'favorites',
        limit: limitParam(url, 120, 400),
      }));
    } else if (kind === 'files') {
      sendJson(res, 200, await listFilesPage({
        q,
        cursor,
        sort,
        kind: filter,
        limit: limitParam(url, 120, 400),
      }));
    } else if (kind === 'library') {
      sendJson(res, 200, await searchLibrary(q, limitParam(url, 12, 40)));
    } else if (kind === 'vault') {
      sendJson(res, 200, await listVaultPage({
        q,
        cursor,
        sort,
        kind: filter,
        limit: limitParam(url, 200, 5000),
      }));
    } else if (kind === 'notifications') {
      sendJson(res, 200, { notifications: await listNotifications({ limit: limitParam(url, 12, 40) }) });
    } else if (kind === 'stats') {
      sendJson(res, 200, { stats: await getStats() });
    } else if (kind === 'dashboard') {
      sendJson(res, 200, { dashboard: await getDashboard() });
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
  } catch {
    unavailable(res, 'The personal data database is unreachable');
  }
}

const unavailable = (res, error) => sendJson(res, 503, { error });
export async function handleKnowledge(req, res, url, pathname) {
  try {
    if (!wantMethod(req, res, 'GET')) return;
    if (pathname === '/api/knowledge/search') {
      const q = String(url.searchParams.get('q') ?? '');
      const [wiki, docs] = await Promise.all([
        searchWiki(q, 8).catch(() => []),
        searchDocs(q, 10).catch(() => []),
      ]);
      sendJson(res, 200, { wiki, docs });
      return;
    }
    if (pathname === '/api/knowledge/wiki') {
      const article = await getWikiArticle({
        id: String(url.searchParams.get('id') ?? ''),
        title: String(url.searchParams.get('title') ?? ''),
      });
      if (!article) {
        sendJson(res, 404, { error: 'Article not found' });
        return;
      }
      sendJson(res, 200, { article });
      return;
    }
    if (pathname.startsWith('/api/knowledge/doc/')) {
      const doc = await getDoc(pathname.slice('/api/knowledge/doc/'.length));
      if (!doc) {
        sendJson(res, 404, { error: 'Document not found' });
        return;
      }
      sendJson(res, 200, { doc });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch {
    unavailable(res, 'The knowledge database is unreachable');
  }
}

export async function handleVault(req, res, pathname, url) {
  try {
    await ensureDataIndexes();
    if (pathname === '/api/vault') {
      const page = await listVaultPage({
        q: String(url?.searchParams.get('q') ?? ''),
        cursor: String(url?.searchParams.get('cursor') ?? ''),
        sort: String(url?.searchParams.get('sort') ?? ''),
        kind: String(url?.searchParams.get('filter') ?? ''),
        limit: limitParam(url, 200, 5000),
      });
      sendJson(res, 200, page, { 'cache-control': 'no-store' });
      return;
    }
    if (pathname.endsWith('/reveal') && req.method === 'POST') {
      const id = pathname.slice('/api/vault/'.length, -'/reveal'.length);
      const secret = await revealSecret(id);
      if (!secret) {
        sendJson(res, 404, { error: 'Secret not found' });
        return;
      }
      sendJson(res, 200, { secret }, { 'cache-control': 'no-store' });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch {
    unavailable(res, 'The vault is unavailable');
  }
}

/**
 * Send a file body with explicit buffering.
 *
 * Media routes read the file and hand the bytes to `res.end` so range handling
 * is explicit and the behavior matches older buffered runtimes. Drive exports
 * are capped at 25 MB by the ingestor, which keeps this bounded.
 */
async function sendFileRange(res, path, { start, end } = {}) {
  const data = await readFile(path);
  res.end(start === undefined ? data : data.subarray(start, end + 1));
}

export async function handlePhotoMedia(req, res, id) {
  const file = await getPhotoFile(id).catch(() => null);
  if (!file) {
    sendJson(res, 404, { error: 'Photo file not available' });
    return;
  }
  try {
    const info = await stat(file.path);
    if (!info.isFile()) {
      sendJson(res, 404, { error: 'Photo file not available' });
      return;
    }
    const headers = {
      'content-type': file.mimeType,
      'accept-ranges': 'bytes',
      'cache-control': 'public, max-age=86400',
    };
    const range = req.headers.range;
    const match = typeof range === 'string' ? range.match(/^bytes=(\d*)-(\d*)$/) : null;
    if (match) {
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : info.size - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, info.size - Number(match[2]));
        end = info.size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= info.size) {
        res.writeHead(416, { 'content-range': `bytes */${info.size}` });
        res.end();
        return;
      }
      end = Math.min(end, info.size - 1);
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${info.size}`,
        'content-length': end - start + 1,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await sendFileRange(res, file.path, { start, end });
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': info.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await sendFileRange(res, file.path);
  } catch {
    sendJson(res, 404, { error: 'Photo file not available' });
  }
}

/**
 * Preview/download a locally stored Drive copy.
 *
 * Markup files are served as text, never as HTML, because the shell origin is
 * trusted. Images, PDF, audio and video are safe to render inline; everything
 * else is an attachment. The index-only case returns `NOT_STORED` so the UI can
 * say "waiting for sync" instead of looking broken.
 */
export async function handleDriveMedia(req, res, id, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    methodNotAllowed(res, 'GET, HEAD');
    return;
  }
  // Drive copies are personal data; unlike photo thumbnails they must not be
  // readable while the shell is locked.
  if (!(await isUnlocked(req))) {
    sendJson(res, 401, { error: 'Unlock the shell first.', code: 'LOCKED' });
    return;
  }
  const file = await getDriveFile(id).catch(() => null);
  if (!file) {
    sendJson(res, 404, { error: 'Drive file not found', code: 'NOT_FOUND' });
    return;
  }

  const download = url?.searchParams.get('download') === '1';
  const name = String(file.title || 'drive-file')
    .replace(/[\r\n"\\]/g, '_')
    .slice(0, 150);
  const safeMime = previewMime(file.contentMime);
  const headers = {
    'content-type': download ? 'application/octet-stream' : safeMime,
    'cache-control': 'private, max-age=300',
    'x-content-type-options': 'nosniff',
    ...(download ? { 'content-disposition': `attachment; filename="${name}"` } : {}),
  };

  if (!file.stored) {
    if (file.text) {
      res.writeHead(200, {
        ...headers,
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(Buffer.byteLength(file.text)),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(file.text);
      return;
    }
    sendJson(res, 409, {
      error: 'The content has not been downloaded yet.',
      code: 'NOT_STORED',
    });
    return;
  }

  try {
    const info = await stat(file.path);
    if (!info.isFile()) throw new Error('not a file');
    const range = req.headers.range;
    const match = typeof range === 'string' ? range.match(/^bytes=(\d*)-(\d*)$/) : null;
    if (match) {
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : info.size - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, info.size - Number(match[2]));
        end = info.size - 1;
      }
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= info.size) {
        res.writeHead(416, { 'content-range': `bytes */${info.size}` });
        res.end();
        return;
      }
      end = Math.min(end, info.size - 1);
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${info.size}`,
        'content-length': end - start + 1,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      await sendFileRange(res, file.path, { start, end });
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': info.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await sendFileRange(res, file.path);
  } catch {
    sendJson(res, 404, { error: 'Drive content is missing', code: 'BLOB_MISSING' });
  }
}

/** Restrict inline rendering to formats the shell can display safely. */
function previewMime(mime) {
  const value = String(mime || '').toLowerCase();
  if (value.startsWith('text/') || value === 'application/json' || value === 'application/xml') {
    return 'text/plain; charset=utf-8';
  }
  if (
    /^image\/(png|jpeg|gif|webp|avif)$/.test(value) ||
    value === 'application/pdf' ||
    value.startsWith('video/') ||
    value.startsWith('audio/')
  ) {
    return value;
  }
  return 'application/octet-stream';
}

export async function handleMessageMedia(req, res, rest) {
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) {
    sendJson(res, 404, { error: 'Attachment not available' });
    return;
  }
  const id = rest.slice(0, slash);
  const index = rest.slice(slash + 1);
  const file = await getMessageAttachment(id, index).catch(() => null);
  if (!file) {
    sendJson(res, 404, { error: 'Attachment not available' });
    return;
  }
  try {
    const info = await stat(file.path);
    if (!info.isFile()) {
      sendJson(res, 404, { error: 'Attachment not available' });
      return;
    }
    res.writeHead(200, {
      'content-type': file.mimeType,
      'content-length': info.size,
      'cache-control': 'public, max-age=604800, immutable',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await sendFileRange(res, file.path);
  } catch {
    sendJson(res, 404, { error: 'Attachment not available' });
  }
}

export async function handleAvatarMedia(req, res, key) {
  const file = await getAvatarFile(key).catch(() => null);
  if (!file) {
    sendJson(res, 404, { error: 'Avatar not available' });
    return;
  }
  try {
    const info = await stat(file.path);
    if (!info.isFile()) {
      sendJson(res, 404, { error: 'Avatar not available' });
      return;
    }
    res.writeHead(200, {
      'content-type': file.mimeType,
      'content-length': info.size,
      'cache-control': 'public, max-age=604800, immutable',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    await sendFileRange(res, file.path);
  } catch {
    sendJson(res, 404, { error: 'Avatar not available' });
  }
}

export async function handlePhotoThumb(req, res, id, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    methodNotAllowed(res);
    return;
  }
  const size = url?.searchParams.get('size') === 'full' ? 'full' : 'thumb';
  const photo = await getPhotoThumb(id, size).catch(() => null);
  if (!photo) {
    sendJson(res, 404, { error: 'Photo thumbnail not available' });
    return;
  }
  res.writeHead(200, {
    'content-type': photo.contentType,
    'content-length': photo.body.length,
    'cache-control': 'public, max-age=86400',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(photo.body);
}
