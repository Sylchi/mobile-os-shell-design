import { getDataDb, COLLECTIONS, ObjectId, ensureDataCollections } from '../mongo.server.js';
import { displayTime, initials } from '../format.js';
import { getEntity, listEntityMessages, listEntityRecords } from './entities.server.js';
import {
  ME,
  asText,
  avatarKey,
  channelFor,
  cleanPreview,
  decodeCursor,
  encodeCursor,
  escapeRegex,
  hasMailForAddresses,
  iso,
  loadAvatarIndex,
  loadContactIndex,
  normalizeSpace,
  parseAddress,
  parseDate,
  readMarkers,
  splitList,
  threadKeyFromEmail,
} from './shared.server.js';
import { markThreadRead } from './state.server.js';

/** Unified conversations: Messenger, email and the local outbox, by contact. */

const THREAD_CACHE_TTL = 120_000;
const THREAD_MESSAGE_SCAN = 5_000;
const threadCache = { at: 0, value: null, promise: null };
const messageSearchCache = new Map();

/**
 * Messenger thread summaries. The whole thread set is small (hundreds), so it
 * is read in one indexed pass and reused for every page/search request.
 */
export async function loadFacebookThreads(limit = 0, contacts = null, avatars = null, mailEmails = null) {
  const db = await getDataDb();
  let query = db
    .collection('facebook_threads')
    .find({ empty: { $ne: true } }, { projection: { name: 1, threadKey: 1, threadId: 1, newestAt: 1, kind: 1, url: 1 } })
    .sort({ newestAt: -1 });
  if (limit > 0) query = query.limit(limit);
  const threads = await query.toArray().catch(() => []);
  if (!threads.length) return [];

  const latest = await db
    .collection('facebook_messages')
    .aggregate([
      { $match: { system: { $ne: true }, text: { $nin: [null, ''] } } },
      { $sort: { threadKey: 1, seq: -1 } },
      { $group: { _id: '$threadKey', message: { $first: '$$ROOT' } } },
    ])
    .toArray()
    .catch(() => []);
  const latestByThread = new Map(latest.map(row => [row._id, row.message]));
  const markers = await readMarkers();

  const mapped = threads.map(thread => {
    const message = latestByThread.get(thread.threadKey);
    if (!message) return null;
    const at = iso(message.sentAt) ?? iso(message.collectedAt);
    const id = `chat:${thread.threadKey}`;
    const seen = markers[id];
    const unread = Boolean(at && (!seen || String(at) > seen) && !message.outgoing);
    const rawName = asText(thread.name, 120) || 'Conversation';
    const name = contacts?.byName.get(normalizeSpace(rawName).toLowerCase()) || rawName;
    const addresses = contacts?.emailsByName?.get(normalizeSpace(name).toLowerCase()) ?? [];
    const linkedMail = mailEmails
      ? addresses.some(address => mailEmails.has(address.toLowerCase()))
      : false;
    return {
      id,
      parts: [id],
      channels: linkedMail ? ['chat', 'email'] : ['chat'],
      channel: linkedMail ? 'mixed' : 'chat',
      source: 'facebook',
      name,
      preview: cleanPreview(message.text),
      at,
      displayTime: displayTime(at),
      unread,
      unreadCount: unread ? 1 : 0,
      count: null,
      initials: initials(name),
      avatar: avatars?.get(avatarKey(name)) ?? null,
      detail: linkedMail ? 'Messenger + Email' : thread.kind === 'e2ee' ? 'End-to-end encrypted' : 'Facebook Messenger',
    };
  });
  return mapped.filter(Boolean);
}

/**
 * Gmail grouped by the other participant. Reading the projected rows for the
 * whole mailbox (tens of thousands of small documents) is cheaper than guessing
 * at a recent window and makes old senders searchable and pageable.
 */
