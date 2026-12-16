/**
 * Browser-owned filesystem (`fs_nodes` / `fs_revisions`).
 *
 * Mirrors `lib/fs.server.js` semantics on IndexedDB: a flat path map, parent
 * directories ensured on write, optimistic concurrency via `version`, and a
 * bounded per-path revision history. `/work` files and `/fn` lambdas are the
 * same nodes, so the Files and Functions apps keep their existing API calls.
 */
import {
  STORES,
  dbAdd,
  dbDelete,
  dbGet,
  dbGetAll,
  dbPut,
  mutate,
} from './browser-db.js';

export const MAX_CONTENT_BYTES = 1024 * 1024;
export const MAX_REVISIONS_PER_PATH = 200;
const MAX_PROPS_BYTES = 64 * 1024;
const KINDS = new Set(['dir', 'file', 'lambda', 'link']);
const RESTORABLE = new Set(['file', 'lambda', 'link']);

const STATUS_BY_CODE = {
  BAD_PATH: 400,
  BAD_KIND: 400,
  BAD_CONTENT: 400,
  BAD_PROPS: 400,
  BAD_VERSION: 400,
  CONTENT_TOO_LARGE: 413,
  NOT_FOUND: 404,
  NOT_EMPTY: 409,
  ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 409,
  NOT_A_DIRECTORY: 409,
  FORBIDDEN: 403,
};

export class BrowserFsError extends Error {
  constructor(message, code = 'FS_ERROR') {
    super(message);
    this.name = 'BrowserFsError';
    this.code = code;
    this.status = STATUS_BY_CODE[code] ?? 500;
  }
}

function byteLength(text) {
  return new TextEncoder().encode(String(text)).length;
}

export function normalizePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new BrowserFsError('Paths must be absolute.', 'BAD_PATH');
  }
  if (value.includes('\0')) throw new BrowserFsError('Paths cannot contain NUL bytes.', 'BAD_PATH');
  const parts = value.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) {
    throw new BrowserFsError('Paths cannot contain . or .. segments.', 'BAD_PATH');
  }
  return `/${parts.join('/')}`;
}

export function parentOf(path) {
  const value = normalizePath(path);
  if (value === '/') return null;
  const index = value.lastIndexOf('/');
  return index <= 0 ? '/' : value.slice(0, index);
}

export function nameOf(path) {
  const value = normalizePath(path);
  return value === '/' ? '' : value.slice(value.lastIndexOf('/') + 1);
}

function validateProps(props) {
  if (props === undefined) return {};
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new BrowserFsError('Node properties must be an object.', 'BAD_PROPS');
  }
  if (byteLength(JSON.stringify(props)) > MAX_PROPS_BYTES) {
    throw new BrowserFsError('Node properties exceed 64 KB.', 'BAD_PROPS');
  }
  return props;
}

function validateContent(content) {
  if (typeof content !== 'string') {
    throw new BrowserFsError('File content must be a string.', 'BAD_CONTENT');
  }
  const bytes = byteLength(content);
  if (bytes > MAX_CONTENT_BYTES) {
    throw new BrowserFsError('File content exceeds 1 MB.', 'CONTENT_TOO_LARGE');
  }
  return { content, bytes };
}

