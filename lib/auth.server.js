/**
 * Local WebAuthn relying party.
 *
 * The shell is a single-user OS on localhost, so there is no account database:
 * the policy document, the credentials and the unlock sessions all live in the
 * `orbit` MongoDB database. Registration is open only while no credential
 * exists or from an unlocked shell; unlocking creates an HTTP-only session
 * cookie that the shell treats as the device being unlocked.
 *
 * Works with any WebAuthn authenticator the host browser supports: a YubiKey,
 * a laptop fingerprint reader through the platform authenticator, a phone, or
 * a passkey provider. Nothing here talks to the hardware directly.
 */
import { randomBytes as _rb, randomUUID, sha256Hex, utf8, base64url as toB64url, unbase64url as fromB64url } from './quickjs.manifest.js';
function randomBytes(n){ return _rb(n); }
const Buffer = {
  from(v, enc){
    if (v instanceof Uint8Array) return new Uint8Array(v);
    if (enc === 'base64url') return fromB64url(String(v));
    if (enc === 'hex') { const s=String(v); const u=new Uint8Array(s.length/2); for(let i=0;i<u.length;i++) u[i]=parseInt(s.slice(i*2,i*2+2),16); return u; }
    if (typeof v === 'string') return utf8.encode(v);
    if (Array.isArray(v)) return new Uint8Array(v);
    return new Uint8Array(v||0);
  },
  alloc(n, fill=0){ const u=new Uint8Array(n); u.fill(fill); return u; },
  concat(arr){ let total=0; for(const a of arr) total+=a.length; const out=new Uint8Array(total); let off=0; for(const a of arr){ out.set(a instanceof Uint8Array?a:new Uint8Array(a), off); off+=(a.length||a.byteLength||0);} return out; },
};
import { getDb } from './mongo.server.js';
import { requestCommand } from './commands.server.js';
import {
  fromBase64Url,
  parseClientData,
  toBase64Url,
  verifyAssertion,
  verifyRegistration,
} from './webauthn/verify.js';

/** Relying party display metadata. */
const RP_NAME = 'Orbit One';

/** Stable user handle for the single local user. */
const USER_HANDLE = toB64url(utf8.encode('orbit-local-user'));

/** Challenge lifetime. */
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** Session lifetime (30 days). */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Cookie that marks the shell as unlocked. */
export const SESSION_COOKIE = 'orbit_session';

/** Collection names, all in the `orbit` database. */
const COLLECTIONS = {
  credentials: 'webauthn_credentials',
  challenges: 'webauthn_challenges',
  sessions: 'auth_sessions',
  policy: 'auth_policy',
  fingerprints: 'auth_fingerprint_challenges',
  verifications: 'fingerprint_verifications',
};

/** Indexes are idempotent; one promise per process. */
let indexPromise = null;

/**
 * The unlock policy is read on every terminal upgrade. Keep the last known
 * answer so a slow or unavailable catalog cannot stall the local shell; a
 * missing catalog is still treated as unlocked, as documented below.
 */
const POLICY_CACHE_TTL_MS = 30_000;
const POLICY_READ_TIMEOUT_MS = 600;
const policyCache = { requireUnlock: false, valid: false, at: 0 };

function freshPolicy() {
  return policyCache.valid && Date.now() - policyCache.at < POLICY_CACHE_TTL_MS
    ? policyCache.requireUnlock
    : null;
}

/**
 * Create the TTL indexes used by challenges and sessions.
 * @returns {Promise<void>}
 */
async function ensureIndexes() {
  if (!indexPromise) {
    indexPromise = (async () => {
      const db = await getDb();
      await db
        .collection(COLLECTIONS.challenges)
        .createIndex({ createdAt: 1 }, { expireAfterSeconds: 300 })
        .catch(() => undefined);
      await db
        .collection(COLLECTIONS.fingerprints)
        .createIndex({ createdAt: 1 }, { expireAfterSeconds: 180 })
        .catch(() => undefined);
      await db
        .collection(COLLECTIONS.verifications)
        .createIndex({ at: 1 }, { expireAfterSeconds: 300 })
        .catch(() => undefined);
      await db
        .collection(COLLECTIONS.sessions)
        .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
        .catch(() => undefined);
    })().catch((error) => {
      indexPromise = null;
      throw error;
    });
  }
  return indexPromise;
}

/**
 * An error whose `code` maps to an HTTP response.
 * @param {string} message
 * @param {string} code
 * @returns {Error}
 */
