import { createHash } from 'node:crypto';
import { createMongoClient, DB_NAME } from '../../lib/mongo.server.js';

/**
 * @file Shared Mongo layer for the world enrichers. Mongo is the single
 * source of truth — there is no serving database. Entities are keyed by their
 * string key (the Mongo _id), and every write is an idempotent upsert with a
 * deterministic content id, so a crash mid-batch only replays work: it never
 * duplicates rows and never needs a transaction.
 */

/**
 * Connect and make sure the world collections have their indexes.
 * @returns {Promise<{client: object, db: object}>}
 */
export async function connect() {
  const client = await createMongoClient().connect();
  const db = client.db(DB_NAME);
  await ensureIndexes(db);
  return { client, db };
}

/**
 * Idempotent index creation for the world model.
 * @param {object} db - Database handle.
 * @returns {Promise<void>}
 */
export async function ensureIndexes(db) {
  await db
    .collection("document")
    .createIndexes([{ key: { source: 1, external_id: 1 }, unique: true }]);
  await db.collection("event").createIndexes([
    { key: { occurred_at: 1 } },
    { key: { source: 1 } },
    { key: { kind: 1 } },
  ]);
  await db
    .collection("mention")
    .createIndexes([{ key: { event_id: 1 } }, { key: { entity_id: 1 } }]);
  await db
    .collection("event_entity")
    .createIndexes([{ key: { event_id: 1 } }, { key: { entity_id: 1 } }]);
  await db
    .collection("position")
    .createIndexes([{ key: { entity_id: 1 } }, { key: { event_id: 1 } }]);
  await db.collection("event_property").createIndexes([{ key: { event_id: 1 } }]);
}

/**
 * Deterministic hex id for a set of content fields. Upserting on it makes any
 * write replay-safe: reprocessing a batch rewrites the same documents.
 * @param {...unknown} parts - Content parts.
 * @returns {string} Hex digest.
 */
export function contentId(...parts) {
  return createHash("sha256")
    .update(parts.map((part) => String(part)).join("\u0000"))
    .digest("hex");
}

/**
 * Coerce a date-ish value to a Date.
 * @param {unknown} value - Value.
 * @returns {Date|null} Date or null.
 */