export async function loadEmailThreads(limit = 0, contacts = null, avatars = null) {
  const db = await getDataDb();
  let query = db
    .collection('google_items')
    .find(
      { service: 'gmail' },
      { projection: { title: 1, from: 1, to: 1, date: 1, labels: 1, snippet: 1, createdAt: 1 } },
    )
    .sort({ _id: -1 });
  if (limit > 0) query = query.limit(limit);
  const rows = await query.toArray().catch(() => []);
  if (!rows.length) return [];

  const groups = new Map();
  for (const row of rows) {
    const from = parseAddress(row.from);
    const to = parseAddress(row.to);
    const mine = from.email === ME || (!from.email && to.email === ME);
    const counterpart = mine ? to : from;
    const email = counterpart.email || (mine ? '' : from.email);
    if (!email) continue;
    const id = threadKeyFromEmail(email);
    const at = iso(row.date) ?? iso(row.createdAt);
    const labels = Array.isArray(row.labels) ? row.labels : [];
    const unread = labels.includes('UNREAD') && labels.includes('INBOX');
    const existing = groups.get(id);
    if (!existing) {
      const contactName = contacts?.byEmail.get(email.toLowerCase());
      const name = contactName || counterpart.name || email;
      groups.set(id, {
        id,
        parts: [id],
        channels: ['email'],
        channel: 'email',
        source: 'gmail',
        name,
        email,
        preview: asText(row.title, 180) || cleanPreview(row.snippet),
        at,
        displayTime: displayTime(at),
        unread,
        unreadCount: unread ? 1 : 0,
        count: 1,
        initials: initials(name),
        avatar: avatars?.get(avatarKey(name)) ?? null,
        detail: 'Email',
      });
      continue;
    }
    existing.count += 1;
    if (unread) existing.unreadCount += 1;
    existing.unread = existing.unreadCount > 0;
    if (at && (!existing.at || String(at) > String(existing.at))) {
      existing.at = at;
      existing.preview = asText(row.title, 180) || cleanPreview(row.snippet);
      existing.displayTime = displayTime(at);
    }
  }
  return [...groups.values()].sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
}

export async function loadOutboxThreads(limit = 2000) {
  const db = await getDataDb();
  const rows = await db
    .collection(COLLECTIONS.osOutbox)
    .find({}, { projection: { threadId: 1, name: 1, channel: 1, text: 1, at: 1 } })
    .sort({ at: -1 })
    .limit(limit)
    .toArray()
    .catch(() => []);
  if (!rows.length) return [];
  const groups = new Map();
  for (const row of rows) {
    if (!row.threadId) continue;
    if (!groups.has(row.threadId)) {
      groups.set(row.threadId, {
        id: row.threadId,
        parts: [row.threadId],
        channels: [row.channel || channelFor(row.threadId)],
        channel: row.channel || channelFor(row.threadId),
        source: 'orbit',
        name: row.name || 'Conversation',
        preview: cleanPreview(row.text),
        at: iso(row.at),
        displayTime: displayTime(row.at),
        unread: false,
        unreadCount: 0,
        count: null,
        initials: initials(row.name || 'Conversation'),
        detail: 'Orbit outbox',
      });
    }
  }
  return [...groups.values()];
}

async function loadLatestEntityMessages() {
  const db = await getDataDb();
  const rows = await db
    .collection(COLLECTIONS.entityMessages)
    .aggregate([
      { $sort: { entityId: 1, at: -1, _id: -1 } },
      { $group: { _id: '$entityId', message: { $first: '$$ROOT' } } },
    ])
    .toArray()
    .catch(() => []);
  return new Map(rows.map(row => [String(row._id), row.message]));
}

/**
 * Match legacy email/Messenger history to an entity when that entity is linked
 * to a Google contact. Standalone entities (a server, an agent) only have
 * Orbit messages; matching by a loose display name could fold unrelated people
 * together, so a contact link is required.
 */
