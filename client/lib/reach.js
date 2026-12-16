/**
 * Reach: the one delivery layer used by the People app for messages and calls.
 *
 * An entity (a person's devices, a server, an agent) has any number of Orbit
 * endpoints. Outgoing messages are signed locally and pushed to every endpoint
 * that accepts them; receipts come back the same way. Incoming messages are
 * verified against the sender's endpoint identity, stored in the entity's
 * thread, and acknowledged with a signed receipt.
 *
 * There is no provider in the middle and no per-app transport: a message is a
 * message, and it is delivered over Orbit endpoints. Call signals are handled
 * here too, so an incoming call works regardless of which app is on screen.
 */
import {
  addEntityEndpoint,
  createEntity,
  createEntityMessage,
  getEntities,
  getEntity,
  getEntityByEndpoint,
  postEntityReceipt,
  removeEntityEndpoint,
  updateEntityMessage,
} from './data-client.js';
import {
  decodeContactLink,
  openSignal,
  ringCredentials,
  sealSignal,
  sendPush,
  verifyContactCard,
} from './identity.js';
import {
  activeSessions,
  drainSignals,
  ensureIdentity,
  handleSignal,
  hasLocalIdentity,
  legacyContacts,
  profile,
  removeCachedSignal,
  removeLegacyContact,
  ring,
} from './doorbell.js';

const MESSAGE_TTL = 24 * 60 * 60;
const CALL_ENDED = ['closed', 'disconnected', 'failed'];
const callInfo = new Map();

function emit(name, detail) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

function when(value) {
  const time = value ? new Date(value).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
}

function recentFirst(endpoints) {
  return [...(endpoints ?? [])].sort(
    (a, b) => when(b.lastDeliveryAt || b.lastPushAt) - when(a.lastDeliveryAt || a.lastPushAt),
  );
}

/** Parse and verify a pasted Orbit card (link or JSON). */
export async function parseCardInput(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Paste an Orbit card first');
  let card;
  try {
    card = raw.startsWith('orbit-card:') ? decodeContactLink(raw) : JSON.parse(raw);
  } catch {
    throw new Error('That is not an Orbit contact card');
  }
  if (!(await verifyContactCard(card))) throw new Error('That card is not signed by its identity');
  return card;
}

export async function addEndpoint(entityId, cardInput) {
  const card = await parseCardInput(cardInput);
  const entity = await addEntityEndpoint(entityId, card);
  emit('orbit-entities', { entityId });
  return { card, entity };
}

export async function removeEndpoint(entityId, endpointId) {
  const entity = await removeEntityEndpoint(entityId, endpointId);
  emit('orbit-entities', { entityId });
  return entity;
}

/** Create an entity from a card, or link the card to an existing contact. */
export async function createEntityFromCard(cardInput, { name = '', contactId = null, kind = '' } = {}) {
  const card = await parseCardInput(cardInput);
  const owner = await getEntityByEndpoint(card.id).catch(() => null);
  if (owner) throw new Error(`That card already belongs to ${owner.name}`);
  const entity = await createEntity({
    name: name || card.name || 'Endpoint',
    contactId,
    kind,
  });
  const updated = await addEntityEndpoint(entity.id, card);
  emit('orbit-entities', { entityId: updated.id });
  return { card, entity: updated };
}

let legacyMigration = null;

/** Move older localStorage doorbell contacts into the shared entity store. */
export function migrateLegacyContacts() {
  if (legacyMigration) return legacyMigration;
  legacyMigration = (async () => {
    const pending = legacyContacts();
    if (!pending.length) return 0;
    let migrated = 0;
    const selfId = profile().identity?.id || '';
    const entities = await getEntities().catch(() => []);
    const endpoints = new Set(entities.flatMap(entity => (entity.endpoints ?? []).map(item => item.id)));
    for (const card of pending) {
      if (!card?.id) {
        removeLegacyContact(card?.id ?? '');
        continue;
      }
      if (card.id === selfId || endpoints.has(card.id)) {
        removeLegacyContact(card.id);
        continue;
      }
      try {
        await createEntityFromCard(JSON.stringify(card), {
          name: card.name || 'Contact',
          kind: 'person',
        });
        endpoints.add(card.id);
        removeLegacyContact(card.id);
        migrated += 1;
      } catch {
        // A malformed or duplicate card is left alone; the app can still show it.
      }
    }
    return migrated;
  })();
  return legacyMigration;
}