function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Parse a Cookie header into a name→value map.
 * @param {string} [header]
 * @returns {Record<string, string>}
 */
export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

/**
 * Derive the relying-party id and origin for a request.
 *
 * A relying-party id must be a registrable domain, so `127.0.0.1` cannot be
 * used. The shell is therefore expected at `http://localhost:3000` (or an
 * HTTPS name); the error tells the user exactly that.
 * @param {object} req
 * @returns {{rpId: string, origin: string, secure: boolean}}
 */
export function requestContext(req) {
  const host = String(req.headers.host ?? 'localhost');
  const hostname = host.replace(/:\d+$/, '').toLowerCase();
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  const secure = Boolean(req.socket?.encrypted) || forwarded === 'https';
  const origin = `${secure ? 'https' : 'http'}://${host.toLowerCase()}`;

  if (!hostname || hostname.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    throw codedError(
      'Passkeys need a hostname, not an IP address. Open the shell at http://localhost:3000 (or through HTTPS), then try again.',
      'RP_ID_IP',
    );
  }
  return { rpId: hostname, origin, secure };
}

/**
 * Read the session cookie from a request.
 * @param {object} req
 * @returns {Promise<Object|null>}
 */
export async function readSession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  await ensureIndexes();
  const db = await getDb();
  const session = await db.collection(COLLECTIONS.sessions).findOne({ _id: token });
  if (!session) return null;
  if (new Date(session.expiresAt).getTime() < Date.now()) {
    await db.collection(COLLECTIONS.sessions).deleteOne({ _id: token }).catch(() => undefined);
    return null;
  }
  return session;
}

/**
 * Delete the current session.
 * @param {object} req
 * @returns {Promise<void>}
 */
export async function destroySession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return;
  const db = await getDb();
  await db.collection(COLLECTIONS.sessions).deleteOne({ _id: token }).catch(() => undefined);
}

/**
 * Create a session and return its cookie header value.
 * @param {Object} options
 * @param {string} [options.credentialId]
 * @param {string} [options.userAgent]
 * @param {boolean} [options.secure]
 * @returns {Promise<{token: string, cookie: string}>}
 */
async function createSession({ credentialId = null, userAgent = '', secure = false } = {}) {
  await ensureIndexes();
  const db = await getDb();
  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  await db.collection(COLLECTIONS.sessions).insertOne({
    _id: token,
    credentialId,
    userAgent: String(userAgent).slice(0, 300),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
  });
  const attributes = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) attributes.push('Secure');
  return { token, cookie: attributes.join('; ') };
}

/**
 * Read the unlock policy.
 * @returns {Promise<{requireUnlock: boolean}>}
 */
async function readPolicy() {
  const db = await getDb();
  const doc = await db.collection(COLLECTIONS.policy).findOne({ _id: 'local' });
  const policy = { requireUnlock: doc?.requireUnlock === true };
  policyCache.requireUnlock = policy.requireUnlock;
  policyCache.valid = true;
  policyCache.at = Date.now();
  return policy;
}

/**
 * Whether the configured policy gates local kiosk apps behind an unlock session.
 * A missing policy or unreachable catalog is treated as unlocked so the shell
 * stays usable on a fresh install.
 * @returns {Promise<boolean>}
 */
