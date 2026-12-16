import * as std from 'qjs:std';
import { DB, Secrets } from "./db.js";
import { GitHubAPI } from "./github.js";
import { Indexer, discoverRepos } from "./indexer.js";
import { backfillMetadata, seedPopularRepos } from "./github-metadata.js";
import { isSourceEnabled, recordStatus } from "./status.js";

/**
 * Continuous GitHub runner with two independent roles:
 *
 *   GITHUB_MODE=discover  seed the most popular repos, enrich metadata and
 *                         advance the repository-ID enumeration cursor.
 *   GITHUB_MODE=fetch     download trees + contents, most-starred repos first.
 *   GITHUB_MODE=both      both roles in one process (handy for manual runs).
 *
 * They run as separate Nomad jobs so a multi-minute clone of a huge repository
 * never blocks discovery, and a restart never throws away the whole cycle.
 */

/** @type {string} Active runner mode. */
const MODE = ((std.getenv('GITHUB_MODE')) || "both");

/** @type {number} Discovery batch size. */
const DISCOVER_BATCH = Number((std.getenv('DISCOVER_BATCH')) || 2000);

/** @type {number} Fetch batch size. */
const FETCH_BATCH = Number((std.getenv('FETCH_BATCH')) || 100);

/** @type {number} Fetch concurrency. */
const FETCH_CONCURRENCY = Math.max(1, Number((std.getenv('FETCH_CONCURRENCY')) || 2));

/** @type {number} Seed batch size. */
const SEED_BATCH = Number((std.getenv('SEED_BATCH')) || 500);

/** @type {number} Metadata batch size. */
const METADATA_BATCH = Number((std.getenv('METADATA_BATCH')) || 1000);

/** @type {number} Sleep between loop iterations. */
const SLEEP_MS = Number((std.getenv('SLEEP_MS')) || 1000);

/** @type {number} Stats reporting interval. */
const STATS_EVERY = Number((std.getenv('STATS_EVERY')) || 10);

/**
 * @param {number} ms - Milliseconds to sleep.
 * @returns {Promise<void>}
   */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One discovery step: store a slice of the global star ranking, enrich a
 * slice of already-discovered repos, then advance the ID cursor.
 * @param {DB} db - SQLite store.
 * @param {GitHubAPI} api - GitHub API client.
 * @returns {Promise<void>}
   */
async function runDiscoverStep(db, api) {
  const seed = await seedPopularRepos(db, api, { maxRepos: SEED_BATCH });
  if (seed.saved > 0) {
    console.log(
      `[seed] stored ${seed.saved} popular repo(s), ${seed.queueLength} star range(s) left`
    );
  } else if (seed.done && (await db.getState("seed_done_logged")) !== "1") {
    await db.setState("seed_done_logged", "1");
    console.log(`[seed] top-starred repos are fully seeded (>= SEED_MIN_STARS)`);
  }

  const meta = await backfillMetadata(db, api, METADATA_BATCH);
  if (meta.updated > 0 || meta.missing > 0) {
    console.log(
      `[metadata] enriched ${meta.updated}, missing ${meta.missing}${
        meta.throttled ? " (GraphQL budget spent, resuming after reset)" : ""
      }`
    );
  }

  const since = parseInt(await db.getState("last_repo_id") || "0");
  const discovered = await discoverRepos(db, api, since, DISCOVER_BATCH);
  console.log(
    `[discover] +${discovered} repos, cursor ${await db.getState("last_repo_id")}`
  );
}

/**
 * One fetch step: take the most-starred pending repositories and work through
 * them with a small concurrency pool.
 * @param {DB} db - SQLite store.
 * @param {GitHubAPI} api - GitHub API client.
 * @param {Indexer} indexer - GitHub indexer.
 * @returns {Promise<number>} Number of completed repos.
   */
