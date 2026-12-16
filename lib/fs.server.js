/**
 * Flat path map (`fs_nodes`).
 *
 * The tree is a view over a single collection keyed by absolute path; nothing
 * is nested. That keeps lookup O(1), listing a parent index, and rename a
 * prefix rewrite instead of a recursive document walk.
 *
 * Entries are a tagged union:
 *
 *   { kind: 'dir',    props }
 *   { kind: 'file',   content, props }   // text, 1 MB inline limit
 *   { kind: 'lambda', content, props }   // ES module, invoked by code.server
 *   { kind: 'link',   props: { target } }
 *
 * `version` is optimistic concurrency: pass the version you read and a stale
 * write fails with VERSION_CONFLICT. Binary and large content will move to
 * GridFS; this layer keeps text small enough for the 16 MB BSON limit.
 */
import { sha256Hex } from './quickjs.manifest.js';
function fsCreateHash(_alg){ let data=new Uint8Array(0); return { update(v){ const b=typeof v==='string'?new TextEncoder().encode(v):new Uint8Array(v); const n=new Uint8Array(data.length+b.length); n.set(data); n.set(b,data.length); data=n; return this; }, digest(enc){ const hex=sha256Hex(data); return enc==='hex'?hex:hex; } }; }
import { getDb } from './mongo.server.js';

export const FS_COLLECTION = 'fs_nodes';
export const FS_REVISIONS_COLLECTION = 'fs_revisions';
export const MAX_CONTENT_BYTES = 1024 * 1024;
export const MAX_REVISIONS_PER_PATH = 200;
const MAX_PROPS_BYTES = 64 * 1024;
const KINDS = new Set(['dir', 'file', 'lambda', 'link']);
const RESTORABLE = new Set(['file', 'lambda', 'link']);

export class FsError extends Error {
  constructor(message, code = 'FS_ERROR') {
    super(message);
    this.name = 'FsError';
    this.code = code;
  }
}

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const toPublic = doc => {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return rest;
};

export function normalizePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new FsError('Paths must be absolute.', 'BAD_PATH');
  }
  if (value.includes('\0')) throw new FsError('Paths cannot contain NUL bytes.', 'BAD_PATH');
  const parts = value.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) {
    throw new FsError('Paths cannot contain . or .. segments.', 'BAD_PATH');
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
    throw new FsError('Node properties must be an object.', 'BAD_PROPS');
  }
  if (Buffer.byteLength(JSON.stringify(props)) > MAX_PROPS_BYTES) {
    throw new FsError('Node properties exceed 64 KB.', 'BAD_PROPS');
  }
  return props;
}

export function validateContent(content) {
  if (typeof content !== 'string') {
    throw new FsError('File content must be a string.', 'BAD_CONTENT');
  }
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_CONTENT_BYTES) {
    throw new FsError('File content exceeds 1 MB.', 'CONTENT_TOO_LARGE');
  }
  return { content, bytes };
}

export function hashContent(content) {
  return fsCreateHash('sha256').update(content).digest('hex');
}

let revisionsReady;
async function revisions() {
  if (!revisionsReady) {
    revisionsReady = (async () => {
      const db = await getDb();
      const collection = db.collection(FS_REVISIONS_COLLECTION);
      await collection.createIndex({ path: 1, createdAt: -1 });
      await collection.createIndex({ createdAt: -1 });
      return collection;
    })().catch(error => {
      revisionsReady = undefined;
      throw error;
    });
  }
  return revisionsReady;
}

/**
 * History is best-effort: a failed revision insert must not make a node write
 * fail, because the node itself is already durable. The warning is the alert;
 * `code_runs` uses the same policy.
 */
async function recordRevision(node, action = 'put') {
  if (!node) return;
  try {
    const collection = await revisions();
    await collection.insertOne({
      path: node.path,
      version: node.version,
      kind: node.kind,
      content: node.content ?? null,
      bytes: node.bytes ?? 0,
      hash: node.hash ?? null,
      props: node.props ?? {},
      action,
      createdAt: new Date(),
    });
    const stale = await collection
      .find({ path: node.path }, { projection: { _id: 1 } })
      .sort({ createdAt: -1 })
      .skip(MAX_REVISIONS_PER_PATH)
      .toArray();
    if (stale.length > 0) {
      await collection.deleteMany({ _id: { $in: stale.map(doc => doc._id) } });
    }
  } catch (error) {
    console.warn(new Date().toISOString(), 'could not record fs revision', node.path, error?.message ?? error);
  }
}

