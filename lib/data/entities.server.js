/**
 * Entities are the things you can reach with Orbit, not just people: a phone,
 * a laptop, an SSH server, an AI agent. Each entity has a name and one or more
 * endpoints, where an endpoint is an Orbit contact card (signed identity +
 * push/doorbell capability). Messages belong to the entity, not to a channel:
 * the browser delivers each message through whichever endpoints accept it.
 *
 * Private keys never live here. This collection stores public signed cards and
 * the conversation record; delivery happens in the browser via `reach.js`.
 */
import { ObjectId, getDataDb, ensureDataCollections } from '../mongo.server.js';
import { openSignal, verifyContactCard } from '../../client/lib/identity.js';
import { asText, iso, normalizeSpace } from './shared.server.js';

const ENTITIES = 'entities';
const MESSAGES = 'entity_messages';
const MAX_TEXT = 2000;
const STATUSES = new Set(['queued', 'sent', 'delivered', 'failed']);

function failure(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function objectId(value) {
  const text = String(value ?? '');
  if (!ObjectId.isValid(text)) throw failure('Unknown entity', 404);
  return new ObjectId(text);
}

function cleanDate(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function cleanUrl(value, max = 800) {
  const text = asText(value, max);
  if (!text) return '';
  try {
    return new URL(text).toString();
  } catch {
    return '';
  }
}

/**
 * Accepted card shape: the same signed object `identity.createContactCard`
 * produces. The signature must verify against `id` before a card can become an
 * endpoint, so a malformed or forged card can never be used to route signals.
 */
async function sanitizeCard(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw failure('A signed Orbit contact card is required');
  }
  const push = input.push;
  if (!push || typeof push !== 'object') throw failure('That card has no Orbit endpoint');
  const card = {
    v: Number.isFinite(Number(input.v)) ? Number(input.v) : 1,
    id: asText(input.id, 300),
    name: asText(input.name, 120) || 'Endpoint',
    ts: Number.isFinite(Number(input.ts)) ? Number(input.ts) : 0,
    push: {
      endpoint: cleanUrl(push.endpoint, 2000),
      p256dh: asText(push.p256dh, 200),
      auth: asText(push.auth, 200),
      vapidPublic: asText(push.vapidPublic, 200),
      vapidPrivateJwk: push.vapidPrivateJwk && typeof push.vapidPrivateJwk === 'object' ? push.vapidPrivateJwk : null,
    },
    sig: asText(input.sig, 400),
  };
  if (!card.id || !card.push.endpoint || !card.push.p256dh || !card.push.auth || !card.push.vapidPrivateJwk || !card.sig) {
    throw failure('That Orbit card is incomplete');
  }
  let valid = false;
  try {
    valid = await verifyContactCard(card);
  } catch {
    valid = false;
  }
  if (!valid) throw failure('That card is not signed by its identity');
  return card;
}

function endpointView(endpoint) {
  return {
    id: String(endpoint.id),
    label: asText(endpoint.label, 120) || 'Endpoint',
    kind: asText(endpoint.kind, 24) || 'orbit',
    card: endpoint.card,
    addedAt: iso(endpoint.addedAt),
    lastPushAt: iso(endpoint.lastPushAt),
    lastDeliveryAt: iso(endpoint.lastDeliveryAt),
    lastAttemptAt: iso(endpoint.lastAttemptAt),
    lastError: asText(endpoint.lastError, 300),
  };
}

function entityView(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    name: asText(doc.name, 160) || 'Unnamed entity',
    kind: asText(doc.kind, 24) || '',
    contactId: doc.contactId ? String(doc.contactId) : null,
    endpoints: Array.isArray(doc.endpoints) ? doc.endpoints.map(endpointView) : [],
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
  };
}

