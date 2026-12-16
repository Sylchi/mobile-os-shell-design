import { std } from '../lib/quickjs.manifest.js';


import { WikiDB } from "./wiki-db.js";

/**
 * @file Streaming Wikipedia ingestor. Downloads one pinned English Wikipedia
 * pages-articles dump generation straight from dumps.wikimedia.org,
 * decompresses it with a system bzip2 process (Node's zlib has no bzip2) and
 * writes articles into Mongo in the same pass — nothing is stored on disk.
 *
 * The generation is frozen in the `wiki_dump_manifest` collection: a dated
 * directory (e.g. 20261201) plus the exact chained file list. This means a
 * restart never chases a moving `latest` pointer or a half-regenerated
 * listing. Within a generation, files are the ones whose page-id ranges chain:
 * every file starts exactly one past the end of the previous one.
 *
 * Resumability: each file records `{count, last_title}` in the
 * `wiki_dump_files` collection as it goes. A restart skips pages until past
 * the last recorded title, so a crash mid-file only replays one batch.
 * `--until-done` supervises the whole generation, retrying failed files round
 * after round until every file is complete and verified.
 *
 * Concurrency: multiple dump files stream in parallel (default 4). Each stream
 * is independent — download, decompress, parse and Mongo writes for one file
 * overlap with every other file's pipeline.
 */

/** Root of the dated enwiki dump generations. */
const DUMP_ROOT = "https://dumps.wikimedia.org/enwiki/";

/** Dated multistream data files, e.g. enwiki-20261201-pages-articles-multistream1.xml-p1p41242.bz2. */
const DUMP_FILE_RE = /enwiki-(\d{8})-pages-articles-multistream\d+\.xml-p(\d+)p(\d+)\.bz2(?!-)/g;

/** Pause between supervised retry rounds that made no progress. */
const IDLE_BACKOFF_MS = Number((std.getenv('WIKI_IDLE_BACKOFF_MS')) || 60_000);

/** Articles per Mongo batch write. */
const BATCH = Number((std.getenv('WIKI_BATCH')) || 2000);

/** Namespaces skipped by default (Special, User, User talk, Wikipedia, Wikipedia talk). */
const SKIP_NS = new Set(
  ((std.getenv('WIKI_SKIP_NS')) ?? "-1,2,3,4,5")
    .split(",")
    .map((value) => Number(value.trim()))
    .filter(Number.isFinite)
);

/** Retry budget for a single file download (dump servers 429 aggressively). */
const MAX_TRIES = 8;

/** System bzip2 decompressor; Node's zlib has no bzip2. `-d -c` = decompress to stdout. */
const DECOMPRESSOR = (std.getenv('WIKI_DECOMPRESSOR')) || "lbzip2";

/**
 * Newest dated generation under the dump root.
 * @returns {Promise<string>} `YYYYMMDD`.
 */
async function discoverNewestDate() {
  const response = await fetch(DUMP_ROOT);
  if (!response.ok) throw new Error(`dump root HTTP ${response.status}`);
  const html = await response.text();
  const dates = [...html.matchAll(/href="(\d{8})\/"/g)]
    .map((match) => match[1])
    .sort();
  const date = dates.at(-1);
  if (!date) throw new Error("no dated dump generations found");
  return date;
}

/**
 * List one dated generation: keep the multistream data files and walk the
 * page-range chain from page 1. The listing repeats each file (href + text),
 * so candidates are de-duplicated by start id, widest range winning.
 * @param {string} base - Dated generation URL.
 * @returns {Promise<Array<{name: string, start: number, end: number}>>} Chained files.
 */
async function listFiles(base) {
  const response = await fetch(base);
  if (!response.ok) throw new Error(`dump listing HTTP ${response.status}`);
  const html = await response.text();

  /** @type {Map<number, {name: string, start: number, end: number}>} */
  const byStart = new Map();
  for (const match of html.matchAll(DUMP_FILE_RE)) {
    const start = Number(match[2]);
    const end = Number(match[3]);
    const name = match[0];
    const existing = byStart.get(start);
    if (!existing || existing.end < end) byStart.set(start, { name, start, end });
  }

  // Walk the chain: page 1 first, then each file starting one past the
  // previous end. Duplicate starts were resolved to the widest range above.
  const files = [];
  let expected = 1;
  for (;;) {
    const file = byStart.get(expected);
    if (!file) break;
    files.push(file);
    expected = file.end + 1;
  }
  if (files.length === 0) throw new Error("no chained dump files found in the listing");
  return files;
}

