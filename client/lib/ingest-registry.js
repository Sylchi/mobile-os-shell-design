/**
 * Static catalog of every ingestion pipeline this machine can run.
 *
 * This file is the single source of truth for *what* can be ingested. It is
 * intentionally dependency-free so both the long-running Node runners and the
 * browser-facing server can import it. Runtime state (enabled flags, last run,
 * last error) lives in MongoDB and is layered on top by `ingest/status.js`.
 */

/** OAuth scopes requested when connecting a Google account. */
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/gmail.settings.basic",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/contacts.readonly",
  "https://www.googleapis.com/auth/tasks.readonly",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
];

/**
 * @typedef {Object} CountSpec
 * @property {string} collection - Mongo collection to count.
 * @property {Object} [filter] - Optional filter.
 * @property {"count"|"estimate"} [mode] - `estimate` uses collection metadata.
 */

/**
 * @typedef {Object} Source
 * @property {string} id - Stable source id (`provider.service`).
 * @property {string} provider - Provider id.
 * @property {string} label - Human label.
 * @property {string} detail - One-line description.
 * @property {"pull"|"stream"|"export"|"enrich"} kind - Ingestion shape.
 * @property {string|null} runner - Nomad job or runner that owns it.
 * @property {string|null} auth - Provider that must be connected first.
 * @property {CountSpec[]} counts - Collections used to report item counts.
 * @property {boolean} defaultEnabled - Enabled when no preference is stored.
 * @property {boolean} runnable - Can be triggered from the UI.
 * @property {number} order - Stable display order.
 */

/** @type {Source[]} */
export const SOURCES = [
  {
    id: "google.gmail",
    provider: "google",
    label: "Gmail",
    detail: "Messages, labels and threads",
    kind: "pull",
    runner: "google-sync",
    auth: "google",
    counts: [{ collection: "google_items", filter: { service: "gmail" } }],
    defaultEnabled: true,
    runnable: true,
    order: 10,
  },
  {
    id: "google.drive",
    provider: "google",
    label: "Drive",
    detail: "Files and folders",
    kind: "pull",
    runner: "google-sync",
    auth: "google",
    counts: [{ collection: "google_items", filter: { service: "drive" } }],
    defaultEnabled: true,
    runnable: true,
    order: 20,
  },
  {
    id: "google.calendar",
    provider: "google",
    label: "Calendar",
    detail: "Events from every calendar",
    kind: "pull",
    runner: "google-sync",
    auth: "google",
    counts: [{ collection: "google_items", filter: { service: "calendar" } }],
    defaultEnabled: true,
    runnable: true,
    order: 30,
  },
  {
    id: "google.photos",
    provider: "google",
    label: "Photos library",
    detail: "Imported locally through Photos Picker or Takeout",
    kind: "pull",
    runner: null,
    auth: "google",
    counts: [{ collection: "google_items", filter: { service: "photos" } }],
    defaultEnabled: true,
    runnable: false,
    order: 40,
  },
  {
    id: "google.notes",
    provider: "google",
    label: "Tasks & notes",
    detail: "Google Tasks lists",
    kind: "pull",
    runner: "google-sync",
    auth: "google",
    counts: [{ collection: "google_items", filter: { service: "notes" } }],
    defaultEnabled: true,
    runnable: true,
    order: 50,
  },
  {
    id: "google.contacts",
    provider: "google",
    label: "Contacts",
    detail: "People from Google Contacts",
    kind: "pull",
    runner: "google-sync",
    auth: "google",
    counts: [{ collection: "google_items", filter: { service: "contacts" } }],
    defaultEnabled: true,
    runnable: true,
    order: 60,
  },
  {
    id: "github.discover",
    provider: "github",
    label: "Repository discovery",
    detail: "Seed popular repos and advance the ID cursor",
    kind: "stream",
    runner: "github-discover",
    auth: "github",
    counts: [{ collection: "repos", mode: "estimate" }],
    defaultEnabled: true,
    runnable: true,
    order: 70,
  },
  {
    id: "github.fetch",
    provider: "github",
    label: "Repository contents",
    detail: "Download trees, files and blobs",
    kind: "stream",
    runner: "github-fetch",
    auth: "github",
    counts: [
      { collection: "blobs", mode: "estimate" },
      { collection: "tree_entries", mode: "estimate" },
    ],
    defaultEnabled: true,
    runnable: true,
    order: 80,
  },
  {
    id: "wiki.articles",
    provider: "wikipedia",
    label: "Wikipedia dump",
    detail: "Stream the pinned English pages-articles dump",
    kind: "stream",
    runner: "wiki-stream",
    auth: null,
    counts: [{ collection: "wiki_articles", mode: "estimate" }],
    defaultEnabled: true,
    runnable: false,
    order: 90,
  },
  {
    id: "wiki.enrich",
    provider: "wikipedia",
    label: "World enrichment",
    detail: "Turn articles into documents, entities and events",
    kind: "enrich",
    runner: "world-enrich",
    auth: null,
    counts: [
      { collection: "document", mode: "estimate" },
      { collection: "entity", mode: "estimate" },
      { collection: "event", mode: "estimate" },
    ],
    defaultEnabled: true,
    runnable: false,
    order: 100,
  },
  {
    id: "facebook.messages",
    provider: "facebook",
    label: "Messenger archive",
    detail: "Imported threads and messages already stored locally",
    kind: "export",
    runner: null,
    auth: null,
    counts: [
      { collection: "facebook_messages", mode: "estimate" },
      { collection: "facebook_threads", mode: "estimate" },
    ],
    defaultEnabled: true,
    runnable: false,
    order: 110,
  },
];

/**
 * Provider metadata used by the UI to render account cards.
 * @typedef {Object} Provider
 * @property {string} id
 * @property {string} label
 * @property {string} detail
 * @property {"oauth"|"token"|"none"} auth
 */

/** Scopes requested from the GitHub account. */
export const GITHUB_OAUTH_SCOPES = ["repo", "read:user"];

/** @type {Provider[]} */
export const PROVIDERS = [
  {
    id: "google",
    label: "Google",
    detail: "Gmail, Drive, Calendar, Tasks, Contacts and Photos import",
    auth: "oauth",
  },
  {
    id: "github",
    label: "GitHub",
    detail: "Repositories, trees and file contents",
    auth: "token",
  },
  {
    id: "wikipedia",
    label: "Wikipedia",
    detail: "Offline article dump",
    auth: "none",
  },
  {
    id: "facebook",
    label: "Facebook",
    detail: "Imported Messenger threads and messages",
    auth: "none",
  },
];

/** Look up a source by id. */
export function getSource(id) {
  return SOURCES.find((source) => source.id === id) ?? null;
}

/** Look up a provider by id. */
export function getProvider(id) {
  return PROVIDERS.find((provider) => provider.id === id) ?? null;
}

/** Sources belonging to one provider, in display order. */
export function sourcesFor(provider) {
  return SOURCES.filter((source) => source.provider === provider).sort((a, b) => a.order - b.order);
}
