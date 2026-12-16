/**
 * Browser-local API for the static (GitHub Pages) build.
 *
 * GitHub Pages cannot run the Node/Mongo bridge, but People only needs signed
 * Orbit cards, local entities, message history and Inbox thread summaries.
 * This module answers the same request paths as the server and stores the
 * small amount of mutable state in localStorage. Delivery itself still happens
 * browser-to-browser in `reach.js`; no message or media data leaves the page
 * except the already-encrypted Web Push envelope.
 *
 * The normal Node deployment never touches this file's store because
 * `api-client.js` only routes here when the page is marked static.
 */
import { displayTime, initials } from './format.js';
import { openSignal } from './identity.js';

const DATA_KEY = 'orbit.static.entities.v1';
const STATE_KEY = 'orbit.static.state.v1';
const MAX_TEXT = 2000;
const STATUSES = new Set(['queued', 'sent', 'delivered', 'failed']);

let memoryData = null;
let memoryState = null;

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function readData() {
  if (typeof localStorage === 'undefined') {
    memoryData ??= { entities: [], messages: [], markers: {}, seq: 0 };
    return memoryData;
  }
  const raw = readJsonStorage(DATA_KEY, null);
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    entities: Array.isArray(data.entities) ? data.entities : [],
    messages: Array.isArray(data.messages) ? data.messages : [],
    markers: data.markers && typeof data.markers === 'object' ? data.markers : {},
    seq: Number.isFinite(Number(data.seq)) ? Number(data.seq) : 0,
  };
}

function writeData(data) {
  if (typeof localStorage === 'undefined') {
    memoryData = data;
    return;
  }
  writeJsonStorage(DATA_KEY, data);
}

function readStateStore() {
  if (typeof localStorage === 'undefined') {
    memoryState ??= {};
    return memoryState;
  }
  const raw = readJsonStorage(STATE_KEY, null);
  return raw && typeof raw === 'object' ? raw : {};
}

function writeStateStore(store) {
  if (typeof localStorage === 'undefined') {
    memoryState = store;
    return;
  }
  writeJsonStorage(STATE_KEY, store);
}

function fail(message, status = 400, code = undefined) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  throw error;
}

function cleanText(value, max = 0) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
  return max > 0 ? text.slice(0, max) : text;
}

function newId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function endpointView(endpoint) {
  return {
    id: String(endpoint.id),
    label: cleanText(endpoint.label, 120) || 'Endpoint',
    kind: cleanText(endpoint.kind, 24) || 'orbit',
    card: endpoint.card,
    addedAt: iso(endpoint.addedAt),
    lastPushAt: iso(endpoint.lastPushAt),
    lastDeliveryAt: iso(endpoint.lastDeliveryAt),
    lastAttemptAt: iso(endpoint.lastAttemptAt),
    lastError: cleanText(endpoint.lastError, 300),
  };
}

function entityView(entity) {
  if (!entity) return null;
  return {
    id: String(entity.id),
    name: cleanText(entity.name, 160) || 'Unnamed entity',
    kind: cleanText(entity.kind, 24) || '',
    contactId: entity.contactId ? String(entity.contactId) : null,
    endpoints: Array.isArray(entity.endpoints) ? entity.endpoints.map(endpointView) : [],
    createdAt: iso(entity.createdAt),
    updatedAt: iso(entity.updatedAt),
  };
}

function messageView(message, entity) {
  if (!message) return null;
  const outgoing = message.direction !== 'in';
  return {
    id: String(message.id),
    msgId: String(message.msgId),
    entityId: String(message.entityId),
    direction: outgoing ? 'out' : 'in',
    text: cleanText(message.text, MAX_TEXT),
    at: iso(message.at),
    endpointId: message.endpointId ? String(message.endpointId) : '',
    fromId: message.fromId ? String(message.fromId) : '',
    targets: Array.isArray(message.targets) ? message.targets.map(String) : [],
    status: STATUSES.has(message.status) ? message.status : 'queued',
    error: cleanText(message.error, 300),
    attempts: Array.isArray(message.attempts)
      ? message.attempts.map(item => ({
          endpointId: String(item.endpointId ?? ''),
          ok: Boolean(item.ok),
          status: Number.isFinite(item.status) ? item.status : null,
          error: cleanText(item.error, 200),
          at: iso(item.at),
        }))
      : [],
    createdAt: iso(message.createdAt),
    updatedAt: iso(message.updatedAt),
    deliveredAt: iso(message.deliveredAt),
    // Thread-rendering fields used by People.
    name: outgoing ? 'You' : entity?.name || 'Contact',
    outgoing,
    channel: 'orbit',
    orbit: true,
    local: false,
  };
}

