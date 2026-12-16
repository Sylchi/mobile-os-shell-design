import { COLLECTIONS, getDataDb } from '../mongo.server.js';
import { displayTime } from '../format.js';
import { asText, cleanPreview, iso, parseAddress } from './shared.server.js';
import { listThreads } from './inbox.server.js';
import { listCalendar } from './people.server.js';
import { listPhotos } from './library.server.js';

/** Home-screen and system surfaces: notifications, counts and dashboard. */

export async function listNotifications({ limit = 12 } = {}) {
  const [emailRows, chatRows, dismissedRow] = await Promise.all([
    (async () => {
      const db = await getDataDb();
      return db.collection('google_items')
        .find(
          { service: 'gmail', labels: 'UNREAD' },
          { projection: { title: 1, from: 1, date: 1, snippet: 1, createdAt: 1 } },
        )
        .sort({ _id: -1 })
        .limit(limit)
        .toArray()
        .catch(() => []);
    })(),
    (async () => {
      const db = await getDataDb();
      return db.collection('facebook_messages')
        .find(
          { system: { $ne: true }, outgoing: false, text: { $nin: [null, ''] } },
          { projection: { text: 1, sender: 1, threadName: 1, sentAt: 1 } },
        )
        .sort({ sentAt: -1 })
        .limit(limit)
        .toArray()
        .catch(() => []);
    })(),
    (async () => {
      const db = await getDataDb();
      return db.collection(COLLECTIONS.osState)
        .find({ _id: { $in: ['notifications-dismissed', 'notifications-cleared-at'] } })
        .toArray()
        .catch(() => []);
    })(),
  ]);
  const notificationState = new Map(dismissedRow.map(row => [row._id, row.value]));
  const dismissed = new Set(
    (Array.isArray(notificationState.get('notifications-dismissed'))
      ? notificationState.get('notifications-dismissed')
      : []).map(String),
  );
  const clearedAt = Date.parse(notificationState.get('notifications-cleared-at') ?? '');
  const notifications = [
    ...emailRows.map(row => {
      const from = parseAddress(row.from);
      return {
        id: `email:${row._id}`,
        app: 'Mail',
        title: from.name || from.email || 'Email',
        text: asText(row.title, 300) || cleanPreview(row.snippet, 200),
        at: iso(row.date) ?? iso(row.createdAt),
        displayTime: displayTime(row.date ?? row.createdAt),
        icon: 'mail',
      };
    }),
    ...chatRows.map(row => ({
      id: `chat:${row._id}`,
      app: 'Messages',
      title: asText(row.threadName, 160) || asText(row.sender, 160) || 'Message',
      text: cleanPreview(row.text, 240),
      at: iso(row.sentAt),
      displayTime: displayTime(row.sentAt),
      icon: 'message',
    })),
  ];
  notifications.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  return notifications
    .filter(note => {
      if (dismissed.has(note.id)) return false;
      const at = Date.parse(note.at ?? '');
      return !(Number.isFinite(clearedAt) && Number.isFinite(at) && at <= clearedAt);
    })
    .slice(0, limit);
}

const statsCache = { at: 0, value: null };

/** Drop the cached counts after a data write. */
export function invalidateStatsCache() {
  statsCache.at = 0;
  statsCache.value = null;
}

export async function getStats() {
  if (statsCache.value && Date.now() - statsCache.at < 60_000) return statsCache.value;
  const db = await getDataDb();
  // `estimatedDocumentCount` reads collection metadata, which keeps the giant
  // wiki and document collections from scanning tens of gigabytes per request.
  const counts = await Promise.all([
    db.collection('facebook_messages').estimatedDocumentCount().catch(() => 0),
    db.collection('facebook_threads').countDocuments({ empty: { $ne: true } }).catch(() => 0),
    db.collection('google_items').countDocuments({ service: 'gmail' }).catch(() => 0),
    db.collection('google_items').countDocuments({ service: 'contacts' }).catch(() => 0),
    db.collection('google_items').countDocuments({ service: 'calendar' }).catch(() => 0),
    db.collection('google_items').countDocuments({ service: 'photos' }).catch(() => 0),
    db.collection('google_items').countDocuments({ service: 'drive' }).catch(() => 0),
    db.collection('wiki_articles').estimatedDocumentCount().catch(() => 0),
    db.collection('docs').estimatedDocumentCount().catch(() => 0),
    db.collection('secrets').estimatedDocumentCount().catch(() => 0),
  ]);
  const [messages, threads, gmail, contacts, calendar, photos, drive, wiki, docs, secrets] = counts;
  let dataSize = null;
  let storageSize = null;
  try {
    const stats = await db.command({ dbStats: 1 });
    dataSize = stats.dataSize ?? null;
    storageSize = stats.storageSize ?? null;
  } catch {
    // Stats are optional.
  }
  const value = {
    counts: {
      messages,
      threads: threads + (gmail ? 1 : 0),
      gmail,
      contacts,
      calendar,
      photos,
      drive,
      wiki,
      docs,
      secrets,
    },
    dataSize,
    storageSize,
    database: db.databaseName,
  };
  statsCache.at = Date.now();
  statsCache.value = value;
  return value;
}

export async function getDashboard() {
  const [threads, calendar, photos, stats] = await Promise.all([
    listThreads({ limit: 8 }).catch(() => []),
    listCalendar({ limit: 6 }).catch(() => []),
    listPhotos({ limit: 4 }).catch(() => []),
    getStats().catch(() => null),
  ]);
  const now = new Date();
  const upcoming = calendar.filter(event => event.start && new Date(event.start) >= new Date(now.toDateString()));
  const unread = threads.reduce((sum, thread) => sum + (thread.unreadCount ?? 0), 0);
  return {
    threads,
    upcoming: upcoming.slice(0, 4),
    photos,
    unread,
    stats,
    generatedAt: now.toISOString(),
  };
}
