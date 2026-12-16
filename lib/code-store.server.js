import { std } from './quickjs.manifest.js';
import { os } from './quickjs.manifest.js';
import { path, readBinaryFile, listDir, sha256Hex } from './quickjs.manifest.js';
import { getDataDb } from './mongo.server.js';

const CODE_COLLECTION = std.getenv('ORBIT_CODE_COLLECTION') || 'code_files';
const DEFAULT_ROOT = std.getenv('ORBIT_CODE_ROOT') || std.getcwd?.() || '/home/ken/mobile-os-shell-design';

function codeStoreSha256(buf) {
  return sha256Hex(buf);
}

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '').trim();
}

function shouldInclude(rel) {
  if (!rel) return false;
  if (rel.startsWith('.git/')) return false;
  if (rel.startsWith('node_modules/')) return false;
  if (rel.startsWith('backups/')) return false;
  if (rel.endsWith('.log')) return false;
  if (rel.includes('/.DS_Store')) return false;
  return true;
}

function walk(root, rel = '') {
  const abs = rel ? path.join(root, rel) : root;
  let names = [];
  try { names = listDir(abs).filter((n) => n !== '.' && n !== '..'); } catch { return []; }
  names.sort();
  const out = [];
  for (const name of names) {
    const childRel = rel ? `${rel}/${name}` : name;
    if (!shouldInclude(childRel)) continue;
    const childAbs = path.join(root, childRel);
    let st = null;
    try { st = os.stat(childAbs)[0] ?? os.stat(childAbs); } catch { st = null; }
    const mode = st?.mode ?? 0;
    const isDir = ((mode & 0o170000) === 0o040000);
    const isFile = ((mode & 0o170000) === 0o100000);
    if (isDir) out.push(...walk(root, childRel));
    else if (isFile) out.push(childRel);
  }
  return out;
}

export async function ensureCodeIndexes() {
  const db = await getDataDb();
  const col = db.collection(CODE_COLLECTION);
  await col.createIndexes([
    { key: { path: 1 }, unique: true, name: 'path_unique' },
    { key: { prefix: 1, path: 1 }, name: 'prefix_path' },
    { key: { updatedAt: -1 }, name: 'updated_desc' },
    { key: { sha256: 1 }, name: 'sha256' },
  ]).catch(() => {});
  return col;
}

export async function upsertCodeFile({ root = DEFAULT_ROOT, relPath, source = 'sync' }) {
  const rel = normalizePath(relPath);
  if (!rel) throw new Error('path required');
  const abs = path.join(root, rel);
  const buf = readBinaryFile(abs);
  const text = (() => { try { return new TextDecoder().decode(buf); } catch { return null; } })();
  const hash = codeStoreSha256(buf);
  const st = os.stat(abs)[0] ?? os.stat(abs);
  const now = new Date().toISOString();
  const prefix = rel.includes('/') ? rel.split('/')[0] : '';
  const doc = {
    _id: rel,
    path: rel,
    prefix,
    ext: rel.includes('.') ? rel.slice(rel.lastIndexOf('.')).toLowerCase() : '',
    size: buf.length,
    mtimeMs: st?.mtime ?? null,
    sha256: hash,
    text,
    // binary stored as base64 only when not utf8-decodable
    contentB64: text == null ? btoa(String.fromCharCode(...buf)) : null,
    source,
    root,
    updatedAt: now,
  };
  const db = await getDataDb();
  const col = db.collection(CODE_COLLECTION);
  const existing = await col.findOne({ _id: rel }, { projection: { sha256: 1 } }).catch(() => null);
  if (existing?.sha256 === hash) {
    await col.updateOne({ _id: rel }, { $set: { seenAt: now, source } }).catch(() => {});
    return { path: rel, sha256: hash, updated: false };
  }
  await col.updateOne(
    { _id: rel },
    { $set: { ...doc, seenAt: now }, $setOnInsert: { createdAt: now } },
    { upsert: true },
  );
  // keep small audit event (append-only)
  await db.collection('code_events').insertOne({ type: 'code.upsert', path: rel, sha256: hash, size: buf.length, source, at: now }).catch(() => {});
  return { path: rel, sha256: hash, updated: true };
}

export async function syncCodeToDb({ root = DEFAULT_ROOT, prefixes = null } = {}) {
  await ensureCodeIndexes();
  const files = walk(root).filter((rel) => !prefixes || prefixes.some((p) => rel === p || rel.startsWith(p.replace(/\/$/, '') + '/')));
  let updated = 0;
  let unchanged = 0;
  const errors = [];
  for (const rel of files) {
    try {
      const r = await upsertCodeFile({ root, relPath: rel, source: 'sync' });
      if (r.updated) updated++; else unchanged++;
    } catch (e) {
      errors.push({ path: rel, error: String(e?.message || e) });
    }
  }
  return { ok: errors.length === 0, root, count: files.length, updated, unchanged, errors: errors.slice(0, 20) };
}

export async function listCodeFiles({ prefix = '', q = '', limit = 200 } = {}) {
  const db = await getDataDb();
  const col = db.collection(CODE_COLLECTION);
  const filter = {};
  const p = normalizePath(prefix);
  if (p) filter.path = { $regex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` };
  const needle = String(q || '').trim();
  if (needle) filter.path = { ...(filter.path || {}), $regex: (filter.path?.$regex || '') + (filter.path?.$regex ? '' : '' ) };
  // simple query behavior
  const query = {};
  if (p) query.path = { $regex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` };
  if (needle) query.path = { $regex: needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const rows = await col.find(query, { projection: { text: 0, contentB64: 0 } }).sort({ path: 1 }).limit(Math.max(1, Math.min(1000, Number(limit) || 200))).toArray();
  return rows.map((r) => ({ path: r.path, size: r.size, sha256: r.sha256, updatedAt: r.updatedAt, ext: r.ext, prefix: r.prefix }));
}

export async function getCodeFile(relPath) {
  const db = await getDataDb();
  const col = db.collection(CODE_COLLECTION);
  const rel = normalizePath(relPath);
  const row = await col.findOne({ _id: rel });
  if (!row) return null;
  return {
    path: row.path,
    size: row.size,
    sha256: row.sha256,
    updatedAt: row.updatedAt,
    ext: row.ext,
    prefix: row.prefix,
    text: row.text,
    contentB64: row.contentB64,
  };
}

export async function searchCode({ q = '', limit = 50 } = {}) {
  const db = await getDataDb();
  const col = db.collection(CODE_COLLECTION);
  const needle = String(q || '').trim();
  if (!needle) return [];
  const rx = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rows = await col.find({ $or: [{ path: { $regex: rx, $options: 'i' } }, { text: { $regex: rx, $options: 'i' } }] }, { projection: { text: 0, contentB64: 0 } }).limit(Math.max(1, Math.min(200, Number(limit) || 50))).toArray();
  return rows.map((r) => ({ path: r.path, size: r.size, sha256: r.sha256, updatedAt: r.updatedAt }));
}

export async function codeStats() {
  const db = await getDataDb();
  const col = db.collection(CODE_COLLECTION);
  const [count, recent] = await Promise.all([
    col.countDocuments({}),
    col.find({}, { projection: { text: 0, contentB64: 0 } }).sort({ updatedAt: -1 }).limit(10).toArray(),
  ]);
  return { collection: CODE_COLLECTION, count, recent: recent.map((r) => ({ path: r.path, updatedAt: r.updatedAt, sha256: r.sha256, size: r.size })) };
}
