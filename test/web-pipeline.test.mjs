import test from './harness.mjs';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import * as web from '../lib/web-lambdas.js';

const TEST_DB = `os_shell_test_web_${process.pid}_${Date.now()}`;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
// Only the stored-lambda test below touches Mongo, and only under the msr
// runtime (Node cannot import the qjs-backed filesystem layer).
const IS_MSR = Boolean(process.versions.qnode);

async function dropTestDb() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await client.connect();
  await client.db(TEST_DB).dropDatabase();
  await client.close();
}

const PAGE = [
  '<!doctype html><html><head>',
  '<base href="/ignored/">',
  '<meta charset="iso-8859-1">',
  '<meta http-equiv="Content-Security-Policy" content="frame-ancestors \'none\'">',
  '<meta http-equiv="refresh" content="0;url=/elsewhere">',
  '<title>Tom &amp; Jerry</title>',
  '<link rel="stylesheet" href="a.css">',
  '<link rel="stylesheet" href="a.css">',
  '<link rel="icon" href="data:image/png;base64,AA">',
  '<style>.a { background: url(bg.png) }</style>',
  '</head><body>',
  '<img src="a.png" srcset="a-2x.png 2x, a-3x.png 3x">',
  '<a href="javascript:void(0)">no</a>',
  '<a href="/next">next</a>',
  '<script>if (a < b && c > d) { render(); }</script>',
  '<!-- keep -->',
  '<p>one',
  '</body></html>',
].join('\n');

test('tokenizing is a flat single scan, not a recursive tree walk', async () => {
  const { tokens, bytes } = await web.tokenizeHtml({ html: PAGE });
  assert.equal(bytes, PAGE.length);

  const scriptStart = tokens.findIndex(token => token.type === 'open' && token.tag === 'script');
  const scriptText = tokens[scriptStart + 1];
  assert.equal(scriptText.type, 'text');
  assert.equal(scriptText.raw, 'if (a < b && c > d) { render(); }');
  // The `<` inside the script body must not become a tag.
  assert.equal(tokens.filter(token => token.type === 'open' && token.tag === 'b').length, 0);

  const img = tokens.find(token => token.type === 'open' && token.tag === 'img');
  assert.equal(img.attrs.src, 'a.png');
  assert.equal(img.attrs.srcset, 'a-2x.png 2x, a-3x.png 3x');

  const titleText = tokens.find(
    token => token.type === 'text' && tokens[token.parent]?.tag === 'title',
  );
  assert.equal(titleText.text, 'Tom & Jerry');

  const comment = tokens.find(token => token.type === 'comment');
  assert.equal(comment.raw, '<!-- keep -->');

  // An unclosed `<p>` is reported where it occurred; this pass does not repair it.
  const paragraph = tokens.find(token => token.type === 'open' && token.tag === 'p');
  assert.equal(paragraph.depth > 0, true);
  assert.equal(tokens.some(token => token.type === 'close' && token.tag === 'p'), false);
});

test('selecting narrows tokens to absolute, deduped resource candidates', async () => {
  const { tokens } = await web.tokenizeHtml({ html: PAGE });
  const { resources, counts } = await web.selectResources({
    tokens,
    base: 'https://example.com/dir/page.html',
  });

  assert.deepEqual(resources.stylesheets, ['https://example.com/dir/a.css']);
  assert.deepEqual(resources.images, [
    'https://example.com/dir/a.png',
    'https://example.com/dir/a-2x.png',
    'https://example.com/dir/a-3x.png',
  ]);
  assert.deepEqual(resources.links, ['https://example.com/next']);
  assert.deepEqual(resources.styles, ['.a { background: url(bg.png) }']);
  assert.equal(counts.stylesheets, 1);
  assert.equal(resources.forms.length, 0);
});

test('rewriting is one pass that keeps shell framing policy in charge', async () => {
  const { tokens } = await web.tokenizeHtml({ html: PAGE });
  const { html, base, viewport } = await web.rewriteHtml({
    tokens,
    base: 'https://example.com/dir/page.html',
  });

  assert.equal(base, 'https://example.com/dir/page.html');
  assert.equal(viewport, true);
  assert.match(html, /<base href="https:\/\/example\.com\/dir\/page\.html">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.doesNotMatch(html, /iso-8859-1/);
  assert.doesNotMatch(html, /Content-Security-Policy/i);
  assert.doesNotMatch(html, /http-equiv="refresh"/i);
  assert.doesNotMatch(html, /<base href="\/ignored\/">/);
  // The tokenizer's output is preserved verbatim, including the script body.
  assert.match(html, /if \(a < b && c > d\) \{ render\(\); \}/);
  assert.equal((html.match(/name="viewport"/g) ?? []).length, 1);
});

test('the passes survive serialization into stored lambdas and compose by path', { skip: !IS_MSR }, async () => {
  process.env.MONGODB_DB = TEST_DB;
  await dropTestDb();
  const mongo = await import('../lib/mongo.server.js');
  const code = await import('../lib/code.server.js');
  try {
    await web.ensureWebLambdas();

    const tokenized = await code.invokeFunction('web-tokenize', { html: PAGE }, { record: false });
    assert.equal(tokenized.status, 200);
    assert.equal(JSON.parse(tokenized.body).tokens.length > 0, true);

    // Passing `html` instead of tokens forces the pass to compose with the
    // tokenizer through call(), exactly as an HTTP caller would.
    const selected = await code.invokeFunction(
      'web-select',
      { html: PAGE, base: 'https://example.com/dir/page.html' },
      { record: false },
    );
    assert.equal(selected.status, 200);
    const resources = JSON.parse(selected.body).resources;
    assert.deepEqual(resources.stylesheets, ['https://example.com/dir/a.css']);
    assert.equal(selected.steps, 2);

    // Seeding is idempotent and leaves the stored source untouched.
    const db = await mongo.getDb();
    const before = await db.collection('fs_nodes').find({ path: /^\/fn\/web-/ }).toArray();
    await web.ensureWebLambdas();
    const after = await db.collection('fs_nodes').find({ path: /^\/fn\/web-/ }).toArray();
    assert.deepEqual(
      after.map(node => [node.path, node.version]).sort(),
      before.map(node => [node.path, node.version]).sort(),
    );
    assert.deepEqual(
      after.map(node => node.props?.seededHash).sort(),
      before.map(node => node.props?.seededHash).sort(),
    );

    // Page loads are not attempts: `record: false` writes no run history.
    assert.equal(await db.collection('code_runs').countDocuments(), 0);
  } finally {
    await mongo.closeMongo().catch(() => undefined);
    await dropTestDb().catch(() => undefined);
  }
});
