// Build the committed browser sprite at `public/icons.svg` from the vendored
// Tabler catalog and pinned icon list. The shell loads this single static file
// (and the service worker caches it), so no database or runtime route is
// needed to draw icons.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const iconsDir = path.join(root, 'ingest', 'icons');
const outFile = path.resolve(root, process.argv[2] || path.join('public', 'icons.svg'));

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

const catalog = JSON.parse(await readFile(path.join(iconsDir, 'tabler-catalog.json'), 'utf8'));
const pinned = new Set(JSON.parse(await readFile(path.join(iconsDir, 'pinned.json'), 'utf8')));
const symbols = catalog.icons
  .map(icon => {
    const id = icon.v === 'filled' ? `${icon.n}-filled` : icon.n;
    if (!pinned.has(id)) return null;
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
const missing = [...pinned].filter(id => {
  const found = catalog.icons.some(icon => (icon.v === 'filled' ? `${icon.n}-filled` : icon.n) === id);
  return !found;
});
if (missing.length) throw new Error(`Pinned icons missing from the Tabler catalog: ${missing.join(', ')}`);

const sprite = `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join('\n')}\n</svg>\n`;
await writeFile(outFile, sprite);
console.log(`Wrote ${outFile} (${symbols.length} icons)`);
