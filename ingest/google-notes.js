import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";
import { toDate } from "../lib/schema.js";

const TASKS_API = "https://tasks.googleapis.com/tasks/v1";

/**
 * Google Notes/Tasks ingestor.
 */
export class NotesIngestor {
  /** @private */
  auth;

  /** @private */
  db;

  /** @private */
  apiNotEnabledLogged = false;

  /**
   * @param {GoogleDB} db - SQLite store.
   * @param {GoogleAuth} auth - Google auth client.
   */
  constructor(db, auth) {
    this.db = db;
    this.auth = auth;
  }

  /**
   * Fetch a Tasks API endpoint with the current access token.
   * @param {string} url - Request URL.
   * @returns {Promise<Object>} Parsed JSON response.
   */
  async apiFetch(url) {
    const token = await this.auth.getAccessToken();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      // Detect API not enabled and log clear instructions once.
      if (res.status === 403 && !this.apiNotEnabledLogged) {
        const body = await res.text();
        if (body.includes("accessNotConfigured") || body.includes("API has not been used")) {
          console.error("  ⚠ Google Tasks API is not enabled in your GCP project.");
          console.error("  Enable it at:");
          console.error("  https://console.cloud.google.com/apis/library/tasks.googleapis.com");
          this.apiNotEnabledLogged = true;
        }
      }
      throw new Error(`${res.status}: ${res.statusText}`);
    }

    return res.json();
  }

  /**
   * Ingest Google Tasks notes/tasks.
   * @returns {Promise<number>} Number of notes/tasks ingested.
   */
  async ingest() {
    console.log("Ingesting Google Tasks/Notes...");

    let count = 0;

    try {
      const lists = await this.apiFetch(`${TASKS_API}/users/@me/lists`);
      const taskLists = lists.items || [];
      console.log(`  Found ${taskLists.length} task lists`);

      for (const list of taskLists) {
        try {
          const tasks = await this.apiFetch(
            `${TASKS_API}/users/@me/lists/${list.id}/tasks?maxResults=5000`
          );
          const items = tasks.items || [];

          for (const task of items) {
            await this.db.upsertItem({
              service: "notes",
              externalId: `task:${task.id}`,
              title: task.title || "(untitled)",
              body: task.notes || "",
              list: list.title,
              listId: list.id,
              status: task.status,
              due: toDate(task.due),
              completed: toDate(task.completed),
              parent: task.parent ?? null,
              links: task.links ?? [],
              createdAt: toDate(task.updated),
              updatedAt: toDate(task.updated),
            });

            count++;
          }

          console.log(`  ${list.title}: ${items.length} tasks`);
        } catch (error) {
          console.error(`  Failed task list ${list.title}: ${error.message}`);
        }
      }

      console.log(`  ✓ Ingested ${count} notes/tasks`);
    } catch (error) {
      // Don't log generic error if we already logged the specific API-not-enabled message
      if (!this.apiNotEnabledLogged) {
        console.error(`  Notes error: ${error.message}`);
      }
    }

    return count;
  }
}
