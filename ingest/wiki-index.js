/**
 * Wiki term index: vocabulary + packed per-article token streams.
 *
 * Resolution 0 is a vocabulary: every distinct word token gets a stable
 * integer id. Resolution 1 is the article itself as a varint stream of those
 * ids. The prose is not copied anywhere; `wiki_articles.text` stays the source
 * of truth and this is derived state that can be rebuilt from it.
 *
 * Why this is smaller, not bigger: the measured average article is ~4 KB of
 * wikitext but only ~1.1 KB of prose. Its term stream is ~264 ids ordered by
 * frequency, so most ids are one byte and no id needs more than three while the
 * vocabulary stays under 2^21. That is a 5-10x reduction against wikitext and
 * still keeps every word addressable.
 *
 * The worker is resumable: one cursor in `ingest_state`, writes before the
 * cursor moves, upserts keyed by article id. Running it twice over the same
 * range rewrites the same documents and advances nothing twice.
 *
 * Usage:
 *   bin/msr ingest/wiki-index.js                      # index until caught up
 *   bin/msr ingest/wiki-index.js --limit=5000         # bounded run
 *   bin/msr ingest/wiki-index.js --sample=20000       # vocabulary scan size
 *   bin/msr ingest/wiki-index.js --dry-run            # measure, write nothing
 *   bin/msr ingest/wiki-index.js --idle               # keep watching for rows
 *
 * Env: WIKI_BATCH (rows per read), WIKI_SAMPLE (vocabulary scan), WIKI_LIMIT,
 * WIKI_IDLE_MS, WIKI_DRY_RUN.
 */
import { getDb } from '../lib/mongo.server.js';
import { wikiTerms } from '../lib/wiki-terms.js';
import { MAX_3_BYTE_ID, MAX_TOKEN_ID, decodeVarints, encodeVarints } from '../lib/varint.js';

export const VOCAB = 'wiki_vocab';
export const DOC_TERMS = 'wiki_doc_terms';
export const STATE = 'ingest_state';
const STATE_ID = 'wiki.index';

const env = name => globalThis.process?.env?.[name];