export async function hashContent(content) {
  const bytes = new TextEncoder().encode(String(content));
  if (globalThis.crypto?.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      // Fall through to the small non-cryptographic digest below.
    }
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + byte, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

const clone = value => (value == null ? value : structuredClone(value));
const publicNode = node => (node ? clone(node) : null);

async function ensureRoot() {
  const existing = await dbGet(STORES.fsNodes, '/');
  if (existing) return existing;
  const now = new Date().toISOString();
  const root = {
    path: '/',
    parent: null,
    name: '',
    kind: 'dir',
    content: null,
    bytes: 0,
    hash: null,
    props: {},
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  await dbPut(STORES.fsNodes, root);
  return root;
}

async function readNode(path) {
  const value = normalizePath(path);
  await ensureRoot();
  return publicNode(await dbGet(STORES.fsNodes, value));
}

async function ensureDirRaw(path) {
  const value = normalizePath(path);
  await ensureRoot();
  const parts = value.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    const existing = await dbGet(STORES.fsNodes, current);
    if (existing) {
      if (existing.kind !== 'dir') {
        throw new BrowserFsError(`${current} is not a directory.`, 'NOT_A_DIRECTORY');
      }
      continue;
    }
    const now = new Date().toISOString();
    await dbPut(STORES.fsNodes, {
      path: current,
      parent: parentOf(current),
      name: nameOf(current),
      kind: 'dir',
      content: null,
      bytes: 0,
      hash: null,
      props: {},
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }
  return publicNode(await dbGet(STORES.fsNodes, value));
}

async function recordRevisionRaw(node, action = 'put') {
  if (!node) return;
  try {
    await dbAdd(STORES.fsRevisions, {
      path: node.path,
      version: node.version,
      kind: node.kind,
      content: node.content ?? null,
      bytes: node.bytes ?? 0,
      hash: node.hash ?? null,
      props: node.props ?? {},
      action,
      createdAt: new Date().toISOString(),
    });
    const rows = (await dbGetAll(STORES.fsRevisions))
      .filter(row => row.path === node.path)
      .sort(
        (a, b) =>
          String(b.createdAt).localeCompare(String(a.createdAt)) ||
          Number(b.version) - Number(a.version) ||
          Number(b.id) - Number(a.id),
      );
    for (const stale of rows.slice(MAX_REVISIONS_PER_PATH)) {
      await dbDelete(STORES.fsRevisions, stale.id);
    }
  } catch (error) {
    console.warn('could not record browser fs revision', node.path, error?.message ?? error);
  }
}

function childrenOf(nodes, path) {
  return nodes.filter(node => node.parent === path);
}

async function putNodeRaw(path, { kind = 'file', content = null, props = {} } = {}, { version, action = 'put' } = {}) {
  const value = normalizePath(path);
  if (value === '/') throw new BrowserFsError('The root node is managed automatically.', 'BAD_PATH');
  if (!KINDS.has(kind)) throw new BrowserFsError(`Unknown node kind: ${kind}`, 'BAD_KIND');
  const nodeProps = validateProps(props);

  await ensureRoot();
  const existing = await dbGet(STORES.fsNodes, value);
  if (existing?.kind === 'dir' && kind !== 'dir') {
    const nodes = await dbGetAll(STORES.fsNodes);
    if (childrenOf(nodes, value).length > 0) {
      throw new BrowserFsError('Directory is not empty.', 'NOT_EMPTY');
    }
  }

  let payload = null;
  if (kind === 'file' || kind === 'lambda') {
    payload = validateContent(content);
  } else if (kind === 'link' && !nodeProps.target) {
    throw new BrowserFsError('A link needs a target property.', 'BAD_PROPS');
  }

  if (version !== undefined) {
    if (!existing || Number(existing.version) !== Number(version)) {
      throw new BrowserFsError('The node changed since it was read.', 'VERSION_CONFLICT');
    }
  }

  await ensureDirRaw(parentOf(value));
  const now = new Date().toISOString();
  const hash = payload ? await hashContent(payload.content) : null;
  const node = {
    path: value,
    parent: parentOf(value),
    name: nameOf(value),
    kind,
    content: payload?.content ?? null,
    bytes: payload?.bytes ?? 0,
    hash,
    props: nodeProps,
    version: existing ? Number(existing.version) + 1 : 1,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await dbPut(STORES.fsNodes, node);
  await recordRevisionRaw(node, action);
  return publicNode(node);
}

/* --------------------------------------------------------------- public API */

export const getNode = path => readNode(path);

export const ensureDir = path => mutate('fs', () => ensureDirRaw(path));

export const putNode = (path, content, options) =>
  mutate('fs', () => putNodeRaw(path, content, options));

export async function listChildren(path, { includeContent = true } = {}) {
  const value = normalizePath(path);
  const nodes = await dbGetAll(STORES.fsNodes);
  return nodes
    .filter(node => node.parent === value)
    .sort((a, b) => String(a.kind).localeCompare(String(b.kind)) || String(a.name).localeCompare(String(b.name)))
    .map(node => {
      const out = clone(node);
      if (!includeContent) delete out.content;
      return out;
    });
}

export async function listTree(prefix, { includeContent = true } = {}) {
  const value = normalizePath(prefix);
  const nodes = await dbGetAll(STORES.fsNodes);
  return nodes
    .filter(node => node.path === value || node.path.startsWith(value === '/' ? '/' : `${value}/`))
    .sort((a, b) => String(a.path).localeCompare(String(b.path)))
    .map(node => {
      const out = clone(node);
      if (!includeContent) delete out.content;
      return out;
    });
}

export async function listRevisions(path, { limit = 50, includeContent = false } = {}) {
  const value = normalizePath(path);
  const max = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 50));
  const rows = (await dbGetAll(STORES.fsRevisions))
    .filter(row => row.path === value)
    .sort(
      (a, b) =>
        String(b.createdAt).localeCompare(String(a.createdAt)) ||
        Number(b.version) - Number(a.version) ||
        Number(b.id) - Number(a.id),
    )
    .slice(0, max);
  return rows.map(row => {
    const out = clone(row);
    delete out.id;
    if (!includeContent) delete out.content;
    return out;
  });
}

export async function getRevision(path, version) {
  const value = normalizePath(path);
  const number = Number(version);
  if (!Number.isFinite(number)) {
    throw new BrowserFsError('Revision version must be a number.', 'BAD_VERSION');
  }
  const rows = (await dbGetAll(STORES.fsRevisions))
    .filter(row => row.path === value && Number(row.version) === number)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || Number(b.id) - Number(a.id));
  const found = rows[0];
  if (!found) return null;
  const out = clone(found);
  delete out.id;
  return out;
}

export const revertNode = (path, revisionVersion, { version } = {}) =>
  mutate('fs', async () => {
    const value = normalizePath(path);
    const revision = await getRevision(value, revisionVersion);
    if (!revision) {
      throw new BrowserFsError(`No revision ${revisionVersion} at ${value}.`, 'NOT_FOUND');
    }
    if (!RESTORABLE.has(revision.kind)) {
      throw new BrowserFsError('Only file, lambda and link revisions can be restored.', 'BAD_KIND');
    }
    return putNodeRaw(
      value,
      { kind: revision.kind, content: revision.content ?? null, props: revision.props ?? {} },
      { version, action: 'revert' },
    );
  });

export const deleteNode = (path, { recursive = false } = {}) =>
  mutate('fs', async () => {
    const value = normalizePath(path);
    if (value === '/') throw new BrowserFsError('The root node cannot be deleted.', 'FORBIDDEN');
    const nodes = await dbGetAll(STORES.fsNodes);
    const existing = nodes.find(node => node.path === value);
    if (!existing) throw new BrowserFsError(`No node at ${value}.`, 'NOT_FOUND');
    if (existing.kind === 'dir') {
      const hasChild = nodes.some(node => node.parent === value);
      if (hasChild && !recursive) throw new BrowserFsError('Directory is not empty.', 'NOT_EMPTY');
    }
    const doomed = recursive
      ? nodes.filter(node => node.path === value || node.path.startsWith(`${value}/`))
      : [existing];
    for (const node of doomed) await dbDelete(STORES.fsNodes, node.path);
    return true;
  });

export const moveNode = (from, to) =>
  mutate('fs', async () => {
    const source = normalizePath(from);
    const destination = normalizePath(to);
    if (source === '/') throw new BrowserFsError('The root node cannot be moved.', 'FORBIDDEN');
    if (source === destination) return readNode(source);
    if (destination.startsWith(`${source}/`)) {
      throw new BrowserFsError('A directory cannot be moved inside itself.', 'BAD_PATH');
    }
    const nodes = await dbGetAll(STORES.fsNodes);
    if (!nodes.some(node => node.path === source)) {
      throw new BrowserFsError(`No node at ${source}.`, 'NOT_FOUND');
    }
    if (nodes.some(node => node.path === destination)) {
      throw new BrowserFsError(`${destination} already exists.`, 'ALREADY_EXISTS');
    }
    await ensureDirRaw(parentOf(destination));
    const docs = nodes
      .filter(node => node.path === source || node.path.startsWith(`${source}/`))
      .sort((a, b) => a.path.length - b.path.length);
    const planned = [];
    for (const node of docs) {
      const next = destination + node.path.slice(source.length);
      if (nodes.some(item => item.path === next)) {
        throw new BrowserFsError(`${next} already exists.`, 'ALREADY_EXISTS');
      }
      planned.push({ node, next });
    }
    const now = new Date().toISOString();
    for (const { node, next } of planned) {
      await dbDelete(STORES.fsNodes, node.path);
      await dbPut(STORES.fsNodes, {
        ...clone(node),
        path: next,
        parent: parentOf(next),
        name: nameOf(next),
        version: Number(node.version) + 1,
        updatedAt: now,
      });
    }
    return readNode(destination);
  });

/* --------------------------------------------------------- HTTP-shaped API */

async function importDriveFile(body) {
  const id = String(body?.id ?? '');
  if (!id) throw new BrowserFsError('A Drive file id is required.', 'BAD_REQUEST');
  const rows = await dbGetAll(STORES.documents);
  const row = rows.find(entry => entry.collection === 'files' && String(entry.id) === id);
  const file = row?.doc;
  if (!file) throw new BrowserFsError('Drive file not found.', 'NOT_FOUND');
  const text = typeof file.text === 'string' ? file.text : typeof file.contentText === 'string' ? file.contentText : '';
  if (!text) {
    throw new BrowserFsError(
      'Only downloaded text files can be opened in the editor. Wait for the sync or download the original.',
      'BAD_CONTENT',
    );
  }
  const slug =
    String(body.name || file.title || 'drive-file')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 80) || 'drive-file';
  let target = body.path ? normalizePath(String(body.path)) : `/work/${slug}`;
  if (!body.path && !body.overwrite) {
    let suffix = 2;
    const base = target;
    while (await getNode(target)) {
      target = `${base}-${suffix}`;
      suffix += 1;
      if (suffix > 99) throw new BrowserFsError('Too many copies of this Drive file.', 'ALREADY_EXISTS');
    }
  }
  const node = await putNode(
    target,
    {
      kind: 'file',
      content: text,
      props: { source: 'drive', driveId: file.id ?? id, mimeType: file.contentMime ?? file.mimeType ?? '' },
    },
    body.version === undefined ? {} : { version: body.version },
  );
  return { node, file: { id: file.id ?? id, title: file.title ?? slug } };
}

