/**
 * Doorbell runtime — identity, push subscription, contact cards and the
 * offer/answer loop that rides on them.
 *
 * The page owns the identity and the contacts; the service worker (`/sw.js`)
 * owns delivery. They meet in Cache Storage: every push is stored under
 * `orbit-signals-v1` before a notification is shown, so a signal that arrives
 * while the app is closed is still there when it opens.
 *
 * Firefox is the only browser whose push service (Mozilla autopush) allows a
 * page to POST to it, so this is a Firefox-first PoC. `capability` from
 * `enable()` tells the UI which mode it is in.
 */
import {
  createContactCard,
  createIdentity,
  decodeContactLink,
  encodeContactLink,
  exportIdentity,
  importIdentity,
  openSignal,
  packSdp,
  pushServiceDirectSend,
  ringCredentials,
  sealSignal,
  sendPush,
  unpackSdp,
  verifyContactCard,
} from './identity.js';
import { STORES, dbDelete, dbGet, dbPut } from './browser-db.js';

const STORAGE_KEY = 'doorbell/state';
const SIGNAL_CACHE = 'orbit-signals-v1';
const VAPID_ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const sessions = new Map();
const sessionKey = (callId, role) => `${callId}:${role}`;
let identityCache = null;
let vapidCache = null;

/* ---------------------------------------------------------------- storage */

let storeCache = null;
let storeLoading = null;
let writeChain = Promise.resolve();

/**
 * Hydrate the doorbell identity/contact record from `orbit-browser` before
 * the shell renders. Synchronous helpers read the in-memory copy after this.
 */
export async function loadDoorbell() {
  if (storeCache) return storeCache;
  if (!storeLoading) {
    storeLoading = (async () => {
      try {
        const row = await dbGet(STORES.kv, STORAGE_KEY);
        storeCache = row?.value && typeof row.value === 'object' ? row.value : {};
      } catch {
        storeCache = {};
      }
      return storeCache;
    })().finally(() => {
      storeLoading = null;
    });
  }
  return storeLoading;
}

/** Drop the in-memory copy (database reset / tests). */
export function resetDoorbellCache() {
  storeCache = null;
  identityCache = null;
  vapidCache = null;
}

/** Resolve after queued doorbell writes reach IndexedDB. */
export function flushDoorbellWrites() {
  return writeChain.catch(() => undefined);
}

function readStore() {
  return storeCache || {};
}

async function writeStore(patch) {
  await loadDoorbell();
  const next = { ...readStore(), ...patch };
  storeCache = next;
  const snapshot = next;
  writeChain = writeChain
    .catch(() => undefined)
    .then(() =>
      dbPut(STORES.kv, {
        key: STORAGE_KEY,
        value: snapshot,
        updatedAt: new Date().toISOString(),
      }),
    )
    .catch(() => undefined);
  await writeChain;
  return next;
}

export function profile() {
  return readStore();
}

/** Short, copy-friendly form of an identity id. */
export function shortId(id) {
  if (!id) return '';
  return `${id.slice(0, 8)}…${id.slice(-4)}`;
}

/* --------------------------------------------------------------- identity */

/** Whether this browser has an identity at all (creates nothing). */
export function hasLocalIdentity() {
  return Boolean(readStore().identity?.id);
}

export async function ensureIdentity() {
  if (identityCache) return identityCache;
  await loadDoorbell();
  const stored = readStore();
  if (stored.identity) {
    identityCache = await importIdentity(stored.identity);
    return identityCache;
  }
  const identity = await createIdentity();
  await writeStore({ identity: await exportIdentity(identity) });
  identityCache = identity;
  return identity;
}

export async function ensureVapid() {
  if (vapidCache) return vapidCache;
  await loadDoorbell();
  const stored = readStore();
  if (stored.vapid?.publicJwk && stored.vapid?.privateJwk) {
    const [publicKey, privateKey] = await Promise.all([
      crypto.subtle.importKey('jwk', stored.vapid.publicJwk, VAPID_ALG, true, ['verify']),
      crypto.subtle.importKey('jwk', stored.vapid.privateJwk, VAPID_ALG, true, ['sign']),
    ]);
    vapidCache = { publicKey, privateKey };
    return vapidCache;
  }
  const pair = await crypto.subtle.generateKey(VAPID_ALG, true, ['sign', 'verify']);
  const [publicJwk, privateJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', pair.publicKey),
    crypto.subtle.exportKey('jwk', pair.privateKey),
  ]);
  await writeStore({ vapid: { publicJwk, privateJwk } });
  vapidCache = pair;
  return pair;
}

