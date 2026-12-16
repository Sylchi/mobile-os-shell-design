import test from './harness.mjs';
import assert from 'node:assert/strict';
import { stripWiki, tokenizePlain, wikiTerms } from '../lib/wiki-terms.js';

/**
 * A small but structurally honest article: nested templates, a named ref with
 * a nested template, a bare and a labelled external link, an image, a table,
 * headings, list items, entities, bold/italic runs and a gallery.
 */
const FIXTURE = `{{Short description|Political philosophy and movement}}
{{Use dmy dates|date=March 2021}}
'''Anarchism''' is a [[Political philosophy|political philosophy]] and [[Social movement|movement]] that is sceptical of [[authority]] and [[Hierarchy|hierarchies]].<ref name="def">{{cite book|title=Anarchism|year=1891}}</ref>
It advocates [[self-governance]] and a [[stateless society]].<ref>{{cite web|url=https://example.org|title=Example}}</ref>

== Etymology ==
The [[Etymology|word]] ''anarchism'' comes from {{lang-grc|ἀναρχία}}.<!-- hidden note -->
[[File:Anarchism symbol.svg|thumb|The circle-A symbol]]

{| class="wikitable"
|-
! Term !! Year
|-
| ''anarchie'' || 1642
|}

* [[Individualist anarchism]]
** [[Mutualism (economic theory)|Mutualism]]
See also [https://example.org the example site] and [https://example.org].
<gallery>
File:A.png
File:B.png
</gallery>
Rock &amp; Roll &mdash; 100&#37; done.`;

test('stripWiki keeps prose and drops the machinery', () => {
  const plain = stripWiki(FIXTURE);

  // Reader-visible words survive.
  assert.match(plain, /Anarchism is a political philosophy and movement/);
  assert.match(plain, /It advocates self-governance and a stateless society/);
  assert.match(plain, /Etymology/);
  assert.match(plain, /Mutualism/);
  assert.match(plain, /the example site/);
  assert.match(plain, /Rock & Roll/);

  // Markup and non-prose bodies are gone.
  for (const residue of ['{{', '}}', '[[', ']]', '<ref', '<gallery', '{|', '|}', '<!--', 'File:', '|']) {
    assert.ok(!plain.includes(residue), `plain text still contains ${JSON.stringify(residue)}: ${plain.slice(0, 400)}`);
  }
  assert.ok(!plain.includes('example.org'), 'bare URLs should not survive');
  assert.ok(!plain.includes('wikitable'), 'table markup should not survive');
  assert.ok(!plain.includes('1642'), 'table rows are dropped as a body, like the old stripper');
  assert.ok(!plain.includes('circle-A'), 'image captions are not prose');
  assert.ok(!plain.includes('ἀναρχία'), 'template parameters are dropped, not emitted as garbage');
  assert.ok(!plain.includes('hidden note'), 'comments are not prose');
});

test('stripWiki removes nested templates in one linear scan', () => {
  assert.equal(stripWiki('A {{outer|x={{inner|{{deeper}}}}}} B'), 'A B');
  assert.equal(stripWiki('A {{unclosed'), 'A');
  assert.equal(stripWiki('{{a|b}}'), '');
  // Braggart braces: `{{{param}}}` is not a template and must not swallow text.
  const triple = stripWiki('Start {{{p|value}}} end');
  assert.match(triple, /Start/);
  assert.match(triple, /end/);
});

test('stripWiki handles malformed links, tables and refs without hanging', () => {
  assert.equal(stripWiki('before [[unclosed'), 'before');
  assert.equal(stripWiki('before {| unclosed'), 'before');
  assert.equal(stripWiki('before <ref>unclosed'), 'before');
  // A stray `<` is a separator, not a word: the text survives, the symbol does not.
  assert.deepEqual(tokenizePlain(stripWiki('a < b and 3 <4')), ['a', 'b', 'and', '3', '4']);
  assert.equal(stripWiki(''), '');
  assert.equal(stripWiki(null), '');
});

test('stripWiki leaves plain prose untouched', () => {
  const plain = 'Just plain text, with punctuation.';
  assert.equal(stripWiki(plain), plain);
  assert.equal(stripWiki(stripWiki(FIXTURE)), stripWiki(FIXTURE));
});

test('stripWiki keeps word shape: apostrophes and hyphens stay inside terms', () => {
  const plain = stripWiki("'''Don't''' touch the co-op's state-of-the-art lab");
  assert.deepEqual(tokenizePlain(plain), ["don't", 'touch', 'the', "co-op's", 'state-of-the-art', 'lab']);
});

test('tokenizePlain lowercases, normalizes and keeps unicode', () => {
  assert.deepEqual(tokenizePlain('HELLO World'), ['hello', 'world']);
  assert.deepEqual(tokenizePlain('Don’t co-op naïve 東京 42'), ["don't", 'co-op', 'naïve', '東京', '42']);
  assert.deepEqual(tokenizePlain('a,b;c!d?e'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(tokenizePlain('3.5 and 1,234'), ['3', '5', 'and', '1', '234']);
  assert.deepEqual(tokenizePlain('  \n\t '), []);
  assert.deepEqual(tokenizePlain(null), []);
  assert.deepEqual(tokenizePlain(''), []);
});

test('tokens never carry markup characters', () => {
  const { terms } = wikiTerms(FIXTURE);
  assert.ok(terms.length >= 30, `expected a real token stream, got ${terms.length}`);
  for (const term of terms) {
    assert.match(term, /^[\p{L}\p{N}]/u, `term starts with punctuation: ${JSON.stringify(term)}`);
    assert.match(term, /[\p{L}\p{N}]$/u, `term ends with punctuation: ${JSON.stringify(term)}`);
    assert.ok(!/[_/\\|[\]{}<>&#;:=]/.test(term), `term carries markup: ${JSON.stringify(term)}`);
  }
  assert.ok(terms.includes('anarchism'));
  assert.ok(terms.includes('philosophy'));
  assert.ok(terms.includes('mutualism'));
  assert.ok(!terms.includes('thumb'));
});

test('the passes are deterministic and free of cross-call state', () => {
  const first = wikiTerms(FIXTURE);
  const second = wikiTerms(FIXTURE);
  assert.deepEqual(first, second);
  // A second unrelated call must not change the first result.
  tokenizePlain('something else entirely');
  assert.deepEqual(wikiTerms(FIXTURE), first);
});

test('the passes survive serialization into a stored lambda', () => {
  // Exactly what the seeding code does: the function source becomes the body
  // of a new function, with no access to this module's scope.
  const source = `
    const stripWiki = ${stripWiki.toString()};
    const tokenizePlain = ${tokenizePlain.toString()};
    return (input) => ({ plain: stripWiki(input), terms: tokenizePlain(stripWiki(input)) });
  `;
  const build = new Function(source);
  const lambda = build();
  const direct = wikiTerms(FIXTURE);
  const stored = lambda(FIXTURE);
  assert.deepEqual(stored, direct);
});

test('plain text compresses: the term stream is smaller than the prose it came from', () => {
  const { plain, terms } = wikiTerms(FIXTURE);
  const proseBytes = Buffer.byteLength(plain);
  // 3 bytes per token is the worst case the vocabulary ceiling guarantees.
  const worstCase = terms.length * 3;
  assert.ok(worstCase < proseBytes, `${terms.length} tokens * 3 bytes should fit in ${proseBytes} prose bytes`);
});
