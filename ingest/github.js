import * as std from 'qjs:std';
/**
 * GitHub API client: REST enumeration, search, GraphQL, rate-limit tracking
 * and backoff helpers, implemented directly on top of native fetch.
 */

/** GitHub REST API base URL. */
const GITHUB_API = (std.getenv('GITHUB_API')) || "https://api.github.com";

/** Maximum number of search results fetched per query (GitHub caps at 1000). */
const SEARCH_MAX_RESULTS = 1000;

/** Search is capped at 30 requests/minute; default just under it. */
/** @private */
const DEFAULT_SEARCH_MIN_INTERVAL_MS = 2200;

export class GitHubAPI {
  /** @private */
  token;

  /** @private */
  rateLimitRemaining = 5000;

  /** @private */
  rateLimitReset = 0;

  /** @private */
  graphqlRemaining = 5000;

  /** @private */
  graphqlResetAt = 0;

  /** @private */
  lastRequestAt = 0;

  /** @private */
  lastSearchAt = 0;

  /** @private */
  requestCount = 0;

  /** Minimum spacing between core REST calls (ms). */
  /** @private */
  coreMinIntervalMs = Number((std.getenv('GITHUB_CORE_MIN_INTERVAL_MS')) || 0);

  /** @private */
  searchMinIntervalMs = Number((std.getenv('GITHUB_SEARCH_MIN_INTERVAL_MS')) || DEFAULT_SEARCH_MIN_INTERVAL_MS);

  /**
   * @param {string} token - GitHub token.
   */
  constructor(token) {
    this.token = token;
  }

  /**
   * @returns {number} Number of API requests made by this process.
   */
  getRequestCount() {
    return this.requestCount;
  }