async function loadEntityMatchers(entities) {
  const db = await getDataDb();
  const ids = [...new Set(entities.map(entity => entity.contactId).filter(Boolean))]
    .map(id => {
      try {
        return new ObjectId(String(id));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const rows = ids.length
    ? await db
        .collection('google_items')
        .find({ _id: { $in: ids }, service: 'contacts' }, { projection: { title: 1, emails: 1 } })
        .toArray()
        .catch(() => [])
    : [];
  const contacts = new Map(rows.map(row => [String(row._id), row]));
  const matchers = new Map();
  for (const entity of entities) {
    const names = new Set([normalizeSpace(entity.name).toLowerCase()].filter(Boolean));
    const emails = new Set();
    const contact = entity.contactId ? contacts.get(String(entity.contactId)) : null;
    if (contact) {
      const title = normalizeSpace(contact.title).toLowerCase();
      if (title) names.add(title);
      for (const email of contact.emails ?? []) emails.add(String(email).toLowerCase());
    }
    matchers.set(String(entity._id), {
      linked: Boolean(entity.contactId),
      names,
      emails,
    });
  }
  return matchers;
}

function threadMatchesEntity(thread, matcher) {
  if (!matcher?.linked || !thread) return false;
  const email = thread.email ? String(thread.email).toLowerCase() : '';
  if (email && matcher.emails.has(email)) return true;
  const name = normalizeSpace(thread.name || '').toLowerCase();
  return Boolean(name && matcher.names.has(name));
}

async function buildThreadSummaries() {
  const [contacts, avatars] = await Promise.all([
    loadContactIndex().catch(() => null),
    loadAvatarIndex().catch(() => new Map()),
  ]);
  const email = await loadEmailThreads(0, contacts, avatars);
  const mailEmails = new Set(email.map(thread => thread.email).filter(Boolean));
  const [facebook, outbox] = await Promise.all([
    loadFacebookThreads(0, contacts, avatars, mailEmails),
    loadOutboxThreads(),
  ]);
  const merged = new Map();
  for (const thread of [...facebook, ...email]) {
    // Merge Messenger and email threads that resolve to the same contact name.
    // Local outbox threads keep their own id because replies are stored there.
    const mergeKey = thread.source !== 'orbit' && thread.name && thread.name.length > 2
      ? `name:${normalizeSpace(thread.name).toLowerCase()}`
      : `id:${thread.id}`;
    const existing = merged.get(mergeKey);
    if (!existing) {
      merged.set(mergeKey, { ...thread, _parts: [...(thread.parts ?? [thread.id])], _channels: [...(thread.channels ?? [thread.channel])] });
      continue;
    }
    existing._parts = [...new Set([...existing._parts, ...(thread.parts ?? [thread.id])])];
    existing._channels = [...new Set([...existing._channels, ...(thread.channels ?? [thread.channel])])];
    if (thread.at && (!existing.at || String(thread.at) > String(existing.at))) {
      existing.preview = thread.preview;
      existing.at = thread.at;
      existing.displayTime = thread.displayTime;
    }
    existing.unreadCount = (existing.unreadCount ?? 0) + (thread.unreadCount ?? 0);
    existing.unread = existing.unread || thread.unread;
    existing.count = (existing.count ?? 0) + (thread.count ?? 0);
  }
  let threads = [...merged.values()].map(thread => {
    const parts = thread._parts;
    const channels = thread._channels;
    const mergedThread = {
      ...thread,
      id: parts.length > 1 ? `mix:${parts.join('|')}` : thread.id,
      parts,
      channels,
      channel: channels.length > 1 ? 'mixed' : channels[0] ?? thread.channel,
      detail: channels.length > 1 ? channels.map(item => (item === 'email' ? 'Email' : 'Messenger')).join(' + ') : thread.detail,
    };
    delete mergedThread._parts;
    delete mergedThread._channels;
    return mergedThread;
  });
  // Fold local replies back into the conversation they belong to.
  for (const item of outbox) {
    const target = threads.find(thread => thread.id === item.id || thread.parts.includes(item.id));
    if (!target) {
      threads.push(item);
      continue;
    }
    if (item.at && (!target.at || String(item.at) > String(target.at))) {
      target.preview = item.preview;
      target.at = item.at;
      target.displayTime = item.displayTime;
    }
  }

  // Entities are the primary conversations: every endpoint card and every
  // Orbit message belongs to one entity, and any imported history linked to
  // the same contact is folded into that single thread.
  const entityRecords = await listEntityRecords().catch(() => []);
  const matchers = await loadEntityMatchers(entityRecords);
  const latestOrbit = await loadLatestEntityMessages();
  const markers = await readMarkers();
  const consumed = new Set();
  const entityThreads = entityRecords.map(entity => {
    const entityId = String(entity._id);
    const threadId = `entity:${entityId}`;
    const matcher = matchers.get(entityId);
    const matching = threads.filter(thread => threadMatchesEntity(thread, matcher));
    for (const thread of matching) consumed.add(thread.id);
    const orbit = latestOrbit.get(entityId) ?? null;
    const orbitAt = orbit ? iso(orbit.at) : null;
    const legacyLatest = matching
      .slice()
      .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))[0];
    const latestIsOrbit = Boolean(orbitAt && (!legacyLatest?.at || String(orbitAt) >= String(legacyLatest.at)));
    // A brand-new entity with no messages still shows up at the top of the
    // recent list instead of being buried behind thousands of imported mails.
    const at = latestIsOrbit ? orbitAt : legacyLatest?.at ?? orbitAt ?? iso(entity.createdAt) ?? null;
    const marker = markers[threadId] ?? '';
    const orbitUnread = Boolean(
      orbit?.direction === 'in'
      && orbitAt
      && (!marker || String(orbitAt) > marker)
      && !matching.some(thread => thread.unread),
    );
    const parts = [...new Set([threadId, ...matching.flatMap(thread => thread.parts ?? [thread.id])])];
    const channels = [...new Set(['orbit', ...matching.flatMap(thread => thread.channels ?? [thread.channel]).filter(Boolean)])];
    const endpoints = Array.isArray(entity.endpoints) ? entity.endpoints : [];
    return {
      id: threadId,
      parts,
      channels,
      channel: channels.length > 1 ? 'mixed' : 'orbit',
      source: 'orbit',
      entityId,
      name: entity.name,
      email: matching.find(thread => thread.email)?.email ?? '',
      preview: latestIsOrbit
        ? cleanPreview(orbit.text)
        : legacyLatest?.preview ?? 'No messages yet',
      at,
      displayTime: at ? displayTime(at) : '',
      unread: matching.some(thread => thread.unread) || orbitUnread,
      unreadCount: matching.reduce((sum, thread) => sum + (thread.unreadCount ?? 0), 0) + (orbitUnread ? 1 : 0),
      count: null,
      initials: initials(entity.name),
      avatar: avatars?.get(avatarKey(entity.name)) ?? legacyLatest?.avatar ?? null,
      detail: `${endpoints.length} endpoint${endpoints.length === 1 ? '' : 's'}`,
    };
  });
  threads = [...threads.filter(thread => !consumed.has(thread.id)), ...entityThreads];
  threads.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || String(a.id).localeCompare(String(b.id)));
  return threads;
}

