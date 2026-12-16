/**
 * Self-sovereign identity and the "doorbell" transport.
 *
 * A device has no stable address: NAT, DHCP and CGNAT move it constantly. What
 * *is* stable is a Web Push subscription — an unguessable URL plus a P-256
 * keypair. That makes it a usable identity/endpoint: hand a contact a signed
 * card containing your public key and your push credentials, and they can ring
 * you later without either side owning a relay server.
 *
 * Layers, outermost first:
 *
 *   1. Identity key   — ECDSA P-256, generated in the page, never leaves it.
 *                       The raw public point is the identity id. Signs contact
 *                       cards and every signalling message.
 *   2. Contact card   — identity id + name + push credentials, signed by the
 *                       identity key. This is the thing you give out.
 *   3. Push envelope  — RFC 8291 (aes128gcm) encrypted to the receiver's
 *                       `p256dh` and authorised with a VAPID ES256 JWT
 *                       (RFC 8292). Only the receiver's push service can
 *                       decrypt it.
 *   4. Signal         — signed JSON inside the envelope: offer/answer/candidate
 *                       plus `from`/`ts`, so a receiver ignores strangers and
 *                       replays.
 *
 * Why VAPID is part of the card: a push subscription is bound to the
 * `applicationServerKey` used at subscribe time, and the push service only
 * accepts a JWT signed by that key. So the card carries the *private* VAPID key
 * as a scoped "ring me" capability. It cannot read anything (payloads are
 * encrypted to `p256dh`), cannot sign as the identity, and rotating the
 * subscription rotates the doorbell.
 *
 * Direct browser-to-push POSTs are only CORS-open on Mozilla autopush
 * (Firefox). `pushServiceDirectSend` reports that so the UI can be honest about
 * which browsers can ring a closed app and which need a rendezvous.
 *
 * Everything here is WebCrypto and `fetch`; no dependencies, and it runs under
 * Node's built-in WebCrypto for the tests.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

const IDENTITY_ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' };
const ECDH_ALG = { name: 'ECDH', namedCurve: 'P-256' };

/** RFC 8188 record size we advertise in the aes128gcm header. */
const RECORD_SIZE = 4096;
/** Final-record padding delimiter (RFC 8188 §2). */
const PAD_FINAL = 0x02;

/* --------------------------------------------------------------- encoding */

export function b64u(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(text) {
  const padded = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value) {
  return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

function readU32be(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/**
 * Stable JSON: object keys sorted at every level, so a signature survives a
 * trip through `JSON.parse(JSON.stringify(...))` on the other side.
 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

async function hkdf(ikm, salt, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const out = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(out);
}

/* --------------------------------------------------------------- identity */

/**
 * Create a fresh identity. `id` is the base64url of the raw uncompressed
 * P-256 point, so it can be re-imported for verification with no extra state.
 */
export async function createIdentity() {
  const pair = await crypto.subtle.generateKey(IDENTITY_ALG, true, ['sign', 'verify']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { id: b64u(raw), publicKey: pair.publicKey, privateKey: pair.privateKey };
}

/** Serialise for IndexedDB/localStorage storage. */
export async function exportIdentity(identity) {
  const [publicJwk, privateJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', identity.publicKey),
    crypto.subtle.exportKey('jwk', identity.privateKey),
  ]);
  return { id: identity.id, publicJwk, privateJwk };
}

/** Restore an identity produced by `exportIdentity`. */
export async function importIdentity(stored) {
  const [publicKey, privateKey] = await Promise.all([
    crypto.subtle.importKey('jwk', stored.publicJwk, IDENTITY_ALG, true, ['verify']),
    crypto.subtle.importKey('jwk', stored.privateJwk, IDENTITY_ALG, true, ['sign']),
  ]);
  return { id: stored.id, publicKey, privateKey };
}

export async function signBytes(privateKey, bytes) {
  const signature = await crypto.subtle.sign(SIGN_ALG, privateKey, bytes);
  return b64u(new Uint8Array(signature));
}

/** Verify a signature against a raw (base64url) identity public point. */
export async function verifyBytes(identityId, signature, bytes) {
  const key = await crypto.subtle.importKey('raw', unb64u(identityId), IDENTITY_ALG, false, ['verify']);
  return crypto.subtle.verify(SIGN_ALG, key, unb64u(signature), bytes);
}

/* ----------------------------------------------------------- contact card */

/**
 * Build the card you give a contact. `vapid` is `{ publicKey, privateKey }`
 * (extractable) for the subscription's `applicationServerKey`.
 */
export async function createContactCard(identity, { name, subscription, vapid, ts = Date.now() }) {
  const vapidPublic = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey)));
  const vapidPrivateJwk = await crypto.subtle.exportKey('jwk', vapid.privateKey);
  const body = {
    v: 1,
    id: identity.id,
    name: String(name || 'Contact'),
    ts,
    push: {
      endpoint: subscription.endpoint,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
      vapidPublic,
      vapidPrivateJwk,
    },
  };
  const sig = await signBytes(identity.privateKey, enc.encode(canonical(body)));
  return { ...body, sig };
}

