/**
 * Wikitext -> prose -> search terms.
 *
 * Two single-job passes, no recursive parser and no DOM:
 *
 *   wikitext -> stripWiki   -> prose (line structure kept)
 *   prose    -> tokenizePlain -> lowercase term array
 *
 * `stripWiki` is a forward scan with a depth counter for templates, tables and
 * links. It never re-enters itself, so a 100 KB article is one pass. The
 * helpers live inside the functions that use them because the same functions
 * are serialized into stored lambdas with `fn.toString()`; nothing here may
 * depend on module scope.
 *
 * The tokenizer is deliberately lossy about punctuation (`, . ; : ! ?`) and
 * deliberately conservative about word shape: an internal apostrophe or hyphen
 * stays inside the term, everything else splits. That keeps `don't`, `co-op`
 * and `naïve` as one term each without inventing a stemming dictionary.
 */

/**
 * Pass 1: wikitext -> prose.
 *
 * Keeps the words a reader would see and drops the machinery that carries
 * them: templates (including nested ones), tables, comments, `<ref>` bodies,
 * file/category links, external URLs and HTML tags. Internal links resolve to
 * their display text; headings and list items keep their text and lose their
 * markers. Line structure survives so a later pass can derive sections.
 *
 * `options.tidy === false` skips the final whitespace pass. The indexer does
 * not store prose and its tokenizer ignores whitespace runs, so that pass is
 * pure cost there; the API keeps it.
 *
 * @param {string} input - Raw wikitext.
 * @param {{tidy?: boolean}} [options]
 * @returns {string} Prose with single spaces and at most one blank line.
 */
