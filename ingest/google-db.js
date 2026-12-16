import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';
import { normalizeGoogleItem } from "../lib/schema.js";

/**
 * A single Google item.
 * @typedef {Object} GoogleItem
 * @property {string} service - Service name (gmail, drive, calendar, photos, notes, contacts).
 * @property {string} externalId - Service-specific external identifier.
 * @property {string} title - Item title.
 * @property {string} [body] - Item content body.
 * @property {Date|null} [createdAt] - Created at.
 * @property {Date|null} [updatedAt] - Updated at.
 */

/** Legacy fields removed on every write after the schema migration. */
const LEGACY_FIELDS = {
  metadata: "",
  created_at: "",
  updated_at: "",
  ingested_at: "",
  external_id: "",
  content: "",
};

/**
 * MongoDB-backed store for Google service items and sync cursors.
 */
export class GoogleDB {
  /** @private */
  client;

  /** @private */
  items;

  /** @private */
  state;

  /**
   * @param {object} db - Connected database.
   * @param {object} client - Underlying client.
   */
  constructor(db, client) {
    this.client = client;
    this.items = db.collection("google_items");
    this.state = db.collection("google_state");
  }

  /**
   * Connect and ensure indexes exist.
   * @returns {Promise<GoogleDB>} Ready instance.
   */
  static async create() {
    const client = createMongoClient({ maxPoolSize: 20 });
    await client.connect();
    const db = client.db(DB_NAME);
    const instance = new GoogleDB(db, client);
    await instance.items.createIndexes([
      { key: { service: 1, externalId: 1 }, name: "service_external", unique: true },
      { key: { service: 1 }, name: "service" },
    ]);
    return instance;
  }

  /**
   * Read the sync cursor for a service.
   * @param {string} service - Service name.
   * @returns {Promise<string|null>} Last sync token or null.
   */
  async getSyncState(service) {
    const doc = await this.state.findOne({ _id: service });
    return doc?.token ?? null;
  }

  /**
   * Persist the sync cursor for a service.
   * @param {string} service - Service name.
   * @param {string} token - Sync token.
   * @returns {Promise<void>}
   */
  async setSyncState(service, token) {
    await this.state.updateOne(
      { _id: service },
      { $set: { token, at: new Date() } },
      { upsert: true }
    );
  }

  /**
   * Check whether an item has already been stored.
   * @param {string} service - Service name.
   * @param {string} externalId - External identifier.
   * @returns {Promise<boolean>} True when present.
   */
  async hasItem(service, externalId) {
    return (
      (await this.items.findOne(
        { service, externalId },
        { projection: { _id: 1 } }
      )) !== null
    );
  }

  /**
   * Read one item for incremental decisions (for example, whether the local
   * Drive copy already matches `modifiedTime`).
   * @param {string} service - Service name.
   * @param {string} externalId - Service-specific identifier.
   * @returns {Promise<Object|null>}
   */
  async getItem(service, externalId) {
    return this.items.findOne(
      { service, externalId },
      {
        projection: {
          updatedAt: 1,
          contentHash: 1,
          contentPath: 1,
          contentMime: 1,
          contentBytes: 1,
          contentStoredAt: 1,
          contentError: 1,
        },
      }
    );
  }

  /**
   * Insert or update a canonical item. The input may use the new top-level
   * fields or the legacy metadata bag; `normalizeGoogleItem` produces exactly
   * one stored shape.
   * @param {GoogleItem|Object} item - Item to upsert.
   * @returns {Promise<void>}
   */
  async upsertItem(item) {
    const doc = normalizeGoogleItem(item);
    const set = { ...doc, ingestedAt: new Date() };
    delete set.createdAt;
    if (doc.createdAt) set.createdAt = doc.createdAt;
    await this.items.updateOne(
      { service: doc.service, externalId: doc.externalId },
      { $set: set, $unset: LEGACY_FIELDS },
      { upsert: true }
    );
    // A partial metadata write (for example a library row whose original was
    // not found on this scan) must not hide a photo that is already archived.
    if (doc.service === "photos" && !set.renderable) {
      await this.items.updateOne(
        { service: "photos", externalId: doc.externalId, localPath: { $type: "string", $ne: "" } },
        { $set: { renderable: true } }
      );
    }
  }

  /**
   * Collect statistics via aggregation.
   * @returns {Promise<Object>} Stats snapshot.
   */
  async getStats() {
    const [byService, stats] = await Promise.all([
      this.items
        .aggregate([
          { $group: { _id: "$service", count: { $sum: 1 } } },
          { $project: { _id: 0, service: "$_id", count: 1 } },
          { $sort: { service: 1 } },
        ])
        .toArray(),
      this.items.db.command({ collStats: "google_items" }),
    ]);

    return {
      items: stats.count,
      byService,
      dbSize: stats.storageSize,
    };
  }

  /**
   * Close the connection.
   * @returns {Promise<void>}
   */
  async close() {
    await this.client.close();
  }
}
