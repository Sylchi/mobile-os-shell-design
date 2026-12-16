import * as std from 'qjs:std'; import * as osmod from 'qjs:os'; import { readBinaryFile, readTextFile, listDir } from '../../lib/quickjs.manifest.js';
async function readFile(p,enc){ if(enc==='utf8'||enc==='utf-8') return readTextFile(p); return readBinaryFile(p); }
async function readdir(p,opts){ const names=listDir(p).filter(n=>n!=='.'&&n!=='..'); if(opts?.withFileTypes) return names.map(name=>{ let isDir=false; try{ const st=osmod.stat(p+'/'+name)[0]??osmod.stat(p+'/'+name); isDir=((st.mode&0o170000)===0o040000);}catch{} return {name,isDirectory:()=>isDir,isFile:()=>!isDir}; }); return names; }
import { exists as existsSync, readBinaryFile as _rb, readTextFile as _rt } from '../../lib/quickjs.manifest.js';
function readFileSync(p,enc){ if(enc==='utf8'||enc==='utf-8') return _rt(p); return _rb(p); }
import { path } from '../../lib/quickjs.manifest.js';
const join = path.join; const resolve = path.resolve;
import { inflateSync } from '../../lib/quickjs.manifest.js';
import { PackFile } from './pack.js';
import { GitError } from './errors.js';

/**
 * Find the real Git directory for a worktree or bare repository.
 * @param {string} source - Path on disk.
 * @returns {string}
 */
function resolveGitDir(source) {
  const root = resolve(source);
  const dotGit = join(root, '.git');
  if (existsSync(join(dotGit, 'HEAD')) && existsSync(join(dotGit, 'objects'))) return dotGit;
  if (existsSync(join(root, 'HEAD')) && existsSync(join(root, 'objects'))) return root;
  throw new GitError(`Not a Git repository: ${source}`, { code: 'NOT_A_REPOSITORY' });
}

/**
 * Read one loose object file.
 * @param {string} file - Path under objects/xx/yyyy.
 * @returns {{type: string, size: number, data: Buffer}}
 */
function readLooseObject(file) {
  let raw;
  try {
    raw = inflateSync(readFileSync(file));
  } catch (error) {
    throw new GitError(`Could not read loose object ${file}: ${error.message}`, { cause: error });
  }
  const nul = raw.indexOf(0);
  if (nul < 0) throw new GitError(`Invalid loose object ${file}`);
  const header = raw.subarray(0, nul).toString('utf8');
  const [type, sizeText] = header.split(' ');
  const size = Number(sizeText);
  const data = raw.subarray(nul + 1);
  if (!Number.isFinite(size) || size !== data.length) {
    throw new GitError(`Loose object ${file} has a bad size header`);
  }
  return { type, size, data };
}

/**
 * Read all refs: packed-refs plus loose files under refs/.
 * @param {string} gitDir - Git directory.
 * @returns {Promise<Map<string, string>>}
 */
async function readRefs(gitDir) {
  const refs = new Map();
  const packedPath = join(gitDir, 'packed-refs');
  if (existsSync(packedPath)) {
    const text = await readFile(packedPath, 'utf8');
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const space = line.indexOf(' ');
      if (space < 0) continue;
      refs.set(line.slice(space + 1).trim(), line.slice(0, space).trim());
    }
  }

  const walk = async (dir, prefix) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const name = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(full, name);
      } else if (entry.isFile()) {
        const value = (await readFile(full, 'utf8')).trim();
        if (value) refs.set(name, value);
      }
    }
  };
  await walk(join(gitDir, 'refs'), 'refs');

  // Resolve symbolic refs such as `ref: refs/heads/main`.
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const [name, value] of refs) {
      if (!value.startsWith('ref: ')) continue;
      const target = value.slice(5).trim();
      const resolved = refs.get(target);
      if (resolved && !resolved.startsWith('ref: ')) {
        refs.set(name, resolved);
        changed = true;
      }
    }
    if (!changed) break;
  }

  return refs;
}

