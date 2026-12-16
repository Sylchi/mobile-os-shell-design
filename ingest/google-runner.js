import * as std from 'qjs:std';
import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";
import { GmailIngestor } from "./google-gmail.js";
import { DriveIngestor } from "./google-drive.js";
import { CalendarIngestor } from "./google-calendar.js";
import { NotesIngestor } from "./google-notes.js";
import { ContactsIngestor } from "./google-contacts.js";
import { isSourceEnabled, recordStatus, saveAccount } from "./status.js";

/** Sleep between Google sync cycles. */
const SLEEP_MS = Number((std.getenv('SLEEP_MS')) || 300000); // 5 minutes default

/**
 * @param {number} ms - Milliseconds to sleep.
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One Google sync cycle: run every enabled ingestor and record its status.
 * @param {GoogleAuth} auth - Google auth client.
 * @param {GoogleDB} db - MongoDB store.
 * @returns {Promise<void>}
 */
async function runCycle(auth, db) {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`Google sync started at ${new Date().toISOString()}`);
  console.log(`${"=".repeat(60)}\n`);

  const ingestors = [
    { id: "google.gmail", name: "Gmail", instance: new GmailIngestor(db, auth) },
    { id: "google.drive", name: "Drive", instance: new DriveIngestor(db, auth) },
    { id: "google.calendar", name: "Calendar", instance: new CalendarIngestor(db, auth) },
    { id: "google.notes", name: "Notes", instance: new NotesIngestor(db, auth) },
    { id: "google.contacts", name: "Contacts", instance: new ContactsIngestor(db, auth) },
  ].filter((ingestor) => !(std.getenv('GOOGLE_ONLY')) || (std.getenv('GOOGLE_ONLY')) === ingestor.id);

  for (const { id, name, instance } of ingestors) {
    if (!(await isSourceEnabled(id))) {
      console.log(`- ${name}: paused`);
      continue;
    }
    await recordStatus(id, { state: "running", note: "Syncing" });
    try {
      const result = await instance.ingest();
      const count = typeof result === "number" ? result : result?.indexed ?? result?.newItems ?? null;
      await recordStatus(id, {
        state: "ok",
        note: count === null ? "Synced" : `${count.toLocaleString()} items this run`,
        stats: count === null ? undefined : { lastRunItems: count },
      });
    } catch (error) {
      console.error(`✗ ${name} failed: ${error.message}`);
      await recordStatus(id, { state: "error", error: error.message });
      if (/invalid_grant|token refresh|No refresh token|No Google credentials/i.test(error.message)) {
        await saveAccount("google", {
          status: "needs_reauth",
          detail: "Google rejected the saved authorization. Reconnect the account.",
          lastError: error.message,
        });
      }
    }
  }

  const stats = await db.getStats();
  console.log("\nCurrent stats:");
  console.log(`  Total items: ${stats.items.toLocaleString()}`);
  for (const svc of stats.byService) {
    console.log(`  - ${svc.service}: ${svc.count.toLocaleString()}`);
  }
  console.log(`  Database size: ${(stats.dbSize / 1024 / 1024).toFixed(2)} MB`);
}

/**
 * Main loop: run sync cycles forever.
 * @returns {Promise<void>}
 */
async function main() {
  console.log("Google Data Ingestor - Continuous Runner");
  console.log(`Sleep between cycles: ${SLEEP_MS}ms\n`);

  let auth = await GoogleAuth.create();

  if (!auth.isAuthenticated) {
    console.error("✗ No Google credentials in the secret store.");
    console.error("\nRetrying in 60s...\n");

    while (!auth.isAuthenticated) {
      await sleep(60000);
      await auth.close();
      auth = await GoogleAuth.create();
    }
    console.log("✓ Credentials found, starting ingestion\n");
  }

  if (!(await auth.hasTokens())) {
    console.error("⚠ OAuth2 tokens not found.");
    console.error("Run: ../bin/msr index.js google-auth (from ingest/)");
    console.error("Waiting for authentication...\n");

    while (!(await auth.hasTokens())) {
      await sleep(60000);
    }
    console.log("✓ Authentication ready, starting ingestion\n");
  }

  const db = await GoogleDB.create();

  let cycle = 0;
  while (true) {
    try {
      cycle++;
      await runCycle(auth, db);
      console.log(`\n✓ Cycle ${cycle} complete. Sleeping for ${SLEEP_MS}ms...\n`);
      if ((std.getenv('INGEST_ONCE')) === "1") {
        await db.close();
        await auth.close();
        std.exit(0);
      }
      await sleep(SLEEP_MS);
    } catch (error) {
      console.error(`\n✗ Cycle ${cycle} failed: ${error.message}`);
      if ((std.getenv('INGEST_ONCE')) === "1") {
        await db.close();
        await auth.close();
        std.exit(1);
      }
      console.error("Retrying in 30 seconds...");
      await sleep(30000);
    }
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  std.exit(1);
});