/**
 * A change stream saw a message/thread/outbox write. Drop the derived summary
 * and body-search caches so the next request reads the new state; the client
 * also refreshes through the SSE event.
 */
export function invalidateThreadCaches() {
  threadCache.value = null;
  threadCache.at = 0;
  threadCache.promise = null;
  messageSearchCache.clear();
}

function refreshThreadSummaries() {
  if (threadCache.promise) return threadCache.promise;
  threadCache.promise = buildThreadSummaries()
    .then(value => {
      threadCache.value = value;
      threadCache.at = Date.now();
      threadCache.promise = null;
      return value;
    })
    .catch(error => {
      threadCache.promise = null;
      throw error;
    });
  return threadCache.promise;
}

/**
 * Cached unified list used by every paged/search request. Once warm, a request
 * never waits for the full re-index: stale data is returned immediately and the
 * cache is rebuilt in the background.
 */
export async function getThreadSummaries() {
  if (threadCache.value) {
    if (Date.now() - threadCache.at >= THREAD_CACHE_TTL) {
      refreshThreadSummaries().catch(() => undefined);
    }
    return threadCache.value;
  }
  return refreshThreadSummaries();
}

/**
 * Search inside message bodies as well as thread summaries. The result is a
 * set of thread ids; the cached summary list is then filtered by those ids.
 */
