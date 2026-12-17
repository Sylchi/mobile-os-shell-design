/**
 * Browser-local WebAuthn relying party.
 *
 * The static shell has no server. The browser itself is the relying party:
 * onboarding registers a passkey against this origin, the public credential is
 * kept in IndexedDB (`orbit-browser`), and later visits are unlocked only when
 * the authenticator signs a fresh challenge with that credential.
 *
 * There is exactly one gate: the shell entry. Credentials and challenges live
 * in IndexedDB; the unlocked marker lives in page memory so a reload always
 * asks the user to identify themselves again.
 */
import {
  STORES,
  dbDelete,
  dbGet,
  dbGetAll,
  dbPut,
  mutate,
} from './browser-db.js';

const RP_NAME = 'Orbit One';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SUPPORTED_ALGORITHMS = new Map([
  [-7, { name: 'ES256', kty: 'EC' }],
  [-257, { name: 'RS256', kty: 'RSA' }],
  [-8, { name: 'EdDSA', kty: 'OKP' }],
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const session = {
  unlocked: false,
  startedAt: null,
  credentialId: null,
};

function coded(message, code = 'AUTH_ERROR', status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function announce() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('orbit-auth-changed'));
  }
}

/* ------------------------------------------------------------- encoding */

function bytesOf(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') return encoder.encode(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  return new Uint8Array(0);
}

