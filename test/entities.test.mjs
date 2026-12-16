import test, { before, after } from './harness.mjs';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import {
  createContactCard,
  createIdentity,
  createSubscriptionKeys,
  sealSignal,
} from '../client/lib/identity.js';

const TEST_DB = `os_shell_test_entities_${process.pid}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
process.env.MONGODB_DB = TEST_DB;

let admin;
let mongo;
let data;

async function dropTestDb() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
}

async function makeCard(name) {
  const identity = await createIdentity();
  const subscription = await createSubscriptionKeys();
  const vapid = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const card = await createContactCard(identity, {
    name,
    subscription: {
      endpoint: `https://updates.push.services.mozilla.com/wpush/v2/${encodeURIComponent(name)}`,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    },
    vapid,
  });
  return { identity, card };
}

before(async () => {
  await dropTestDb();
  mongo = await import('../lib/mongo.server.js');
  data = await import('../lib/data.server.js');
  admin = await mongo.getDataDb();
  await mongo.ensureSchema();
});

after(async () => {
  await mongo?.closeMongo?.();
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
});

test('entities require a verified signed card and one owner per endpoint', async () => {
  const alice = await makeCard('Alice laptop');
  const entity = await data.createEntity({ name: 'Alice', contactId: 'contact-1', kind: 'person' });
  assert.equal(entity.name, 'Alice');
  assert.equal(entity.kind, 'person');
  assert.equal(entity.endpoints.length, 0);

  const withEndpoint = await data.addEntityEndpoint(entity.id, alice.card);
  assert.equal(withEndpoint.endpoints.length, 1);
  assert.equal(withEndpoint.endpoints[0].id, alice.card.id);
  assert.equal(withEndpoint.endpoints[0].label, 'Alice laptop');

  const forged = { ...alice.card, name: 'Mallory' };
  await assert.rejects(() => data.addEntityEndpoint(entity.id, forged), /not signed by its identity/);

  const other = await data.createEntity({ name: 'Other', kind: 'device' });
  await assert.rejects(() => data.addEntityEndpoint(other.id, alice.card), /already belongs to Alice/);

  const sameContact = await data.createEntity({ name: 'Alice duplicate', contactId: 'contact-1' });
  assert.equal(sameContact.id, entity.id);

  const entities = await data.listEntities();
  assert.equal(entities.length, 2);
  const stored = entities.find(item => item.id === entity.id);
  assert.equal(stored.endpoints.length, 1);

  const removed = await data.removeEntityEndpoint(entity.id, alice.card.id);
  assert.equal(removed.endpoints.length, 0);
});

test('contacts page links the Orbit entity and its endpoint summary', async () => {
  const contactId = new mongo.ObjectId();
  await admin.collection('google_items').insertOne({
    _id: contactId,
    service: 'contacts',
    title: 'Bob Reach',
    phones: ['+15550100'],
    emails: ['bob@example.test'],
  });
  const bob = await makeCard('Bob phone');
  const entity = await data.createEntity({ name: 'Bob Reach', contactId: String(contactId), kind: 'person' });
  await data.addEntityEndpoint(entity.id, bob.card);

  const page = await data.listContactsPage({
    q: 'Bob Reach',
    limit: 10,
    sort: 'name',
    kind: 'all',
    cursor: '',
  });
  const row = page.contacts.find(item => item.id === String(contactId));
  assert.ok(row);
  assert.equal(row.entityId, entity.id);
  assert.equal(row.endpoints.length, 1);
  assert.equal(row.endpoints[0].label, 'Bob phone');
});

test('an outbound message is delivered only by a signed receipt for its target', async () => {
  const alice = await makeCard('Alice');
  const bob = await makeCard('Bob');
  const mallory = await makeCard('Mallory');
  const entity = await data.createEntity({ name: 'Bob', contactId: 'contact-bob', kind: 'person' });
  await data.addEntityEndpoint(entity.id, bob.card);

  const msgId = crypto.randomUUID();
  const created = await data.createEntityMessage(entity.id, {
    msgId,
    direction: 'out',
    text: 'hello over Orbit',
    fromId: alice.card.id,
  });
  assert.equal(created.status, 'queued');
  assert.equal(created.fromId, alice.card.id);

  const sent = await data.updateEntityMessage(entity.id, msgId, {
    status: 'sent',
    endpointId: bob.card.id,
    attempt: { endpointId: bob.card.id, ok: true, status: 201, at: new Date().toISOString() },
  });
  assert.equal(sent.status, 'sent');
  assert.deepEqual(sent.targets, [bob.card.id]);

  const forged = await sealSignal(
    (await createIdentity()),
    { type: 'receipt', callId: msgId, to: alice.card.id, state: 'delivered' },
  );
  forged.from = bob.card.id;
  const forgedResult = await data.applyEntityReceipt({ signal: forged });
  assert.equal(forgedResult, null);

  const wrongRecipient = await sealSignal(bob.identity, {
    type: 'receipt',
    callId: msgId,
    to: mallory.card.id,
    state: 'delivered',
  });
  assert.equal(await data.applyEntityReceipt({ signal: wrongRecipient }), null);

  const wrongType = await sealSignal(bob.identity, {
    type: 'message',
    callId: msgId,
    to: alice.card.id,
    text: 'not a receipt',
  });
  assert.equal(await data.applyEntityReceipt({ signal: wrongType }), null);

  const valid = await sealSignal(bob.identity, {
    type: 'receipt',
    callId: msgId,
    to: alice.card.id,
    state: 'delivered',
  });
  const delivered = await data.applyEntityReceipt({ signal: valid });
  assert.ok(delivered);
  assert.equal(delivered.entityId, entity.id);
  assert.equal(delivered.message.status, 'delivered');
  assert.equal(delivered.message.error, '');

  const messages = await data.listEntityMessages(entity.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].status, 'delivered');
});

test('incoming entities dedupe identical messages and reject id collisions', async () => {
  const bob = await makeCard('Bob');
  const alice = await makeCard('Alice');
  const entity = await data.createEntity({ name: 'Bob inbound', contactId: 'contact-bob-2', kind: 'person' });
  await data.addEntityEndpoint(entity.id, bob.card);

  const msgId = crypto.randomUUID();
  const at = new Date().toISOString();
  const first = await data.createEntityMessage(entity.id, {
    msgId,
    direction: 'in',
    text: 'hi',
    endpointId: bob.card.id,
    fromId: bob.card.id,
    at,
  });
  assert.equal(first.status, 'delivered');
  assert.equal(first.direction, 'in');

  const duplicate = await data.createEntityMessage(entity.id, {
    msgId,
    direction: 'in',
    text: 'hi',
    endpointId: bob.card.id,
    fromId: bob.card.id,
    at,
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal((await data.listEntityMessages(entity.id)).length, 1);

  await assert.rejects(
    () =>
      data.createEntityMessage(entity.id, {
        msgId,
        direction: 'in',
        text: 'changed',
        endpointId: bob.card.id,
        fromId: bob.card.id,
      }),
    /already belongs to another message/,
  );

  // The receiver stores the same wire message id inbound under the sender's
  // entity; that is a different thread scope and must not collide.
  const sender = await data.createEntity({ name: 'Sender inbound', contactId: 'contact-sender', kind: 'person' });
  await data.addEntityEndpoint(sender.id, alice.card);
  const inboundCopy = await data.createEntityMessage(sender.id, {
    msgId,
    direction: 'out',
    text: 'hi',
    fromId: bob.card.id,
  });
  assert.equal(inboundCopy.direction, 'out');
  assert.equal(inboundCopy.status, 'queued');
});
