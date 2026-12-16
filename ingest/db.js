import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';

/**
 * A discovered GitHub repository with full metadata.
 * @typedef {Object} Repo
 * @property {number} id - GitHub repository id (the document id).
 * @property {string|null} node_id - GitHub node ID.
 * @property {string} full_name - "owner/name".
 * @property {string} owner - Owner login.
 * @property {string} name - Repository name.
 * @property {string|null} description - Repository description.
 * @property {string|null} language - Primary language.
 * @property {number} stars - Star count.
 * @property {number} forks - Fork count.
 * @property {number} size_kb - Size in KB.
 * @property {string} default_branch - Default branch name.
 * @property {Array<string>} topics - Topic names.
 * @property {string|null} license - License SPDX id.
 * @property {string|null} created_at - Created at ISO string.
 * @property {string|null} updated_at - Updated at ISO string.
 * @property {string|null} pushed_at - Last push ISO string.
 * @property {string|null} commit_sha - Last commit SHA.
 * @property {string|null} tree_sha - Last indexed tree SHA.
 * @property {string|null} html_url - Repository URL.
 * @property {number} discovered_at - Discovery timestamp.
 * @property {number|null} tree_indexed_at - Tree indexing timestamp.
 * @property {number|null} content_fetched_at - Content fetch timestamp.
 * @property {number|null} metadata_at - Metadata enrichment timestamp.
 * @property {boolean} is_archived - Archived flag.
 * @property {boolean} is_empty - Empty repository flag.
 * @property {boolean} is_disabled - Disabled flag.
 */

/**
 * Full GitHub metadata as returned by the search API or GraphQL.
 * @typedef {Object} RepoMetadata
 * @property {string|null} node_id - GitHub node ID.
 * @property {number|null} stars - Star count.
 * @property {number|null} forks - Fork count.
 * @property {number|null} size_kb - Size in KB.
 * @property {string|null} language - Primary language.
 * @property {string|null} default_branch - Default branch name.
 * @property {string|null} description - Repository description.
 * @property {string|null} license - License SPDX id.
 * @property {Array<string>} [topics] - Topic names.
 * @property {string|null} pushed_at - Last push ISO string.
 * @property {boolean} is_archived - Archived flag.
 * @property {boolean} is_empty - Empty repository flag.
 * @property {boolean} is_disabled - Disabled flag.
 */

/**
 * A file tree entry: path, git mode, type and blob SHA.
 * @typedef {Object} TreeEntry
 * @property {number} repo_id - Owning repo id.
 * @property {string} path - Repo-relative path.
 * @property {string} mode - Git mode (e.g. "100644").
 * @property {string} type - Entry type ("blob" or "tree").
 * @property {string} sha - Blob or tree SHA.
 * @property {number|null} size - Blob size in bytes.
 */

/**
 * Content-addressable blob record.
 * @typedef {Object} Blob
 * @property {string} sha - Blob SHA.
 * @property {Object|String|null} content - Blob content.
 * @property {string} encoding - Content encoding.
 * @property {number} size - Blob size.
 */

/** Maximum fetch attempts before a repo is marked done with the last error. */
export const MAX_FETCH_ATTEMPTS = 6;

/** Base delay between retries; grows linearly with the attempt count (ms). */
const RETRY_BACKOFF_STEP_MS = 5 * 60 * 1000;

/**
 * Shared MongoDB connection factory used by every store in this project.
 */
async function connect() {
  const client = createMongoClient({ maxPoolSize: 20 });
  await client.connect();
  return client.db(DB_NAME);
}

/**
 * A secret record in the `secrets` collection.
 * @typedef {Object} SecretDoc
 * @property {string} _id - Secret name, e.g. "github_token" or "github.com/octocat".
 * @property {string} [domain] - Domain it belongs to, e.g. "github.com".
 * @property {string} type - Kind of secret: password, token, api-key, oauth-client,
 *   oauth-tokens, service-account, note.
 * @property {string} [username] - Account/username the credential is for.
 * @property {*} value - The secret value (string or object).
 * @property {Object} [meta] - Free-form extra metadata.
 * @property {Date} createdAt - First write time.
 * @property {Date} updatedAt - Last write time.
 */

