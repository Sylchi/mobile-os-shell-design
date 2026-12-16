import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";
import { toDate } from "../lib/schema.js";

const PEOPLE_API = "https://people.googleapis.com/v1";

/**
 * Google Contacts ingestor.
 */
export class ContactsIngestor {
  /** @private */
  auth;

  /** @private */
  db;

  /**
   * @param {GoogleDB} db - SQLite store.
   * @param {GoogleAuth} auth - Google auth client.
   */
  constructor(db, auth) {
    this.db = db;
    this.auth = auth;
  }

  /**
   * Fetch a People API endpoint with the current access token.
   * @param {string} url - Request URL.
   * @returns {Promise<Object>} Parsed JSON response.
   */
  async apiFetch(url) {
    const token = await this.auth.getAccessToken();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`${res.status}: ${res.statusText}`);
    return res.json();
  }

  /**
   * Ingest Google contacts (people/me/connections) with pagination.
   * @returns {Promise<number>} Number of contacts ingested.
   */
  async ingest() {
    console.log("Ingesting Google Contacts...");

    let count = 0;
    let pageToken = await this.db.getSyncState("contacts") || undefined;

    try {
      do {
        const params = new URLSearchParams({
          pageSize: "1000",
          personFields: "names,emailAddresses,phoneNumbers,addresses,organizations,birthdays,biographies,urls,photos,metadata",
        });
        if (pageToken) params.set("pageToken", pageToken);

        const response = await this.apiFetch(
          `${PEOPLE_API}/people/me/connections?${params}`
        );

        const connections = response.connections || [];
        console.log(`  Found ${connections.length} contacts`);

        for (const person of connections) {
          try {
            const name = (person.names || [])[0]?.displayName || "Unknown";
            const emails = (person.emailAddresses || []).map((e) => e.value).filter(Boolean);
            const phones = (person.phoneNumbers || []).map((p) => p.value).filter(Boolean);
            const addresses = (person.addresses || []).map((a) => a.formattedValue).filter(Boolean);
            const organizations = (person.organizations || [])
              .map((o) => [o.title, o.name].filter(Boolean).join(" @ "))
              .filter(Boolean);
            const bio = (person.biographies || [])[0]?.value || "";
            const birthdays = (person.birthdays || [])
              .map((b) => b.text || (b.date ? [b.date.year, b.date.month, b.date.day].filter(Boolean).join("-") : ""))
              .filter(Boolean);
            const urls = (person.urls || []).map((u) => u.value).filter(Boolean);
            const photoUrl = (person.photos || []).find((p) => p.url)?.url || null;
            const updatedAt = toDate(
              (person.metadata?.sources || [])
                .map((source) => source.updateTime)
                .filter(Boolean)
                .sort()
                .at(-1),
            );

            await this.db.upsertItem({
              service: "contacts",
              externalId: person.resourceName,
              title: name,
              emails,
              phones,
              addresses,
              organizations,
              birthdays,
              urls,
              bio,
              photoUrl,
              createdAt: updatedAt,
              updatedAt,
            });

            count++;
          } catch (error) {
            console.error(`  Failed contact ${person.resourceName}: ${error.message}`);
          }
        }

        pageToken = response.nextPageToken;
      } while (pageToken);

      console.log(`  ✓ Ingested ${count} contacts`);
    } catch (error) {
      console.error(`  Contacts error: ${error.message}`);
    }

    return count;
  }
}
