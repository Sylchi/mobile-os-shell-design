import * as std from 'qjs:std';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';



import { parseArticle, placeTargets, isPlaceField } from "./wikitext.js";
import {
  connect,
  contentId,
  getState,
  mergeEntities,
  point,
  setState,
  toDate,
  upsertDocuments,
  upsertEntities,
  upsertRows,
} from "./store.js";

/**
 * Wiki enricher: one resumable pass over the Mongo wiki_articles collection
 * that turns wikitext into documents, entities, events, mentions and
 * positions. It never writes back to wiki_articles and never copies article
 * text into the world collections.
 *
 * Sharding: each worker owns a contiguous slice of the article id space and
 * keeps its own cursor in ingest_state. Contiguous ranges matter: the
 * old `id % WORLD_SHARDS == WORLD_SHARD` filter is not indexed, so every
 * worker scanned the whole table to find its own rows.
 *
 * Durability: every write is an idempotent upsert keyed by a deterministic
 * content hash, so a crash mid-batch replays the batch without duplicating
 * anything. The cursor moves only after the data is written.
 */

/** Batch size for the Wikipedia cursor loop. */
const BATCH = Number((std.getenv('WORLD_BATCH')) ?? 200);

/** Number of wiki shards. */
const SHARDS = Math.max(1, Number((std.getenv('WORLD_SHARDS')) ?? 1));

/** Zero-based shard index. */
const SHARD = Math.min(SHARDS - 1, Math.max(0, Number((std.getenv('WORLD_SHARD')) ?? 0)));

/** Stage key. */
const STAGE = (std.getenv('WORLD_STAGE')) ?? "article";

/** Whether to run a single pass (for testing). */
const ONCE = (std.getenv('WORLD_ONCE')) === "1";

/** Idle sleep between idle cycles. */
const IDLE_MS = Number((std.getenv('WORLD_IDLE_MS')) ?? 5000);

/** Source key recorded on documents and events. */
const SOURCE = "wikipedia";

/** @param {number} ms - Milliseconds to wait. */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Parsed dates outside this window are stored at observation time instead.
// Wikipedia dates span centuries; an unbounded event date range fragments
// every time-series index. 1800-2100 keeps the timeline useful while
// bounding the number of distinct values.
const MIN_EVENT_DATE = new Date("1800-01-01T00:00:00Z");
const MAX_EVENT_DATE = new Date("2100-01-01T00:00:00Z");

/**
 * A Wikipedia article row from the wiki_articles collection.
 * @typedef {Object} ArticleRow
 * @property {number} id - Article id (the Mongo _id).
 * @property {number} namespace - Namespace number.
 * @property {string} title - Article title.
 * @property {number} revision_id - Revision id.
 * @property {string} timestamp - Timestamp ISO string.
 * @property {string|null} contributor - Contributor username or null.
 * @property {string} text - Wikitext content.
 * @property {string} model - Parser model.
 * @property {string} format - Content format.
 * @property {number} ingested_at - Ingested at epoch ms.
 */

/**
 * Date event kinds, keyed by the parsed date name.
 * @type {Object<string, string>}
 */
const DATE_EVENT_KINDS = {
  birth: "birth",
  death: "death",
  founded: "founded",
  dissolved: "dissolved",
  released: "released",
  start: "started",
  end: "ended",
};

/**
 * Build the entity rows a single article contributes.
 * @param {ArticleRow} row - Article row.
 * @param {ReturnType<typeof parseArticle>} parsed - Parsed article.
 * @returns {Object} Prepared batch item.
 */
function prepare(row, parsed) {
  const title = row.title.replace(/_/g, " ").trim();
  const entityKey = `wiki:${title}`;
  const subject = {
    key: entityKey,
    kind: parsed.kind,
    name: title,
    lang: "en",
    description: parsed.description,
    aliases: [],
    metadata: { wikipedia: row.title, infobox: parsed.infobox },
  };

  const places = {};
  for (const [field, value] of Object.entries(parsed.fields)) {
    if (!isPlaceField(field)) continue;
    const targets = placeTargets(value);
    if (targets.length > 0) places[field] = targets;
  }

  const dates = [];
  for (const [name, value] of Object.entries(parsed.dates)) {
    if (!value) continue;
    dates.push({
      kind: DATE_EVENT_KINDS[name] ?? name,
      date: value.date,
      precision: value.precision,
      raw: value.raw,
    });
  }

  const contributor = row.contributor?.trim() || null;
  // Contributor is usually a username but can be an IPv4/IPv6 address. Only a
  // real address may go into the event ip field.
  const isIp = contributor ? isIP(contributor) !== 0 : false;
  const contributorEntity = contributor
    ? {
        key: isIp ? `ip:${contributor}` : `wiki:user:${contributor}`,
        kind: isIp ? "host" : "account",
        name: contributor,
        lang: null,
        description: null,
        aliases: [],
        metadata: {},
      }
    : null;

  return {
    row,
    title,
    entityKey,
    subject,
    links: parsed.links,
    categories: parsed.categories,
    coordinates: parsed.coordinates,
    places,
    dates,
    description: parsed.description,
    infobox: parsed.infobox,
    contributorEntity,
    ip: contributor && isIp ? contributor : null,
  };
}

