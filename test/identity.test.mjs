import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  b64u,
  canonical,
  createContactCard,
  createIdentity,
  createSubscriptionKeys,
  decodeContactLink,
  decryptPushPayload,
  encodeContactLink,
  encryptPushPayload,
  exportIdentity,
  importIdentity,
  openSignal,
  packSdp,
  pushServiceDirectSend,
  ringCredentials,
  sealSignal,
  sendPush,
  unpackSdp,
  vapidJwt,
  vapidPublicFromPrivate,
  verifyBytes,
  verifyContactCard,
} from '../client/lib/identity.js';

const bytes = 'the quick brown fox — ünïcode ✓';

test('canonical JSON is order-independent and signature-safe', () => {
  assert.equal(canonical({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
  assert.equal(canonical(JSON.parse(canonical({ z: 1, a: 2 }))), canonical({ a: 2, z: 1 }));
});

test('identity signs and verifies, and rejects a tampered message', async () => {
  const identity = await createIdentity();
  const signature = await (await import('../client/lib/identity.js')).signBytes(
    identity.privateKey,
    new TextEncoder().encode(bytes),
  );
  assert.equal(await verifyBytes(identity.id, signature, new TextEncoder().encode(bytes)), true);
  assert.equal(await verifyBytes(identity.id, signature, new TextEncoder().encode(`${bytes}!`)), false);

  const restored = await importIdentity(await exportIdentity(identity));
  assert.equal(restored.id, identity.id);
  const again = await (await import('../client/lib/identity.js')).signBytes(
    restored.privateKey,
    new TextEncoder().encode(bytes),
  );
  assert.equal(await verifyBytes(identity.id, again, new TextEncoder().encode(bytes)), true);
});

test('contact card round-trips, verifies, and detects forgery', async () => {
  const identity = await createIdentity();
  const subscription = await createSubscriptionKeys();
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const card = await createContactCard(identity, {
    name: 'Alice',
    subscription: { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc', p256dh: subscription.p256dh, auth: subscription.auth },
    vapid,
  });

  assert.equal(await verifyContactCard(card), true);
  assert.equal(card.id, identity.id);
  assert.equal(card.name, 'Alice');

  const forged = { ...card, name: 'Mallory' };
  assert.equal(await verifyContactCard(forged), false);

  const link = encodeContactLink(card);
  assert.deepEqual(decodeContactLink(link), card);

  const ring = await ringCredentials(card);
  assert.equal(ring.endpoint, card.push.endpoint);
  assert.ok(ring.vapidPrivateKey);
});

test('push envelope encrypts to the subscription and detects tampering', async () => {
  const subscription = await createSubscriptionKeys();
  const body = await encryptPushPayload(subscription, bytes);
  assert.ok(body.length > 65);
  assert.equal(await decryptPushPayload(subscription, body), bytes);

  const tampered = body.slice();
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(() => decryptPushPayload(subscription, tampered));
});

// Produced by the reference `http_ece` implementation with fixed keys and salt.
// Guards the RFC 8188 detail that the AEAD additional data is empty.
const REFERENCE_VECTOR = {
  p256dh: 'BMUTPoPK_A7za9ERpZvOmdiNr0eVdNVO5m5k6sTsXlqXyvcRb37CSrbnQWb8oRVA9PGdpq_yOgDpbgjjh0cZULc',
  auth: 'ABEiM0RVZneImaq7zN3u_w',
  uaPrivateJwk: {
    kty: 'EC',
    crv: 'P-256',
    x: 'xRM-g8r8DvNr0RGlm86Z2I2vR5V01U7mbmTqxOxeWpc',
    y: 'yvcRb37CSrbnQWb8oRVA9PGdpq_yOgDpbgjjh0cZULc',
    d: 'lKHC7sVz83obxbjopbWNAqwsEmoBCIaqXVV0Zynk9MU',
    ext: true,
    key_ops: ['deriveBits'],
  },
  body:
    'oKGio6SlpqeoqaqrrK2urwAAEABBBLQRviKJFBhXcS1fQhtrMyabl9VZ6Hzuy1AV-MMPXnL5Bc_xTSEFu6-z1BTmF0wNTvkFBR0Wfh1usPn7Pt8Mg_21k2zEjhxWiXRFl0HWmYx-i9SnMrYYEot2Y3oV0TlCaDZHU_RFcF1ycxzVptcGwd48Mw',
  plaintext: 'reference vector for the doorbell',
};

test('decrypts a fixed aes128gcm vector from the reference implementation', async () => {
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    REFERENCE_VECTOR.uaPrivateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
  const plaintext = await decryptPushPayload(
    { privateKey, p256dh: REFERENCE_VECTOR.p256dh, auth: REFERENCE_VECTOR.auth },
    new Uint8Array(Buffer.from(REFERENCE_VECTOR.body, 'base64url')),
  );
  assert.equal(plaintext, REFERENCE_VECTOR.plaintext);
});

test('VAPID JWT carries the push origin and verifies with the public key', async () => {
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const endpoint = 'https://updates.push.services.mozilla.com/wpush/v2/token';
  const jwt = await vapidJwt({ endpoint, privateKey: vapid.privateKey, sub: 'mailto:alice@example.test' });
  const [header, payload, signature] = jwt.split('.');
  assert.equal(jwt.split('.').length, 3);

  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  assert.equal(claims.aud, 'https://updates.push.services.mozilla.com');
  assert.equal(claims.sub, 'mailto:alice@example.test');
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));

  const publicRaw = await vapidPublicFromPrivate(vapid.privateKey);
  const key = await crypto.subtle.importKey(
    'raw',
    Buffer.from(publicRaw, 'base64url'),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    Buffer.from(signature, 'base64url'),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  assert.equal(ok, true);
});

test('sendPush posts a decryptable body with VAPID auth headers', async () => {
  const subscription = await createSubscriptionKeys();
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  let captured = null;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return { ok: true, status: 201 };
  };

  const result = await sendPush({
    endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/token',
    p256dh: subscription.p256dh,
    auth: subscription.auth,
    vapidPrivateKey: vapid.privateKey,
    payload: { type: 'offer', sdp: 'v=0' },
    fetchImpl,
  });

  assert.deepEqual(result, { ok: true, status: 201, reason: undefined });
  assert.equal(captured.url, 'https://updates.push.services.mozilla.com/wpush/v2/token');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers['content-encoding'], 'aes128gcm');
  assert.match(captured.init.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
  assert.ok(captured.init.body instanceof Uint8Array);

  const plaintext = await decryptPushPayload(subscription, captured.init.body);
  assert.deepEqual(JSON.parse(plaintext), { type: 'offer', sdp: 'v=0' });
});

test('sendPush reports a blocked browser push service instead of throwing', async () => {
  const subscription = await createSubscriptionKeys();
  const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const result = await sendPush({
    endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    p256dh: subscription.p256dh,
    auth: subscription.auth,
    vapidPrivateKey: vapid.privateKey,
    payload: 'ring',
    fetchImpl: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'blocked');
});

test('only Mozilla autopush accepts a page-originated POST', () => {
  assert.equal(pushServiceDirectSend('https://updates.push.services.mozilla.com/wpush/v2/x'), 'yes');
  assert.equal(pushServiceDirectSend('https://fcm.googleapis.com/fcm/send/x'), 'no');
  assert.equal(pushServiceDirectSend('https://web.push.apple.com/x'), 'no');
  assert.equal(pushServiceDirectSend('not a url'), 'unknown');
});

test('signals are signed, fresh, and bound to the sender', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const message = await sealSignal(alice, { type: 'offer', callId: 'c1', sdp: 'v=0' });

  const ok = await openSignal(alice.id, message);
  assert.equal(ok.ok, true);
  assert.equal(ok.signal.type, 'offer');

  assert.equal((await openSignal(bob.id, message)).reason, 'sender-mismatch');

  const stale = await sealSignal(alice, { type: 'offer', callId: 'c2' }, { ts: Date.now() - 10 * 60_000 });
  assert.equal((await openSignal(alice.id, stale)).reason, 'stale');

  const tampered = { ...message, sdp: 'v=evil' };
  assert.equal((await openSignal(alice.id, tampered)).reason, 'bad-signature');
});

test('SDP is compressed to fit a single push payload and round-trips', async () => {
  const sdp = `v=0\r\n${'a=candidate:1 1 udp 2122260223 192.168.1.20 54321 typ host generation 0\r\n'.repeat(80)}`;
  const packed = await packSdp({ type: 'offer', sdp });
  assert.equal(packed.type, 'offer');
  assert.equal(packed.sdp, undefined);
  assert.match(packed.sdpz, /^[\w-]+$/);
  assert.ok(packed.sdpz.length < sdp.length / 2);
  assert.deepEqual(await unpackSdp(packed), { type: 'offer', sdp });

  // Older/uncompressed signals stay readable.
  assert.deepEqual(await unpackSdp({ type: 'answer', sdp: 'v=0' }), { type: 'answer', sdp: 'v=0' });
});

test('push payload enforces the RFC 8291 single-push byte limit', async () => {
  const subscription = await createSubscriptionKeys();
  const max = 'x'.repeat(3993);
  const body = await encryptPushPayload(subscription, max);
  assert.ok(body.length <= 4096);
  assert.equal(await decryptPushPayload(subscription, body), max);
  await assert.rejects(() => encryptPushPayload(subscription, `${max}x`), /too large/);
});

test('base64url round-trips arbitrary bytes', () => {
  const raw = crypto.getRandomValues(new Uint8Array(65));
  assert.deepEqual(Buffer.from(b64u(raw), 'base64url'), Buffer.from(raw));
});