async function searchThreadIds(q) {
  const needle = normalizeSpace(q);
  if (needle.length < 2) return null;
  const cached = messageSearchCache.get(needle);
  if (cached && Date.now() - cached.at < THREAD_CACHE_TTL) return cached.ids;
  const rx = new RegExp(escapeRegex(needle), 'i');
  const db = await getDataDb();
  const [mailRows, chatRows] = await Promise.all([
    db.collection('google_items')
      .find(
        { service: 'gmail', $or: [{ title: rx }, { snippet: rx }, { from: rx }, { to: rx }, { body: rx }] },
        { projection: { from: 1, to: 1 } },
      )
      .limit(5000)
      .toArray()
      .catch(() => []),
    db.collection('facebook_messages')
      .find({ system: { $ne: true }, text: rx }, { projection: { threadKey: 1 } })
      .limit(5000)
      .toArray()
      .catch(() => []),
  ]);
  const ids = new Set();
  for (const row of mailRows) {
    const from = parseAddress(row.from);
    const to = parseAddress(row.to);
    const mine = from.email === ME || (!from.email && to.email === ME);
    const counterpart = mine ? to : from;
    const email = counterpart.email || (mine ? '' : from.email);
    if (email) ids.add(threadKeyFromEmail(email));
  }
  for (const row of chatRows) {
    if (row.threadKey) ids.add(`chat:${row.threadKey}`);
  }
  messageSearchCache.set(needle, { at: Date.now(), ids });
  if (messageSearchCache.size > 40) messageSearchCache.delete(messageSearchCache.keys().next().value);
  return ids;
}

function threadMatches(thread, needle, ids) {
  if (!needle) return true;
  const haystack = `${thread.name} ${thread.email ?? ''} ${thread.preview}`.toLowerCase();
  if (haystack.includes(needle)) return true;
  if (!ids) return false;
  return ids.has(thread.id) || (thread.parts ?? []).some(part => ids.has(part));
}

const THREAD_SORTS = {
  recent: { field: 'at', dir: -1 },
  oldest: { field: 'at', dir: 1 },
  name: { field: 'name', dir: 1 },
  'name-desc': { field: 'name', dir: -1 },
};

function threadSortValue(thread, field) {
  return field === 'name' ? String(thread.name ?? '').toLowerCase() : String(thread.at ?? '');
}

function threadAfter(thread, cursor, mode) {
  if (!cursor) return true;
  const compared = threadSortValue(thread, mode.field).localeCompare(String(cursor.v ?? ''));
  if (mode.dir < 0) {
    if (compared < 0) return true;
    if (compared > 0) return false;
  } else {
    if (compared > 0) return true;
    if (compared < 0) return false;
  }
  return String(thread.id) > String(cursor.id ?? '');
}

function compareMessages(a, b) {
  return String(a.at ?? '').localeCompare(String(b.at ?? '')) || String(a.id).localeCompare(String(b.id));
}

export async function listThreadPage({
  limit = 80,
  channel = '',
  q = '',
  cursor = '',
  sort = 'recent',
  unread = false,
} = {}) {
  const all = await getThreadSummaries();
  const mode = THREAD_SORTS[sort] ?? THREAD_SORTS.recent;
  const activeSort = THREAD_SORTS[sort] ? sort : 'recent';
  const needle = normalizeSpace(q).toLowerCase();
  const ids = needle ? await searchThreadIds(needle) : null;
  let threads = [...all];
  if (channel) threads = threads.filter(thread => thread.channel === channel || thread.channels.includes(channel));
  if (unread) threads = threads.filter(thread => thread.unread);
  if (needle) threads = threads.filter(thread => threadMatches(thread, needle, ids));
  const total = threads.length;
  threads.sort((a, b) => {
    const compared = threadSortValue(a, mode.field).localeCompare(threadSortValue(b, mode.field));
    if (compared !== 0) return mode.dir < 0 ? -compared : compared;
    return String(a.id).localeCompare(String(b.id));
  });
  const decoded = decodeCursor(cursor);
  const active = decoded?.s === activeSort ? decoded : null;
  if (active) threads = threads.filter(thread => threadAfter(thread, active, mode));
  const size = Math.max(1, Math.min(500, Math.trunc(limit) || 80));
  const hasMore = threads.length > size;
  const page = threads.slice(0, size);
  const last = page[page.length - 1];
  return {
    threads: page,
    total,
    hasMore,
    nextCursor: hasMore && last
      ? encodeCursor({ s: activeSort, v: threadSortValue(last, mode.field), id: last.id })
      : '',
  };
}

