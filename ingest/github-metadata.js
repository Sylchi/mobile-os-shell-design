import * as std from 'qjs:std';
import { DB } from "./db.js";
import { GitHubAPI } from "./github.js";

/**
 * Star thresholds used to build the initial descending range queue.
 * @type {Array<number>}
 */
const STAR_LADDER = [
  1_000_000, 500_000, 200_000, 100_000, 50_000, 20_000, 10_000, 5_000, 2_000, 1_000,
];

/** Default minimum star count to seed with. */
const SEED_MIN_STARS = Number((std.getenv('SEED_MIN_STARS')) || 1_000);

/** Metadata enrichment batch size. */
const GRAPHQL_BATCH = Number((std.getenv('METADATA_BATCH')) || 50);

/**
 * A pending star-range queue entry.
 * @typedef {Object} Range
 * @property {number} lo - Range lower bound (stars).
 * @property {number|null} hi - Range upper bound, or null when unbounded.
 * @property {number} page - Page cursor within the range.
 * @property {number|null} total - Total match count for the range.
 */

/**
 * @returns {Array<Range>} Built ranges from the star ladder.
 */
function buildRanges(minStars) {
  const thresholds = STAR_LADDER.filter((t) => t > minStars);
  const ranges = [];

  if (thresholds.length === 0) {
    return [{ lo: minStars, hi: null, page: 1, total: null }];
  }

  ranges.push({ lo: thresholds[0], hi: null, page: 1, total: null });
  for (let i = 1; i < thresholds.length; i++) {
    ranges.push({
      lo: thresholds[i],
      hi: thresholds[i - 1] - 1,
      page: 1,
      total: null,
    });
  }
  ranges.push({
    lo: minStars,
    hi: thresholds[thresholds.length - 1] - 1,
    page: 1,
    total: null,
  });

  return ranges;
}

/**
 * Build a search query for a star range.
 * @param {Range} range - Range to query.
 * @returns {string} Search query string.
 */
function rangeQuery(range) {
  return range.hi === null
    ? `stars:>=${range.lo}`
    : `stars:${range.lo}..${range.hi}`;
}

/**
 * Stable key for a range.
 * @param {Range} range - Range to key.
 * @returns {string} Range key.
 */
function rangeKey(range) {
  return `${range.lo}-${range.hi ?? "inf"}`;
}

/**
 * Load the stored seed queue and min-star setting.
 * @param {DB} db - SQLite store.
 * @returns {Object|null} Queue state or null.
 */
async function loadQueue(db) {
  const raw = await db.getState("seed_queue");
  const minStars = parseInt(await db.getState("seed_min_stars") || "0");
  if (!raw) return null;
  try {
    return { queue: JSON.parse(raw), minStars };
  } catch {
    return null;
  }
}

/**
 * Store a batch of the most-starred repositories, resumable via the queue
 * in sync state.
 * @param {DB} db - SQLite store.
 * @param {GitHubAPI} api - GitHub API client.
 * @param {Object} options - Options.
 * @returns {Promise<{saved: number, done: boolean, queueLength: number, requests: number}>} Result.
   */
export async function seedPopularRepos(db, api, options = {}) {
  const maxRepos = options.maxRepos ?? 500;
  const maxRequests = options.maxRequests ?? 40;
  const minStars = options.minStars ?? SEED_MIN_STARS;

  const stored = await loadQueue(db);
  let queue;
  if (!stored || stored.minStars !== minStars) {
    queue = buildRanges(minStars);
    await db.setState("seed_min_stars", String(minStars));
    await db.setState("seed_queue", JSON.stringify(queue));
  } else {
    queue = stored.queue;
  }

  let saved = 0;
  let requests = 0;

  while (queue.length > 0 && saved < maxRepos && requests < maxRequests) {
    const range = queue[0];
    const query = `${rangeQuery(range)} is:public`;

    let page;
    try {
      page = await api.searchPage(query, range.page);
    } catch (error) {
      console.error(`Search failed for ${rangeQuery(range)}: ${error.message}`);
      break;
    }
    requests++;

    if (range.total === null) {
      range.total = page.total;
    }
    const total = range.total;

    if (total > 1000 && range.hi !== null && range.hi > range.lo) {
      const mid = Math.floor((range.lo + range.hi) / 2);
      queue.shift();
      queue.unshift(
        { lo: mid + 1, hi: range.hi, page: 1, total: null },
        { lo: range.lo, hi: mid, page: 1, total: null }
      );
      await db.setState("seed_queue", JSON.stringify(queue));
      continue;
    }

    for (const repo of page.items) {
      try {
        await db.upsertRepo(repo);
        saved++;
      } catch (error) {
        console.error(`Failed to store seeded repo ${repo?.full_name}: ${error.message}`);
      }
    }

    const cappedTotal = Math.min(total, 1000);
    const lastPage = Math.max(1, Math.ceil(cappedTotal / 100));
    if (range.page >= lastPage || page.items.length === 0) {
      console.log(`  seeded ${rangeQuery(range)}: ${cappedTotal} repo(s)`);
      queue.shift();
    } else {
      range.page += 1;
    }

    await db.setState("seed_queue", JSON.stringify(queue));
  }

  await db.setState("seed_queue", JSON.stringify(queue));
  return { saved, done: queue.length === 0, queueLength: queue.length, requests };
}

