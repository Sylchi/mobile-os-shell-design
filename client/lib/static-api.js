/**
 * Browser-local backend for the static / browser-first shell.
 *
 * The page answers the same `/api/*` request paths as the Node bridge, but the
 * data lives in IndexedDB (`browser-db.js`) instead of MongoDB:
 *
 *   - state, entities, messages, inbox markers, personal collections
 *   - append-only events, logs and fire-and-forget commands
 *   - the `/work` + `/fn` filesystem with revisions
 *
 * There is no network hop and no server dependency: delivery between devices
 * still happens browser-to-browser in `reach.js`, and the optional relay only
 * bootstraps connectivity. `api-client.js` routes here when the page is marked
 * static; the Node deployment keeps using `/api/*` over HTTP.
 */
import { displayTime, initials } from './format.js';
import { openSignal } from './identity.js';
import {
  authStatus,
  beginLogin,
  beginRegistration,
  finishLogin,
  finishRegistration,
  logout as localAuthLogout,
  removeCredential,
  setAuthPolicy,
} from './local-auth.js';
import { STORES, dbGet, dbPut, dbGetAll, mutate } from './browser-db.js';
import { handleBrowserFs } from './browser-fs.js';
import {
  deleteFunction,
  getFunction,
  listFunctions,
  listRuns,
  listTests,
  runFunctionTest,
  saveFunction,
  testSummary,
} from './browser-functions.js';
import {
  appendBrowserEvent,
  getBrowserCommand,
  getBrowserEvent,
  listBrowserCommands,
  listBrowserEvents,
  notifyBrowserData,
  recentBrowserLogs,
  requestBrowserCommand,
} from './browser-events.js';
import {
  browserHostFrom,
  browserLoginSnapshot,
  browserTotals,
  clearCookies,
  removeLogin,
  saveLogin,
  webConfig,
} from './browser-web.js';
import {
  completeGoogleConnect,
  connectGitHub,
  disconnectGitHub,
  disconnectGoogle,
  getIngestion,
  ingestionCatalog,
  pollGitHubSignIn,
  runIngestion,
  saveGitHubOAuthClient,
  setIngestionEnabled,
  startGitHubSignIn,
  startGoogleConnect,
  verifyGitHubConnection,
  verifyGoogleConnection,
} from './browser-ingest.js';
import { saveBrowserCapture } from './browser-camera.js';
import {
  clearServiceLogs,
  getService,
  getServiceLogs,
  listServices,
  restartService,
  setServiceEnabled,
  setServiceInterval,
  startService,
  stopService,
  triggerService,
  updateServiceConfig,
} from './service-manager.js';
import {
  browserTestRunSummary,
  getBrowserTestRun,
  listBrowserTestRuns,
} from './browser-tests.js';
import { ensureBuiltinLambdas } from './browser-lambdas.js';
import { invokeHttpFunction } from './browser-functions.js';
import {
  bootstrapSiteSource,
  deleteSiteDraft,
  getSiteFile,
  getSiteStatus,
  listSiteFiles,
  listSiteReleases,
  releaseSite,
  revertSiteDraft,
  saveSiteConfig,
  saveSiteDraft,
  setSiteDraftsActive,
} from './site-source.js';

const MAX_TEXT = 2000;
const STATUSES = new Set(['queued', 'sent', 'delivered', 'failed']);

/* ------------------------------------------------------------ document store */

const docKey = (collection, id) => `${collection}/${id}`;

async function listDocs(collection) {
  const rows = await dbGetAll(STORES.documents);
  return rows
    .filter(row => row.collection === collection)
    .map(row => structuredClone(row.doc));
}

async function getDoc(collection, id) {
  const row = await dbGet(STORES.documents, docKey(collection, id));
  return row ? structuredClone(row.doc) : null;
}

async function putDoc(collection, id, doc) {
  await dbPut(STORES.documents, {
    key: docKey(collection, id),
    collection,
    id: String(id),
    doc,
  });
}

/* ------------------------------------------------------------------ helpers */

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

/* ---------------------------------------------------------------- entities */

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

async function readEntitiesData() {
  const [entities, messages, markers] = await Promise.all([
    listDocs('entities'),
    listDocs('entity_messages'),
    listDocs('thread_markers'),
  ]);
  return {
    entities,
    messages,
    markers: Object.fromEntries(markers.map(row => [row.id, row.at ?? ''])),
  };
}

const saveEntity = entity => putDoc('entities', entity.id, entity);
const saveMessage = message => putDoc('entity_messages', message.id, message);
const saveMarker = (id, at) => putDoc('thread_markers', id, { id, at });

async function nextMessageId(nowIso) {
  const row = await dbGet(STORES.kv, 'seq/messages');
  const seq = Number(row?.value ?? 0) + 1;
  await dbPut(STORES.kv, { key: 'seq/messages', value: seq, updatedAt: nowIso });
  return `m_${seq}`;
}