/** Backwards-compatible array helper used by the dashboard and assistant. */
export async function listThreads({ limit = 60, channel = '', q = '', sort = 'recent', unread = false } = {}) {
  return (await listThreadPage({ limit, channel, q, sort, unread })).threads;
}

export async function facebookThreadMessages(threadKey, limit, beforeSeq = null) {
  const db = await getDataDb();
  const filter = { threadKey, system: { $ne: true }, text: { $nin: [null, ''] } };
  if (Number.isFinite(beforeSeq)) filter.seq = { $lt: beforeSeq };
  const rows = await db
    .collection('facebook_messages')
    .find(
      filter,
      { projection: { text: 1, sender: 1, outgoing: 1, sentAt: 1, seq: 1, attachments: 1 } },
    )
    .sort({ seq: -1 })
    .limit(limit)
    .toArray()
    .catch(() => []);
  rows.reverse();
  return rows.map(row => ({
    id: row._id,
    channel: 'chat',
    sender: row.outgoing ? 'You' : asText(row.sender, 80) || 'Them',
    name: row.outgoing ? 'You' : asText(row.sender, 80) || 'Them',
    text: asText(row.text, 4000),
    at: iso(row.sentAt),
    displayTime: displayTime(row.sentAt),
    outgoing: Boolean(row.outgoing),
    attachments: (Array.isArray(row.attachments) ? row.attachments : [])
      .slice(0, 8)
      .map((attachment, index) => ({
        ...attachment,
        url: attachment.localPath
          ? `/api/media/message/${encodeURIComponent(row._id)}/${index}`
          : attachment.url ?? null,
        localPath: undefined,
      })),
    seq: row.seq,
  }));
}

export function emailRowToMessage(row) {
  const from = parseAddress(row.from);
  const labels = Array.isArray(row.labels) ? row.labels : [];
  const outgoing = from.email === ME || labels.includes('SENT');
  return {
    id: String(row._id),
    channel: 'email',
    sender: outgoing ? 'You' : from.name || from.email,
    name: outgoing ? 'You' : from.name || from.email,
    text: asText(row.body, 20000) || asText(row.snippet, 4000),
    subject: asText(row.title, 300),
    at: iso(row.date) ?? iso(row.createdAt),
    displayTime: displayTime(row.date ?? row.createdAt),
    outgoing,
    labels,
    unread: labels.includes('UNREAD') && labels.includes('INBOX'),
  };
}

const EMAIL_MESSAGE_PROJECTION = {
  title: 1,
  body: 1,
  from: 1,
  to: 1,
  date: 1,
  labels: 1,
  snippet: 1,
  createdAt: 1,
};

export function addressMatchers(addresses) {
  return addresses.map(address => ({ participants: asText(address).toLowerCase() }));
}

export async function emailMessagesForAddresses(addresses, limit = 80) {
  const list = [...new Set(addresses.map(address => asText(address).toLowerCase()).filter(Boolean))];
  if (!list.length) return [];
  const db = await getDataDb();
  const rows = await db
    .collection('google_items')
    .find({ service: 'gmail', participants: { $in: list } }, { projection: EMAIL_MESSAGE_PROJECTION })
    .sort({ _id: -1 })
    .limit(Math.min(limit, THREAD_MESSAGE_SCAN))
    .toArray()
    .catch(() => []);
  return rows.map(emailRowToMessage).sort(compareMessages);
}

export async function emailThreadMessages(email, limit) {
  return emailMessagesForAddresses([email], limit);
}

export async function outboxMessages(threadId, limit) {
  const db = await getDataDb();
  const rows = await db
    .collection(COLLECTIONS.osOutbox)
    .find({ threadId }, { projection: { text: 1, at: 1, name: 1, channel: 1 } })
    .sort({ at: 1 })
    .limit(limit)
    .toArray()
    .catch(() => []);
  return rows.map(row => ({
    id: String(row._id),
    channel: row.channel || channelFor(threadId),
    sender: 'You',
    name: 'You',
    text: asText(row.text, 4000),
    at: iso(row.at),
    displayTime: displayTime(row.at),
    outgoing: true,
    local: true,
  }));
}