function messageView(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    msgId: String(doc.msgId),
    entityId: String(doc.entityId),
    direction: doc.direction === 'in' ? 'in' : 'out',
    text: asText(doc.text, MAX_TEXT),
    at: iso(doc.at),
    endpointId: doc.endpointId ? String(doc.endpointId) : '',
    fromId: doc.fromId ? String(doc.fromId) : '',
    targets: Array.isArray(doc.targets) ? doc.targets.map(String) : [],
    status: STATUSES.has(doc.status) ? doc.status : 'queued',
    error: asText(doc.error, 300),
    attempts: Array.isArray(doc.attempts)
      ? doc.attempts.map(item => ({
          endpointId: String(item.endpointId ?? ''),
          ok: Boolean(item.ok),
          status: Number.isFinite(item.status) ? item.status : null,
          error: asText(item.error, 200),
          at: iso(item.at),
        }))
      : [],
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
    deliveredAt: iso(doc.deliveredAt),
  };
}

export async function listEntities() {
  await ensureDataCollections();
  const db = await getDataDb();
  const rows = await db
    .collection(ENTITIES)
    .find({}, { sort: { name: 1, _id: 1 } })
    .toArray()
    .catch(() => []);
  return rows.map(entityView);
}

/** Raw docs for other data domains (inbox) without cloning the card payloads. */
export async function listEntityRecords() {
  await ensureDataCollections();
  const db = await getDataDb();
  return db
    .collection(ENTITIES)
    .find({}, { projection: { name: 1, contactId: 1, 'endpoints.id': 1, 'endpoints.label': 1, createdAt: 1, updatedAt: 1 } })
    .toArray()
    .catch(() => []);
}

export async function getEntity(id) {
  await ensureDataCollections();
  const db = await getDataDb();
  const doc = await db.collection(ENTITIES).findOne({ _id: objectId(id) });
  return entityView(doc);
}

export async function getEntityByEndpoint(endpointId) {
  await ensureDataCollections();
  const id = asText(endpointId, 300);
  if (!id) return null;
  const db = await getDataDb();
  const doc = await db.collection(ENTITIES).findOne({ 'endpoints.id': id });
  return entityView(doc);
}

export async function createEntity({ name, contactId = null, kind = '' } = {}) {
  await ensureDataCollections();
  const db = await getDataDb();
  const cleanName = normalizeSpace(asText(name, 160));
  if (!cleanName) throw failure('A name is required');
  const linked = asText(contactId, 100) || null;
  if (linked) {
    const existing = await db.collection(ENTITIES).findOne({ contactId: linked });
    if (existing) return entityView(existing);
  }
  const now = new Date();
  const doc = {
    name: cleanName,
    kind: asText(kind, 24),
    contactId: linked,
    endpoints: [],
    createdAt: now,
    updatedAt: now,
  };
  try {
    const result = await db.collection(ENTITIES).insertOne(doc);
    return entityView({ ...doc, _id: result.insertedId });
  } catch (error) {
    if (error?.code === 11000 && linked) {
      const existing = await db.collection(ENTITIES).findOne({ contactId: linked });
      if (existing) return entityView(existing);
    }
    throw error;
  }
}

export async function addEntityEndpoint(id, cardInput) {
  await ensureDataCollections();
  const db = await getDataDb();
  const entityId = objectId(id);
  const entity = await db.collection(ENTITIES).findOne({ _id: entityId });
  if (!entity) throw failure('Unknown entity', 404);
  const card = await sanitizeCard(cardInput);
  const owner = await db.collection(ENTITIES).findOne({
    'endpoints.id': card.id,
    _id: { $ne: entityId },
  });
  if (owner) throw failure(`That endpoint already belongs to ${entityView(owner).name}`, 409);
  const now = new Date();
  const existing = (entity.endpoints ?? []).find(item => item.id === card.id);
  const endpoint = {
    id: card.id,
    label: asText(existing?.label || card.name, 120) || 'Endpoint',
    kind: 'orbit',
    card,
    addedAt: existing?.addedAt ?? now,
    lastPushAt: existing?.lastPushAt ?? null,
    lastDeliveryAt: existing?.lastDeliveryAt ?? null,
    lastAttemptAt: existing?.lastAttemptAt ?? null,
    lastError: existing?.lastError ?? '',
  };
  await db.collection(ENTITIES).updateOne(
    { _id: entityId },
    { $pull: { endpoints: { id: card.id } } },
  );
  await db.collection(ENTITIES).updateOne(
    { _id: entityId },
    { $push: { endpoints: endpoint }, $set: { updatedAt: now } },
  );
  return entityView(await db.collection(ENTITIES).findOne({ _id: entityId }));
}