function listEntities(data) {
  return [...data.entities]
    .map(entityView)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function createEntityRecord(data, { name, contactId = null, kind = '' } = {}) {
  const cleanName = cleanText(name, 160).replace(/\s+/g, ' ');
  if (!cleanName) fail('A name is required');
  const linked = cleanText(contactId, 100) || null;
  if (linked) {
    const existing = data.entities.find(entity => entity.contactId === linked);
    if (existing) return { entity: existing, created: false };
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
  return { entity, created: true };
}

function addEndpointRecord(data, entityId, cardInput) {
  const entity = data.entities.find(item => item.id === entityId);
  if (!entity) fail('Unknown entity', 404);
  const card = cleanCard(cardInput);
  const owner = data.entities.find(
    item => item.id !== entityId && (item.endpoints ?? []).some(endpoint => endpoint.id === card.id),
  );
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

/* ---------------------------------------------------------------- handlers */

function handleEntities(method, segments, query, body) {
  return mutate('entities', async () => {
    const data = await readEntitiesData();
    const announce = (collection, operation, id) => notifyBrowserData(collection, operation, id);

    if (segments.length === 0) {
      if (method === 'GET') {
        return { entities: listEntities(data) };
      }
      if (method === 'POST') {
        const { entity, created } = createEntityRecord(data, body);
        if (created) {
          await saveEntity(entity);
          announce('entities', 'insert', entity.id);
        }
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
        const message = data.messages.find(
          item => item.entityId === entity.id && item.msgId === msgId && item.direction === 'out',
        );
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
      await saveEntity(matchedEntity);
      await saveMessage(matched);
      announce('entity_messages', 'update', matched.id);
      return { delivered: true, entityId: String(matchedEntity.id), msgId };
    }

    if (segments[0] === 'by-endpoint' && segments.length === 2 && method === 'GET') {
      const endpointId = decodeURIComponent(segments[1]);
      const entity = data.entities.find(item =>
        (item.endpoints ?? []).some(endpoint => endpoint.id === endpointId),
      );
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
      const updated = addEndpointRecord(data, entity.id, body?.card ?? body);
      await saveEntity(updated);
      announce('entities', 'update', updated.id);
      return { entity: entityView(updated) };
    }

    if (segments[1] === 'endpoints' && segments.length === 3 && method === 'DELETE') {
      if (!entity) fail('Unknown entity', 404);
      const endpointId = decodeURIComponent(segments[2]);
      entity.endpoints = (entity.endpoints ?? []).filter(endpoint => endpoint.id !== endpointId);
      entity.updatedAt = new Date().toISOString();
      await saveEntity(entity);
      announce('entities', 'update', entity.id);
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
          if (
            !Number.isNaN(supplied.getTime()) &&
            Math.abs(supplied.getTime() - now.getTime()) <= 365 * 24 * 3600 * 1000
          ) {
            at = supplied;
          }
        }
        const nowIso = now.toISOString();
        const id = await nextMessageId(nowIso);
        const message = {
          id,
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
          createdAt: nowIso,
          updatedAt: nowIso,
          deliveredAt: direction === 'in' ? nowIso : null,
        };
        data.messages.push(message);
        entity.updatedAt = nowIso;
        await saveMessage(message);
        await saveEntity(entity);
        announce('entity_messages', 'insert', message.id);
        return { message: messageView(message, entity) };
      }
      fail('Method not allowed', 405);
    }

    if (segments[1] === 'messages' && segments.length === 4 && segments[3] === 'status' && method === 'POST') {
      if (!entity) fail('Unknown entity', 404);
      const msgId = decodeURIComponent(segments[2]);
      const message = data.messages.find(item => item.entityId === entity.id && item.msgId === msgId);
      if (!message) fail('Unknown message', 404);
      const nowIso = new Date().toISOString();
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
      await saveMessage(message);
      await saveEntity(entity);
      announce('entity_messages', 'update', message.id);
      return { message: messageView(message, entity) };
    }

    fail('Not found', 404);
  });
}

function handleInbox(method, segments, query) {
  return mutate('entities', async () => {
    const data = await readEntitiesData();
    if (segments.length === 0) {
      if (method !== 'GET') fail('Method not allowed', 405);
      const channel = query.get('channel') ?? '';
      const q = cleanText(query.get('q'), 200).toLowerCase();
      const unreadOnly = ['1', 'true', 'yes'].includes(String(query.get('unread') ?? '').toLowerCase());
      const threads = data.entities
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
        await saveMarker(id, new Date().toISOString());
        notifyBrowserData('thread_markers', 'update', id);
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
  });
}

/* ------------------------------------------------------------------- state */

const stateKey = key => `state/${key}`;

async function handleState(method, key, body) {
  if (method === 'GET') {
    const row = await dbGet(STORES.kv, stateKey(key));
    return { key, value: row?.value ?? null, updatedAt: row?.updatedAt ?? null };
  }
  if (method === 'PUT' || method === 'POST') {
    const updatedAt = new Date().toISOString();
    const value = body?.value ?? null;
    await dbPut(STORES.kv, { key: stateKey(key), value, updatedAt });
    await appendBrowserEvent({
      type: 'state.set',
      source: 'api',
      subject: `state:${key}`,
      payload: { key, value },
    });
    notifyBrowserData('os_state', 'update', key);
    return { key, value, updatedAt };
  }
  fail('Method not allowed', 405);
}

async function listState(prefix = '') {
  const rows = await dbGetAll(STORES.kv);
  const out = {};
  for (const row of rows) {
    if (!String(row.key).startsWith('state/')) continue;
    const key = row.key.slice('state/'.length);
    if (prefix && !key.startsWith(prefix)) continue;
    out[key] = { value: row.value ?? null, updatedAt: row.updatedAt ?? null };
  }
  return out;
}

/* ----------------------------------------------------- collections & pages */

function collectionFilter(items, q) {
  const needle = cleanText(q, 200).toLowerCase();
  if (!needle) return items;
  return items.filter(item =>
    ['title', 'name', 'email', 'preview', 'subject', 'text', 'username', 'label']
      .map(field => item?.[field])
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(needle),
  );
}

function sortItems(items, sort = '') {
  const key = String(sort || '');
  const time = item => String(item.updatedAt ?? item.at ?? item.createdAt ?? '');
  const sorted = [...items];
  if (key === 'name') return sorted.sort((a, b) => String(a.name ?? a.title ?? '').localeCompare(String(b.name ?? b.title ?? '')));
  if (key === 'name-desc') return sorted.sort((a, b) => String(b.name ?? b.title ?? '').localeCompare(String(a.name ?? a.title ?? '')));
  if (key === 'oldest') return sorted.sort((a, b) => time(a).localeCompare(time(b)));
  return sorted.sort((a, b) => time(b).localeCompare(time(a)));
}

async function collectionPage(collection, key, query, { redact = [] } = {}) {
  const limit = Math.max(1, Math.min(5000, Math.trunc(Number(query.get('limit'))) || 200));
  const rows = sortItems(collectionFilter(await listDocs(collection), query.get('q')), query.get('sort'));
  const items = rows.slice(0, limit).map(row => {
    const copy = { ...row };
    for (const field of redact) delete copy[field];
    return copy;
  });
  return { [key]: items, total: rows.length, hasMore: rows.length > limit, nextCursor: '' };
}

async function searchAllCollections(q) {
  const needle = cleanText(q, 200).toLowerCase();
  if (!needle) return [];
  const collections = ['contacts', 'files', 'photos', 'calendar', 'docs', 'notes', 'messages'];
  const results = [];
  for (const collection of collections) {
    const rows = await listDocs(collection);
    for (const row of rows) {
      const haystack = [row.title, row.name, row.subject, row.preview, row.text, row.body, row.email]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(needle)) continue;
      results.push({
        id: String(row.id ?? ''),
        collection,
        kind: collection.replace(/s$/, ''),
        title: cleanText(row.title ?? row.name ?? row.subject ?? row.id, 160) || 'Untitled',
        subtitle: cleanText(row.preview ?? row.email ?? row.snippet ?? row.text ?? '', 180),
        at: iso(row.at ?? row.updatedAt ?? row.createdAt),
      });
    }
  }
  return results.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
}

/* -------------------------------------------------------------- events API */

async function handleEventsRequest(method, pathname, query, body) {
  if (pathname === '/api/events') {
    if (method === 'GET') {
      try {
        const events = await listBrowserEvents({
          limit: Number(query.get('limit') ?? 100),
          after: query.get('after') ?? '',
          type: query.get('type') || '',
          subject: query.get('subject') || '',
          source: query.get('source') || '',
          correlationId: query.get('correlationId') || '',
        });
        return { events };
      } catch (error) {
        fail(error.message, 400, 'BAD_CURSOR');
      }
    }
    if (method === 'POST') {
      if (!body || typeof body !== 'object') fail('A JSON body is required');
      const type = typeof body.type === 'string' ? body.type.trim() : '';
      if (!type) fail('An event type is required');
      if (body.payload !== undefined && (body.payload === null || typeof body.payload !== 'object')) {
        fail('payload must be a JSON object or array');
      }
      const event = await appendBrowserEvent({
        type,
        payload: body.payload ?? {},
        source: body.source || 'api',
        subject: body.subject,
        at: body.at,
        correlationId: body.correlationId,
        causationId: body.causationId,
        idempotencyKey: body.idempotencyKey,
      });
      return { event };
    }
    fail('Method not allowed', 405);
  }

  if (pathname.startsWith('/api/events/')) {
    if (method !== 'GET') fail('Method not allowed', 405);
    const id = decodeURIComponent(pathname.slice('/api/events/'.length));
    const event = await getBrowserEvent(id);
    if (!event) fail('Event not found', 404);
    return { event };
  }

  fail('Not found', 404);
}

async function handleCommandsRequest(method, pathname, query, body) {
  if (pathname === '/api/commands') {
    if (method === 'GET') {
      return { commands: await listBrowserCommands(Number(query.get('limit') ?? 20)) };
    }
    if (method === 'POST') {
      if (!body || typeof body !== 'object') fail('A JSON body is required');
      const action = typeof body.action === 'string' ? body.action.trim() : '';
      if (!action) fail('An action is required');
      const command = await requestBrowserCommand(action, body.value ?? null, {
        source: body.source || 'api',
        correlationId: body.correlationId,
        idempotencyKey: body.idempotencyKey,
        at: body.at,
      });
      return { command };
    }
    fail('Method not allowed', 405);
  }
  if (pathname.startsWith('/api/commands/')) {
    if (method !== 'GET') fail('Method not allowed', 405);
    const id = decodeURIComponent(pathname.slice('/api/commands/'.length));
    const command = await getBrowserCommand(id);
    if (!command) fail('Command not found', 404);
    return { command };
  }
  fail('Not found', 404);
}

/* -------------------------------------------------------- stats & dashboard */

async function browserStats() {
  const [messages, threads, contacts, calendar, photos, files, wiki, docs, secrets, entityMessages] =
    await Promise.all([
      listDocs('messages'),
      listDocs('threads'),
      listDocs('contacts'),
      listDocs('calendar'),
      listDocs('photos'),
      listDocs('files'),
      listDocs('wiki_articles'),
      listDocs('docs'),
      listDocs('secrets'),
      listDocs('entity_messages'),
    ]);
  let storage = null;
  try {
    storage = (await navigator.storage?.estimate?.()) ?? null;
  } catch {
    storage = null;
  }
  const gmail = messages.filter(row => row.service === 'gmail' || row.channel === 'email').length;
  const counts = {
    messages: messages.length + entityMessages.length,
    threads: threads.length + (gmail ? 1 : 0),
    gmail,
    contacts: contacts.length,
    calendar: calendar.length,
    photos: photos.length,
    drive: files.length,
    wiki: wiki.length,
    docs: docs.length,
    secrets: secrets.length,
  };
  return {
    counts,
    dataSize: storage ? Number(storage.usage ?? 0) || null : null,
    storageSize: storage ? Number(storage.usage ?? 0) || null : null,
    database: 'orbit-browser (IndexedDB)',
  };
}

async function browserDashboard() {
  const [stats, photos, calendar, threads] = await Promise.all([
    browserStats(),
    listDocs('photos'),
    listDocs('calendar'),
    listDocs('threads'),
  ]);
  const now = new Date();
  const upcoming = calendar
    .filter(event => {
      const start = event.start ?? event.at;
      if (!start) return false;
      const time = new Date(start);
      return !Number.isNaN(time.getTime()) && time >= new Date(now.toDateString());
    })
    .sort((a, b) => String(a.start ?? a.at ?? '').localeCompare(String(b.start ?? b.at ?? '')))
    .slice(0, 4);
  const unread = threads.reduce((sum, thread) => sum + Number(thread.unreadCount ?? 0), 0);
  return {
    threads: threads.slice(0, 8),
    upcoming,
    photos: photos.slice(0, 4),
    unread,
    stats,
    generatedAt: now.toISOString(),
  };
}

/* ------------------------------------------------------------- assistant */

async function assistantCounts() {
  const [messages, contacts, photos, files, wiki, docs, events] = await Promise.all([
    listDocs('entity_messages'),
    listDocs('contacts'),
    listDocs('photos'),
    listDocs('files'),
    listDocs('wiki_articles'),
    listDocs('docs'),
    dbGetAll(STORES.events),
  ]);
  return {
    messages: messages.length,
    gmail: messages.filter(item => item.service === 'gmail' || item.channel === 'email').length,
    wiki: wiki.length,
    docs: docs.length,
    contacts: contacts.length,
    photos: photos.length,
    files: files.length,
    events: events.length,
    commands: events.filter(event => String(event.type).startsWith('command.')).length,
  };
}

async function assistantState() {
  const counts = await assistantCounts();
  return {
    overview: { stats: { counts } },
    opencode: { sessions: [] },
  };
}

async function assistantAnswer(question) {
  const counts = await assistantCounts();
  const matches = await searchAllCollections(question);
  const title = matches.length ? 'Local browser answer' : 'Local browser state';
  const body = matches.length
    ? `Found ${matches.length} local record${matches.length === 1 ? '' : 's'} matching “${question}” in the browser database.`
    : `The browser database holds ${counts.messages} messages, ${counts.contacts} contacts, ${counts.photos} photos, ${counts.files} files, ${counts.wiki} wiki rows and ${counts.docs} docs. No record matched “${question}”.`;
  return {
    title,
    body,
    bullets: [
      `Events: ${counts.events} · Commands: ${counts.commands}`,
      'Read from IndexedDB; no network required',
    ],
    sources: matches.slice(0, 5).map(row => ({
      label: row.title,
      detail: row.collection,
    })),
    collectedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------ functions API */

async function handleCodeRequest(method, pathname, query, body) {
  await ensureBuiltinLambdas();
  if (pathname === '/api/code/runs') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return {
      runs: await listRuns({
        name: query.get('name') || undefined,
        limit: Number(query.get('limit') ?? 20),
      }),
    };
  }
  if (pathname === '/api/code/functions') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return { functions: await listFunctions() };
  }
  if (pathname === '/api/code/test') {
    if (method !== 'POST') fail('Method not allowed', 405);
    const name = String(body?.name ?? '').trim();
    if (!name) fail('A function name is required.', 400, 'BAD_NAME');
    const { test, result } = await runFunctionTest(name, {
      source: typeof body?.source === 'string' ? body.source : undefined,
      version: body?.version === undefined ? undefined : Number(body.version),
      backend: body?.backend,
      enabled: body?.enabled,
      expect: body?.expect,
      note: body?.note,
      request: {
        method: String(body?.request?.method ?? body?.method ?? 'GET').toUpperCase(),
        url: String(body?.request?.url ?? `/api/fn/${encodeURIComponent(name)}`),
        path: String(body?.request?.path ?? `/api/fn/${encodeURIComponent(name)}`),
        query: body?.request?.query ?? {},
        headers: body?.request?.headers ?? {},
        body: body?.request?.body ?? body?.body ?? '',
      },
    });
    return { test, result };
  }
  if (pathname === '/api/code/tests/summary') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return {
      summary: await testSummary({
        name: query.get('name') || undefined,
      }),
    };
  }
  if (pathname === '/api/code/tests') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return {
      tests: await listTests({
        name: query.get('name') || undefined,
        limit: Number(query.get('limit') ?? 20),
      }),
    };
  }
  if (pathname.startsWith('/api/code/functions/')) {
    const raw = pathname.slice('/api/code/functions/'.length);
    let name = raw;
    try {
      name = decodeURIComponent(raw);
    } catch {
      fail('Invalid function path.', 400, 'BAD_NAME');
    }
    if (method === 'GET') return { function: await getFunction(name) };
    if (method === 'PUT') return { function: await saveFunction(name, body) };
    if (method === 'DELETE') {
      await deleteFunction(name);
      return { ok: true };
    }
    fail('Method not allowed', 405);
  }
  fail('Not found', 404);
}


