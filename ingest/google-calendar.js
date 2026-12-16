import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";
import { GoogleREST, GoogleApiError } from "./google-rest.js";
import { toDate } from "../lib/schema.js";

/** Google Calendar API base URL. */
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

/**
 * Calendar ingestor: lists calendars and events via plain fetch through the
 * native auth layer, including incremental sync-token pagination.
 */
export class CalendarIngestor {
  /**
   * @param {GoogleDB} db - SQLite-backed item store.
   * @param {GoogleAuth} auth - Authenticated Google client.
   */
  constructor(db, auth) {
    this.db = db;
    this.rest = new GoogleREST(auth);
  }

  /**
   * Run one Calendar ingest cycle.
   * @returns {Promise<number>} Number of events ingested.
   */
  async ingest() {
    console.log("Ingesting Google Calendar...");

    let count = 0;

    try {
      const calList = await this.rest.request(`${CALENDAR_API}/calendarList`);
      const calendars = calList?.items || [];
      console.log(`  Found ${calendars.length} calendars`);

      const syncToken = await this.db.getSyncState("calendar");

      for (const cal of calendars) {
        try {
          let pageToken;
          let calendarCount = 0;

          // Paginate through ALL events in this calendar.
          do {
            const params = {
              calendarId: cal.id,
              maxResults: 2500,
              singleEvents: true,
              orderBy: "updated",
              pageToken,
            };
            if (syncToken && !pageToken) params.syncToken = syncToken;

            const response = await this.rest.request(`${CALENDAR_API}/calendars/${encodeURIComponent(cal.id)}/events`, params);
            const events = response?.items || [];

            for (const event of events) {
              const start = event.start?.dateTime || event.start?.date || "";
              const end = event.end?.dateTime || event.end?.date || "";

              let content = event.description || "";
              if (event.location) content += `\n\nLocation: ${event.location}`;
              if (event.attendees?.length) {
                content += `\n\nAttendees: ${event.attendees.map((a) => a.email).join(", ")}`;
              }

              const startAt = toDate(start);
              const endAt = toDate(end);
              const updatedAt = toDate(event.updated);

              await this.db.upsertItem({
                service: "calendar",
                externalId: event.id,
                title: event.summary || "(no title)",
                body: content,
                start: startAt,
                end: endAt,
                allDay: Boolean(start) && start.length <= 10 && !start.includes("T"),
                calendar: cal.summary,
                calendarId: cal.id,
                organizer: event.organizer?.email,
                status: event.status,
                recurring: Boolean(event.recurrence),
                attendees: (event.attendees || []).length,
                htmlLink: event.htmlLink,
                createdAt: startAt,
                updatedAt,
              });

              count++;
              calendarCount++;
            }

            pageToken = response?.nextPageToken;
          } while (pageToken);

          // Save sync token after full pagination.
          const finalResponse = await this.rest.request(`${CALENDAR_API}/calendars/${encodeURIComponent(cal.id)}/events`, {
            maxResults: 1,
          });
          if (finalResponse?.nextSyncToken) {
            await this.db.setSyncState("calendar", finalResponse.nextSyncToken);
          }

          console.log(`  ${cal.summary}: ${calendarCount} events`);
        } catch (error) {
          if (error instanceof GoogleApiError && error.status === 410) {
            console.log(`  Sync token expired for ${cal.summary}, doing full sync...`);
            await this.db.setSyncState("calendar", "");
          } else {
            console.error(`  Failed calendar ${cal.summary}: ${error.message}`);
          }
        }
      }

      console.log(`  ✓ Ingested ${count} events total`);
    } catch (error) {
      console.error(`  Calendar error: ${error.message}`);
    }

    return count;
  }
}