function number(name, fallback) {
  const value = Number(env(name));
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function flag(name, fallback) {
  const value = env(name);
  if (value == null || value === '') return fallback;
  return value === '1' || value === 'true' || value === 'yes';
}

function toBytes(value) {
  if (!value) return new Uint8Array();
  if (value instanceof Uint8Array) return value;
  if (value.buffer instanceof Uint8Array) return value.buffer;
  if (value.buffer) return new Uint8Array(value.buffer);
  return Uint8Array.from(value);
}

async function bulkWrite(collection, operations, chunk = 5000) {
  for (let i = 0; i < operations.length; i += chunk) {
    const slice = operations.slice(i, i + chunk);
    if (slice.length === 0) continue;
    await collection.bulkWrite(slice, { ordered: false });
  }
}

/** Create the indexes once. Safe to call from every process start. */
export async function ensureWikiIndexes(db) {
  await db.collection(VOCAB).createIndex({ t: 1 }, { unique: true, name: 'vocab_term' });
}

/** Read this worker's cursor and totals. */
export async function readWikiState(db) {
  const doc = await db.collection(STATE).findOne({ _id: STATE_ID });
  const stored = doc?.stats ?? {};
  return {
    cursor: Number(doc?.cursor ?? 0),
    vocabSample: Number(doc?.vocabSample ?? 0),
    stats: {
      docs: Number(stored.docs ?? 0),
      tokens: Number(stored.tokens ?? 0),
      rawBytes: Number(stored.rawBytes ?? 0),
      plainBytes: Number(stored.plainBytes ?? 0),
      packedBytes: Number(stored.packedBytes ?? 0),
    },
  };
}

async function saveWikiState(db, patch) {
  await db.collection(STATE).updateOne(
    { _id: STATE_ID },
    { $set: { ...patch, updated_at: new Date() } },
    { upsert: true },
  );
}

/** Load `term -> id` for the encoder. */
export async function loadVocabulary(db) {
  // The whole vocabulary is loaded at once: the encoder needs every id, and a
  // partial map would hand out duplicate ids for terms it did not see.
  const rows = await db.collection(VOCAB).find({}, { projection: { _id: 1, t: 1 } }).toArray();
  const byTerm = new Map();
  let maxId = 0;
  for (const row of rows) {
    byTerm.set(String(row.t), row._id);
    if (row._id > maxId) maxId = row._id;
  }
  return { byTerm, maxId };
}

async function articleBatch(db, after, size) {
  return db
    .collection('wiki_articles')
    .find(
      { _id: { $gt: after }, namespace: 0, model: 'wikitext' },
      { projection: { text: 1 } },
    )
    .sort({ _id: 1 })
    .limit(size)
    .toArray();
}

/**
 * First pass: count tokens over a bounded scan and assign ids by frequency.
 *
 * Scanning the article id space from the start (instead of `$sample`) keeps
 * the result deterministic and uses the `_id` index; a random sample over 24M
 * documents was taking minutes, this takes seconds. Terms already in the
 * vocabulary keep their id, so a re-run or a later extension never renumbers.
 *
 * @param {object} db
 * @param {{sample?: number, readSize?: number, dryRun?: boolean, log?: Function}} [options]
 */
export async function buildWikiVocabulary(db, options = {}) {
  const sample = options.sample ?? number('WIKI_SAMPLE', 20000);
  const readSize = options.readSize ?? number('WIKI_BATCH', 500);
  const dryRun = options.dryRun ?? flag('WIKI_DRY_RUN', false);
  const log = options.log ?? (() => {});
  const started = Date.now();

  const counts = new Map();
  // Sample across the whole id space, not just the first N rows: ids are not
  // uniformly dense, and a prefix scan over-represents a handful of huge early
  // articles. Each probe reads a contiguous run, so the index still does range
  // reads, while the probes themselves spread over the corpus.
  const maxIdRow = await db
    .collection('wiki_articles')
    .find({}, { projection: { _id: 1 } })
    .sort({ _id: -1 })
    .limit(1)
    .next();
  const maxId = Number(maxIdRow?._id ?? 0);
  const probes = Math.max(1, Math.min(Math.ceil(sample / readSize), maxId + 1));
  const seenDocs = new Set();
  let scanned = 0;
  let after = -1;
  for (let probe = 0; probe < probes && scanned < sample; probe += 1) {
    after = Math.max(after, Math.floor((maxId * probe) / probes) - 1);
    const rows = await articleBatch(db, after, Math.min(readSize, sample - scanned));
    if (rows.length === 0) break;
    for (const row of rows) {
      if (seenDocs.has(row._id)) continue;
      seenDocs.add(row._id);
      const terms = wikiTerms(row.text ?? '').terms;
      scanned += 1;
      if (terms.length === 0) continue;
      const seenTerms = new Set();
      for (const term of terms) {
        let entry = counts.get(term);
        if (!entry) {
          entry = { df: 0, n: 0 };
          counts.set(term, entry);
        }
        entry.n += 1;
        seenTerms.add(term);
      }
      for (const term of seenTerms) counts.get(term).df += 1;
    }
    after = rows[rows.length - 1]._id;
    log(`vocab probe=${probe}/${probes} docs=${scanned} terms=${counts.size}`);
  }

  // Frequency order is what makes the common case one byte.
  const ordered = [...counts].sort((a, b) => b[1].n - a[1].n || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const existing = await loadVocabulary(db);
  const nextIdStart = existing.maxId + 1;
  let nextId = nextIdStart;
  const operations = [];
  let added = 0;
  for (const [term, entry] of ordered) {
    const id = existing.byTerm.get(term);
    if (id === undefined) {
      if (nextId > MAX_TOKEN_ID) throw new Error(`Vocabulary exceeded ${MAX_TOKEN_ID} ids.`);
      operations.push({
        updateOne: {
          filter: { _id: nextId },
          update: { $set: { t: term, df: entry.df, n: entry.n } },
          upsert: true,
        },
      });
      nextId += 1;
      added += 1;
    } else {
      operations.push({
        updateOne: { filter: { _id: id }, update: { $set: { df: entry.df, n: entry.n } } },
      });
    }
  }
  if (!dryRun) {
    await bulkWrite(db.collection(VOCAB), operations);
    await saveWikiState(db, {
      vocabSample: scanned,
      vocab: {
        terms: existing.byTerm.size + added,
        sample: scanned,
        builtAt: new Date(),
        maxId: nextId - 1,
      },
    });
  }

  return {
    docs: scanned,
    terms: counts.size,
    added,
    nextId: nextId - 1,
    maxIdUsed: nextId - 1,
    threeByteLimit: MAX_3_BYTE_ID,
    durationMs: Date.now() - started,
  };
}

/** Replace or insert one article's packed stream. */
async function writeDocuments(db, docs) {
  await bulkWrite(
    db.collection(DOC_TERMS),
    docs.map(doc => ({
      replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true },
    })),
    2000,
  );
}

/**
 * Second pass: article -> varint token stream.
 *
 * The cursor moves only after the batch is durable, so a crash replays one
 * batch instead of losing it. Ids discovered after the vocabulary scan are
 * appended (never renumbered) and written before the stream that uses them.
 *
 * @param {object} db
 * @param {{limit?: number, readSize?: number, dryRun?: boolean, log?: Function, onBatch?: Function}} [options]
 */
export async function indexWikiArticles(db, options = {}) {
  const limit = options.limit ?? number('WIKI_LIMIT', 0);
  const readSize = options.readSize ?? number('WIKI_BATCH', 2000);
  const dryRun = options.dryRun ?? flag('WIKI_DRY_RUN', false);
  const log = options.log ?? (() => {});
  const started = Date.now();

  const state = await readWikiState(db);
  let cursor = state.cursor;
  const stats = { ...state.stats };
  const { byTerm, maxId: storedMax } = await loadVocabulary(db);
  let nextId = storedMax + 1;
  let processed = 0;
  let addedTerms = 0;
  let bytesRaw = 0;
  let bytesPlain = 0;
  let tokens = 0;
  let packed = 0;

  while (limit === 0 || processed < limit) {
    const size = limit === 0 ? readSize : Math.min(readSize, limit - processed);
    const rows = await articleBatch(db, cursor, size);
    if (rows.length === 0) break;

    const docs = [];
    const newTerms = [];
    for (const row of rows) {
      const { plain, terms } = wikiTerms(row.text ?? '', { tidy: false });
      const ids = new Array(terms.length);
      for (let i = 0; i < terms.length; i += 1) {
        const term = terms[i];
        let id = byTerm.get(term);
        if (id === undefined) {
          if (nextId > MAX_TOKEN_ID) throw new Error(`Vocabulary exceeded ${MAX_TOKEN_ID} ids.`);
          id = nextId;
          nextId += 1;
          byTerm.set(term, id);
          newTerms.push({ _id: id, t: term, df: 0, n: 0 });
          addedTerms += 1;
        }
        ids[i] = id;
      }
      const packedBytes = encodeVarints(ids);
      // `b` mirrors the binary size so Mongo can report totals without
      // decoding; `n` is the token count.
      docs.push({
        _id: row._id,
        n: ids.length,
        b: packedBytes.length,
        terms: packedBytes,
      });
      bytesRaw += Buffer.byteLength(String(row.text ?? ''));
      bytesPlain += Buffer.byteLength(plain);
      tokens += ids.length;
      packed += packedBytes.length;
    }

    Object.assign(stats, {
      docs: stats.docs + rows.length,
      tokens: stats.tokens + tokens,
      rawBytes: stats.rawBytes + bytesRaw,
      plainBytes: stats.plainBytes + bytesPlain,
      packedBytes: stats.packedBytes + packed,
    });

    if (!dryRun) {
      if (newTerms.length > 0) {
        await bulkWrite(
          db.collection(VOCAB),
          newTerms.map(doc => ({
            updateOne: { filter: { _id: doc._id }, update: { $set: doc }, upsert: true },
          })),
          2000,
        );
      }
      await writeDocuments(db, docs);
      cursor = rows[rows.length - 1]._id;
      await saveWikiState(db, { cursor, stats });
    } else {
      cursor = rows[rows.length - 1]._id;
    }

    processed += rows.length;
    log(
      `index cursor=${cursor} rows=${rows.length} tokens=${tokens} ` +
        `raw=${bytesRaw} packed=${packed} newTerms=${addedTerms}`,
    );
    if (options.onBatch) await options.onBatch(rows.length);
    bytesRaw = 0;
    bytesPlain = 0;
    tokens = 0;
    packed = 0;
  }

  return {
    docs: processed,
    addedTerms,
    cursor,
    totals: stats,
    ratio:
      stats.packedBytes > 0
        ? Number((stats.rawBytes / stats.packedBytes).toFixed(2))
        : null,
    durationMs: Date.now() - started,
  };
}

/** Cheap totals from the state document and the vocabulary size. */
export async function wikiIndexStats(db) {
  const state = await readWikiState(db);
  const indexedTerms = await db.collection(VOCAB).estimatedDocumentCount();
  const bytesPerToken =
    state.stats.packedBytes > 0 && state.stats.tokens > 0
      ? state.stats.packedBytes / state.stats.tokens
      : 0;
  return {
    ...state,
    vocabulary: indexedTerms,
    bytesPerToken: Number(bytesPerToken.toFixed(2)),
    compression:
      state.stats.packedBytes > 0
        ? Number((state.stats.rawBytes / state.stats.packedBytes).toFixed(2))
        : null,
  };
}

/** Decode one indexed article back to term ids (tests, tooling). */
export async function readDocumentTerms(db, articleId) {
  const doc = await db.collection(DOC_TERMS).findOne({ _id: articleId });
  if (!doc) return null;
  return { id: articleId, tokens: doc.n, bytes: doc.b, ids: decodeVarints(toBytes(doc.terms)) };
}

/** Drop derived state. Test-only: the corpus in `wiki_articles` is untouched. */
export async function dropWikiIndex(db) {
  await Promise.all([
    db.collection(VOCAB).drop().catch(() => undefined),
    db.collection(DOC_TERMS).drop().catch(() => undefined),
    db.collection(STATE).deleteOne({ _id: STATE_ID }),
  ]);
}

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq === -1) out[body] = true;
    else out[body.slice(0, eq)] = body.slice(eq + 1);
  }
  return out;
}