/* ------------------------------------------------------- browser & web config */

async function handleBrowserRequest(method, pathname, query, body) {
  if (pathname === '/api/browser/state') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return browserTotals();
  }
  if (pathname === '/api/browser/logins') {
    if (method === 'GET') {
      return browserLoginSnapshot(browserHostFrom(query.get('host')));
    }
    if (method === 'POST') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        fail('A JSON body is required', 400);
      }
      return { login: await saveLogin(body) };
    }
    fail('Method not allowed', 405);
  }
  if (pathname.startsWith('/api/browser/logins/')) {
    if (method !== 'DELETE') fail('Method not allowed', 405);
    const id = decodeURIComponent(pathname.slice('/api/browser/logins/'.length));
    if (!(await removeLogin(id))) fail('Login not found', 404);
    return { removed: true };
  }
  if (pathname === '/api/browser/cookies/clear') {
    if (method !== 'POST') fail('Method not allowed', 405);
    return { removed: await clearCookies(body?.host) };
  }
  fail('Not found', 404);
}

function handleWebRequest(method, pathname) {
  if (pathname === '/api/web/config') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return webConfig();
  }
  if (pathname === '/api/web/fetch') {
    fail(
      'Resource loading through the host proxy is unavailable on the static site. Fetch the resource directly from a worker instead.',
      503,
      'STATIC',
    );
  }
  if (pathname.startsWith('/api/web/p/')) {
    fail(
      'The framing proxy is unavailable on the static site. Sites load directly in the browser frame.',
      503,
      'STATIC',
    );
  }
  fail('Not found', 404);
}

