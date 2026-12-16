import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";
import { GoogleREST } from "./google-rest.js";
import { toDate } from "../lib/schema.js";

/** Gmail API base URL. */
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1";

/**
 * Gmail ingestor: fetches and stores single messages plus incremental
 * mailbox history, using plain fetch through the native auth layer.
 */
export class GmailIngestor {
  /**
   * @param {GoogleDB} db - SQLite-backed item store.
   * @param {GoogleAuth} auth - Authenticated Google client.
   */
  constructor(db, auth) {
    this.db = db;
    this.rest = new GoogleREST(auth);
  }

  /**
   * Fetch and store a single message body.
   * @param {string} id - Message ID.
   * @returns {Promise<void>}
   */
  async storeMessage(id) {
    const message = await this.rest.request(`${GMAIL_API}/users/me/messages/${encodeURIComponent(id)}`, {
      format: "full",
    });

    const payload = message?.payload || {};
    const headers = payload.headers || [];
    const header = (name) => (headers.find((h) => h.name === name) || {}).value || "";

    const subject = header("Subject") || "(no subject)";
    const from = header("From");
    const to = header("To");
    const date = header("Date");

    let body = "";
    if (payload.body?.data) {
      body = Buffer.from(payload.body.data, "base64").toString("utf-8");
    } else if (payload.parts) {
      for (const part of payload.parts) {
        if (part.mimeType === "text/plain" && part.body?.data) {
          body = Buffer.from(part.body.data, "base64").toString("utf-8");
          break;
        }
      }
    }

    const occurredAt = toDate(date) ?? toDate(message?.internalDate) ?? null;

    await this.db.upsertItem({
      service: "gmail",
      externalId: id,
      title: subject,
      body,
      from,
      to,
      date: occurredAt,
      labels: message?.labelIds ?? [],
      snippet: message?.snippet ?? "",
      threadId: message?.threadId ?? null,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    });
  }

  /**
   * Download only messages that are not already in the database.
   * @param {string[]} ids - Message IDs to store.
   * @returns {Promise<number>} Number of messages stored.
   */
  async storeNewMessages(ids) {
    let count = 0;

    for (const id of ids) {
      if (await this.db.hasItem("gmail", id)) {
        continue;
      }

      try {
        await this.storeMessage(id);
        count++;
      } catch (error) {
        console.error(`  Failed message ${id}: ${error.message}`);
      }
    }

    return count;
  }

  /**
   * Collect message IDs added since the stored history ID.
   * @param {string} startHistoryId - Gmail history ID cursor.
   * @returns {Promise<string[]>} Message IDs added since the cursor.
   */
  async getHistoryMessageIds(startHistoryId) {
    const ids = new Set();
    let pageToken;

    do {
      const response = await this.rest.request(`${GMAIL_API}/users/me/history`, {
        startHistoryId,
        historyTypes: "messageAdded",
        maxResults: 500,
        pageToken,
      });

      for (const record of response?.history || []) {
        for (const added of record.messagesAdded || []) {
          if (added.message?.id) {
            ids.add(added.message.id);
          }
        }
      }

      pageToken = response?.nextPageToken;
    } while (pageToken);

    return [...ids];
  }

  /**
   * Read the current mailbox history ID, used as the next sync cursor.
   * @returns {Promise<string|null>} Latest history ID, or null.
   */
  async getLatestHistoryId() {
    try {
      const profile = await this.rest.request(`${GMAIL_API}/users/me/profile`);
      return profile?.historyId || null;
    } catch (error) {
      console.error(`  Failed to read Gmail profile: ${error.message}`);
      return null;
    }
  }

  /**
   * True when a Gmail error means the sync history expired (needs full sync).
   * @param {Object} error - Error from the fetch layer.
   * @returns {boolean} True when the error is a 404.
   */
  isHistoryExpired(error) {
    const status = error?.status ?? error?.code ?? error?.response?.status;
    return status === 404;
  }

  /**
   * Run one incremental (or full) Gmail ingest cycle.
   * @returns {Promise<number>} Number of messages ingested.
   */
  async ingest() {
    console.log("Ingesting Gmail...");

    let count = 0;
    const startHistoryId = await this.db.getSyncState("gmail");

    if (startHistoryId) {
      try {
        console.log(`  Incremental sync from history ID ${startHistoryId}`);
        const ids = await this.getHistoryMessageIds(startHistoryId);
        console.log(`  New messages since last sync: ${ids.length}`);

        count += await this.storeNewMessages(ids);

        const latestHistoryId = await this.getLatestHistoryId();
        if (latestHistoryId) {
          await this.db.setSyncState("gmail", latestHistoryId);
        }

        console.log(`  ✓ Ingested ${count} new emails`);
        return count;
      } catch (error) {
        if (this.isHistoryExpired(error)) {
          console.log("  Gmail history expired, falling back to full sync");
          await this.db.setSyncState("gmail", "");
        } else {
          console.error(`  Gmail error: ${error.message}`);
          return count;
        }
      }
    }

    console.log("  Full sync (only missing messages are downloaded)...");

    try {
      let pageToken;

      do {
        const response = await this.rest.request(`${GMAIL_API}/users/me/messages`, {
          maxResults: 500,
          pageToken,
        });

        const messages = response?.messages || [];
        const ids = (messages || [])
          .map((message) => message.id)
          .filter((id) => !!id);

        const stored = await this.storeNewMessages(ids);
        count += stored;

        console.log(`  Scanned ${ids.length} messages (stored ${stored}, total ${count})`);

        pageToken = response?.nextPageToken;
      } while (pageToken);

      const latestHistoryId = await this.getLatestHistoryId();
      if (latestHistoryId) {
        await this.db.setSyncState("gmail", latestHistoryId);
      }

      console.log(`  ✓ Ingested ${count} emails total`);
    } catch (error) {
      console.error(`  Gmail error: ${error.message}`);
    }

    return count;
  }
}