export async function listReachable() {
  return getEntities();
}

/* ------------------------------------------------------------- outbound */

function senderName() {
  return profile().name || 'Orbit user';
}

async function deliverToCard(card, { msgId, text }) {
  const identity = await ensureIdentity();
  const credentials = await ringCredentials(card);
  const signal = await sealSignal(identity, {
    type: 'message',
    callId: msgId,
    to: card.id,
    text,
    name: senderName(),
  });
  return sendPush({ ...credentials, payload: signal, ttl: MESSAGE_TTL, urgency: 'high' });
}

/**
 * Fan a message out to every endpoint of an entity. Push services accept
 * messages for offline devices, so trying only until the first `201` would
 * route to a sleeping device while another endpoint is awake. Every endpoint
 * is attempted; any accepted push marks the message sent.
 */
async function deliverOut(entityId, msgId, text) {
  const entity = await getEntity(entityId);
  if (!entity) throw new Error('Unknown contact');
  if (!entity.endpoints.length) {
    return updateEntityMessage(entityId, msgId, { status: 'failed', error: 'No endpoint to reach' });
  }
  let accepted = 0;
  let lastError = '';
  let message = null;
  for (const endpoint of recentFirst(entity.endpoints)) {
    if (!endpoint.card?.push) continue;
    let result;
    try {
      result = await deliverToCard(endpoint.card, { msgId, text });
    } catch (error) {
      result = { ok: false, reason: String(error?.message || error) };
    }
    const ok = Boolean(result.ok);
    const error = ok ? '' : String(result.error || result.reason || 'not delivered');
    if (ok) accepted += 1;
    else lastError = error;
    message = await updateEntityMessage(entityId, msgId, {
      ...(ok ? { status: 'sent', endpointId: endpoint.id } : {}),
      attempt: {
        endpointId: endpoint.id,
        ok,
        status: Number.isFinite(result.status) ? result.status : null,
        error,
        at: new Date().toISOString(),
      },
    });
  }
  if (!accepted) {
    message = await updateEntityMessage(entityId, msgId, {
      status: 'failed',
      error: lastError || 'No endpoint accepted the message',
    });
  }
  return message;
}

export async function sendEntityMessage(entityId, text) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('Type a message first');
  if (body.length > 2000) throw new Error('Messages are limited to 2000 characters');
  const msgId = crypto.randomUUID();
  const identity = await ensureIdentity();
  await createEntityMessage(entityId, { msgId, direction: 'out', text: body, fromId: identity.id });
  emit('orbit-reach', { entityId, msgId, status: 'queued' });
  const message = await deliverOut(entityId, msgId, body);
  emit('orbit-reach', { entityId, msgId, status: message?.status ?? 'failed' });
  return message;
}

export async function retryEntityMessage(entityId, msgId, text) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('Message text is missing');
  const message = await deliverOut(entityId, msgId, body);
  emit('orbit-reach', { entityId, msgId, status: message?.status ?? 'failed' });
  return message;
}

/* ---------------------------------------------------------------- calls */

function noteCall(detail) {
  if (!detail?.callId) return;
  const previous = callInfo.get(detail.callId) ?? {};
  callInfo.set(detail.callId, { ...previous, ...detail, updatedAt: Date.now() });
}