/* ------------------------------------------------------------ ingestion API */

async function handleIngestRequest(method, pathname, body) {
  if (pathname === '/api/ingest' || pathname === '/api/ingest/status') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return getIngestion();
  }
  if (pathname === '/api/ingest/catalog') {
    if (method !== 'GET') fail('Method not allowed', 405);
    return ingestionCatalog();
  }
  if (pathname === '/api/ingest/oauth/google/callback') {
    fail(
      'Google OAuth callbacks need a host endpoint; use the Node bridge for Google sync.',
      503,
      'STATIC',
    );
  }
  const sourceMatch = pathname.match(/^\/api\/ingest\/sources\/([^/]+)\/(enabled|run)$/);
  if (sourceMatch) {
    if (method !== 'POST') fail('Method not allowed', 405);
    const id = decodeURIComponent(sourceMatch[1]);
    if (sourceMatch[2] === 'enabled') {
      if (typeof body?.enabled !== 'boolean') {
        fail('A boolean `enabled` field is required', 400);
      }
      return setIngestionEnabled(id, body.enabled);
    }
    return runIngestion(id);
  }
  const accountMatch = pathname.match(
    /^\/api\/ingest\/accounts\/(google|github)\/(connect|verify|disconnect|oauth|device|device\/poll)$/,
  );
  if (accountMatch) {
    if (method !== 'POST') fail('Method not allowed', 405);
    const provider = accountMatch[1];
    const action = accountMatch[2];
    if (provider === 'google' && action === 'connect') {
      return startGoogleConnect({ origin: body?.origin });
    }
    if (provider === 'google' && action === 'verify') {
      return { account: await verifyGoogleConnection() };
    }
    if (provider === 'google' && action === 'disconnect') {
      return disconnectGoogle();
    }
    if (provider === 'github' && action === 'connect') {
      return { account: await connectGitHub({ token: body?.token }) };
    }
    if (provider === 'github' && action === 'oauth') {
      return saveGitHubOAuthClient({ clientId: body?.clientId });
    }
    if (provider === 'github' && action === 'device') {
      return startGitHubSignIn();
    }
    if (provider === 'github' && action === 'device/poll') {
      return pollGitHubSignIn({ id: body?.id });
    }
    if (provider === 'github' && action === 'verify') {
      return { account: await verifyGitHubConnection() };
    }
    if (provider === 'github' && action === 'disconnect') {
      return disconnectGitHub();
    }
  }
  fail('Not found', 404);
}

