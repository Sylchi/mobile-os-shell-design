import test, { before, after } from './harness.mjs';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';

const TEST_DB = `os_shell_test_wiki_${process.pid}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
process.env.MONGODB_DB = TEST_DB;
process.env.WIKI_INDEX_NO_MAIN = '1';

const FILLER = 'history language science river city music family building school season research century';
const ARTICLES = [
  {
    _id: 10,
    namespace: 0,
    model: 'wikitext',
    text: "'''Alpha''' is the first letter. Alpha beta gamma. Alpha beta. Alpha.",
  },
  {
    _id: 11,
    namespace: 0,
    model: 'wikitext',
    text: `Alpha appears here too, with a {{template|that is dropped}} and a [[Link|visible phrase]].\n== History ==\n${FILLER}\n${FILLER}`,
  },
  {
    _id: 12,
    namespace: 0,
    model: 'wikitext',
    text: `The naïve café in 東京 reports 42 measurements &amp; more.\n{{Infobox|x=y}}\n${FILLER}`,
  },
  {
    _id: 13,
    namespace: 0,
    model: 'wikitext',
    text: 'Delta epsilon zeta. Delta epsilon. Delta.',
  },
  {
    _id: 20,
    namespace: 1,
    model: 'wikitext',
    text: 'This is a talk page and must not be indexed.',
  },
];

let client;
let db;
let wiki;

async function dropTestDb() {
  const admin = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await admin.connect();
  await admin.db(TEST_DB).dropDatabase();
  await admin.close();
}

before(async () => {
  await dropTestDb();
  client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  db = client.db(TEST_DB);
  // Insert raw rows; the indexer and the reader share `wiki_articles`.
  await db.collection('wiki_articles').insertMany(ARTICLES.map(row => ({ ...row })));
  wiki = await import('../ingest/wiki-index.js');
  await wiki.ensureWikiIndexes(db);
});

after(async () => {
  await client?.close();
  await dropTestDb();
});

test('vocabulary ids follow frequency and keep document frequency', async () => {
  const result = await wiki.buildWikiVocabulary(db, { sample: 100, readSize: 2 });
  assert.equal(result.docs, 4, 'only namespace-0 wikitext is scanned');
  assert.ok(result.terms > 20, 'the fixture should produce a real vocabulary');

  const vocab = db.collection(wiki.VOCAB);
  const alpha = await vocab.findOne({ t: 'alpha' });
  assert.ok(alpha, 'alpha should be in the vocabulary');
  assert.equal(alpha.df, 2, 'alpha appears in two articles');
  assert.equal(alpha.n, 5, 'alpha occurs five times across the sample');

  // The most frequent term is assigned the smallest id, which is what keeps
  // the common case at one byte.
  const top = await vocab.find({}).sort({ _id: 1 }).limit(1).next();
  assert.equal(top.t, 'alpha');
  assert.equal(top._id, 1);

  const all = await vocab.find({}).toArray();
  assert.equal(new Set(all.map(row => row.t)).size, all.length, 'terms are unique');
});

test('an article round-trips from text to ids and back', async () => {
  const result = await wiki.indexWikiArticles(db, { readSize: 2 });
  assert.ok(result.docs >= 4);

  const stored = await wiki.readDocumentTerms(db, 11);
  assert.ok(stored, 'article 11 should be indexed');
  assert.ok(stored.bytes > 0);

  const vocab = await db.collection(wiki.VOCAB).find({}).toArray();
  const byId = new Map(vocab.map(row => [row._id, row.t]));
  const decoded = stored.ids.map(id => byId.get(id));

  const expected = (await import('../lib/wiki-terms.js')).wikiTerms(ARTICLES[1].text).terms;
  assert.deepEqual(decoded, expected);
  assert.equal(stored.tokens, expected.length);
});

test('markup never reaches the stream', async () => {
  const stored = await wiki.readDocumentTerms(db, 11);
  const vocab = await db.collection(wiki.VOCAB).find({}).toArray();
  const terms = stored.ids.map(id => vocab.find(row => row._id === id).t);
  for (const term of terms) {
    assert.ok(!/template|dropped|link|infobox/i.test(term), `markup leaked as ${term}`);
  }
  assert.ok(terms.includes('history'));
  assert.ok(terms.includes('visible'));
  assert.ok(terms.includes('phrase'));
});

test('non-article namespaces are skipped', async () => {
  assert.equal(await wiki.readDocumentTerms(db, 20), null);
});

test('running twice rewrites the same rows and does not advance twice', async () => {
  const before = await wiki.readWikiState(db);
  const firstDoc = await wiki.readDocumentTerms(db, 13);

  const again = await wiki.indexWikiArticles(db, {});
  const after = await wiki.readWikiState(db);
  const secondDoc = await wiki.readDocumentTerms(db, 13);

  assert.equal(again.docs, 0, 'a caught-up cursor reads nothing');
  assert.deepEqual(after, before, 'state is unchanged');
  assert.deepEqual(secondDoc, firstDoc, 'the packed stream is identical');
  assert.equal(await db.collection(wiki.DOC_TERMS).countDocuments(), 4);
});

test('ids discovered after the vocabulary scan are appended, not renumbered', async () => {
  await wiki.dropWikiIndex(db);
  await wiki.ensureWikiIndexes(db);

  // Scan one article only, so the rest of the corpus is new vocabulary.
  const vocab = await wiki.buildWikiVocabulary(db, { sample: 1, readSize: 1 });
  assert.equal(vocab.docs, 1);
  const before = await db.collection(wiki.VOCAB).find({}).toArray();
  const alphaBefore = before.find(row => row.t === 'alpha')._id;

  const indexed = await wiki.indexWikiArticles(db, {});
  assert.ok(indexed.addedTerms > 0, 'later articles introduced new terms');

  const alphaAfter = await db
    .collection(wiki.VOCAB)
    .findOne({ t: 'alpha' });
  assert.equal(alphaAfter._id, alphaBefore, 'an existing term keeps its id');

  // Every id in every stream resolves: no dangling references.
  const all = await db.collection(wiki.VOCAB).find({}).toArray();
  const known = new Set(all.map(row => row._id));
  const docs = await db.collection(wiki.DOC_TERMS).find({}).toArray();
  for (const doc of docs) {
    const decoded = (await wiki.readDocumentTerms(db, doc._id)).ids;
    for (const id of decoded) assert.ok(known.has(id), `unknown id ${id} in article ${doc._id}`);
  }
});

test('the count pass fills df/n for appended terms and is idempotent', async () => {
  await wiki.dropWikiIndex(db);
  await wiki.ensureWikiIndexes(db);

  // Only the first article is sampled, so most terms are discovered while
  // indexing and start with no counts.
  await wiki.buildWikiVocabulary(db, { sample: 1, readSize: 1 });
  const indexed = await wiki.indexWikiArticles(db, {});
  assert.ok(indexed.addedTerms > 0);

  const vocab = db.collection(wiki.VOCAB);
  const before = await vocab.findOne({ t: 'delta' });
  assert.ok(before, 'delta is appended while indexing');
  assert.equal(before.df, 0, 'appended terms start without counts');

  const first = await wiki.refreshWikiTermCounts(db);
  assert.equal(first.docs, 4, 'every indexed article is scanned');
  const delta = await vocab.findOne({ t: 'delta' });
  assert.ok(delta.df >= 1 && delta.n >= 1, 'the count pass gives delta real counts');

  const replay = await wiki.indexWikiArticles(db, {});
  assert.equal(replay.docs, 0, 'a caught-up cursor reads nothing');
  await wiki.refreshWikiTermCounts(db);
  const again = await vocab.findOne({ t: 'delta' });
  assert.deepEqual({ df: again.df, n: again.n }, { df: delta.df, n: delta.n }, 'counts are stable on replay');
});

test('the packed streams are smaller than the prose they encode', async () => {
  const stats = await wiki.wikiIndexStats(db);
  assert.equal(stats.stats.docs, 4);
  assert.ok(stats.stats.tokens > 50);
  assert.ok(stats.stats.packedBytes < stats.stats.plainBytes, 'ids should beat prose');
  assert.ok(stats.compression > 1.5, `expected a real compression ratio, got ${stats.compression}`);
  assert.ok(stats.bytesPerToken <= 3, 'no token pays more than three bytes');
});

test('the cursor only moves after a batch is durable', async () => {
  await wiki.dropWikiIndex(db);
  await wiki.ensureWikiIndexes(db);
  await wiki.buildWikiVocabulary(db, { sample: 100, readSize: 2 });

  const first = await wiki.indexWikiArticles(db, { limit: 2, readSize: 2 });
  assert.equal(first.docs, 2);
  assert.equal(first.cursor, 11, 'cursor sits on the last written article');

  const second = await wiki.indexWikiArticles(db, { limit: 10, readSize: 2 });
  assert.equal(second.docs, 2, 'only the remaining articles are read');
  assert.equal((await wiki.readWikiState(db)).stats.docs, 4);
});
