#!/usr/bin/env node
import { std } from '../lib/quickjs.manifest.js';
/**
 * Rewrite the existing personal-data collections into the canonical schema.
 *
 * Every write is driven by the same constructors the ingest writers use, so
 * running this twice produces the same documents. Legacy fields are removed
 * in place; nothing is wrapped or copied into a compatibility layer.
 *
 * Usage:
 *   node ingest/migrate-schema.mjs                # Google + Facebook + vault
 *   node ingest/migrate-schema.mjs --only=google
 *   node ingest/migrate-schema.mjs --wiki-limit=10000   # opt-in wiki slice
 */
import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';
import { extractInlineAttachments } from "../lib/attachments.js";
import {
  normalizeCookie,
  normalizeFacebookAvatar,
  normalizeFacebookMessage,
  normalizeFacebookThread,
  normalizeGoogleItem,
  normalizeOutbox,
  normalizeSecret,
  normalizeWikiArticle,
} from "../lib/schema.js";

const BATCH = Number((std.getenv('MIGRATE_BATCH')) || 500);

const argv = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const match = arg.match(/^--([^=]+)(?:=(.*))?$/s);
    return match ? [match[1], match[2] ?? true] : [arg.replace(/^--/, ""), true];
  }),
);
const ONLY = String(argv.only || "").split(",").filter(Boolean);
const WIKI_LIMIT = Number(argv["wiki-limit"] || 0);

const LEGACY_GOOGLE = {
  metadata: "",
  created_at: "",
  updated_at: "",
  ingested_at: "",
  external_id: "",
  content: "",
};

const LEGACY_MESSAGE = {
  rawText: "",
  aria: "",
  sentAtRaw: "",
};

const LEGACY_THREAD = {
  headerText: "",
  about: "",
  profileLinks: "",
  messagesDone: "",
};

const LEGACY_AVATAR = {
  avatarPath: "",
  avatarUrl: "",
};

const LEGACY_DATE_FIELDS = { created: "", updated: "" };

function wanted(name) {
  return ONLY.length === 0 || ONLY.includes(name);
}

async function migrateCollection({ db, name, legacy, transform, label = name }) {
  const col = db.collection(name);
  const total = await col.estimatedDocumentCount();
  console.log(`[migrate] ${label}: ${total.toLocaleString()} docs`);
  let processed = 0;
  let changed = 0;
  let cursor = null;
  for (;;) {
    const filter = cursor ? { _id: { $gt: cursor } } : {};
    const rows = await col.find(filter).sort({ _id: 1 }).limit(BATCH).toArray();
    if (!rows.length) break;
    const ops = [];
    for (const row of rows) {
      cursor = row._id;
      const doc = await transform(row);
      if (!doc) continue;
      delete doc._id;
      ops.push({
        updateOne: {
          filter: { _id: row._id },
          update: { $set: doc, $unset: legacy },
        },
      });
    }
    if (ops.length) {
      const result = await col.bulkWrite(ops, { ordered: false });
      changed += result.modifiedCount ?? 0;
    }
    processed += rows.length;
    if (processed % (BATCH * 20) === 0 || processed === total) {
      console.log(`[migrate] ${label}: ${processed.toLocaleString()}/${total.toLocaleString()}`);
    }
  }
  console.log(`[migrate] ${label}: done (${changed.toLocaleString()} rewritten)`);
}

async function migrateGoogle(db) {
  await migrateCollection({
    db,
    name: "google_items",
    legacy: LEGACY_GOOGLE,
    transform: async (row) => normalizeGoogleItem(row),
  });
}

async function migrateFacebook(db) {
  await migrateCollection({
    db,
    name: "facebook_messages",
    legacy: LEGACY_MESSAGE,
    transform: async (row) => {
      const attachments = await extractInlineAttachments(row._id, row.attachments);
      return normalizeFacebookMessage({ ...row, attachments });
    },
  });
  await migrateCollection({
    db,
    name: "facebook_threads",
    legacy: LEGACY_THREAD,
    transform: async (row) => normalizeFacebookThread(row),
  });
  await migrateCollection({
    db,
    name: "facebook_avatars",
    legacy: LEGACY_AVATAR,
    transform: async (row) => normalizeFacebookAvatar(row),
  });
}

async function migrateVault(db) {
  await migrateCollection({
    db,
    name: "secrets",
    legacy: LEGACY_DATE_FIELDS,
    transform: async (row) => normalizeSecret(row),
  });
  await migrateCollection({
    db,
    name: "cookies",
    legacy: LEGACY_DATE_FIELDS,
    transform: async (row) => normalizeCookie(row),
  });
}

async function migrateOutbox(db) {
  await migrateCollection({
    db,
    name: "os_outbox",
    legacy: { },
    transform: async (row) => normalizeOutbox(row),
  });
}