function pageMessages(messages, limit, cursor) {
  const decoded = decodeCursor(cursor);
  let list = messages;
  if (decoded) {
    list = list.filter(message => {
      const at = String(message.at ?? '');
      const cursorAt = String(decoded.at ?? '');
      const compared = at.localeCompare(cursorAt);
      if (compared < 0) return true;
      if (compared > 0) return false;
      return String(message.id) < String(decoded.id ?? '');
    });
  }
  const size = Math.max(1, Math.min(THREAD_MESSAGE_SCAN, Math.trunc(limit) || 200));
  const hasMore = list.length > size;
  const page = hasMore ? list.slice(list.length - size) : list;
  const first = page[0];
  return {
    messages: page,
    hasMore,
    nextCursor: hasMore && first ? encodeCursor({ at: first.at ?? '', id: String(first.id) }) : '',
    total: messages.length,
  };
}

async function loadEntityThread(id) {
  const entityId = id.slice('entity:'.length);
  const entity = await getEntity(entityId).catch(() => null);
  if (!entity) return null;
  const avatars = await loadAvatarIndex().catch(() => new Map());
  const summaries = await getThreadSummaries().catch(() => []);
  const summary = summaries.find(thread => thread.id === id) ?? null;
  const parts = (summary?.parts ?? []).filter(part => part !== id && !String(part).startsWith('entity:'));
  const legacy = [];
  for (const part of parts) {
    const loaded = await loadThread(part).catch(() => null);
    if (loaded?.messages?.length) legacy.push(...loaded.messages);
  }
  const orbit = (await listEntityMessages(entityId, { limit: 2000 }).catch(() => [])).map(message => {
    const outgoing = message.direction === 'out';
    return {
      id: message.msgId,
      msgId: message.msgId,
      name: outgoing ? 'You' : entity.name,
      text: message.text,
      at: message.at,
      outgoing,
      channel: 'orbit',
      status: message.status,
      error: message.error,
      endpointId: message.endpointId,
      targets: message.targets,
      orbit: true,
      local: false,
    };
  });
  const seen = new Set();
  const messages = [...legacy, ...orbit]
    .filter(message => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      return true;
    })
    .sort(compareMessages);
  const channels = [...new Set(['orbit', ...(summary?.channels ?? ['orbit'])])];
  return {
    id,
    entityId: entity.id,
    entity: {
      id: entity.id,
      name: entity.name,
      contactId: entity.contactId,
      endpoints: entity.endpoints.map(endpoint => ({
        id: endpoint.id,
        label: endpoint.label,
        lastPushAt: endpoint.lastPushAt,
        lastDeliveryAt: endpoint.lastDeliveryAt,
        lastAttemptAt: endpoint.lastAttemptAt,
        lastError: endpoint.lastError,
      })),
    },
    channel: channels.length > 1 ? 'mixed' : 'orbit',
    channels,
    name: entity.name,
    email: summary?.email ?? '',
    initials: initials(entity.name),
    avatar: avatars.get(avatarKey(entity.name)) ?? null,
    messages,
    lastAt: messages[messages.length - 1]?.at ?? null,
  };
}