/**
 * Secret store backed by the `secrets` collection. Every credential
 * (API tokens, OAuth material, site passwords) lives here, not on disk.
 * Each secret carries domain/type/username metadata so the store doubles as
 * the machine's credential directory.
 */
export class Secrets {
  /** @private */
  col;

  /** @private */
  client;

  /**
   * @param {object} db - Connected database.
   * @param {object} client - Underlying client.
   */
  constructor(db, client) {
    this.col = db.collection("secrets");
    this.client = client;
  }

  /**
   * Open the secret store.
   * @returns {Promise<Secrets>} Ready instance.
   */
  static async create() {
    const db = await connect();
    return new Secrets(db, db.client);
  }

  /**
   * Read one secret.
   * @param {string} name - Secret name.
   * @returns {Promise<*>} Stored value or null.
   */
  async get(name) {
    const doc = await this.col.findOne({ _id: name });
    return doc?.value ?? null;
  }

  /**
   * Write one secret.
   * @param {string} name - Secret name.
   * @param {*} value - Value to store.
   * @param {Object} [info] - Metadata: domain, type, username, meta.
   * @returns {Promise<void>}
   */
  async set(name, value, { domain, type = "note", username, meta } = {}) {
    const now = new Date();
    const doc = { value, type, updatedAt: now };
    if (domain) doc.domain = domain;
    if (username) doc.username = username;
    if (meta) doc.meta = meta;
    await this.col.updateOne(
      { _id: name },
      { $set: doc, $setOnInsert: { createdAt: now } },
      { upsert: true }
    );
  }

  /**
   * List every secret (values included).
   * @returns {Promise<SecretDoc[]>}
   */
  async list() {
    return this.col.find({}).sort({ _id: 1 }).toArray();
  }

  /**
   * List every secret for one domain.
   * @param {string} domain - Domain to filter by.
   * @returns {Promise<SecretDoc[]>}
   */
  async listDomain(domain) {
    return this.col.find({ domain }).sort({ _id: 1 }).toArray();
  }

  /**
   * Delete one secret.
   * @param {string} name - Secret name.
   * @returns {Promise<void>}
   */
  async remove(name) {
    await this.col.deleteOne({ _id: name });
  }

  /**
   * Close the connection.
   * @returns {Promise<void>}
   */
  async close() {
    await this.client.close();
  }
}

/**
 * Cookie store backed by the `cookies` collection: decrypted browser cookies
 * keyed by "host/name", kept current by re-import.
 */
export class Cookies {
  /** @private */
  col;

  /** @private */
  client;

  /**
   * @param {object} db - Connected database.
   * @param {object} client - Underlying client.
   */
  constructor(db, client) {
    this.col = db.collection("cookies");
    this.client = client;
  }

  /**
   * Open the cookie store.
   * @returns {Promise<Cookies>} Ready instance.
   */
  static async create() {
    const db = await connect();
    return new Cookies(db, db.client);
  }

  /**
   * Write one cookie.
   * @param {{_id: string, domain: string, name: string, value: string, expires: Date|null, secure: boolean, httpOnly: boolean, lastAccess: Date|null, createdAt: Date|null}} cookie
   * @returns {Promise<void>}
   */
  async set(cookie) {
    const { createdAt, ...rest } = cookie;
    await this.col.updateOne(
      { _id: cookie._id },
      { $set: { ...rest, updatedAt: new Date() }, $setOnInsert: { createdAt: createdAt || new Date() } },
      { upsert: true }
    );
  }

  /**
   * List cookies, newest access first.
   * @param {number} [limit]
   * @returns {Promise<Array>}
   */
  async list(limit = 100) {
    return this.col.find({}).sort({ lastAccess: -1 }).limit(limit).toArray();
  }

  /**
   * Close the connection.
   * @returns {Promise<void>}
   */
  async close() {
    await this.client.close();
  }
}

/**
 * MongoDB-backed store for the GitHub scraper: repositories, tree entries,
 * content-addressable blobs, attempt logs and resumability state.
 */
export class DB {
  /** @private */
  client;

  /** @private */
  repos;

  /** @private */
  treeEntries;

  /** @private */
  blobs;

  /** @private */
  state;

  /** @private */
  attempts;

