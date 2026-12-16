import { createMongoClient, DB_NAME } from '../lib/mongo.server.js';
import { normalizeWikiArticle } from "../lib/schema.js";

/**
 * A Wikipedia article as parsed from a dump.
 * @typedef {Object} WikiArticle
 * @property {number} id - Article ID.
 * @property {number} namespace - Namespace number.
 * @property {string} title - Article title.
 * @property {number} revision_id - Revision ID.
 * @property {string} timestamp - Timestamp ISO string.
 * @property {string|null} contributor - Username or IP.
 * @property {string} text - Wikitext content.
 * @property {string} model - Parser model.
 * @property {string} format - Content format.
 */

/**
 * MongoDB-backed store for Wikipedia articles and dump bookkeeping.
 */
export class WikiDB {
  /** @private */
  db;

  /** @private */
  client;

  /** @private */
  articles;

  /** @private */
  dumpFiles;

  /**
   * @param {object} db - Connected database.
   * @param {object} client - Underlying client.
   */
  constructor(db, client) {
    this.db = db;
    this.client = client;
    this.articles = db.collection("wiki_articles");
    this.dumpFiles = db.collection("wiki_dump_files");
  }

  /**
   * Access any collection on the underlying database.
   * @param {string} name - Collection name.
   * @returns {object} The collection.
   */
  collection(name) {
    return this.db.collection(name);
  }

  /**
   * Connect and ensure indexes exist.
   * @returns {Promise<WikiDB>} Ready instance.
   */
  static async create() {
    const client = createMongoClient({ maxPoolSize: 20 });
    await client.connect();
    const db = client.db(DB_NAME);
    const instance = new WikiDB(db, client);
    await instance.articles.createIndexes([{ key: { title: 1 }, name: "title" }]);
    return instance;
  }

  /**
   * Check if a dump file has already been processed.
   * @param {string} filename - Dump file name.
   * @returns {Promise<boolean>} True when processed.
   */
  async isFileProcessed(filename) {
    return (await this.dumpFiles.findOne({ _id: filename })) !== null;
  }

  /**
   * Mark a dump file as processed.
   * @param {string} filename - Dump file name.
   * @param {number} articleCount - Article count.
   * @returns {Promise<void>}
   */
  async markFileProcessed(filename, articleCount) {
    await this.dumpFiles.updateOne(
      { _id: filename },
      { $set: { article_count: articleCount, processed_at: Date.now() } },
      { upsert: true }
    );
  }

  /**
   * Insert or update a wiki article.
   * @param {WikiArticle} article - Article to upsert.
   * @returns {Promise<void>}
   */
  async upsertArticle(article) {
    await this.runUpsert(article);
  }

  /**
   * Insert or update a batch of articles.
   * @param {Array<WikiArticle>} articles - Articles to upsert.
   * @returns {Promise<void>}
   */
  async upsertArticles(articles) {
    if (articles.length === 0) return;

    // Re-parsing a partially ingested file replays the same revisions; skip
    // those instead of rewriting them and their title index entries.
    const ids = articles.map((a) => a.id);
    const existing = new Map();
    for await (const doc of this.articles.find(
      { _id: { $in: ids } },
      { projection: { _id: 1, revision_id: 1, revisionId: 1 } }
    )) {
      existing.set(doc._id, doc.revisionId ?? doc.revision_id);
    }

    const writes = articles
      .filter((a) => existing.get(a.id) !== (a.revisionId ?? a.revision_id))
      .map((article) => ({
        updateOne: {
          filter: { _id: article.id },
          update: {
            $set: normalizeWikiArticle(article),
            $unset: { revision_id: "", timestamp: "", ingested_at: "" },
          },
          upsert: true,
        },
      }));

    if (writes.length > 0) await this.articles.bulkWrite(writes);
  }

  /**
   * @param {WikiArticle} article - Article to upsert.
   * @returns {Promise<void>}
   */
  async runUpsert(article) {
    await this.articles.updateOne(
      { _id: article.id },
      {
        $set: normalizeWikiArticle(article),
        $unset: { revision_id: "", timestamp: "", ingested_at: "" },
      },
      { upsert: true }
    );
  }

  /**
   * Get statistics.
   * @returns {Promise<Object>} Stats snapshot.
   */
  async getStats() {
    const [articles, files, stats] = await Promise.all([
      this.articles.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]).toArray(),
      this.dumpFiles.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }]).toArray(),
      this.db.command({ collStats: "wiki_articles" }),
    ]);

    return {
      articles: articles[0]?.n ?? 0,
      files: files[0]?.n ?? 0,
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