/**
 * Commit one batch. Order: entities, documents, events, then the derived side
 * rows, then the cursor. Every write is an idempotent upsert, so a crash at
 * any point replays cleanly.
 * @param {object} db - Database handle.
 * @param {string} stateKey - State key.
 * @param {Array<Object>} prepared - Prepared items.
 * @param {number} nextCursor - Next cursor value.
 * @param {number} errors - Error count from this batch.
 * @returns {Promise<void>}
 */
async function commitBatch(db, stateKey, prepared, nextCursor, errors) {
  // Collect unique entities first; link targets dominate and overlap heavily.
  // Subjects get merged/updated; everything else is only inserted once.
  const subjects = new Map();
  const refs = new Map();

  /**
   * Add a reference entity without overwriting an existing kind.
   * @param {Object} row - Entity row.
   * @returns {void}
   */
  const addRef = (row) => {
    const current = refs.get(row.key);
    if (!current) {
      refs.set(row.key, row);
    } else if (current.kind === "unknown" && row.kind !== "unknown") {
      current.kind = row.kind;
    }
  };

  for (const item of prepared) {
    subjects.set(item.entityKey, item.subject);
    if (item.contributorEntity) addRef(item.contributorEntity);
    for (const link of item.links) {
      const title = link.title;
      addRef({
        key: `wiki:${title}`,
        kind: "unknown",
        name: title,
        lang: "en",
        description: null,
        aliases: [link.surface],
        metadata: {},
      });
    }
    for (const category of item.categories) {
      addRef({
        key: `wiki:Category:${category.name}`,
        kind: "category",
        name: category.name,
        lang: "en",
        description: null,
        aliases: [],
        metadata: { category: true },
      });
    }
    for (const targets of Object.values(item.places)) {
      for (const title of targets) {
        addRef({
          key: `wiki:${title}`,
          kind: "place",
          name: title,
          lang: "en",
          description: null,
          aliases: [],
          metadata: {},
        });
      }
    }
  }

  const all = new Map(refs);
  for (const [key, entity] of subjects) all.set(key, entity);
  await upsertEntities(db, [...all.values()]);
  await mergeEntities(db, [...subjects.values()]);

  // Documents are pure client-side work (including the text hash), so shape
  // them before touching the database.
  const documents = prepared.map((item) => {
    const text = item.row.text;
    return {
      source: SOURCE,
      external_id: String(item.row.id),
      kind: "article",
      title: item.row.title,
      lang: "en",
      uri: `https://en.wikipedia.org/?curid=${item.row.id}`,
      text_bytes: Buffer.byteLength(text),
      text_hash: createHash("sha256").update(text).digest(),
      observed_at: new Date(item.row.ingested_at),
      valid_from: toDate(item.row.timestamp) ?? new Date(item.row.ingested_at),
      metadata: {
        revision_id: item.row.revision_id,
        contributor: item.row.contributor,
        namespace: item.row.namespace,
        model: item.row.model,
        format: item.row.format,
      },
    };
  });
  const documentIds = await upsertDocuments(db, documents);

  const events = [];
  // One owner per event, in the same order: the article that produced it.
  // Side rows are derived after the ids are known, since a mention needs the
  // event id it is evidence for.
  const owners = [];

  for (const item of prepared) {
    const documentId = documentIds.get(String(item.row.id));
    if (!documentId) continue;

    const occurredAt = toDate(item.row.timestamp) ?? new Date(item.row.ingested_at);
    const observedAt = new Date(item.row.ingested_at);
    const externalId = String(item.row.id);

    /**
     * Append one event with a deterministic id.
     * @param {string} kind - Event kind.
     * @param {Date} when - Occurred-at date.
     * @param {string} precision - Date precision.
     * @param {string|null} geom - EWKT point or null.
     * @param {string|null} ip - Contributor IP or null.
     * @param {Object} properties - Event properties.
     * @returns {void}
     */
    const push = (kind, when, precision, geom, ip, properties) => {
      events.push({
        _id: contentId(SOURCE, externalId, kind, when.toISOString(), precision, geom ?? "", ip ?? ""),
        data: {
          occurred_at: when,
          precision,
          kind,
          source: SOURCE,
          document_id: documentId,
          geom: geom ?? null,
          ip: ip ?? null,
          observed_at: observedAt,
          properties,
        },
      });
      owners.push(item);
    };

    push("revision", occurredAt, "second", null, item.ip, {
      // document.metadata already holds revision/contributor/namespace, so
      // the event only needs enough to identify the observed revision.
      revision_id: item.row.revision_id,
    });

    // Coordinate events and the resulting position of the subject.
    for (const coord of item.coordinates) {
      push("coordinate", occurredAt, "second", point(coord.lon, coord.lat, coord.alt), null, {
        lat: coord.lat,
        lon: coord.lon,
        alt: coord.alt,
      });
    }

    // Date-bearing facts become their own events on the timeline. A date
    // outside the plausible range ("c. 3000 BC", typos, mythical years) would
    // fragment the timeline, so it is recorded at observation time instead and
    // the stated date is kept verbatim in the properties.
    for (const date of item.dates) {
      const placeField =
        date.kind === "birth"
          ? "birth_place"
          : date.kind === "death"
            ? "death_place"
            : "location";
      const place = item.places[placeField]?.[0] ?? null;
      const outOfRange = date.date < MIN_EVENT_DATE || date.date > MAX_EVENT_DATE;
      push(
        date.kind,
        outOfRange ? observedAt : date.date,
        outOfRange ? "second" : date.precision,
        null,
        null,
        outOfRange
          ? { date_raw: date.raw, place, date_out_of_range: date.date.toISOString() }
          : { date_raw: date.raw, place }
      );
    }
  }

  await upsertRows(db, "event", events.map((event) => ({ ...event.data, _id: event._id })));

  // Second pass: attach entities, mentions, positions and properties now
  // that every event has an id. Entity references are the entity keys.
  const finalEventEntities = [];
  const finalMentions = [];
  const finalPositions = [];
  const finalProperties = [];

  for (let i = 0; i < events.length; i++) {
    const eventId = events[i]._id;
    const row = events[i].data;
    const item = owners[i];
    if (!item) continue;
    const documentId = row.document_id;
    const subjectKey = item.entityKey;

    if (row.kind === "revision") {
      finalEventEntities.push({
        _id: contentId(eventId, subjectKey, "subject"),
        event_id: eventId,
        entity_id: subjectKey,
        role: "subject",
        weight: 1,
      });
      if (item.contributorEntity) {
        finalEventEntities.push({
          _id: contentId(eventId, item.contributorEntity.key, "author"),
          event_id: eventId,
          entity_id: item.contributorEntity.key,
          role: "author",
          weight: 1,
        });
      }
      // A link target linked several times is still one mention; the raw
      // text keeps every occurrence. The anchor text is only stored when it
      // differs from the entity's name.
      for (const link of item.links) {
        finalMentions.push({
          _id: contentId(eventId, `wiki:${link.title}`, "link", link.span),
          event_id: eventId,
          document_id: documentId,
          entity_id: `wiki:${link.title}`,
          kind: "link",
          surface: link.surface === link.title ? null : link.surface.slice(0, 300),
          span_start: link.span,
          occurrences: 1,
        });
      }
      for (const category of item.categories) {
        finalMentions.push({
          _id: contentId(eventId, `wiki:Category:${category.name}`, "category", category.span),
          event_id: eventId,
          document_id: documentId,
          entity_id: `wiki:Category:${category.name}`,
          kind: "category",
          surface: null,
          span_start: category.span,
          occurrences: 1,
        });
      }
    } else if (row.kind === "coordinate") {
      finalEventEntities.push({
        _id: contentId(eventId, subjectKey, "subject"),
        event_id: eventId,
        entity_id: subjectKey,
        role: "subject",
        weight: 1,
      });
      finalPositions.push({
        _id: contentId(subjectKey, eventId),
        entity_id: subjectKey,
        observed_at: row.occurred_at,
        valid_from: row.occurred_at,
        geom: row.geom,
        ip: null,
        precision: "point",
        source: SOURCE,
        event_id: eventId,
        metadata: {},
      });
    } else {
      finalEventEntities.push({
        _id: contentId(eventId, subjectKey, "subject"),
        event_id: eventId,
        entity_id: subjectKey,
        role: "subject",
        weight: 1,
      });
      const place = row.properties.place ?? null;
      if (place) {
        finalEventEntities.push({
          _id: contentId(eventId, `wiki:${place}`, "object"),
          event_id: eventId,
          entity_id: `wiki:${place}`,
          role: "object",
          weight: 1,
        });
        finalProperties.push({
          _id: contentId(eventId, "place", place),
          event_id: eventId,
          key: "place",
          value: place,
        });
      }
      finalProperties.push({
        _id: contentId(eventId, "date_raw", String(row.properties.date_raw ?? "")),
        event_id: eventId,
        key: "date_raw",
        value: String(row.properties.date_raw ?? ""),
      });
    }
  }

  // Squash duplicate mentions (same event/entity/kind) before insert.
  const mentionSeen = new Set();
  const mentionsUnique = finalMentions.filter((mention) => {
    const key = `${mention.event_id}|${mention.entity_id}|${mention.kind}`;
    if (mentionSeen.has(key)) return false;
    mentionSeen.add(key);
    return true;
  });

  await upsertRows(db, "event_entity", finalEventEntities);
  await upsertRows(db, "mention", mentionsUnique);
  await upsertRows(db, "position", finalPositions);
  await upsertRows(db, "event_property", finalProperties);

  await setState(db, SOURCE, stateKey, String(nextCursor), {
    articles: prepared.length,
    errors,
  });
}

