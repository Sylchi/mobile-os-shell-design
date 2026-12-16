/**
 * Camera captures stored in the browser's Photos library.
 *
 * The Node bridge writes bytes under the media root and inserts a
 * `google_items` row. The static shell instead keeps the capture data URL on a
 * `photos` document in IndexedDB, so the Photos app can render it directly
 * without a media endpoint.
 */
import { STORES, dbPut } from './browser-db.js';
import { appendBrowserEvent, notifyBrowserData } from './browser-events.js';

const MAX_FILE_BYTES = 48 * 1024 * 1024;
const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['video/webm', 'webm'],
  ['video/mp4', 'mp4'],
]);

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function boundedNumber(value, min, max, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function captureStamp(date) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function newId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `cam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function base64Bytes(body) {
  const clean = body.replace(/=+$/, '');
  return Math.floor((clean.length * 3) / 4);
}

/** Validate and persist a capture payload. Returns the public photo view. */
export async function saveBrowserCapture(body) {
  const dataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl : '';
  const match = /^data:([^,]+);base64,([a-z0-9+/=]+)$/i.exec(dataUrl);
  if (!match) fail('A base64 data URL is required', 400);

  const mimeType = match[1].split(';')[0].trim().toLowerCase();
  const extension = MIME_EXTENSIONS.get(mimeType);
  if (!extension) fail('Unsupported capture format', 415);

  const kind = mimeType.startsWith('video/') ? 'video' : 'photo';
  if (body?.kind && body.kind !== kind) fail('Capture kind does not match the media type', 400);

  const sizeBytes = base64Bytes(match[2]);
  if (!sizeBytes) fail('Capture is empty', 400);
  if (sizeBytes > MAX_FILE_BYTES) fail('Capture is too large', 413);

  const now = new Date();
  const id = `camera:${newId()}`;
  const prefix = kind === 'video' ? 'VID' : 'IMG';
  const title = `${prefix}_${captureStamp(now)}_${id.slice(-6)}.${extension}`;
  const width = boundedNumber(body?.width, 0, 16384, 0);
  const height = boundedNumber(body?.height, 0, 16384, 0);
  const durationSeconds = kind === 'video' ? boundedNumber(body?.durationSeconds, 0, 3600, 0) : null;
  const capturedAt = now.toISOString();

  const photo = {
    id,
    title,
    type: kind,
    mimeType,
    width,
    height,
    sizeBytes,
    localBytes: sizeBytes,
    durationSeconds,
    capturedAt,
    favorite: false,
    locked: false,
    hasLocal: true,
    src: dataUrl,
    // Images are their own thumbnail; video elements render the original
    // directly and do not need a poster image.
    thumb: kind === 'photo' ? dataUrl : null,
    full: kind === 'photo' ? dataUrl : null,
    source: 'orbit-camera',
    originalQuality: true,
    archived: false,
    edited: false,
    canonical: true,
    createdAt: capturedAt,
    updatedAt: capturedAt,
    ingestedAt: capturedAt,
  };

  const doc = {
    ...photo,
    externalId: `camera:${id}`,
    localPath: null,
    renderable: true,
  };
  await dbPut(STORES.documents, { key: `photos/${id}`, collection: 'photos', id, doc });
  await appendBrowserEvent({
    type: 'camera.capture',
    source: 'camera',
    subject: `photo:${id}`,
    payload: { id, kind, mimeType, sizeBytes, width, height },
  }).catch(() => undefined);
  notifyBrowserData('photos', 'insert', id);
  return photo;
}
