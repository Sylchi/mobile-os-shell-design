/**
 * Google Drive ingestor.
 *
 * Indexing alone is not enough for an offline shell: previews, downloads and
 * the editor need the bytes. This ingestor therefore does two things per file:
 *
 *   1. upsert the metadata row (`google_items`, service "drive");
 *   2. download the content once into the local content-addressed blob store
 *      and point the row at it (`contentHash`, `contentPath`, `contentMime`).
 *
 * Google-native documents are exported to a previewable format (Docs → text,
 * Sheets → CSV, Slides → PDF, Drawings → PNG). Folders, shortcuts and files
 * over `DRIVE_MAX_BYTES` keep metadata only. `DRIVE_CONTENT_LIMIT` bounds how
 * many files one cycle downloads, so the first pass over a large Drive does
 * not stall the sync; the next cycle resumes because stored rows are skipped.
 */
import * as std from 'qjs:std';
import { GoogleDB } from './google-db.js';
import { GoogleAuth } from './google-oauth.js';
import { GoogleREST } from './google-rest.js';
import { toDate } from '../lib/schema.js';
import { isTextMime, putDriveBlob } from '../lib/drive-blobs.server.js';

/** Google Drive API base URL. */
const DRIVE_API = 'https://www.googleapis.com/drive/v3';

const MAX_CONTENT_BYTES = Number(std.getenv('DRIVE_MAX_BYTES')) || 25 * 1024 * 1024;
const MAX_TEXT_BODY = 512 * 1024;
const CONTENT_LIMIT = Number(std.getenv('DRIVE_CONTENT_LIMIT')) || 500;

const GOOGLE_APPS = 'application/vnd.google-apps.';

/**
 * How to fetch a file's bytes. `null` means metadata only.
 * @param {Object} file - Drive file resource.
 * @returns {{mode: 'media'|'export', mimeType: string}|null}
 */
function contentPlan(file) {
  const mime = String(file.mimeType || '');
  if (mime === `${GOOGLE_APPS}folder` || mime === `${GOOGLE_APPS}shortcut`) return null;

  const size = Number(file.size);
  if (Number.isFinite(size) && size > MAX_CONTENT_BYTES) return null;

  if (mime === `${GOOGLE_APPS}document`) {
    return { mode: 'export', mimeType: 'text/plain' };
  }
  if (mime === `${GOOGLE_APPS}spreadsheet`) {
    return { mode: 'export', mimeType: 'text/csv' };
  }
  if (mime === `${GOOGLE_APPS}presentation`) {
    return { mode: 'export', mimeType: 'application/pdf' };
  }
  if (mime === `${GOOGLE_APPS}drawing`) {
    return { mode: 'export', mimeType: 'image/png' };
  }
  if (mime.startsWith(GOOGLE_APPS)) {
    // Scripts, forms and sites have no useful media/export pair here.
    return null;
  }
  return { mode: 'media', mimeType: mime || 'application/octet-stream' };
}

const sameDate = (a, b) => {
  if (!a || !b) return false;
  const left = new Date(a).getTime();
  const right = new Date(b).getTime();
  return Number.isFinite(left) && Number.isFinite(right) && left === right;
};

/**
 * Google Drive ingestor: index files and keep a local copy of their content.
 */
export class DriveIngestor {
  /**
   * @param {GoogleDB} db - MongoDB-backed item store.
   * @param {GoogleAuth} auth - Authenticated Google client.
   */
  constructor(db, auth) {
    this.db = db;
    this.rest = new GoogleREST(auth);
  }

  /**
   * Run one Drive ingest cycle.
   * @param {number} [pageSize=1000] - Page size for file listings.
   * @returns {Promise<{indexed: number, stored: number, skipped: number}>}
   */
  async ingest(pageSize = 1000) {
    console.log('Ingesting Google Drive...');

    let indexed = 0;
    let stored = 0;
    let skipped = 0;
    let nextPageToken;

    try {
      do {
        const response = await this.rest.request(`${DRIVE_API}/files`, {
          pageSize,
          pageToken: nextPageToken,
          fields:
            'nextPageToken,files(id, name, mimeType, size, createdTime, modifiedTime, parents, webViewLink)',
        });

        const files = response?.files || [];
        console.log(`  Found ${files.length} files`);

        for (const file of files) {
          try {
            const plan = contentPlan(file);
            const previous = await this.db.getItem('drive', file.id);
            const modified = toDate(file.modifiedTime);
            const unchanged =
              Boolean(previous?.contentHash) &&
              sameDate(previous.updatedAt, modified) &&
              (!plan || previous.contentMime === plan.mimeType);

            const doc = {
              service: 'drive',
              externalId: file.id,
              title: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.size,
              parents: file.parents ?? [],
              webViewLink: file.webViewLink,
              createdAt: toDate(file.createdTime),
              updatedAt: modified,
            };

            if (unchanged) {
              skipped += 1;
              indexed += 1;
              continue;
            }

            if (!plan) {
              await this.db.upsertItem({ ...doc, body: '' });
              indexed += 1;
              continue;
            }

            if (stored >= CONTENT_LIMIT) {
              // Metadata still lands now; the next cycle continues from here
              // because rows without contentHash are not considered unchanged.
              await this.db.upsertItem({ ...doc, body: '' });
              indexed += 1;
              continue;
            }

            const url =
              plan.mode === 'export'
                ? `${DRIVE_API}/files/${file.id}/export`
                : `${DRIVE_API}/files/${file.id}`;
            const params =
              plan.mode === 'export' ? { mimeType: plan.mimeType } : { alt: 'media' };
            const media = await this.rest.fetchMedia(url, params);

            if (media.status !== 200) {
              await this.db.upsertItem({
                ...doc,
                body: '',
                contentError: `Download failed (${media.status})`,
              });
              indexed += 1;
              continue;
            }

            const bytes = new Uint8Array(media.data);
            if (bytes.length > MAX_CONTENT_BYTES) {
              await this.db.upsertItem({
                ...doc,
                body: '',
                contentError: `File is larger than ${MAX_CONTENT_BYTES} bytes`,
              });
              indexed += 1;
              continue;
            }

            const blob = await putDriveBlob(file.id, bytes);
            const body = isTextMime(plan.mimeType)
              ? new TextDecoder().decode(bytes.subarray(0, MAX_TEXT_BODY))
              : '';

            await this.db.upsertItem({
              ...doc,
              body,
              contentHash: blob.sha256,
              contentPath: blob.path,
              contentMime: plan.mimeType,
              contentBytes: blob.bytes,
              contentStoredAt: new Date(),
              contentError: null,
            });
            stored += 1;
            indexed += 1;
          } catch (error) {
            console.error(`  Failed file ${file.name}: ${error.message}`);
          }
        }

        nextPageToken = response?.nextPageToken;
        if (nextPageToken) {
          console.log('  Continuing to next page...');
        }
      } while (nextPageToken);

      console.log(`  ✓ Indexed ${indexed} files, stored ${stored} locally`);
    } catch (error) {
      console.error(`  Drive error: ${error.message}`);
    }

    return { indexed, stored, skipped };
  }

  /**
   * True when a MIME type is textual and safe to store inline.
   * @param {string} mimeType - MIME type to check.
   * @returns {boolean} True when the file content can be inlined.
   */
  isTextFile(mimeType) {
    return isTextMime(mimeType);
  }
}
