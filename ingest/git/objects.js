import { sha256Hex } from '../../lib/quickjs.manifest.js';
function gitObjectHash(alg){ let d=new Uint8Array(0); return { update(v){ const b=typeof v==='string'?new TextEncoder().encode(v):(v instanceof Uint8Array?v:new Uint8Array(v)); const n=new Uint8Array(d.length+b.length); n.set(d); n.set(b,d.length); d=n; return this; }, digest(enc){ const h=sha256Hex(d); if(enc==='buffer') { const out=new Uint8Array(h.length/2); for(let i=0;i<out.length;i++) out[i]=parseInt(h.slice(i*2,i*2+2),16); return out; } return enc==='hex'?h:h; } }; }

/** Git object type names by pack type code. */
export const TYPE_NAMES = {
  1: 'commit',
  2: 'tree',
  3: 'blob',
  4: 'tag',
};

/** Reverse lookup used when hashing parsed objects. */
export const TYPE_CODES = {
  commit: 1,
  tree: 2,
  blob: 3,
  tag: 4,
};

/**
 * Hash one Git object: `<type> <size>\0<data>`.
 * @param {string} type - Object type (`commit`, `tree`, `blob`, `tag`).
 * @param {Buffer} data - Object payload.
 * @param {string} [algorithm] - Hash algorithm (`sha1` or `sha256`).
 * @returns {string} Lowercase hexadecimal object id.
 */
export function objectHash(type, data, algorithm = 'sha1') {
  const header = Buffer.from(`${type} ${data.length}\0`, 'utf8');
  return gitObjectHash(algorithm).update(header).update(data).digest('hex');
}

/**
 * Parse a commit object.
 * @param {Buffer} data - Commit payload.
 * @returns {{tree: string|null, parents: string[], author: Object|null, committer: Object|null, message: string}}
 */
export function parseCommit(data) {
  const text = data.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split >= 0 ? text.slice(0, split) : text;
  const message = split >= 0 ? text.slice(split + 2) : '';
  const out = { tree: null, parents: [], author: null, committer: null, message };
  for (const line of head.split('\n')) {
    if (line.startsWith('tree ')) out.tree = line.slice(5).trim();
    else if (line.startsWith('parent ')) out.parents.push(line.slice(7).trim());
    else if (line.startsWith('author ')) out.author = parseSignature(line.slice(7));
    else if (line.startsWith('committer ')) out.committer = parseSignature(line.slice(10));
  }
  return out;
}

/**
 * Parse a tag object.
 * @param {Buffer} data - Tag payload.
 * @returns {{object: string|null, type: string|null, tag: string|null, tagger: Object|null, message: string}}
 */
export function parseTag(data) {
  const text = data.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split >= 0 ? text.slice(0, split) : text;
  const message = split >= 0 ? text.slice(split + 2) : '';
  const out = { object: null, type: null, tag: null, tagger: null, message };
  for (const line of head.split('\n')) {
    if (line.startsWith('object ')) out.object = line.slice(7).trim();
    else if (line.startsWith('type ')) out.type = line.slice(5).trim();
    else if (line.startsWith('tag ')) out.tag = line.slice(4).trim();
    else if (line.startsWith('tagger ')) out.tagger = parseSignature(line.slice(7));
  }
  return out;
}

/**
 * Parse a tree object into entries.
 * @param {Buffer} data - Tree payload.
 * @returns {Array<{mode: string, type: string, name: string, sha: string}>}
 */
export function parseTree(data) {
  const entries = [];
  let p = 0;
  while (p < data.length) {
    const sp = data.indexOf(32, p); // space after mode
    if (sp < 0) break;
    const nul = data.indexOf(0, sp); // NUL after name
    if (nul < 0) break;
    const mode = data.subarray(p, sp).toString();
    const name = data.subarray(sp + 1, nul).toString('utf8');
    const sha = data.subarray(nul + 1, nul + 21).toString('hex');
    const type = mode === '40000' ? 'tree' : mode === '160000' ? 'commit' : 'blob';
    entries.push({ mode, type, name, sha });
    p = nul + 21;
  }
  return entries;
}

/**
 * Parse `Name <email> 1700000000 +0000`.
 * @param {string} value - Signature line without the field prefix.
 * @returns {{name?: string, email?: string, time?: number, tz?: string, raw?: string}}
 */
export function parseSignature(value) {
  const m = value.match(/^(.*) <(.*)> (\d+) ([+-]\d+)$/);
  if (!m) return { raw: value };
  return { name: m[1], email: m[2], time: Number(m[3]), tz: m[4] };
}