export async function unlockRequired() {
  const fresh = freshPolicy();
  if (fresh !== null) return fresh;
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(null), POLICY_READ_TIMEOUT_MS);
  });
  try {
    const policy = await Promise.race([readPolicy().catch(() => null), timeout]);
    if (policy) return policy.requireUnlock;
    // Keep the last known value during a catalog outage; on a fresh install
    // no value exists, and the shell stays usable as before.
    return policyCache.valid ? policyCache.requireUnlock : false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * List stored credentials without their public keys.
 * @returns {Promise<Array<Object>>}
 */
async function listCredentials() {
  await ensureIndexes();
  const db = await getDb();
  const docs = await db
    .collection(COLLECTIONS.credentials)
    .find({}, { projection: { publicKey: 0 } })
    .sort({ createdAt: 1 })
    .toArray();
  return docs.map((doc) => ({
    id: doc._id,
    label: doc.label || 'Passkey',
    createdAt: doc.createdAt,
    lastUsedAt: doc.lastUsedAt ?? null,
    transports: doc.transports ?? [],
    userVerified: doc.userVerified === true,
  }));
}

/**
 * The sensor state orbitd last published. `enrolled` lists the finger names
 * fprintd knows for the OS user; an empty list means the hardware exists but
 * nobody has run `fprintd-enroll` yet.
 * @returns {Promise<{available: boolean, enrolled: string[], name: string|null, username: string|null, at: string|null}>}
 */
export async function readFingerprintSensor() {
  try {
    const db = await getDb();
    const doc = await db.collection('device_state').findOne({ _id: 'fingerprint' });
    if (!doc) return { available: false, enrolled: [], name: null, username: null, at: null };
    return {
      available: doc.available === true,
      enrolled: Array.isArray(doc.enrolled) ? doc.enrolled : [],
      name: doc.name ?? null,
      username: doc.username ?? null,
      at: doc.at ? new Date(doc.at).toISOString() : null,
    };
  } catch {
    return { available: false, enrolled: [], name: null, username: null, at: null };
  }
}

/**
 * Full state for the shell: policy, credentials and whether this request has
 * an unlocked session.
 * @param {object} req
 * @returns {Promise<Object>}
 */
export async function authStatus(req) {
  await ensureIndexes();
  const [credentials, policy, session, fingerprint] = await Promise.all([
    listCredentials(),
    readPolicy(),
    readSession(req),
    readFingerprintSensor(),
  ]);
  const fingerprintReady = fingerprint.available && fingerprint.enrolled.length > 0;
  const configured = credentials.length > 0 || fingerprintReady;
  let context = null;
  try {
    context = requestContext(req);
  } catch {
    // The UI still needs the status; `rpId` stays null and enrollment reports
    // the actionable error.
  }
  return {
    configured,
    requireUnlock: policy.requireUnlock && configured,
    unlocked: Boolean(session),
    sessionStartedAt: session?.createdAt ?? null,
    credentials,
    fingerprint,
    methods: {
      passkey: credentials.length > 0,
      fingerprint: fingerprintReady,
    },
    rpId: context?.rpId ?? null,
    origin: context?.origin ?? null,
  };
}

/**
 * Store a challenge and return its base64url value.
 * @param {'register'|'login'} kind
 * @param {{rpId: string, origin: string}} context
 * @returns {Promise<string>}
 */
async function issueChallenge(kind, context) {
  await ensureIndexes();
  const db = await getDb();
  const challenge = randomBytes(32).toString('base64url');
  await db.collection(COLLECTIONS.challenges).insertOne({
    _id: challenge,
    kind,
    rpId: context.rpId,
    origin: context.origin,
    createdAt: new Date(),
  });
  return challenge;
}

/**
 * Consume a challenge issued for this kind, or throw.
 * @param {string} challenge
 * @param {'register'|'login'} kind
 * @returns {Promise<{rpId: string, origin: string}>}
 */
async function consumeChallenge(challenge, kind) {
  const db = await getDb();
  const row = await db
    .collection(COLLECTIONS.challenges)
    .findOneAndDelete({ _id: String(challenge) });
  const doc = row?.value ?? row;
  if (!doc) throw codedError('This passkey request expired. Start again.', 'CHALLENGE_EXPIRED');
  if (doc.kind !== kind) throw codedError('This passkey request is for a different action.', 'CHALLENGE_MISMATCH');
  if (Date.now() - new Date(doc.createdAt).getTime() > CHALLENGE_TTL_MS) {
    throw codedError('This passkey request expired. Start again.', 'CHALLENGE_EXPIRED');
  }
  return { rpId: doc.rpId, origin: doc.origin };
}

/**
 * Build `PublicKeyCredentialCreationOptions`.
 * @param {object} req
 * @param {Object} [options]
 * @param {string} [options.label]
 * @returns {Promise<Object>}
 */
export async function beginRegistration(req, { label } = {}) {
  await ensureIndexes();
  const db = await getDb();
  const context = requestContext(req);
  const credentialCount = await db.collection(COLLECTIONS.credentials).countDocuments({});
  if (credentialCount > 0 && !(await readSession(req))) {
    throw codedError('Unlock the shell before adding another passkey.', 'LOCKED');
  }
  const challenge = await issueChallenge('register', context);
  const existing = await db
    .collection(COLLECTIONS.credentials)
    .find({ rpId: context.rpId }, { projection: { _id: 1, transports: 1 } })
    .toArray();

  return {
    options: {
      challenge,
      rp: { id: context.rpId, name: RP_NAME },
      user: {
        id: USER_HANDLE,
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
      excludeCredentials: existing.map((doc) => ({
        type: 'public-key',
        id: doc._id,
        transports: doc.transports ?? [],
      })),
    },
    label: String(label ?? '').trim() || null,
  };
}

/**
 * Verify a registration response and store the credential.
 * @param {object} req
 * @param {Object} body
 * @param {string} body.clientDataJSON - base64url
 * @param {string} body.attestationObject - base64url
 * @param {string} [body.label]
 * @param {string[]} [body.transports]
 * @returns {Promise<Object>}
 */
export async function finishRegistration(req, body = {}) {
  if (!body.clientDataJSON || !body.attestationObject) {
    throw codedError('The registration response is incomplete.', 'BAD_REQUEST');
  }
  const clientDataBuffer = fromBase64Url(body.clientDataJSON);
  const clientData = parseClientData(clientDataBuffer);
  const context = await consumeChallenge(clientData.challenge, 'register');

  const verified = verifyRegistration({
    attestationObject: fromBase64Url(body.attestationObject),
    clientDataJSON: clientDataBuffer,
    challenge: clientData.challenge,
    origin: context.origin,
    rpId: context.rpId,
  });

  const db = await getDb();
  const now = new Date();
  const transports = Array.isArray(body.transports)
    ? body.transports.map((item) => String(item)).slice(0, 8)
    : [];
  const label =
    String(body.label ?? '').trim().slice(0, 60) ||
    `Passkey ${(await db.collection(COLLECTIONS.credentials).countDocuments({})) + 1}`;

  await db.collection(COLLECTIONS.credentials).updateOne(
    { _id: verified.credentialId },
    {
      $set: {
        label,
        publicKey: verified.publicKey,
        alg: verified.alg,
        counter: verified.counter,
        transports,
        userVerified: verified.uv,
        aaguid: verified.aaguid,
        fmt: verified.fmt,
        rpId: context.rpId,
        createdAt: now,
      },
    },
    { upsert: true },
  );

  // Enrolling a passkey is itself proof of presence, so the shell is unlocked
  // as soon as the first credential exists. Later additions happen from an
  // already-unlocked shell and simply refresh the same session cookie.
  const session = await createSession({
    credentialId: verified.credentialId,
    userAgent: req.headers['user-agent'] ?? '',
    secure: context.origin.startsWith('https://'),
  });

  return {
    cookie: session.cookie,
    credential: {
      id: verified.credentialId,
      label,
      createdAt: now,
      transports,
      userVerified: verified.uv,
    },
  };
}

/**
 * Build `PublicKeyCredentialRequestOptions`.
 * @param {object} req
 * @param {{attachment?: 'platform'|'cross-platform'}} [options]
 * @returns {Promise<Object>}
 */
export async function beginLogin(req, { attachment } = {}) {
  await ensureIndexes();
  const context = requestContext(req);
  const db = await getDb();
  const all = await db
    .collection(COLLECTIONS.credentials)
    .find({ rpId: context.rpId }, { projection: { _id: 1, transports: 1 } })
    .toArray();
  if (all.length === 0) {
    throw codedError('No passkey is registered on this device yet.', 'NOT_CONFIGURED');
  }

  // Bias the browser towards the sensor or key the user tapped, but keep every
  // credential as a fallback so a wrong hint can never lock the shell out.
  const preferred = all.filter((doc) => {
    const internal = (doc.transports ?? []).includes('internal');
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
      allowCredentials: credentials.map((doc) => ({
        type: 'public-key',
        id: doc._id,
        transports: doc.transports ?? [],
      })),
    },
  };
}

/**
 * Verify an assertion, bump the signature counter and start a session.
 * @param {object} req
 * @param {Object} body
 * @param {string} body.credentialId - base64url
 * @param {string} body.clientDataJSON
 * @param {string} body.authenticatorData
 * @param {string} body.signature
 * @returns {Promise<{cookie: string, credentialId: string, label: string}>}
 */
export async function finishLogin(req, body = {}) {
  if (!body.credentialId || !body.clientDataJSON || !body.authenticatorData || !body.signature) {
    throw codedError('The unlock response is incomplete.', 'BAD_REQUEST');
  }
  const clientDataBuffer = fromBase64Url(body.clientDataJSON);
  const clientData = parseClientData(clientDataBuffer);
  const context = await consumeChallenge(clientData.challenge, 'login');

  const db = await getDb();
  const credential = await db
    .collection(COLLECTIONS.credentials)
    .findOne({ _id: String(body.credentialId) });
  if (!credential) throw codedError('That passkey is not registered here.', 'UNKNOWN_CREDENTIAL');
  if (credential.rpId !== context.rpId) {
    throw codedError('That passkey was registered for a different hostname.', 'RP_MISMATCH');
  }

  const verified = verifyAssertion({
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

  const now = new Date();
  await db.collection(COLLECTIONS.credentials).updateOne(
    { _id: credential._id },
    {
      $set: {
        counter: verified.counter,
        lastUsedAt: now,
        userVerified: verified.uv,
      },
    },
  );

  const session = await createSession({
    credentialId: credential._id,
    userAgent: req.headers['user-agent'] ?? '',
    secure: context.origin.startsWith('https://'),
  });
  return {
    cookie: session.cookie,
    credentialId: credential._id,
    label: credential.label || 'Passkey',
    userVerified: verified.uv,
  };
}

/**
 * Start a local fingerprint verification.
 *
 * The challenge id doubles as the document id orbitd writes its result to, so
 * polling is a single indexed read and no two unlocks can be confused.
 * @param {object} req
 * @returns {Promise<{id: string, sensor: Object}>}
 */
export async function startFingerprintUnlock(req) {
  await ensureIndexes();
  const sensor = await readFingerprintSensor();
  if (!sensor.available) {
    throw codedError(
      'The fingerprint sensor is not available. Make sure fprintd is running and orbitd is mounted on the system bus.',
      'FINGERPRINT_UNAVAILABLE',
    );
  }
  if (sensor.enrolled.length === 0) {
    throw codedError(
      'No fingerprint is enrolled for this user. Run fprintd-enroll once, then try again.',
      'FINGERPRINT_NOT_ENROLLED',
    );
  }

  const db = await getDb();
  const id = randomBytes(18).toString('base64url');
  const now = new Date();
  await db.collection(COLLECTIONS.fingerprints).insertOne({
    _id: id,
    kind: 'fingerprint',
    username: sensor.username,
    createdAt: now,
    expiresAt: new Date(now.getTime() + 120_000),
  });

  try {
    await requestCommand('fingerprint.verify', {
      id,
      username: sensor.username,
      timeoutMs: 60_000,
    }, { source: 'auth', correlationId: id });
  } catch (error) {
    await db.collection(COLLECTIONS.fingerprints).deleteOne({ _id: id }).catch(() => undefined);
    throw codedError(`orbitd could not start the sensor: ${error.message}`, 'FINGERPRINT_UNAVAILABLE');
  }

  return { id, sensor };
}

/**
 * Poll an in-flight fingerprint verification.
 *
 * Returns `pending` until orbitd writes a result, then either starts a session
 * or throws a coded error the lock screen can show.
 * @param {object} req
 * @param {string} id
 * @returns {Promise<Object>}
 */
export async function finishFingerprintUnlock(req, id) {
  if (!id) throw codedError('A fingerprint request id is required.', 'BAD_REQUEST');
  const db = await getDb();
  const challenge = await db.collection(COLLECTIONS.fingerprints).findOne({ _id: String(id) });
  if (!challenge) throw codedError('This fingerprint request expired. Start again.', 'CHALLENGE_EXPIRED');
  if (Date.now() - new Date(challenge.createdAt).getTime() > 120_000) {
    await db.collection(COLLECTIONS.fingerprints).deleteOne({ _id: challenge._id }).catch(() => undefined);
    throw codedError('This fingerprint request expired. Start again.', 'CHALLENGE_EXPIRED');
  }

  const verification = await db
    .collection(COLLECTIONS.verifications)
    .findOne({ _id: String(id) });
  if (!verification) return { status: 'pending' };

  await db.collection(COLLECTIONS.fingerprints).deleteOne({ _id: challenge._id }).catch(() => undefined);
  await db.collection(COLLECTIONS.verifications).deleteOne({ _id: String(id) }).catch(() => undefined);

  if (!verification.matched) {
    const result = String(verification.result ?? 'failed');
    const messages = {
      timeout: 'The fingerprint sensor timed out. Touch the sensor and try again.',
      'verify-no-match': 'That finger did not match. Try again.',
      'not-enrolled': 'No fingerprint is enrolled for this user.',
      unavailable: 'The fingerprint sensor is unavailable.',
      disconnected: 'The fingerprint sensor was disconnected.',
      'claim-failed': verification.error || 'The sensor is busy. Try again in a moment.',
    };
    throw codedError(
      messages[result] || verification.error || 'The fingerprint was not verified.',
      'FINGERPRINT_FAILED',
    );
  }

  let secure = false;
  try {
    secure = requestContext(req).origin.startsWith('https://');
  } catch {
    // An IP-based origin cannot use passkeys, but the session cookie still works.
  }
  const session = await createSession({
    credentialId: null,
    userAgent: req.headers['user-agent'] ?? '',
    secure,
  });
  return {
    status: 'ok',
    cookie: session.cookie,
    method: 'fingerprint',
    label: 'Fingerprint',
    userVerified: true,
  };
}

/**
 * Abort an in-flight fingerprint prompt and release the sensor.
 * @param {string} id
 * @returns {Promise<{cancelled: boolean}>}
 */
export async function cancelFingerprintUnlock(id) {
  if (!id) return { cancelled: false };
  const db = await getDb();
  await db.collection(COLLECTIONS.fingerprints).deleteOne({ _id: String(id) }).catch(() => undefined);
  await db.collection(COLLECTIONS.verifications).deleteOne({ _id: String(id) }).catch(() => undefined);
  await requestCommand('fingerprint.cancel', { id }, { source: 'auth', correlationId: `${id}:cancel` }).catch(() => undefined);
  return { cancelled: true };
}

/**
 * Enable or disable the passkey lock.
 * @param {object} req
 * @param {Object} body
 * @param {boolean} body.requireUnlock
 * @returns {Promise<{requireUnlock: boolean}>}
 */
export async function setAuthPolicy(req, { requireUnlock } = {}) {
  await ensureIndexes();
  const db = await getDb();
  const [count, session, fingerprint] = await Promise.all([
    db.collection(COLLECTIONS.credentials).countDocuments({}),
    readSession(req),
    readFingerprintSensor(),
  ]);
  const fingerprintReady = fingerprint.available && fingerprint.enrolled.length > 0;
  if (count > 0 && !session) {
    throw codedError('Unlock the shell before changing the lock policy.', 'LOCKED');
  }
  if (requireUnlock && count === 0 && !fingerprintReady) {
    throw codedError('Add a passkey or enroll a fingerprint before turning on the lock.', 'NO_CREDENTIALS');
  }

  await db.collection(COLLECTIONS.policy).updateOne(
    { _id: 'local' },
    {
      $set: { requireUnlock: Boolean(requireUnlock), updatedAt: new Date() },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );
  policyCache.requireUnlock = Boolean(requireUnlock);
  policyCache.valid = true;
  policyCache.at = Date.now();

  // Enabling the lock with an existing browser session is fine: the shell
  // keeps that session and only asks for a passkey next time.
  return { requireUnlock: Boolean(requireUnlock) };
}

/**
 * Remove a credential. Removing the last one disables the lock policy so the
 * shell cannot be left permanently locked out.
 * @param {object} req
 * @param {string} id - Credential id.
 * @returns {Promise<{removed: boolean, requireUnlock: boolean}>}
 */
export async function removeCredential(req, id) {
  await ensureIndexes();
  const db = await getDb();
  if (!(await readSession(req))) {
    throw codedError('Unlock the shell before removing a passkey.', 'LOCKED');
  }
  const result = await db.collection(COLLECTIONS.credentials).deleteOne({ _id: String(id) });
  const remaining = await db.collection(COLLECTIONS.credentials).countDocuments({});
  const fingerprint = await readFingerprintSensor();
  const fingerprintReady = fingerprint.available && fingerprint.enrolled.length > 0;
  let policy = await readPolicy();
  if (remaining === 0 && !fingerprintReady && policy.requireUnlock) {
    await db
      .collection(COLLECTIONS.policy)
      .updateOne({ _id: 'local' }, { $set: { requireUnlock: false, updatedAt: new Date() } });
    policy = { requireUnlock: false };
  }
  return { removed: result.deletedCount > 0, requireUnlock: policy.requireUnlock };
}

/**
 * Notify the shell of the cookie name and whether a session exists. Kept for
 * routes that need to answer without the full status payload.
 * @param {object} req
 * @returns {Promise<boolean>}
 */
export async function isUnlocked(req) {
  return Boolean(await readSession(req));
}

/** Exported for the route layer's logging and future TPM sealing. */
export { COLLECTIONS as AUTH_COLLECTIONS, RP_NAME, USER_HANDLE, randomUUID };