/**
 * Load (or create and persist) the manifest for one dated generation. Freezing
 * the exact file list means a restart never chases a moving `latest` pointer
 * or a half-regenerated listing.
 * @param {WikiDB} db - Wiki store.
 * @param {string} date - `YYYYMMDD`.
 * @returns {Promise<{date: string, base: string, files: Array<{name: string, start: number, end: number}>}>} Manifest.
 */
async function ensureManifest(db, date) {
  if (!/^\d{8}$/.test(date)) throw new Error(`bad dump date ${date}`);
  const existing = await db.collection("wiki_dump_manifest").findOne({ _id: date });
  if (existing?.files?.length) return existing;
  const base = `${DUMP_ROOT}${date}/`;
  const files = await listFiles(base);
  const manifest = { _id: date, date, base, files, created_at: Date.now() };
  await db.collection("wiki_dump_manifest").updateOne(
    { _id: date },
    { $set: manifest },
    { upsert: true }
  );
  return manifest;
}

/**
 * Resolve which generation to ingest: an explicit WIKI_DUMP_DATE, else the
 * newest unfinished manifest, else the newest dated generation.
 * @param {WikiDB} db - Wiki store.
 * @returns {Promise<{date: string, base: string, files: Array<{name: string, start: number, end: number}>}>} Manifest.
 */
async function loadManifest(db) {
  if ((std.getenv('WIKI_DUMP_DATE'))) {
    return ensureManifest(db, (std.getenv('WIKI_DUMP_DATE')).trim());
  }
  const [unfinished] = await db
    .collection("wiki_dump_manifest")
    .find({ done: { $ne: true } })
    .sort({ date: -1 })
    .limit(1)
    .toArray();
  if (unfinished?.files?.length) return unfinished;
  return ensureManifest(db, await discoverNewestDate());
}

/**
 * Decode XML entities.
 * @param {string} text - Text with XML entities.
 * @returns {string} Decoded text.
 */
function decodeXml(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Streaming page parser: consumes decompressed dump bytes as an async
 * iterable and yields one article per `<page>` element. Titles, namespaces,
 * revisions and wikitext are extracted line-wise; the text body may span
 * lines.
 * @param {AsyncIterable<Buffer|string|Uint8Array>} source - Decompressed bytes.
 * @yields {import("./wiki-db.js").WikiArticle} Article.
 */
export async function* parsePages(source) {
  const decoder = new TextDecoder();
  let buffer = "";
  let inPage = false;
  let currentPage = { namespace: 0, model: "wikitext", format: "text/x-wiki" };
  let inText = false;
  let textBuffer = "";

  for await (const value of source) {
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === "<page>") {
        inPage = true;
        currentPage = { namespace: 0, model: "wikitext", format: "text/x-wiki" };
      } else if (trimmed === "</page>") {
        if (inPage && currentPage.id && currentPage.title && currentPage.text !== undefined) {
          yield currentPage;
        }
        inPage = false;
        currentPage = {};
      } else if (!inPage) {
        continue;
      } else if (!inText) {
        const titleMatch = trimmed.match(/^<title>(.+)<\/title>$/);
        if (titleMatch) {
          currentPage.title = decodeXml(titleMatch[1]);
          continue;
        }
        const nsMatch = trimmed.match(/^<ns>(\d+)<\/ns>$/);
        if (nsMatch) {
          currentPage.namespace = parseInt(nsMatch[1], 10);
          continue;
        }
        const idMatch = trimmed.match(/^<id>(\d+)<\/id>$/);
        if (idMatch) {
          if (!currentPage.id) currentPage.id = parseInt(idMatch[1], 10);
          else if (!currentPage.revision_id) currentPage.revision_id = parseInt(idMatch[1], 10);
          continue;
        }
        const tsMatch = trimmed.match(/^<timestamp>(.+)<\/timestamp>$/);
        if (tsMatch) {
          currentPage.timestamp = tsMatch[1];
          continue;
        }
        const userMatch = trimmed.match(/^<username>(.+)<\/username>$/);
        if (userMatch) {
          currentPage.contributor = decodeXml(userMatch[1]);
          continue;
        }
        const ipMatch = trimmed.match(/^<ip>(.+)<\/ip>$/);
        if (ipMatch) {
          currentPage.contributor = ipMatch[1];
          continue;
        }
        const modelMatch = trimmed.match(/^<model>(.+)<\/model>$/);
        if (modelMatch) {
          currentPage.model = modelMatch[1];
          continue;
        }
        const formatMatch = trimmed.match(/^<format>(.+)<\/format>$/);
        if (formatMatch) {
          currentPage.format = formatMatch[1];
          continue;
        }
        if (trimmed.startsWith("<text")) {
          inText = true;
          const textStart = trimmed.indexOf(">") + 1;
          if (trimmed.endsWith("</text>")) {
            currentPage.text = decodeXml(trimmed.slice(textStart, trimmed.lastIndexOf("</text>")));
            inText = false;
          } else if (textStart < trimmed.length) {
            textBuffer = trimmed.slice(textStart);
          } else {
            textBuffer = "";
          }
        }
      } else {
        if (trimmed.endsWith("</text>")) {
          textBuffer += `\n${trimmed.slice(0, -"</text>".length)}`;
          currentPage.text = decodeXml(textBuffer);
          inText = false;
          textBuffer = "";
        } else {
          textBuffer += `\n${trimmed}`;
        }
      }
    }
  }

  buffer += decoder.decode();
  const trailing = buffer.trim();
  if (inPage && !inText && trailing) {
    const titleMatch = trailing.match(/^<title>(.+)<\/title>$/);
    if (titleMatch && !currentPage.title) currentPage.title = decodeXml(titleMatch[1]);
  }
}

