import { std } from '../lib/quickjs.manifest.js';

import { WikiDB } from "./wiki-db.js";

/**
 * Minimal offline Wikipedia server: reads `wiki_articles` from Mongo and
 * renders wikitext to HTML. This is the visible iteration surface, not a
 * complete MediaWiki renderer.
 */

const PORT = Number((std.getenv('WIKI_PORT')) || 8099);

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function anchor(target, label) {
  const title = target.replace(/^:/, "").trim();
  const href = "/wiki/" + encodeURIComponent(title);
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}

function inline(raw) {
  let s = escapeHtml(raw);
  s = s.replace(/'''''(.*?)'''''/g, "<strong><em>$1</em></strong>");
  s = s.replace(/'''(.*?)'''/g, "<strong>$1</strong>");
  s = s.replace(/''(.*?)''/g, "<em>$1</em>");
  s = s.replace(/\[\[(?:File|Image|Category):[^\]]*\]\]/gi, "");
  s = s.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_, target, label) => anchor(target, label));
  s = s.replace(/\[\[([^\]]+)\]\]/g, (_, target) => anchor(target, target));
  s = s.replace(/\[(https?:\/\/[^\s\]]+)\s*([^\]]*)\]/g, (_, url, label) =>
    `<a href="${url}" rel="noreferrer">${label || url}</a>`
  );
  return s;
}

function preprocess(source) {
  let t = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref[^>]*\/>/gi, "")
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, "")
    .replace(/__[A-Z]+__/g, "");
  for (let i = 0; i < 12; i++) {
    const next = t.replace(/\{\{[^{}]*\}\}/g, "");
    if (next === t) break;
    t = next;
  }
  t = t.replace(/\{\|[\s\S]*?\|\}/g, "");
  return t;
}

function renderWikitext(source) {
  const lines = preprocess(source).split("\n");
  const out = [];
  let listType = null;
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${inline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }
    const heading = line.match(/^(={2,6})\s*(.+?)\s*\1$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const item = line.match(/^([*#]+)\s*(.*)$/);
    if (item) {
      flushParagraph();
      const type = item[1].startsWith("#") ? "ol" : "ul";
      if (listType && listType !== type) closeList();
      if (!listType) {
        out.push(`<${type}>`);
        listType = type;
      }
      out.push(`<li>${inline(item[2])}</li>`);
      continue;
    }
    if (/^\s*[|!{}]/.test(line)) continue;
    closeList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  closeList();
  return out.join("\n");
}

function page(title, revisionId, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — offline wiki</title>
<style>
  :root { color-scheme: light dark; }
  body { max-width: 46rem; margin: 0 auto; padding: 1.5rem 1.25rem 4rem;
         font: 18px/1.65 Georgia, "Times New Roman", serif; }
  header { border-bottom: 1px solid #8884; margin-bottom: 1.5rem; padding-bottom: .75rem; }
  header a { font-family: ui-sans-serif, system-ui, sans-serif; font-size: .85rem; text-decoration: none; }
  h1, h2, h3, h4 { font-family: ui-sans-serif, system-ui, sans-serif; line-height: 1.25; }
  a { color: #2a6df4; }
  .meta { font-family: ui-monospace, monospace; font-size: .75rem; opacity: .6; }
  ul, ol { padding-left: 1.4rem; }
  li { margin: .2rem 0; }
</style></head>
<body>
<header><a href="/">← index</a> <span class="meta">rev ${escapeHtml(revisionId ?? "?")} · offline</span></header>
<h1>${escapeHtml(title)}</h1>
<article>${body}</article>
</body></html>`;
}

const db = await WikiDB.create();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
    if (url.pathname === "/") {
      const titles = await db.articles
        .find({}, { projection: { title: 1 } })
        .sort({ title: 1 })
        .limit(500)
        .toArray();
      const items = titles
        .map((row) => `<li><a href="/wiki/${encodeURIComponent(row.title)}">${escapeHtml(row.title)}</a></li>`)
        .join("\n");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page("Index", null, `<ul>${items || "<li>(empty)</li>"}</ul>`));
      return;
    }
    if (url.pathname.startsWith("/wiki/")) {
      const title = decodeURIComponent(url.pathname.slice("/wiki/".length)).replace(/_/g, " ");
      const article = await db.articles.findOne({ title });
      if (!article) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end(`No article: ${title}\n`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page(article.title, article.revision_id, renderWikitext(article.text)));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  } catch (error) {
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end(String(error?.stack ?? error) + "\n");
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`offline wiki on http://127.0.0.1:${PORT}/`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    server.close();
    await db.close();
    std.exit(0);
  });
}