async function runFetchStep(db, api, indexer) {
  const pending = await db.getReposNeedingWork(FETCH_BATCH);
  if (pending.length === 0) {
    console.log("[fetch] queue empty; waiting for newly seeded repos");
    return 0;
  }

  const top = pending[0];
  console.log(
    `[fetch] ${pending.length} repos, next: ${top.full_name} ` +
      `(${top.stars.toLocaleString()} stars, ${top.size_kb.toLocaleString()} KB)`
  );

  let completed = 0;
  for (let i = 0; i < pending.length; i += FETCH_CONCURRENCY) {
    const chunk = pending.slice(i, i + FETCH_CONCURRENCY);
    const results = await Promise.allSettled(chunk.map((repo) => indexer.fetchContents(repo)));
    results.forEach((result, index) => {
      const repo = chunk[index];
      if (result.status === "fulfilled") {
        completed++;
      } else {
        console.error(`[fetch] ${repo.full_name}: ${result.reason?.message ?? result.reason}`);
      }
    });
  }

  console.log(`[fetch] completed ${completed}/${pending.length} repo(s)`);
  return completed;
}

/**
 * Log current scraper stats.
 * @param {DB} db - MongoDB store.
 * @returns {Promise<void>}
   */
async function logStats(db) {
  const stats = await db.getStats();
  console.log(
    `[stats] repos ${stats.repos.toLocaleString()} | enriched ${stats.enriched.toLocaleString()} | ` +
      `trees ${stats.indexed.toLocaleString()} | content ${stats.fetched.toLocaleString()} | ` +
      `pending ${stats.pending.toLocaleString()} | unavailable ${stats.unavailable.toLocaleString()}`
  );
  console.log(
    `[stats] tree entries ${stats.treeEntries.toLocaleString()} | blobs ${stats.blobs.toLocaleString()} ` +
      `(${(stats.blobSize / 1024 / 1024).toFixed(1)} MB) | cursor ${(await db.getState("last_repo_id")) || "0"}`
  );
}

/**
 * Main loop: discover and/or fetch until stopped.
 * @returns {Promise<void>}
   */
async function main() {
  const secrets = await Secrets.create();
  const token = await secrets.get("github_token");
  if (!token) {
    console.error("Error: no github_token in the secret store. Connect GitHub in the shell's Accounts app.");
    std.exit(1);
  }

  console.log(`GitHub Scraper - mode=${MODE}`);
  console.log(
    `fetch batch=${FETCH_BATCH} concurrency=${FETCH_CONCURRENCY} | discover batch=${DISCOVER_BATCH} | seed batch=${SEED_BATCH}`
  );

  const db = await DB.create();
  const api = new GitHubAPI(token);
  const indexer = new Indexer(db, api);

  let step = 0;
  while (true) {
    try {
      step++;

      const discoverOn = (MODE === "discover" || MODE === "both") && (await isSourceEnabled("github.discover"));
      const fetchOn = (MODE === "fetch" || MODE === "both") && (await isSourceEnabled("github.fetch"));

      if (MODE === "discover" || MODE === "both") {
        if (discoverOn) {
          await recordStatus("github.discover", { state: "running", note: `Step ${step}` });
          await runDiscoverStep(db, api);
          await recordStatus("github.discover", { state: "ok", note: `Step ${step} complete` });
        }
      }
      if (MODE === "fetch" || MODE === "both") {
        if (fetchOn) {
          await recordStatus("github.fetch", { state: "running", note: `Step ${step}` });
          await runFetchStep(db, api, indexer);
          await recordStatus("github.fetch", { state: "ok", note: `Step ${step} complete` });
        }
      }

      if (step % STATS_EVERY === 0) await logStats(db);
      if ((std.getenv('GITHUB_ONCE')) === "1") {
        await db.close();
        await secrets.close();
        std.exit(0);
      }
      await sleep(SLEEP_MS);
    } catch (error) {
      console.error(`✗ step ${step} failed: ${error.message}`);
      if (MODE === "discover") await recordStatus("github.discover", { state: "error", error: error.message });
      else if (MODE === "fetch") await recordStatus("github.fetch", { state: "error", error: error.message });
      else {
        await recordStatus("github.discover", { state: "error", error: error.message });
        await recordStatus("github.fetch", { state: "error", error: error.message });
      }
      if ((std.getenv('GITHUB_ONCE')) === "1") {
        await db.close();
        await secrets.close();
        std.exit(1);
      }
      console.error("Retrying in 30 seconds...");
      await sleep(30000);
    }
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  std.exit(1);
});