/**
 * Fetch one dump file with retries, yielding decompressed chunks as they
 * arrive. The body is a web stream; it is adapted to a node async iterable
 * and piped through bzip2 decompression in the same pass.
 * @param {string} url - File URL.
 * @yields {Buffer} Decompressed chunks.
 */
async function* downloadDecompressed(url) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    /** @type {import("stream").Readable|null} */
    let body = null;
    /** @type {import("process spawn").ChildProcess|null} */
    let child = null;
    let ok = false;
    try {
      const response = await fetch(url);
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      body = Readable.fromWeb(response.body);
      child = spawn(DECOMPRESSOR, ["-d", "-c"], { stdio: ["pipe", "pipe", "ignore"] });
      const closed = new Promise((resolve) => child.on("close", resolve));
      // Early consumer close destroys the feed and kills the decoder; the
      // resulting EPIPE is expected and must not surface as a failure.
      child.stdin.on("error", () => {});
      body.on("error", () => child?.kill("SIGKILL"));
      body.pipe(child.stdin);
      for await (const chunk of child.stdout) yield chunk;
      const code = await closed;
      if (code !== 0) throw new Error(`decompressor exit ${code}`);
      ok = true;
    } catch (error) {
      lastError = error;
    } finally {
      body?.destroy();
      if (child && child.exitCode === null) child.kill("SIGKILL");
    }
    if (ok) return;
    if (attempt === MAX_TRIES) break;
    // Dump servers 429 aggressively; back off and retry the whole file.
    await new Promise((resolve) => setTimeout(resolve, 30_000 * attempt));
  }
  throw lastError ?? new Error("download failed");
}

/**
 * Ingest one dump file, streaming download → decompress → parse → Mongo.
 * @param {WikiDB} db - Wiki store.
 * @param {{name: string}} file - Dump file.
 * @param {{lastTitle?: string, count?: number}} resume - Resume point.
 * @param {number} limit - Stop after this many new articles (Infinity for all).
 * @param {string} base - Dated generation URL.
 * @returns {Promise<number>} Article count written by this run.
 */