export async function handleBrowserFs({ method = 'GET', pathname, query, body = {} }) {
  const verb = String(method || 'GET').toUpperCase();
  const payload = body && typeof body === 'object' ? body : {};
  const pathParam = normalizePath(query?.get('path') ?? '/');

  if (pathname === '/api/fs') {
    if (verb !== 'GET') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    const node = await getNode(pathParam);
    if (!node) throw new BrowserFsError(`No node at ${pathParam}.`, 'NOT_FOUND');
    const children = node.kind === 'dir' ? await listChildren(pathParam, { includeContent: false }) : [];
    return { node, children };
  }

  if (pathname === '/api/fs/tree') {
    if (verb !== 'GET') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    const includeContent = query?.get('content') !== '0';
    return { nodes: await listTree(pathParam, { includeContent }) };
  }

  if (pathname === '/api/fs/revisions') {
    if (verb !== 'GET') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    return {
      revisions: await listRevisions(pathParam, {
        limit: Number(query?.get('limit') ?? 50),
        includeContent: query?.get('content') === '1',
      }),
    };
  }

  if (pathname === '/api/fs/revision') {
    if (verb !== 'GET') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    const revision = await getRevision(pathParam, query?.get('version'));
    if (!revision) throw new BrowserFsError('No such revision.', 'NOT_FOUND');
    return { revision };
  }

  if (pathname === '/api/fs/revert') {
    if (verb !== 'POST') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    return {
      node: await revertNode(
        payload.path,
        payload.version,
        payload.currentVersion === undefined ? {} : { version: payload.currentVersion },
      ),
    };
  }

  if (pathname === '/api/fs/node') {
    if (verb === 'GET') {
      const node = await getNode(pathParam);
      if (!node) throw new BrowserFsError(`No node at ${pathParam}.`, 'NOT_FOUND');
      return { node };
    }
    if (verb === 'PUT') {
      return {
        node: await putNode(
          payload.path,
          { kind: payload.kind ?? 'file', content: payload.content ?? null, props: payload.props ?? {} },
          payload.version === undefined ? {} : { version: payload.version },
        ),
      };
    }
    if (verb === 'DELETE') {
      await deleteNode(pathParam, { recursive: query?.get('recursive') === '1' });
      return { ok: true };
    }
    throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
  }

  if (pathname === '/api/fs/move') {
    if (verb !== 'POST') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    return { node: await moveNode(payload.from, payload.to) };
  }

  if (pathname === '/api/fs/mkdir') {
    if (verb !== 'POST') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    return { node: await ensureDir(payload.path) };
  }

  if (pathname === '/api/fs/import') {
    if (verb !== 'POST') throw new BrowserFsError('Method not allowed', 'BAD_REQUEST');
    return await importDriveFile(payload);
  }

  throw new BrowserFsError('Not found', 'NOT_FOUND');
}
