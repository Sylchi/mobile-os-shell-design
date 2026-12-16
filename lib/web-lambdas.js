/**
 * Pure web-pipeline passes.
 *
 * These are not a parser. There is no recursive descent, no DOM tree and no
 * recursive walk. A document becomes a flat token list; every later pass scans
 * that list once, keeps the candidates it understands and drops the rest. The
 * shape is a forward chain of small filters:
 *
 *   html   -> web-tokenize  -> flat tokens
 *   tokens -> web-select    -> resource candidates (absolute, deduped)
 *   tokens -> web-rewrite   -> transformed html
 *
 * Each function is self-contained so it can be stored in Mongo as a lambda and
 * invoked by path (`/api/fn/web-tokenize`, …) without importing this file. The
 * same functions are exported for unit tests; the proxy calls the stored
 * `web-rewrite` lambda so an edit in the shell takes effect on the next page.
 * A lambda may call the next pass with `call('/fn/web-tokenize', …)`; nothing
 * writes files and nothing is spawned.
 */
import { seedLambda } from './lambda-seed.js';

/**
 * Pass 1: bytes-as-text -> flat tokens.
 *
 * Token shape:
 *   { type: 'open'|'close'|'text'|'comment'|'doctype', tag?, attrs?, raw,
 *     parent, depth, start, end }
 *
 * `parent` is the index of the enclosing open token, not an object reference.
 * A script/style body is one text token, not markup. Unclosed tags are left
 * where they are: this pass reports structure, it does not repair it.
 */
export async function tokenizeHtml(request = {}) {
  // These live inside the function on purpose: this function is also
  // serialized into a stored lambda, where module scope does not exist.
  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);
  const RAW_TAGS = new Set(['script', 'style', 'textarea', 'title']);
  const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
    copy: '\u00a9',
    reg: '\u00ae',
    hellip: '\u2026',
    mdash: '\u2014',
    ndash: '\u2013',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201c',
    rdquo: '\u201d',
  };
  const html = String(request.html ?? '');
  const tokens = [];
  const stack = [];

  const decode = value =>
    String(value).replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (whole, body) => {
      const lower = body.toLowerCase();
      if (lower.startsWith('#')) {
        const code =
          lower[1] === 'x' ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
        if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return whole;
          }
        }
        return whole;
      }
      return NAMED_ENTITIES[lower] ?? whole;
    });

  const push = (type, extra) => {
    const parent = stack.length ? stack[stack.length - 1] : -1;
    const token = { type, ...extra, parent, depth: stack.length };
    tokens.push(token);
    return tokens.length - 1;
  };

  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt < 0) {
      const raw = html.slice(index);
      if (raw) push('text', { raw, text: decode(raw), start: index, end: html.length });
      break;
    }
    if (lt > index) {
      const raw = html.slice(index, lt);
      push('text', { raw, text: decode(raw), start: index, end: lt });
    }

    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      const end = close < 0 ? html.length : close + 3;
      push('comment', { raw: html.slice(lt, end), start: lt, end });
      index = end;
      continue;
    }

    if (html.startsWith('<![CDATA[', lt)) {
      const close = html.indexOf(']]>', lt + 9);
      const end = close < 0 ? html.length : close + 3;
      const raw = html.slice(lt + 9, close < 0 ? html.length : close);
      push('text', { raw, text: decode(raw), start: lt, end });
      index = end;
      continue;
    }

    if (html.startsWith('<!', lt)) {
      const close = html.indexOf('>', lt + 2);
      const end = close < 0 ? html.length : close + 1;
      push('doctype', { raw: html.slice(lt, end), start: lt, end });
      index = end;
      continue;
    }

    let cursor = lt + 1;
    const closing = html[cursor] === '/';
    if (closing) cursor += 1;
    const nameStart = cursor;
    while (cursor < html.length && !/[\s/>]/.test(html[cursor])) cursor += 1;
    const tag = html.slice(nameStart, cursor).toLowerCase();
    if (!tag) {
      push('text', { raw: '<', text: '<', start: lt, end: lt + 1 });
      index = lt + 1;
      continue;
    }

    let quote = '';
    let end = cursor;
    for (; end < html.length; end += 1) {
      const ch = html[end];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
    }
    if (end >= html.length) {
      const raw = html.slice(lt);
      push('text', { raw, text: decode(raw), start: lt, end: html.length });
      break;
    }

    const raw = html.slice(lt, end + 1);
    const inner = html.slice(cursor, end);
    const selfClosing = /\/\s*$/.test(inner);
    const attrs = {};
    const attrPattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
    let match;
    while ((match = attrPattern.exec(inner))) {
      const key = match[1].toLowerCase();
      if (!(key in attrs)) attrs[key] = decode(match[2] ?? match[3] ?? match[4] ?? '');
    }

    index = end + 1;

    if (closing) {
      let found = -1;
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (tokens[stack[s]].tag === tag) {
          found = s;
          break;
        }
      }
      if (found >= 0) stack.length = found;
      push('close', { tag, raw, start: lt, end: index });
      continue;
    }

    push('open', { tag, attrs, raw, start: lt, end: index, selfClosing });
    if (VOID_TAGS.has(tag) || selfClosing) continue;

    const tokenIndex = tokens.length - 1;
    stack.push(tokenIndex);

    if (RAW_TAGS.has(tag)) {
      const rest = html.slice(index);
      const close = new RegExp(`</${tag}\\s*>`, 'i').exec(rest);
      if (!close) {
        if (rest) push('text', { raw: rest, text: rest, start: index, end: html.length });
        if (stack[stack.length - 1] === tokenIndex) stack.pop();
        index = html.length;
        continue;
      }
      const textRaw = rest.slice(0, close.index);
      if (textRaw) {
        const text = tag === 'script' || tag === 'style' ? textRaw : decode(textRaw);
        push('text', { raw: textRaw, text, start: index, end: index + textRaw.length });
      }
      const closeStart = index + close.index;
      const closeEnd = closeStart + close[0].length;
      if (stack[stack.length - 1] === tokenIndex) stack.pop();
      push('close', { tag, raw: html.slice(closeStart, closeEnd), start: closeStart, end: closeEnd });
      index = closeEnd;
    }
  }

  return { tokens, bytes: html.length, open: stack.length };
}