export function stripWiki(input, options) {
  const text = typeof input === 'string' ? input : String(input ?? '');
  if (!text) return '';

  // Kept inside the function because it is serialized with `toString()`.
  /**
   * Blank an entire element (tag and body) for elements whose content is not
   * prose. `<ref>` citations are the common case; the tags are kept in a set so
   * the scan stays a lookup instead of a chain of comparisons.
   */
  const SKIP_ELEMENTS = [
    'ref',
    'references',
    'gallery',
    'math',
    'chem',
    'score',
    'timeline',
    'mapframe',
    'maplink',
    'graph',
    'syntaxhighlight',
    'source',
    'imagemap',
    'templatedata',
    'inputbox',
    'categorytree',
    'hiero',
  ];

  const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '\u2013',
    mdash: '\u2014',
    hellip: '\u2026',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201c',
    rdquo: '\u201d',
    laquo: '\u00ab',
    raquo: '\u00bb',
    copy: '\u00a9',
    reg: '\u00ae',
    trade: '\u2122',
    deg: '\u00b0',
    times: '\u00d7',
    divide: '\u00f7',
    plusmn: '\u00b1',
    micro: '\u00b5',
    middot: '\u00b7',
    bull: '\u2022',
    dagger: '\u2020',
    sect: '\u00a7',
    para: '\u00b6',
    euro: '\u20ac',
    pound: '\u00a3',
    yen: '\u00a5',
    cent: '\u00a2',
    frac12: '\u00bd',
    frac14: '\u00bc',
    frac34: '\u00be',
    sup2: '\u00b2',
    sup3: '\u00b3',
    thinsp: ' ',
    ensp: ' ',
    emsp: ' ',
    shy: '',
    zwj: '',
    zwnj: '',
  };
  const skip = new Set(SKIP_ELEMENTS);

  function decodeEntities(value) {
    return String(value).replace(
      /&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,9});/g,
      (whole, body) => {
        if (body[0] === '#') {
          const code =
            body[1] === 'x' || body[1] === 'X'
              ? Number.parseInt(body.slice(2), 16)
              : Number.parseInt(body.slice(1), 10);
          if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
          try {
            return String.fromCodePoint(code);
          } catch {
            return ' ';
          }
        }
        const named = NAMED_ENTITIES[body.toLowerCase()];
        return named === undefined ? whole : named;
      },
    );
  }

  function cleanChunk(value) {
    if (!value) return '';
    // Only run a rule when its trigger character is present. Most chunks are
    // plain prose, and five unconditional `replace` calls per chunk were a
    // measurable share of the old cost.
    let clean = value;
    if (clean.indexOf("''") !== -1) clean = clean.replace(/'{2,}/g, '');
    if (clean.indexOf('=') !== -1 && /^={1,6}/m.test(clean)) {
      clean = clean.replace(/^={1,6}\s*(.*?)\s*={1,6}\s*$/gm, '$1');
    }
    if (/^[*#:;]/m.test(clean)) clean = clean.replace(/^[*#:;]+\s*/gm, '');
    if (clean.indexOf('----') !== -1) clean = clean.replace(/^\s*----+\s*$/gm, '\n');
    if (clean.indexOf('__') !== -1) clean = clean.replace(/__[A-Z]+__/g, ' ');
    return clean;
  }

  // Index just past the matching `}}`. Unterminated templates run to the end:
  // leaving a dangling `{{` in the prose would poison every later token.
  function matchTemplate(start) {
    let depth = 1;
    let i = start + 2;
    while (i < text.length) {
      const open = text.indexOf('{{', i);
      const close = text.indexOf('}}', i);
      if (close === -1) return text.length;
      if (open !== -1 && open < close) {
        depth += 1;
        i = open + 2;
        continue;
      }
      depth -= 1;
      i = close + 2;
      if (depth === 0) return i;
    }
    return text.length;
  }

  // Index just past the matching `|}`. Tables nest.
  function matchTable(start) {
    let depth = 1;
    let i = start + 2;
    while (i < text.length) {
      const open = text.indexOf('{|', i);
      const close = text.indexOf('|}', i);
      if (close === -1) return text.length;
      if (open !== -1 && open < close) {
        depth += 1;
        i = open + 2;
        continue;
      }
      depth -= 1;
      i = close + 2;
      if (depth === 0) return i;
    }
    return text.length;
  }

  // Index of the first `]` of the closing `]]`, or -1.
  function matchLink(start) {
    let depth = 1;
    let i = start + 2;
    while (i < text.length) {
      const open = text.indexOf('[[', i);
      const close = text.indexOf(']]', i);
      if (close === -1) return -1;
      if (open !== -1 && open < close) {
        depth += 1;
        i = open + 2;
        continue;
      }
      depth -= 1;
      if (depth === 0) return close;
      i = close + 2;
    }
    return -1;
  }

  // `{ end, name, closing, selfClosing }` for a tag starting at `start`, or
  // null when `<` was literal text and not a tag at all.
  function matchTag(start) {
    const next = text[start + 1];
    if (!next || !/[a-zA-Z/!]/.test(next)) return null;
    const close = text.indexOf('>', start);
    if (close === -1) return null;
    const body = text.slice(start + 1, close);
    if (body[0] === '!') return { end: close + 1, name: null, closing: false, selfClosing: true };
    const nameMatch = /^\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(body);
    if (!nameMatch) return { end: close + 1, name: null, closing: false, selfClosing: true };
    return {
      end: close + 1,
      name: nameMatch[1].toLowerCase(),
      closing: body[0] === '/',
      selfClosing: /\/\s*$/.test(body),
    };
  }

  // Index just past `</name>`, matched case-insensitively. `indexOf` walks
  // forward only; no regex is built per reference.
  function skipElement(tag) {
    let from = tag.end;
    while (from < text.length) {
      const close = text.indexOf('</', from);
      if (close === -1) return text.length;
      const gt = text.indexOf('>', close);
      if (gt === -1) return text.length;
      if (text.slice(close + 2, gt).trim().toLowerCase() === tag.name) return gt + 1;
      from = close + 2;
    }
    return text.length;
  }

  // `[[target|display]]` -> display, `[[target]]` -> target. File-like
  // namespaces carry no prose and are dropped whole.
  function linkBody(inner) {
    const bar = inner.indexOf('|');
    const target = (bar === -1 ? inner : inner.slice(0, bar)).trim().replace(/^:/, '');
    const display = bar === -1 ? '' : inner.slice(bar + 1);
    if (
      /^(file|image|media|category|template|wikipedia|help|portal|module|draft|special|book|timedtext):/i.test(
        target,
      )
    ) {
      return '';
    }
    if (display) {
      return display
        .replace(/\[\[[^\]]*\]\]/g, ' ')
        .replace(/\[\[|\]\]|\{\{|\}\}/g, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\|/g, ' ');
    }
    return target.split('#')[0].trim();
  }

  function tidy(value) {
    let clean = value;
    if (clean.indexOf('&') !== -1) clean = decodeEntities(clean);
    if (clean.indexOf('\r') !== -1) clean = clean.replace(/\r\n?/g, '\n');
    if (clean.indexOf('\u00a0') !== -1) clean = clean.replace(/\u00a0/g, ' ');
    clean = clean.replace(/[ \t\f\v]+/g, ' ');
    if (clean.indexOf(' \n') !== -1 || clean.indexOf('\n ') !== -1) {
      clean = clean.replace(/ *\n */g, '\n');
    }
    if (clean.indexOf('\n\n\n') !== -1) clean = clean.replace(/\n{3,}/g, '\n\n');
    return clean.trim();
  }

  // One forward scan. The previous version asked `indexOf` for seven needles
  // on every construct, so a needle that occurs only once (or never) rescanned
  // the whole document each time: O(document x constructs). On a 114 KB
  // article in qnode that was 141 ms; one regex pass is a few milliseconds.
  const marker = /<!--|\{\{|\{\||\[\[|<|&|\[/g;
  const out = [];
  let i = 0;
  let match;
  while ((match = marker.exec(text)) !== null) {
    const at = match.index;
    if (at > i) out.push(cleanChunk(text.slice(i, at)));
    const token = match[0];

    if (token === '<!--') {
      const end = text.indexOf('-->', at + 4);
      i = end === -1 ? text.length : end + 3;
    } else if (token === '{{') {
      i = matchTemplate(at);
    } else if (token === '{|') {
      i = matchTable(at);
    } else if (token === '[[') {
      const end = matchLink(at);
      if (end === -1) {
        i = text.length;
      } else {
        out.push(cleanChunk(linkBody(text.slice(at + 2, end))));
        i = end + 2;
      }
    } else if (token === '<') {
      const tag = matchTag(at);
      if (!tag) {
        out.push(' ');
        i = at + 1;
      } else if (tag.name && skip.has(tag.name) && !tag.closing && !tag.selfClosing) {
        i = skipElement(tag);
      } else {
        i = tag.end;
      }
    } else if (token === '&') {
      const end = text.indexOf(';', at + 1);
      const body = end === -1 ? '' : text.slice(at + 1, end);
      if (
        end !== -1 &&
        end - at <= 12 &&
        /^(#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,9})$/.test(body)
      ) {
        out.push(decodeEntities(text.slice(at, end + 1)));
        i = end + 1;
      } else {
        out.push('&');
        i = at + 1;
      }
    } else {
      // `[https://… label]` keeps the label; a bare URL is dropped. Anything
      // that is not an external link is literal text.
      const end = text.indexOf(']', at + 1);
      const inner = end === -1 ? '' : text.slice(at + 1, end).trim();
      if (end === -1) {
        out.push(' ');
        i = at + 1;
      } else if (/^(https?:)?\/\//i.test(inner) || /^mailto:/i.test(inner)) {
        const space = inner.search(/\s/);
        if (space !== -1) out.push(cleanChunk(inner.slice(space + 1)));
        i = end + 1;
      } else {
        out.push(' ');
        i = at + 1;
      }
    }

    // Resume after the construct (or after the skipped body). The guard keeps
    // a malformed input from ever rewinding the cursor.
    if (i <= at) i = at + 1;
    marker.lastIndex = i;
  }
  if (i < text.length) out.push(cleanChunk(text.slice(i)));

  let prose = out.join('');

  // Templates that expand to table headers leave their body rows behind as
  // literal `|-`, `| style=...` and `! header` lines. Dropping them per chunk is
  // not enough: chunks are concatenated, so a fragment rejoins the previous
  // line and escapes a line-start test. That leak pushed `align`, `right`,
  // `bgcolor` and hex colours into the term vocabulary, including the scarce
  // one-byte id band. This runs once, after the whole document is assembled.
  if (prose.indexOf('|') !== -1 || prose.indexOf('!') !== -1) {
    prose = prose
      .replace(/^.*?(?:\|\||\b(?:align|valign|bgcolor|colspan|rowspan|data-sort-value)=).*$/gm, '')
      .replace(/^[|!].*$/gm, '');
  }

  return options && options.tidy === false ? prose : tidy(prose);
}

/**
 * Pass 2: prose -> terms.
 *
 * Lowercase, NFC, then one scan for letter/digit runs that may contain an
 * internal apostrophe or hyphen. Curly apostrophes become ASCII so `Don’t`
 * and `Don't` are the same term. Returns an array, not a joined string, so the
 * next pass can work on explicit positions.
 *
 * @param {string} input - Prose from `stripWiki` or any plain text.
 * @returns {string[]}
 */
export function tokenizePlain(input) {
  const text = typeof input === 'string' ? input : String(input ?? '');
  if (!text) return [];
  // The pattern is created per call so this function survives `toString()`
  // into a stored lambda (module-level regex state would not travel).
  const pattern = /[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu;
  let normalized = text.toLowerCase();
  // The Wikipedia dumps are NFC, and `normalize` was ~2.9 ms per 45 KB article
  // even when there was nothing to compose. Only pay it for text that can
  // actually be decomposed.
  if (/[^\x00-\x7F]/.test(normalized)) normalized = normalized.normalize('NFC');
  // Curly apostrophes are normalized once for the whole text, not per token.
  if (normalized.indexOf('\u2019') !== -1) normalized = normalized.replace(/\u2019/g, "'");
  return normalized.match(pattern) ?? [];
}

/**
 * Both passes in the order the index uses them.
 *
 * `plain` is kept because sections and snippets need the prose, not only the
 * terms. The function is used directly by the worker and is serialized into
 * `/fn/wiki-terms`; it only calls functions defined above it in this module.
 *
 * @param {string|{text?: string, wikitext?: string}} input
 * @returns {{plain: string, terms: string[]}}
 */
export function wikiTerms(input, options) {
  const raw =
    typeof input === 'string'
      ? input
      : String(input?.text ?? input?.wikitext ?? input?.body ?? '');
  const plain = stripWiki(raw, options);
  return { plain, terms: tokenizePlain(plain) };
}