async function main() {
  const args = parseArgs(globalThis.process?.argv?.slice(2) ?? []);
  const options = {
    limit: Number(args.limit ?? number('WIKI_LIMIT', 0)),
    sample: Number(args.sample ?? number('WIKI_SAMPLE', 20000)),
    readSize: Number(args.batch ?? number('WIKI_BATCH', 500)),
    dryRun: Boolean(args['dry-run']) || flag('WIKI_DRY_RUN', false),
    log: line => console.log(line),
  };
  const idle = Boolean(args.idle) || number('WIKI_IDLE_MS', 0) > 0;
  const idleMs = number('WIKI_IDLE_MS', 10000);

  const db = await getDb();
  await ensureWikiIndexes(db);
  const vocab = await buildWikiVocabulary(db, options);
  console.log(JSON.stringify({ phase: 'vocab', ...vocab }));

  let cursor = (await readWikiState(db)).cursor;
  do {
    const result = await indexWikiArticles(db, options);
    console.log(JSON.stringify({ phase: 'index', ...result }));
    if (!idle || result.docs === 0) break;
    cursor = result.cursor;
    await new Promise(resolve => setTimeout(resolve, idleMs));
  } while (idle);

  console.log(JSON.stringify({ phase: 'stats', ...(await wikiIndexStats(db)) }));
}

// `process.argv` exists under both runtimes; importing this file for tests must
// not start a backfill.
if (env('WIKI_INDEX_NO_MAIN') !== '1' && globalThis.process?.argv?.[1]?.includes('wiki-index')) {
  main().catch(error => {
    console.error(error);
    globalThis.process.exit?.(1);
  });
}
