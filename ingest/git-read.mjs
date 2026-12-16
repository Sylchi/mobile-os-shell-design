#!/usr/bin/env node
import { std } from '../lib/quickjs.manifest.js';
/**
 * Read back what git-mongo.mjs stored, by walking the object graph.
 *
 * The ingest writes no (repo, path) documents. A path is resolved by starting
 * at a commit's root tree and following one entry per component, which is the
 * same walk git itself does. The win is that a directory shared by two branches
 * or two repositories is one document, not one document per path per repo.
 *
 * Usage:
 *   node ingest/git-read.mjs ls  <repo> [ref] [path]
 *   node ingest/git-read.mjs cat <repo> [ref] <path>
 *   node ingest/git-read.mjs log <repo> [n]
 */

import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';

async function main() {
  const [cmd, repo, ...rest] = process.argv.slice(2);
  if (!cmd || !repo) throw new Error('usage: node ingest/git-read.mjs <ls|cat|log> <repo> [args]');

  const client = createMongoClient();
  await client.connect();
  const db = client.db(DB_NAME);
  const repos = db.collection('git_repos');
  const refs = db.collection('git_refs');
  const commits = db.collection('git_commits');
  const trees = db.collection('git_trees');
  const blobs = db.collection('git_blobs');

  const record = await repos.findOne({ _id: repo });
  if (!record) throw new Error(`unknown repo: ${repo}`);

  async function resolveCommit(ref) {
    if (!ref || ref === 'HEAD') return record.head;
    if (/^[0-9a-f]{40}$/.test(ref)) return ref;
    const full = ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
    const r = await refs.findOne({ _id: `${repo}|${full}` });
    if (r) return r.sha;
    const c = await commits.findOne({ _id: ref });
    if (c) return ref;
    throw new Error(`unknown ref: ${ref}`);
  }

  async function treeAt(commitSha, path) {
    const commit = await commits.findOne({ _id: commitSha });
    if (!commit) throw new Error(`unknown commit: ${commitSha}`);
    let sha = commit.tree;
    for (const part of path.split('/').filter(Boolean)) {
      const tree = await trees.findOne({ _id: sha });
      if (!tree) throw new Error(`not a tree: ${sha}`);
      const entry = tree.entries.find((e) => e.name === part);
      if (!entry) throw new Error(`not found: ${path}`);
      sha = entry.sha;
    }
    return sha;
  }

  if (cmd === 'ls') {
    const [ref, path = ''] = rest;
    const commitSha = await resolveCommit(ref);
    const sha = await treeAt(commitSha, path);
    const tree = await trees.findOne({ _id: sha });
    if (!tree) {
      const blob = await blobs.findOne({ _id: sha });
      console.log(`${sha} ${blob?.size ?? '?'} bytes (blob)`);
    } else {
      for (const e of tree.entries) console.log(`${e.mode} ${e.type.padEnd(4)} ${e.sha} ${e.name}`);
    }
  } else if (cmd === 'cat') {
    const [ref, path] = rest;
    const commitSha = await resolveCommit(ref);
    const sha = await treeAt(commitSha, path);
    const blob = await blobs.findOne({ _id: sha });
    if (!blob) throw new Error(`blob not stored (skipped as binary or too large): ${sha}`);
    process.stdout.write(Buffer.isBuffer(blob.data) ? blob.data : Buffer.from(blob.data.buffer));
  } else if (cmd === 'log') {
    const [n = '10'] = rest;
    let sha = await resolveCommit(null);
    for (let i = 0; i < Number(n) && sha; i++) {
      const c = await commits.findOne({ _id: sha });
      if (!c) break;
      const subject = c.message.split('\n')[0];
      const who = c.author?.name ?? '?';
      console.log(`${sha.slice(0, 10)} ${who.padEnd(16)} ${subject}`);
      sha = c.parents[0] || null;
    }
  } else {
    throw new Error(`unknown command: ${cmd}`);
  }

  await client.close();
}

main().catch((err) => {
  console.error(err.message || String(err));
  std.exit(1);
});
