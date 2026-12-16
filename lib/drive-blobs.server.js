/**
 * Local store for downloaded Drive files.
 *
 * A Drive file already has a stable, unique identity: `google_items.externalId`
 * (Google's file id). That is the file name here. Content hashes are recorded
 * for change detection and integrity, but they are not identities: the same
 * bytes copied to two Drive files stay two files, and a renamed/edited Drive
 * file keeps its path.
 *
 *   google_items.contentPath  -> /data/orbit-media/drive/<externalId>
 *   google_items.contentHash  -> sha256 of the stored bytes (etag/integrity)
 *
 * Bytes live on disk rather than BSON so a 20 MB PDF stays clear of Mongo's
 * 16 MB document limit. Losing the directory only loses offline copies, never
 * the index; the next sync re-downloads them.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DRIVE_BLOB_DIR =
  process.env.ORBIT_DRIVE_CACHE || '/data/orbit-media/drive';

const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const SHA256 = /^[a-f0-9]{64}$/;

/** MIME types that are safe to render as text in the shell. */
export function isTextMime(mimeType) {
  const value = String(mimeType || '').toLowerCase();
  return (
    value.startsWith('text/') ||
    value === 'application/json' ||
    value === 'application/xml' ||
    value === 'application/javascript' ||
    value === 'application/typescript' ||
    value === 'application/x-yaml' ||
    value === 'application/yaml' ||
    value === 'application/sql'
  );
}

/** Validate a Drive file id before it becomes a path component. */
export function driveBlobName(externalId) {
  const id = String(externalId ?? '');
  if (!SAFE_ID.test(id)) throw new Error('Invalid Drive file id.');
  return id;
}

/**
 * Absolute path for a Drive file id, a stored absolute `contentPath`, or a
 * legacy sha256 blob name. The latter two exist only for rows written before
 * the store used stable ids and for the migration script.
 */
export function driveBlobPath(externalId) {
  const value = String(externalId ?? '');
  if (value.startsWith('/')) return value;
  if (SHA256.test(value)) return join(DRIVE_BLOB_DIR, value);
  return join(DRIVE_BLOB_DIR, driveBlobName(value));
}

/**
 * Write bytes for one Drive file, replacing any previous copy.
 *
 * The temporary name plus rename keeps a concurrent reader from seeing a
 * partially written file. Returns the digest for `contentHash`; the digest is
 * metadata, not the path.
 *
 * @param {string} externalId - Google Drive file id.
 * @param {Uint8Array|ArrayBuffer|Buffer} data
 * @returns {Promise<{sha256: string, path: string, bytes: number}>}
 */
export async function putDriveBlob(externalId, data) {
  const name = driveBlobName(externalId);
  const bytes =
    data instanceof Uint8Array
      ? data
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await mkdir(DRIVE_BLOB_DIR, { recursive: true });
  const path = join(DRIVE_BLOB_DIR, name);
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return { sha256, path, bytes: bytes.length };
}

/**
 * Read a stored copy as text for the preview/editor path. The caller bounds
 * `maxBytes` so a huge file never becomes a UI accident.
 *
 * @param {string} externalId - Drive file id or a stored `contentPath`.
 * @param {number} [maxBytes]
 */
export async function readDriveBlobText(externalId, maxBytes = 512 * 1024) {
  const path = driveBlobPath(externalId);
  const data = await readFile(path);
  if (data.length > maxBytes) return data.subarray(0, maxBytes).toString('utf8');
  return data.toString('utf8');
}
