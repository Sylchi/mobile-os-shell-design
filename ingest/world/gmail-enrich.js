import * as std from 'qjs:std';
import { createHash } from 'node:crypto';


import { ObjectId } from '../../lib/mongo.server.js';
import {
  connect,
  contentId,
  getState,
  mergeEntities,
  setState,
  toDate,
  upsertDocuments,
  upsertEntities,
  upsertRows,
} from "./store.js";

/**
 * @file Gmail enricher: reads the Mongo google_items collection where
 * service='gmail' and writes one document + one event per message.
 *
 * The message body is the document text (authoritative copy stays in
 * google_items). The sender and every recipient become `account` entities with
 * roles author/target on the event. Links in the body become `resource`
 * entities (or `account` entities for mailto:) with `link` mentions.
 *
 * Durability: every write is an idempotent upsert keyed by a deterministic
 * content hash, so a crash mid-batch replays cleanly. The cursor moves only
 * after the data is written.
 */

/** Batch size for the Gmail cursor loop. */
const BATCH = Number((std.getenv('GMAIL_BATCH')) ?? 100);

/** Whether to run a single pass (for testing). */
const ONCE = (std.getenv('GMAIL_ONCE')) === "1";

/** Source key recorded on documents and events. */
const SOURCE = "gmail";

/** @param {number} ms - Milliseconds to wait. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A Gmail item row from the google_items collection.
 * @typedef {Object} GmailRow
 * @property {string} id - ObjectId hex string, used as the cursor.
 * @property {string} external_id - Service external id.
 * @property {string} title - Subject / title.
 * @property {string} content - Message body.
 * @property {string} metadata - JSON metadata.
 * @property {string|null} created_at - Created at ISO string or null.
 * @property {string|null} updated_at - Updated at ISO string or null.
 * @property {number} ingested_at - Ingested at epoch ms.
 */

/**
 * A parsed email address.
 * @typedef {Object} Address
 * @property {string} email - Lowercased mailbox, used as the entity key suffix.
 * @property {string} name - Display name, or the mailbox when no name.
 * @property {string} domain - Local part of the domain, e.g. "gmail.com".
 */

/**
 * One distinct link target in a message body.
 * @typedef {Object} LinkHit
 * @property {string} key - Entity key.
 * @property {string} kind - "resource" | "account".
 * @property {string} name - Link name.
 * @property {string|null} description - Description.
 * @property {Record<string, unknown>} metadata - Link metadata.
 * @property {number} span - Offset of the first occurrence.
 * @property {number} occurrences - Occurrence count.
 */

/**
 * Split an address list on commas/semicolons, but not inside a quoted display
 * name or an angle-bracket address.
 * @param {string} raw - Address list.
 * @returns {Array<string>} Address pieces.
 */
function splitAddressList(raw) {
  const parts = [];
  let current = "";
  let quoted = false;
  let depth = 0;
  for (const ch of raw) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "<") depth++;
    else if (!quoted && ch === ">" && depth > 0) depth--;
    if (!quoted && depth === 0 && (ch === "," || ch === ";")) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * Parse "Name <mailbox@host>" or a bare mailbox. Returns null when the piece
 * contains no address at all (Gmail occasionally has an empty To header).
 * @param {string} raw - Address piece.
 * @returns {Address|null} Address or null.
 */
function parseAddress(raw) {
  const angle = raw.match(/^(.*?)<\s*([^<>]+?)\s*>\s*$/);
  const mailbox = (angle ? angle[2] : raw).trim().replace(/^mailto:/i, "");
  if (!/^[^\s@]+@[^\s@]+$/.test(mailbox)) return null;
  const name = (angle?.[1] ?? "")
    .trim()
    .replace(/^"(.*)"$/s, "$1")
    .replace(/\\"/g, '"')
    .trim();
  const email = mailbox.toLowerCase();
  return {
    email,
    name: name || email,
    domain: email.slice(email.lastIndexOf("@") + 1),
  };
}

/**
 * Decode the few HTML entities that show up inside href values and strip
 * trailing prose punctuation from a bare URL.
 * @param {string} raw - URL.
 * @returns {string} Cleaned URL.
 */
function cleanUrl(raw) {
  return raw
    .trim()
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[.,;:!?\]]+$/, "");
}

