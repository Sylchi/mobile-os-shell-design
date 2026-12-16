import * as std from 'qjs:std';
import { DB, MAX_FETCH_ATTEMPTS } from "./db.js";
import { GitHubAPI } from "./github.js";
import { openRepository } from "./git/index.js";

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

/** Repos with at least this many files to fetch via one shallow Git pack. */
const GIT_CLONE_MIN_FILES = Number((std.getenv('GIT_CLONE_MIN_FILES')) || 100);

/** Give up on a smart-HTTP fetch after this long. */
const GIT_CLONE_TIMEOUT_MS = Number((std.getenv('GIT_CLONE_TIMEOUT_MS')) || 20 * 60 * 1000);

/** Above this many pending files the REST blob fallback is hopeless. */
const API_FALLBACK_MAX_FILES = Number((std.getenv('API_FALLBACK_MAX_FILES')) || 1000);

/** How many blobs to buffer before committing them to SQLite. */
const BLOB_BATCH_SIZE = 500;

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
    this.repositories = new Map();
  }

  /**
   * Fetch and index a repository once per process. The pack is kept in memory
   * by the pure-Node Git client, so tree fallback and blob fetching share it.
   * @param {Repo} repo - Repository.
   * @param {Object} [options] - Options.
   * @param {boolean} [options.fresh] - Ignore a cached repository.
   * @returns {Promise<import("./git/index.js").GitRepository>}
   */
  async repositoryFor(repo, { fresh = false } = {}) {
    const key = `${repo.full_name}@${repo.default_branch}`;
    const cached = this.repositories.get(key);
    if (cached && !fresh) return cached;
    const repository = await openRepository(`https://github.com/${repo.full_name}.git`, {
      token: this.api.token,
      branch: repo.default_branch,
      depth: 1,
      timeoutMs: GIT_CLONE_TIMEOUT_MS,
    });
    this.repositories.set(key, repository);
    return repository;
  }

  /** Drop a cached pack after a failed fetch. */
  forgetRepository(repo) {
    this.repositories.delete(`${repo.full_name}@${repo.default_branch}`);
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
   * Index a repo's full tree through the pure-Node Git object store.
   * @param {Repo} repo - Repo to index.
   * @returns {Promise<{entries: Array<Object>}>} Tree entries.
   */
  async indexTreeViaGit(repo) {
    try {
      console.log(`  shallow git fetch ${repo.full_name} (tree fallback)`);
      const repository = await this.repositoryFor(repo, { fresh: true });
      const entries = await repository.listTree(repo.default_branch);
      console.log(`  ${entries.length} entries from Git tree`);
      return { entries };
    } catch (error) {
      this.forgetRepository(repo);
      throw error;
    }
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
        if (this.isPermanentGitError(error.message)) {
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
   * Fetch contents from the pure-Node Git pack.
   * @param {Repo} repo - Repo to fetch.
   * @param {Array<TreeEntry>} pending - Pending entries.
   * @returns {Promise<{fetched: number, missing: number}>} Fetched and missing counts.
   */
  async fetchContentsViaGit(repo, pending) {
    try {
      console.log(`  ${repo.full_name} (${pending.length} files)`);
      const repository = await this.repositoryFor(repo);
      let fetched = 0;
      let missing = 0;
      let batch = [];

      for (const entry of pending) {
        const content = await repository.readBlob(entry.sha);
        if (!content) {
          missing++;
          continue;
        }
        batch.push({ sha: entry.sha, content, size: content.length });
        if (batch.length >= BLOB_BATCH_SIZE) {
          await this.db.insertBlobs(batch);
          fetched += batch.length;
          batch = [];
        }
      }

      if (batch.length > 0) {
        await this.db.insertBlobs(batch);
        fetched += batch.length;
      }

      return { fetched, missing };
    } catch (error) {
      this.forgetRepository(repo);
      throw error;
    }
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