export function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "number") {
    // Seconds vs milliseconds.
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // MediaWiki: 2024-05-01T12:34:56Z. Date parses this natively, but a bare
  // year like "1942" parses as 1942-01-01 in local time; force UTC.
  if (/^\d{4}$/.test(trimmed)) return new Date(`${trimmed}-01-01T00:00:00Z`);
  const date = new Date(trimmed);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Ensure every entity row exists, without touching rows that already exist.
 * Subjects are refreshed separately by mergeEntities.
 * @param {object} db - Database handle.
 * @param {Array<Object>} rows - Entity rows.
 * @returns {Promise<void>}
 */
export async function upsertEntities(db, rows) {
  if (rows.length === 0) return;
  const now = new Date();
  const ops = rows.map((row) => ({
    updateOne: {
      filter: { _id: row.key },
      update: {
        $setOnInsert: {
          key: row.key,
          kind: row.kind ?? "unknown",
          name: row.name,
          lang: row.lang ?? null,
          description: row.description ?? null,
          aliases: row.aliases ?? [],
          metadata: row.metadata ?? {},
        },
        $set: { last_seen: now },
      },
      upsert: true,
    },
  }));
  await db.collection("entity").bulkWrite(ops);
}

/**
 * Merge new facts into entities that already exist (the subject of an article
 * or a message, a contributor, a sender). A display-name variant is added to
 * aliases instead of overwriting the first name.
 * @param {object} db - Database handle.
 * @param {Array<Object>} rows - Entity rows.
 * @returns {Promise<void>}
 */
export async function mergeEntities(db, rows) {
  if (rows.length === 0) return;
  const ops = rows.map((row) => ({
    updateOne: {
      filter: { _id: row.key },
      update: {
        $set: {
          kind: {
            $cond: [
              { $eq: ["$kind", "unknown"] },
              row.kind ?? "unknown",
              "$kind",
            ],
          },
          description: { $ifNull: ["$description", row.description ?? null] },
          aliases: {
            $setUnion: [
              { $ifNull: ["$aliases", []] },
              row.aliases ?? [],
              { $cond: [{ $ne: ["$name", row.name] }, [row.name], []] },
            ],
          },
          metadata: {
            $mergeObjects: [
              { $ifNull: ["$metadata", {}] },
              row.metadata ?? {},
            ],
          },
          last_seen: new Date(),
        },
      },
    },
  }));
  await db.collection("entity").bulkWrite(ops);
}

/**
 * Upsert documents and return external_id -> _id.
 * @param {object} db - Database handle.
 * @param {Array<Object>} rows - Document rows.
 * @returns {Promise<Map<string, object>>} Map.
 */
export async function upsertDocuments(db, rows) {
  if (rows.length === 0) return new Map();
  const ops = rows.map((row) => ({
    updateOne: {
      filter: { source: row.source, external_id: row.external_id },
      update: {
        $set: {
          kind: row.kind,
          title: row.title,
          lang: row.lang ?? null,
          uri: row.uri,
          text_bytes: row.text_bytes,
          text_hash: row.text_hash,
          observed_at: row.observed_at,
          valid_from: row.valid_from,
          metadata: row.metadata ?? {},
        },
      },
      upsert: true,
    },
  }));
  await db.collection("document").bulkWrite(ops);
  const ids = new Map();
  const found = await db
    .collection("document")
    .find(
      { source: rows[0].source, external_id: { $in: rows.map((row) => row.external_id) } },
      { projection: { _id: 1, external_id: 1 } }
    )
    .toArray();
  for (const doc of found) ids.set(doc.external_id, doc._id);
  return ids;
}

/**
 * Upsert rows whose _id was computed by the caller.
 * @param {object} db - Database handle.
 * @param {string} name - Collection name.
 * @param {Array<Object>} rows - Rows, each with _id.
 * @param {number} [chunkSize] - Bulk size.
 * @returns {Promise<void>}
 */
export async function upsertRows(db, name, rows, chunkSize = 1000) {
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    if (chunk.length === 0) continue;
    await db.collection(name).bulkWrite(
      chunk.map((row) => ({
        updateOne: {
          filter: { _id: row._id },
          update: { $set: row },
          upsert: true,
        },
      }))
    );
  }
}

/**
 * Format coordinates as EWKT, the geometry text form used by the event and
 * position collections.
 * @param {number} lon - Longitude.
 * @param {number} lat - Latitude.
 * @param {number} [alt] - Elevation.
 * @returns {string} EWKT point.
 */
export function point(lon, lat, alt = 0) {
  return `SRID=4326;POINTZ(${lon} ${lat} ${alt})`;
}

/**
 * Read the ingest cursor for a source/stage pair.
 * @param {object} db - Database handle.
 * @param {string} source - Source key.
 * @param {string} stage - Stage key.
 * @returns {Promise<{cursor: string|null, stats: Record<string, unknown>}>} State.
 */
export async function getState(db, source, stage) {
  const doc = await db
    .collection("ingest_state")
    .findOne({ _id: `${source}:${stage}` });
  return doc
    ? { cursor: doc.cursor ?? null, stats: doc.stats ?? {} }
    : { cursor: null, stats: {} };
}

/**
 * Persist the ingest cursor and stats. Called after the batch data has been
 * written; every write is idempotent, so moving the cursor late only replays.
 * @param {object} db - Database handle.
 * @param {string} source - Source key.
 * @param {string} stage - Stage key.
 * @param {string} cursor - Cursor value.
 * @param {Record<string, unknown>} [stats] - Stats to store.
 * @returns {Promise<void>}
 */
export async function setState(db, source, stage, cursor, stats = {}) {
  await db
    .collection("ingest_state")
    .updateOne(
      { _id: `${source}:${stage}` },
      { $set: { cursor, stats, updated_at: new Date() } },
      { upsert: true }
    );
}