/**
 * Turn a raw link into an entity description, or null when the target is not
 * something we can model (inline images, data URIs, in-page anchors).
 * @param {string} raw - Link value.
 * @returns {Object|null} Entity description or null.
 */
function linkTarget(raw) {
  let url = cleanUrl(raw);
  if (!url) return null;
  if (url.startsWith("//")) url = `https:${url}`;
  if (/^(cid|data|javascript|about|file):/i.test(url)) return null;

  if (/^mailto:/i.test(url)) {
    const address = parseAddress(url.slice(7).split("?")[0]);
    if (!address) return null;
    return {
      key: `email:${address.email}`,
      kind: "account",
      name: address.name,
      description: address.email,
      metadata: { email: address.email, service: "gmail" },
    };
  }

  if (!/^https?:\/\//i.test(url)) return null;
  // Strip the fragment: it points at a place inside the page, not a new page.
  const hash = url.indexOf("#");
  if (hash > 0) url = url.slice(0, hash);
  return {
    key: `url:${url}`,
    kind: "resource",
    name: url,
    description: null,
    metadata: { url },
  };
}

/**
 * Collect every distinct link in the body: href attributes on anchors, plus
 * bare URLs in the prose. Markup-only URLs (stylesheets, the DOCTYPE, scripts)
 * and a bare URL inside a tag are not modelled.
 * @param {string} text - Message body.
 * @returns {Array<Object>} Link hits.
 */
function extractLinks(text) {
  const hits = new Map();
  const add = (raw, span) => {
    const target = linkTarget(raw);
    if (!target) return;
    const hit = hits.get(target.key);
    if (hit) {
      hit.occurrences = Math.min(32767, hit.occurrences + 1);
      if (span < hit.span) hit.span = span;
      return;
    }
    hits.set(target.key, { ...target, span, occurrences: 1 });
  };

  // Anchors are the links a reader can follow. `<link href>` is a stylesheet,
  // and `<base>` is a relative-URL hint, so both are ignored.
  for (const match of text.matchAll(
    /<\s*(?:a|area)\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  )) {
    const value = match[1] ?? match[2] ?? "";
    add(value, match.index ?? 0);
  }

  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const start = match.index ?? 0;
    // Skip URLs that sit inside a tag (attributes, the DOCTYPE, scripts).
    const open = text.lastIndexOf("<", start);
    const close = text.lastIndexOf(">", start);
    if (open > close) continue;
    add(match[0], start);
  }

  return [...hits.values()];
}

/**
 * Gmail subjects collect "Re:"/"Fwd:" prefixes and list tags. Keep the stem so
 * later passes can group a thread without another network call.
 * @param {string} title - Subject.
 * @returns {string} Subject stem.
 */
function subjectStem(title) {
  let stem = title.trim();
  for (;;) {
    const next = stem
      .replace(/^((re|fw|fwd|aw|sv|vs|antw)\s*(\[\d+\])?\s*:\s*)+/i, "")
      .replace(/^\s*\[[^\]]{1,40}\]\s*/, "");
    if (next === stem) return stem.toLowerCase();
    stem = next;
  }
}

/**
 * Build the entity for one address. The display name is the primary name; the
 * mailbox itself is the description so the entity stays searchable by address.
 * @param {Address} address - Address.
 * @returns {Object} Entity row.
 */
function accountEntity(address) {
  return {
    key: `email:${address.email}`,
    kind: "account",
    name: address.name,
    lang: null,
    description: address.email,
    // The merge adds a later display-name variant to aliases; the current
    // name is not an alias of itself.
    aliases: [],
    metadata: { email: address.email, domain: address.domain, service: "gmail" },
  };
}

/**
 * Parse one row into entities, links, dates and the subject stem.
 * @param {GmailRow} row - Gmail row.
 * @returns {Object} Prepared batch item.
 */