/** True only when `id` actually signed the card body. */
export async function verifyContactCard(card) {
  if (!card || typeof card !== 'object' || !card.id || !card.sig) return false;
  const { sig, ...body } = card;
  try {
    return await verifyBytes(card.id, sig, enc.encode(canonical(body)));
  } catch {
    return false;
  }
}

/** `orbit-card:<base64url json>` — paste into a message or QR. */
export function encodeContactLink(card) {
  return `orbit-card:${b64u(enc.encode(JSON.stringify(card)))}`;
}

export function decodeContactLink(link) {
  const text = String(link || '').trim();
  if (!text.startsWith('orbit-card:')) throw new Error('Not an Orbit contact card');
  return JSON.parse(dec.decode(unb64u(text.slice('orbit-card:'.length))));
}

/* ------------------------------------------------------ session description */

/**
 * Compress an SDP before it goes into a signed signal. A media offer with
 * audio, video and ICE candidates is ~6 KB, which is larger than a Web Push
 * payload (max 3993 bytes); deflate brings it down to ~1.7 KB so the whole
 * signal still fits in one push. `unpackSdp` accepts both formats.
 */
export async function packSdp(description) {
  if (!description?.sdp) return description;
  if (typeof CompressionStream === 'function') {
    try {
      const input = new Blob([enc.encode(description.sdp)]).stream();
      const compressed = await new Response(
        input.pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer();
      return { type: description.type, sdpz: b64u(new Uint8Array(compressed)) };
    } catch {
      // Fall through to the uncompressed form; small SDPs still fit.
    }
  }
  return { type: description.type, sdp: description.sdp };
}

/** Reverse of `packSdp`; returns `{ type, sdp }`. */
export async function unpackSdp(description) {
  if (!description || typeof description !== 'object') {
    throw new Error('Signal has no session description');
  }
  if (typeof description.sdp === 'string') {
    return { type: description.type, sdp: description.sdp };
  }
  if (typeof description.sdpz === 'string') {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This browser cannot decompress the call description');
    }
    const compressed = unb64u(description.sdpz);
    const stream = new Blob([compressed]).stream().pipeThrough(
      new DecompressionStream('gzip'),
    );
    const sdp = dec.decode(await new Response(stream).arrayBuffer());
    return { type: description.type, sdp };
  }
  throw new Error('Signal has no session description');
}

/** Resolve the private VAPID key from a card so the card can be used to ring. */
export async function ringCredentials(card) {
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    card.push.vapidPrivateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  return {
    endpoint: card.push.endpoint,
    p256dh: card.push.p256dh,
    auth: card.push.auth,
    vapidPrivateKey: privateKey,
    // The card already carries the matching public point, so the private key
    // can stay non-extractable.
    vapidPublic: card.push.vapidPublic,
  };
}

/* ------------------------------------------------------------- signal body */

/**
 * Sign an inner signalling message. The outer push envelope is already
 * encrypted, but the push payload the service worker sees is plaintext to the
 * browser, so this is what proves *who* rang.
 */
export async function sealSignal(identity, signal, { ts = Date.now() } = {}) {
  const body = { v: 1, from: identity.id, ts, ...signal };
  const sig = await signBytes(identity.privateKey, enc.encode(canonical(body)));
  return { ...body, sig };
}

/**
 * Check a received signal: right sender, fresh, correctly signed. Returns
 * `{ ok, signal }` or `{ ok: false, reason }` — never throws on bad input.
 */
export async function openSignal(contactId, message, { maxAgeMs = 5 * 60_000, now = Date.now() } = {}) {
  if (!message || typeof message !== 'object') return { ok: false, reason: 'malformed' };
  const { sig, ...body } = message;
  if (body.from !== contactId) return { ok: false, reason: 'sender-mismatch' };
  if (!Number.isFinite(body.ts) || now - body.ts > maxAgeMs) return { ok: false, reason: 'stale' };
  let ok = false;
  try {
    ok = await verifyBytes(contactId, sig, enc.encode(canonical(body)));
  } catch {
    ok = false;
  }
  return ok ? { ok: true, signal: body } : { ok: false, reason: 'bad-signature' };
}

/* --------------------------------------------------------- push envelope */

/**
 * ECDH subscription keypair. A real subscription's private key lives inside the
 * browser's push service and is never exposed; this exists so the envelope can
 * be round-tripped in tests and self-checks.
 */
export async function createSubscriptionKeys() {
  const pair = await crypto.subtle.generateKey(ECDH_ALG, true, ['deriveBits']);
  const p256dh = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const auth = b64u(crypto.getRandomValues(new Uint8Array(16)));
  return { publicKey: pair.publicKey, privateKey: pair.privateKey, p256dh, auth };
}

