import { std } from '../lib/quickjs.manifest.js';
import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';

/**
 * @file Progress and integrity report for the pinned Wikipedia ingestion.
 * Reads the frozen manifest, per-file state and the live heartbeat, then
 * prints done/total files, article totals and the remaining files. With
 * `--audit` it asserts every manifest file finished and exits non-zero
 * otherwise. With `--watch` it refreshes every 30 seconds.
 */

const WATCH = process.argv.includes("--watch");
const AUDIT = process.argv.includes("--audit");

/**
 * Pick the manifest the ingestor would use: newest unfinished, else newest.
 * @param {object} db
 * @returns {Promise<any|null>}
 */
async function pickManifest(db) {
  const [unfinished] = await db
    .collection("wiki_dump_manifest")
    .find({ done: { $ne: true } })
    .sort({ date: -1 })
    .limit(1)
    .toArray();
  if (unfinished) return unfinished;
  const [latest] = await db
    .collection("wiki_dump_manifest")
    .find()
    .sort({ date: -1 })
    .limit(1)
    .toArray();
  return latest ?? null;
}

/**
 * @param {object} db
 */
async function report(db) {
  const manifest = await pickManifest(db);
  if (!manifest) {
    console.log("No wiki_dump_manifest yet — the ingestor has not started.");
    return { complete: false };
  }

  const names = manifest.files.map((file) => file.name);
  const states = await db
    .collection("wiki_dump_files")
    .find({ _id: { $in: names } }, { projection: { done: 1, count: 1, last_title: 1 } })
    .toArray();
  const byName = new Map(states.map((state) => [state._id, state]));
  const done = states.filter((state) => state.done).length;
  const ingested = states.reduce((sum, state) => sum + (state.count ?? 0), 0);
  const articles = await db.collection("wiki_articles").estimatedDocumentCount();
  const heartbeat = await db.collection("wiki_ingest").findOne({ _id: "current" });

  const remaining = manifest.files.filter((file) => !byName.get(file.name)?.done);
  const age = heartbeat ? ((Date.now() - heartbeat.updated_at) / 1000).toFixed(0) : "?";

  console.log(`Generation ${manifest.date}${manifest.done ? " (complete)" : ""}`);
  console.log(`  Files:    ${done}/${manifest.files.length}`);
  console.log(`  Articles: ${articles.toLocaleString()} in DB`);
  console.log(`  Counted:  ${ingested.toLocaleString()} (sum of per-file counts)`);
  console.log(`  Heartbeat: ${age}s ago`);
  console.log(`  Remaining: ${remaining.length} file(s)`);
  for (const file of remaining.slice(0, 5)) {
    const state = byName.get(file.name);
    const at = state?.last_title ? ` after ${state.last_title}` : " (not started)";
    console.log(`    - ${file.name}${at}`);
  }
  if (remaining.length > 5) console.log(`    ... ${remaining.length - 5} more`);

  const complete = done === manifest.files.length;
  return { complete, done, total: manifest.files.length, articles };
}

async function main() {
  const client = createMongoClient();
  await client.connect();
  const db = client.db(DB_NAME);
  try {
    for (;;) {
      const result = await report(db);
      if (AUDIT) {
        if (!result.complete) {
          console.error("\nAUDIT FAIL: generation is not fully ingested.");
          process.exitCode = 1;
          return;
        }
        console.log("\nAUDIT PASS: every manifest file is complete.");
        return;
      }
      if (!WATCH) return;
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      console.log("");
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  std.exit(1);
});
