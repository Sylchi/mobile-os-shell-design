// One official MongoDB driver, one database, one connection.
//
// The rest of the tree imports getDb()/getDataDb() (aliases for the same
// database) and the collection names in COLLECTIONS. Indexes are created once
// per process and errors are surfaced rather than swallowed.
import { MongoClient, ObjectId } from 'mongodb';

export { MongoClient, ObjectId };

const env = name => globalThis.process?.env?.[name];

export const DB_NAME = env('MONGODB_DB') || 'db';

export const COLLECTIONS = {
  events: 'events',
  commands: 'commands',
  osState: 'os_state',
  osOutbox: 'os_outbox',
  entities: 'entities',
  entityMessages: 'entity_messages',
  logs: 'logs',
  config: 'config',
};

const globalScope = globalThis;

export function mongoUri() {
  return env('MONGODB_URI') || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
}

export function createMongoClient(options = {}) {
  return new MongoClient(mongoUri(), {
    serverSelectionTimeoutMS: 3000,
    connectTimeoutMS: 3000,
    maxPoolSize: 16,
    ...options,
  });
}

function createClient() {
  return createMongoClient();
}

export function getMongoClient() {
  if (!globalScope.__osMongoClient) {
    const client = createClient();
    globalScope.__osMongoClient = client.connect().catch(error => {
      globalScope.__osMongoClient = undefined;
      try { client.close().catch(() => undefined); } catch {}
      throw error;
    });
  }
  return globalScope.__osMongoClient;
}

export async function getDb() {
  const client = await getMongoClient();
  return client.db(DB_NAME);
}

// Kept as the same database boundary so no read replica / second database
// split can creep back in. Both names resolve to one Mongo database.
export const getDataDb = getDb;

export async function closeMongo() {
  const pending = globalScope.__osMongoClient;
  globalScope.__osMongoClient = undefined;
  globalScope.__osSchema = undefined;
  globalScope.__osIndexes = undefined;
  if (!pending) return;
  try {
    const client = await pending;
    await client.close();
  } catch {
    // Already closed or never connected.
  }
}

const coreIndexes = [
  [COLLECTIONS.events, [
    { key: { recordedAt: 1, _id: 1 }, name: 'recorded_order' },
    { key: { at: 1, _id: 1 }, name: 'at_order' },
    { key: { type: 1, at: -1 }, name: 'type_at' },
    { key: { subject: 1, at: -1 }, name: 'subject_at' },
    { key: { correlationId: 1 }, name: 'correlation' },
    {
      key: { source: 1, idempotencyKey: 1 },
      name: 'source_idempotency',
      unique: true,
      partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    },
  ]],
  [COLLECTIONS.osState, [{ key: { updatedAt: -1 } }]],
  [COLLECTIONS.osOutbox, [{ key: { threadId: 1, at: 1 } }]],
];

const dataIndexes = [
  ['google_items', [{ key: { service: 1, _id: -1 }, name: 'service_recent' }]],
  ['google_items', [{ key: { service: 1, capturedAt: -1, _id: -1 }, name: 'service_photo_captured' }]],
  ['google_items', [{ key: { service: 1, favorite: 1, capturedAt: -1, _id: -1 }, name: 'service_photo_favorite' }]],
  ['google_items', [{ key: { service: 1, type: 1, capturedAt: -1, _id: -1 }, name: 'service_photo_type' }]],
  ['google_items', [{ key: { service: 1, renderable: 1, capturedAt: -1, _id: -1 }, name: 'service_photo_renderable' }]],
  ['google_items', [{ key: { service: 1, title: 1, _id: 1 }, name: 'service_contact_title' }]],
  ['google_items', [{ key: { service: 1, updatedAt: -1, _id: -1 }, name: 'service_contact_updated' }]],
  ['google_items', [{ key: { service: 1, start: 1, _id: 1 }, name: 'service_calendar_start' }]],
  ['google_items', [{ key: { service: 1, date: -1, _id: -1 }, name: 'service_gmail_date' }]],
  ['google_items', [{ key: { service: 1, participants: 1, date: -1 }, name: 'service_gmail_participant' }]],
  ['google_items', [{ key: { service: 1, labels: 1, _id: -1 }, name: 'service_gmail_labels' }]],
  ['facebook_threads', [{ key: { newestAt: -1, _id: -1 }, name: 'newest' }]],
  ['facebook_threads', [{ key: { threadKey: 1 }, name: 'threadKey' }]],
  ['facebook_messages', [{ key: { threadKey: 1, seq: -1 }, name: 'thread_seq' }]],
  ['facebook_messages', [{ key: { sentAt: -1 }, name: 'sentAt' }]],
  ['facebook_messages', [{ key: { threadKey: 1, sentAt: -1 }, name: 'thread_sent' }]],
  ['secrets', [{ key: { updatedAt: -1, _id: -1 }, name: 'updated' }]],
  ['secrets', [{ key: { domain: 1, _id: 1 }, name: 'domain' }]],
  ['secrets', [{ key: { type: 1, updatedAt: -1 }, name: 'type_updated' }]],
  ['cookies', [{ key: { domain: 1, name: 1 }, name: 'domain_name' }]],
  [COLLECTIONS.entities, [
    {
      key: { contactId: 1 },
      name: 'entity_contact',
      unique: true,
      partialFilterExpression: { contactId: { $type: 'string' } },
    },
    { key: { 'endpoints.id': 1 }, name: 'entity_endpoint' },
  ]],
  [COLLECTIONS.entityMessages, [
    { key: { entityId: 1, at: 1 }, name: 'entity_message_at' },
    // A message id is unique inside one entity thread. The same id can appear
    // as an outbound copy on the sender's side and an inbound copy on the
    // receiver's side (and both can share one bridge database in the PoC).
    { key: { entityId: 1, msgId: 1 }, name: 'entity_message_scope', unique: true },
  ]],
];

async function createIndexes(db, specs) {
  for (const [name, indexes] of specs) {
    await db.collection(name).createIndexes(indexes);
  }
}

async function setupCore() {
  const db = await getDb();
  for (const name of [COLLECTIONS.events, COLLECTIONS.osState, COLLECTIONS.osOutbox]) {
    const collections = await db.listCollections({ name }, { nameOnly: true }).toArray();
    if (!collections.length) await db.createCollection(name);
  }
  await createIndexes(db, coreIndexes);
  return db;
}

export function ensureSchema() {
  if (!globalScope.__osSchema) {
    globalScope.__osSchema = setupCore().catch(error => {
      globalScope.__osSchema = undefined;
      throw error;
    });
  }
  return globalScope.__osSchema;
}

// Compatibility aliases for modules that predate the unified schema.
export const ensureBusCollections = ensureSchema;
export const ensureDataCollections = ensureSchema;

async function setupDataIndexes() {
  const db = await ensureSchema();
  // Drop the original global message-id index; it rejected the receiver's
  // inbound copy of a message the sender had already stored outbound.
  await db.collection(COLLECTIONS.entityMessages).dropIndex('entity_message_id').catch(() => {});
  await createIndexes(db, dataIndexes);
  return db;
}

export function ensureDataIndexes() {
  if (!globalScope.__osIndexes) {
    globalScope.__osIndexes = setupDataIndexes().catch(error => {
      globalScope.__osIndexes = undefined;
      throw error;
    });
  }
  return globalScope.__osIndexes;
}
