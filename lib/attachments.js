/**
 * Inline attachment extraction shared by the ingest writers and the schema
 * migration. Messenger sometimes hands us `data:image/jpeg;base64,...` blobs;
 * storing those inside Mongo bloats the collection and makes every message
 * read copy megabytes. Write them to the media root and keep only a path.
 */
import { std } from './quickjs.manifest.js';
import { os } from './quickjs.manifest.js';
import { sha256Hex, mkdirp, path } from './quickjs.manifest.js';
const join = path.join;

function attachmentCreateHash(_alg) {
  // sha1 used for naming only; use sha256 prefix for stability in qjs build.
  let data = new Uint8Array(0);
  return {
    update(v) { const b = typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v); const n = new Uint8Array(data.length+b.length); n.set(data); n.set(b,data.length); data=n; return this; },
    digest(enc) { const hex = sha256Hex(data); return enc === 'hex' ? hex : hex; },
  };
}
async function mkdir(dir, opts) { mkdirp(dir); }
async function writeFile(file, bytes) {
  const f = std.open(file, 'wb');
  if (!f) throw new Error(`Cannot write ${file}`);
  try { const u = bytes instanceof Uint8Array ? bytes : (typeof bytes === 'string' ? new TextEncoder().encode(bytes) : new Uint8Array(bytes)); f.write(u.buffer, u.byteOffset, u.byteLength); } finally { f.close(); }
}

const MEDIA_ROOT = std.getenv('ORBIT_MEDIA_ROOT') || '/data/orbit-media';

const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
};

/** True when an attachment carries a `data:` URL instead of a remote URL. */
export function hasInlineData(attachment) {
  return String(attachment?.cdnUrl ?? '').startsWith('data:');
}

function parseDataUrl(value) {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(value);
  if (!match) return null;
  const mimeType = (match[1] || 'application/octet-stream').toLowerCase();
  const bytes = match[2]
    ? Buffer.from(match[3], 'base64')
    : Buffer.from(decodeURIComponent(match[3]));
  return bytes.length ? { mimeType, bytes } : null;
}

/**
 * Persist one inline attachment and return it with `localPath`/`mimeType`/
 * `bytes` set and the inline `cdnUrl` removed.
 * @param {string} messageId - Owning message id, used for a stable file name.
 * @param {number} index - Attachment position in the message.
 * @param {Object} attachment - Raw attachment.
 * @param {string} [root] - Media directory.
 */
export async function storeInlineAttachment(messageId, index, attachment, root = join(MEDIA_ROOT, 'facebook')) {
  const parsed = parseDataUrl(String(attachment?.cdnUrl ?? ''));
  if (!parsed) return attachment;
  const ext = EXT_BY_MIME[parsed.mimeType] || 'bin';
  const hash = attachmentCreateHash('sha1').update(`${messageId}:${index}`).digest('hex').slice(0, 20);
  const fileName = `fb-${hash}.${ext}`;
  const file = join(root, fileName);
  await mkdir(root, { recursive: true });
  await writeFile(file, parsed.bytes);
  return {
    ...attachment,
    cdnUrl: null,
    localPath: file,
    mimeType: parsed.mimeType,
    bytes: parsed.bytes.length,
  };
}

/** Extract every inline attachment in a message, in parallel. */
export async function extractInlineAttachments(messageId, attachments, root) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  return Promise.all(
    attachments.map((attachment, index) =>
      hasInlineData(attachment)
        ? storeInlineAttachment(messageId, index, attachment, root)
        : attachment,
    ),
  );
}
