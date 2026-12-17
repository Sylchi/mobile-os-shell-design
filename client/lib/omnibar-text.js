/**
 * Pure text helpers for the omnibar.
 *
 * Kept free of DOM/Lit imports so suggestion ranking, highlight spans and the
 * lightweight markdown blocks can be tested in Node and reused elsewhere.
 */

const WORD_START = /[^\p{L}\p{N}]/u;
const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+)/g;
const FENCE = /^\s*(?:```|~~~)(.*)$/;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;

/**
 * Score how well `query` matches `text`.
 *
 * Exact > prefix > word-start > substring, with an ordered-subsequence
 * fallback so typos like "settngs" still find Settings. Returns -1 for no
 * match; 0 when the query is empty.
 */
export function scoreMatch(text, query) {
  const hay = String(text ?? '').toLowerCase();
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return 0;
  if (!hay) return -1;
  if (hay === needle) return 1000;
  if (hay.startsWith(needle)) return 880 - Math.min(80, hay.length - needle.length);
  const index = hay.indexOf(needle);
  if (index >= 0) {
    const boundary = index > 0 && WORD_START.test(hay[index - 1]);
    return (boundary ? 720 : 540) - Math.min(140, index * 2);
  }
  if (needle.length < 3) return -1;

  // Typo tolerance: query characters in order, penalising gaps and late starts.
  let cursor = 0;
  let first = -1;
  let previous = -1;
  let gaps = 0;
  for (const char of needle) {
    if (char === ' ') continue;
    const at = hay.indexOf(char, cursor);
    if (at < 0) return -1;
    if (first < 0) first = at;
    if (previous >= 0) gaps += at - previous - 1;
    previous = at;
    cursor = at + 1;
  }
  return Math.max(40, 300 - gaps * 6 - first * 3 - Math.abs(hay.length - needle.length));
}

/**
 * Split `text` into plain and matched spans for highlighting. If the whole
 * query does not occur in the text, individual query words are highlighted.
 */
export function highlightParts(text, term) {
  const value = String(text ?? '');
  const query = String(term ?? '').trim();
  if (!query) return [{ text: value, hit: false }];
  const lower = value.toLowerCase();
  const ranges = [];
  const full = query.toLowerCase();
  const whole = lower.indexOf(full);
  if (whole >= 0) {
    ranges.push([whole, whole + full.length]);
  } else {
    for (const word of full.split(/\s+/)) {
      if (word.length < 2) continue;
      let from = 0;
      while (from <= lower.length) {
        const at = lower.indexOf(word, from);
        if (at < 0) break;
        ranges.push([at, at + word.length]);
        from = at + word.length;
      }
    }
  }
  if (!ranges.length) return [{ text: value, hit: false }];

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  const parts = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push({ text: value.slice(cursor, start), hit: false });
    parts.push({ text: value.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < value.length) parts.push({ text: value.slice(cursor), hit: false });
  return parts;
}

function trimLink(text) {
  let value = text;
  let trail = '';
  while (/[.,;:!?]$/.test(value)) {
    trail = value.slice(-1) + trail;
    value = value.slice(0, -1);
  }
  return { value, trail };
}

/**
 * Split a line into inline markdown pieces: `code`, **bold**, [label](url)
 * and bare https URLs. Everything is returned as plain data; the caller
 * renders it with Lit so no HTML string is ever interpolated.
 */
export function inlineParts(text) {
  const value = String(text ?? '');
  const parts = [];
  let cursor = 0;
  INLINE_PATTERN.lastIndex = 0;
  let match;
  const pushText = chunk => {
    if (chunk) parts.push({ type: 'text', text: chunk });
  };
  while ((match = INLINE_PATTERN.exec(value))) {
    const token = match[0];
    pushText(value.slice(cursor, match.index));
    cursor = match.index + token.length;
    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push({ type: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push({ type: 'bold', text: token.slice(2, -2) });
    } else {
      const link = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (link) {
        parts.push({ type: 'link', text: link[1], href: link[2] });
      } else {
        const { value: href, trail } = trimLink(token);
        parts.push({ type: 'link', text: href, href });
        pushText(trail);
      }
    }
  }
  pushText(value.slice(cursor));
  return parts;
}

/**
 * Parse assistant text into paragraph/list/heading/fenced-code blocks.
 * Small on purpose: enough structure for readable replies without a markdown
 * dependency, and tolerant of an unclosed fence while streaming.
 */
export function parseBlocks(text) {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const blocks = [];
  let paragraph = [];
  let list = null;
  let fence = null;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push({ type: 'para', text: paragraph.join('\n') });
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push({ type: 'list', items: list });
    list = null;
  };

  for (const line of lines) {
    if (fence) {
      if (/^\s*(?:```|~~~)\s*$/.test(line)) {
        blocks.push({ type: 'code', lang: fence.lang, text: fence.lines.join('\n') });
        fence = null;
      } else {
        fence.lines.push(line);
      }
      continue;
    }
    const open = line.match(FENCE);
    if (open) {
      flushParagraph();
      flushList();
      fence = { lang: open[1].trim().slice(0, 24), lines: [] };
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    const bullet = line.match(BULLET);
    if (bullet) {
      flushParagraph();
      if (!list) list = [];
      list.push(bullet[1]);
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: 'heading', text: heading[1] });
      continue;
    }
    flushList();
    paragraph.push(line);
  }
  if (fence) blocks.push({ type: 'code', lang: fence.lang, text: fence.lines.join('\n') });
  flushParagraph();
  flushList();
  return blocks;
}

/** Flatten a reply (text + bullets) into the markdown source we persist/copy. */
export function replyText(message) {
  let text = String(message?.text ?? '').trim();
  if (!text && Array.isArray(message?.timeline)) {
    text = message.timeline
      .filter(entry => entry?.kind === 'text')
      .map(entry => String(entry.text ?? '').trim())
      .filter(Boolean)
      .join('\n\n');
  }
  const bullets = Array.isArray(message?.bullets) ? message.bullets.filter(Boolean) : [];
  const parts = [];
  if (text) parts.push(text);
  if (bullets.length) parts.push(bullets.map(item => `- ${item}`).join('\n'));
  return parts.join('\n\n').trim();
}
