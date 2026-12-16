#!/usr/bin/env msr
import * as std from 'qjs:std';

import { existsSync, readFileSync, cpSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "child_process";
import { createDecipheriv, pbkdf2Sync } from "crypto";

import { DB, Secrets, Cookies } from "./db.js";
import { GitHubAPI } from "./github.js";
import { Indexer, discoverRepos, searchRepos } from "./indexer.js";
import { backfillMetadata, getSeedProgress, seedPopularRepos } from "./github-metadata.js";
import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";

/**
 * Help text for the CLI.
 * @type {string}
 */
const HELP = `
Data Scraper - GitHub + Wikipedia + Google

Usage:
  ../bin/msr index.js <command> [options]

=== GitHub Commands ===

  discover [--since=<id>] [--limit=<n>]
    Enumerate all public repositories via /repositories endpoint.

  seed [--limit=<n>] [--min-stars=<n>]
    Seed the globally most-starred repositories via the search API, so the
    biggest projects are queued first instead of waiting for the ID cursor.
    Resumable; re-run until it reports the ladder is complete.

  backfill [--limit=<n>]
    Fetch stars, size, language and the real default branch for already
    discovered repos (batched GraphQL, does not consume REST rate limit).

  search <query> [--limit=<n>]
    Discover repositories via search API.

  index [--limit=<n>]
    Index file trees for repositories not yet indexed.

  fetch [--limit=<n>]
    Fetch file contents for repositories with indexed trees.

  failures [--limit=<n>]
    List repos whose last fetch failed: link, status, attempts, when, why.

  run [--limit=<n>]
    Run all GitHub phases: discover, index, fetch.

=== Wikipedia Commands ===

  wiki-ingest [--limit=<n>]
    Ingest Wikipedia by streaming the live enwiki pages-articles dump from
    dumps.wikimedia.org: download + bzip2 + parse + Mongo in one pass, nothing
    on disk. Resumable across restarts. Skips namespaces -1,2,3,4,5
    (override with WIKI_SKIP_NS).

  wiki-stats
    Show Wikipedia database statistics.

=== Google Commands ===

  google-auth
    Start OAuth2 flow to authorize Google access.

  google-auth <code>
    Complete OAuth2 flow with authorization code.

  google-sync
    Run one cycle of Google data ingestion (Gmail, Drive, Calendar, Notes, Contacts).

  google-photos [--max=<n>] [--download=<dir>] [--session=<id>]
    Import a Google Photos selection via the Photos Picker.
    Google removed full-library read access on 2025-03-31, so this opens a
    picker URL you must visit and select items in (max 2000 per session).
    --download=<dir>  Also download the original files into <dir>.
    --session=<id>    Resume an existing picking session instead of creating one.

  google-photos-import <dir>
    Import an extracted Google Takeout folder (the folder containing
    "Google Photos"). Indexes metadata + local paths for the whole library.

  google-stats
    Show Google database statistics.

=== General Commands ===

  stats
    Show all database statistics (GitHub, Wikipedia, Google).

  reset
    Clear sync state (does not delete data).

=== Options ===

  --since=<id>      Start enumeration from repo ID
  --limit=<n>       Limit number of items to process
  --min-stars=<n>   Lowest star count to seed (default 1000)
  --query=<q>       Search query

=== Examples ===

  ../bin/msr index.js discover --limit=10000
  ../bin/msr index.js wiki-ingest --limit=5000
  ../bin/msr index.js google-auth
  ../bin/msr index.js google-sync
  ../bin/msr index.js stats

=== Secret Commands ===

  secret list
    List every stored secret: name, domain, type, updated.

  secret get <name>
    Print one secret's full record.

  secret set <name> <value> [--domain=<d>] [--type=<t>] [--username=<u>]
    Store a secret. Types: password, token, api-key, note.

  secret remove <name>
    Delete one secret.

  secret import <file.csv>
    Import site passwords from a Google Password Manager / Chrome export
    ("Name,Url,Username,Password,Note") or a Google Takeout passwords CSV
    ("Url,Username,Timestamp,Password"). Secrets are named "host" or
    "host/username" so lookups stay deterministic.

=== Browser Commands ===

  browser-import
    Import saved passwords and cookies from local Chromium-family browser
    profiles (Brave, Chromium) into the secret store. Decrypts the os_crypt
    blobs using the per-app key from the desktop keyring.
`.trim();

/**
 * CLI arguments.
 * @typedef {Object} Args
 * @property {string} command - Command name.
 * @property {number|null} since - Repo ID to start from.
 * @property {number|null} limit - Item limit.
 * @property {number|null} minStars - Minimum star count.
 * @property {string|null} query - Search query.
 * @property {number|null} max - Photos max items.
 * @property {string|null} download - Download directory.
 * @property {string|null} session - Photos session id.
 * @property {boolean} force - Force refresh.
 * @property {string|null} value - Value for set commands.
 * @property {string|null} domain - Secret domain metadata.
 * @property {string|null} type - Secret type metadata.
 * @property {string|null} username - Secret username metadata.
 * @property {Array<string>} positionalArgs - Positional args.
 */

/**
 * Parse CLI arguments from process.argv.
 * @returns {Args} Parsed arguments.
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const result = {
    command: args[0] || "help",
    since: null,
    limit: null,
    minStars: null,
    query: null,
    max: null,
    download: null,
    session: null,
    force: false,
    value: null,
    domain: null,
    type: null,
    username: null,
    positionalArgs: [],
  };

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    const value = arg.slice(arg.indexOf("=") + 1);
    if (arg.startsWith("--since=")) {
      result.since = parseInt(value);
    } else if (arg.startsWith("--limit=")) {
      result.limit = parseInt(value);
    } else if (arg.startsWith("--min-stars=")) {
      result.minStars = parseInt(value);
    } else if (arg.startsWith("--query=")) {
      result.query = value;
    } else if (arg.startsWith("--max=")) {
      result.max = parseInt(value);
    } else if (arg.startsWith("--download=")) {
      result.download = value;
    } else if (arg === "--download") {
      result.download = "";
    } else if (arg === "--force") {
      result.force = true;
    } else if (arg.startsWith("--value=")) {
      result.value = value;
    } else if (arg.startsWith("--domain=")) {
      result.domain = value;
    } else if (arg.startsWith("--type=")) {
      result.type = value;
    } else if (arg.startsWith("--username=")) {
      result.username = value;
    } else if (arg.startsWith("--session=")) {
      result.session = value;
    } else if (!arg.startsWith("--")) {
      result.positionalArgs.push(arg);
      if (result.command === "search" && !result.query) {
        result.query = arg;
      }
    }
  }

  return result;
}

/**
 * Split one CSV line into fields, honoring quoted fields with "" escapes.
 * @param {string} line - Raw CSV line.
 * @returns {Array<string>} Fields.
 */
function csvLine(line) {
  const fields = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { fields.push(field); field = ""; }
    else field += c;
  }
  fields.push(field);
  return fields;
}