/**
 * Pass 2: flat tokens -> resource candidates.
 *
 * This is the narrowing step. It ignores text, comments and every element that
 * is not a known resource carrier, resolves what is left against `base`, drops
 * non-http schemes, and dedupes. The result is a small set the loader can
 * schedule; anything not in it is not fetched.
 */
export async function selectResources(request = {}, call) {
  let tokens = Array.isArray(request.tokens) ? request.tokens : null;
  if (!tokens) {
    if (typeof call !== 'function') throw new Error('tokens or call() is required');
    const response = await call('/fn/web-tokenize', { html: request.html ?? '' });
    tokens = JSON.parse(response.body).tokens;
  }

  const base = String(request.base || '');
  const out = {
    stylesheets: [],
    scripts: [],
    images: [],
    media: [],
    frames: [],
    links: [],
    forms: [],
    styles: [],
  };
  const seen = Object.fromEntries(Object.keys(out).map(key => [key, new Set()]));

  const resolve = value => {
    const raw = String(value ?? '').trim();
    if (!raw || /^(data|blob|javascript|mailto|tel):/i.test(raw)) return null;
    try {
      const url = new URL(raw, base || undefined);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
    } catch {
      return null;
    }
  };
  const add = (key, value) => {
    const url = resolve(value);
    if (url && !seen[key].has(url)) {
      seen[key].add(url);
      out[key].push(url);
    }
  };
  const addSrcset = value => {
    for (const part of String(value ?? '').split(',')) {
      const candidate = part.trim().split(/\s+/)[0];
      if (candidate) add('images', candidate);
    }
  };

  for (const token of tokens) {
    if (token.type === 'text') {
      if (token.parent >= 0 && tokens[token.parent]?.tag === 'style' && token.raw.trim()) {
        out.styles.push(token.raw);
      }
      continue;
    }
    if (token.type !== 'open') continue;

    const { tag, attrs } = token;
    if (tag === 'link') {
      const rel = String(attrs.rel ?? '').toLowerCase();
      if (/\bstylesheet\b/.test(rel)) add('stylesheets', attrs.href);
      else if (/\b(icon|apple-touch-icon|mask-icon)\b/.test(rel)) add('images', attrs.href);
      else if (/\b(preload|prefetch|modulepreload)\b/.test(rel)) add('media', attrs.href);
    } else if (tag === 'script') {
      add('scripts', attrs.src);
    } else if (tag === 'img') {
      add('images', attrs.src);
      addSrcset(attrs.srcset);
    } else if (tag === 'source') {
      add('media', attrs.src);
      addSrcset(attrs.srcset);
    } else if (tag === 'video' || tag === 'audio' || tag === 'track') {
      add('media', attrs.src);
    } else if (tag === 'iframe' || tag === 'frame') {
      add('frames', attrs.src);
    } else if (tag === 'a') {
      add('links', attrs.href);
    } else if (tag === 'form') {
      add('forms', attrs.action);
    } else if (tag === 'object') {
      add('media', attrs.data);
    } else if (tag === 'embed') {
      add('media', attrs.src);
    }
  }

  return {
    resources: out,
    counts: Object.fromEntries(
      Object.entries(out).map(([key, value]) => [key, value.length]),
    ),
  };
}