export function toBase64Url(input) {
  const bytes = bytesOf(input);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value) {
  const text = String(value ?? '').replace(/-/g, '+').replace(/_/g, '/');
  if (!text) return new Uint8Array(0);
  const binary = atob(text + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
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

function equalBytes(left, right) {
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/* ---------------------------------------------------------------- CBOR */

const MAX_DEPTH = 32;

function readU16(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readU32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function readArgument(bytes, start, additional) {
  if (additional < 24) return { value: additional, offset: start, indefinite: false };
  if (additional === 24) {
    if (start + 1 > bytes.length) throw new Error('CBOR: truncated uint8');
    return { value: bytes[start], offset: start + 1, indefinite: false };
  }
  if (additional === 25) {
    if (start + 2 > bytes.length) throw new Error('CBOR: truncated uint16');
    return { value: readU16(bytes, start), offset: start + 2, indefinite: false };
  }
  if (additional === 26) {
    if (start + 4 > bytes.length) throw new Error('CBOR: truncated uint32');
    return { value: readU32(bytes, start), offset: start + 4, indefinite: false };
  }
  if (additional === 27) {
    if (start + 8 > bytes.length) throw new Error('CBOR: truncated uint64');
    const view = new DataView(bytes.buffer, bytes.byteOffset + start, 8);
    const value = view.getBigUint64(0);
    return {
      value: value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value,
      offset: start + 8,
      indefinite: false,
    };
  }
  if (additional === 31) return { value: 0, offset: start, indefinite: true };
  throw new Error(`CBOR: unsupported additional information ${additional}`);
}

function decodeCbor(input, offset = 0, depth = 0) {
  const bytes = bytesOf(input);
  if (depth > MAX_DEPTH) throw new Error('CBOR: nesting is too deep');
  if (offset >= bytes.length) throw new Error('CBOR: unexpected end of input');
  const initial = bytes[offset];
  const major = initial >> 5;
  const additional = initial & 0x1f;
  let cursor = offset + 1;

  if (major === 7) {
    switch (additional) {
      case 20:
        return { value: false, offset: cursor };
      case 21:
        return { value: true, offset: cursor };
      case 22:
        return { value: null, offset: cursor };
      case 23:
        return { value: undefined, offset: cursor };
      case 25: {
        if (cursor + 2 > bytes.length) throw new Error('CBOR: truncated float16');
        const half = readU16(bytes, cursor);
        const sign = half & 0x8000 ? -1 : 1;
        const exponent = (half >> 10) & 0x1f;
        const fraction = half & 0x3ff;
        let value;
        if (exponent === 0) value = fraction * 2 ** -24;
        else if (exponent === 31) value = fraction ? Number.NaN : Number.POSITIVE_INFINITY;
        else value = (fraction + 1024) * 2 ** (exponent - 25);
        return { value: sign * value, offset: cursor + 2 };
      }
      case 26: {
        if (cursor + 4 > bytes.length) throw new Error('CBOR: truncated float32');
        const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, 4);
        return { value: view.getFloat32(0), offset: cursor + 4 };
      }
      case 27: {
        if (cursor + 8 > bytes.length) throw new Error('CBOR: truncated float64');
        const view = new DataView(bytes.buffer, bytes.byteOffset + cursor, 8);
        return { value: view.getFloat64(0), offset: cursor + 8 };
      }
      default:
        throw new Error(`CBOR: unsupported simple value ${additional}`);
    }
  }

  const argument = readArgument(bytes, cursor, additional);
  cursor = argument.offset;
  if (argument.indefinite) throw new Error('CBOR: indefinite lengths are not supported');
  const length = Number(argument.value);

  if (major === 0) return { value: length, offset: cursor };
  if (major === 1) {
    return { value: typeof argument.value === 'bigint' ? -1n - argument.value : -1 - length, offset: cursor };
  }
  if (major === 2) {
    if (cursor + length > bytes.length) throw new Error('CBOR: truncated byte string');
    return { value: bytes.subarray(cursor, cursor + length), offset: cursor + length };
  }
  if (major === 3) {
    if (cursor + length > bytes.length) throw new Error('CBOR: truncated text string');
    return { value: decoder.decode(bytes.subarray(cursor, cursor + length)), offset: cursor + length };
  }
  if (major === 4) {
    const value = [];
    for (let index = 0; index < length; index += 1) {
      const item = decodeCbor(bytes, cursor, depth + 1);
      value.push(item.value);
      cursor = item.offset;
    }
    return { value, offset: cursor };
  }
  if (major === 5) {
    const value = new Map();
    for (let index = 0; index < length; index += 1) {
      const key = decodeCbor(bytes, cursor, depth + 1);
      cursor = key.offset;
      const item = decodeCbor(bytes, cursor, depth + 1);
      cursor = item.offset;
      value.set(key.value, item.value);
    }
    return { value, offset: cursor };
  }
  if (major === 6) return decodeCbor(bytes, cursor, depth + 1);
  throw new Error(`CBOR: unsupported major type ${major}`);
}

function mapGet(map, key, fallback = undefined) {
  return map instanceof Map && map.has(key) ? map.get(key) : fallback;
}

/* ---------------------------------------------------------- WebAuthn data */

export function parseClientData(input) {
  let text;
  try {
    text = typeof input === 'string' ? input : decoder.decode(bytesOf(input));
  } catch {
    throw coded('The client data is not valid UTF-8.', 'BAD_CLIENT_DATA');
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw coded('The client data is not valid JSON.', 'BAD_CLIENT_DATA');
  }
  if (!data || typeof data !== 'object') throw coded('The client data is empty.', 'BAD_CLIENT_DATA');
  return {
    type: String(data.type ?? ''),
    challenge: String(data.challenge ?? ''),
    origin: String(data.origin ?? ''),
    crossOrigin: data.crossOrigin === true,
  };
}

export function parseAuthenticatorData(input) {
  const bytes = bytesOf(input);
  if (bytes.length < 37) throw coded('The authenticator data is too short.', 'BAD_AUTH_DATA');
  const rpIdHash = bytes.subarray(0, 32);
  const flagsByte = bytes[32];
  const flags = {
    up: (flagsByte & 0x01) !== 0,
    uv: (flagsByte & 0x04) !== 0,
    at: (flagsByte & 0x40) !== 0,
    ed: (flagsByte & 0x80) !== 0,
  };
  const counter = readU32(bytes, 33);
  let cursor = 37;
  let aaguid = null;
  let credentialId = null;
  let coseKey = null;
  if (flags.at) {
    if (bytes.length < cursor + 18) throw coded('The attested credential data is truncated.', 'BAD_AUTH_DATA');
    aaguid = hex(bytes.subarray(cursor, cursor + 16));
    const credentialLength = readU16(bytes, cursor + 16);
    cursor += 18;
    if (bytes.length < cursor + credentialLength) {
      throw coded('The credential id is truncated.', 'BAD_AUTH_DATA');
    }
    credentialId = bytes.subarray(cursor, cursor + credentialLength);
    cursor += credentialLength;
    const parsed = decodeCbor(bytes, cursor);
    if (!(parsed.value instanceof Map)) throw coded('The credential public key is not a COSE map.', 'BAD_AUTH_DATA');
    coseKey = parsed.value;
  }
  return { rpIdHash, flags, counter, aaguid, credentialId, coseKey };
}

export function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw coded('The COSE key is not a map.', 'BAD_CREDENTIAL_KEY');
  const kty = mapGet(cose, 1);
  const alg = mapGet(cose, 3);
  const algorithm = SUPPORTED_ALGORITHMS.get(alg);
  if (!algorithm) throw coded(`Unsupported credential algorithm ${String(alg)}.`, 'BAD_ALGORITHM');
  if (algorithm.kty === 'EC' && kty !== 2) throw coded('The credential key type does not match its algorithm.', 'BAD_CREDENTIAL_KEY');
  if (algorithm.kty === 'RSA' && kty !== 3) throw coded('The credential key type does not match its algorithm.', 'BAD_CREDENTIAL_KEY');
  if (algorithm.kty === 'OKP' && kty !== 1) throw coded('The credential key type does not match its algorithm.', 'BAD_CREDENTIAL_KEY');

  if (algorithm.kty === 'EC') {
    const curve = mapGet(cose, -1);
    if (curve !== 1) throw coded('Only P-256 EC credentials are supported.', 'BAD_CREDENTIAL_KEY');
    const x = mapGet(cose, -2);
    const y = mapGet(cose, -3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
      throw coded('The EC public key coordinates are invalid.', 'BAD_CREDENTIAL_KEY');
    }
    return { jwk: { kty: 'EC', crv: 'P-256', x: toBase64Url(x), y: toBase64Url(y) }, alg, algorithm };
  }
  if (algorithm.kty === 'RSA') {
    const n = mapGet(cose, -1);
    const e = mapGet(cose, -2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 128 || e.length === 0) {
      throw coded('The RSA public key is invalid.', 'BAD_CREDENTIAL_KEY');
    }
    return { jwk: { kty: 'RSA', n: toBase64Url(n), e: toBase64Url(e) }, alg, algorithm };
  }
  const curve = mapGet(cose, -1);
  if (curve !== 6) throw coded('Only Ed25519 OKP credentials are supported.', 'BAD_CREDENTIAL_KEY');
  const x = mapGet(cose, -2);
  if (!(x instanceof Uint8Array) || x.length !== 32) {
    throw coded('The Ed25519 public key is invalid.', 'BAD_CREDENTIAL_KEY');
  }
  return { jwk: { kty: 'OKP', crv: 'Ed25519', x: toBase64Url(x) }, alg, algorithm };
}

/** WebAuthn ECDSA signatures are DER; WebCrypto expects raw r||s. */
function derToRaw(signature) {
  const bytes = bytesOf(signature);
  if (bytes.length === 64 && bytes[0] !== 0x30) return bytes;
  if (bytes[0] !== 0x30) throw new Error('The ECDSA signature is not DER encoded.');
  let offset = 2;
  if (bytes[1] & 0x80) offset += bytes[1] & 0x7f;
  if (bytes[offset] !== 0x02) throw new Error('The ECDSA signature is missing r.');
  let rLength = bytes[offset + 1];
  offset += 2;
  let r = bytes.subarray(offset, offset + rLength);
  offset += rLength;
  if (bytes[offset] !== 0x02) throw new Error('The ECDSA signature is missing s.');
  let sLength = bytes[offset + 1];
  offset += 2;
  let s = bytes.subarray(offset, offset + sLength);
  while (r.length > 32 && r[0] === 0) r = r.subarray(1);
  while (s.length > 32 && s[0] === 0) s = s.subarray(1);
  if (r.length > 32 || s.length > 32) throw new Error('The ECDSA signature is too large.');
  const out = new Uint8Array(64);
  out.set(r, 32 - r.length);
  out.set(s, 64 - s.length);
  return out;
}

async function verifyWithJwk(jwk, algorithm, data, signature) {
  let params;
  if (algorithm.name === 'ES256') params = { name: 'ECDSA', namedCurve: 'P-256' };
  else if (algorithm.name === 'RS256') params = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  else if (algorithm.name === 'EdDSA') params = { name: 'Ed25519' };
  else throw coded(`Unsupported credential algorithm ${algorithm.name}.`, 'BAD_ALGORITHM');
  const key = await crypto.subtle.importKey('jwk', jwk, params, false, ['verify']);
  const verifyParams =
    algorithm.name === 'ES256'
      ? { name: 'ECDSA', hash: 'SHA-256' }
      : algorithm.name === 'RS256'
        ? { name: 'RSASSA-PKCS1-v1_5' }
        : { name: 'Ed25519' };
  const sig = algorithm.name === 'ES256' ? derToRaw(signature) : bytesOf(signature);
  return crypto.subtle.verify(verifyParams, key, sig, bytesOf(data));
}

function checkClientData(clientData, { type, challenge, origin }) {
  if (clientData.type !== type) {
    throw coded(`Unexpected client data type "${clientData.type || 'missing'}".`, 'BAD_CLIENT_DATA');
  }
  if (clientData.challenge !== challenge) {
    throw coded('The challenge does not match the pending request.', 'CHALLENGE_MISMATCH');
  }
  if (clientData.crossOrigin) throw coded('Cross-origin WebAuthn responses are not accepted.', 'BAD_CLIENT_DATA');
  if (clientData.origin !== origin) {
    throw coded(`The response came from ${clientData.origin || 'an unknown origin'}, expected ${origin}.`, 'ORIGIN_MISMATCH');
  }
}

export async function verifyRegistration({ attestationObject, clientDataJSON, challenge, origin, rpId }) {
  const clientData = parseClientData(clientDataJSON);
  checkClientData(clientData, { type: 'webauthn.create', challenge, origin });
  const attestation = decodeCbor(attestationObject, 0).value;
  if (!(attestation instanceof Map)) throw coded('The attestation object is not a CBOR map.', 'BAD_ATTESTATION');
  const fmt = String(mapGet(attestation, 'fmt', 'none'));
  const authData = mapGet(attestation, 'authData');
  if (!(authData instanceof Uint8Array)) throw coded('The attestation object has no authenticator data.', 'BAD_ATTESTATION');
  const parsed = parseAuthenticatorData(authData);
  if (!parsed.flags.up) throw coded('The authenticator did not report a user presence check.', 'NO_USER_PRESENCE');
  if (!parsed.flags.at || !parsed.credentialId || !parsed.coseKey) {
    throw coded('The registration did not include a credential.', 'BAD_ATTESTATION');
  }
  const rpHash = await sha256(encoder.encode(rpId));
  if (!equalBytes(parsed.rpIdHash, rpHash)) {
    throw coded('The registration was created for a different relying party.', 'RP_MISMATCH');
  }
  const { jwk, alg } = coseToJwk(parsed.coseKey);
  return {
    credentialId: toBase64Url(parsed.credentialId),
    publicKey: jwk,
    alg,
    counter: parsed.counter,
    uv: parsed.flags.uv,
    aaguid: parsed.aaguid,
    fmt,
  };
}

export async function verifyAssertion({
  authenticatorData,
  signature,
  clientDataJSON,
  challenge,
  origin,
  rpId,
  publicKey,
  alg,
  counter = 0,
}) {
  const clientData = parseClientData(clientDataJSON);
  checkClientData(clientData, { type: 'webauthn.get', challenge, origin });
  const authBytes = bytesOf(authenticatorData);
  const parsed = parseAuthenticatorData(authBytes);
  if (!parsed.flags.up) throw coded('The authenticator did not report a user presence check.', 'NO_USER_PRESENCE');
  const rpHash = await sha256(encoder.encode(rpId));
  if (!equalBytes(parsed.rpIdHash, rpHash)) {
    throw coded('The assertion was created for a different relying party.', 'RP_MISMATCH');
  }
  const algorithm = SUPPORTED_ALGORITHMS.get(alg);
  if (!algorithm) throw coded(`Unsupported credential algorithm ${String(alg)}.`, 'BAD_ALGORITHM');
  const signed = concat(authBytes, await sha256(bytesOf(clientDataJSON)));
  let valid = false;
  try {
    valid = await verifyWithJwk(publicKey, algorithm, signed, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw coded('The assertion signature is not valid.', 'BAD_SIGNATURE');
  if (parsed.counter !== 0 && counter !== 0 && parsed.counter <= counter) {
    throw coded('The authenticator signature counter did not increase.', 'COUNTER_REPLAY');
  }
  return {
    up: parsed.flags.up,
    uv: parsed.flags.uv,
    counter: parsed.counter === 0 ? counter : parsed.counter,
  };
}

/* --------------------------------------------------------------- storage */

function currentContext() {
  if (typeof location !== 'undefined' && location?.hostname) {
    return { rpId: location.hostname.toLowerCase(), origin: location.origin };
  }
  return { rpId: 'localhost', origin: 'http://localhost' };
}

function publicCredential(row) {
  return {
    id: row.id,
    label: row.label || 'Passkey',
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt ?? null,
    transports: row.transports ?? [],
    userVerified: row.userVerified === true,
  };
}

async function credentialsFor(rpId) {
  const rows = await dbGetAll(STORES.authCredentials);
  return rows.filter(row => row.rpId === rpId || !row.rpId);
}

function randomChallenge() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function issueChallenge(kind, context) {
  const challenge = randomChallenge();
  await dbPut(STORES.authChallenges, {
    id: challenge,
    kind,
    rpId: context.rpId,
    origin: context.origin,
    createdAt: Date.now(),
  });
  return challenge;
}

async function consumeChallenge(challenge, kind) {
  const id = String(challenge || '');
  const row = await dbGet(STORES.authChallenges, id);
  if (!row) throw coded('This passkey request expired. Start again.', 'CHALLENGE_EXPIRED');
  await dbDelete(STORES.authChallenges, id);
  if (row.kind !== kind) throw coded('This passkey request is for a different action.', 'CHALLENGE_MISMATCH');
  if (Date.now() - Number(row.createdAt ?? 0) > CHALLENGE_TTL_MS) {
    throw coded('This passkey request expired. Start again.', 'CHALLENGE_EXPIRED');
  }
  return { rpId: row.rpId, origin: row.origin };
}

/* ------------------------------------------------------------------ API */

export async function authStatus() {
  const context = currentContext();
  let contextError = null;
  try {
    // A WebAuthn rpId cannot be an IP address.
    if (/^\d+\.\d+\.\d+\.\d+$/.test(context.rpId) || context.rpId.startsWith('[')) {
      contextError = 'Passkeys need a hostname such as localhost or HTTPS, not an IP address.';
    }
  } catch {
    contextError = 'The origin is unavailable.';
  }
  const credentials = await dbGetAll(STORES.authCredentials);
  const configured = credentials.length > 0;
  return {
    configured,
    requireUnlock: configured,
    unlocked: Boolean(session.unlocked),
    sessionStartedAt: session.startedAt,
    credentials: credentials.map(publicCredential),
    methods: { passkey: configured },
    rpId: contextError ? null : context.rpId,
    origin: contextError ? null : context.origin,
    error: contextError,
  };
}

export function isUnlocked() {
  return Boolean(session.unlocked);
}

export async function beginRegistration({ label = '' } = {}) {
  const context = currentContext();
  const credentials = await credentialsFor(context.rpId);
  if (credentials.length > 0 && !session.unlocked) {
    throw coded('Unlock the shell before adding another passkey.', 'LOCKED', 403);
  }
  const challenge = await issueChallenge('register', context);
  return {
    options: {
      challenge,
      rp: { id: context.rpId, name: RP_NAME },
      user: {
        id: toBase64Url(encoder.encode('orbit-local-user')),
        name: 'orbit',
        displayName: 'Orbit One',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
        { type: 'public-key', alg: -8 },
      ],
      timeout: 120_000,
      attestation: 'none',
      authenticatorSelection: {
        residentKey: 'preferred',
        requireResidentKey: false,
        userVerification: 'preferred',
      },
      excludeCredentials: credentials.map(row => ({
        type: 'public-key',
        id: row.id,
        transports: row.transports ?? [],
      })),
    },
    label: String(label ?? '').trim() || null,
  };
}

export async function finishRegistration(body = {}) {
  if (!body.clientDataJSON || !body.attestationObject) {
    throw coded('The registration response is incomplete.', 'BAD_REQUEST');
  }
  const clientDataBuffer = fromBase64Url(body.clientDataJSON);
  const clientData = parseClientData(clientDataBuffer);
  const context = await consumeChallenge(clientData.challenge, 'register');
  const verified = await verifyRegistration({
    attestationObject: fromBase64Url(body.attestationObject),
    clientDataJSON: clientDataBuffer,
    challenge: clientData.challenge,
    origin: context.origin,
    rpId: context.rpId,
  });
  return mutate('auth', async () => {
    const existing = await dbGet(STORES.authCredentials, verified.credentialId);
    const count = (await dbGetAll(STORES.authCredentials)).length;
    const now = new Date().toISOString();
    const transports = Array.isArray(body.transports)
      ? body.transports.map(item => String(item)).slice(0, 8)
      : [];
    const label =
      String(body.label ?? '').trim().slice(0, 60) ||
      existing?.label ||
      `Passkey ${count + 1}`;
    const record = {
      id: verified.credentialId,
      label,
      publicKey: verified.publicKey,
      alg: verified.alg,
      counter: verified.counter,
      transports,
      userVerified: verified.uv,
      aaguid: verified.aaguid,
      fmt: verified.fmt,
      rpId: context.rpId,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: null,
    };
    await dbPut(STORES.authCredentials, record);
    session.unlocked = true;
    session.startedAt = now;
    session.credentialId = verified.credentialId;
    announce();
    return {
      credential: {
        id: verified.credentialId,
        label,
        createdAt: record.createdAt,
        transports,
        userVerified: verified.uv,
      },
    };
  });
}

export async function beginLogin({ attachment } = {}) {
  const context = currentContext();
  const all = await credentialsFor(context.rpId);
  if (all.length === 0) throw coded('No passkey is registered on this device yet.', 'NOT_CONFIGURED', 409);
  const preferred = all.filter(row => {
    const internal = (row.transports ?? []).includes('internal');
    return attachment === 'platform' ? internal : attachment === 'cross-platform' ? !internal : true;
  });
  const credentials = preferred.length > 0 ? preferred : all;
  const challenge = await issueChallenge('login', context);
  return {
    options: {
      challenge,
      rpId: context.rpId,
      timeout: 120_000,
      userVerification: 'preferred',
      allowCredentials: credentials.map(row => ({
        type: 'public-key',
        id: row.id,
        transports: row.transports ?? [],
      })),
    },
  };
}

export async function finishLogin(body = {}) {
  if (!body.credentialId || !body.clientDataJSON || !body.authenticatorData || !body.signature) {
    throw coded('The unlock response is incomplete.', 'BAD_REQUEST');
  }
  const clientDataBuffer = fromBase64Url(body.clientDataJSON);
  const clientData = parseClientData(clientDataBuffer);
  const context = await consumeChallenge(clientData.challenge, 'login');
  const credential = await dbGet(STORES.authCredentials, String(body.credentialId));
  if (!credential) throw coded('That passkey is not registered here.', 'UNKNOWN_CREDENTIAL', 404);
  if (credential.rpId !== context.rpId) {
    throw coded('That passkey was registered for a different hostname.', 'RP_MISMATCH', 400);
  }
  const verified = await verifyAssertion({
    authenticatorData: fromBase64Url(body.authenticatorData),
    signature: fromBase64Url(body.signature),
    clientDataJSON: clientDataBuffer,
    challenge: clientData.challenge,
    origin: context.origin,
    rpId: context.rpId,
    publicKey: credential.publicKey,
    alg: credential.alg,
    counter: credential.counter ?? 0,
  });
  const now = new Date().toISOString();
  await dbPut(STORES.authCredentials, {
    ...credential,
    counter: verified.counter,
    lastUsedAt: now,
    userVerified: verified.uv,
  });
  session.unlocked = true;
  session.startedAt = now;
  session.credentialId = credential.id;
  announce();
  return {
    credentialId: credential.id,
    label: credential.label || 'Passkey',
    userVerified: verified.uv,
  };
}

export async function logout() {
  const hadSession = session.unlocked;
  session.unlocked = false;
  session.startedAt = null;
  session.credentialId = null;
  if (hadSession) announce();
  return { ok: true };
}

export async function setAuthPolicy({ requireUnlock } = {}) {
  const credentials = await dbGetAll(STORES.authCredentials);
  if (!requireUnlock && credentials.length > 0) {
    throw coded('This shell always asks you to identify yourself on entry.', 'LOCK_REQUIRED');
  }
  return { requireUnlock: credentials.length > 0 };
}

export async function removeCredential(id) {
  if (!session.unlocked) throw coded('Unlock the shell before removing a passkey.', 'LOCKED', 403);
  await dbDelete(STORES.authCredentials, String(id));
  const remaining = (await dbGetAll(STORES.authCredentials)).length;
  if (remaining === 0) {
    session.unlocked = false;
    session.startedAt = null;
    session.credentialId = null;
  }
  announce();
  return { removed: true, requireUnlock: remaining > 0 };
}

/** Clear the in-memory unlocked marker (tests, database reset). */
export function resetAuthSession() {
  session.unlocked = false;
  session.startedAt = null;
  session.credentialId = null;
}

export const _internal = {
  decodeCbor,
  mapGet,
  derToRaw,
  equalBytes,
  currentContext,
  session,
};
