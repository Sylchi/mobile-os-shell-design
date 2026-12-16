import test from './harness.mjs';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';

/**
 * Stored-lambda coverage for the wiki passes. The seeding path uses the
 * filesystem layer, which imports `qjs:std`, so this only runs under msr; the
 * pure functions themselves are covered under both runtimes in
 * `wiki-terms.test.mjs`.
 */
const IS_MSR = Boolean(process.versions.qnode);
const TEST_DB = `os_shell_test_wiki_lambda_${process.pid}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';

const ARTICLE = `'''Anarchism''' is a [[Political philosophy|political philosophy]].<ref>{{cite book|x=y}}</ref>
<!-- hidden --> See [https://example.org the example site].`;

async function dropTestDb() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
}

test('the wiki passes survive serialization into stored lambdas', { skip: !IS_MSR }, async () => {
  process.env.MONGODB_DB = TEST_DB;
  await dropTestDb();
  const mongo = await import('../lib/mongo.server.js');
  const code = await import('../lib/code.server.js');
  const lambdas = await import('../lib/wiki-lambdas.js');
  try {
    await lambdas.ensureWikiLambdas();

    const stripped = await code.invokeFunction('wiki-strip', { text: ARTICLE }, { record: false });
    assert.equal(stripped.status, 200);
    // A string return is text/plain, not JSON; only object returns are encoded.
    const plain = stripped.body;
    assert.equal(typeof plain, 'string');
    assert.match(plain, /Anarchism is a political philosophy/);
    assert.match(plain, /the example site/);
    assert.ok(!plain.includes('{{'), 'template residue survived the stored lambda');
    assert.ok(!plain.includes('<!--'), 'comment residue survived the stored lambda');

    const terms = await code.invokeFunction('wiki-terms', { text: ARTICLE }, { record: false });
    assert.equal(terms.status, 200);
    const body = JSON.parse(terms.body);
    assert.ok(body.terms.includes('anarchism'));
    assert.ok(body.terms.includes('philosophy'));
    assert.ok(body.terms.includes('example'));

    // Seeding twice must not bump versions or rewrite content.
    const db = await mongo.getDb();
    const before = await db.collection('fs_nodes').find({ path: /^\/fn\/wiki-/ }).toArray();
    await lambdas.ensureWikiLambdas();
    const after = await db.collection('fs_nodes').find({ path: /^\/fn\/wiki-/ }).toArray();
    assert.equal(before.length, 2);
    assert.deepEqual(
      after.map(node => [node.path, node.version]).sort(),
      before.map(node => [node.path, node.version]).sort(),
    );
    assert.equal(await db.collection('code_runs').countDocuments(), 0);
  } finally {
    await mongo.closeMongo().catch(() => undefined);
    await dropTestDb().catch(() => undefined);
  }
});