/**
 * Pass 3: flat tokens -> transformed html.
 *
 * Same decisions the old regex rewriter made, but made once per token instead
 * of with a chain of global replaces: drop `<base>`, drop CSP and refresh
 * metas, normalize charset to UTF-8, inject one base and one viewport. The
 * bridge script is shell policy, not a document transform, so the proxy adds
 * it after this pass.
 */
export async function rewriteHtml(request = {}, call) {
  let tokens = Array.isArray(request.tokens) ? request.tokens : null;
  if (!tokens) {
    if (typeof call !== 'function') throw new Error('tokens or call() is required');
    const response = await call('/fn/web-tokenize', { html: request.html ?? '' });
    tokens = JSON.parse(response.body).tokens;
  }

  const base = String(request.base || '');
  const escapeAttr = value =>
    String(value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const chunks = [];
  let head = false;
  let baseDone = false;
  let viewport = false;
  const baseTag = base ? `<base href="${escapeAttr(base)}">` : '';
  const viewportTag = '<meta name="viewport" content="width=device-width, initial-scale=1">';

  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'comment' || token.type === 'doctype') {
      chunks.push(token.raw);
      continue;
    }
    if (token.type === 'close') {
      if (token.tag === 'head' && !viewport) {
        chunks.push(viewportTag);
        viewport = true;
      }
      chunks.push(token.raw);
      continue;
    }
    if (token.type !== 'open') continue;

    if (token.tag === 'base') continue;
    if (token.tag === 'meta') {
      const httpEquiv = String(token.attrs['http-equiv'] ?? '').toLowerCase();
      if (
        httpEquiv === 'content-security-policy' ||
        httpEquiv === 'content-security-policy-report-only' ||
        httpEquiv === 'refresh'
      ) {
        continue;
      }
      if ('charset' in token.attrs) {
        chunks.push('<meta charset="utf-8">');
        continue;
      }
      if (String(token.attrs.name ?? '').toLowerCase() === 'viewport') viewport = true;
    }

    chunks.push(token.raw);
    if (token.tag === 'head') {
      head = true;
      if (baseTag && !baseDone) {
        chunks.push(baseTag);
        baseDone = true;
      }
    }
  }

  let html = chunks.join('');
  if (baseTag && !baseDone) html = `${baseTag}\n${html}`;
  if (!viewport) {
    html = /<\/head\s*>/i.test(html)
      ? html.replace(/<\/head\s*>/i, `${viewportTag}\n</head>`)
      : `${viewportTag}\n${html}`;
  }
  return { html, base: base || null, head, viewport };
}

/* ------------------------------------------------------------------- seeding */

const PASSES = {
  'web-tokenize': tokenizeHtml,
  'web-select': selectResources,
  'web-rewrite': rewriteHtml,
};

function sourceFor(fn) {
  return `export default {
  async fetch(request) {
    let input = request || {};
    if (typeof input.body === 'string' && input.body.trim()) {
      try {
        const parsed = JSON.parse(input.body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          input = { ...input, ...parsed };
        }
      } catch {}
    }
    return await (${fn.toString()})(input, call);
  },
};
`;
}

let ready;

/**
 * Install the passes the first time they are needed.
 *
 * Only an untouched seed is upgraded. If the shell user edited a pass, its
 * content no longer matches `props.seededHash`, so the edit wins and the seed
 * leaves it alone.
 */
export function ensureWebLambdas() {
  if (!ready) {
    ready = seed().catch(error => {
      ready = undefined;
      throw error;
    });
  }
  return ready;
}

async function seed() {
  for (const [name, fn] of Object.entries(PASSES)) {
    await seedLambda(name, sourceFor(fn));
  }
}