function callHandlers(entity, endpoint) {
  const base = session => ({
    entityId: entity.id,
    endpointId: endpoint.id,
    callId: session.callId,
    role: session.role,
    peer: entity.name,
    name: entity.name,
  });

  return {
    onState: (state, session) => {
      const detail = { ...base(session), state };
      if (CALL_ENDED.includes(state)) callInfo.delete(detail.callId);
      else noteCall(detail);
      emit('orbit-call-state', detail);

      // A verified incoming offer is surfaced immediately, wherever the user
      // is in the shell. The session snapshot lets the People app catch up
      // even if it mounts after this event.
      if (state === 'connecting' && session.role === 'callee' && !session.incomingNotified) {
        session.incomingNotified = true;
        emit('orbit-incoming-call', { entityId: entity.id, callId: session.callId, name: entity.name });
        document.querySelector('orbit-os')?.launch?.('people');
      }
    },
    onOpen: session => {
      const detail = { ...base(session), state: 'connected' };
      noteCall(detail);
      emit('orbit-call', detail);
    },
    onMedia: session => {
      const detail = {
        ...base(session),
        localStream: session.localStream ?? null,
        remoteStream: session.remoteStream ?? null,
      };
      if (!callInfo.has(detail.callId)) noteCall({ ...detail, state: 'gathering' });
      else noteCall(detail);
      emit('orbit-call-media', detail);
    },
    onError: message => emit('orbit-call-error', {
      entityId: entity.id,
      endpointId: endpoint.id,
      error: message,
    }),
  };
}

/** The live call, if any, so an app that mounts mid-call can catch up. */
export function activeCallSnapshot() {
  const latest = [...callInfo.values()]
    .filter(info => !CALL_ENDED.includes(info.state))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  if (!latest) return null;
  const session = activeSessions().find(item => item.callId === latest.callId);
  return {
    ...latest,
    localStream: session?.localStream ?? latest.localStream ?? null,
    remoteStream: session?.remoteStream ?? latest.remoteStream ?? null,
  };
}

/** Ring an entity's endpoints until one accepts the push. */
export async function callEntity(entityId) {
  const entity = await getEntity(entityId);
  if (!entity) throw new Error('Unknown contact');
  if (!entity.endpoints.length) throw new Error('No endpoint to call — add their Orbit card first');
  const failures = [];
  // Keep one call id across endpoint attempts so the UI (and any media stream
  // from the endpoint that succeeds) stays on the same call.
  const callId = crypto.randomUUID();
  for (const endpoint of recentFirst(entity.endpoints)) {
    if (!endpoint.card?.push) continue;
    try {
      const result = await ring(endpoint.card, callHandlers(entity, endpoint), { callId });
      if (result.result.ok) {
        return { ok: true, entity, endpoint, callId: result.callId, status: result.result.status };
      }
      failures.push(`${endpoint.label}: ${result.result.reason || result.result.status}`);
    } catch (error) {
      failures.push(`${endpoint.label}: ${error?.message || error}`);
    }
  }
  throw new Error(`No endpoint accepted the call (${failures.join('; ') || 'no endpoints'})`);
}

/* ------------------------------------------------------------- inbound */

export async function resolveEndpointCard(endpointId) {
  try {
    const entity = await getEntityByEndpoint(endpointId);
    return entity?.endpoints?.find(endpoint => endpoint.id === endpointId)?.card ?? null;
  } catch {
    return null;
  }
}

async function resolveEndpointContext(endpointId) {
  try {
    const entity = await getEntityByEndpoint(endpointId);
    const endpoint = entity?.endpoints?.find(item => item.id === endpointId);
    return entity && endpoint ? { entity, endpoint } : null;
  } catch {
    return null;
  }
}