function cleanCard(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('A signed Orbit contact card is required');
  }
  const push = input.push;
  if (!push || typeof push !== 'object') fail('That card has no Orbit endpoint');
  const card = {
    v: Number.isFinite(Number(input.v)) ? Number(input.v) : 1,
    id: cleanText(input.id, 300),
    name: cleanText(input.name, 120) || 'Endpoint',
    ts: Number.isFinite(Number(input.ts)) ? Number(input.ts) : 0,
    push: {
      endpoint: cleanText(push.endpoint, 2000),
      p256dh: cleanText(push.p256dh, 200),
      auth: cleanText(push.auth, 200),
      vapidPublic: cleanText(push.vapidPublic, 200),
      vapidPrivateJwk: push.vapidPrivateJwk && typeof push.vapidPrivateJwk === 'object' ? push.vapidPrivateJwk : null,
    },
    sig: cleanText(input.sig, 400),
  };
  if (!card.id || !card.push.endpoint || !card.push.p256dh || !card.push.auth || !card.push.vapidPrivateJwk || !card.sig) {
    fail('That Orbit card is incomplete');
  }
  return card;
}

function entityThreadSummary(entity, messages, marker) {
  const sorted = [...messages].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const latest = sorted[sorted.length - 1] ?? null;
  const at = iso(latest?.at) ?? iso(entity.createdAt);
  const unread = Boolean(latest && latest.direction === 'in' && (!marker || String(at) > String(marker)));
  const endpoints = Array.isArray(entity.endpoints) ? entity.endpoints : [];
  return {
    id: `entity:${entity.id}`,
    parts: [`entity:${entity.id}`],
    channels: ['orbit'],
    channel: 'orbit',
    source: 'orbit',
    entityId: String(entity.id),
    name: cleanText(entity.name, 160) || 'Unnamed entity',
    email: '',
    preview: latest ? cleanText(latest.text, 180) : 'No messages yet',
    at,
    displayTime: at ? displayTime(at) : '',
    unread,
    unreadCount: unread ? 1 : 0,
    count: null,
    initials: initials(entity.name),
    avatar: null,
    detail: `${endpoints.length} endpoint${endpoints.length === 1 ? '' : 's'}`,
  };
}

function entityThreadView(entity, messages, limit = 200) {
  const sorted = [...messages]
    .sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)))
    .map(message => {
      const view = messageView(message, entity);
      return {
        id: view.msgId,
        msgId: view.msgId,
        name: view.outgoing ? 'You' : entity.name,
        text: view.text,
        at: view.at,
        outgoing: view.outgoing,
        channel: 'orbit',
        status: view.status,
        error: view.error,
        endpointId: view.endpointId,
        targets: view.targets,
        orbit: true,
        local: false,
      };
    });
  const size = Math.max(1, Math.min(2000, Math.trunc(limit) || 200));
  const hasMore = sorted.length > size;
  const page = hasMore ? sorted.slice(sorted.length - size) : sorted;
  return {
    id: `entity:${entity.id}`,
    entityId: String(entity.id),
    entity: {
      id: String(entity.id),
      name: entity.name,
      contactId: entity.contactId ?? null,
      endpoints: (entity.endpoints ?? []).map(endpoint => ({
        id: endpoint.id,
        label: endpoint.label,
        lastPushAt: iso(endpoint.lastPushAt),
        lastDeliveryAt: iso(endpoint.lastDeliveryAt),
        lastAttemptAt: iso(endpoint.lastAttemptAt),
        lastError: endpoint.lastError ?? '',
      })),
    },
    channel: 'orbit',
    channels: ['orbit'],
    name: entity.name,
    email: '',
    initials: initials(entity.name),
    avatar: null,
    messages: page,
    lastAt: page[page.length - 1]?.at ?? null,
    count: sorted.length,
    hasMore,
    nextCursor: '',
  };
}