function prepare(row) {
  const meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  const from = meta.from ? parseAddress(meta.from) : null;
  const to = meta.to
    ? splitAddressList(meta.to)
        .map(parseAddress)
        .filter((address) => address !== null)
    : [];

  return {
    row,
    meta,
    from,
    to,
    links: extractLinks(row.content),
    subject: subjectStem(row.title),
    occurredAt: toDate(meta.date) ?? new Date(row.ingested_at),
  };
}

/**
 * Commit one batch: entities, documents, events, relations, mentions, then
 * the cursor. Every write is an idempotent upsert, so a crash at any point
 * replays cleanly.
 * @param {object} db - Database handle.
 * @param {string} stateKey - State key.
 * @param {Array<Object>} prepared - Prepared items.
 * @param {string} nextCursor - Next cursor value.
 * @param {Object} totals - Totals accumulator.
 * @returns {Promise<void>}
 */
async function commitBatch(db, stateKey, prepared, nextCursor, totals) {
  // Accounts: sender + recipients.
  const accounts = new Map();
  for (const item of prepared) {
    if (item.from) accounts.set(`email:${item.from.email}`, accountEntity(item.from));
    for (const address of item.to) {
      accounts.set(`email:${address.email}`, accountEntity(address));
    }
  }

  // Link targets: resources and mailto accounts.
  const linkEntities = new Map();
  for (const item of prepared) {
    for (const link of item.links) {
      if (linkEntities.has(link.key)) continue;
      linkEntities.set(link.key, {
        key: link.key,
        kind: link.kind,
        name: link.name,
        lang: null,
        description: link.description,
        aliases: [],
        metadata: link.metadata,
      });
    }
  }
  const allEntities = new Map(linkEntities);
  for (const [key, entity] of accounts) allEntities.set(key, entity);

  await upsertEntities(db, [...allEntities.values()]);
  await mergeEntities(db, [...accounts.values()]);

  // Documents.
  const documents = prepared.map((item) => ({
    source: SOURCE,
    external_id: item.row.external_id,
    kind: "email",
    title: item.row.title,
    lang: null,
    uri: `https://mail.google.com/mail/u/0/#all/${item.row.external_id}`,
    text_bytes: Buffer.byteLength(item.row.content),
    text_hash: createHash("sha256").update(item.row.content).digest(),
    observed_at: new Date(item.row.ingested_at),
    valid_from: item.occurredAt,
    metadata: {
      labels: item.meta.labels ?? [],
      snippet: item.meta.snippet ?? null,
      subject: item.subject,
    },
  }));
  const documentIds = await upsertDocuments(db, documents);

  // Events: one per message, keyed by its external id.
  const events = prepared.map((item) => ({
    _id: contentId(SOURCE, item.row.external_id, "email", item.occurredAt.toISOString()),
    data: {
      occurred_at: item.occurredAt,
      precision: "second",
      kind: "email",
      source: SOURCE,
      document_id: documentIds.get(item.row.external_id),
      geom: null,
      ip: null,
      observed_at: new Date(item.row.ingested_at),
      properties: {
        from: item.meta.from ?? null,
        to: item.to.map((address) => address.email),
        labels: item.meta.labels ?? [],
        subject: item.subject,
      },
    },
  }));
  await upsertRows(db, "event", events.map((event) => ({ ...event.data, _id: event._id })));

  // Relations: sender authored the message, recipients are its targets.
  // Entity references are the entity keys.
  const relations = [];
  const mentions = [];
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const eventId = events[i]._id;
    if (item.from) {
      relations.push({
        _id: contentId(eventId, `email:${item.from.email}`, "author"),
        event_id: eventId,
        entity_id: `email:${item.from.email}`,
        role: "author",
        weight: 1,
      });
    }
    for (const address of item.to) {
      relations.push({
        _id: contentId(eventId, `email:${address.email}`, "target"),
        event_id: eventId,
        entity_id: `email:${address.email}`,
        role: "target",
        weight: 1,
      });
    }
    // Mentions, deduped per (event, entity, kind); occurrences keep the count.
    for (const link of item.links) {
      mentions.push({
        _id: contentId(eventId, link.key, "link", link.span),
        event_id: eventId,
        entity_id: link.key,
        document_id: documentIds.get(item.row.external_id),
        kind: "link",
        surface: null,
        span_start: link.span,
        occurrences: link.occurrences,
      });
    }
  }

  await upsertRows(db, "event_entity", relations);
  await upsertRows(db, "mention", mentions);

  // Cursor and stats. The totals are computed locally so a replayed batch
  // does not double-count.
  totals.emails = (totals.emails ?? 0) + prepared.length;
  totals.links = (totals.links ?? 0) + mentions.length;
  await setState(db, SOURCE, stateKey, nextCursor, totals);
}

