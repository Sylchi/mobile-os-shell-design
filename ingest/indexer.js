import { DB, MAX_FETCH_ATTEMPTS } from "./db.js";
import { GitHubAPI } from "./github.js";
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * File extensions to skip (binary files).
 * @type {Set<string>}
 */
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".svg",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".zip", ".tar",
  ".gz", ".rar", ".7z", ".exe", ".dll", ".so", ".dylib",
  ".bin", ".dat", ".db", ".sqlite", ".woff", ".woff2",
  ".ttf", ".eot", ".mp3", ".mp4", ".avi", ".mov", ".wav",
]);

/** Maximum file size to fetch (1MB). */
const MAX_BLOB_SIZE = 1_000_000;

/** Repos with at least this many files to fetch via one shallow Git clone. */
const GIT_CLONE_MIN_FILES = Number((process.env.GIT_CLONE_MIN_FILES) || 100);

/** Give up on a clone/fetch after this long. */
const GIT_CLONE_TIMEOUT_MS = Number((process.env.GIT_CLONE_TIMEOUT_MS) || 20 * 60 * 1000);

/** Above this many pending files the REST blob fallback is hopeless. */
const API_FALLBACK_MAX_FILES = Number((process.env.API_FALLBACK_MAX_FILES) || 1000);

/** How many blobs to buffer before committing them to Mongo. */
const BLOB_BATCH_SIZE = 50;

/** One `git cat-file --batch` call never buffers more than this many bytes. */
const CAT_FILE_BATCH_BYTES = 64 * 1024 * 1024;

/** One `git cat-file --batch` call never requests more than this many objects. */
const CAT_FILE_BATCH_ENTRIES = 500;

function run(cmd, args, { cwd, env, stdin, timeoutMs, maxBuffer = 64 * 1024 * 1024, allowExitCodes = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (stdin != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
    const out = [];
    const err = [];
    let outBytes = 0;
    let errBytes = 0;
    let overflow = false;
    const timer = timeoutMs ? setTimeout(() => {
      child.kill('SIGKILL');
      const error = new Error(`${cmd} ${args[0] || ''} timed out after ${timeoutMs}ms`);
      error.timedOut = true;
      reject(error);
    }, timeoutMs) : null;
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes <= maxBuffer) out.push(chunk);
      else overflow = true;
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= maxBuffer) err.push(chunk);
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString('utf8');
      if (overflow) {
        const error = new Error(`${cmd} ${args[0] || ''} output exceeded ${maxBuffer} bytes`);
        error.code = code;
        error.stderr = stderr;
        error.overflow = true;
        reject(error);
        return;
      }
      if (code === 0 || allowExitCodes.includes(code)) {
        resolve({ stdout, stderr, code });
        return;
      }
      const error = new Error(`${cmd} ${args[0] || ''} failed (${code}): ${stderr.trim().slice(0, 500)}`);
      error.code = code;
      error.stderr = stderr;
      reject(error);
    });
  });
}

/**
 * Split blobs into chunks that stay under a byte and entry budget. Sizes come
 * from the tree listing, so no blob body is read until its chunk is fetched.
 * @param {Array<TreeEntry>} entries - Blobs with known sizes.
 * @returns {Array<Array<TreeEntry>>} Bounded chunks.
 */