/**
 * Create the local identity and VAPID keys during onboarding. Push
 * subscription setup (`enable`) is attempted by the caller when the browser
 * exposes Notifications + Push.
 */
export async function initializeIdentity(name = 'Orbit user') {
  await loadDoorbell();
  const displayName = String(name || '').trim() || readStore().name || 'Orbit user';
  await ensureIdentity();
  await ensureVapid();
  return writeStore({ name: displayName });
}

/* ------------------------------------------------------------- doorbell */

function sameKey(existing, raw) {
  if (!existing) return false;
  const bytes = new Uint8Array(existing);
  if (bytes.length !== raw.length) return false;
  for (let index = 0; index < raw.length; index += 1) if (bytes[index] !== raw[index]) return false;
  return true;
}

/**
 * Ask for notification permission, subscribe to push and mint a signed card.
 * `name` is the display name contacts will see.
 */
export async function enable(name = 'Orbit user') {
  await loadDoorbell();
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('This browser does not expose the Push API');
  }
  // Permission must be requested from the click handler's gesture, so this is
  // the first await in the function.
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications were not allowed');

  const registration = await navigator.serviceWorker.ready;
  const vapid = await ensureVapid();
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey));

  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameKey(subscription.options?.applicationServerKey, rawPublic)) {
    // A subscription is bound to the key it was created with; rotate it when
    // the local identity has changed.
    await subscription.unsubscribe();
    subscription = null;
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: rawPublic,
    });
  }

  const json = subscription.toJSON();
  const push = { endpoint: subscription.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth };
  const identity = await ensureIdentity();
  const card = await createContactCard(identity, { name, subscription: push, vapid });
  const stored = await writeStore({ name, push, subscription: json, card });

  return {
    ...stored,
    capability: pushServiceDirectSend(subscription.endpoint),
    card,
  };
}

/** Re-mint the card after a name change, keeping the same subscription. */
export async function refreshCard(name) {
  await loadDoorbell();
  const stored = readStore();
  if (!stored.push) throw new Error('Set up your Orbit card first');
  const identity = await ensureIdentity();
  const vapid = await ensureVapid();
  const card = await createContactCard(identity, {
    name: name || stored.name || 'Orbit user',
    subscription: stored.push,
    vapid,
  });
  await writeStore({ name: name || stored.name, card });
  return card;
}

export function cardLink() {
  const card = readStore().card;
  return card ? encodeContactLink(card) : '';
}

/* -------------------------------------------------------------- contacts */

export async function addContact(input) {
  await loadDoorbell();
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Paste a contact card first');
  const card = raw.startsWith('orbit-card:') ? decodeContactLink(raw) : JSON.parse(raw);
  if (!(await verifyContactCard(card))) throw new Error('That card is not signed by its identity');
  const identity = await ensureIdentity();
  if (card.id === identity.id) throw new Error('That is your own card — use “Ring this device” instead');
  const stored = readStore();
  const contacts = (stored.contacts || []).filter(item => item.id !== card.id);
  contacts.push(card);
  await writeStore({ contacts });
  return card;
}

export function contacts() {
  return readStore().contacts || [];
}

export async function removeContact(id) {
  await loadDoorbell();
  const stored = readStore();
  await writeStore({ contacts: (stored.contacts || []).filter(card => card.id !== id) });
}

/* ------------------------------------------------------------ signal queue */

export async function drainSignals(filter = null) {
  if (typeof caches === 'undefined') return [];
  const cache = await caches.open(SIGNAL_CACHE);
  const requests = await cache.keys();
  const signals = [];
  for (const request of requests) {
    const response = await cache.match(request);
    if (!response) {
      await cache.delete(request);
      continue;
    }
    let signal = null;
    try {
      signal = await response.json();
    } catch {
      // A malformed entry should not block the rest of the queue.
    }
    if (typeof filter === 'function' && !filter(signal)) continue;
    await cache.delete(request);
    if (signal) signals.push(signal);
  }
  return signals;
}

/** Remove one cached signal after handling it live (the worker stored it). */
export async function removeCachedSignal(key) {
  if (!key || typeof caches === 'undefined') return false;
  try {
    const cache = await caches.open(SIGNAL_CACHE);
    return cache.delete(key);
  } catch {
    return false;
  }
}

export async function pendingSignalCount() {
  if (typeof caches === 'undefined') return 0;
  const cache = await caches.open(SIGNAL_CACHE);
  return (await cache.keys()).length;
}

/* ------------------------------------------------------------------ calls */

function makeStream() {
  try {
    return typeof MediaStream === 'function' ? new MediaStream() : null;
  } catch {
    return null;
  }
}