/* -------------------------------------------------------------- services API */

function summarizeServices(services) {
  const running = services.filter(service => service.status === 'running' || service.status === 'starting').length;
  const errors = services.filter(service => service.status === 'error' || service.phase === 'error').length;
  return {
    total: services.length,
    running,
    errors,
    enabled: services.filter(service => service.desired === 'running').length,
    runnable: services.filter(service => service.runnable).length,
  };
}

async function handleServicesRequest(method, pathname, query, body) {
  if (pathname === '/api/services') {
    if (method !== 'GET') fail('Method not allowed', 405);
    const services = await listServices();
    return { services, summary: summarizeServices(services), updatedAt: new Date().toISOString() };
  }
  const match = pathname.match(
    /^\/api\/services\/([^/]+?)(?:\/(start|stop|restart|trigger|enabled|interval|config|logs))?$/,
  );
  if (!match) fail('Not found', 404);
  const id = decodeURIComponent(match[1]);
  const action = match[2] || '';

  if (!action) {
    if (method !== 'GET') fail('Method not allowed', 405);
    const service = await getService(id);
    if (!service) fail('Service not found', 404);
    return { service };
  }

  if (action === 'logs') {
    if (method === 'GET') {
      const service = await getService(id);
      if (!service) fail('Service not found', 404);
      const logs = await getServiceLogs(id, {
        limit: Number(query.get('limit') || 100),
        level: query.get('level') || '',
      });
      return { logs };
    }
    if (method === 'DELETE') {
      const service = await getService(id);
      if (!service) fail('Service not found', 404);
      return clearServiceLogs(id);
    }
    fail('Method not allowed', 405);
  }

  if (method !== 'POST') fail('Method not allowed', 405);

  if (action === 'start') return { service: await startService(id) };
  if (action === 'stop') {
    return { service: await stopService(id, { reason: body?.reason || 'manual' }) };
  }
  if (action === 'restart') return { service: await restartService(id) };
  if (action === 'trigger') {
    const result = await triggerService(id, { reason: body?.reason || 'manual' });
    return { result, service: await getService(id) };
  }
  if (action === 'enabled') {
    return { service: await setServiceEnabled(id, body?.enabled) };
  }
  if (action === 'interval') {
    return { service: await setServiceInterval(id, body?.intervalMs) };
  }
  if (action === 'config') {
    const patch =
      body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? body.config
        : body?.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
          ? body.patch
          : body;
    return { service: await updateServiceConfig(id, patch ?? {}) };
  }
  fail('Not found', 404);
}