async function ingestFile(db, file, resume, limit, base) {
  const url = `${base}${file.name}`;
  const started = Date.now();
  let batch = [];
  let count = 0;
  let lastTitle = resume.lastTitle ?? null;
  let skipped = false;

  const flush = async () => {
    if (batch.length === 0) return;
    const pending = batch;
    batch = [];
    await db.upsertArticles(pending);
    await db.collection("wiki_dump_files").updateOne(
      { _id: file.name },
      { $set: { count: (resume.count ?? 0) + count, last_title: lastTitle } },
      { upsert: true }
    );
  };

  try {
    for await (const article of parsePages(downloadDecompressed(url))) {
      if (SKIP_NS.has(article.namespace)) continue;

      // Resume: pages within a file are title-sorted; skip until past the
      // last recorded title.
      if (resume.lastTitle && !(article.title > resume.lastTitle)) continue;
      resume.lastTitle = null;

      batch.push(article);
      count++;
      lastTitle = article.title;

      if (batch.length >= BATCH) await flush();
      if (count % 50000 === 0) {
        const elapsed = (Date.now() - started) / 1000;
        console.log(
          `  ${file.name}: ${count.toLocaleString()} articles (${(count / elapsed).toFixed(0)}/s) ${article.title}`
        );
      }
      if (count >= limit) {
        skipped = true;
        break;
      }
    }
    await flush();
  } catch (error) {
    await flush();
    throw error;
  }

  if (!skipped) {
    await db.collection("wiki_dump_files").updateOne(
      { _id: file.name },
      { $set: { done: true, processed_at: Date.now() } }
    );
  }

  const elapsed = (Date.now() - started) / 1000;
  console.log(
    `✓ ${file.name}: ${count.toLocaleString()} articles in ${elapsed.toFixed(0)}s`
  );
  return count;
}

/**
 * Persist a live progress snapshot so another shell can watch the run (and a
 * crash leaves evidence of how far it got).
 * @param {WikiDB} db - Wiki store.
 * @param {{date: string, files: Array<{name: string}>}} manifest - Pinned generation.
 * @returns {Promise<void>}
 */
async function writeProgress(db, manifest) {
  const names = manifest.files.map((file) => file.name);
  const states = await db
    .collection("wiki_dump_files")
    .find({ _id: { $in: names } }, { projection: { done: 1, count: 1 } })
    .toArray();
  const done = states.filter((state) => state.done).length;
  const ingested = states.reduce((sum, state) => sum + (state.count ?? 0), 0);
  const articles = await db.collection("wiki_articles").estimatedDocumentCount();
  await db.collection("wiki_ingest").updateOne(
    { _id: "current" },
    {
      $set: {
        updated_at: Date.now(),
        generation: manifest.date,
        files_total: manifest.files.length,
        files_done: done,
        articles,
        ingested_count_sum: ingested,
      },
    },
    { upsert: true }
  );
}

/**
 * Ingest a pinned dump generation as a pool of parallel streams: each worker
 * pulls the next unprocessed file and streams it download → decompress → parse
 * → Mongo, so downloads and writes overlap across files. With `untilDone` the
 * run retries failed files round after round until every file is complete.
 * @param {Object} [options]
 * @param {number} [options.limit] - Max articles total (Infinity for all).
 * @param {number} [options.concurrency] - Parallel file streams.
 * @param {boolean} [options.untilDone] - Keep retrying until all files finish.
 * @returns {Promise<{files: number, articles: number, complete: boolean}>} Run summary.
 */