/**
 * GraphQL fields fetched for each repository.
 * @type {string}
 */
const REPO_FIELDS = `
  databaseId
  nameWithOwner
  description
  stargazerCount
  forkCount
  diskUsage
  primaryLanguage { name }
  defaultBranchRef { name }
  licenseInfo { spdxId }
  isArchived
  isEmpty
  isDisabled
  pushedAt
`;

/**
 * @typedef {Object} GraphQLRepo
 * @property {number} databaseId - Repository database ID.
 * @property {string} nameWithOwner - "owner/name".
 * @property {string|null} description - Repository description.
 * @property {number|null} stargazerCount - Star count.
 * @property {number|null} forkCount - Fork count.
 * @property {number|null} diskUsage - Size in KB.
 * @property {Object|null} primaryLanguage - Primary language.
 * @property {Object|null} defaultBranchRef - Default branch.
 * @property {Object|null} licenseInfo - License info.
 * @property {boolean} isArchived - Archived flag.
 * @property {boolean} isEmpty - Empty flag.
 * @property {boolean} isDisabled - Disabled flag.
 * @property {string|null} pushedAt - Last push ISO string.
 */

/**
 * Enrich up to `limit` discovered repos with stars, size, language and the real
 * default branch via batched GraphQL.
 * @param {DB} db - SQLite store.
 * @param {GitHubAPI} api - GitHub API client.
 * @param {number} [limit=2000] - Max repos to enrich.
 * @returns {Promise<{updated: number, missing: number, remaining: number, throttled: boolean}>} Result.
   */
export async function backfillMetadata(db, api, limit = 2000) {
  const rows = await db.getReposNeedingMetadata(limit);
  let updated = 0;
  let missing = 0;

  for (let i = 0; i < rows.length; i += GRAPHQL_BATCH) {
    const chunk = rows.slice(i, i + GRAPHQL_BATCH);
    const aliases = chunk
      .map((row, index) => {
        const slash = row.full_name.indexOf("/");
        const owner = slash === -1 ? row.full_name : row.full_name.slice(0, slash);
        const name = slash === -1 ? "" : row.full_name.slice(slash + 1);
        return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(
          name
        )}) { ${REPO_FIELDS} }`;
      })
      .join("\n");

    const query = `query {\n${aliases}\nrateLimit { cost remaining resetAt }\n}`;

    let response;
    try {
      response = await api.graphql(query);
    } catch (error) {
      console.error(`Metadata batch failed: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      continue;
    }

    if (response.throttled) {
      return { updated, missing, remaining: response.remaining, throttled: true };
    }

    const data = response.data || {};
    for (let index = 0; index < chunk.length; index++) {
      const row = chunk[index];
      const repo = data[`r${index}`];

      if (!repo) {
        missing++;
        await db.markMetadataMissing(row.id, "repository not found (GraphQL null)");
        continue;
      }

      await db.updateRepoMetadata(row.id, {
        node_id: null,
        stars: repo.stargazerCount,
        forks: repo.forkCount,
        size_kb: repo.diskUsage,
        language: repo.primaryLanguage?.name ?? null,
        default_branch: repo.defaultBranchRef?.name ?? null,
        description: repo.description,
        license: repo.licenseInfo?.spdxId ?? null,
        topics: null,
        pushed_at: repo.pushedAt,
        is_archived: repo.isArchived,
        is_empty: repo.isEmpty,
        is_disabled: repo.isDisabled,
      });
      updated++;

      if (repo.isEmpty) await db.markContentFetched(row.id, "empty repository");
      else if (repo.isDisabled) await db.markContentFetched(row.id, "repository disabled");
    }

    if (response.remaining < 200) {
      return { updated, missing, remaining: response.remaining, throttled: true };
    }
  }

  return {
    updated,
    missing,
    remaining: api.getGraphqlBudget().remaining,
    throttled: false,
  };
}

/**
 * Progress summary for the seeder, used by `stats` and the runners.
 * @param {DB} db - SQLite store.
 * @returns {Object} Seed progress.
   */
export async function getSeedProgress(db) {
  const stored = await loadQueue(db);
  if (!stored) return { started: false, done: false, rangesLeft: 0 };
  return { started: true, done: stored.queue.length === 0, rangesLeft: stored.queue.length };
}