function pageOf(items, key, limit = 500) {
  const size = Math.max(1, Math.min(5000, Math.trunc(limit) || 200));
  return {
    [key]: items.slice(0, size),
    total: items.length,
    hasMore: items.length > size,
    nextCursor: '',
  };
}

/* ------------------------------------------------------------- entities */

function listEntities(data) {
  return [...data.entities]
    .map(entityView)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function createEntity(data, { name, contactId = null, kind = '' } = {}) {
  const cleanName = cleanText(name, 160).replace(/\s+/g, ' ');
  if (!cleanName) fail('A name is required');
  const linked = cleanText(contactId, 100) || null;
  if (linked) {
    const existing = data.entities.find(entity => entity.contactId === linked);
    if (existing) return existing;
  }
  const now = new Date().toISOString();
  const entity = {
    id: newId(),
    name: cleanName,
    kind: cleanText(kind, 24),
    contactId: linked,
    endpoints: [],
    createdAt: now,
    updatedAt: now,
  };
  data.entities.push(entity);
  return entity;
}

function addEndpoint(data, entityId, cardInput) {
  const entity = data.entities.find(item => item.id === entityId);
  if (!entity) fail('Unknown entity', 404);
  const card = cleanCard(cardInput);
  const owner = data.entities.find(item => item.id !== entityId && (item.endpoints ?? []).some(endpoint => endpoint.id === card.id));
  if (owner) fail(`That endpoint already belongs to ${owner.name}`, 409);
  entity.endpoints ??= [];
  const existing = entity.endpoints.find(item => item.id === card.id);
  const now = new Date().toISOString();
  const endpoint = {
    id: card.id,
    label: cleanText(existing?.label || card.name, 120) || 'Endpoint',
    kind: 'orbit',
    card,
    addedAt: existing?.addedAt ?? now,
    lastPushAt: existing?.lastPushAt ?? null,
    lastDeliveryAt: existing?.lastDeliveryAt ?? null,
    lastAttemptAt: existing?.lastAttemptAt ?? null,
    lastError: existing?.lastError ?? '',
  };
  entity.endpoints = [...entity.endpoints.filter(item => item.id !== card.id), endpoint];
  entity.updatedAt = now;
  return entity;
}

/* ------------------------------------------------------------- handlers */

async function handleEntities(method, segments, query, body) {
  const data = readData();

  if (segments.length === 0) {
    if (method === 'GET') {
      return { entities: listEntities(data) };
    }
    if (method === 'POST') {
      const entity = createEntity(data, body);
      writeData(data);
      return { entity: entityView(entity) };
    }
    fail('Method not allowed', 405);
  }

  if (segments[0] === 'receipt' && method === 'POST') {
    const signal = body?.signal ?? body;
    const fromEndpointId = cleanText(body?.fromEndpointId ?? signal?.from, 300);
    const msgId = cleanText(body?.msgId ?? signal?.callId, 100);
    if (!signal || !fromEndpointId || !msgId) return { delivered: false };
    const opened = await openSignal(fromEndpointId, signal, { maxAgeMs: Number.POSITIVE_INFINITY });
    if (!opened.ok || opened.signal.type !== 'receipt') return { delivered: false };
    let matched = null;
    let matchedEntity = null;
    for (const entity of data.entities) {
      const message = data.messages.find(item => item.entityId === entity.id && item.msgId === msgId && item.direction === 'out');
      if (!message) continue;
      matched = message;
      matchedEntity = entity;
      break;
    }
    if (!matched || !matchedEntity) return { delivered: false };
    const now = new Date().toISOString();
    matched.status = 'delivered';
    matched.error = '';
    matched.endpointId = fromEndpointId;
    matched.deliveredAt = now;
    matched.updatedAt = now;
    const endpoint = (matchedEntity.endpoints ?? []).find(item => item.id === fromEndpointId);
    if (endpoint) {
      endpoint.lastDeliveryAt = now;
      endpoint.lastError = '';
    }
    writeData(data);
    return { delivered: true, entityId: String(matchedEntity.id), msgId };
  }

  if (segments[0] === 'by-endpoint' && segments.length === 2 && method === 'GET') {
    const endpointId = decodeURIComponent(segments[1]);
    const entity = data.entities.find(item => (item.endpoints ?? []).some(endpoint => endpoint.id === endpointId));
    return { entity: entityView(entity) };
  }

  const entityId = decodeURIComponent(segments[0]);
  const entity = data.entities.find(item => item.id === entityId);

  if (segments.length === 1) {
    if (method !== 'GET') fail('Method not allowed', 405);
    if (!entity) fail('Unknown entity', 404);
    return { entity: entityView(entity) };
  }

  if (segments[1] === 'endpoints' && segments.length === 2 && method === 'POST') {
    if (!entity) fail('Unknown entity', 404);
    const updated = addEndpoint(data, entity.id, body?.card ?? body);
    writeData(data);
    return { entity: entityView(updated) };
  }

  if (segments[1] === 'endpoints' && segments.length === 3 && method === 'DELETE') {
    if (!entity) fail('Unknown entity', 404);
    const endpointId = decodeURIComponent(segments[2]);
    entity.endpoints = (entity.endpoints ?? []).filter(endpoint => endpoint.id !== endpointId);
    entity.updatedAt = new Date().toISOString();
    writeData(data);
    return { entity: entityView(entity) };
  }

  if (segments[1] === 'messages' && segments.length === 2) {
    if (!entity) fail('Unknown entity', 404);
    if (method === 'GET') {
      const limit = Math.max(1, Math.min(2000, Math.trunc(Number(query.get('limit'))) || 200));
      const rows = data.messages
        .filter(item => item.entityId === entity.id)
        .sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)))
        .reverse()
        .slice(0, limit)
        .reverse();
      return { messages: rows.map(item => messageView(item, entity)) };
    }
    if (method === 'POST') {
      const msgId = cleanText(body?.msgId, 100);
      if (!msgId || msgId.length < 8) fail('A message id is required');
      const direction = body?.direction === 'in' ? 'in' : body?.direction === 'out' ? 'out' : '';
      if (!direction) fail('direction must be "in" or "out"');
      const text = cleanText(body?.text);
      if (!text) fail('Message text is required');
      if (text.length > MAX_TEXT) fail(`Messages are limited to ${MAX_TEXT} characters`);
      const existing = data.messages.find(item => item.entityId === entity.id && item.msgId === msgId);
      if (existing) {
        if (existing.direction !== direction || existing.text !== text) {
          fail('Message id already belongs to another message', 409);
        }
        return { message: messageView(existing, entity), duplicate: true };
      }
      const now = new Date();
      let at = now;
      if (direction === 'in' && body?.at) {
        const supplied = new Date(body.at);
        if (!Number.isNaN(supplied.getTime()) && Math.abs(supplied.getTime() - now.getTime()) <= 365 * 24 * 3600 * 1000) {
          at = supplied;
        }
      }
      data.seq += 1;
      const doc = {
        id: `m_${data.seq}`,
        msgId,
        entityId: entity.id,
        direction,
        text,
        at: at.toISOString(),
        endpointId: cleanText(body?.endpointId, 300),
        fromId: cleanText(body?.fromId, 300),
        targets: [],
        status: direction === 'in' ? 'delivered' : 'queued',
        error: '',
        attempts: [],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        deliveredAt: direction === 'in' ? now.toISOString() : null,
      };
      data.messages.push(doc);
      entity.updatedAt = now.toISOString();
      writeData(data);
      return { message: messageView(doc, entity) };
    }
    fail('Method not allowed', 405);
  }

  if (segments[1] === 'messages' && segments.length === 4 && segments[3] === 'status' && method === 'POST') {
    if (!entity) fail('Unknown entity', 404);
    const msgId = decodeURIComponent(segments[2]);
    const message = data.messages.find(item => item.entityId === entity.id && item.msgId === msgId);
    if (!message) fail('Unknown message', 404);
    const now = new Date();
    const nowIso = now.toISOString();
    if (body?.status !== undefined) {
      if (!STATUSES.has(body.status)) fail('Unknown delivery status');
      message.status = body.status;
      if (body.status === 'failed' || body.status === 'queued') message.error = cleanText(body.error, 300);
      if (body.status === 'sent') message.error = '';
      if (body.status === 'delivered') {
        message.error = '';
        message.deliveredAt = nowIso;
      }
    }
    const endpointId = cleanText(body?.endpointId, 300);
    if (endpointId) message.endpointId = endpointId;
    if (body?.status === 'sent' && endpointId && !message.targets.includes(endpointId)) {
      message.targets.push(endpointId);
    }
    if (body?.error !== undefined && body?.status === undefined) message.error = cleanText(body.error, 300);
    if (body?.attempt && typeof body.attempt === 'object') {
      const attempt = {
        endpointId: cleanText(body.attempt.endpointId, 300),
        ok: Boolean(body.attempt.ok),
        status: Number.isFinite(Number(body.attempt.status)) ? Number(body.attempt.status) : null,
        error: cleanText(body.attempt.error, 200),
        at: iso(body.attempt.at) ?? nowIso,
      };
      message.attempts.push(attempt);
      const endpoint = (entity.endpoints ?? []).find(item => item.id === attempt.endpointId);
      if (endpoint) {
        endpoint.lastAttemptAt = attempt.at;
        if (attempt.ok) {
          endpoint.lastPushAt = attempt.at;
          endpoint.lastError = '';
        } else {
          endpoint.lastError = attempt.error || `rejected${attempt.status ? ` (${attempt.status})` : ''}`;
        }
      }
    }
    if (message.status === 'delivered' && message.endpointId) {
      const endpoint = (entity.endpoints ?? []).find(item => item.id === message.endpointId);
      if (endpoint) {
        endpoint.lastDeliveryAt = nowIso;
        endpoint.lastError = '';
      }
    }
    message.updatedAt = nowIso;
    entity.updatedAt = nowIso;
    writeData(data);
    return { message: messageView(message, entity) };
  }

  fail('Not found', 404);
}

