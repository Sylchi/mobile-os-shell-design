import { ObjectId } from '../mongo.server.js';
import { getDataDb } from '../mongo.server.js';
import { initials } from '../format.js';
import {
  asText,
  avatarKey,
  decodeCursor,
  encodeCursor,
  iso,
  keysetAfter,
  loadAvatarIndex,
  parseDate,
  searchRegExp,
} from './shared.server.js';

/** Contacts and calendar entries ingested from Google. */

const CONTACT_PROJECTION = {
  title: 1,
  phones: 1,
  emails: 1,
  addresses: 1,
  birthdays: 1,
  urls: 1,
};

function stringArray(value) {
  return Array.isArray(value) ? value : [];
}

function contactRow(row, avatars, entities = new Map()) {
  const phones = stringArray(row.phones);
  const emails = stringArray(row.emails);
  const entity = entities.get(String(row._id)) ?? null;
  return {
    id: String(row._id),
    name: asText(row.title, 160) || 'Unnamed contact',
    initials: initials(row.title),
    avatar: avatars.get(avatarKey(row.title)) ?? null,
    phones,
    emails,
    addresses: stringArray(row.addresses),
    birthdays: stringArray(row.birthdays),
    urls: stringArray(row.urls),
    detail: phones[0] || emails[0] || 'Contact',
    entityId: entity ? String(entity._id) : null,
    endpoints: (entity?.endpoints ?? []).map(endpoint => ({
      id: String(endpoint.id),
      label: asText(endpoint.label, 120) || 'Endpoint',
      lastPushAt: iso(endpoint.lastPushAt),
      lastDeliveryAt: iso(endpoint.lastDeliveryAt),
      lastAttemptAt: iso(endpoint.lastAttemptAt),
      lastError: asText(endpoint.lastError, 300),
    })),
  };
}

async function loadEntitiesForContacts(ids) {
  if (!ids.length) return new Map();
  const db = await getDataDb();
  const rows = await db
    .collection('entities')
    .find(
      { contactId: { $in: ids } },
      { projection: { name: 1, contactId: 1, endpoints: 1 } },
    )
    .toArray()
    .catch(() => []);
  return new Map(rows.map(row => [String(row.contactId), row]));
}

function objectIdCursor(value) {
  try {
    return new ObjectId(value);
  } catch {
    return null;
  }
}

const CONTACT_SORTS = {
  name: { field: 'title', dir: 1 },
  'name-desc': { field: 'title', dir: -1 },
};

function contactKindFilter(kind) {
  if (kind === 'phone') return { 'phones.0': { $exists: true } };
  if (kind === 'email') return { 'emails.0': { $exists: true } };
  if (kind === 'address') return { 'addresses.0': { $exists: true } };
  return null;
}

export async function listContactsPage({
  q = '',
  limit = 200,
  cursor = '',
  sort = 'name',
  kind = '',
} = {}) {
  const db = await getDataDb();
  const mode = CONTACT_SORTS[sort] ?? CONTACT_SORTS.name;
  const activeSort = CONTACT_SORTS[sort] ? sort : 'name';
  const [avatars, rx] = [await loadAvatarIndex().catch(() => new Map()), searchRegExp(q)];
  const baseClauses = [{ service: 'contacts' }];
  if (rx) {
    baseClauses.push({
      $or: [
        { title: rx },
        { phones: rx },
        { emails: rx },
      ],
    });
  }
  const kindFilter = contactKindFilter(kind);
  if (kindFilter) baseClauses.push(kindFilter);
  const base = baseClauses.length === 1 ? baseClauses[0] : { $and: baseClauses };
  const clauses = [...baseClauses];
  const decoded = decodeCursor(cursor);
  const active = decoded?.s === activeSort ? decoded : null;
  const oid = active?.id ? objectIdCursor(active.id) : null;
  if (active && oid) clauses.push(keysetAfter(mode.field, mode.dir, active.v, oid));
  const size = Math.max(1, Math.min(1000, Math.trunc(limit) || 200));
  const filter = clauses.length === 1 ? clauses[0] : { $and: clauses };
  const [rows, total] = await Promise.all([
    db
      .collection('google_items')
      .find(filter, { projection: CONTACT_PROJECTION })
      .sort({ [mode.field]: mode.dir, _id: mode.dir })
      .limit(size + 1)
      .toArray()
      .catch(() => []),
    db.collection('google_items').countDocuments(base).catch(() => 0),
  ]);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  const entities = await loadEntitiesForContacts(page.map(row => String(row._id)));
  return {
    contacts: page.map(row => contactRow(row, avatars, entities)),
    total,
    hasMore,
    nextCursor: hasMore && last
      ? encodeCursor({ s: activeSort, v: last.title ?? '', id: String(last._id) })
      : '',
  };
}

/** Backwards-compatible array helper. */
export async function listContacts({ q = '', limit = 400 } = {}) {
  return (await listContactsPage({ q, limit })).contacts;
}

function calendarRow(row) {
  const start = iso(row.start);
  const end = iso(row.end);
  return {
    id: String(row._id),
    title: asText(row.title, 300) || 'Untitled event',
    start,
    end,
    day: start ? start.slice(0, 10) : '',
    allDay: Boolean(row.allDay),
    calendar: asText(row.calendar, 120),
    organizer: asText(row.organizer, 160),
    attendees: Number(row.attendees ?? 0),
    status: asText(row.status, 40),
    link: asText(row.htmlLink, 500),
  };
}

const CALENDAR_PROJECTION = {
  title: 1,
  start: 1,
  end: 1,
  allDay: 1,
  calendar: 1,
  organizer: 1,
  attendees: 1,
  status: 1,
  htmlLink: 1,
};

export async function listCalendarPage({ from = '', to = '', limit = 500, cursor = '' } = {}) {
  const db = await getDataDb();
  const size = Math.max(1, Math.min(4000, Math.trunc(limit) || 500));
  const startBound = parseDate(from);
  const endBound = parseDate(to);
  const baseClauses = [{ service: 'calendar' }];
  if (startBound || endBound) {
    const range = {};
    if (startBound) range.$gte = startBound;
    if (endBound) range.$lte = endBound;
    baseClauses.push({ start: range });
  }
  const base = baseClauses.length === 1 ? baseClauses[0] : { $and: baseClauses };
  const clauses = [...baseClauses];
  const decoded = decodeCursor(cursor);
  const cursorDate = decoded?.start ? parseDate(decoded.start) : null;
  const oid = decoded?.id ? objectIdCursor(decoded.id) : null;
  if (cursorDate && oid) clauses.push(keysetAfter('start', 1, cursorDate, oid));
  const filter = clauses.length === 1 ? clauses[0] : { $and: clauses };
  const [rows, total] = await Promise.all([
    db
      .collection('google_items')
      .find(filter, { projection: CALENDAR_PROJECTION })
      .sort({ start: 1, _id: 1 })
      .limit(size + 1)
      .toArray()
      .catch(() => []),
    db.collection('google_items').countDocuments(base).catch(() => 0),
  ]);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  return {
    events: page.map(calendarRow),
    total,
    hasMore,
    nextCursor: hasMore && last
      ? encodeCursor({ start: iso(last.start) ?? '', id: String(last._id) })
      : '',
  };
}

/** Backwards-compatible array helper. */
export async function listCalendar({ from = '', to = '', limit = 500 } = {}) {
  return (await listCalendarPage({ from, to, limit })).events;
}