function stopStream(stream) {
  if (!stream?.getTracks) return;
  try {
    for (const track of stream.getTracks()) track.stop();
  } catch {
    // Already stopped tracks are harmless.
  }
}

function mediaError(error) {
  const name = error?.name || '';
  let message = error?.message || 'Camera and microphone could not be opened';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    message = 'Allow camera and microphone access in the browser to start a video call.';
  } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    message = 'No camera or microphone found for this call.';
  } else if (name === 'NotReadableError') {
    message = 'The camera or microphone is already in use by another app.';
  } else if (name === 'NotSupportedError') {
    message = 'This browser does not expose camera and microphone access.';
  }
  const next = new Error(message);
  next.name = name || next.name;
  return next;
}

/** Camera + microphone, falling back to voice when no camera exists. */
async function captureLocalMedia() {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    const error = new Error('This browser does not expose camera and microphone access');
    error.name = 'NotSupportedError';
    throw error;
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (error) {
    const name = error?.name || '';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
      return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    throw error;
  }
}

function releaseMedia(session) {
  const hadLocal = Boolean(session.localStream);
  const hadRemote = Boolean(session.remoteStream);
  if (hadLocal) stopStream(session.localStream);
  if (hadRemote) stopStream(session.remoteStream);
  session.localStream = null;
  session.remoteStream = null;
  if (hadLocal || hadRemote) session.handlers.onMedia?.(session);
}

function waitForIce(pc, timeout = 2600) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const check = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const timer = setTimeout(finish, timeout);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function wireChannel(session, channel) {
  session.channel = channel;
  channel.onopen = () => session.handlers.onOpen?.(session);
  channel.onclose = () => {
    releaseMedia(session);
    session.handlers.onState?.('closed', session);
  };
  channel.onmessage = event => session.handlers.onMessage?.(String(event.data), session);
}

function wirePeer(session) {
  const { pc } = session;
  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    session.handlers.onState?.(state, session);
    if (state === 'failed') {
      session.handlers.onError?.('The peer connection failed — both sides may be behind symmetric NAT.');
      releaseMedia(session);
    } else if (state === 'closed') {
      releaseMedia(session);
    }
  };
  pc.ondatachannel = event => wireChannel(session, event.channel);
  pc.ontrack = event => {
    if (!session.remoteStream) session.remoteStream = makeStream();
    if (session.remoteStream && !session.remoteStream.getTracks().includes(event.track)) {
      session.remoteStream.addTrack(event.track);
    }
    event.track.addEventListener?.('ended', () => session.handlers.onMedia?.(session), { once: true });
    session.handlers.onMedia?.(session);
  };
}

