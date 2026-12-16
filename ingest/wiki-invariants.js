/**
 * Learn the constraint rules and store them.
 *
 * A rule is `anchor -> type` with a precision and a lift over the corpus-wide
 * type share, plus the members actually seen. Anchors are phrases (the previous
 * two terms by default): a single word almost never constrains the next one,
 * while "on march" -> number and "in march" -> year fall out of the data at
 * 93-100% precision with 12-97 surviving members.
 *
 * This is a *lookup* layer, not part of the packed stream. Nothing is added to
 * the document record: the anchor has already been decoded, so its constraint
 * is free at read time. The rules exist so a query can prune the candidate set
 * from the whole vocabulary to a few dozen members.
 */
import { getDb } from '../lib/mongo.server.js';
import { stripWiki, tokenizePlain } from '../lib/wiki-terms.js';
import { typeTransitions, deriveRules, pruneStats } from '../lib/wiki-invariants.js';

const RULES = 'wiki_invariants';
const STATE = 'ingest_state';

function flag(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(String(raw).trim());
}

function number(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

async function ensureIndexes(db) {
  await Promise.all([
    db.collection(RULES).createIndex({ type: 1, precision: -1 }),
    db.collection(RULES).createIndex({ count: -1 }),
  ]);
}

/**
 * Build the transition table over a bounded slice of the corpus.
 *
 * The table is kept in memory (a 12k-article slice is ~2.3M tokens and tens of
 * MB); the output is a few dozen rules. That asymmetry is the point: the corpus
 * is scanned once, the constraint layer stays tiny.
 */
export async function buildWikiInvariants(options = {}) {
  const db = options.db ?? (await getDb());
  const limit = options.limit ?? number('WIKI_INVARIANT_DOCS', 12000);
  const batchSize = options.batchSize ?? number('WIKI_BATCH', 500);
  const width = options.width ?? number('WIKI_INVARIANT_WINDOW', 2);
  const minCount = options.minCount ?? number('WIKI_INVARIANT_MIN_COUNT', 50);
  const minPrecision = options.minPrecision ?? number('WIKI_INVARIANT_MIN_PRECISION', 0.9);
  const minLift = options.minLift ?? number('WIKI_INVARIANT_MIN_LIFT', 3);
  const dryRun = options.dryRun ?? flag('WIKI_DRY_RUN', false);
  const log = options.log ?? (() => {});

  const started = Date.now();
  const streams = [];
  let docs = 0;
  let tokens = 0;
  const vocab = new Set();

  // Spread the sample across the whole id space. An id-ordered prefix is not a
  // sample: the first 12k ids are 35M tokens of unusually long articles, 15x
  // the corpus average, and their rules describe a different corpus.
  const maxIdRow = await db
    .collection('wiki_articles')
    .find({}, { projection: { _id: 1 } })
    .sort({ _id: -1 })
    .limit(1)
    .next();
  const maxId = Number(maxIdRow?._id ?? 0);
  const perProbe = Math.max(1, batchSize);
  const probes = Math.max(1, Math.ceil(limit / perProbe));
  let after = -1;
  for (let probe = 0; probe < probes && docs < limit; probe += 1) {
    after = Math.max(after, Math.floor((maxId * probe) / probes) - 1);
    const rows = await db
      .collection('wiki_articles')
      .find(
        { _id: { $gt: after }, namespace: 0, model: 'wikitext' },
        { projection: { text: 1 } },
      )
      .sort({ _id: 1 })
      .limit(Math.min(perProbe, limit - docs))
      .toArray();
    if (rows.length === 0) break;
    for (const row of rows) {
      const terms = tokenizePlain(stripWiki(row.text ?? '', { tidy: false }));
      if (terms.length <= width) continue;
      streams.push(terms);
      tokens += terms.length;
      for (const term of terms) vocab.add(term);
      docs += 1;
    }
    after = rows[rows.length - 1]._id;
    log(`scan probe=${probe}/${probes} docs=${docs} tokens=${tokens} vocab=${vocab.size}`);
  }

  const transitions = typeTransitions(streams, { width, minAnchorCount: minCount });
  const rules = deriveRules(transitions, { minCount, minPrecision, minLift });
  const stats = pruneStats(rules, vocab.size);
  const summary = {
    docs,
    tokens,
    vocab: vocab.size,
    anchors: transitions.size,
    ...stats,
    durationMs: Date.now() - started,
  };

  if (!dryRun) {
    await ensureIndexes(db);
    // A run is authoritative: the sample is spread across the id space, so a
    // rule that is no longer produced is stale, not merely unseen today.
    await db.collection(RULES).deleteMany({});
    if (rules.length > 0) {
      const ops = rules.map(rule => ({
        replaceOne: {
          filter: { _id: rule.anchor },
          replacement: {
            _id: rule.anchor,
            type: rule.type,
            precision: rule.precision,
            lift: rule.lift,
            count: rule.count,
            total: rule.total,
            branch: rule.branch,
            updatedAt: new Date().toISOString(),
          },
          upsert: true,
        },
      }));
      await db.collection(RULES).bulkWrite(ops, { ordered: false });
    }
    await db.collection(STATE).updateOne(
      { _id: 'wiki.invariants' },
      { $set: { updatedAt: new Date().toISOString(), width, summary } },
      { upsert: true },
    );
  }

  return { ...summary, top: rules.slice(0, 50) };
}

/** Stored rules, biggest constraint first. */
export async function wikiInvariantStats(db) {
  const target = db ?? (await getDb());
  const stored = await target.collection(RULES).countDocuments();
  const top = await target
    .collection(RULES)
    .find({}, { projection: { type: 1, precision: 1, branch: 1, count: 1 } })
    .sort({ count: -1 })
    .limit(10)
    .toArray();
  return { stored, top };
}

/** Drop the learned rules and their cursor. */
export async function dropWikiInvariants(db) {
  const target = db ?? (await getDb());
  await target.collection(RULES).deleteMany({});
  await target.collection(STATE).deleteOne({ _id: 'wiki.invariants' });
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
  const result = await buildWikiInvariants({
    limit: Number(args.limit ?? number('WIKI_INVARIANT_DOCS', 12000)),
    batchSize: Number(args.batch ?? number('WIKI_BATCH', 500)),
    width: Number(args.window ?? number('WIKI_INVARIANT_WINDOW', 2)),
    minCount: Number(args['min-count'] ?? number('WIKI_INVARIANT_MIN_COUNT', 50)),
    minPrecision: Number(args['min-precision'] ?? number('WIKI_INVARIANT_MIN_PRECISION', 0.9)),
    minLift: Number(args['min-lift'] ?? number('WIKI_INVARIANT_MIN_LIFT', 3)),
    dryRun: Boolean(args['dry-run']) || flag('WIKI_DRY_RUN', false),
    log: message => console.log(message),
  });
  console.log(JSON.stringify({
    docs: result.docs,
    tokens: result.tokens,
    vocab: result.vocab,
    anchors: result.anchors,
    rules: result.rules,
    medianBranch: result.medianBranch,
    weightedBranch: result.weightedBranch,
    reduction: result.reduction,
    durationMs: result.durationMs,
    dryRun: Boolean(args['dry-run']),
  }));
  const top = result.top.slice(0, 8).map(rule =>
    `${rule.anchor} -> ${rule.type} ${Math.round(rule.precision * 100)}% branch ${rule.branch}`);
  console.log(top.join('\n'));
}

// Importing this file for tests must not start a scan.
if (process.env.WIKI_INVARIANTS_NO_MAIN !== '1' && process.argv[1]?.includes('wiki-invariants')) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