  /**
   * @param {object} db - Connected database.
   * @param {object} client - Underlying client.
   */
  constructor(db, client) {
    this.client = client;
    this.repos = db.collection("repos");
    this.treeEntries = db.collection("tree_entries");
    this.blobs = db.collection("blobs");
    this.state = db.collection("state");
    this.attempts = db.collection("attempts");
  }

  /**
   * Connect and ensure indexes exist.
   * @returns {Promise<DB>} Ready instance.
   */
  static async create() {
    const db = await connect();
    const instance = new DB(db, db.client);
    await instance.init();
    return instance;
  }

  /**
   * Create the indexes this store queries by.
   * @returns {Promise<void>}
   */
  async init() {
    await Promise.all([
      this.repos.createIndexes([
        { key: { id: 1 }, name: "id", unique: true },
        { key: { full_name: 1 }, name: "full_name", unique: true },
        { key: { stars: -1, size_kb: 1 }, name: "stars_size" },
        {
          key: { id: 1 },
          name: "needs_metadata",
          partialFilterExpression: { metadata_at: null },
        },
        {
          key: { stars: -1, size_kb: 1 },
          name: "needs_tree_indexing",
          partialFilterExpression: { tree_indexed_at: null },
        },
        {
          key: { stars: -1, size_kb: 1 },
          name: "needs_content_fetch",
          partialFilterExpression: {
            $and: [
              { tree_indexed_at: { $gt: 0 } },
              { content_fetched_at: null },
            ],
          },
        },
        { key: { last_attempt_at: -1 }, name: "last_attempt" },
      ]),
      this.treeEntries.createIndexes([
        { key: { repo_id: 1, path: 1 }, name: "repo_path", unique: true },
        { key: { repo_id: 1 }, name: "repo" },
      ]),
      this.blobs.createIndexes([{ key: { size: 1 }, name: "size" }]),
      this.attempts.createIndexes([
        { key: { repo_id: 1, attempted_at: -1 }, name: "repo_time" },
      ]),
    ]);
  }

  /**
   * Read a sync state value.
   * @param {string} key - State key.
   * @returns {Promise<string|null>} Value or null.
   */
  async getState(key) {
    const doc = await this.state.findOne({ _id: key });
    return doc?.value ?? null;
  }

  /**
   * Write a sync state value.
   * @param {string} key - State key.
   * @param {string} value - Value to store.
   * @returns {Promise<void>}
   */
  async setState(key, value) {
    await this.state.updateOne(
      { _id: key },
      { $set: { value } },
      { upsert: true }
    );
  }

  /**
   * Backoff clause: repos whose retry window has elapsed. `next_try_at` is
   * maintained by recordAttempt, so the queue query stays a plain comparison.
   * @param {number} now - Current epoch ms.
   * @returns {Object} Filter fragment.
   */
  static backoff(now) {
    return { next_try_at: { $lte: now } };
  }

  /**
   * Common filter for runnable repos: not empty, not disabled, retry window open.
   * @param {number} now - Current epoch ms.
   * @returns {Object} Filter fragment.
   */
  static runnable(now) {
    return {
      is_empty: { $ne: true },
      is_disabled: { $ne: true },
      $or: [{ next_try_at: { $exists: false } }, DB.backoff(now)],
    };
  }