/**
 * Encrypt a payload per RFC 8291 into the RFC 8188 aes128gcm body the push
 * service expects. Returns the raw bytes to POST.
 */
export async function encryptPushPayload({ p256dh, auth }, plaintext) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);

  const ephemeral = await crypto.subtle.generateKey(ECDH_ALG, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, ECDH_ALG, false, []);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, ephemeral.privateKey, 256),
  );

  // RFC 8291 §3.4: auth_info = "WebPush: info" || 0x00 || ua_public || as_public
  const authInfo = concat(enc.encode('WebPush: info\x00'), uaPublic, asPublic);
  const ikm = await hkdf(ecdhSecret, authSecret, authInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\x00'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\x00'), 12);

  // RFC 8188 header: salt(16) || rs(4) || idlen(1) || keyid(as_public).
  const header = concat(salt, u32be(RECORD_SIZE), new Uint8Array([asPublic.length]), asPublic);
  const record = concat(enc.encode(plaintext), new Uint8Array([PAD_FINAL]));
  // RFC 8291 caps the entire push body at 4096 bytes: 86 bytes of RFC 8188
  // header + 16 bytes of GCM tag + record + padding delimiter.
  if (record.length > 3994) {
    throw new Error('Push payload is too large for a single push message');
  }

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, record),
  );
  return concat(header, ciphertext);
}

/** Reverse of `encryptPushPayload`, for tests and local self-checks. */
export async function decryptPushPayload({ privateKey, p256dh, auth }, body) {
  const salt = body.slice(0, 16);
  const idLength = body[20];
  const asPublic = body.slice(21, 21 + idLength);
  const ciphertext = body.slice(21 + idLength);

  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  const asKey = await crypto.subtle.importKey('raw', asPublic, ECDH_ALG, false, []);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, privateKey, 256),
  );

  const authInfo = concat(enc.encode('WebPush: info\x00'), uaPublic, asPublic);
  const ikm = await hkdf(ecdhSecret, authSecret, authInfo, 32);
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\x00'), 16);
  const nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\x00'), 12);

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const record = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, ciphertext),
  );

  let end = record.length - 1;
  while (end >= 0 && record[end] === 0) end -= 1;
  if (record[end] !== PAD_FINAL) throw new Error('Push payload is missing its padding delimiter');
  return dec.decode(record.slice(0, end));
}

/* ------------------------------------------------------------------ VAPID */

/** Uncompressed P-256 point (base64url) that belongs in the `k=` parameter. */
export async function vapidPublicFromPrivate(privateKey) {
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  return b64u(concat(new Uint8Array([0x04]), unb64u(jwk.x), unb64u(jwk.y)));
}

/**
 * RFC 8292 VAPID JWT. `aud` is the push service origin, `sub` a mailto/https
 * identifier; push services do not verify `sub`, they only require it.
 */
export async function vapidJwt({ endpoint, privateKey, sub = 'mailto:orbit@localhost', lifetime = 12 * 3600 }) {
  const aud = new URL(endpoint).origin;
  const header = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64u(
    enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + lifetime, sub })),
  );
  const signature = await crypto.subtle.sign(SIGN_ALG, privateKey, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64u(new Uint8Array(signature))}`;
}

/**
 * Send one encrypted, VAPID-authorised push. Returns `{ ok, status }` on a
 * reply, or `{ ok: false, reason: 'blocked' | 'network' }` when the browser's
 * push service refuses a page-originated POST (CORS).
 */
export async function sendPush({
  endpoint,
  p256dh,
  auth,
  vapidPrivateKey,
  vapidPublic,
  payload,
  ttl = 60,
  urgency = 'high',
  fetchImpl = globalThis.fetch,
}) {
  const plaintext = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = await encryptPushPayload({ p256dh, auth }, plaintext);
  const token = await vapidJwt({ endpoint, privateKey: vapidPrivateKey });
  const k = vapidPublic || (await vapidPublicFromPrivate(vapidPrivateKey));

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(ttl),
        urgency,
        authorization: `vapid t=${token}, k=${k}`,
      },
      body,
    });
  } catch (error) {
    return { ok: false, reason: 'blocked', error: String(error?.message || error) };
  }
  return { ok: response.ok, status: response.status, reason: response.ok ? undefined : 'rejected' };
}

/** Push services known to allow (or refuse) a browser-originated POST. */
const DIRECT_SEND = {
  'https://updates.push.services.mozilla.com': 'yes',
  'https://fcm.googleapis.com': 'no',
  'https://web.push.apple.com': 'no',
};

export function pushServiceDirectSend(endpoint) {
  try {
    return DIRECT_SEND[new URL(endpoint).origin] || 'unknown';
  } catch {
    return 'unknown';
  }
}