/**
 * Parse a password export CSV (Google Password Manager, Chrome export, Google
 * Takeout). Recognizes header layouts and falls back to positional guessing.
 * @param {string} text - CSV file contents.
 * @returns {Array<{_id: string, domain: string, username: string|null, value: string}>}
 */
function parsePasswordCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (!lines.length) return [];
  const header = csvLine(lines[0]).map((h) => h.toLowerCase());
  const known = ["url", "username", "password", "name", "note", "timestamp", "totp_uri", "extra"].some(
    (h) => header.includes(h)
  );
  const rows = known ? lines.slice(1) : lines;
  const col = (name) => (known ? header.indexOf(name) : -1);
  const out = [];
  for (const line of rows) {
    const f = csvLine(line);
    let url, username, password;
    if (known) {
      url = f[col("url")];
      username = f[col("username")] || null;
      password = f[col("password")];
    } else if (f.length >= 4 && /^https?:\/\//.test(f[0])) {
      // Google Takeout: url,username,timestamp,password
      [url, username, , password] = f;
    } else if (f.length >= 4) {
      // Chrome export: name,url,username,password[,note]
      [, url, username, password] = f;
    } else continue;
    if (!url || !password) continue;
    let host;
    try { host = new URL(url).hostname; } catch { host = url; }
    const name = username ? `${host}/${username}` : host;
    out.push({ _id: name, domain: host, username, value: password });
  }
  return out;
}

