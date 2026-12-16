// Build the browser-only deployment of the shell.
//
// There is no bundler: the hand-written ESM graph under `public/` and
// `client/` is copied verbatim, and the HTML entry point gets the static-mode
// meta tag that makes `runtime.js` keep every request in the browser
// (IndexedDB, in-process event bus, direct CDP/WebSocket).
//
// Usage:
//   node scripts/build-static.mjs [outDir]
//   STATIC_OUT_DIR=site node scripts/build-static.mjs
//
// Optional environment:
//   ORBIT_RELAY_URL=wss://relay.example  injects <meta name="orbit-relay-url">
//   ORBIT_CDP_URL=https://cdp.example    injects <meta name="orbit-cdp-url">
//   ORBIT_HOST_URL=https://localhost:8443 injects <meta name="orbit-host-url">
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(root, process.argv[2] || process.env.STATIC_OUT_DIR || 'dist');
const publicDir = path.join(root, 'public');
const clientDir = path.join(root, 'client');
const iconsDir = path.join(root, 'ingest', 'icons');
// Must match `SHELL_ICONS` in server/routes/icons.mjs.
const SHELL_ICONS = ['terminal'];

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Build the pinned icon sprite at the site root, matching `/api/icons.svg`. */
async function writeIconSprite() {
  const catalog = JSON.parse(await readFile(path.join(iconsDir, 'tabler-catalog.json'), 'utf8'));
  const pinned = new Set(JSON.parse(await readFile(path.join(iconsDir, 'pinned.json'), 'utf8')));
  const wanted = new Set([...pinned, ...SHELL_ICONS]);
  const symbols = catalog.icons
    .map(icon => {
      const id = icon.v === 'filled' ? `${icon.n}-filled` : icon.n;
      if (!wanted.has(id)) return null;
      const attrs = { fill: icon.fill, stroke: icon.stroke };
      if (icon.sw != null) attrs['stroke-width'] = String(icon.sw);
      if (icon.sl != null) attrs['stroke-linecap'] = icon.sl;
      if (icon.sj != null) attrs['stroke-linejoin'] = icon.sj;
      const attrText = Object.entries(attrs)
        .filter(([name, value]) => /^[a-zA-Z:-]+$/.test(name) && value != null)
        .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
        .join('');
      return `<!-- tabler:${escapeAttr(id)} --><symbol id="${id}" viewBox="0 0 24 24"${attrText}>${icon.b ?? ''}</symbol>`;
    })
    .filter(Boolean)
    .sort();
  if (!symbols.length) throw new Error('The Tabler icon catalog did not contain any pinned icons');
  const sprite = `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join('\n')}\n</svg>\n`;
  await writeFile(path.join(outDir, 'icons.svg'), sprite);
  return symbols.length;
}

async function countFiles(dir) {
  let count = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) count += await countFiles(path.join(dir, entry.name));
    else count += 1;
  }
  return count;
}

if (outDir === root || outDir === publicDir || outDir === clientDir) {
  throw new Error(`Refusing to build into ${outDir}`);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await cp(publicDir, outDir, { recursive: true });
await cp(clientDir, path.join(outDir, 'client'), { recursive: true });

const indexPath = path.join(outDir, 'index.html');
let html = await readFile(indexPath, 'utf8');
if (/<meta\s+name=["']orbit-mode["']/i.test(html)) {
  html = html.replace(
    /<meta\s+name=["']orbit-mode["'][^>]*>/i,
    '<meta name="orbit-mode" content="static" />',
  );
} else {
  html = html.replace(
    /<\/head>/i,
    '    <meta name="orbit-mode" content="static" />\n  </head>',
  );
}
function injectMeta(html, name, value) {
  if (!value) return html;
  const tag = `<meta name="${name}" content="${escapeAttr(value)}" />`;
  const pattern = new RegExp(`<meta\\s+name=["']${name}["'][^>]*>`, 'i');
  if (pattern.test(html)) return html.replace(pattern, tag);
  return html.replace(/<\/head>/i, `    ${tag}\n  </head>`);
}

html = injectMeta(html, 'orbit-relay-url', process.env.ORBIT_RELAY_URL);
html = injectMeta(html, 'orbit-cdp-url', process.env.ORBIT_CDP_URL);
html = injectMeta(html, 'orbit-host-url', process.env.ORBIT_HOST_URL);
await writeFile(indexPath, html);

const iconCount = await writeIconSprite();

// GitHub Pages should serve the tree as-is; `.nojekyll` also keeps directories
// whose names start with an underscore.
await writeFile(path.join(outDir, '.nojekyll'), '');

const files = await countFiles(outDir);
console.log(`Static shell written to ${outDir} (${files} files, ${iconCount} icons)`);
