import { std } from '../quickjs.manifest.js';
import { getDataDb } from '../mongo.server.js';
import { getState, setState } from '../state.server.js';

/**
 * Pure helpers and lookups shared by every data domain. This module owns the
 * Mongo client access for read-only personal data; it never formats HTTP.
 */

export const ME = ((std.getenv('ORBIT_ME')) ?? 'kensservices@gmail.com').toLowerCase();
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

export function asText(value, max = 0) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
  return max > 0 ? text.slice(0, max) : text;
}

export function normalizeSpace(value) {
  return asText(value).replace(/\s+/g, ' ');
}

export function parseDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function iso(value) {
  const date = parseDate(value);
  return date ? date.toISOString() : null;
}

export function splitList(value) {
  return asText(value)
    .split(/[,;\n]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

export function parseAddress(value) {
  const raw = normalizeSpace(value);
  if (!raw) return { name: '', email: '' };
  const match = raw.match(EMAIL_RE);
  const email = match ? match[0].toLowerCase() : '';
  let name = match ? raw.replace(match[0], '').replace(/[<>"']/g, '').trim() : raw;
  name = name.replace(/^"+|"+$/g, '').trim();
  return { name: name || email, email };
}

export function threadKeyFromEmail(email) {
  return `email:${email.toLowerCase()}`;
}

export function channelFor(id) {
  if (id.startsWith('email:')) return 'email';
  if (id.startsWith('sms:')) return 'sms';
  if (id.startsWith('entity:')) return 'orbit';
  return 'chat';
}

export function cleanPreview(text, max = 180) {
  const value = normalizeSpace(text);
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Escape user input before embedding it in a Mongo regular expression. */
export function escapeRegex(value) {
  return asText(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Case-insensitive substring matcher used by the paged list endpoints. */
export function searchRegExp(value) {
  const needle = normalizeSpace(value);
  return needle ? new RegExp(escapeRegex(needle), 'i') : null;
}

/**
 * Opaque keyset cursors. They are intentionally small JSON blobs so a page can
 * resume after the last row without using `skip()`, which gets slower as the
 * list grows.
 */
export function encodeCursor(value) {
  if (!value) return '';
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Mongo keyset condition for a sorted list. `direction` is the sort direction:
 * descending sort resumes at smaller values, ascending at larger values. `id`
 * is the stable tie-breaker for equal values.
 */
export function keysetAfter(field, direction, value, id) {
  const operator = direction < 0 ? '$lt' : '$gt';
  return {
    $or: [
      { [field]: { [operator]: value } },
      { [field]: value, _id: { [operator]: id } },
    ],
  };
}

export async function readStateValue(key, fallback = null) {
  try {
    const doc = await getState(key);
    return doc ? doc.value : fallback;
  } catch {
    return fallback;
  }
}

export async function writeStateValue(key, value) {
  const saved = await setState(key, value, { source: 'server' });
  return saved.value;
}

export async function readMarkers() {
  const value = await readStateValue('inbox-read', {});
  return value && typeof value === 'object' ? value : {};
}

/** Stable lowercase key used to join contact names to local avatars. */
export function avatarKey(name) {
  return normalizeSpace(name || '').normalize('NFKC').toLowerCase();
}

/**
 * Local avatar URLs keyed by normalized contact name. Avatars are harvested by
 * the Facebook ingest scripts and stored under the media root, so this is a
 * cheap lookup that keeps Google/Facebook out of the runtime path.
 * @returns {Promise<Map<string, string>>}
 */
export async function loadAvatarIndex() {
  const db = await getDataDb();
  const rows = await db
    .collection('facebook_avatars')
    .find({ localPath: { $exists: true, $ne: null } }, { projection: { name: 1, localPath: 1 } })
    .limit(5000)
    .toArray()
    .catch(() => []);
  const byName = new Map();
  for (const row of rows) {
    const key = avatarKey(row.name || row._id);
    if (key) byName.set(key, `/api/media/avatar/${encodeURIComponent(String(row._id))}`);
  }
  return byName;
}

export async function loadContactIndex() {
  const db = await getDataDb();
  const rows = await db
    .collection('google_items')
    .find(
      { service: 'contacts' },
      { projection: { title: 1, emails: 1, phones: 1 } },
    )
    .limit(2000)
    .toArray()
    .catch(() => []);
  const byEmail = new Map();
  const byName = new Map();
  const byPhone = new Map();
  const emailsByName = new Map();
  for (const row of rows) {
    const name = normalizeSpace(row.title);
    if (!name) continue;
    byName.set(name.toLowerCase(), name);
    const emails = Array.isArray(row.emails) ? row.emails : [];
    for (const email of emails) byEmail.set(email.toLowerCase(), name);
    if (emails.length) emailsByName.set(name.toLowerCase(), emails);
    for (const phone of Array.isArray(row.phones) ? row.phones : []) {
      const digits = phone.replace(/\D/g, '');
      if (digits.length >= 7) byPhone.set(digits.slice(-9), name);
    }
  }
  return { byEmail, byName, byPhone, emailsByName };
}

const EMAIL_PRESENCE_TTL = 10 * 60 * 1000;
const emailPresence = new Map();

export async function hasMailForAddresses(addresses) {
  const now = Date.now();
  const list = [...new Set(addresses.map(address => asText(address).toLowerCase()).filter(Boolean))];
  if (!list.length) return false;
  if (list.some(address => emailPresence.get(address)?.found && now - emailPresence.get(address).at < EMAIL_PRESENCE_TTL)) {
    return true;
  }
  const unchecked = list.filter(address => {
    const cached = emailPresence.get(address);
    return !cached || now - cached.at >= EMAIL_PRESENCE_TTL;
  });
  if (!unchecked.length) return false;
  const db = await getDataDb();
  for (const address of unchecked) {
    const row = await db
      .collection('google_items')
      .findOne({ service: 'gmail', participants: address }, { projection: { _id: 1 } })
      .catch(() => null);
    const found = Boolean(row);
    emailPresence.set(address, { found, at: now });
    if (found) return true;
  }
  return false;
}