/**
 * Run the CLI. Dispatches to GitHub / Wikipedia / Google / general commands.
 * @returns {Promise<void>}
   */
async function main() {
  const args = parseArgs();

  if (args.command === "help" || args.command === "--help" || args.command === "-h") {
    console.log(HELP);
    return;
  }

  // ─── Wiki commands (no auth needed) ─────────────────────────────
  if (args.command.startsWith("wiki-")) {
    const { streamIngest, getWikiStats } = await import("./wiki-stream.js");

    if (args.command === "wiki-ingest") {
      await streamIngest({ limit: args.limit || Infinity });
    } else if (args.command === "wiki-stats") {
      await getWikiStats();
    } else {
      console.error(`Unknown wiki command: ${args.command}`);
      std.exit(1);
    }
    return;
  }

  // ─── Google commands ─────────────────────────────────────────────
  if (args.command.startsWith("google-")) {
    const { GoogleDB } = await import("./google-db.js");
    const { GoogleAuth } = await import("./google-oauth.js");

    if (args.command === "google-auth") {
      const auth = await GoogleAuth.create();

      if (auth.authMode === "service_account") {
        console.log("✓ Service account detected. No OAuth flow needed.");
        console.log(`  Email: ${auth.getServiceAccountEmail()}`);
        return;
      }

      let code = args.positionalArgs[0];
      if (code?.startsWith("http")) {
        try {
          code = new URL(code).searchParams.get("code") ?? code;
        } catch {
          // Keep the original value; Google will report an invalid grant.
        }
      }

      if (!code) {
        const { PHOTOS_PICKER_SCOPE } = await import("./google-photos.js");
        const scopes = [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/drive.readonly",
          "https://www.googleapis.com/auth/calendar.readonly",
          // photoslibrary.readonly was removed by Google on 2025-03-31.
          PHOTOS_PICKER_SCOPE,
          "https://www.googleapis.com/auth/tasks.readonly",
          "https://www.googleapis.com/auth/contacts.readonly",
        ];
        await auth.startOAuthFlow(scopes);
      } else {
        await auth.setTokensFromCode(code);
      }
      return;
    }

    if (args.command === "google-photos-import") {
      const { importTakeoutDirectory } = await import("./google-photos.js");
      const dir = args.positionalArgs[0];

      if (!dir) {
        console.error("Usage: ../bin/msr index.js google-photos-import <takeout-dir>");
        std.exit(1);
      }
      if (!existsSync(dir)) {
        console.error(`Error: directory not found: ${dir}`);
        std.exit(1);
      }

      const db = await GoogleDB.create();
      try {
        console.log(`Importing Google Takeout media from ${dir} ...`);
        const stats = await importTakeoutDirectory(db, dir, {
          onProgress: (s) =>
            console.log(`  scanned ${s.scanned.toLocaleString()} media files, imported ${s.imported.toLocaleString()}`),
        });
        const gb = (stats.bytes / 1024 / 1024 / 1024).toFixed(2);
        console.log(
          `\n✓ Imported ${stats.imported.toLocaleString()} photos/videos (${gb} GB), ${stats.failed} failed, ${stats.scanned.toLocaleString()} media files scanned`
        );
      } finally {
        await db.close();
      }
      return;
    }

    if (args.command === "google-photos") {
      const { PhotosIngestor } = await import("./google-photos.js");

      const auth = await GoogleAuth.create();
      if (!auth.isAuthenticated) {
        console.error("Error: No Google credentials found.");
        console.error("Add gserviceaccount.json or goauth.json");
        std.exit(1);
      }

      const db = await GoogleDB.create();
      const ingestor = new PhotosIngestor(db, auth);

      try {
        const session = args.session
          ? await ingestor.getSession(args.session)
          : await ingestor.createSession(args.max ?? 2000);

        console.log(`\nPhotos Picker session: ${session.id}`);
        console.log("Open this URL, select the photos/videos to import, then click Done:");
        console.log(`\n  ${session.pickerUri}\n`);
        if (session.expireTime) {
          console.log(`  Session expires: ${session.expireTime}`);
        }
        console.log("Waiting for your selection (max 2000 items per session)...");

        const ready = await ingestor.waitForSelection(session.id);
        if (!ready) {
          console.error(
            `\nNo selection received. Resume later with: ../bin/msr index.js google-photos --session=${session.id}`
          );
          process.exitCode = 1;
          return;
        }

        const count = await ingestor.ingestSession(session.id, {
          downloadDir: args.download ?? undefined,
        });
        console.log(`\n✓ Photos import complete: ${count} items`);
      } catch (error) {
        console.error(`\n✗ Photos import failed: ${error.message}`);
        if (String(error.message).includes("403")) {
          console.error(
            "  The Photos Picker scope is missing. Run: ../bin/msr index.js google-auth"
          );
          console.error("  then open the printed URL and pass the code back.");
        }
        process.exitCode = 1;
      } finally {
        await db.close();
      }
      return;
    }

    if (args.command === "google-sync") {
      const { GmailIngestor } = await import("./google-gmail.js");
      const { DriveIngestor } = await import("./google-drive.js");
      const { CalendarIngestor } = await import("./google-calendar.js");
      const { NotesIngestor } = await import("./google-notes.js");
      const { ContactsIngestor } = await import("./google-contacts.js");

      const auth = await GoogleAuth.create();
      if (!auth.isAuthenticated) {
        console.error("Error: No Google credentials found.");
        console.error("Add gserviceaccount.json or google-oauth-credentials.json");
        std.exit(1);
      }

      const db = await GoogleDB.create();
      const ingestors = [
        new GmailIngestor(db, auth),
        new DriveIngestor(db, auth),
        new CalendarIngestor(db, auth),
        new NotesIngestor(db, auth),
        new ContactsIngestor(db, auth),
      ];

      for (const ing of ingestors) {
        try {
          await ing.ingest();
        } catch (error) {
          console.error(`✗ ${error.message}`);
        }
      }
      await db.close();
      return;
    }

    if (args.command === "google-stats") {
      const { GoogleDB } = await import("./google-db.js");
      const db = await GoogleDB.create();
      const stats = db.getStats();
      console.log("Google Database Statistics:\n");
      console.log(`  Total items: ${stats.items.toLocaleString()}`);
      for (const svc of stats.byService) {
        console.log(`  - ${svc.service}: ${svc.count.toLocaleString()}`);
      }
      console.log(`  Database size: ${(stats.dbSize / 1024 / 1024).toFixed(2)} MB`);
      await db.close();
      return;
    }

    console.error(`Unknown google command: ${args.command}`);
    std.exit(1);
  }

  // ─── Secret commands ─────────────────────────────────────────────
  if (args.command === "secret") {
    const [sub, name] = args.positionalArgs;
    const secrets = await Secrets.create();
    switch (sub) {
      case "list": {
        const docs = await secrets.list();
        for (const d of docs) {
          console.log(`${d._id}\t${d.domain || "-"}\t${d.type}\t${d.updatedAt?.toISOString() || "-"}`);
        }
        console.log(`\n${docs.length} secret(s)`);
        break;
      }
      case "get": {
        const doc = await secrets.col.findOne({ _id: name });
        console.log(doc ? JSON.stringify(doc, null, 2) : "not found");
        break;
      }
      case "set": {
        const value = args.value ?? args.positionalArgs[1];
        if (!name || value == null) {
          console.error("Usage: ../bin/msr index.js secret set <name> <value> [--domain=<d>] [--type=<t>] [--username=<u>]");
          std.exit(1);
        }
        await secrets.set(name, value, {
          domain: args.domain,
          type: args.type || "token",
          username: args.username,
        });
        console.log(`✓ ${name} stored`);
        break;
      }
      case "remove": {
        if (!name) {
          console.error("Usage: ../bin/msr index.js secret remove <name>");
          std.exit(1);
        }
        await secrets.remove(name);
        console.log(`✓ ${name} removed`);
        break;
      }
      case "import": {
        const file = name;
        if (!file || !existsSync(file)) {
          console.error("Usage: ../bin/msr index.js secret import <csv-file>");
          std.exit(1);
        }
        let count = 0;
        for (const entry of parsePasswordCsv(readFileSync(file, "utf8"))) {
          await secrets.set(entry._id, entry.value, {
            domain: entry.domain,
            type: "password",
            username: entry.username,
          });
          count++;
        }
        console.log(`✓ imported ${count} password(s) from ${file}`);
        break;
      }
      default: {
        console.error(`Unknown secret command: ${sub}`);
        console.log(HELP);
        std.exit(1);
      }
    }
    await secrets.close();
    return;
  }

  // ─── Browser profile import ──────────────────────────────────────
  if (args.command === "browser-import") {
    const profiles = [
      { app: "brave", dir: `${(std.getenv('HOME'))}/.config/BraveSoftware/Brave-Browser/Default` },
      { app: "chromium", dir: `${(std.getenv('HOME'))}/.config/chromium/Default` },
    ].filter((p) => existsSync(join(p.dir, "Login Data")));
    if (!profiles.length) {
      console.error("No Chromium-family browser profiles found");
      std.exit(1);
    }

    const tmp = mkdtempSync(join(tmpdir(), "browser-import-"));
    const secrets = await Secrets.create();
    const cookieStore = await Cookies.create();
    let passwords = 0;
    let cookieCount = 0;

    for (const p of profiles) {
      // The os_crypt key is a per-app secret in the desktop keyring.
      const secret = execSync(
        `secret-tool lookup application ${p.app} xdg:schema chrome_libsecret_os_crypt_password_v2`,
        { encoding: "utf8" }
      ).trim();
      const key = pbkdf2Sync(Buffer.from(secret), "saltysalt", 1, 16, "sha1");
      const iv = Buffer.alloc(16, 0x20);
      const decrypt = (blob) => {
        if (!blob || !blob.length) return "";
        const b = Buffer.from(blob);
        const tag = b.subarray(0, 3).toString();
        if (tag !== "v10" && tag !== "v11") return b.toString();
        // Cookies: v11 || nonce(16) || iv(16) || ciphertext.
        if (b.length >= 35) {
          try {
            const d = createDecipheriv("aes-128-cbc", key, b.subarray(19, 35));
            return Buffer.concat([d.update(b.subarray(35)), d.final()]).toString();
          } catch {}
        }
        // Logins: v10/v11 || ciphertext, fixed 0x20 IV.
        try {
          const d = createDecipheriv("aes-128-cbc", key, iv);
          return Buffer.concat([d.update(b.subarray(3)), d.final()]).toString();
        } catch {
          return "";
        }
      };

      // Saved passwords → secret store.
      cpSync(join(p.dir, "Login Data"), join(tmp, `${p.app}-logins.sqlite`));
      const ldb = new DatabaseSync(join(tmp, `${p.app}-logins.sqlite`), { readBigInts: true });
      for (const r of ldb.prepare("SELECT origin_url, username_value, password_value FROM logins").all()) {
        const pw = decrypt(r.password_value);
        if (!pw) continue;
        let host;
        try { host = new URL(r.origin_url).hostname; } catch { host = r.origin_url; }
        await secrets.set(r.username_value ? `${host}/${r.username_value}` : host, pw, {
          domain: host,
          type: "password",
          username: r.username_value || null,
        });
        passwords++;
      }
      ldb.close();

      // Cookies → cookies collection.
      const toTime = (us) =>
        typeof us === "bigint" && us > 11644473600000000n
          ? new Date(Number((us - 11644473600000000n) / 1000n))
          : null;
      cpSync(join(p.dir, "Cookies"), join(tmp, `${p.app}-cookies.sqlite`));
      const cdb = new DatabaseSync(join(tmp, `${p.app}-cookies.sqlite`), { readBigInts: true });
      for (const r of cdb.prepare(
        "SELECT host_key, name, value, encrypted_value, expires_utc, is_secure, is_httponly, last_access_utc, creation_utc FROM cookies"
      ).all()) {
        const value = r.encrypted_value && r.encrypted_value.length
          ? decrypt(r.encrypted_value)
          : (r.value || "");
        if (!value) continue;
        await cookieStore.set({
          _id: `${r.host_key}/${r.name}`,
          domain: r.host_key,
          name: r.name,
          value,
          expires: toTime(r.expires_utc),
          secure: !!r.is_secure,
          httpOnly: !!r.is_httponly,
          lastAccess: toTime(r.last_access_utc),
          createdAt: toTime(r.creation_utc),
        });
        cookieCount++;
      }
      cdb.close();
    }

    await secrets.close();
    await cookieStore.close();
    rmSync(tmp, { recursive: true, force: true });
    console.log(
      `✓ imported ${passwords} password(s) and ${cookieCount} cookie(s) from ${profiles.map((p) => p.app).join(", ")}`
    );
    return;
  }

  // ─── GitHub commands ─────────────────────────────────────────────
  const secrets = await Secrets.create();
  const token = await secrets.get("github_token");
  if (!token) {
    console.error("Error: no github_token in the secret store");
    console.error("Store one with: ../bin/msr index.js set-token <token>");
    std.exit(1);
  }

  const db = await DB.create();
  const api = new GitHubAPI(token);
  const indexer = new Indexer(db, api);

  try {
    switch (args.command) {
      case "seed": {
        const limit = args.limit ?? Number.POSITIVE_INFINITY;
        let totalSaved = 0;

        while (totalSaved < limit) {
          const result = await seedPopularRepos(db, api, {
            maxRepos: Math.min(limit - totalSaved, 2000),
            maxRequests: 200,
            minStars: args.minStars ?? undefined,
          });
          totalSaved += result.saved;
          console.log(
            `  saved ${result.saved} (total ${totalSaved}), ${result.queueLength} star range(s) left`
          );

          if (result.done) {
            console.log("  star ladder complete");
            break;
          }
          if (result.requests === 0 && result.saved === 0) {
            console.log("  no progress (search API unavailable); stopping");
            break;
          }
        }
        console.log(`\nSeeded ${totalSaved} popular repositories`);
        break;
      }

      case "backfill": {
        const limit = args.limit || 5000;
        const result = await backfillMetadata(db, api, limit);
        console.log(
          `Enriched ${result.updated} repo(s), ${result.missing} missing; ` +
            `GraphQL budget remaining ${result.remaining}` +
            (result.throttled ? " (budget spent, re-run later)" : "")
        );
        break;
      }

      case "discover": {
        const since = args.since ?? parseInt(await db.getState("last_repo_id") || "0");
        const count = await discoverRepos(db, api, since, args.limit);
        console.log(`\nDiscovered ${count} repositories`);
        break;
      }

      case "search": {
        if (!args.query) {
          console.error("Error: search query required");
          std.exit(1);
        }
        const count = await searchRepos(db, api, args.query, args.limit || 1000);
        console.log(`Saved ${count} repositories`);
        break;
      }

      case "index": {
        const limit = args.limit || 100;
        const repos = await db.getReposNeedingTreeIndexing(limit);
        console.log(`Indexing trees for ${repos.length} repositories...\n`);
        let success = 0, failed = 0;
        for (const repo of repos) {
          try {
            await indexer.indexTree(repo);
            success++;
          } catch {
            failed++;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        console.log(`Indexed: ${success}, Failed: ${failed}`);
        break;
      }

      case "fetch": {
        const limit = args.limit || 100;
        const repos = await db.getReposNeedingContentFetch(limit);
        console.log(`Fetching contents for ${repos.length} repositories...\n`);
        let success = 0, failed = 0;
        for (const repo of repos) {
          try {
            await indexer.fetchContents(repo);
            success++;
          } catch {
            failed++;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        console.log(`Fetched: ${success}, Failed: ${failed}`);
        break;
      }

      case "run": {
        const since = args.since ?? parseInt(await db.getState("last_repo_id") || "0");
        await discoverRepos(db, api, since, args.limit);
        const toIndex = await db.getReposNeedingTreeIndexing(args.limit || 100);
        for (const repo of toIndex) {
          try { await indexer.indexTree(repo); } catch {}
          await new Promise((r) => setTimeout(r, 100));
        }
        const toFetch = await db.getReposNeedingContentFetch(args.limit || 100);
        for (const repo of toFetch) {
          try { await indexer.fetchContents(repo); } catch {}
          await new Promise((r) => setTimeout(r, 100));
        }
        break;
      }

      case "failures": {
        const rows = await db.getFailures(args.limit || 50);
        if (rows.length === 0) {
          console.log("No failed repos.");
          break;
        }
        console.log(`${rows.length} repo(s) with a recorded failure:\n`);
        for (const row of rows) {
          const when = row.last_attempt_at
            ? new Date(row.last_attempt_at).toISOString().replace("T", " ").slice(0, 19)
            : "never";
          const done = row.content_fetched_at ? "done" : "pending";
          console.log(row.html_url ?? row.full_name);
          console.log(
            `  status: ${row.last_status ?? "unknown"} | attempts: ${row.attempts} | last: ${when} | ${done}`
          );
          if (row.last_error) console.log(`  error: ${row.last_error}`);
          console.log();
        }
        break;
      }

      case "stats": {
        console.log("=== GitHub ===\n");
        const ghStats = await db.getStats();
        console.log(`  Repositories: ${ghStats.repos.toLocaleString()}`);
        console.log(`    Tree indexed: ${ghStats.indexed.toLocaleString()}`);
        console.log(`    Content fetched: ${ghStats.fetched.toLocaleString()}`);
        console.log(`    Unavailable: ${ghStats.unavailable.toLocaleString()}`);
        console.log(`  Tree entries: ${ghStats.treeEntries.toLocaleString()}`);
        console.log(`  Blobs: ${ghStats.blobs.toLocaleString()} (${(ghStats.blobSize / 1024 / 1024).toFixed(2)} MB)`);
        console.log(`  last_repo_id: ${(await db.getState("last_repo_id")) || "not set"}`);
        console.log(`  Metadata enriched: ${ghStats.enriched.toLocaleString()}`);
        console.log(`  Pending work: ${ghStats.pending.toLocaleString()}`);
        console.log(`  Empty repos: ${ghStats.emptyRepos.toLocaleString()}`);

        const seed = await getSeedProgress(db);
        console.log(
          `  Popular seed: ${
            !seed.started
              ? "not started"
              : seed.done
                ? "complete"
                : `${seed.rangesLeft} star range(s) left`
          }`
        );
        console.log("\n  Top repositories by stars:");
        for (const repo of await db.getTopRepos(10)) {
          const state = repo.content_fetched_at
            ? "content"
            : repo.tree_indexed_at
              ? "tree"
              : "pending";
          console.log(
            `    ${repo.full_name} — ${repo.stars.toLocaleString()}★ ${repo.size_kb.toLocaleString()} KB (${state})`
          );
        }

        console.log("\n=== Wikipedia ===\n");
        await getWikiStats();

        console.log("\n=== Google ===\n");
        try {
          const googleDb = await GoogleDB.create();
          const gStats = await googleDb.getStats();
          console.log(`  Total items: ${gStats.items.toLocaleString()}`);
          for (const svc of gStats.byService) {
            console.log(`  - ${svc.service}: ${svc.count.toLocaleString()}`);
          }
          console.log(`  Database size: ${(gStats.dbSize / 1024 / 1024).toFixed(2)} MB`);
          await googleDb.close();
        } catch {
          console.log("  (no data yet)");
        }
        break;
      }

      case "reset": {
        await db.setState("last_repo_id", "0");
        console.log("Sync state cleared (data preserved)");
        break;
      }

      case "set-token": {
        const value = args.value;
        if (!value) {
          console.error("Usage: ../bin/msr index.js set-token <token>");
          std.exit(1);
        }
        await secrets.set("github_token", value, {
          domain: "github.com",
          type: "token",
        });
        console.log("✓ github_token stored in the secret store");
        break;
      }

      default:
        console.error(`Unknown command: ${args.command}`);
        console.log(HELP);
        std.exit(1);
    }
  } catch (error) {
    console.error("Fatal error:", error);
    std.exit(1);
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  std.exit(1);
});