async function handleIncomingMessage(signal) {
  const senderId = String(signal.from || '');
  if (!senderId) return false;
  const opened = await openSignal(senderId, signal, { maxAgeMs: Number.POSITIVE_INFINITY });
  if (!opened.ok) return false;
  const body = opened.signal;
  if (body.type !== 'message') return false;
  const identity = await ensureIdentity();
  if (body.to !== identity.id) return false;
  const entity = await getEntityByEndpoint(senderId);
  if (!entity) return false;
  const msgId = String(body.callId || '');
  const text = String(body.text || '').trim();
  if (!msgId || !text) return false;
  await createEntityMessage(entity.id, {
    msgId,
    direction: 'in',
    text,
    endpointId: senderId,
    fromId: senderId,
    at: Number.isFinite(body.ts) ? new Date(body.ts) : new Date(),
  });
  emit('orbit-reach', { entityId: entity.id, msgId, direction: 'in' });

  // Acknowledge back to the endpoint card that rang, so the sender can show
  // "Delivered" only after the message was verified and stored here.
  const senderEndpoint = entity.endpoints.find(endpoint => endpoint.id === senderId);
  if (senderEndpoint?.card?.push) {
    try {
      const receipt = await sealSignal(identity, {
        type: 'receipt',
        callId: msgId,
        to: senderId,
        state: 'delivered',
      });
      const credentials = await ringCredentials(senderEndpoint.card);
      await sendPush({ ...credentials, payload: receipt, ttl: MESSAGE_TTL, urgency: 'normal' });
    } catch {
      // Receipts are best-effort; the message itself is already stored.
    }
  }
  return true;
}

async function handleReceipt(signal) {
  const senderId = String(signal.from || '');
  if (!senderId) return false;
  const opened = await openSignal(senderId, signal, { maxAgeMs: Number.POSITIVE_INFINITY });
  if (!opened.ok) return false;
  const body = opened.signal;
  if (body.type !== 'receipt') return false;
  const identity = await ensureIdentity();
  if (body.to !== identity.id) return false;
  const result = await postEntityReceipt({ signal, fromEndpointId: senderId, msgId: String(body.callId || '') });
  if (result?.delivered) {
    emit('orbit-reach', { entityId: result.entityId, msgId: body.callId, status: 'delivered' });
    return true;
  }
  return false;
}

async function consumeSignal(signal, key) {
  if (!signal || !hasLocalIdentity()) return;
  const type = signal.type;
  try {
    if (type === 'message') {
      await handleIncomingMessage(signal);
      await removeCachedSignal(key);
      return;
    }
    if (type === 'receipt') {
      await handleReceipt(signal);
      await removeCachedSignal(key);
      return;
    }
    if (type === 'offer') {
      const context = await resolveEndpointContext(signal.from);
      if (!context) return;
      await handleSignal(signal, callHandlers(context.entity, context.endpoint), {
        resolveContact: resolveEndpointCard,
      });
      await removeCachedSignal(key);
      return;
    }
    if (type === 'answer' || type === 'hangup') {
      const active = activeSessions().some(session => session.callId === signal.callId);
      if (!active) {
        await removeCachedSignal(key);
        return;
      }
      await handleSignal(signal, {}, { resolveContact: resolveEndpointCard });
      await removeCachedSignal(key);
    }
  } catch (error) {
    // Keep the cached signal when the failure was transient (e.g. API down).
    if (typeof console !== 'undefined') console.warn('Orbit reach:', error?.message || error);
  }
}

async function drainReachSignals() {
  if (!hasLocalIdentity()) return;
  const signals = await drainSignals();
  for (const signal of signals) await consumeSignal(signal, null);
}

let started = false;

/** Start once from the shell entry point; safe to call from every app too. */
export function startReach() {
  if (started || typeof window === 'undefined') return;
  started = true;
  const begin = () => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', event => {
        const data = event.data || {};
        if (data.type === 'orbit-open-call') {
          // A notification click lands on the unified People app, whether or
          // not the shell was already open.
          document.querySelector('orbit-os')?.launch?.('people');
          void drainReachSignals().catch(() => {});
          return;
        }
        if (data.type !== 'orbit-signal' || !data.signal) return;
        void consumeSignal(data.signal, data.key);
      });
    }
    void drainReachSignals().catch(() => {});
  };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', begin, { once: true });
  else begin();
}

/** Explicit refresh for an app that just opened (e.g. notification click). */
export async function refreshReach() {
  await drainReachSignals().catch(() => {});
}
