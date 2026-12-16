import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';
import { SOURCES } from "./registry.js";

/**
 * Mongo-backed runtime state for the ingestion control plane.
 *
 *   ingest_settings  one doc per source: { enabled }
 *   ingest_status    one doc per source: last run / success / error / note
 *   ingest_accounts  one doc per provider: connection state and identity
 *
 * Runners write status here; the server reads it. Keeping the state in Mongo
 * means a restart of the server or a runner never loses the last known state.
 */

let clientPromise = null;
let dbPromise = null;

/**
 * Lazily connect and reuse one client per process.
 * @returns {Promise<object>}
 */
async function getDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      clientPromise = createMongoClient({ maxPoolSize: 4 }).connect();
      const client = await clientPromise;
      return client.db(DB_NAME);
    })().catch((error) => {
      dbPromise = null;
      clientPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

/** Cache of the enabled map; the flag changes rarely and is read per item. */
let enabledCache = { at: 0, map: null };
const ENABLED_TTL_MS = 2000;

/** Default enablement from the static registry. */
function defaultEnabledMap() {
  return Object.fromEntries(SOURCES.map((source) => [source.id, source.defaultEnabled]));
}

/**
 * Read the enabled map, filling in registry defaults.
 * @param {boolean} [fresh] - Skip the cache.
 * @returns {Promise<Record<string, boolean>>}
 */
export async function getEnabledMap(fresh = false) {
  if (!fresh && enabledCache.map && Date.now() - enabledCache.at < ENABLED_TTL_MS) {
    return enabledCache.map;
  }
  const map = defaultEnabledMap();
  try {
    const db = await getDb();
    const rows = await db.collection("ingest_settings").find({}).toArray();
    for (const row of rows) {
      if (row._id in map && typeof row.enabled === "boolean") map[row._id] = row.enabled;
    }
  } catch {
    // Mongo being unavailable must not stop a runner from working: fall back
    // to the registry defaults.
  }
  enabledCache = { at: Date.now(), map };
  return map;
}

/**
 * Whether a source is enabled.
 * @param {string} id - Source id.
 * @returns {Promise<boolean>}
 */
export async function isSourceEnabled(id) {
  const map = await getEnabledMap();
  return map[id] !== false;
}

/**
 * Persist an enabled flag and invalidate the cache.
 * @param {string} id - Source id.
 * @param {boolean} enabled - New value.
 * @returns {Promise<{id: string, enabled: boolean}>}
 */
export async function setSourceEnabled(id, enabled) {
  const db = await getDb();
  await db.collection("ingest_settings").updateOne(
    { _id: id },
    {
      $set: { enabled: Boolean(enabled), updatedAt: new Date() },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true }
  );
  enabledCache = { at: 0, map: null };
  return { id, enabled: Boolean(enabled) };
}

/**
 * Record the outcome of one source run.
 *
 * `state` is one of: running, ok, error, paused, idle.
 * @param {string} id - Source id.
 * @param {Object} patch - Fields to record.
 * @param {"running"|"ok"|"error"|"paused"|"idle"} [patch.state]
 * @param {string} [patch.error] - Human-readable error (no secrets).
 * @param {string} [patch.note] - Short progress note.
 * @param {Object} [patch.stats] - Optional numbers from the last run.
 * @returns {Promise<void>}
 */
export async function recordStatus(id, patch = {}) {
  try {
    const db = await getDb();
    const now = new Date();
    const set = {
      updatedAt: now,
      ...(patch.state ? { state: patch.state } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
      ...(patch.stats !== undefined ? { stats: patch.stats } : {}),
    };
    if (patch.state !== "paused") set.lastRunAt = now;
    if (patch.state === "ok") {
      set.lastSuccessAt = now;
      set.lastError = null;
      set.lastErrorAt = null;
    }
    if (patch.state === "error") {
      set.lastError = String(patch.error || "Unknown error").slice(0, 2000);
      set.lastErrorAt = now;
    }
    await db.collection("ingest_status").updateOne(
      { _id: id },
      { $set: set, $setOnInsert: { createdAt: now } },
      { upsert: true }
    );
  } catch {
    // Status reporting is best-effort; ingestion should never fail because of it.
  }
}

/**
 * Read status docs for a set of ids.
 * @param {string[]} ids - Source ids plus any extra runner keys.
 * @returns {Promise<Record<string, Object>>}
 */
export async function readStatuses(ids) {
  const db = await getDb();
  const rows = await db.collection("ingest_status").find({ _id: { $in: ids } }).toArray();
  const out = {};
  for (const row of rows) {
    out[row._id] = {
      state: row.state ?? null,
      note: row.note ?? null,
      stats: row.stats ?? null,
      lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
      lastSuccessAt: row.lastSuccessAt ? row.lastSuccessAt.toISOString() : null,
      lastError: row.lastError ?? null,
      lastErrorAt: row.lastErrorAt ? row.lastErrorAt.toISOString() : null,
    };
  }
  return out;
}

/**
 * Read an account doc.
 * @param {string} provider - Provider id.
 * @returns {Promise<Object|null>}
 */
export async function getAccount(provider) {
  const db = await getDb();
  const row = await db.collection("ingest_accounts").findOne({ _id: provider });
  if (!row) return null;
  return {
    provider: row._id,
    status: row.status ?? "unknown",
    identity: row.identity ?? null,
    detail: row.detail ?? null,
    scopes: row.scopes ?? [],
    connectedAt: row.connectedAt ? row.connectedAt.toISOString() : null,
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
    lastError: row.lastError ?? null,
    lastErrorAt: row.lastErrorAt ? row.lastErrorAt.toISOString() : null,
  };
}

/**
 * Upsert an account doc and merge selected fields.
 * @param {string} provider - Provider id.
 * @param {Object} patch - Account fields.
 * @returns {Promise<Object>}
 */
export async function saveAccount(provider, patch) {
  const db = await getDb();
  const now = new Date();
  const set = { updatedAt: now };
  for (const key of ["status", "identity", "detail", "scopes", "lastError"]) {
    if (patch[key] !== undefined) set[key] = patch[key];
  }
  if (patch.status === "connected") {
    set.connectedAt = patch.connectedAt ?? now;
    set.verifiedAt = now;
    set.lastError = null;
    set.lastErrorAt = null;
  }
  if (patch.status === "needs_reauth" || patch.status === "error") {
    set.lastErrorAt = now;
  }
  await db.collection("ingest_accounts").updateOne(
    { _id: provider },
    { $set: set, $setOnInsert: { createdAt: now } },
    { upsert: true }
  );
  return (await getAccount(provider)) ?? { provider, status: "unknown" };
}

/**
 * Delete an account doc (used on disconnect).
 * @param {string} provider - Provider id.
 * @returns {Promise<void>}
 */
export async function removeAccount(provider) {
  const db = await getDb();
  await db.collection("ingest_accounts").deleteOne({ _id: provider });
}

/** Close the shared connection (tests and one-shot runners). */
export async function close() {
  if (clientPromise) {
    try {
      const client = await clientPromise;
      await client.close();
    } catch {
      // Already closed.
    }
  }
  clientPromise = null;
  dbPromise = null;
  enabledCache = { at: 0, map: null };
}
