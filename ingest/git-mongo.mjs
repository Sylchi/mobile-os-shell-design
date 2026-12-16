#!/usr/bin/env node
import { std } from '../lib/quickjs.manifest.js';
/**
 * Ingest a git repository into MongoDB by its object graph.
 *
 * The scraper in github.js walks the GitHub API one path at a time and writes
 * one tree_entries document per (repo, path). Both halves are O(paths) over the
 * network and the disk. A git repository is already a content-addressed store:
 * every blob, tree and commit is named by the hash of its bytes, so the same
 * file in two repositories is the same object. Mirroring that graph is one
 * smart-HTTP fetch and a handful of bulk inserts per repo.
 *
 * The transport and pack parser live in `ingest/git/` and run entirely in Node,
 * so this script does not need a `git` executable in the container.
 *
 * Layout (collections prefixed `git_` by default):
 *
 *   git_repos    _id = "owner/name"  head, refs, counts, source
 *   git_refs     _id = "owner/name|refs/heads/main"  -> sha
 *   git_commits  _id = sha  tree, parents, author, committer, message
 *   git_trees    _id = sha  entries: [{mode, type, name, sha}]
 *   git_blobs    _id = sha  size, data (raw bytes)
 *
 * Every `_id` is the content hash, so re-ingesting is idempotent and two repos
 * that share a file share the document. Nothing is keyed by (repo, path).
 *
 * Usage:
 *   node ingest/git-mongo.mjs <url|path> [--name owner/name] [--include-binary]
 *                                       [--max-blob-mb 8] [--token TOKEN]
 *                                       [--branch NAME] [--depth N]
 */

import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';
import { openRepository } from './git/index.js';

const BATCH = 500;

function parseArgs(argv) {
  const out = {
    source: null,
    name: null,
    includeBinary: false,
    maxBlobBytes: 8 * 1024 * 1024,
    token: (std.getenv('GITHUB_TOKEN')) || (std.getenv('GH_TOKEN')) || null,
    branch: null,
    depth: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name') out.name = argv[++i];
    else if (a === '--include-binary') out.includeBinary = true;
    else if (a === '--max-blob-mb') out.maxBlobBytes = Number(argv[++i]) * 1024 * 1024;
    else if (a === '--token') out.token = argv[++i];
    else if (a === '--branch') out.branch = argv[++i];
    else if (a === '--depth') out.depth = Number(argv[++i]);
    else if (!out.source) out.source = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!out.source) throw new Error('usage: node ingest/git-mongo.mjs <url|path> [--name owner/name]');
  out.name ??= deriveName(out.source);
  return out;
}

/** "https://github.com/a/b.git" and "/x/a/b" both become "a/b". */
function deriveName(source) {
  const trimmed = source.replace(/\.git$/, '').replace(/\/+$/, '');
  const parts = trimmed.split(/[/:]/).filter(Boolean);
  if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  return parts[parts.length - 1] || 'unknown';
}

function looksBinary(content) {
  const end = Math.min(content.length, 8192);
  for (let i = 0; i < end; i++) if (content[i] === 0) return true;
  return false;
}

function toCommit(doc) {
  const text = doc.content.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split >= 0 ? text.slice(0, split) : text;
  const message = split >= 0 ? text.slice(split + 2) : '';
  const out = { _id: doc.sha, parents: [], tree: null, author: null, committer: null, message };
  for (const line of head.split('\n')) {
    if (line.startsWith('tree ')) out.tree = line.slice(5).trim();
    else if (line.startsWith('parent ')) out.parents.push(line.slice(7).trim());
    else if (line.startsWith('author ')) out.author = parseSignature(line.slice(7));
    else if (line.startsWith('committer ')) out.committer = parseSignature(line.slice(10));
  }
  return out;
}

function parseSignature(value) {
  const m = value.match(/^(.*) <(.*)> (\d+) ([+-]\d+)$/);
  if (!m) return { raw: value };
  return { name: m[1], email: m[2], time: Number(m[3]), tz: m[4] };
}

function toTree(doc) {
  const entries = [];
  const buf = doc.content;
  let p = 0;
  while (p < buf.length) {
    const sp = buf.indexOf(32, p); // space after mode
    if (sp < 0) break;
    const nul = buf.indexOf(0, sp); // NUL after name
    if (nul < 0) break;
    const mode = buf.subarray(p, sp).toString();
    const name = buf.subarray(sp + 1, nul).toString('utf8');
    const sha = buf.subarray(nul + 1, nul + 21).toString('hex');
    const type = mode === '40000' ? 'tree' : mode === '160000' ? 'commit' : 'blob';
    entries.push({ mode, type, name, sha });
    p = nul + 21;
  }
  return { _id: doc.sha, entries };
}

/**
 * Upsert derived documents (commits, trees) so a parser change re-writes them.
 * Blob payloads never change for a given hash, so they stay insert-only.
 */
async function upsertDocs(col, docs) {
  if (docs.length === 0) return 0;
  await col.bulkWrite(
    docs.map((d) => ({ updateOne: { filter: { _id: d._id }, update: { $set: d }, upsert: true } })),
    { ordered: false },
  );
  return docs.length;
}