export function splitBlobChunks(entries) {
  const chunks = [];
  let current = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = Math.min(entry.size ?? 0, MAX_BLOB_SIZE);
    if (current.length > 0 && (bytes + size > CAT_FILE_BATCH_BYTES || current.length >= CAT_FILE_BATCH_ENTRIES)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Parse `git cat-file --batch` output. Each record is `<oid> <type> <size>\n`
 * followed by exactly `size` bytes and one newline; missing objects have a
 * two-field header. Returns only non-empty blob bodies within the size limit.
 * @param {Buffer} stdout - Raw child output.
 * @returns {Array<{sha: string, content: Buffer, size: number}>} Blobs.
 */
export function parseCatFileBatch(stdout) {
  const blobs = [];
  let pos = 0;
  while (pos < stdout.length) {
    const nl = stdout.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = stdout.toString('utf8', pos, nl);
    pos = nl + 1;
    const fields = header.split(' ');
    if (fields.length < 3 || fields[1] === 'missing') continue;
    const size = Number(fields[2]);
    if (!Number.isFinite(size) || size < 0) break;
    if (fields[1] !== 'blob' || size === 0 || size > MAX_BLOB_SIZE) {
      pos += size + 1;
      continue;
    }
    if (pos + size + 1 > stdout.length) break;
    blobs.push({ sha: fields[0], content: Buffer.from(stdout.subarray(pos, pos + size)), size });
    pos += size + 1;
  }
  return blobs;
}

/**
 * Result of one fetch pass, recorded against the repo as an attempt.
 * @typedef {Object} FetchOutcome
 * @property {number} fetched - Number of blobs fetched.
 * @property {string} status - Outcome status.
 * @property {string|null} error - Failure reason.
 */

/**
 * GitHub indexer: file-tree indexing and content fetching through shallow
 * pure-Node Git fetches and content-addressable blob storage.
 */
export class Indexer {
  /**
   * @param {DB} db - SQLite store.
   * @param {GitHubAPI} api - GitHub API client.
   */
  constructor(db, api) {
    this.db = db;
    this.api = api;
  }

  async withGitClone(repo, { blobs = false } = {}, fn) {
    if (typeof blobs === 'function') { fn = blobs; blobs = false; }
    const dir = await mkdtemp(join(tmpdir(), 'orbit-git-'));
    const url = `https://github.com/${repo.full_name}.git`;
    const gitEnv = this.api.token ? {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${this.api.token}`).toString('base64')}`,
    } : {};
    const args = [
      '-c', 'advice.detachedHead=false',
      'clone', '--quiet', '--depth=1', '--no-checkout',
      '--single-branch', '--branch', repo.default_branch,
    ];
    if (!blobs) args.push('--filter=blob:none');
    args.push(url, dir);
    try {
      await run('git', args, { env: gitEnv, timeoutMs: GIT_CLONE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Index a repo's full tree.
   * @param {Repo} repo - Repo to index.
   * @param {boolean} [force=false] - Force re-index even when unchanged.
   * @param {boolean} [branchRetry=false] - Internal flag for branch retries.
   * @returns {Promise<number>} Number of tree entries saved.
   */
  async indexTree(repo, force = false, branchRetry = false) {
    const owner = repo.owner;
    const name = repo.name;

    try {
      const { commitSha, treeSha } = await this.api.getDefaultBranchTree(
        owner,
        name,
        repo.default_branch
      );

      if (!force && repo.tree_sha === treeSha) {
        console.log(`Unchanged: ${repo.full_name}`);
        await this.db.updateTreeSha(repo.id, commitSha, treeSha);
        return 0;
      }

      console.log(`Indexing tree: ${repo.full_name}`);

      let entries;

      const treeResult = await this.api.getTree(owner, name, treeSha);

      if (treeResult.truncated) {
        const gitResult = await this.indexTreeViaGit(repo);
        entries = gitResult.entries;
      } else {
        entries = treeResult.entries;
      }

      await this.db.insertTreeBatch(
        repo.id,
        entries.map((e) => ({
          path: e.path,
          mode: e.mode,
          type: e.type,
          sha: e.sha,
          size: e.size ?? null,
        }))
      );

      await this.db.updateTreeSha(repo.id, commitSha, treeSha);

      console.log(`  ${entries.length} entries saved`);
      return entries.length;
    } catch (error) {
      if (error.status === 404) {
        console.log(`Not found: ${repo.full_name}`);
        await this.db.updateTreeSha(repo.id, "", "");
        await this.db.markContentFetched(repo.id, "repository not found (404)");
        return 0;
      }

      if (error.status === 403 && !/rate limit/i.test(error.message)) {
        console.log(`Forbidden: ${repo.full_name}`);
        await this.db.markContentFetched(repo.id, `forbidden (403): ${error.message}`);
        return 0;
      }

      if (error.status === 422 && /branch/i.test(error.message) && !branchRetry) {
        const info = await this.api.getRepo(owner, name);
        if (info?.default_branch) {
          console.log(
            `  branch "${repo.default_branch}" not found for ${repo.full_name}; using "${info.default_branch}"`
          );
          await this.db.setDefaultBranch(repo.id, info.default_branch);
          return this.indexTree({ ...repo, default_branch: info.default_branch }, force, true);
        }
      }

      console.error(`Failed to index ${repo.full_name}:`, error.message);
      throw error;
    }
  }

  /**
   * Index a repo's full tree via a shallow git clone (no blob download).
   * @param {Repo} repo - Repo to index.
   * @returns {Promise<{entries: Array<Object>}>} Tree entries.
   */
  async indexTreeViaGit(repo) {
    console.log(`  shallow git fetch ${repo.full_name} (tree fallback)`);
    return this.withGitClone(repo, { blobs: false }, async (dir) => {
      const { stdout } = await run('git', ['ls-tree', '-r', '-l', '-z', 'HEAD'], {
        cwd: dir,
        timeoutMs: GIT_CLONE_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
      });
      const entries = [];
      for (const record of stdout.toString('utf8').split('\0')) {
        if (!record) continue;
        const tab = record.indexOf('\t');
        if (tab < 0) continue;
        const meta = record.slice(0, tab);
        const filePath = record.slice(tab + 1);
        const m = meta.match(/^(\d+)\s+(\S+)\s+([0-9a-f]+)\s+(.+)$/);
        if (!m) continue;
        const sizeText = m[4].trim();
        entries.push({
          path: filePath,
          mode: m[1],
          type: m[2],
          sha: m[3],
          size: sizeText === '-' ? null : Number(sizeText),
        });
      }
      console.log(`  ${entries.length} entries from Git tree`);
      return { entries };
    });
  }

  /**
   * Fetch contents for a repository and record the attempt.
   * @param {Repo} repo - Repo to fetch.
   * @returns {Promise<number>} Number of blobs fetched.
   */
  async fetchContents(repo) {
    const started = Date.now();

    try {
      const outcome = await this.runFetchContents(repo);
      await this.db.recordAttempt(repo.id, outcome.status, outcome.error, Date.now() - started);
      return outcome.fetched;
    } catch (error) {
      await this.db.recordAttempt(repo.id, "error", error.message, Date.now() - started);
      throw error;
    }
  }

  /**
   * The fetch pipeline itself; reports what happened so fetchContents can
   * record the attempt.
   * @param {Repo} repo - Repo to fetch.
   * @returns {Promise<FetchOutcome>} Outcome.
   */
  async runFetchContents(repo) {
    await this.indexTree(repo);

    const refreshed = await this.db.getRepoByFullName(repo.full_name);

    if (refreshed?.content_fetched_at) {
      console.log(`  skipped: ${refreshed.last_error ?? "already fetched"}`);
      return {
        fetched: 0,
        status: refreshed.last_status ?? "unavailable",
        error: refreshed.last_error,
      };
    }

    if (refreshed && refreshed.attempts >= MAX_FETCH_ATTEMPTS) {
      const reason = `gave up after ${refreshed.attempts} attempts: ${
        refreshed.last_error ?? "unknown error"
      }`;
      console.warn(`  ${reason}`);
      await this.db.markContentFetched(repo.id, reason);
      return { fetched: 0, status: "gave-up", error: reason };
    }

    const MAX_ATTEMPTS = 2;
    let totalFetched = 0;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const entries = await this.db.getBlobEntries(repo.id);
      const eligible = entries.filter((entry) => this.isEligible(entry));
      const existing = await this.db.existingShas(eligible.map((entry) => entry.sha));
      const pending = eligible.filter((entry) => !existing.has(entry.sha));

      console.log(
        `Fetching contents: ${repo.full_name} (${entries.length} files, ${pending.length} to fetch)`
      );

      if (pending.length === 0) {
        await this.db.markContentFetched(repo.id);
        console.log(`  ${totalFetched} files fetched`);
        return {
          fetched: totalFetched,
          status: entries.length === 0 ? "empty" : "fetched",
          error: null,
        };
      }

      if (pending.length < GIT_CLONE_MIN_FILES) {
        const apiFetched = await this.fetchContentsViaApi(repo, pending);
        return { fetched: totalFetched + apiFetched, status: "fetched", error: null };
      }

      try {
        const { fetched, missing } = await this.fetchContentsViaGit(repo, pending);
        totalFetched += fetched;

        if (missing > 0 && attempt < MAX_ATTEMPTS) {
          console.warn(`  ${missing} blob(s) missing from clone; re-indexing and retrying`);
          await this.indexTree(repo, true);
          continue;
        }

        if (missing > 0) {
          console.warn(`  ${missing} blob(s) still missing after re-index; marking done`);
        }

        await this.db.markContentFetched(repo.id);
        console.log(`  ${totalFetched} files fetched (git)`);
        return {
          fetched: totalFetched,
          status: missing > 0 ? "partial" : "fetched",
          error: missing > 0 ? `${missing} blob(s) missing from clone` : null,
        };
      } catch (error) {
        if (this.isPermanentGitError(error.message || error.stderr || '')) {
          console.error(`  ${repo.full_name} is unavailable: ${error.message}`);
          await this.db.markContentFetched(repo.id, error.message);
          return { fetched: totalFetched, status: "unavailable", error: error.message };
        }

        if (error?.timedOut || pending.length >= API_FALLBACK_MAX_FILES) {
          console.error(`  git fetch failed for ${repo.full_name}: ${error.message}; will resume next attempt`);
          throw error;
        }

        console.error(`  git fetch failed for ${repo.full_name}: ${error.message}; falling back to API`);
        const apiFetched = await this.fetchContentsViaApi(repo, pending);
        return { fetched: totalFetched + apiFetched, status: "fetched", error: null };
      }
    }

    return { fetched: totalFetched, status: "partial", error: null };
  }

  /**
   * True when a tree entry is a text file small enough to store.
   * @param {TreeEntry} entry - Tree entry.
   * @returns {boolean} True when eligible.
   */
  isEligible(entry) {
    if (entry.size && entry.size > MAX_BLOB_SIZE) return false;
    return !BINARY_EXTENSIONS.has(this.getExtension(entry.path));
  }

  /**
   * Clone failures that will never succeed on retry.
   * @param {string} message - Error message.
   * @returns {boolean} True when permanent.
   */
  isPermanentGitError(message) {
    return /not found|could not read Username|authentication failed|access denied|is disabled|does not appear to be a git repository/i.test(
      message
    );
  }

  /**
   * Fetch contents one blob at a time through the REST API.
   * @param {Repo} repo - Repo to fetch.
   * @param {Array<TreeEntry>} pending - Pending entries.
   * @returns {Promise<number>} Number of blobs fetched.
   */
  async fetchContentsViaApi(repo, pending) {
    let fetched = 0;
    let failed = 0;
    let consecutiveFailures = 0;

    for (const entry of pending) {
      try {
        const content = await this.api.getBlob(repo.owner, repo.name, entry.sha);
        if (content !== null) {
          await this.db.insertBlob(entry.sha, content, "utf-8", content.length);
          fetched++;
        }
        consecutiveFailures = 0;
      } catch (error) {
        failed++;
        consecutiveFailures++;
        console.error(`  Failed to fetch blob ${entry.sha}:`, error.message);

        if (consecutiveFailures >= 10) {
          throw new Error(
            `${consecutiveFailures} consecutive blob failures for ${repo.full_name}`
          );
        }
      }
    }

    if (failed > 0) {
      throw new Error(`${failed} blob(s) failed for ${repo.full_name}`);
    }

    await this.db.markContentFetched(repo.id);
    console.log(`  ${fetched} files fetched`);
    return fetched;
  }

  /**
   * Fetch contents via a shallow git clone and stream blobs by sha.
   * No in-memory pack cache; blobs are batched to Mongo and released.
   * @param {Repo} repo - Repo to fetch.
   * @param {Array<TreeEntry>} pending - Pending entries.
   * @returns {Promise<{fetched: number, missing: number}>} Fetched and missing counts.
   */
  async fetchContentsViaGit(repo, pending) {
    console.log(`  ${repo.full_name} (${pending.length} files)`);
    const seen = new Set();
    const entries = pending.filter((entry) => {
      if (seen.has(entry.sha)) return false;
      seen.add(entry.sha);
      return true;
    });
    return this.withGitClone(repo, { blobs: true }, async (dir) => {
      let fetched = 0;
      let batch = [];
      const flush = async () => {
        if (batch.length === 0) return;
        await this.db.insertBlobs(batch);
        fetched += batch.length;
        batch = [];
      };

      for (const chunk of splitBlobChunks(entries)) {
        const stdin = chunk.map((entry) => `${entry.sha}\n`).join('');
        const { stdout } = await run('git', ['cat-file', '--batch'], {
          cwd: dir,
          stdin,
          timeoutMs: 120000,
          maxBuffer: CAT_FILE_BATCH_BYTES + chunk.length * 512,
        });
        for (const blob of parseCatFileBatch(stdout)) {
          batch.push(blob);
          if (batch.length >= BLOB_BATCH_SIZE) await flush();
        }
      }
      await flush();
      return { fetched, missing: entries.length - fetched };
    });
  }

  /**
   * Get file extension from path.
   * @param {string} path - File path.
   * @returns {string} Lowercase extension with dot.
   */
  getExtension(path) {
    const lastDot = path.lastIndexOf(".");
    if (lastDot === -1) return "";
    return path.substring(lastDot).toLowerCase();
  }
}

/**
 * Discover repositories via enumeration.
 * @param {DB} db - SQLite store.
 * @param {GitHubAPI} api - GitHub API client.
 * @param {number} [since=0] - Start repo ID.
 * @param {number} [limit=null] - Max repos to discover.
 * @returns {Promise<number>} Count of repos discovered.
 */
export async function discoverRepos(db, api, since = 0, limit = null) {
  let count = 0;
  let lastId = since;

  console.log(`Starting enumeration from ID: ${since}`);

  for await (const repos of api.enumerateRepos(since)) {
    for (const repo of repos) {
      try {
        await db.upsertRepoBasic(repo);
        lastId = repo.id;
        count++;

        if (count % 100 === 0) {
          console.log(`Discovered ${count} repos (last ID: ${lastId})`);
          await db.setState("last_repo_id", lastId.toString());
        }

        if (limit && count >= limit) {
          console.log(`Reached limit of ${limit} repos`);
          await db.setState("last_repo_id", lastId.toString());
          return count;
        }
      } catch (error) {
        console.error(`Failed to save repo ${repo.full_name}:`, error.message);
      }
    }

    await db.setState("last_repo_id", lastId.toString());
  }

  console.log(`Enumeration complete. Discovered ${count} repos`);
  await db.setState("last_repo_id", lastId.toString());
  return count;
}

/**
 * Discover repositories via search.
 * @param {DB} db - SQLite store.
 * @param {GitHubAPI} api - GitHub API client.
 * @param {string} query - Search query.
 * @param {number} [limit=1000] - Max results.
 * @returns {Promise<number>} Count of repos saved.
 */
export async function searchRepos(db, api, query, limit = 1000) {
  console.log(`Searching: ${query}`);
  const repos = await api.searchRepos(query, limit);
  console.log(`Found ${repos.length} repos`);

  let count = 0;
  for (const repo of repos) {
    try {
      await db.upsertRepo(repo);
      count++;
    } catch (error) {
      console.error(`Failed to save repo ${repo.full_name}:`, error.message);
    }
  }

  console.log(`Saved ${count} repos`);
  return count;
}


