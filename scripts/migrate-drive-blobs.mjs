#!/usr/bin/env node
/**
 * Move Drive copies from sha256 file names to stable Drive ids.
 *
 * Older rows point at `/data/orbit-media/drive/<sha256>`. The store now names
 * each copy after `google_items.externalId`, keeping `contentHash` only as an
 * integrity/change-detection field. This copies every legacy blob to its
 * stable path and updates the row before anything is removed.
 *
 * Usage:
 *   node scripts/migrate-drive-blobs.mjs           # copy + update rows
 *   node scripts/migrate-drive-blobs.mjs --prune   # also delete orphan hashes
 *   node scripts/migrate-drive-blobs.mjs --dry-run # report only
 *
 * Safe to re-run: rows already on a stable path are ignored, and an existing
 * destination is overwritten from the row's legacy blob so the bytes keep
 * matching the recorded hash.
 */
import { MongoClient } from 'mongodb';
import { access, copyFile, mkdir, readdir, rename, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DRIVE_BLOB_DIR, driveBlobName } from '../lib/drive-blobs.server.js';

const MONGO_URI =
  process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const DB_NAME = process.env.MONGODB_DB || process.env.DB_NAME || 'db';
const SHA256 = /^[a-f0-9]{64}$/;
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const prune = args.has('--prune');

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const items = client.db(DB_NAME).collection('google_items');
  await mkdir(DRIVE_BLOB_DIR, { recursive: true });

  const legacy = await items
    .find(
      { service: 'drive', contentPath: { $regex: /\/[a-f0-9]{64}$/ } },
      { projection: { externalId: 1, contentPath: 1 } },
    )
    .toArray();

  console.log(`drive blobs: ${DRIVE_BLOB_DIR}`);
  console.log(`legacy rows: ${legacy.length}${dryRun ? ' (dry run)' : ''}`);

  let copied = 0;
  let updated = 0;
  let missing = 0;
  let failed = 0;
  const keep = new Set();

  for (const row of legacy) {
    const oldPath = String(row.contentPath || '');
    let name;
    try {
      name = driveBlobName(row.externalId);
    } catch {
      // Without a valid Drive id there is no stable destination. Keep the
      // legacy file until the ingestor sees the row again.
      keep.add(oldPath);
      failed += 1;
      continue;
    }

    const newPath = join(DRIVE_BLOB_DIR, name);
    if (!(await exists(oldPath))) {
      missing += 1;
      console.log(`  missing ${basename(oldPath)} -> ${name}`);
      if (!dryRun) {
        await items.updateOne(
          { _id: row._id },
          {
            $set: {
              contentHash: null,
              contentPath: null,
              contentMime: null,
              contentBytes: null,
              contentStoredAt: null,
              contentError: 'Local copy missing; queued for re-download',
            },
          },
        );
        updated += 1;
      }
      continue;
    }

    console.log(`  ${basename(oldPath)} -> ${name}`);
    if (!dryRun) {
      const temporary = `${newPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await copyFile(oldPath, temporary);
        await rename(temporary, newPath);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      await items.updateOne({ _id: row._id }, { $set: { contentPath: newPath } });
      copied += 1;
      updated += 1;
    }
  }

  let pruned = 0;
  if (prune) {
    const names = await readdir(DRIVE_BLOB_DIR);
    for (const name of names) {
      if (!SHA256.test(name)) continue;
      const path = join(DRIVE_BLOB_DIR, name);
      if (keep.has(path)) continue;
      const referenced = await items.findOne(
        { contentPath: path },
        { projection: { _id: 1 } },
      );
      if (referenced) continue;
      console.log(`  prune ${name}`);
      if (!dryRun) {
        await unlink(path).catch(() => undefined);
        pruned += 1;
      }
    }
  }

  console.log(
    `copied=${copied} updated=${updated} missing=${missing} failed=${failed} ` +
      `pruned=${pruned}${dryRun ? ' (dry run)' : ''}`,
  );
  await client.close();
}

await main();
