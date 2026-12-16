import test, { before, after } from './harness.mjs';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';

const TEST_DB = `os_shell_test_core_${process.pid}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
process.env.MONGODB_DB = TEST_DB;

let admin;
let mongo;
let events;
let state;
let commands;
let projections;

async function dropTestDb() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
}

before(async () => {
  await dropTestDb();
  mongo = await import('../lib/mongo.server.js');
  events = await import('../lib/events.mjs');
  state = await import('../lib/state.server.js');
  commands = await import('../lib/commands.server.js');
  projections = await import('../lib/projections.mjs');
});

after(async () => {
  await mongo?.closeMongo?.();
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
});

test('official driver wrapper uses one database and official operations work', async () => {
  const db = await mongo.getDb();
  assert.equal(db.databaseName, TEST_DB);
  assert.equal(mongo.getDataDb, mongo.getDb);
  await mongo.ensureSchema();
  await Promise.all([mongo.ensureSchema(), mongo.ensureSchema()]);

  const probe = db.collection('driver_probe');
  const id = new mongo.ObjectId();
  await probe.insertOne({ _id: id, name: 'first', count: 1 });
  const found = await probe.findOne({ _id: id });
  assert.equal(found.name, 'first');

  const updated = await probe.findOneAndUpdate(
    { _id: id },
    { $inc: { count: 1 }, $set: { name: 'second' } },
    { returnDocument: 'after' },
  );
  assert.equal(updated.count, 2);
  assert.equal(updated.name, 'second');

  const ids = await probe.find({ count: { $gte: 2 } }).sort({ _id: 1 }).toArray();
  assert.equal(ids.length, 1);
  assert.equal(String(ids[0]._id), String(id));
  assert.equal(mongo.ObjectId.isValid(String(id)), true);
});

test('events keep occurrence time separate from record insertion time', async () => {
  const occurred = new Date('2020-01-02T03:04:05.000Z');
  const beforeInsert = Date.now();
  const event = await events.appendEvent({
    type: 'test.occurred',
    source: 'core-test',
    subject: 'thing:1',
    at: occurred,
    payload: { value: 42 },
  });
  const afterInsert = Date.now();

  assert.equal(event.at, occurred.toISOString());
  assert.ok(event.id);
  assert.ok(mongo.ObjectId.isValid(event.id));
  const recorded = Date.parse(event.recordedAt);
  assert.ok(recorded >= beforeInsert - 1000 && recorded <= afterInsert + 1000);
  assert.ok(recorded - occurred.getTime() > 1000);

  const objectIdTime = new mongo.ObjectId(event.id).getTimestamp().getTime();
  assert.ok(Math.abs(objectIdTime - beforeInsert) < 5000);

  const loaded = await events.getEvent(event.id);
  assert.deepEqual(loaded, event);
});

test('append is replayable in insertion order and idempotency is enforced', async () => {
  const source = `replay-${Date.now()}`;
  const at = new Date('2024-01-01T00:00:00.000Z');
  const first = await events.appendEvent({ type: 'replay.one', source, at, payload: { n: 1 } });
  const second = await events.appendEvent({
    type: 'replay.two',
    source,
    at: new Date('2022-01-01T00:00:00.000Z'),
    payload: { n: 2 },
  });
  const third = await events.appendEvent({
    type: 'replay.three',
    source,
    at: new Date('2023-01-01T00:00:00.000Z'),
    payload: { n: 3 },
  });

  const replayed = await events.listEvents({ source, after: first.id, limit: 10 });
  assert.deepEqual(replayed.map(e => e.id), [second.id, third.id]);
  assert.ok(replayed[0].id < replayed[1].id);

  const latest = await events.listEvents({ source, limit: 2 });
  assert.deepEqual(latest.map(e => e.id), [second.id, third.id]);

  await assert.rejects(() => events.listEvents({ after: 'not-an-object-id' }), /Invalid event cursor/);

  const key = `idem-${Date.now()}`;
  const one = await events.appendEvent({
    type: 'idem.event',
    source: 'idem-source',
    idempotencyKey: key,
    payload: { n: 1 },
  });
  const two = await events.appendEvent({
    type: 'idem.event',
    source: 'idem-source',
    idempotencyKey: key,
    payload: { n: 2 },
  });
  assert.equal(two.id, one.id);
  const idemRows = await events.listEvents({ source: 'idem-source', limit: 10 });
  assert.equal(idemRows.filter(e => e.idempotencyKey === key).length, 1);

  await assert.rejects(() => events.appendEvent({ type: '  ' }), /event type/i);
});

test('state is an event projection and can be rebuilt from the log', async () => {
  const legacyAt = new Date('2021-05-06T07:08:09.000Z');
  const db = await mongo.getDb();
  await db.collection(mongo.COLLECTIONS.osState).insertOne({
    _id: 'legacy.sample',
    value: { old: true },
    updatedAt: legacyAt,
  });

  assert.equal(await state.migrateLegacyState(), 1);
  assert.equal(await state.migrateLegacyState(), 0);
  const migrated = await state.getState('legacy.sample');
  assert.deepEqual(migrated.value, { old: true });
  const migratedEvents = await events.listEvents({
    type: 'state.set',
    subject: 'state:legacy.sample',
    limit: 10,
  });
  assert.equal(migratedEvents.length, 1);
  assert.equal(migratedEvents[0].at, legacyAt.toISOString());
  assert.equal(migratedEvents[0].source, 'migration:os_state');

  await state.setState('unit.value', 1, { source: 'core-test' });
  await state.setState('unit.value', { nested: [1, 2] }, { source: 'core-test' });
  await state.setState('unit.other', 'keep', { source: 'core-test' });
  await state.setState('unit.gone', 'bye', { source: 'core-test' });
  await state.deleteState('unit.gone', { source: 'core-test' });

  const current = await state.getState('unit.value');
  assert.deepEqual(current.value, { nested: [1, 2] });
  const listed = await state.listState('unit.');
  assert.deepEqual(listed.state, { 'unit.other': 'keep', 'unit.value': { nested: [1, 2] } });
  assert.equal(Object.hasOwn(listed.state, 'unit.gone'), false);

  const stateEvents = await events.listEvents({
    type: 'state.set',
    subject: 'state:unit.value',
    limit: 10,
  });
  assert.equal(stateEvents.length, 2);
  assert.equal(stateEvents[0].payload.value, 1);
  assert.equal(stateEvents[1].payload.value.nested[1], 2);

  // Clear the read model and prove the same current state comes back purely
  // from the append-only log.
  await projections.rebuildProjections();
  const rebuilt = await state.getState('unit.value');
  assert.deepEqual(rebuilt.value, { nested: [1, 2] });
  assert.deepEqual((await state.getState('unit.other')).value, 'keep');
  assert.equal(await state.getState('unit.gone'), null);
  assert.deepEqual((await state.getState('legacy.sample')).value, { old: true });

  await assert.rejects(() => state.setState('bad key!', 1), /Invalid state key/);
});

test('commands are fire-and-forget requests correlated by events', async () => {
  const requested = await commands.requestCommand('device.echo', { text: 'hi' }, { source: 'producer-test' });
  assert.equal(requested.status, 'requested');
  assert.equal(requested.action, 'device.echo');
  assert.ok(requested.correlationId);
  assert.equal(requested.type, 'command.requested');

  const pending = await commands.getCommand(requested.correlationId);
  assert.equal(pending.status, 'requested');
  assert.equal(pending.result, null);

  const completed = await commands.completeCommand(requested.correlationId, {
    source: 'worker-test',
    action: 'device.echo',
    result: { ok: true, echoed: 'hi' },
  });
  assert.equal(completed.status, 'done');
  assert.equal(completed.type, 'command.completed');

  const done = await commands.getCommand(requested.correlationId);
  assert.equal(done.status, 'done');
  assert.equal(done.result.type, 'command.completed');
  assert.deepEqual(done.result.result, { ok: true, echoed: 'hi' });
  assert.deepEqual(done.events.map(e => e.type), ['command.requested', 'command.completed']);

  const failing = await commands.requestCommand('device.fail', null, { source: 'producer-test' });
  await commands.completeCommand(failing.correlationId, {
    source: 'worker-test',
    action: 'device.fail',
    error: { message: 'nope', code: 'FAILED' },
  });
  const failed = await commands.getCommand(failing.correlationId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result.error.message, 'nope');

  const listed = await commands.listCommands(10);
  assert.ok(listed.some(c => c.correlationId === requested.correlationId && c.status === 'done'));
  assert.ok(listed.some(c => c.correlationId === failing.correlationId && c.status === 'failed'));

  const idKey = `cmd-idem-${Date.now()}`;
  const a = await commands.requestCommand('device.once', null, {
    source: 'producer-test',
    idempotencyKey: idKey,
  });
  const b = await commands.requestCommand('device.once', null, {
    source: 'producer-test',
    idempotencyKey: idKey,
  });
  assert.equal(b.id, a.id);
  assert.equal(b.correlationId, a.correlationId);

  await assert.rejects(() => commands.requestCommand(''), /action is required/i);
});

test('logs live in the same event log', async () => {
  const source = `logs-${Date.now()}`;
  const saved = await events.log('warn', 'first warning', { code: 7 }, source);
  assert.equal(saved.level, 'warn');
  assert.equal(saved.msg, 'first warning');
  await events.log('error', 'second error', {}, source);
  await events.log('warn', 'other source', {}, `${source}-other`);

  const recent = await events.recentLogs({ source, level: 'warn', limit: 10 });
  assert.equal(recent.length, 1);
  assert.equal(recent[0].msg, 'first warning');
  assert.equal(recent[0].id, saved.id);
  assert.deepEqual(recent[0].data, { code: 7 });

  const all = await events.recentLogs({ source, limit: 10 });
  assert.deepEqual(all.map(l => l.msg), ['first warning', 'second error']);
});
