/**
 * Sigil modes for the omnibar input row.
 *
 * Every mode maps to a real source and handler:
 *   ~  Orbit     recent asks + the assistant stream
 *   !  Console   Console command history + evaluate JS in the Console app
 *   #  Phone     contacts/entities by name or phone + the call handler
 *   @  Handle    contacts/entities by email, name, social URL or endpoint id
 *   /  Commands  apps + recent command history + the local command handlers
 *
 * Pure helpers live here so search/ranking can be tested in Node without Lit
 * or a DOM; the omnibar adds the actual suggestions, actions and notices.
 */
import { scoreMatch } from './omnibar-text.js';

export const OMNIBAR_MODES = [
  {
    id: 'orbit',
    sigil: '~',
    label: 'Orbit',
    description: 'Ask Orbit',
    placeholder: 'Ask Orbit a question…',
    source: 'Recent asks and the assistant',
  },
  {
    id: 'console',
    sigil: '!',
    label: 'Console',
    description: 'Run JavaScript in Console',
    placeholder: 'Run JavaScript in the Console app…',
    source: 'Console command history',
  },
  {
    id: 'phone',
    sigil: '#',
    label: 'Phone',
    description: 'Find a contact or number to call',
    placeholder: 'Search a name or phone number to call…',
    source: 'Contacts and Orbit entities',
  },
  {
    id: 'handle',
    sigil: '@',
    label: 'Handle',
    description: 'Find a name, email or social handle',
    placeholder: 'Find a name, email, URL or social handle…',
    source: 'Contact emails, names, URLs and endpoint ids',
  },
  {
    id: 'commands',
    sigil: '/',
    label: 'Commands',
    description: 'Open an app or run a command',
    placeholder: 'Open an app or run a command…',
    source: 'Apps and recent commands',
  },
];

export const DEFAULT_MODE_ID = 'orbit';

const MODE_BY_SIGIL = new Map(OMNIBAR_MODES.map(mode => [mode.sigil, mode]));
const MODE_BY_ID = new Map(OMNIBAR_MODES.map(mode => [mode.id, mode]));
const SIGIL_PATTERN = /^\s*([~!#@/])([\s\S]*)$/;

export function modeById(id) {
  return MODE_BY_ID.get(id) ?? null;
}

export function modeBySigil(sigil) {
  return MODE_BY_SIGIL.get(String(sigil ?? '')) ?? null;
}

/**
 * Parse a draft into its explicit mode (if it starts with a sigil) and the
 * query after it. Without a sigil the shell keeps its smart default: app and
 * command matches first, then the assistant.
 */
export function parseModeInput(raw) {
  const value = String(raw ?? '');
  const match = value.match(SIGIL_PATTERN);
  if (match) {
    const mode = MODE_BY_SIGIL.get(match[1]);
    if (mode) {
      return {
        explicit: true,
        modeId: mode.id,
        sigil: mode.sigil,
        query: match[2].trim(),
        raw: value,
      };
    }
  }
  return {
    explicit: false,
    modeId: DEFAULT_MODE_ID,
    sigil: '',
    query: value.trim(),
    raw: value,
  };
}

/** Clicking a mode control inserts/replaces its sigil; clicking it again removes it. */
export function applyModeSigil(raw, sigil) {
  const mode = MODE_BY_SIGIL.get(String(sigil ?? ''));
  if (!mode) return String(raw ?? '');
  const parsed = parseModeInput(raw);
  if (parsed.explicit && parsed.sigil === mode.sigil) return parsed.query;
  return `${mode.sigil}${parsed.query}`;
}

function text(value) {
  return String(value ?? '').trim();
}

function listStrings(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const candidate =
        typeof item === 'string' || typeof item === 'number'
          ? item
          : item && typeof item === 'object'
            ? item.value ?? item.id ?? item.label ?? item.url ?? ''
            : '';
      const clean = text(candidate);
      if (clean) out.push(clean);
    }
    return out;
  }
  const single = text(value);
  return single ? [single] : [];
}

function unique(values) {
  return [...new Set(values.map(text).filter(Boolean))];
}

function contactIdOf(contact) {
  return text(contact?.id ?? contact?._id ?? contact?.contactId);
}

function entityIdOf(entity) {
  return text(entity?.id ?? entity?._id);
}

function contactNameOf(contact) {
  return text(contact?.name ?? contact?.title) || 'Unnamed contact';
}

function entityNameOf(entity) {
  return text(entity?.name ?? entity?.title) || 'Unnamed';
}

function contactPhones(contact) {
  return unique([...listStrings(contact?.phones), ...listStrings(contact?.phone)]);
}

function contactEmails(contact) {
  return unique([...listStrings(contact?.emails), ...listStrings(contact?.email)]);
}

function contactUrls(contact) {
  return unique([
    ...listStrings(contact?.urls),
    ...listStrings(contact?.url),
    ...listStrings(contact?.social),
    ...listStrings(contact?.socials),
    ...listStrings(contact?.handles),
  ]);
}

function entitiesOfContact(contact) {
  return Array.isArray(contact?.endpoints) ? contact.endpoints : [];
}

function phoneDigits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