/**
 * Remove everything a previous Gmail pass wrote, so the enricher can be
 * re-run after an extraction change. Raw text lives in google_items and is
 * not touched. Entities are only removed when no other source references
 * them — only this enricher creates email:/url: entities.
 * @param {object} db - Database handle.
 * @returns {Promise<void>}
 */
async function reset(db) {
  await db.collection("mention").deleteMany({ entity_id: { $regex: "^(email:|url:)" } });
  await db.collection("event_entity").deleteMany({ entity_id: { $regex: "^(email:|url:)" } });
  await db.collection("position").deleteMany({ entity_id: { $regex: "^(email:|url:)" } });
  await db.collection("event").deleteMany({ source: SOURCE });
  await db.collection("document").deleteMany({ source: SOURCE });
  await db.collection("entity").deleteMany({ _id: { $regex: "^(email:|url:)" } });
  await db.collection("ingest_state").deleteMany({ _id: { $regex: `^${SOURCE}:` } });
  console.log(`gmail-enrich reset source=${SOURCE}`);
}

/**
 * Main loop over the gmail items cursor.
 * @returns {Promise<void>}
 */
async function main() {
  const { client, db } = await connect();
  const items = db.collection("google_items");

  if ((std.getenv('GMAIL_RESET')) === "1") await reset(db);

  const stateKey = "email";
  const state = await getState(db, SOURCE, stateKey);
  let cursor = state.cursor ?? "0";
  const totals = { ...state.stats };

  /**
   * Fetch the next batch of Gmail items after the cursor.
   * @param {string} cursor - Last processed ObjectId hex, "0" for the start.
   * @returns {Promise<Array<GmailRow>>} Batch of rows.
   */
  const fetchBatch = async (cursor) => {
    const filter = { service: "gmail" };
    if (cursor !== "0" && ObjectId.isValid(cursor)) {
      filter._id = { $gt: new ObjectId(cursor) };
    }
    const docs = await items.find(filter).sort({ _id: 1 }).limit(BATCH).toArray();
    return docs.map((doc) => ({
      id: doc._id.toString(),
      external_id: doc.externalId,
      title: doc.title,
      content: doc.body,
      metadata: {
        from: doc.from,
        to: doc.to,
        date: doc.date,
        labels: doc.labels,
        snippet: doc.snippet,
      },
      created_at: doc.createdAt ?? null,
      updated_at: doc.updatedAt ?? null,
      ingested_at: doc.ingestedAt,
    }));
  };

  console.log(`gmail-enrich cursor=${cursor} batch=${BATCH}`);

  while (true) {
    const started = performance.now();
    const rows = await fetchBatch(cursor);

    if (rows.length === 0) {
      if (ONCE) break;
      await sleep(5000);
      continue;
    }

    const prepared = [];
    for (const row of rows) {
      try {
        prepared.push(prepare(row));
      } catch (error) {
        console.error(`parse failed id=${row.id}:`, error);
      }
    }

    const nextCursor = rows[rows.length - 1].id;
    await commitBatch(db, stateKey, prepared, nextCursor, totals);
    cursor = nextCursor;

    const elapsed = performance.now() - started;
    const rate = (rows.length / elapsed) * 1000;
    const links = prepared.reduce((sum, item) => sum + item.links.length, 0);
    console.log(
      `id=${cursor} rows=${rows.length} links=${links} ${elapsed.toFixed(0)}ms ${rate.toFixed(1)}/s`
    );
  }

  await client.close();
}

main().catch((error) => {
  console.error(error);
  std.exit(1);
});