function description(pc) {
  return { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
}

/** Ring a contact with a real audio/video WebRTC call. Returns the callId and the push result. */
export async function ring(card, handlers = {}, { callId = crypto.randomUUID() } = {}) {
  await loadDoorbell();
  if (!card?.push) throw new Error('That contact has no doorbell');
  const identity = await ensureIdentity();
  const credentials = await ringCredentials(card);
  let localStream = null;
  try {
    localStream = await captureLocalMedia();
  } catch (error) {
    throw mediaError(error);
  }
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const session = {
    callId,
    pc,
    role: 'caller',
    handlers,
    peer: card,
    name: readStore().name || 'Orbit user',
    localStream,
    remoteStream: makeStream(),
  };
  const key = sessionKey(callId, 'caller');
  sessions.set(key, session);
  wirePeer(session);
  const cleanup = () => {
    stopStream(session.localStream);
    session.localStream = null;
    stopStream(session.remoteStream);
    session.remoteStream = null;
    sessions.delete(key);
    try {
      pc.close();
    } catch {
      // A closed peer connection is already released.
    }
    handlers.onMedia?.(session);
  };
  let signal;
  try {
    for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
    wireChannel(session, pc.createDataChannel('orbit', { ordered: true }));
    handlers.onMedia?.(session);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    handlers.onState?.('gathering', session);
    await waitForIce(pc);
    handlers.onState?.('ringing', session);

    signal = await sealSignal(identity, {
      type: 'offer',
      callId,
      to: card.id,
      name: readStore().name || 'Orbit user',
      sdp: await packSdp(description(pc)),
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  let result;
  try {
    result = await sendPush({ ...credentials, payload: signal, ttl: 60, urgency: 'high' });
  } catch (error) {
    result = { ok: false, reason: 'network', error: String(error?.message || error) };
  }
  if (!result.ok) {
    cleanup();
    const message =
      result.reason === 'blocked'
        ? 'This browser will not send the ring. Firefox can ring directly; Chromium and Safari need the rendezvous path.'
        : `The push service rejected the ring (${result.status ?? result.reason}).`;
    handlers.onError?.(message);
    handlers.onState?.('failed', session);
  }
  return { callId, result };
}

/** Route a signal that arrived from the worker (or from the queue). */
export async function handleSignal(signal, handlers = {}, options = {}) {
  await loadDoorbell();
  const identity = await ensureIdentity();
  const opened = await openSignal(signal.from, signal);
  if (!opened.ok) {
    handlers.onError?.(`Ignored a signal: ${opened.reason}`);
    return;
  }
  const message = opened.signal;
  if (message.to && message.to !== identity.id) return;

  const stored = readStore();
  let contact =
    message.from === identity.id
      ? stored.card
      : (stored.contacts || []).find(card => card.id === message.from);
  if (!contact?.push && typeof options.resolveContact === 'function') {
    try {
      contact = await options.resolveContact(message.from);
    } catch {
      contact = null;
    }
  }
  if (!contact?.push) {
    handlers.onError?.('Ignored a signal from an unknown contact');
    return;
  }

  if (message.type === 'offer') {
    const key = sessionKey(message.callId, 'callee');
    if (sessions.has(key)) return;
    let remote;
    try {
      remote = await unpackSdp(message.sdp);
    } catch (error) {
      handlers.onError?.(`Ignored an unreadable call offer: ${error?.message || error}`);
      return;
    }
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const session = {
      callId: message.callId,
      pc,
      role: 'callee',
      handlers,
      peer: contact,
      name: message.name || contact.name,
      localStream: null,
      remoteStream: makeStream(),
    };
    sessions.set(key, session);
    wirePeer(session);
    handlers.onState?.('connecting', session);

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: remote.sdp });
      let localStream = null;
      try {
        localStream = await captureLocalMedia();
      } catch (error) {
        // Still answer receive-only so the caller's video works when this
        // device has no camera/mic or permission was declined.
        handlers.onError?.(mediaError(error).message);
      }
      if (localStream) {
        session.localStream = localStream;
        for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
        handlers.onMedia?.(session);
      }
      await pc.setLocalDescription(await pc.createAnswer());
      await waitForIce(pc);

      const reply = await sealSignal(identity, {
        type: 'answer',
        callId: message.callId,
        to: message.from,
        sdp: await packSdp(description(pc)),
      });
      const result = await sendPush({ ...(await ringCredentials(contact)), payload: reply });
      if (!result.ok) handlers.onError?.(`Could not send the answer (${result.status ?? result.reason}).`);
    } catch (error) {
      stopStream(session.localStream);
      session.localStream = null;
      stopStream(session.remoteStream);
      session.remoteStream = null;
      sessions.delete(key);
      try {
        pc.close();
      } catch {
        // Already closed.
      }
      handlers.onState?.('failed', session);
      handlers.onError?.(`Could not answer the call: ${error?.message || error}`);
    }
  } else if (message.type === 'answer') {
    const session = sessions.get(sessionKey(message.callId, 'caller'));
    if (!session || session.pc.signalingState === 'stable') return;
    let answer;
    try {
      answer = await unpackSdp(message.sdp);
    } catch (error) {
      handlers.onError?.(`Ignored an unreadable call answer: ${error?.message || error}`);
      return;
    }
    await session.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
  } else if (message.type === 'hangup') {
    hangup(message.callId);
  }
}

export function sendData(callId, text) {
  const session = [...sessions.values()].find(
    item => item.callId === callId && item.channel?.readyState === 'open',
  );
  if (session) {
    session.channel.send(String(text));
    return true;
  }
  return false;
}

export function hangup(callId) {
  if (!callId) return;
  for (const [key, session] of [...sessions]) {
    if (session.callId !== callId) continue;
    try {
      session.channel?.close();
    } catch {
      // Closing an already-closed channel is fine.
    }
    try {
      session.pc.close();
    } catch {
      // Closing an already-closed peer connection is fine.
    }
    releaseMedia(session);
    sessions.delete(key);
    session.handlers.onState?.('closed', session);
  }
}

export function hangupAll() {
  for (const callId of new Set([...sessions.values()].map(session => session.callId))) hangup(callId);
}

export function activeSessions() {
  return [...sessions.values()];
}

/** Wipe the local identity, contacts and card from the browser database. */
export async function forgetIdentity() {
  hangupAll();
  identityCache = null;
  vapidCache = null;
  storeCache = {};
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => dbDelete(STORES.kv, STORAGE_KEY))
    .catch(() => undefined);
  await writeChain;
}