export async function removeEntityEndpoint(id, endpointId) {
  await ensureDataCollections();
  const db = await getDataDb();
  const entityId = objectId(id);
  const cardId = asText(endpointId, 300);
  const result = await db.collection(ENTITIES).updateOne(
    { _id: entityId },
    { $pull: { endpoints: { id: cardId } }, $set: { updatedAt: new Date() } },
  );
  if (!result.matchedCount) throw failure('Unknown entity', 404);
  return entityView(await db.collection(ENTITIES).findOne({ _id: entityId }));
}

export async function listEntityMessages(entityId, { limit = 200 } = {}) {
  await ensureDataCollections();
  const db = await getDataDb();
  const size = Math.max(1, Math.min(2000, Math.trunc(limit) || 200));
  const rows = await db
    .collection(MESSAGES)
    .find({ entityId: objectId(entityId) })
    .sort({ at: -1, _id: -1 })
    .limit(size)
    .toArray();
  return rows.reverse().map(messageView);
}

export async function createEntityMessage(entityId, { msgId, direction, text, endpointId = '', fromId = '', at = null } = {}) {
  await ensureDataCollections();
  const db = await getDataDb();
  const eid = objectId(entityId);
  const entity = await db.collection(ENTITIES).findOne({ _id: eid }, { projection: { _id: 1 } });
  if (!entity) throw failure('Unknown entity', 404);
  const id = asText(msgId, 100);
  if (!id || id.length < 8) throw failure('A message id is required');
  const dir = direction === 'in' ? 'in' : direction === 'out' ? 'out' : '';
  if (!dir) throw failure('direction must be "in" or "out"');
  const body = asText(text, MAX_TEXT + 1);
  if (!body) throw failure('Message text is required');
  if (body.length > MAX_TEXT) throw failure(`Messages are limited to ${MAX_TEXT} characters`);
  const now = new Date();
  let when = now;
  if (dir === 'in') {
    const supplied = cleanDate(at, null);
    if (supplied && Math.abs(supplied.getTime() - now.getTime()) <= 365 * 24 * 3600 * 1000) when = supplied;
  }
  const doc = {
    msgId: id,
    entityId: eid,
    direction: dir,
    text: body,
    at: when,
    endpointId: asText(endpointId, 300),
    fromId: asText(fromId, 300),
    targets: [],
    status: dir === 'in' ? 'delivered' : 'queued',
    error: '',
    attempts: [],
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection(MESSAGES).updateOne(
    { entityId: eid, msgId: id },
    { $setOnInsert: doc },
    { upsert: true },
  );
  const stored = await db.collection(MESSAGES).findOne({ entityId: eid, msgId: id });
  if (stored) {
    if (stored.direction !== dir || stored.text !== body) {
      throw failure('Message id already belongs to another message', 409);
    }
  }
  if (result.upsertedCount) await db.collection(ENTITIES).updateOne({ _id: eid }, { $set: { updatedAt: now } });
  return { ...messageView(stored), duplicate: !result.upsertedCount };
}

export async function updateEntityMessage(entityId, msgId, { status, endpointId, error, attempt } = {}) {
  await ensureDataCollections();
  const db = await getDataDb();
  const eid = objectId(entityId);
  const id = asText(msgId, 100);
  const message = await db.collection(MESSAGES).findOne({ msgId: id, entityId: eid });
  if (!message) throw failure('Unknown message', 404);
  const now = new Date();
  const set = { updatedAt: now };
  const addToSet = {};
  if (status !== undefined) {
    if (!STATUSES.has(status)) throw failure('Unknown delivery status');
    set.status = status;
    if (status === 'failed' || status === 'queued') set.error = asText(error, 300);
    if (status === 'sent') set.error = '';
    if (status === 'delivered') {
      set.error = '';
      set.deliveredAt = now;
    }
  }
  const epId = asText(endpointId, 300);
  if (epId) set.endpointId = epId;
  if (status === 'sent' && epId) addToSet.targets = epId;
  if (error !== undefined && status === undefined) set.error = asText(error, 300);
  const update = { $set: set };
  if (Object.keys(addToSet).length) update.$addToSet = addToSet;
  if (attempt && typeof attempt === 'object') {
    const cleanAttempt = {
      endpointId: asText(attempt.endpointId, 300),
      ok: Boolean(attempt.ok),
      status: Number.isFinite(Number(attempt.status)) ? Number(attempt.status) : null,
      error: asText(attempt.error, 200),
      at: cleanDate(attempt.at, now),
    };
    update.$push = { attempts: cleanAttempt };
    if (cleanAttempt.endpointId) {
      const endpointUpdate = cleanAttempt.ok
        ? { 'endpoints.$.lastAttemptAt': cleanAttempt.at, 'endpoints.$.lastPushAt': cleanAttempt.at, 'endpoints.$.lastError': '' }
        : { 'endpoints.$.lastAttemptAt': cleanAttempt.at, 'endpoints.$.lastError': cleanAttempt.error || `rejected${cleanAttempt.status ? ` (${cleanAttempt.status})` : ''}` };
      await db.collection(ENTITIES).updateOne(
        { _id: eid, 'endpoints.id': cleanAttempt.endpointId },
        { $set: endpointUpdate },
      );
    }
  }
  await db.collection(MESSAGES).updateOne({ _id: message._id }, update);
  if (status === 'delivered' && epId) {
    await db.collection(ENTITIES).updateOne(
      { _id: eid, 'endpoints.id': epId },
      { $set: { 'endpoints.$.lastDeliveryAt': now, 'endpoints.$.lastError': '' } },
    );
  }
  return messageView(await db.collection(MESSAGES).findOne({ _id: message._id }));
}

/**
 * A delivery receipt is only valid when it is signed by an endpoint identity
 * the message was actually pushed to, and addressed back to the sender that
 * pushed it. The server verifies the signature itself so a plain HTTP call
 * cannot mark a message delivered.
 */
export async function applyEntityReceipt({ signal } = {}) {
  await ensureDataCollections();
  const db = await getDataDb();
  const receipt = signal && typeof signal === 'object' ? signal : null;
  const from = asText(receipt?.from, 300);
  const id = asText(receipt?.callId, 100);
  if (!receipt || !from || !id) return null;
  const opened = await openSignal(from, receipt, { maxAgeMs: Number.POSITIVE_INFINITY });
  if (!opened.ok || opened.signal.type !== 'receipt') return null;
  const message = await db.collection(MESSAGES).findOne({
    msgId: id,
    direction: 'out',
    targets: from,
  });
  if (!message) return null;
  if (message.fromId && opened.signal.to !== message.fromId) return null;
  const now = new Date();
  await db.collection(MESSAGES).updateOne(
    { _id: message._id, status: { $ne: 'delivered' } },
    { $set: { status: 'delivered', deliveredAt: now, updatedAt: now, error: '' } },
  );
  await db.collection(ENTITIES).updateOne(
    { _id: message.entityId, 'endpoints.id': from },
    { $set: { 'endpoints.$.lastDeliveryAt': now, 'endpoints.$.lastError': '' } },
  );
  const updated = await db.collection(MESSAGES).findOne({ _id: message._id });
  return { entityId: String(updated.entityId), message: messageView(updated) };
}
