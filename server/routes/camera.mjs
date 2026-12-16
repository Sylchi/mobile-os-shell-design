import { std } from '../../lib/quickjs.manifest.js';
import { os } from '../../lib/quickjs.manifest.js';
import { path, mkdirp } from '../../lib/quickjs.manifest.js';
import { readJson, sendJson, wantMethod} from '../http.mjs';
import { getDataDb } from '../../lib/mongo.server.js';
const join = path.join;
function mkdirSync(p, opts){ mkdirp(p); }
function writeFileSync(file, bytes){ const f=std.open(file,'wb'); if(!f) throw new Error('cannot write '+file); try{ const u=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes); f.write(u.buffer,u.byteOffset,u.byteLength); } finally{ f.close(); } }


/**
 * Save a photo or clip captured by the Camera app into the local Photos
 * library. The browser sends a data URL, the server writes the bytes under
 * the media root and records the item in `google_items` so it shows up in the
 * Photos app alongside the archived originals.
 */

const MEDIA_ROOT = (std.getenv('ORBIT_MEDIA_ROOT')) || '/data/orbit-media';
const CAPTURE_DIR = join(MEDIA_ROOT, 'camera');
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 48 * 1024 * 1024;

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['video/webm', 'webm'],
  ['video/mp4', 'mp4'],
]);

function boundedNumber(value, min, max, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function captureStamp(date) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export async function handleCameraCapture(req, res) {
  if (!wantMethod(req, res, 'POST')) return;

  let body;
  try {
    body = await readJson(req, MAX_BODY_BYTES);
  } catch (error) {
    const tooLarge = /too large/i.test(error?.message ?? '');
    sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'Capture is too large' : 'Invalid capture payload' });
    return;
  }

  const dataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl : '';
  // MediaRecorder appends codec parameters, e.g. `video/webm;codecs=vp9`.
  const match = /^data:([^,]+);base64,([a-z0-9+/=]+)$/i.exec(dataUrl);
  if (!match) {
    sendJson(res, 400, { error: 'A base64 data URL is required' });
    return;
  }

  const mimeType = match[1].split(';')[0].trim().toLowerCase();
  const extension = MIME_EXTENSIONS.get(mimeType);
  if (!extension) {
    sendJson(res, 415, { error: 'Unsupported capture format' });
    return;
  }
  const kind = mimeType.startsWith('video/') ? 'video' : 'photo';
  if (body?.kind && body.kind !== kind) {
    sendJson(res, 400, { error: 'Capture kind does not match the media type' });
    return;
  }

  const bytes = Buffer.from(match[2], 'base64');
  if (!bytes.length) {
    sendJson(res, 400, { error: 'Capture is empty' });
    return;
  }
  if (bytes.length > MAX_FILE_BYTES) {
    sendJson(res, 413, { error: 'Capture is too large' });
    return;
  }

  const now = new Date();
  const id = randomUUID();
  const prefix = kind === 'video' ? 'VID' : 'IMG';
  const title = `${prefix}_${captureStamp(now)}_${id.slice(0, 6)}.${extension}`;
  const filePath = join(CAPTURE_DIR, title);
  const width = boundedNumber(body?.width, 0, 16384, 0);
  const height = boundedNumber(body?.height, 0, 16384, 0);
  const durationSeconds = kind === 'video' ? boundedNumber(body?.durationSeconds, 0, 3600, 0) : null;

  const db = await getDataDb().catch(() => null);
  if (!db) {
    sendJson(res, 503, { error: 'The local Photos library is unavailable' });
    return;
  }

  try {
    await mkdir(CAPTURE_DIR, { recursive: true });
    await writeFile(filePath, bytes);
    const result = await db.collection('google_items').insertOne({
      service: 'photos',
      externalId: `camera:${id}`,
      title,
      source: 'orbit-camera',
      type: kind,
      mimeType,
      sizeBytes: bytes.length,
      width,
      height,
      durationSeconds,
      capturedAt: now,
      uploadedAt: now,
      originalQuality: true,
      favorite: false,
      archived: false,
      locked: false,
      edited: false,
      canonical: true,
      localPath: filePath,
      localBytes: bytes.length,
      localMime: mimeType,
      localKind: 'original',
      renderable: true,
      createdAt: now,
      updatedAt: now,
      ingestedAt: now,
    });
    const photoId = String(result.insertedId);
    sendJson(res, 201, {
      photo: {
        id: photoId,
        title,
        type: kind,
        mimeType,
        width,
        height,
        sizeBytes: bytes.length,
        durationSeconds,
        capturedAt: now.toISOString(),
        hasLocal: true,
        src: `/api/media/photo/${encodeURIComponent(photoId)}`,
        thumb: `/api/media/photo-thumb/${encodeURIComponent(photoId)}?size=thumb`,
        full: `/api/media/photo-thumb/${encodeURIComponent(photoId)}?size=full`,
      },
    });
  } catch (error) {
    await rm(filePath, { force: true }).catch(() => undefined);
    console.error(new Date().toISOString(), 'camera capture failed', error);
    sendJson(res, 503, { error: 'Could not save the capture' });
  }
}