/**
 * Git directory backed by loose objects and pack files. Used when the ingest
 * script is pointed at a path instead of an HTTP remote.
 */
export class LocalRepository {
  /**
   * @param {string} source - Repository path.
   * @param {Object} [options] - Options.
   * @param {string} [options.hashAlgorithm] - `sha1` or `sha256`.
   * @param {number} [options.maxCacheBytes] - Per-pack cache budget.
   */
  constructor(source, options = {}) {
    if ((options.hashAlgorithm ?? 'sha1') !== 'sha1') {
      throw new GitError('SHA-256 repositories are not supported by this client', {
        code: 'UNSUPPORTED_HASH',
      });
    }
    this.source = source;
    this.gitDir = resolveGitDir(source);
    this.options = options;
    this.packs = [];
    this.loose = new Map();
    this.refs = new Map();
    this.headRef = null;
    this.head = null;
  }

  /** Load refs, packs and the loose-object index. */
  async load() {
    this.refs = await readRefs(this.gitDir);
    const headPath = join(this.gitDir, 'HEAD');
    if (existsSync(headPath)) {
      const value = (await readFile(headPath, 'utf8')).trim();
      if (value.startsWith('ref: ')) {
        this.headRef = value.slice(5).trim();
        this.head = this.refs.get(this.headRef) ?? null;
      } else if (/^[0-9a-f]{40,64}$/i.test(value)) {
        this.head = value.toLowerCase();
      }
    }
    if (this.head) this.refs.set('HEAD', this.head);

    const packDir = join(this.gitDir, 'objects', 'pack');
    if (existsSync(packDir)) {
      const entries = await readdir(packDir).catch(() => []);
      for (const entry of entries) {
        if (!entry.endsWith('.pack')) continue;
        const buffer = await readFile(join(packDir, entry));
        const pack = await PackFile.open(buffer, {
          hashAlgorithm: this.options.hashAlgorithm,
          maxCacheBytes: this.options.maxCacheBytes,
        });
        this.packs.push(pack);
      }
    }

    const objectsDir = join(this.gitDir, 'objects');
    if (existsSync(objectsDir)) {
      const dirs = await readdir(objectsDir, { withFileTypes: true }).catch(() => []);
      for (const dir of dirs) {
        if (!dir.isDirectory() || dir.name === 'pack' || dir.name === 'info') continue;
        if (!/^[0-9a-f]{2}$/i.test(dir.name)) continue;
        const files = await readdir(join(objectsDir, dir.name)).catch(() => []);
        for (const file of files) {
          if (file.endsWith('.pack') || file.endsWith('.idx')) continue;
          const sha = `${dir.name}${file}`.toLowerCase();
          if (/^[0-9a-f]{40,64}$/.test(sha)) {
            this.loose.set(sha, join(objectsDir, dir.name, file));
          }
        }
      }
    }
  }

  /** @param {string} sha */
  async read(sha) {
    const loosePath = this.loose.get(sha);
    if (loosePath) {
      const object = readLooseObject(loosePath);
      return { sha, ...object };
    }
    for (const pack of this.packs) {
      const object = await pack.read(sha);
      if (object) return object;
    }
    return null;
  }

  /** @param {string} sha */
  info(sha) {
    if (this.loose.has(sha)) {
      const object = readLooseObject(this.loose.get(sha));
      return { sha, type: object.type, size: object.size };
    }
    for (const pack of this.packs) {
      const info = pack.info(sha);
      if (info) return info;
    }
    return null;
  }

  /** Every loose and packed object. */
  list() {
    const out = [];
    for (const pack of this.packs) out.push(...pack.list());
    for (const [sha, file] of this.loose) {
      const object = readLooseObject(file);
      out.push({ sha, type: object.type, size: object.size });
    }
    return out;
  }
}

/**
 * Open a local repository path.
 * @param {string} source - Path to a worktree or bare repository.
 * @param {Object} [options] - Options.
 * @returns {Promise<LocalRepository>}
 */
export async function openLocalRepository(source, options) {
  const repository = new LocalRepository(source, options);
  await repository.load();
  return repository;
}