  /**
   * Wait if close to the rate limit, and honour the optional minimum spacing
   * between requests. Each process tracks its own budget independently.
   * @returns {Promise<void>}
   */
  async waitForRateLimit() {
    if (this.coreMinIntervalMs > 0) {
      const wait = this.coreMinIntervalMs - (Date.now() - this.lastRequestAt);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
    if (this.rateLimitRemaining < 1000) {
      const now = Date.now();
      const waitMs = Math.max(0, this.rateLimitReset - now) + 1000;
      if (waitMs > 0) {
        console.log(`Rate limit low (${this.rateLimitRemaining}), waiting ${waitMs}ms...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }

  /**
   * Wait if close to the search rate limit.
   * @returns {Promise<void>}
   */
  async waitForSearchLimit() {
    const wait = this.searchMinIntervalMs - (Date.now() - this.lastSearchAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastSearchAt = Date.now();
  }

  /**
   * Update rate limit tracking from response headers.
   * Accepts a fetch `Headers` instance or a plain lowercase-keyed object.
   * @param {Object} headers - Response headers.
   * @returns {void}
   */
  updateRateLimit(headers) {
    this.lastRequestAt = Date.now();
    this.requestCount++;
    const get = (name) => {
      if (headers && typeof headers.get === "function") {
        const value = headers.get(name);
        return value === null ? null : parseInt(value);
      }
      const value = headers ? headers[name] : null;
      return value ? parseInt(value) : null;
    };
    const remaining = get("x-ratelimit-remaining");
    const reset = get("x-ratelimit-reset");
    if (remaining) this.rateLimitRemaining = remaining;
    if (reset) this.rateLimitReset = reset * 1000;
  }

  /**
   * Low-level fetch wrapper that tracks the GitHub rate limit and throws an
   * error carrying the HTTP status on failure.
   * @param {string} path - API path, e.g. "/repositories".
   * @param {Object} [options] - Fetch options (method, body, params, headers).
   * @returns {Promise<Response>} Fetch response.
   */
  async doFetch(path, options = {}) {
    const url = new URL(`${GITHUB_API}${path}`);
    if (options.params) {
      for (const [key, value] of new URLSearchParams(options.params).entries()) {
        url.searchParams.set(key, value);
      }
    }

    const response = await fetch(url, {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(options.headers || {}),
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    this.updateRateLimit(response.headers);

    if (!response.ok) {
      let message = `GitHub API ${response.status} ${path}`;
      try {
        const body = await response.json();
        if (body && body.message) message = body.message;
      } catch {
        // Non-JSON error body; keep the status-based message.
      }
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }

    return response;
  }

  /**
   * Fetch JSON from the GitHub REST API.
   * @param {string} path - API path, e.g. "/repositories".
   * @param {Object} [options] - Fetch options (method, body, params, headers).
   * @returns {Promise<Object>} Parsed JSON response body.
   */
  async fetchJson(path, options = {}) {
    const response = await this.doFetch(path, options);
    return response.json();
  }

  /**
   * Fetch repositories by ID (enumerate all repos).
   * @param {number} [since=0] - Start repo ID.
   * @yields {Array<Object>} Pages of repositories.
   * @returns {AsyncGenerator} Async generator.
   */
  async *enumerateRepos(since = 0) {
    let currentSince = since;

    while (true) {
      await this.waitForRateLimit();

      try {
        const response = await this.doFetch("/repositories", {
          params: { since: String(currentSince), per_page: "100" },
        });
        const data = await response.json();

        if (!data || data.length === 0) break;

        yield data;

        currentSince = data[data.length - 1].id;
      } catch (error) {
        if (error.status === 403 && /rate limit/i.test(error.message)) {
          console.log("Rate limit hit, waiting 60s...");
          await new Promise((resolve) => setTimeout(resolve, 60000));
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * One page of repository search results.
   * @param {string} query - Search query.
   * @param {number} [page=1] - Page number.
   * @param {number} [perPage=100] - Results per page.
   * @returns {Promise<{total: number, items: Array<Object>}>} Search results.
   */
  async searchPage(query, page = 1, perPage = 100) {
    await this.waitForSearchLimit();
    const response = await this.doFetch("/search/repositories", {
      params: { q: query, sort: "stars", order: "desc", per_page: String(perPage), page: String(page) },
    });
    const data = await response.json();
    this.updateRateLimit(response.headers);
    return { total: data.total_count, items: data.items };
  }

  /**
   * Search repositories, following pagination up to the GitHub cap of 1000
   * results per query.
   * @param {string} query - Search query.
   * @param {number} [limit=1000] - Max results.
   * @returns {Promise<Array<Object>>} Repositories.
   */
  async searchRepos(query, limit = 1000) {
    const results = [];
    let page = 1;

    while (results.length < SEARCH_MAX_RESULTS) {
      const { items } = await this.searchPage(query, page, 100);
      results.push(...items);
      if (items.length === 0) break;
      if (results.length >= SEARCH_MAX_RESULTS) break;
      page++;
    }

    return results.slice(0, limit);
  }

  /**
   * Raw GraphQL request.
   * @param {string} query - GraphQL query.
   * @param {Object} [variables] - GraphQL variables.
   * @returns {Promise<{data: Object|null, errors: Array<Object>, cost: number, remaining: number, resetAt: string|null, throttled: boolean}>} GraphQL response.
   */
  async graphql(query, variables = {}) {
    if (this.graphqlRemaining < 100 && Date.now() < this.graphqlResetAt) {
      return {
        data: null,
        errors: [],
        cost: 0,
        remaining: this.graphqlRemaining,
        resetAt: new Date(this.graphqlResetAt).toISOString(),
        throttled: true,
      };
    }

    const response = await this.doFetch("/graphql", {
      method: "POST",
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json();
    const rl = body.data?.rateLimit;
    if (rl) {
      this.graphqlRemaining = rl.remaining;
      this.graphqlResetAt = rl.resetAt ? Date.parse(rl.resetAt) : 0;
    }

    return {
      data: body.data ?? null,
      errors: body.errors ?? [],
      cost: rl?.cost ?? 0,
      remaining: rl?.remaining ?? this.graphqlRemaining,
      resetAt: rl?.resetAt ?? null,
      throttled: false,
    };
  }

  /**
   * @returns {Object} GraphQL budget snapshot.
   */
  getGraphqlBudget() {
    return { remaining: this.graphqlRemaining, resetAt: this.graphqlResetAt };
  }

  /**
   * Get repository details.
   * @param {string} owner - Owner login.
   * @param {string} repo - Repository name.
   * @returns {Promise<Object>} Repository data.
   */
  async getRepo(owner, repo) {
    return this.fetchJson(`/repos/${owner}/${repo}`);
  }

  /**
   * Get default branch commit and tree SHA, avoiding a separate getCommit call.
   * @param {string} owner - Owner login.
   * @param {string} repo - Repository name.
   * @param {string} branch - Branch name.
   * @returns {Promise<{commitSha: string, treeSha: string}>} Commit and tree SHAs.
   */
  async getDefaultBranchTree(owner, repo, branch) {
    const branchResponse = await this.fetchJson(`/repos/${owner}/${repo}/branches/${branch}`);
    const commitSha = branchResponse.commit.sha;
    const treeSha = (branchResponse.commit.commit || {}).tree?.sha;

    if (!treeSha) {
      const commitResponse = await this.fetchJson(`/repos/${owner}/${repo}/git/commits/${commitSha}`);
      return { commitSha, treeSha: commitResponse.tree.sha };
    }

    return { commitSha, treeSha };
  }

  /**
   * Fetch complete tree (recursive). Returns a truncation flag.
   * @param {string} owner - Owner login.
   * @param {string} repo - Repository name.
   * @param {string} treeSha - Tree SHA.
   * @returns {Promise<{entries: Array<Object>, truncated: boolean}>} Tree entries and truncation flag.
   */
  async getTree(owner, repo, treeSha) {
    const data = await this.fetchJson(`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`);
    if (!data.truncated) {
      return { entries: data.tree ?? [], truncated: false };
    }

    console.log(`Tree truncated: ${owner}/${repo} (${(data.tree || []).length} entries). Falling back to git.`);
    return { entries: [], truncated: true };
  }

  /**
   * Fetch blob content.
   * @param {string} owner - Owner login.
   * @param {string} repo - Repository name.
   * @param {string} sha - Blob SHA.
   * @returns {Promise<string|null>} Blob content, or null when unavailable.
   */
  async getBlob(owner, repo, sha) {
    try {
      const data = await this.fetchJson(`/repos/${owner}/${repo}/git/blobs/${sha}`);
      if (data.encoding === "base64") {
        return Buffer.from(data.content, "base64").toString("utf-8");
      }
      return data.content;
    } catch (error) {
      if (error.status === 404 || error.status === 403) {
        return null;
      }
      throw error;
    }
  }

  /**
   * @returns {Object} Rate limit snapshot.
   */
  getRateLimitInfo() {
    return {
      remaining: this.rateLimitRemaining,
      reset: this.rateLimitReset,
    };
  }
}
