import test from './harness.mjs';
import assert from 'node:assert/strict';
import { classifyTerm, SETS } from '../lib/wiki-sets.js';
import { typeTransitions, deriveRules, pruneStats } from '../lib/wiki-invariants.js';

test('fixed sets classify years, numbers and closed vocabularies', () => {
  assert.equal(classifyTerm('1987'), 'year');
  assert.equal(classifyTerm('2024'), 'year');
  assert.equal(classifyTerm('999'), 'number');
  assert.equal(classifyTerm('1987a'), 'word');
  assert.equal(classifyTerm('france'), 'country');
  assert.equal(classifyTerm('turquoise'), 'color');
  assert.equal(classifyTerm('uranium'), 'element');
  assert.equal(classifyTerm('september'), 'month');
  assert.equal(classifyTerm('philosophy'), 'word');
  // sets are closed and duplicate-free
  for (const [name, values] of Object.entries(SETS)) {
    assert.equal(new Set(values).size, values.length, `${name} has duplicates`);
  }
  assert.equal(SETS.country.length > 150, true);
  // 118 elements plus the aluminium/aluminum, caesium/cesium, sulfur/sulphur aliases
  assert.equal(SETS.element.length >= 118, true);
});

test('transitions count the type that follows each anchor', () => {
  const streams = [
    ['born', 'in', '1987', 'in', 'france'],
    ['born', 'in', '2001', 'in', 'japan'],
    ['born', 'in', '1974', 'in', 'canada'],
  ];
  const transitions = typeTransitions(streams);
  const born = transitions.get('born');
  assert.equal(born.total, 3);
  assert.equal(born.types.get('word'), 3); // 'in'
  const inEntry = transitions.get('in');
  // the last 'in' is followed by a country, earlier ones by a year
  assert.equal(inEntry.total, 6);
  assert.equal(inEntry.types.get('year'), 3);
  assert.equal(inEntry.types.get('country'), 3);
});

test('rules keep only anchors whose type is near-deterministic', () => {
  const streams = [];
  // 'in' is followed by a year every time: a real constraint
  for (let i = 0; i < 40; i += 1) streams.push(['born', 'in', String(1900 + i)]);
  // 'paris' is followed by ordinary words: no rule, because "a word" is the baseline
  for (let i = 0; i < 40; i += 1) streams.push(['paris', 'is', 'the', 'capital']);
  const rules = deriveRules(typeTransitions(streams), { minCount: 20, minPrecision: 0.8, minLift: 2 });
  const afterIn = rules.find(rule => rule.anchor === 'in');
  assert.ok(afterIn, 'the year constraint should survive');
  assert.equal(afterIn.type, 'year');
  assert.equal(afterIn.precision, 1);
  assert.equal(afterIn.branch, 40);          // 40 distinct years survived
  // 'born' is followed by 'in', which is the corpus baseline type, not a rule
  assert.equal(rules.some(rule => rule.anchor === 'born'), false);

  // The year baseline is 40 of 240 tokens (lift 5), so a lift bar above that
  // rejects the rule even at perfect precision: it is the *lift* that encodes
  // "this constrains something", not the precision alone.
  const strict = deriveRules(typeTransitions(streams), { minCount: 20, minPrecision: 0.99, minLift: 10 });
  assert.deepEqual(strict.map(rule => rule.anchor), []);
});

test('pruneStats reports the surviving candidate set, not the vocabulary', () => {
  const rules = Array.from({ length: 20 }, (_, i) => ({ anchor: 'a' + i, branch: 10, count: 100 }));
  const stats = pruneStats(rules, 85000);
  assert.equal(stats.rules, 20);
  assert.equal(stats.medianBranch, 10);
  assert.equal(stats.reduction, 8500);
});

test('the classifier and rule builder are deterministic', () => {
  const streams = [['born', 'in', '1987'], ['born', 'in', '1999']];
  const a = deriveRules(typeTransitions(streams), { minCount: 1, minPrecision: 0.5, minLift: 1 });
  const b = deriveRules(typeTransitions(streams), { minCount: 1, minPrecision: 0.5, minLift: 1 });
  assert.deepEqual(a, b);
});

test('the invariant worker stores rules and is idempotent', async () => {
  const { MongoClient } = await import('mongodb');
  const DB = `os_shell_test_wiki_invariants_${process.pid}`;
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  try {
    await client.db(DB).dropDatabase();
    const articles = client.db(DB).collection('wiki_articles');
    const docs = [];
    for (let i = 0; i < 60; i += 1) {
      docs.push({ _id: i + 1, namespace: 0, model: 'wikitext', text: 'The event was on March 5. It happened in March 1990.' });
    }
    await articles.insertMany(docs);
    process.env.MONGODB_DB = DB;
    const worker = await import('../ingest/wiki-invariants.js');
    const first = await worker.buildWikiInvariants({ limit: 100, batchSize: 25, minCount: 20 });
    assert.equal(first.docs, 60);

    const rules = await client.db(DB).collection('wiki_invariants').find({}).toArray();
    const onMarch = rules.find(rule => rule._id === 'on march');
    assert.ok(onMarch, 'on march -> day should be learned');
    assert.equal(onMarch.type, 'number');
    assert.equal(onMarch.precision, 1);
    // The same month, a different anchor: "in march" is followed by a year.
    // That is the point of phrase anchors -- "march" alone constrains nothing.
    const inMarch = rules.find(rule => rule._id === 'in march');
    assert.ok(inMarch, 'in march -> year should be learned');
    assert.equal(inMarch.type, 'year');
    assert.equal(rules.some(rule => rule._id === 'march'), false);

    const before = await client.db(DB).collection('wiki_invariants').countDocuments();
    await worker.buildWikiInvariants({ limit: 100, batchSize: 25, minCount: 20 });
    const after = await client.db(DB).collection('wiki_invariants').countDocuments();
    assert.equal(after, before, 're-running must rewrite rules, not duplicate them');
    const state = await client.db(DB).collection('ingest_state').findOne({ _id: 'wiki.invariants' });
    assert.equal(state.width, 2);

    const stats = await worker.wikiInvariantStats(client.db(DB));
    assert.equal(stats.stored, before);
  } finally {
    await client.db(DB).dropDatabase().catch(() => undefined);
    await client.close();
  }
});