  /**
   * Upsert a full repository payload (search API, GraphQL, or direct fetch).
   * @param {Object} repo - Repository payload.
   * @returns {Promise<number>} Repo id (= GitHub id).
   */
  async upsertRepo(repo) {
    const existing = await this.repos.findOne({ id: repo.id });
    const now = Date.now();
    const topics = repo.topics || [];

    const doc = {
      id: repo.id,
      node_id: repo.node_id ?? existing?.node_id ?? null,
      full_name: repo.full_name,
      owner: repo.owner?.login || repo.owner || "unknown",
      name: repo.name,
      description: repo.description ?? existing?.description ?? null,
      language: repo.language ?? existing?.language ?? null,
      stars: repo.stargazers_count ?? 0,
      forks: repo.forks_count ?? 0,
      size_kb: repo.size ?? 0,
      default_branch: repo.default_branch || existing?.default_branch || "main",
      topics: topics.length > 0 ? topics : (existing?.topics ?? []),
      license: repo.license?.spdx_id ?? existing?.license ?? null,
      created_at: repo.created_at ?? existing?.created_at ?? null,
      updated_at: repo.updated_at ?? existing?.updated_at ?? null,
      pushed_at: repo.pushed_at ?? existing?.pushed_at ?? null,
      commit_sha: existing?.commit_sha ?? null,
      tree_sha: existing?.tree_sha ?? null,
      html_url: repo.html_url ?? `https://github.com/${repo.full_name}`,
      discovered_at: existing?.discovered_at ?? now,
      tree_indexed_at: existing?.tree_indexed_at ?? null,
      content_fetched_at: existing?.content_fetched_at ?? null,
      metadata_at: now,
      attempts: existing?.attempts ?? 0,
      next_try_at: existing?.next_try_at ?? 0,
      last_attempt_at: existing?.last_attempt_at ?? null,
      last_status: existing?.last_status ?? null,
      last_error: existing?.last_error ?? null,
      is_archived: repo.archived ? true : false,
      is_empty: repo.size === 0 ? true : false,
      is_disabled: repo.disabled ? true : false,
    };

    await this.repos.replaceOne({ id: repo.id }, doc, { upsert: true });
    return repo.id;
  }

  /**
   * Upsert the trimmed payload returned by the /repositories endpoint.
   * @param {Object} repo - Basic repository payload.
   * @returns {Promise<number>} Repo id.
   */
  async upsertRepoBasic(repo) {
    const existing = await this.repos.findOne({ id: repo.id });
    if (existing) {
      await this.repos.updateOne(
        { id: repo.id },
        {
          $set: {
            node_id: repo.node_id ?? existing.node_id,
            description: repo.description ?? existing.description,
          },
        }
      );
      return repo.id;
    }

    await this.repos.insertOne({
      id: repo.id,
      node_id: repo.node_id ?? null,
      full_name: repo.full_name,
      owner: repo.owner?.login || repo.owner || "unknown",
      name: repo.name,
      description: repo.description ?? null,
      language: null,
      stars: 0,
      forks: 0,
      size_kb: 0,
      default_branch: "main",
      topics: [],
      license: null,
      created_at: null,
      updated_at: null,
      pushed_at: null,
      commit_sha: null,
      tree_sha: null,
      html_url: repo.html_url ?? `https://github.com/${repo.full_name}`,
      discovered_at: Date.now(),
      tree_indexed_at: null,
      content_fetched_at: null,
      metadata_at: null,
      attempts: 0,
      next_try_at: 0,
      last_attempt_at: null,
      last_status: null,
      last_error: null,
      is_archived: false,
      is_empty: false,
      is_disabled: false,
    });
    return repo.id;
  }

  /**
   * Store metadata fetched by the backfill; leaves repo progress untouched.
   * @param {number} repoId - Repo id.
   * @param {RepoMetadata} meta - Enriched metadata.
   * @returns {Promise<void>}
   */
  async updateRepoMetadata(repoId, meta) {
    const set = { metadata_at: Date.now() };
    if (meta.node_id != null) set.node_id = meta.node_id;
    if (meta.stars != null) set.stars = meta.stars;
    if (meta.forks != null) set.forks = meta.forks;
    if (meta.size_kb != null) set.size_kb = meta.size_kb;
    if (meta.language != null) set.language = meta.language;
    if (meta.default_branch != null) set.default_branch = meta.default_branch;
    if (meta.description != null) set.description = meta.description;
    if (meta.license != null) set.license = meta.license;
    if (meta.topics != null) set.topics = meta.topics;
    if (meta.pushed_at != null) set.pushed_at = meta.pushed_at;
    set.is_archived = !!meta.is_archived;
    set.is_empty = !!meta.is_empty;
    set.is_disabled = !!meta.is_disabled;

    await this.repos.updateOne({ id: repoId }, { $set: set });
  }

  /**
   * Close out a repo that the metadata lookup could not find.
   * @param {number} repoId - Repo id.
   * @param {string} reason - Missing reason.
   * @returns {Promise<void>}
   */
  async markMetadataMissing(repoId, reason) {
    const now = Date.now();
    await this.repos.updateOne(
      { id: repoId },
      [
        {
          $set: {
            metadata_at: now,
            last_error: { $cond: [{ $eq: ["$last_error", null] }, reason, "$last_error"] },
            last_status: { $cond: [{ $eq: ["$last_status", null] }, "unavailable", "$last_status"] },
            content_fetched_at: {
              $cond: [{ $eq: ["$content_fetched_at", null] }, now, "$content_fetched_at"],
            },
          },
        },
      ]
    );
  }