let ready;
async function collection() {
  if (!ready) {
    ready = (async () => {
      const db = await getDb();
      const nodes = db.collection(FS_COLLECTION);
      await nodes.createIndex({ path: 1 }, { unique: true });
      await nodes.createIndex({ parent: 1, name: 1 });
      await nodes.updateOne(
        { path: '/' },
        {
          $setOnInsert: {
            path: '/',
            parent: null,
            name: '',
            kind: 'dir',
            content: null,
            bytes: 0,
            hash: null,
            props: {},
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );
      return nodes;
    })().catch(error => {
      ready = undefined;
      throw error;
    });
  }
  return ready;
}

async function ensureParents(nodes, path) {
  const parts = path.split('/').filter(Boolean);
  let current = '';
  for (const part of parts.slice(0, -1)) {
    current += `/${part}`;
    const existing = await nodes.findOne({ path: current }, { projection: { kind: 1 } });
    if (existing && existing.kind !== 'dir') {
      throw new FsError(`${current} is not a directory.`, 'NOT_A_DIRECTORY');
    }
    if (!existing) {
      const now = new Date();
      await nodes
        .updateOne(
          { path: current },
          {
            $setOnInsert: {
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
            },
          },
          { upsert: true },
        )
        .catch(error => {
          if (error?.code !== 11000) throw error;
        });
    }
  }
}

export async function getNode(path) {
  const nodes = await collection();
  return toPublic(await nodes.findOne({ path: normalizePath(path) }));
}

export async function ensureDir(path) {
  const value = normalizePath(path);
  const nodes = await collection();
  await ensureParents(nodes, value);
  const now = new Date();
  await nodes
    .updateOne(
      { path: value },
      {
        $setOnInsert: {
          path: value,
          parent: parentOf(value),
          name: nameOf(value),
          kind: 'dir',
          content: null,
          bytes: 0,
          hash: null,
          props: {},
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true },
    )
    .catch(error => {
      if (error?.code !== 11000) throw error;
    });
  return getNode(value);
}

export async function putNode(
  path,
  { kind = 'file', content = null, props = {} } = {},
  { version, action = 'put' } = {},
) {
  const value = normalizePath(path);
  if (value === '/') throw new FsError('The root node is managed automatically.', 'BAD_PATH');
  if (!KINDS.has(kind)) throw new FsError(`Unknown node kind: ${kind}`, 'BAD_KIND');
  const nodeProps = validateProps(props);

  const nodes = await collection();
  const existing = await nodes.findOne({ path: value });
  if (existing?.kind === 'dir' && kind !== 'dir') {
    const child = await nodes.findOne({ parent: value }, { projection: { _id: 1 } });
    if (child) throw new FsError('Directory is not empty.', 'NOT_EMPTY');
  }

  let payload = null;
  if (kind === 'file' || kind === 'lambda') {
    payload = validateContent(content);
  } else if (kind === 'link' && !nodeProps.target) {
    throw new FsError('A link needs a target property.', 'BAD_PROPS');
  }

  await ensureParents(nodes, value);
  const now = new Date();
  const hash = payload ? hashContent(payload.content) : null;
  const update = {
    $set: {
      path: value,
      parent: parentOf(value),
      name: nameOf(value),
      kind,
      content: payload?.content ?? null,
      bytes: payload?.bytes ?? 0,
      hash,
      props: nodeProps,
      updatedAt: now,
    },
    $inc: { version: 1 },
    $setOnInsert: { createdAt: now },
  };

  const filter =
    version === undefined ? { path: value } : { path: value, version: Number(version) };
  const updated = await nodes.findOneAndUpdate(filter, update, {
    returnDocument: 'after',
    ...(version === undefined ? { upsert: true } : {}),
  });
  if (!updated) {
    throw new FsError('The node changed since it was read.', 'VERSION_CONFLICT');
  }
  await recordRevision(updated, action);
  return toPublic(updated);
}

export async function listChildren(path, { includeContent = true } = {}) {
  const value = normalizePath(path);
  const nodes = await collection();
  const cursor = nodes
    .find({ parent: value }, includeContent ? {} : { projection: { content: 0 } })
    .sort({ kind: 1, name: 1 });
  return (await cursor.toArray()).map(toPublic);
}

export async function listTree(prefix, { includeContent = true } = {}) {
  const value = normalizePath(prefix);
  const nodes = await collection();
  const pattern = value === '/' ? '^/' : `^${escapeRegex(value)}/`;
  const cursor = nodes
    .find(
      { $or: [{ path: value }, { path: { $regex: pattern } }] },
      includeContent ? {} : { projection: { content: 0 } },
    )
    .sort({ path: 1 });
  return (await cursor.toArray()).map(toPublic);
}

/** Revision metadata, newest first. Content is opt-in because it can be 1 MB. */
export async function listRevisions(path, { limit = 50, includeContent = false } = {}) {
  const value = normalizePath(path);
  const max = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 50));
  const collection = await revisions();
  const cursor = collection
    .find({ path: value }, includeContent ? {} : { projection: { content: 0 } })
    .sort({ createdAt: -1, version: -1 })
    .limit(max);
  return (await cursor.toArray()).map(toPublic);
}

export async function getRevision(path, version) {
  const value = normalizePath(path);
  const number = Number(version);
  if (!Number.isFinite(number)) throw new FsError('Revision version must be a number.', 'BAD_VERSION');
  const collection = await revisions();
  return toPublic(
    await collection.findOne({ path: value, version: number }, { sort: { createdAt: -1 } }),
  );
}

/**
 * Restore an old file or lambda as a new version. Pass the current node
 * version to keep the same optimistic-concurrency rule as an edit; the write
 * itself is recorded as a `revert` revision, so history stays append-only.
 */
export async function revertNode(path, revisionVersion, { version } = {}) {
  const value = normalizePath(path);
  const revision = await getRevision(value, revisionVersion);
  if (!revision) {
    throw new FsError(`No revision ${revisionVersion} at ${value}.`, 'NOT_FOUND');
  }
  if (!RESTORABLE.has(revision.kind)) {
    throw new FsError('Only file, lambda and link revisions can be restored.', 'BAD_KIND');
  }
  return putNode(
    value,
    { kind: revision.kind, content: revision.content ?? null, props: revision.props ?? {} },
    { version, action: 'revert' },
  );
}

export async function deleteNode(path, { recursive = false } = {}) {
  const value = normalizePath(path);
  if (value === '/') throw new FsError('The root node cannot be deleted.', 'FORBIDDEN');
  const nodes = await collection();
  const existing = await nodes.findOne({ path: value });
  if (!existing) throw new FsError(`No node at ${value}.`, 'NOT_FOUND');
  if (existing.kind === 'dir') {
    const child = await nodes.findOne({ parent: value }, { projection: { _id: 1 } });
    if (child && !recursive) throw new FsError('Directory is not empty.', 'NOT_EMPTY');
  }
  if (recursive) {
    await nodes.deleteMany({
      $or: [{ path: value }, { path: { $regex: `^${escapeRegex(value)}/` } }],
    });
  } else {
    await nodes.deleteOne({ path: value });
  }
}

/**
 * Prefix rewrite. Mongo can do this atomically in a replica-set transaction,
 * but a single-user shell does not need that yet; collisions are checked
 * before the bulk write and `ordered: true` stops at the first error.
 */
export async function moveNode(from, to) {
  const source = normalizePath(from);
  const destination = normalizePath(to);
  if (source === '/') throw new FsError('The root node cannot be moved.', 'FORBIDDEN');
  if (source === destination) return getNode(source);
  if (destination.startsWith(`${source}/`)) {
    throw new FsError('A directory cannot be moved inside itself.', 'BAD_PATH');
  }
  const nodes = await collection();
  if (!(await nodes.findOne({ path: source }))) {
    throw new FsError(`No node at ${source}.`, 'NOT_FOUND');
  }
  if (await nodes.findOne({ path: destination })) {
    throw new FsError(`${destination} already exists.`, 'ALREADY_EXISTS');
  }
  await ensureParents(nodes, destination);

  const prefix = `${escapeRegex(source)}/`;
  const docs = await nodes
    .find({ $or: [{ path: source }, { path: { $regex: `^${prefix}` } }] })
    .toArray();
  const updates = [];
  for (const doc of docs) {
    const next = destination + doc.path.slice(source.length);
    if (await nodes.findOne({ path: next }, { projection: { _id: 1 } })) {
      throw new FsError(`${next} already exists.`, 'ALREADY_EXISTS');
    }
    updates.push({
      updateOne: {
        filter: { _id: doc._id },
        update: {
          $set: {
            path: next,
            parent: parentOf(next),
            name: nameOf(next),
            updatedAt: new Date(),
          },
          $inc: { version: 1 },
        },
      },
    });
  }
  if (updates.length > 0) await nodes.bulkWrite(updates, { ordered: true });
  return getNode(destination);
}