/* --------------------------------------------------------------- tests API */

async function handleTestsRequest(method, pathname, query) {
  if (method !== 'GET') fail('Method not allowed', 405);
  if (pathname === '/api/tests/runs') {
    const rawOk = query.get('ok');
    const ok = rawOk === 'true' ? true : rawOk === 'false' ? false : undefined;
    return { runs: await listBrowserTestRuns({ limit: Number(query.get('limit') ?? 20), ok }) };
  }
  if (pathname === '/api/tests/summary') {
    return { summary: await browserTestRunSummary() };
  }
  const match = /^\/api\/tests\/runs\/([^/]+)$/.exec(pathname);
  if (match) {
    const run = await getBrowserTestRun(decodeURIComponent(match[1]));
    if (!run) fail('Test run not found.', 404, 'NOT_FOUND');
    return run;
  }
  fail('Not found', 404);
}

/* ------------------------------------------------------------- function call */

async function handleFunctionCall(method, pathname, query, body) {
  await ensureBuiltinLambdas();
  let name = pathname.slice('/api/fn/'.length);
  try {
    name = decodeURIComponent(name);
  } catch {
    fail('Invalid function path.', 400, 'BAD_NAME');
  }
  const upper = method.toUpperCase();
  const rawBody =
    upper === 'GET' || upper === 'HEAD'
      ? ''
      : typeof body === 'string'
        ? body
        : JSON.stringify(body ?? {});
  const result = await invokeHttpFunction(name, {
    method: upper,
    path: pathname,
    url: `http://orbit.local${pathname}${query.toString() ? `?${query}` : ''}`,
    query: Object.fromEntries(query),
    body: rawBody,
  });
  const contentType = String(result.headers?.['content-type'] ?? '').toLowerCase();
  if (!result.ok) {
    let data = null;
    try {
      data = JSON.parse(result.body);
    } catch {
      data = null;
    }
    const error = new Error(data?.error ?? `Function request failed (${result.status})`);
    error.status = result.status;
    if (data?.code) error.code = data.code;
    throw error;
  }
  if (contentType.includes('json')) {
    try {
      return JSON.parse(result.body);
    } catch {
      return result.body;
    }
  }
  return result.body;
}

/* -------------------------------------------------------------- site source */