  /**
   * Record the real default branch, e.g. when the enumeration placeholder
   * "main" was wrong.
   * @param {number} repoId - Repo id.
   * @param {string} branch - Real default branch.
   * @returns {Promise<void>}
   */
  async setDefaultBranch(repoId, branch) {
    await this.repos.updateOne({ id: repoId }, { $set: { default_branch: branch } });
  }

  /**
   * Repos discovered before metadata enrichment existed.
   * @param {number} limit - Max rows to return.
   * @returns {Promise<Array<Object>>} Rows with id and full_name.
   */
  async getReposNeedingMetadata(limit) {
    return this.repos
      .find({ metadata_at: null }, { projection: { _id: 0, id: 1, full_name: 1 } })
      .sort({ id: 1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Highest-star repositories, for progress reporting.
   * @param {number} [limit=10] - Max rows to return.
   * @returns {Promise<Array<Object>>} Top repos.
   */
  async getTopRepos(limit = 10) {
    return this.repos
      .find(
        {},
        {
          projection: {
            _id: 0,
            full_name: 1,
            stars: 1,
            size_kb: 1,
            tree_indexed_at: 1,
            content_fetched_at: 1,
          },
        }
      )
      .sort({ stars: -1, size_kb: -1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Get a repo by full name.
   * @param {string} fullName - "owner/name".
   * @returns {Promise<Repo|null>} Repo or null.
   */
  async getRepoByFullName(fullName) {
    const { _id, ...doc } = (await this.repos.findOne({ full_name: fullName })) ?? {};
    return doc ?? null;
  }

  /**
   * Repos that still need tree indexing.
   * @param {number} limit - Max rows to return.
   * @returns {Promise<Array<Repo>>} Pending repos.
   */
  async getReposNeedingTreeIndexing(limit) {
    return this.repos
      .find({
        tree_indexed_at: null,
        ...DB.runnable(Date.now()),
      })
      .sort({ stars: -1, size_kb: 1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Repos that need content fetching.
   * @param {number} limit - Max rows to return.
   * @returns {Promise<Array<Repo>>} Pending repos.
   */
  async getReposNeedingContentFetch(limit) {
    return this.repos
      .find({
        tree_indexed_at: { $gt: 0 },
        content_fetched_at: null,
        ...DB.runnable(Date.now()),
      })
      .sort({ stars: -1, size_kb: 1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Repos that still need tree indexing or content fetching, ordered by
   * popularity. Failed repos are held back by their retry timestamp.
   * @param {number} limit - Max rows to return.
   * @returns {Promise<Array<Repo>>} Pending repos.
   */
  async getReposNeedingWork(limit) {
    const now = Date.now();
    return this.repos
      .find({
        $or: [
          { tree_indexed_at: null },
          { content_fetched_at: null },
        ],
        ...DB.runnable(now),
      })
      .sort({ stars: -1, size_kb: 1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Update the tree SHA for a repo.
   * @param {number} repoId - Repo id.
   * @param {string} commitSha - Commit SHA.
   * @param {string} treeSha - Tree SHA.
   * @returns {Promise<void>}
   */
  async updateTreeSha(repoId, commitSha, treeSha) {
    await this.repos.updateOne(
      { id: repoId },
      {
        $set: {
          commit_sha: commitSha,
          tree_sha: treeSha,
          tree_indexed_at: Date.now(),
        },
      }
    );
  }

  /**
   * Mark a repo's content as done.
   * @param {number} repoId - Repo id.
   * @param {string|null} error - Failure reason, if any.
   * @returns {Promise<void>}
   */
  async markContentFetched(repoId, error = null) {
    await this.repos.updateOne(
      { id: repoId },
      { $set: { content_fetched_at: Date.now(), last_error: error } }
    );
  }

  /**
   * Record one fetch attempt: bump counters, compute the next retry time and
   * append to the attempts log.
   * @param {number} repoId - Repo id.
   * @param {string} status - Outcome status.
   * @param {string|null} error - Failure reason.
   * @param {number} durationMs - Duration in ms.
   * @returns {Promise<void>}
   */
  async recordAttempt(repoId, status, error, durationMs) {
    const now = Date.now();
    const doc = await this.repos.findOne({ id: repoId });
    const attempts = (doc?.attempts ?? 0) + 1;

    await this.repos.updateOne(
      { id: repoId },
      {
        $set: {
          attempts,
          last_attempt_at: now,
          last_status: status,
          last_error: error,
          next_try_at: now + Math.min(attempts, MAX_FETCH_ATTEMPTS) * RETRY_BACKOFF_STEP_MS,
        },
      }
    );

    await this.attempts.insertOne({
      repo_id: repoId,
      attempted_at: now,
      status,
      error,
      duration_ms: durationMs,
    });
  }

  /**
   * Recent attempts for one repo, newest first.
   * @param {number} repoId - Repo id.
   * @param {number} [limit=20] - Max rows to return.
   * @returns {Promise<Array<Object>>} Attempts.
   */
  async getAttempts(repoId, limit = 20) {
    return this.attempts
      .find({ repo_id: repoId })
      .sort({ attempted_at: -1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Repos whose last attempt failed, newest first.
   * @param {number} [limit=50] - Max rows to return.
   * @returns {Promise<Array<Object>>} Failures.
   */
  async getFailures(limit = 50) {
    return this.repos
      .find(
        { last_error: { $exists: true, $ne: null } },
        {
          projection: {
            _id: 0,
            full_name: 1,
            html_url: 1,
            last_status: 1,
            last_error: 1,
            attempts: 1,
            last_attempt_at: 1,
            content_fetched_at: 1,
          },
        }
      )
      .sort({ last_attempt_at: -1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Insert a tree entry.
   * @param {TreeEntry} entry - Tree entry.
   * @returns {Promise<void>}
   */
  async insertTreeEntry(entry) {
    await this.treeEntries.updateOne(
      { repo_id: entry.repo_id, path: entry.path },
      {
        $set: { mode: entry.mode, type: entry.type, sha: entry.sha, size: entry.size ?? null },
        $setOnInsert: { repo_id: entry.repo_id, path: entry.path },
      },
      { upsert: true }
    );
  }

  /**
   * Replace the whole tree of one repo.
   * @param {number} repoId - Repo id.
   * @param {Array<Object>} entries - Tree entries.
   * @returns {Promise<void>}
   */
  async insertTreeBatch(repoId, entries) {
    await this.treeEntries.deleteMany({ repo_id: repoId });

    const docs = entries.map((entry) => ({
      repo_id: repoId,
      path: entry.path,
      mode: entry.mode,
      type: entry.type,
      sha: entry.sha,
      size: entry.size ?? null,
    }));

    for (let i = 0; i < docs.length; i += 500) {
      await this.treeEntries.insertMany(docs.slice(i, i + 500));
    }
  }

  /**
   * Get tree entries for one repo.
   * @param {number} repoId - Repo id.
   * @returns {Promise<Array<TreeEntry>>} Entries.
   */
  async getTreeEntries(repoId) {
    return this.treeEntries
      .find({ repo_id: repoId }, { projection: { _id: 0 } })
      .toArray();
  }

  /**
   * Get blob entries for one repo.
   * @param {number} repoId - Repo id.
   * @returns {Promise<Array<TreeEntry>>} Entries.
   */
  async getBlobEntries(repoId) {
    return this.treeEntries
      .find({ repo_id: repoId, type: "blob" }, { projection: { _id: 0 } })
      .toArray();
  }

  /**
   * Check whether a blob SHA is already stored.
   * @param {string} sha - Blob SHA.
   * @returns {Promise<boolean>} True when present.
   */
  async hasBlob(sha) {
    return (await this.blobs.findOne({ _id: sha }, { projection: { _id: 1 } })) !== null;
  }

  /**
   * Return which of the given SHAs are already stored.
   * @param {Array<string>} shas - Blob SHAs to check.
   * @returns {Promise<Set<string>>} Found SHAs.
   */
  async existingShas(shas) {
    const found = new Set();
    for (let i = 0; i < shas.length; i += 500) {
      const chunk = shas.slice(i, i + 500);
      for await (const doc of this.blobs.find(
        { _id: { $in: chunk } },
        { projection: { _id: 1 } }
      )) {
        found.add(doc._id);
      }
    }
    return found;
  }

  /**
   * Insert a blob.
   * @param {string} sha - Blob SHA.
   * @param {Object|String} content - Blob content.
   * @param {string} encoding - Content encoding.
   * @param {number} size - Blob size.
   * @returns {Promise<void>}
   */
  async insertBlob(sha, content, encoding, size) {
    await this.blobs.updateOne(
      { _id: sha },
      { $setOnInsert: { content, encoding, size } },
      { upsert: true }
    );
  }

  /**
   * Insert many blobs in one batch.
   * @param {Array<Object>} rows - Rows with sha/content/size.
   * @returns {Promise<void>}
   */
  async insertBlobs(rows) {
    if (rows.length === 0) return;
    await this.blobs.insertMany(
      rows.map((row) => ({
        _id: row.sha,
        content: row.content,
        encoding: "utf-8",
        size: row.size,
      })),
      { ordered: false }
    );
  }

  /**
   * Get a blob by SHA.
   * @param {string} sha - Blob SHA.
   * @returns {Promise<Blob|null>} Blob or null.
   */
  async getBlob(sha) {
    const doc = await this.blobs.findOne({ _id: sha });
    if (!doc) return null;
    return { sha: doc._id, content: doc.content, encoding: doc.encoding, size: doc.size };
  }

  /**
   * Collect statistics via aggregation.
   * @returns {Promise<Object>} Stats snapshot.
   */
  async getStats() {
    const [
      [repoCount],
      [indexedCount],
      [fetchedCount],
      [treeEntryCount],
      [blobStats],
      [unavailableCount],
      [enrichedCount],
      [pendingCount],
      [emptyCount],
    ] = await Promise.all([
      this.repos.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]).toArray(),
      this.repos
        .aggregate([{ $match: { tree_indexed_at: { $gt: 0 } } }, { $group: { _id: null, n: { $sum: 1 } } }])
        .toArray(),
      this.repos
        .aggregate([{ $match: { content_fetched_at: { $gt: 0 } } }, { $group: { _id: null, n: { $sum: 1 } } }])
        .toArray(),
      this.treeEntries.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]).toArray(),
      this.blobs
        .aggregate([{ $group: { _id: null, n: { $sum: 1 }, total: { $sum: "$size" } } }])
        .toArray(),
      this.repos
        .aggregate([{ $match: { last_error: { $exists: true, $ne: null } } }, { $group: { _id: null, n: { $sum: 1 } } }])
        .toArray(),
      this.repos
        .aggregate([{ $match: { metadata_at: { $gt: 0 } } }, { $group: { _id: null, n: { $sum: 1 } } }])
        .toArray(),
      this.repos
        .aggregate([
          {
            $match: {
              $or: [
                { tree_indexed_at: null },
                { content_fetched_at: null },
              ],
              is_empty: { $ne: true },
              is_disabled: { $ne: true },
            },
          },
          { $group: { _id: null, n: { $sum: 1 } } },
        ])
        .toArray(),
      this.repos
        .aggregate([{ $match: { is_empty: true } }, { $group: { _id: null, n: { $sum: 1 } } }])
        .toArray(),
    ]);

    return {
      repos: repoCount?.n ?? 0,
      indexed: indexedCount?.n ?? 0,
      fetched: fetchedCount?.n ?? 0,
      treeEntries: treeEntryCount?.n ?? 0,
      blobs: blobStats?.n ?? 0,
      blobSize: blobStats?.total ?? 0,
      unavailable: unavailableCount?.n ?? 0,
      enriched: enrichedCount?.n ?? 0,
      pending: pendingCount?.n ?? 0,
      emptyRepos: emptyCount?.n ?? 0,
    };
  }

  /**
   * No-op kept for the runner's periodic call; MongoDB maintains its own stats.
   * @returns {Promise<void>}
   */
  async optimize() {}

  /**
   * Close the connection.
   * @returns {Promise<void>}
   */
  async close() {
    await this.client.close();
  }
}