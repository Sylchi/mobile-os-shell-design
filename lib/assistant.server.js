import { getDataDb, getDb } from './mongo.server.js';
import { std } from './quickjs.manifest.js';
import { spawnSync } from './quickjs.manifest.js';
import { getStats } from './data/overview.server.js';
import { readSystemInfo } from './system-core.mjs';
import { listThreads } from './data/inbox.server.js';
import { listCalendar } from './data/people.server.js';
import { searchDocs, searchWiki, getWikiArticle } from './data/library.server.js';

const asText = (v, max = 0) => {
  if (v == null) return '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return max > 0 ? s.slice(0, max) : s;
};
const lc = (v) => asText(v).toLowerCase();
const fmtDate = (v) => {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const summary = (text, max = 420) => {
  const v = asText(text).replace(/\s+/g, ' ');
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
};

async function count(col, filter = {}) {
  const db = await getDataDb();
  return db.collection(col).countDocuments(filter).catch(() => 0);
}

async function recent(col, filter = {}, projection = {}, limit = 8, sort = { _id: -1 }) {
  const db = await getDataDb();
  return db.collection(col).find(filter, { projection }).sort(sort).limit(limit).toArray().catch(() => []);
}

async function dbOverview() {
  const [stats, osStateRows, ingestStatus, ingestAccounts, system] = await Promise.all([
    getStats().catch(() => null),
    recent('os_state', {}, { value: 1, updatedAt: 1 }, 50, { _id: 1 }),
    recent('ingest_status', {}, {}, 20, { _id: 1 }),
    recent('ingest_accounts', {}, { provider: 1, label: 1, scopes: 1, updatedAt: 1 }, 20, { _id: 1 }),
    readSystemInfo().catch(() => null),
  ]);

  let orbit = null;
  try {
    const odb = await getDb();
    const events = odb.collection('events');
    const [cmdN, evtN, latestEvent] = await Promise.all([
      events.countDocuments({ type: 'command.requested' }).catch(() => 0),
      events.estimatedDocumentCount().catch(() => 0),
      events.find({}, { projection: { type: 1, at: 1, source: 1 } }).sort({ _id: -1 }).limit(5).toArray().catch(() => []),
    ]);
    orbit = { commands: cmdN, events: evtN, latestEvent: latestEvent.map(e => ({ type: e.type, at: e.at, source: e.source })) };
  } catch {
    orbit = null;
  }

  return { stats, osStateKeys: osStateRows.map(r => r._id), ingestStatus, ingestAccounts, system, orbit };
}

function scoreHit(q, fields) {
  const hay = lc(fields.join(' '));
  let score = 0;
  for (const token of q.split(/\s+/).filter(Boolean)) {
    if (hay.includes(token)) score += 1;
  }
  return score;
}

async function searchPeople(topic, limit = 8) {
  const db = await getDataDb();
  const rx = new RegExp(topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const rows = await db.collection('google_items').find(
    { service: 'contacts', $or: [{ title: rx }, { 'emails.value': rx }, { 'phones.value': rx }, { name: rx }] },
    { projection: { title: 1, name: 1, emails: 1, phones: 1, updatedAt: 1 } },
  ).limit(limit).toArray().catch(() => []);
  return rows.map(r => ({
    title: asText(r.title || r.name, 120) || 'Contact',
    detail: [ ...(Array.isArray(r.phones) ? r.phones.map(p => p?.value || p) : []), ...(Array.isArray(r.emails) ? r.emails.map(e => e?.value || e) : []) ].filter(Boolean).slice(0,3).map(v=>asText(v,80)).join(' · ') || 'no details',
    updatedAt: r.updatedAt,
  }));
}

async function searchMessages(topic, limit = 8) {
  const db = await getDataDb();
  const rx = new RegExp(topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const rows = await db.collection('facebook_messages').find(
    { $or: [{ text: rx }, { sender: rx }, { threadName: rx }] },
    { projection: { text: 1, sender: 1, threadName: 1, sentAt: 1, threadKey: 1, outgoing: 1 } },
  ).sort({ sentAt: -1 }).limit(limit).toArray().catch(() => []);
  return rows.map(r => ({
    title: asText(r.threadName || r.sender || r.threadKey, 100),
    detail: `${r.outgoing ? 'out' : 'in'} · ${fmtDate(r.sentAt)} · ${summary(r.text, 140)}`,
  }));
}

async function searchMail(topic, limit = 8) {
  const db = await getDataDb();
  const rx = new RegExp(topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const rows = await db.collection('google_items').find(
    { service: 'gmail', $or: [{ title: rx }, { snippet: rx }, { from: rx }, { to: rx }] },
    { projection: { title: 1, from: 1, date: 1, snippet: 1 } },
  ).sort({ date: -1 }).limit(limit).toArray().catch(() => []);
  return rows.map(r => ({ title: asText(r.title, 120) || '(no subject)', detail: `${fmtDate(r.date)} · ${asText(r.from,80)} · ${summary(r.snippet, 120)}` }));
}

async function searchFiles(topic, limit = 8) {
  const db = await getDataDb();
  const rx = new RegExp(topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const rows = await db.collection('google_items').find(
    { service: 'drive', $or: [{ title: rx }, { mimeType: rx }] },
    { projection: { title: 1, mimeType: 1, modifiedTime: 1 } },
  ).sort({ _id: -1 }).limit(limit).toArray().catch(() => []);
  return rows.map(r => ({ title: asText(r.title, 120), detail: `${asText(r.mimeType,60)} · ${fmtDate(r.modifiedTime)}` }));
}

function cleanTopic(question) {
  return question
    .replace(/^(what|who|where|when|why|how|show|find|search|list)\s+(is|are|was|were|does|do|can|my|the|about)?\s*/i, '')
    .replace(/^(tell me about|look up|find|search for)\s+/i, '')
    .replace(/[?.!,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function readOpenCodeSessions(limit = 8) {
  const dbPath = (std.getenv('OPENCODE_DB') || '/home/ken/.local/share/opencode/opencode.db');
  const root = (std.getenv('PWD') || '/home/ken/mobile-os-shell-design');
  const sql = `
    select id, title, directory, time_updated
    from session
    where directory like '%mobile-os-shell-design%'
    order by time_updated desc
    limit ${Math.max(1, Math.min(20, Number(limit) || 8))};
  `;
  const r = spawnSync(['sqlite3', '-readonly', '-json', dbPath, sql], { timeout: 2000 });
  if (!r.ok) return { available: false, error: asText(r.stderr || r.error, 200), sessions: [] };
  try {
    const sessions = JSON.parse(r.stdout || '[]');
    return { available: true, dbPath, root, sessions };
  } catch {
    return { available: false, error: 'invalid sqlite json', sessions: [] };
  }
}

function readOpenCodeMessages(sessionId, limit = 10) {
  const dbPath = (std.getenv('OPENCODE_DB') || '/home/ken/.local/share/opencode/opencode.db');
  const safeId = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return { available: false, error: 'bad session id', messages: [] };
  const sql = `
    select id, session_id, time_created, substr(data,1,1200) as data
    from message
    where session_id = '${safeId}'
    order by time_created desc
    limit ${Math.max(1, Math.min(30, Number(limit) || 10))};
  `;
  const r = spawnSync(['sqlite3', '-readonly', '-json', dbPath, sql], { timeout: 2000 });
  if (!r.ok) return { available: false, error: asText(r.stderr || r.error, 200), messages: [] };
  try {
    const rows = JSON.parse(r.stdout || '[]');
    const messages = rows.map(row => {
      let data = null;
      try { data = JSON.parse(row.data); } catch { data = { raw: row.data }; }
      return { id: row.id, sessionID: row.session_id, timeCreated: row.time_created, role: data?.role, agent: data?.agent, model: data?.model, summary: data?.summary };
    });
    return { available: true, sessionID: safeId, messages };
  } catch {
    return { available: false, error: 'invalid sqlite json', messages: [] };
  }
}

export async function getAssistantState({ sessionID = '', limit = 8 } = {}) {
  const [overview, opencode] = await Promise.all([dbOverview(), Promise.resolve(readOpenCodeSessions(limit))]);
  const selected = sessionID ? readOpenCodeMessages(sessionID, limit) : null;
  return { overview, opencode, selectedSession: selected, collectedAt: new Date().toISOString() };
}


export async function buildAssistantAnswer(question, now = new Date()) {
  const q = lc(question);
  const topic = cleanTopic(question);

  if (/opencode|session|agent|what.*you.*doing|what.*i.*asked|last.*session|current.*work/.test(q)) {
    const sessions = readOpenCodeSessions(6);
    const bullets = [];
    if (sessions.sessions?.length) {
      for (const s of sessions.sessions.slice(0, 6)) {
        bullets.push(`${s.id} · ${asText(s.title,80) || 'session'} · ${fmtDate(s.time_updated)} · ${asText(s.directory,60)}`);
      }
    } else {
      bullets.push(sessions.error ? `OpenCode session DB unavailable: ${sessions.error}` : 'No OpenCode sessions found.');
    }
    return {
      title: 'OpenCode sessions (local)',
      body: 'Read directly from the local OpenCode sqlite DB when available.',
      bullets,
      sources: [{ label: 'OpenCode', detail: sessions.dbPath || '~/.local/share/opencode/opencode.db' }],
    };
  }

  // State / "what do you know" / DB-grounded overview.
  if (/what.*(know|have|data|database|db|state|stored|indexed|collected)|overview|status|inventory|how much data|what'?s in/.test(q)) {
    const o = await dbOverview();
    const s = o.stats;
    const bullets = [];
    if (s) bullets.push(
      `${s.counts.messages.toLocaleString()} FB messages, ${s.counts.gmail.toLocaleString()} Gmail, ${s.counts.contacts.toLocaleString()} contacts, ${s.counts.calendar.toLocaleString()} calendar, ${s.counts.photos.toLocaleString()} photos, ${s.counts.drive.toLocaleString()} drive files`,
      `${s.counts.wiki.toLocaleString()} wiki articles, ${s.counts.docs.toLocaleString()} docs, ${s.counts.secrets.toLocaleString()} secrets`,
      `DB ${s.database} · data ${(Number(s.dataSize||0)/1024/1024/1024).toFixed(2)} GB · storage ${(Number(s.storageSize||0)/1024/1024/1024).toFixed(2)} GB`,
    );
    if (o.ingestAccounts?.length) bullets.push(`accounts: ${o.ingestAccounts.map(a=>a._id).join(', ')}`);
    if (o.ingestStatus?.length) bullets.push(`ingest: ${o.ingestStatus.map(r=>`${r._id}=${r.state}`).slice(0,6).join(' · ')}`);
    if (o.osStateKeys?.length) bullets.push(`os_state keys: ${o.osStateKeys.slice(0,12).join(', ')}${o.osStateKeys.length>12?'…':''}`);
    if (o.system) bullets.push(`host ${o.system.host} · uptime ${Math.round((o.system.uptimeSeconds||0)/3600)}h · mem ${o.system.memory?.usedPercent ?? '?'}% · load ${o.system.load ?? '?'}`);
    if (o.orbit) bullets.push(`orbit bus: ${o.orbit.commands} commands, ${o.orbit.events} events`);
    return {
      title: 'Local state (from Mongo)',
      body: 'This answer is read from the local database and system interfaces on this machine. No guessing.',
      bullets,
      sources: [{ label: 'MongoDB', detail: s?.database || 'db' }, { label: 'System', detail: '/proc + /sys + bus' }],
    };
  }

  if (/unread|inbox|message|chat|messenger|conversation/.test(q) && !/email address|contact/.test(q)) {
    const threads = await listThreads({ limit: 12 }).catch(() => []);
    const unread = threads.filter(t => (t.unreadCount || 0) > 0);
    const shown = (unread.length ? unread : threads).slice(0, 8);
    return {
      title: unread.length ? `${unread.length} unread conversations` : 'Recent conversations',
      body: 'Read from local message/thread collections.',
      bullets: shown.map(t => `${t.name || t.id} · ${t.displayTime || fmtDate(t.at)} · ${summary(t.preview, 100)}`),
      sources: [{ label: 'MongoDB', detail: `${threads.length} threads loaded` }],
    };
  }

  if (/calendar|schedule|meeting|agenda|today|tomorrow|appointment|event/.test(q)) {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const events = await listCalendar({ from: from.toISOString(), limit: 20 }).catch(() => []);
    return {
      title: events.length ? `Upcoming calendar (${events.length})` : 'Calendar',
      body: events.length ? 'Read from cached Google calendar items.' : 'No upcoming cached events found.',
      bullets: events.slice(0, 8).map(e => `${e.allDay ? fmtDate(e.start).slice(0,6) : fmtDate(e.start)} · ${asText(e.title,120)}`),
      sources: [{ label: 'MongoDB', detail: 'google_items/calendar' }],
    };
  }

  if (/system|battery|memory|cpu|load|uptime|brightness|temperature|host|bus/.test(q)) {
    const system = await readSystemInfo().catch(() => null);
    const bullets = [];
    if (system) {
      if (system.battery?.percent != null) bullets.push(`Battery ${system.battery.percent}% ${system.battery.status || ''}`.trim());
      if (system.backlight?.percent != null) bullets.push(`Brightness ${system.backlight.percent}% (${system.backlight.device || 'backlight'})`);
      if (system.memory?.usedPercent != null) bullets.push(`Memory ${system.memory.usedPercent}% used`);
      if (system.temperatureC != null) bullets.push(`Temperature ${system.temperatureC}°C`);
      bullets.push(`Host ${system.host} · uptime ${Math.round((system.uptimeSeconds||0)/3600)}h · load ${system.load ?? '?'} · cores ${system.cores ?? '?'}`);
    }
    return { title: 'System state', body: 'Live local system state.', bullets, sources: [{ label: 'System', detail: '/proc + /sys + Mongo bus' }] };
  }

  if (/opencode|session|agent|codex|work log|what changed/.test(q)) {
    const sessions = readOpenCodeSessions(8);
    const bullets = (sessions.sessions || []).slice(0, 8).map(s => `${s.id} · ${asText(s.title,80) || 'session'} · ${fmtDate(s.time_updated)} · ${asText(s.directory,60)}`);
    if (!bullets.length) bullets.push(sessions.error ? `OpenCode session DB unavailable: ${sessions.error}` : 'No OpenCode sessions found.');
    // also expose latest session messages summary
    const latest = sessions.sessions?.[0]?.id;
    if (latest) {
      const msgs = readOpenCodeMessages(latest, 3);
      for (const m of (msgs.messages || []).slice(0,2)) bullets.push(`last msg · ${m.role || '?'} · ${fmtDate(m.timeCreated)} · ${asText(m.model?.modelID || m.agent || '', 40)}`);
    }
    return { title: 'OpenCode sessions (local)', body: 'Read directly from local OpenCode sqlite DB.', bullets, sources: [{ label: 'OpenCode', detail: sessions.dbPath || '~/.local/share/opencode/opencode.db' }] };
  }

  // Repository/source questions need OpenCode (tools + reasoning), not a
  // keyword hit in the personal document corpus.
  if (/\b(source code|codebase|repo|repository|git diff|the code|code quality|analy[sz]e .*\bcode\b|review .*\bcode\b|read .*\bsource\b|refactor|dead code|bug in|function implementation)\b/.test(q)) {
    return {
      title: 'OpenCode unavailable',
      body: 'Reading and analyzing source code needs the OpenCode assistant, which is unavailable right now. Local fallback only answers stored-data lookups (inbox, calendar, system, contacts, files, wiki/docs).',
      bullets: [],
      sources: [{ label: 'Assistant', detail: 'local fallback' }],
    };
  }

  // Generic local search across real collections. Long conversational prompts
  // without explicit search intent must not dump keyword-matched docs/wiki hits.
  const topicWords = topic ? topic.split(/\s+/).filter(Boolean) : [];
  const explicitSearch = /\b(search|find|look ?up|locate)\b/.test(q);
  const searchableTopic = Boolean(topic) && (topicWords.length <= 5 || explicitSearch);
  if (searchableTopic) {
    const [people, msgs, mail, files, wiki, docs] = await Promise.all([
      searchPeople(topic, 5),
      searchMessages(topic, 5),
      searchMail(topic, 5),
      searchFiles(topic, 5),
      searchWiki(topic, 5).catch(() => []),
      searchDocs(topic, 5).catch(() => []),
    ]);
    const sections = [];
    if (people.length) sections.push(...people.map(x => `Contact · ${x.title} · ${x.detail}`));
    if (msgs.length) sections.push(...msgs.map(x => `Message · ${x.title} · ${x.detail}`));
    if (mail.length) sections.push(...mail.map(x => `Mail · ${x.title} · ${x.detail}`));
    if (files.length) sections.push(...files.map(x => `File · ${x.title} · ${x.detail}`));
    if (wiki.length) sections.push(...wiki.map(x => `Wiki · ${asText(x.title,120)}`));
    if (docs.length) sections.push(...docs.map(x => `Doc · ${asText(x.title,120)} · ${asText(x.source,40)}`));

    if (sections.length) {
      return {
        title: `Found local matches for “${topic}”`,
        body: 'Results come from local Mongo collections (contacts/messages/mail/files/wiki/docs).',
        bullets: sections.slice(0, 12),
        sources: [{ label: 'MongoDB', detail: 'local search' }],
      };
    }

    const article = await getWikiArticle({ title: topic }).catch(() => null);
    if (article) {
      return { title: article.title, body: summary(article.text), bullets: [`${(article.chars||0).toLocaleString()} chars · offline wiki`], sources: [{ label: 'Wikipedia', detail: 'MongoDB' }] };
    }
  }

  const o = await dbOverview().catch(() => null);
  return {
    title: 'Local assistant',
    body: topic
      ? searchableTopic
        ? `No local matches for “${topic}”. Ask for inbox, calendar, system, files, contacts, wiki/docs, or DB overview.`
        : 'This needs the OpenCode assistant, which is unavailable right now. Local fallback only answers stored-data lookups (inbox, calendar, system, contacts, files, wiki/docs).'
      : 'Ask about data already stored on this machine.',
    bullets: o?.stats ? [`${o.stats.counts.messages.toLocaleString()} messages`, `${o.stats.counts.gmail.toLocaleString()} emails`, `${o.stats.counts.wiki.toLocaleString()} wiki articles`, `${o.stats.counts.docs.toLocaleString()} docs`] : [],
    sources: [{ label: 'MongoDB', detail: 'local' }],
  };
}