async function migrateWiki(db, limit) {
  const col = db.collection("wiki_articles");
  console.log(`[migrate] wiki_articles: opt-in slice of ${limit.toLocaleString()} docs`);
  let processed = 0;
  let cursor = 0;
  while (processed < limit) {
    const rows = await col
      .find(
        { _id: { $gt: cursor }, $or: [{ updatedAt: { $exists: false } }, { ingestedAt: { $exists: false } }] },
        { projection: { _id: 1, namespace: 1, title: 1, revision_id: 1, revisionId: 1, timestamp: 1, updatedAt: 1, contributor: 1, text: 1, model: 1, format: 1, ingested_at: 1, ingestedAt: 1 } },
      )
      .sort({ _id: 1 })
      .limit(Math.min(BATCH, limit - processed))
      .toArray();
    if (!rows.length) break;
    const ops = rows.map((row) => {
      cursor = row._id;
      const doc = normalizeWikiArticle(row);
      delete doc._id;
      return {
        updateOne: {
          filter: { _id: row._id },
          update: {
            $set: doc,
            $unset: { revision_id: "", timestamp: "", ingested_at: "" },
          },
        },
      };
    });
    await col.bulkWrite(ops, { ordered: false });
    processed += rows.length;
    if (processed % (BATCH * 20) === 0) {
      console.log(`[migrate] wiki_articles: ${processed.toLocaleString()}`);
    }
  }
  console.log(`[migrate] wiki_articles: migrated ${processed.toLocaleString()} docs`);
}

/**
 * Drop indexes whose keys still describe the legacy schema. This has to run
 * before the rewrite: the old unique `service_external` index spans
 * `external_id`, and removing that field would make every row collide on null.
 */
async function dropLegacyIndexes(db) {
  const drops = [
    ["google_items", "service_photo_captured"],
    ["google_items", "service_photo_favorite"],
    ["google_items", "service_drive_updated"],
    ["google_items", "service_contact_title"],
    ["google_items", "service_calendar_start"],
    ["google_items", "service_gmail_date"],
    ["google_items", "service_labels_recent"],
    ["google_items", "service_external"],
    ["secrets", "updated"],
    ["secrets", "domain"],
  ];
  for (const [collection, index] of drops) {
    await db.collection(collection).dropIndex(index).catch(() => undefined);
  }
}

/**
 * A concurrent legacy ingestor can insert the same service/externalId twice.
 * Keep the oldest document (the one that already carries archive paths) and
 * drop the stragglers before rebuilding the unique index.
 */
async function dedupeGoogle(db) {
  const col = db.collection("google_items");
  const groups = await col
    .aggregate([
      { $match: { externalId: { $type: "string", $ne: "" } } },
      { $group: { _id: { service: "$service", externalId: "$externalId" }, ids: { $push: "$_id" }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray();
  let removed = 0;
  for (const group of groups) {
    const ids = group.ids.sort((a, b) => String(a).localeCompare(String(b)));
    const extras = ids.slice(1);
    if (!extras.length) continue;
    const result = await col.deleteMany({ _id: { $in: extras } });
    removed += result.deletedCount ?? 0;
  }
  if (removed) console.log(`[migrate] removed ${removed} duplicate google_items`);
}

/** Recreate the canonical indexes after the rewrite. */
async function resetIndexes(db) {
  await db
    .collection("google_items")
    .createIndexes([{ key: { service: 1, externalId: 1 }, name: "service_external", unique: true }])
    .catch((error) => console.warn("[migrate] google index:", error.message));
  await db
    .collection("secrets")
    .createIndexes([
      { key: { updatedAt: -1, _id: -1 }, name: "updated" },
      { key: { domain: 1, _id: 1 }, name: "domain" },
      { key: { type: 1, updatedAt: -1 }, name: "type_updated" },
    ])
    .catch((error) => console.warn("[migrate] secret index:", error.message));
  await db
    .collection("cookies")
    .createIndexes([{ key: { domain: 1, name: 1 }, name: "domain_name" }])
    .catch((error) => console.warn("[migrate] cookie index:", error.message));
}

async function main() {
  const client = createMongoClient({ maxPoolSize: 8 });
  await client.connect();
  const db = client.db(DB_NAME);
  try {
    await dropLegacyIndexes(db);
    if (wanted("google")) await migrateGoogle(db);
    if (wanted("facebook")) await migrateFacebook(db);
    if (wanted("vault")) await migrateVault(db);
    if (wanted("outbox")) await migrateOutbox(db);
    if (WIKI_LIMIT > 0 && wanted("wiki")) await migrateWiki(db, WIKI_LIMIT);
    await dedupeGoogle(db);
    await resetIndexes(db);
    console.log("[migrate] complete");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error("[migrate] failed:", error);
  std.exit(1);
});