/**
 * Insert the documents whose `_id` is not already stored, in one round trip.
 *
 * An existence check first would be a second query per batch, and the batch is
 * exactly the case where the answer is usually "all of them". Duplicate keys
 * are expected when two repositories share a file, so an unordered insert that
 * tolerates them is both cheaper and free of the check-then-write race.
 */
async function insertNew(col, docs) {
  if (docs.length === 0) return 0;
  try {
    const result = await col.insertMany(docs, { ordered: false });
    return result.insertedCount;
  } catch (err) {
    if (err.code !== 11000 && !err.writeErrors) throw err;
    return err.result?.insertedCount ?? docs.length - (err.writeErrors?.length ?? 0);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const client = createMongoClient({ maxPoolSize: 8 });
  await client.connect();
  const db = client.db(DB_NAME);
  const repos = db.collection('git_repos');
  const refsCol = db.collection('git_refs');
  const commits = db.collection('git_commits');
  const trees = db.collection('git_trees');
  const blobs = db.collection('git_blobs');

  const started = Date.now();
  const repository = await openRepository(opts.source, {
    token: opts.token,
    branch: opts.branch,
    depth: opts.depth,
    allRefs: !opts.branch,
    timeoutMs: Number((std.getenv('GIT_HTTP_TIMEOUT_MS')) || 20 * 60 * 1000),
  });
  const fetchedAt = Date.now();

  const objects = repository.listObjects();
  const byType = { commit: [], tree: [], blob: [], tag: [] };
  for (const o of objects) (byType[o.type] ??= []).push(o);

  const stats = { commits: 0, trees: 0, blobs: 0, skipped: 0, rawBytes: 0, newBytes: 0 };

  // Commits and trees are small and always kept: they are what makes a path
  // resolvable without storing a document per path per repo.
  for (const [type, col, convert] of [
    ['commit', commits, toCommit],
    ['tree', trees, toTree],
  ]) {
    const list = byType[type] ?? [];
    for (let i = 0; i < list.length; i += BATCH) {
      const slice = list.slice(i, i + BATCH);
      const docs = [];
      for (const info of slice) {
        const object = await repository.getObject(info.sha);
        if (!object) continue;
        docs.push(convert({ sha: object.sha, type: object.type, content: object.data }));
      }
      stats[type === 'commit' ? 'commits' : 'trees'] += await upsertDocs(col, docs);
    }
  }

  for (let i = 0; i < byType.blob.length; i += BATCH) {
    const slice = byType.blob.slice(i, i + BATCH).filter((o) => o.size <= opts.maxBlobBytes);
    stats.skipped += byType.blob.slice(i, i + BATCH).length - slice.length;
    if (slice.length === 0) continue;
    const docs = [];
    for (const info of slice) {
      const object = await repository.getObject(info.sha);
      if (!object || object.type !== 'blob') continue;
      if (!opts.includeBinary && looksBinary(object.data)) {
        stats.skipped += 1;
        continue;
      }
      stats.rawBytes += object.data.length;
      // Stored raw. WiredTiger already compresses with zstd, and deflating a
      // text blob first made the collection *larger*: zstd cannot compress
      // deflate output a second time, so the only thing left to pay for is the
      // extra framing. Measured on express: 44.6 MB deflated vs 41.8 MB raw.
      docs.push({ _id: object.sha, size: object.data.length, data: object.data });
    }
    const inserted = await insertNew(blobs, docs);
    stats.blobs += inserted;
  }

  const refs = [...repository.refs.entries()]
    .filter(([ref]) => ref !== 'HEAD')
    .map(([ref, sha]) => ({ ref, sha }));
  await insertNew(
    refsCol,
    refs.map((r) => ({ _id: `${opts.name}|${r.ref}`, repo: opts.name, ref: r.ref, sha: r.sha })),
  );

  await repos.updateOne(
    { _id: opts.name },
    {
      $set: {
        url: repository.source,
        head: repository.head,
        refs: refs.map((r) => r.ref),
        object_counts: {
          commits: byType.commit.length,
          trees: byType.tree.length,
          blobs: byType.blob.length,
        },
        ingested_at: new Date(),
        skipped_blobs: stats.skipped,
      },
    },
    { upsert: true },
  );

  const doneAt = Date.now();

  const report = {
    repo: opts.name,
    objects: objects.length,
    commits: byType.commit.length,
    trees: byType.tree.length,
    blobs: byType.blob.length,
    new_commits: stats.commits,
    new_trees: stats.trees,
    new_blobs: stats.blobs,
    skipped_blobs: stats.skipped,
    fetch_ms: fetchedAt - started,
    ingest_ms: doneAt - fetchedAt,
    blob_bytes_read: stats.rawBytes,
  };
  console.log(JSON.stringify(report, null, 2));

  await client.close();
}

main().catch((err) => {
  console.error(err.stack || String(err));
  std.exit(1);
});