/**
 * Main loop over the Wikipedia articles cursor.
 * @returns {Promise<void>}
 */
async function main() {
  const { client, db } = await connect();
  const articles = db.collection("wiki_articles");

  // Contiguous range sharding. The id space is dense, so splitting it evenly
  // gives each worker an equal amount of work, and the _id scan can stop at
  // rangeEnd instead of walking the whole collection.
  const first = await articles.find({}).sort({ _id: 1 }).limit(1).toArray();
  const last = await articles.find({}).sort({ _id: -1 }).limit(1).toArray();
  const minId = first.length > 0 ? first[0]._id : 0;
  const maxId = last.length > 0 ? last[0]._id : 0;
  const span = Math.max(1, maxId - minId + 1);
  const rangeStart = minId + Math.floor((span * SHARD) / SHARDS);
  const rangeEnd =
    SHARD === SHARDS - 1
      ? maxId
      : minId + Math.floor((span * (SHARD + 1)) / SHARDS) - 1;

  const stateKey = `${STAGE}:${SHARD}`;
  const state = await getState(db, SOURCE, stateKey);
  let cursor = Math.max(Number(state.cursor ?? 0), rangeStart);

  /**
   * Fetch the next batch of articles in this shard's range.
   * @param {number} cursor - Last processed article id.
   * @returns {Promise<Array<ArticleRow>>} Batch of rows.
   */
  const fetchBatch = async (cursor) => {
    const docs = await articles
      .find({ _id: { $gt: cursor, $lte: rangeEnd } })
      .sort({ _id: 1 })
      .limit(BATCH)
      .toArray();
    return docs.map((doc) => ({
      id: doc._id,
      namespace: doc.namespace,
      title: doc.title,
      revision_id: doc.revisionId ?? doc.revision_id,
      timestamp: doc.updatedAt ?? doc.timestamp,
      contributor: doc.contributor ?? null,
      text: doc.text,
      model: doc.model,
      format: doc.format,
      ingested_at: doc.ingestedAt ?? doc.ingested_at ?? new Date(),
    }));
  };

  console.log(
    `wiki-enrich stage=${STAGE} shard=${SHARD}/${SHARDS} ` +
      `range=${rangeStart}..${rangeEnd} cursor=${cursor} batch=${BATCH}`
  );

  while (true) {
    const started = performance.now();
    const rows = await fetchBatch(cursor);
    const readMs = performance.now() - started;

    if (rows.length === 0) {
      if (ONCE) break;
      await sleep(IDLE_MS);
      continue;
    }

    const parseStarted = performance.now();
    let errors = 0;
    const prepared = [];
    for (const row of rows) {
      try {
        prepared.push(prepare(row, parseArticle(row.text)));
      } catch (error) {
        errors++;
        console.error(`parse failed id=${row.id} title=${row.title}:`, error);
      }
    }
    const parseMs = performance.now() - parseStarted;

    const nextCursor = rows[rows.length - 1].id;
    const commitStarted = performance.now();
    await commitBatch(db, stateKey, prepared, nextCursor, errors);
    const commitMs = performance.now() - commitStarted;
    cursor = nextCursor;

    const elapsed = performance.now() - started;
    const rate = (rows.length / elapsed) * 1000;
    console.log(
      `id=${cursor} rows=${rows.length} prepared=${prepared.length} errors=${errors} ` +
        `${elapsed.toFixed(0)}ms ${rate.toFixed(1)}/s ` +
        `read=${readMs.toFixed(0)} parse=${parseMs.toFixed(0)} commit=${commitMs.toFixed(0)}`
    );
  }

  await client.close();
}

main().catch((error) => {
  console.error(error);
  std.exit(1);
});