export async function streamIngest(options = {}) {
  const limit = options.limit ?? Infinity;
  const concurrency = Math.max(
    1,
    options.concurrency ?? Number((std.getenv('WIKI_CONCURRENCY')) || 4)
  );
  const untilDone = options.untilDone ?? false;
  const db = await WikiDB.create();
  const manifest = await loadManifest(db);
  const { base, files, date } = manifest;

  console.log(
    `Generation ${date}: ${files.length} files, pages 1..${files[files.length - 1].end}`
  );
  console.log(`Streaming up to ${Math.min(concurrency, files.length)} files in parallel`);

  const heartbeat = setInterval(() => {
    writeProgress(db, manifest).catch(() => {});
  }, 60_000);
  await writeProgress(db, manifest).catch(() => {});

  let totalArticles = 0;
  let processedFiles = 0;
  let round = 0;

  try {
    for (;;) {
      round++;
      /** @type {Array<{file: {name: string}, resume: {lastTitle: string|null, count: number}}>} */
      const pending = [];
      for (const file of files) {
        const state = await db.collection("wiki_dump_files").findOne({ _id: file.name });
        if (state?.done) continue;
        pending.push({
          file,
          resume: { lastTitle: state?.last_title ?? null, count: state?.count ?? 0 },
        });
      }

      if (pending.length === 0) break;
      if (totalArticles >= limit) break;

      console.log(
        `\nRound ${round}: ${pending.length} file(s) remaining${untilDone ? " (supervised)" : ""}`
      );

      let nextFile = 0;
      let roundArticles = 0;
      /** Take files off the shared queue until it runs dry or the limit is hit. */
      const worker = async () => {
        for (;;) {
          if (totalArticles >= limit) return;
          const index = nextFile++;
          if (index >= pending.length) return;
          const { file, resume } = pending[index];
          console.log(
            `\nStreaming: ${file.name}${resume.lastTitle ? ` (resume after ${resume.lastTitle})` : ""}`
          );
          const budget = limit === Infinity ? Infinity : limit - totalArticles;
          if (budget <= 0) return;
          try {
            const written = await ingestFile(db, file, resume, budget, base);
            totalArticles += written;
            roundArticles += written;
            if (written > 0) processedFiles++;
          } catch (error) {
            if (!untilDone) throw error;
            console.error(`✗ ${file.name}: ${error.message} — will retry next round`);
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(concurrency, pending.length) }, worker)
      );

      if (!untilDone) break;
      if (totalArticles >= limit) break;
      if (roundArticles === 0) {
        console.log(`No progress this round; backing off ${IDLE_BACKOFF_MS / 1000}s`);
        await new Promise((resolve) => setTimeout(resolve, IDLE_BACKOFF_MS));
      }
    }
  } finally {
    clearInterval(heartbeat);
  }

  const states = await db
    .collection("wiki_dump_files")
    .find({ _id: { $in: files.map((file) => file.name) } }, { projection: { done: 1 } })
    .toArray();
  const done = states.filter((state) => state.done).length;
  const complete = done === files.length;
  if (complete) {
    await db.collection("wiki_dump_manifest").updateOne(
      { _id: date },
      { $set: { done: true, completed_at: Date.now() } }
    );
  }
  await writeProgress(db, manifest).catch(() => {});

  console.log(
    `\nIngest complete: ${processedFiles} file(s), ${totalArticles.toLocaleString()} new articles`
  );
  console.log(`Files done: ${done}/${files.length}${complete ? " ✓" : ""}`);
  const stats = await db.getStats();
  console.log(
    `Database: ${stats.articles.toLocaleString()} articles, ${(stats.dbSize / 1024 / 1024 / 1024).toFixed(2)} GB`
  );
  await db.close();
  return { files: processedFiles, articles: totalArticles, complete };
}

/**
 * Print wiki ingest statistics.
 * @returns {Promise<void>}
 */
export async function getWikiStats() {
  const db = await WikiDB.create();
  const stats = await db.getStats();
  console.log("Wikipedia Database Statistics:\n");
  console.log(`  Articles: ${stats.articles.toLocaleString()}`);
  console.log(`  Dump files: ${stats.files}`);
  console.log(`  Database size: ${(stats.dbSize / 1024 / 1024 / 1024).toFixed(2)} GB`);
  await db.close();
}

/**
 * CLI entry: `node wiki-stream.js [--limit=N] [--concurrency=N]
 * [--date=YYYYMMDD] [--until-done]`.
 */
async function main() {
  const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
  const limit = limitArg ? Number(limitArg.slice(8)) : Infinity;
  const concArg = process.argv.find((arg) => arg.startsWith("--concurrency="));
  const concurrency = concArg ? Number(concArg.slice(14)) : undefined;
  const dateArg = process.argv.find((arg) => arg.startsWith("--date="));
  if (dateArg) (std.getenv('WIKI_DUMP_DATE')) = dateArg.slice(7);
  const untilDone = process.argv.includes("--until-done");
  await streamIngest({ limit, concurrency, untilDone });
}

if (process.argv[1] && process.argv[1].endsWith("wiki-stream.js")) {
  main().catch((error) => {
    console.error(error);
    std.exit(1);
  });
}
