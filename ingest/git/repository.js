import { exists as existsSync } from '../../lib/quickjs.manifest.js';
import { GitError } from './errors.js';
import { parseCommit, parseTag, parseTree } from './objects.js';
import { fetchRemote, isRemoteSource } from './smart-http.js';
import { openLocalRepository } from './local.js';

/**
 * A Git object graph with refs: either fetched over smart HTTP or opened from
 * a local `.git` directory. Callers read commits, trees and blobs by object id
 * and never need a `git` executable.
 */
export class GitRepository {
  /**
   * @param {Object} options - Repository state.
   * @param {string} options.source - Original source.
   * @param {'remote'|'local'} options.kind - Repository kind.
   * @param {Object} options.store - Object store (`read`, `info`, `list`).
   * @param {Map<string, string>} options.refs - Advertised or on-disk refs.
   * @param {string|null} [options.headRef] - Symbolic HEAD target.
   * @param {string|null} [options.head] - HEAD object id.
   * @param {string} [options.hashAlgorithm] - `sha1` or `sha256`.
   */
  constructor({ source, kind, store, refs, headRef, head, hashAlgorithm = 'sha1' }) {
    this.source = source;
    this.kind = kind;
    this.store = store;
    this.refs = refs;
    this.headRef = headRef ?? null;
    this.head = head ?? null;
    this.hashAlgorithm = hashAlgorithm;
  }

  /**
   * Resolve a ref name, short branch/tag name or raw object id.
   * @param {string} ref - Ref or object id.
   * @returns {string|null}
   */
  resolveRef(ref) {
    if (!ref) return this.head ?? this.refs.get('HEAD') ?? null;
    if (/^[0-9a-f]{40,64}$/i.test(ref)) return ref.toLowerCase();
    if (this.refs.has(ref)) return this.refs.get(ref);
    if (this.refs.has(`refs/heads/${ref}`)) return this.refs.get(`refs/heads/${ref}`);
    if (this.refs.has(`refs/tags/${ref}`)) return this.refs.get(`refs/tags/${ref}`);
    return null;
  }

  /**
   * Read one object.
   * @param {string} sha - Object id.
   * @returns {Promise<{sha: string, type: string, size: number, data: Buffer}|null>}
   */
  async getObject(sha) {
    return this.store.read(sha);
  }

  /**
   * Read object metadata without necessarily inflating the payload.
   * @param {string} sha - Object id.
   * @returns {Promise<{sha: string, type: string, size: number}|null>}
   */
  async getInfo(sha) {
    return this.store.info(sha);
  }

  /**
   * Every object reachable in the fetched pack or local repository.
   * @returns {Array<{sha: string, type: string, size: number}>}
   */
  listObjects() {
    return this.store.list();
  }

  /**
   * Read a blob's raw bytes.
   * @param {string} sha - Blob object id.
   * @returns {Promise<Buffer|null>}
   */
  async readBlob(sha) {
    const object = await this.getObject(sha);
    return object?.type === 'blob' ? object.data : null;
  }

  /**
   * Peel tags until a commit (or tree) is reached.
   * @param {string} treeish - Ref name, commit id or tree id.
   * @returns {Promise<{commitSha: string, treeSha: string}|null>}
   */
  async resolveTreeish(treeish = 'HEAD') {
    let sha = this.resolveRef(treeish);
    if (!sha && /^[0-9a-f]{40,64}$/i.test(String(treeish))) sha = String(treeish).toLowerCase();
    if (!sha) throw new GitError(`Unknown revision "${treeish}" in ${this.source}`, { code: 'UNKNOWN_REVISION' });

    for (let depth = 0; depth < 16; depth++) {
      const object = await this.getObject(sha);
      if (!object) return null;
      if (object.type === 'commit') {
        const commit = parseCommit(object.data);
        if (!commit.tree) throw new GitError(`Commit ${sha} has no tree`);
        return { commitSha: sha, treeSha: commit.tree };
      }
      if (object.type === 'tree') return { commitSha: sha, treeSha: sha };
      if (object.type === 'tag') {
        const tag = parseTag(object.data);
        if (!tag.object) throw new GitError(`Tag ${sha} has no target`);
        sha = tag.object;
        continue;
      }
      throw new GitError(`Object ${sha} is a ${object.type}, not a commit or tree`);
    }
    throw new GitError(`Tag chain is too deep for ${treeish}`);
  }

  /**
   * Flatten a tree recursively into path-addressed entries.
   * @param {string} [treeish='HEAD'] - Ref, commit or tree.
   * @returns {Promise<Array<{path: string, mode: string, type: string, sha: string, size: number|null}>>}
   */
  async listTree(treeish = 'HEAD') {
    const resolved = await this.resolveTreeish(treeish);
    if (!resolved) return [];
    const entries = [];

    const walk = async (treeSha, prefix) => {
      const object = await this.getObject(treeSha);
      if (!object || object.type !== 'tree') {
        throw new GitError(`Expected tree ${treeSha} under "${prefix || '/'}"`);
      }
      for (const entry of parseTree(object.data)) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.type === 'tree') {
          await walk(entry.sha, path);
          continue;
        }
        let size = null;
        const info = await this.getInfo(entry.sha);
        if (info) size = info.size;
        entries.push({
          path,
          mode: entry.mode,
          type: entry.type,
          sha: entry.sha,
          size,
        });
      }
    };

    await walk(resolved.treeSha, '');
    return entries;
  }
}

/**
 * Open a repository from a remote URL or a local path.
 * @param {string} source - Remote URL, `owner/name`, or local path.
 * @param {Object} [options] - Transport options (token, branch, depth, allRefs, timeoutMs).
 * @returns {Promise<GitRepository>}
 */
export async function openRepository(source, options = {}) {
  const input = String(source ?? '').trim();
  if (!input) throw new GitError('No repository source was provided');

  if (!isRemoteSource(input) && existsSync(input)) {
    const local = await openLocalRepository(input, {
      hashAlgorithm: options.hashAlgorithm,
      maxCacheBytes: options.maxCacheBytes,
    });
    return new GitRepository({
      source: local.gitDir,
      kind: 'local',
      store: local,
      refs: local.refs,
      headRef: local.headRef,
      head: local.head,
      hashAlgorithm: options.hashAlgorithm ?? 'sha1',
    });
  }

  const remote = await fetchRemote(input, options);
  const pack = remote.pack;
  const store = {
    read: async (sha) => (pack ? pack.read(sha) : null),
    info: (sha) => (pack ? pack.info(sha) : null),
    list: () => (pack ? pack.list() : []),
  };
  return new GitRepository({
    source: remote.url,
    kind: 'remote',
    store,
    refs: remote.refs,
    headRef: remote.headRef,
    head: remote.head,
    hashAlgorithm: remote.hashAlgorithm,
  });
}

/** Alias that reads naturally at call sites fetching a remote. */
export const fetchRepository = openRepository;