async function loadThread(id) {
  if (id.startsWith('entity:')) return loadEntityThread(id);
  const avatars = await loadAvatarIndex().catch(() => new Map());
  let channel = channelFor(id);
  let channels = [channel];
  let messages = [];
  let name = 'Conversation';
  let email = '';
  if (id.startsWith('mix:')) {
    const parts = id.slice('mix:'.length).split('|').filter(Boolean);
    const loaded = await Promise.all(parts.map(part => loadThread(part).catch(() => null)));
    const valid = loaded.filter(Boolean);
    const local = await outboxMessages(id, 2000);
    const seen = new Set();
    messages = [...valid.flatMap(thread => thread.messages), ...local]
      .filter(message => {
        if (seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      })
      .sort(compareMessages);
    name = valid.find(thread => thread.name && thread.name !== 'Conversation')?.name ?? 'Conversation';
    email = valid.find(thread => thread.email)?.email ?? '';
    channels = [...new Set(valid.flatMap(thread => thread.channels ?? [thread.channel]).filter(Boolean))];
    channel = channels.length > 1 ? 'mixed' : channels[0] ?? 'mixed';
  } else if (channel === 'chat') {
    const threadKey = id.slice('chat:'.length);
    const db = await getDataDb();
    const thread = await db.collection('facebook_threads').findOne({ threadKey }, { projection: { name: 1 } }).catch(() => null);
    name = asText(thread?.name, 120) || 'Conversation';
    messages = await facebookThreadMessages(threadKey, THREAD_MESSAGE_SCAN);
    // The contact record links the Messenger thread to their email addresses,
    // so the same conversation can show both channels in one timeline.
    const contacts = await loadContactIndex().catch(() => null);
    const addresses = contacts?.emailsByName.get(normalizeSpace(name).toLowerCase()) ?? [];
    if (addresses.length) {
      const mail = await emailMessagesForAddresses(addresses, THREAD_MESSAGE_SCAN).catch(() => []);
      if (mail.length) {
        messages = [...messages, ...mail];
        channels = ['chat', 'email'];
        channel = 'mixed';
      }
    }
  } else if (channel === 'email') {
    email = id.slice('email:'.length);
    const contacts = await loadContactIndex().catch(() => null);
    const contactName = contacts?.byEmail.get(email.toLowerCase()) ?? '';
    name = contactName || email;
    messages = await emailThreadMessages(email, THREAD_MESSAGE_SCAN);
    if (contactName) {
      const db = await getDataDb();
      const escaped = contactName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const thread = await db
        .collection('facebook_threads')
        .findOne({ name: new RegExp(`^${escaped}$`, 'i') }, { projection: { threadKey: 1 } })
        .catch(() => null);
      if (thread?.threadKey) {
        const chat = await facebookThreadMessages(thread.threadKey, THREAD_MESSAGE_SCAN);
        if (chat.length) {
          messages = [...chat, ...messages];
          channels = ['chat', 'email'];
          channel = 'mixed';
        }
      }
    }
  }
  const local = await outboxMessages(id, 2000);
  const seen = new Set();
  messages = [...messages, ...local]
    .filter(message => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      return true;
    })
    .sort(compareMessages);
  if (!name || name === 'Conversation') {
    const last = messages[messages.length - 1];
    name = last?.name && last.name !== 'You' ? last.name : email || 'Conversation';
  }
  return {
    id,
    channel,
    channels,
    name,
    email,
    initials: initials(name),
    avatar: avatars.get(avatarKey(name)) ?? null,
    messages,
    lastAt: messages[messages.length - 1]?.at ?? null,
  };
}

/**
 * Thread detail page. The initial request returns the newest `limit` messages;
 * pass the returned `nextCursor` to load older messages.
 */
export async function getThread(id, { limit = 200, cursor = '' } = {}) {
  const thread = await loadThread(id);
  const page = pageMessages(thread.messages, limit, cursor);
  await markThreadRead(id).catch(() => undefined);
  return {
    ...thread,
    messages: page.messages,
    count: page.total,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

export async function sendMessage({ threadId, text, name = '', channel = '' } = {}) {
  const message = asText(text, 4000);
  if (!threadId || !message) throw new Error('A thread and message are required');
  await ensureDataCollections();
  const db = await getDataDb();
  const doc = {
    threadId,
    channel: channel || channelFor(threadId),
    name: asText(name, 160),
    text: message,
    at: new Date(),
    outgoing: true,
  };
  const result = await db.collection(COLLECTIONS.osOutbox).insertOne(doc);
  messageSearchCache.clear();
  // Update the warm summary in place so the conversation list reflects a sent
  // reply without rebuilding the entire index.
  if (threadCache.value) {
    const at = doc.at.toISOString();
    const target = threadCache.value.find(thread => thread.id === threadId || thread.parts?.includes(threadId));
    if (target) {
      target.preview = cleanPreview(message);
      target.at = at;
      target.displayTime = displayTime(doc.at);
      threadCache.value.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || String(a.id).localeCompare(String(b.id)));
    }
  }
  return { ...doc, id: String(result.insertedId), at: doc.at.toISOString() };
}