function handleInbox(method, segments, query) {
  const data = readData();
  if (segments.length === 0) {
    if (method !== 'GET') fail('Method not allowed', 405);
    const channel = query.get('channel') ?? '';
    const q = cleanText(query.get('q'), 200).toLowerCase();
    const unreadOnly = ['1', 'true', 'yes'].includes(String(query.get('unread') ?? '').toLowerCase());
    let threads = data.entities
      .map(entity =>
        entityThreadSummary(
          entity,
          data.messages.filter(message => message.entityId === entity.id),
          data.markers[`entity:${entity.id}`] ?? '',
        ),
      )
      .filter(thread => !channel || channel === 'orbit')
      .filter(thread => !unreadOnly || thread.unread)
      .filter(thread => !q || `${thread.name} ${thread.preview}`.toLowerCase().includes(q));
    threads.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || a.id.localeCompare(b.id));
    const limit = Math.max(1, Math.min(500, Math.trunc(Number(query.get('limit'))) || 80));
    const page = threads.slice(0, limit);
    return {
      threads: page,
      total: threads.length,
      hasMore: threads.length > limit,
      nextCursor: '',
    };
  }

  const rest = segments.join('/');
  if (rest.endsWith('/read') && method === 'POST') {
    const id = rest.slice(0, -'/read'.length);
    if (id.startsWith('entity:')) {
      data.markers[id] = new Date().toISOString();
      writeData(data);
    }
    return { read: true };
  }
  if (rest.endsWith('/send') && method === 'POST') {
    fail('Send through /api/entities/:id and deliver via an endpoint', 409);
  }
  if (method !== 'GET') fail('Method not allowed', 405);
  const id = decodeURIComponent(rest);
  if (!id.startsWith('entity:')) fail('Thread not found', 404);
  const entityId = id.slice('entity:'.length);
  const entity = data.entities.find(item => item.id === entityId);
  if (!entity) fail('Thread not found', 404);
  const limit = Math.max(1, Math.min(2000, Math.trunc(Number(query.get('limit'))) || 200));
  const messages = data.messages.filter(message => message.entityId === entity.id);
  return { thread: entityThreadView(entity, messages, limit) };
}

