// Seed db.icons from the vendored Tabler catalog. The catalog is the source
// for the shell's sprite; pinning is controlled by ingest/icons/pinned.json.
// Run with Node (not bin/msr) so the official driver's bulkWrite is available.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getDb, closeMongo } from '../lib/mongo.server.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(await readFile(join(root, 'ingest/icons/tabler-catalog.json'), 'utf8'));
const pinned = new Set(JSON.parse(await readFile(join(root, 'ingest/icons/pinned.json'), 'utf8')));
const db = await getDb();
const now = new Date();

const operations = catalog.icons.map(icon => {
  const id = icon.v === 'filled' ? `${icon.n}-filled` : icon.n;
  const attrs = { fill: icon.fill, stroke: icon.stroke };
  if (icon.sw != null) attrs['stroke-width'] = String(icon.sw);
  if (icon.sl != null) attrs['stroke-linecap'] = icon.sl;
  if (icon.sj != null) attrs['stroke-linejoin'] = icon.sj;

  const doc = {
    attribution: catalog.attribution,
    attrs,
    body: icon.b,
    hash: createHash('sha1').update(icon.b).digest('base64url'),
    license: catalog.license,
    name: icon.n,
    pinned: pinned.has(id),
    set: 'tabler',
    source: id,
    updatedAt: now,
    variant: icon.v,
    version: catalog.version,
    viewBox: '0 0 24 24',
  };

  return {
    updateOne: {
      filter: { _id: id },
      update: { $set: doc, $setOnInsert: { createdAt: now } },
      upsert: true,
    },
  };
});

const result = await db.collection('icons').bulkWrite(operations, { ordered: false });
console.log(
  `icons: ${operations.length} upserted=${result.upsertedCount} modified=${result.modifiedCount}`,
);
await closeMongo();