async function handleSiteRequest(verb, pathname, query, payload) {
  if (pathname === '/api/site/status') {
    if (verb !== 'GET') fail('Method not allowed', 405);
    return await getSiteStatus();
  }
  if (pathname === '/api/site/source') {
    if (verb !== 'GET') fail('Method not allowed', 405);
    const [rows, status] = await Promise.all([
      listSiteFiles({ includeContent: true }),
      getSiteStatus(),
    ]);
    return {
      version: 1,
      generatedAt: status.config.lastBootstrap?.at ?? null,
      source: 'indexeddb',
      config: status.config,
      files: rows
        .filter(row => !row.deleted)
        .map(row => ({
          path: row.path,
          repoPath: row.repoPath,
          content: row.content,
          hash: row.hash,
          size: row.size,
          contentType: row.contentType,
        })),
    };
  }
  if (pathname === '/api/site/files') {
    if (verb !== 'GET') fail('Method not allowed', 405);
    return { files: await listSiteFiles({ includeContent: false }) };
  }
  if (pathname === '/api/site/file') {
    if (verb !== 'GET') fail('Method not allowed', 405);
    const path = query.get('path') || '';
    const file = await getSiteFile(path);
    if (!file) fail(`No site source file at ${path}.`, 404, 'NOT_FOUND');
    return { file };
  }
  if (pathname === '/api/site/config') {
    if (verb !== 'PUT') fail('Method not allowed', 405);
    return await saveSiteConfig(payload);
  }
  if (pathname === '/api/site/draft') {
    if (verb === 'PUT') return await saveSiteDraft(payload.path, payload.content);
    if (verb === 'DELETE') {
      return await deleteSiteDraft(payload.path || query.get('path') || '');
    }
    fail('Method not allowed', 405);
  }
  if (pathname === '/api/site/revert') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await revertSiteDraft(payload.path ?? null);
  }
  if (pathname === '/api/site/drafts/active') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await setSiteDraftsActive(Boolean(payload.active));
  }
  if (pathname === '/api/site/bootstrap') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await bootstrapSiteSource(payload);
  }
  if (pathname === '/api/site/releases') {
    if (verb !== 'GET') fail('Method not allowed', 405);
    return { releases: await listSiteReleases({ limit: Number(query.get('limit') || 20) }) };
  }
  if (pathname === '/api/site/release') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await releaseSite(payload);
  }
  fail('Unknown site route', 404);
}

/* --------------------------------------------------------------- request router */

const COLLECTION_ROUTES = {
  '/api/contacts': { collection: 'contacts', key: 'contacts' },
  '/api/calendar': { collection: 'calendar', key: 'events' },
  '/api/photos': { collection: 'photos', key: 'photos' },
  '/api/files': { collection: 'files', key: 'files' },
  '/api/vault': {
    collection: 'secrets',
    key: 'secrets',
    redact: ['secret', 'password', 'value'],
  },
  '/api/notifications': { collection: 'notifications', key: 'notifications' },
};

async function authEndpoint(work) {
  try {
    return await work();
  } catch (error) {
    if (error?.code || error?.status) {
      fail(error.message || 'The passkey request failed.', Number(error.status) || 400, error.code);
    }
    throw error;
  }
}