function handleState(method, key, body) {
  const store = readStateStore();
  if (method === 'GET') {
    const row = store[key];
    return { key, value: row?.value ?? null, updatedAt: row?.updatedAt ?? null };
  }
  if (method === 'PUT' || method === 'POST') {
    const updatedAt = new Date().toISOString();
    store[key] = { value: body?.value ?? null, updatedAt };
    writeStateStore(store);
    return { key, value: store[key].value, updatedAt };
  }
  fail('Method not allowed', 405);
}

const EMPTY_PAGES = {
  '/api/contacts': ['contacts', 'contacts'],
  '/api/calendar': ['events', 'events'],
  '/api/photos': ['photos', 'photos'],
  '/api/files': ['files', 'files'],
  '/api/vault': ['secrets', 'secrets'],
};

export async function handleStaticRequest(path, { method = 'GET', body = {} } = {}) {
  const url = new URL(path, 'http://orbit.local');
  const pathname = url.pathname;
  const query = url.searchParams;
  const verb = String(method || 'GET').toUpperCase();
  const payload = body && typeof body === 'object' ? body : {};

  if (pathname === '/api/auth/status') {
    return {
      configured: false,
      requireUnlock: false,
      unlocked: true,
      sessionStartedAt: null,
      credentials: [],
      methods: { passkey: false },
      rpId: null,
      origin: null,
    };
  }
  if (pathname === '/api/auth/logout') return { ok: true };
  if (pathname.startsWith('/api/auth/')) {
    fail('Passkeys need the Orbit Node backend and are unavailable on the static site.', 503, 'STATIC');
  }

  if (pathname.startsWith('/api/state/')) {
    return handleState(verb, decodeURIComponent(pathname.slice('/api/state/'.length)), payload);
  }
  if (pathname === '/api/state' && verb === 'GET') {
    return readStateStore();
  }

  if (pathname === '/api/entities' || pathname.startsWith('/api/entities/')) {
    // Keep segments encoded here; each route decodes the parts it uses so a
    // card id containing reserved characters cannot alter the path shape.
    const rawSegments = pathname
      .split('/')
      .filter(Boolean)
      .slice(2);
    return handleEntities(verb, rawSegments, query, payload);
  }

  if (pathname === '/api/inbox' || pathname.startsWith('/api/inbox/')) {
    const segments = pathname
      .split('/')
      .filter(Boolean)
      .slice(2)
      .map(segment => decodeURIComponent(segment));
    return handleInbox(verb, segments, query);
  }

  if (EMPTY_PAGES[pathname]) {
    const [key] = EMPTY_PAGES[pathname];
    return { [key]: [], total: 0, hasMore: false, nextCursor: '' };
  }
  if (pathname === '/api/library/search') return { results: [] };
  if (pathname === '/api/knowledge/search') return { wiki: [], docs: [] };
  if (pathname.startsWith('/api/knowledge/')) fail('Article not found', 404);
  if (pathname === '/api/notifications') return { notifications: [] };
  if (pathname === '/api/stats') return { stats: null };
  if (pathname === '/api/dashboard') return { dashboard: null };
  if (pathname === '/api/events') return { event: null };
  if (pathname === '/api/commands') return { command: null };
  if (pathname === '/api/system') return null;
  if (pathname === '/api/system/volume') {
    if (verb === 'GET') return { percent: null };
    fail('Volume control needs the Orbit Node host bridge.', 503, 'STATIC');
  }
  if (pathname.startsWith('/api/system/') || pathname.startsWith('/api/network/')) {
    fail(
      pathname.startsWith('/api/network/')
        ? 'Wi-Fi and Bluetooth controls need the Orbit Node host bridge.'
        : 'Host system controls need the Orbit Node host bridge.',
      503,
      'STATIC',
    );
  }
  if (pathname.startsWith('/api/code/functions') && verb === 'GET') {
    return pathname === '/api/code/functions' ? { functions: [] } : { function: null };
  }
  if (pathname === '/api/code/runs' || pathname === '/api/code/tests') {
    return { runs: [], tests: [] };
  }
  if (pathname === '/api/fs/tree') return { nodes: [], files: [] };

  fail('This feature needs the Orbit Node backend and is unavailable on the static site.', 503, 'STATIC');
}

/** Exposed for tests and diagnostics: clears the browser-local test data. */
export function clearStaticStore() {
  memoryData = { entities: [], messages: [], markers: {}, seq: 0 };
  memoryState = {};
  try {
    localStorage.removeItem(DATA_KEY);
    localStorage.removeItem(STATE_KEY);
  } catch {
    // Storage may be disabled; memory fallback covers tests.
  }
}