function phoneScore(phone, query) {
  const p = phoneDigits(phone);
  const q = phoneDigits(query);
  if (p.length < 2 || q.length < 2) return -1;
  if (p === q) return 1100;
  if (p.endsWith(q)) return 980 - Math.min(60, p.length - q.length) * 2;
  if (p.startsWith(q)) return 920 - Math.min(60, p.length - q.length) * 2;
  if (p.includes(q)) return 820 - Math.min(80, p.indexOf(q) * 2);
  return -1;
}

function urlHandle(value) {
  const raw = text(value);
  if (!raw) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    const parts = url.pathname.split('/').filter(Boolean);
    if (!parts.length) return url.hostname.replace(/^www\./i, '');
    return decodeURIComponent(parts[parts.length - 1]).replace(/^[@~]/, '');
  } catch {
    const parts = raw.replace(/[?#].*$/, '').split('/').filter(Boolean);
    return (parts[parts.length - 1] || raw).replace(/^[@~]/, '');
  }
}

function bareHandle(value) {
  return text(value).replace(/^[@~]/, '');
}

function socialTokens(contact) {
  const values = [];
  const addHandle = value => {
    const raw = text(value);
    if (!raw) return;
    values.push(raw);
    const bare = bareHandle(rawHandleSafe(raw));
    if (bare) values.push(bare, `@${bare}`);
  };
  for (const key of ['handles', 'socials', 'social', 'username', 'usernames']) {
    for (const value of listStrings(contact?.[key])) addHandle(value);
  }
  if (contact && typeof contact === 'object') {
    for (const [key, value] of Object.entries(contact)) {
      if (/^(?:twitter|github|instagram|mastodon|linkedin|tiktok|telegram|signal|whatsapp)$/i.test(key)) {
        for (const item of listStrings(value)) addHandle(item);
      }
    }
  }
  for (const url of contactUrls(contact)) {
    values.push(url, urlHandle(url));
  }
  return unique(values.map(value => (value.includes('/') ? value : bareHandle(value))).concat(values));
}

function rawHandleSafe(value) {
  const raw = text(value);
  if (!raw) return '';
  if (/^[@~]/.test(raw)) return bareHandle(raw);
  if (/^(?:https?:\/\/|www\.)/i.test(raw) || raw.includes('/')) return urlHandle(raw);
  return raw;
}

function entityTokens(entity) {
  const values = [];
  for (const endpoint of entity?.endpoints ?? []) {
    values.push(text(endpoint?.id), text(endpoint?.label));
  }
  return unique(values);
}

/** Flatten contacts and entities into one directory without duplicate links. */
export function buildDirectory({ contacts = [], entities = [] } = {}) {
  const contactList = Array.isArray(contacts) ? contacts.filter(Boolean) : [];
  const entityList = Array.isArray(entities) ? entities.filter(Boolean) : [];
  const contactsById = new Map();
  const contactsByEntity = new Map();
  for (const contact of contactList) {
    const id = contactIdOf(contact);
    if (id) contactsById.set(id, contact);
    const entityId = text(contact?.entityId);
    if (entityId) contactsByEntity.set(entityId, contact);
  }
  const usedContacts = new Set();
  const entries = [];
  const push = (entity, contact) => {
    const id = entityIdOf(entity);
    const contactId = contactIdOf(contact);
    const endpoints = Array.isArray(entity?.endpoints) ? entity.endpoints : entitiesOfContact(contact);
    const phones = contactPhones(contact);
    const emails = contactEmails(contact);
    const urls = contactUrls(contact);
    const handles = unique([
      ...socialTokens(contact),
      ...entityTokens(entity),
      ...emails.map(email => email.split('@')[0]),
    ]);
    entries.push({
      key: id ? `entity:${id}` : `contact:${contactId}`,
      type: id ? 'entity' : 'contact',
      entity: entity || null,
      contact: contact || null,
      entityId: id,
      contactId,
      name: entity ? entityNameOf(entity) : contactNameOf(contact),
      phones,
      emails,
      urls,
      handles,
      endpoints,
      endpointIds: unique((Array.isArray(entity?.endpoints) ? entity.endpoints : []).map(item => item?.id)),
      endpointLabels: unique((Array.isArray(entity?.endpoints) ? entity.endpoints : []).map(item => item?.label)),
      callable: endpoints.length > 0,
      kind: text(entity?.kind) || (contact ? 'contact' : ''),
    });
  };
  for (const entity of entityList) {
    let contact = null;
    const contactId = text(entity?.contactId);
    if (contactId) contact = contactsById.get(contactId) ?? null;
    if (!contact) {
      const id = entityIdOf(entity);
      if (id) contact = contactsByEntity.get(id) ?? null;
    }
    if (contact) usedContacts.add(contactIdOf(contact));
    push(entity, contact);
  }
  for (const contact of contactList) {
    const id = contactIdOf(contact);
    if (id && usedContacts.has(id)) continue;
    const linkedId = text(contact?.entityId);
    if (linkedId && entityList.some(entity => entityIdOf(entity) === linkedId)) continue;
    if (id) usedContacts.add(id);
    push(null, contact);
  }
  return entries;
}

function reachDetail(entry) {
  if (!entry.entity) return 'Directory contact · Open People';
  if (!entry.callable) return 'No Orbit card yet · Open People';
  return `${entry.endpoints.length} Orbit endpoint${entry.endpoints.length === 1 ? '' : 's'}`;
}

function detailLine(parts) {
  return unique(parts).join(' · ');
}

/** Search the phone directory by name or number. */
export function searchPhoneCandidates({ contacts = [], entities = [], query = '', limit = 8 } = {}) {
  const directory = buildDirectory({ contacts, entities });
  const needle = text(query);
  const hasDigits = phoneDigits(needle).length >= 2;
  const results = [];
  for (const entry of directory) {
    let best = -1;
    if (needle) {
      best = Math.max(
        scoreMatch(entry.name, needle),
        scoreMatch(entry.kind, needle) * 0.4,
      );
      if (hasDigits) {
        for (const phone of entry.phones) {
          best = Math.max(best, phoneScore(phone, needle));
        }
      }
    } else {
      best = 0;
    }
    if (best < 0) continue;
    const primaryPhone = entry.phones[0] || '';
    results.push({
      entry,
      score: best,
      candidate: {
        key: entry.key,
        type: entry.type,
        entityId: entry.entityId,
        contactId: entry.contactId,
        entity: entry.entity,
        contact: entry.contact,
        name: entry.name,
        phones: entry.phones,
        emails: entry.emails,
        callable: entry.callable,
        detail: detailLine([primaryPhone, entry.contact?.detail, reachDetail(entry)]),
      },
    });
  }
  return results
    .sort((a, b) => b.score - a.score || a.candidate.name.localeCompare(b.candidate.name))
    .slice(0, Math.max(0, Number(limit) || 8))
    .map(item => item.candidate);
}

/** Search contacts/entities by name, email, social handle/URL or endpoint id. */
export function searchHandleCandidates({ contacts = [], entities = [], query = '', limit = 8 } = {}) {
  const directory = buildDirectory({ contacts, entities });
  const needle = text(query);
  const results = [];
  for (const entry of directory) {
    let best = -1;
    let matched = '';
    const consider = (value, weight = 1, label = '') => {
      if (!value) return;
      const score = scoreMatch(value, needle);
      if (score < 0) return;
      const weighted = score * weight;
      if (weighted > best) {
        best = weighted;
        matched = label;
      }
    };
    if (!needle) {
      best = 0;
    } else {
      consider(entry.name, 1.2, '');
      for (const email of entry.emails) {
        consider(email, 1.25, email);
        const local = email.split('@')[0];
        if (local && local.toLowerCase() === needle.toLowerCase()) consider(local, 1.1, email);
      }
      for (const handle of entry.handles) {
        const bare = bareHandle(handle);
        consider(handle, 1.2, handle.startsWith('@') ? handle : `@${handle}`);
        if (bare) {
          consider(bare, 1.2, `@${bare}`);
          if (needle.startsWith('@') || needle.startsWith('~')) consider(`${needle[0]}${bare}`, 1.2, `${needle[0]}${bare}`);
        }
      }
      for (const url of entry.urls) consider(url, 0.95, url);
      for (const id of entry.endpointIds) consider(id, 1.0, `endpoint ${id.slice(0, 8)}…`);
      for (const label of entry.endpointLabels) consider(label, 1.05, label);
    }
    if (best < 0) continue;
    const primary =
      matched ||
      entry.emails[0] ||
      entry.urls[0] ||
      entry.handles[0] ||
      entry.phones[0] ||
      '';
    results.push({
      entry,
      score: best,
      candidate: {
        key: entry.key,
        type: entry.type,
        entityId: entry.entityId,
        contactId: entry.contactId,
        entity: entry.entity,
        contact: entry.contact,
        name: entry.name,
        emails: entry.emails,
        urls: entry.urls,
        handles: entry.handles,
        callable: entry.callable,
        detail: detailLine([primary, reachDetail(entry)]),
      },
    });
  }
  return results
    .sort((a, b) => b.score - a.score || a.candidate.name.localeCompare(b.candidate.name))
    .slice(0, Math.max(0, Number(limit) || 8))
    .map(item => item.candidate);
}

/** Newest-first search over stored console commands. */
export function searchConsoleHistory(commands = [], query = '', limit = 6) {
  const list = (Array.isArray(commands) ? commands : [])
    .map(item => text(item))
    .filter(Boolean)
    .reverse();
  const needle = text(query);
  if (!needle) return list.slice(0, limit);
  return list
    .map((code, index) => ({ code, index, score: scoreMatch(code, needle) }))
    .filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(item => item.code);
}

/** Search prior asks, newest first. */
export function searchAskHistory(asks = [], query = '', limit = 6) {
  const list = (Array.isArray(asks) ? asks : [])
    .map(item => text(item))
    .filter(Boolean);
  const needle = text(query);
  if (!needle) return list.slice(0, limit);
  return list
    .map((ask, index) => ({ ask, index, score: scoreMatch(ask, needle) }))
    .filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map(item => item.ask);
}