export async function handleStaticRequest(path, { method = 'GET', body = {} } = {}) {
  const url = new URL(path, 'http://orbit.local');
  const pathname = url.pathname;
  const query = url.searchParams;
  const verb = String(method || 'GET').toUpperCase();
  const payload = body && typeof body === 'object' ? body : {};

  if (pathname === '/api/auth/status') {
    if (verb !== 'GET') fail('Method not allowed', 405);
    return await authStatus();
  }
  if (pathname === '/api/auth/register/begin') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await authEndpoint(() => beginRegistration(payload));
  }
  if (pathname === '/api/auth/register/finish') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await authEndpoint(() => finishRegistration(payload));
  }
  if (pathname === '/api/auth/login/begin') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await authEndpoint(() => beginLogin(payload));
  }
  if (pathname === '/api/auth/login/finish') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await authEndpoint(() => finishLogin(payload));
  }
  if (pathname === '/api/auth/logout') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await localAuthLogout();
  }
  if (pathname === '/api/auth/policy') {
    if (verb !== 'POST') fail('Method not allowed', 405);
    return await authEndpoint(() => setAuthPolicy(payload));
  }
  if (pathname.startsWith('/api/auth/credentials/')) {
    if (verb !== 'DELETE') fail('Method not allowed', 405);
    const id = decodeURIComponent(pathname.slice('/api/auth/credentials/'.length));
    return await authEndpoint(() => removeCredential(id));
  }
  if (pathname.startsWith('/api/auth/')) fail('Unknown auth route', 404);

    if (pathname === '/api/state' && verb === 'GET') {
      return listState(String(query.get('prefix') || ''));
    }
    if (pathname.startsWith('/api/state/')) {
      return await handleState(verb, decodeURIComponent(pathname.slice('/api/state/'.length)), payload);
    }

    if (pathname === '/api/events/stream') {
      fail('The static shell uses its in-process event bus; SSE is unavailable.', 503, 'STATIC');
    }
    if (pathname === '/api/events' || pathname.startsWith('/api/events/')) {
      return await handleEventsRequest(verb, pathname, query, payload);
    }
    if (pathname === '/api/logs') {
      if (verb !== 'GET') fail('Method not allowed', 405);
      return {
        logs: await recentBrowserLogs({
          limit: Number(query.get('limit') || 100),
          level: query.get('level') || '',
          source: query.get('source') || '',
        }),
      };
    }
    if (pathname === '/api/commands' || pathname.startsWith('/api/commands/')) {
      return await handleCommandsRequest(verb, pathname, query, payload);
    }

    if (pathname === '/api/entities' || pathname.startsWith('/api/entities/')) {
      const rawSegments = pathname
        .split('/')
        .filter(Boolean)
        .slice(2);
      return await handleEntities(verb, rawSegments, query, payload);
    }
    if (pathname === '/api/inbox' || pathname.startsWith('/api/inbox/')) {
      const segments = pathname
        .split('/')
        .filter(Boolean)
        .slice(2)
        .map(segment => decodeURIComponent(segment));
      return await handleInbox(verb, segments, query);
    }

    if (pathname === '/api/fs' || pathname.startsWith('/api/fs/')) {
      return await handleBrowserFs({ method: verb, pathname, query, body: payload });
    }

    const collection = COLLECTION_ROUTES[pathname];
    if (collection) {
      if (verb !== 'GET') fail('Method not allowed', 405);
      return await collectionPage(collection.collection, collection.key, query, {
        redact: collection.redact,
      });
    }
    if (pathname.startsWith('/api/vault/') && pathname.endsWith('/reveal')) {
      if (verb !== 'POST') fail('Method not allowed', 405);
      const id = decodeURIComponent(pathname.slice('/api/vault/'.length, -'/reveal'.length));
      const doc = await getDoc('secrets', id);
      if (!doc) fail('Secret not found', 404);
      const raw = doc.value ?? doc.secret ?? doc.password ?? '';
      return {
        secret: {
          id: String(doc.id ?? id),
          domain: String(doc.domain ?? ''),
          type: String(doc.type ?? ''),
          username: String(doc.username ?? ''),
          value: typeof raw === 'string' ? raw : JSON.stringify(raw),
          updated: iso(doc.updatedAt),
        },
      };
    }

    if (pathname === '/api/library/search') {
      return { results: await searchAllCollections(query.get('q') ?? '') };
    }
    if (pathname === '/api/knowledge/search') {
      const q = cleanText(query.get('q'), 200).toLowerCase();
      const [wikiRows, docRows] = await Promise.all([listDocs('wiki_articles'), listDocs('docs')]);
      const matches = (rows, fields) =>
        rows
          .filter(row => !q || fields.some(field => String(row[field] ?? '').toLowerCase().includes(q)))
          .slice(0, 20)
          .map(row => ({
            id: String(row.id ?? row.title ?? ''),
            title: cleanText(row.title ?? row.id, 160),
            preview: cleanText(row.preview ?? row.snippet ?? row.summary ?? '', 200),
          }));
      return { wiki: matches(wikiRows, ['title', 'id']), docs: matches(docRows, ['title', 'id', 'text']) };
    }
    if (pathname === '/api/knowledge/wiki') {
      const title = cleanText(query.get('title') ?? '', 300).toLowerCase();
      const rows = await listDocs('wiki_articles');
      const article =
        rows.find(row => String(row.title ?? '').toLowerCase() === title) ??
        rows.find(row => String(row.id ?? '') === title) ??
        null;
      if (!article) fail('Article not found', 404);
      return { article };
    }
    if (pathname.startsWith('/api/knowledge/doc/')) {
      const id = decodeURIComponent(pathname.slice('/api/knowledge/doc/'.length));
      const doc = await getDoc('docs', id);
      if (!doc) fail('Document not found', 404);
      return { doc };
    }

    if (pathname === '/api/assistant') {
      if (verb === 'GET') return assistantState();
      if (verb !== 'POST') fail('Method not allowed', 405);
      const question = typeof payload.question === 'string' ? payload.question.slice(0, 500).trim() : '';
      if (!question) fail('A question is required');
      return assistantAnswer(question);
    }

    if (pathname === '/api/stats') {
      if (verb !== 'GET') fail('Method not allowed', 405);
      return { stats: await browserStats() };
    }
    if (pathname === '/api/dashboard') {
      if (verb !== 'GET') fail('Method not allowed', 405);
      return { dashboard: await browserDashboard() };
    }

    if (pathname === '/api/browser' || pathname.startsWith('/api/browser/')) {
      return await handleBrowserRequest(verb, pathname, query, payload);
    }
    if (pathname === '/api/web' || pathname.startsWith('/api/web/')) {
      return handleWebRequest(verb, pathname);
    }
    if (pathname === '/api/services' || pathname.startsWith('/api/services/')) {
      return await handleServicesRequest(verb, pathname, query, payload);
    }
    if (pathname === '/api/ingest' || pathname.startsWith('/api/ingest/')) {
      return await handleIngestRequest(verb, pathname, payload);
    }
    if (pathname === '/api/camera/captures') {
      if (verb !== 'POST') fail('Method not allowed', 405);
      return { photo: await saveBrowserCapture(payload) };
    }
    if (pathname === '/api/tests' || pathname.startsWith('/api/tests/')) {
      return await handleTestsRequest(verb, pathname, query);
    }
    if (pathname === '/api/site' || pathname.startsWith('/api/site/')) {
      return await handleSiteRequest(verb, pathname, query, payload);
    }
    if (pathname.startsWith('/api/fn/')) {
      return await handleFunctionCall(verb, pathname, query, payload);
    }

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

    if (pathname === '/api/code/runs' || pathname.startsWith('/api/code/')) {
      return await handleCodeRequest(verb, pathname, query, payload);
    }

    fail('This feature needs the Orbit Node backend and is unavailable on the static site.', 503, 'STATIC');
}

/** Exposed for tests and diagnostics: clears the browser-local database. */
export async function clearStaticStore() {
  const { resetServiceManagerForTests } = await import('./service-manager.js');
  resetServiceManagerForTests();
  const { clearBrowserDb } = await import('./browser-db.js');
  await clearBrowserDb();
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem('orbit.static.entities.v1');
      localStorage.removeItem('orbit.static.state.v1');
    } catch {
      // Storage may be disabled.
    }
  }
}
