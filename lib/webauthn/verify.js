/**
 * WebAuthn response verification on top of qjs crypto shims.
 *
 * The server never generates attestation; it validates what the browser
 * produced. Attestation statement signatures are not evaluated (the local OS
 * trusts its own authenticators), but the credential public key, the RP ID
 * hash, the challenge, the origin and the flags are all checked. This is the
 * same trust model as `attestation: "none"`.
 */
import { sha256, sha256Hex } from '../quickjs.manifest.js';
// Minimal crypto shims for qjs runtime. Signature verification uses the
// system's openssl via std.popen when available (qjs has no native crypto bindings).
import { std } from '../quickjs.manifest.js';

function derToPem(derBytes, label='PUBLIC KEY') {
  const u = derBytes instanceof Uint8Array ? derBytes : new Uint8Array(derBytes);
  let bin=''; for(const x of u) bin+=String.fromCharCode(x);
  const b64 = btoa(bin).match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function createPublicKey(key) {
  // Accept {key: derBuffer, format:'der', type:'spki'} or PEM string.
  if (typeof key === 'string') return { pem: key };
  if (key && key.format === 'der' && key.key) return { pem: derToPem(key.key, 'PUBLIC KEY'), der: key.key };
  if (key instanceof Uint8Array) return { pem: derToPem(key, 'PUBLIC KEY') };
  throw new Error('Unsupported public key format');
}

function verifySignature(algorithm, data, publicKey, signature) {
  // Use openssl for signature verification (available on host; qjs has no crypto).
  // algorithm: null for ECDSA/RSA with digest embedded? In node, algorithm is hash name or null.
  // For WebAuthn we get algorithm='sha256' in node usage.
  const alg = algorithm || 'sha256';
  const keyObj = typeof publicKey === 'string' || publicKey?.pem ? publicKey : createPublicKey(publicKey);
  const pem = keyObj.pem || keyObj;
  const tmp = `/tmp/orbit-vfy-${Math.random().toString(36).slice(2)}`;
  const keyFile = tmp + '.pem';
  const sigFile = tmp + '.sig';
  const datFile = tmp + '.dat';
  const writeBin = (p, bytes) => { const f=std.open(p,'wb'); if(!f) throw new Error('tmp write failed'); try{ const u=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes); f.write(u.buffer,u.byteOffset,u.byteLength);} finally{f.close();} };
  const writeTxt = (p, t) => { const f=std.open(p,'w'); if(!f) throw new Error('tmp write failed'); try{ f.puts(t);} finally{f.close();} };
  try {
    writeTxt(keyFile, pem);
    writeBin(sigFile, signature instanceof Uint8Array ? signature : new Uint8Array(signature));
    writeBin(datFile, data instanceof Uint8Array ? data : new Uint8Array(data));
    // Try ECDSA then RSA verification via openssl.
    const cmds = [
      ['openssl','dgst','-sha256','-verify',keyFile,'-signature',sigFile,datFile],
    ];
    for (const cmd of cmds) {
      const p = std.popen(cmd.join(' ') + ' 2>/dev/null', 'r');
      if (!p) continue;
      const out = p.readAsString();
      const status = p.close();
      // p.close() returns exit status on qjs
      if (status === 0 || (typeof out === 'string' && out.includes('Verified OK'))) return true;
    }
    return false;
  } finally {
    for (const p of [keyFile,sigFile,datFile]) { try { os.remove(p); } catch {} }
  }
}
import { os } from '../quickjs.manifest.js';

import { decode, mapGet } from './cbor.js';

/** Flags in the authenticator data control byte. */
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;
const FLAG_EXTENSION_DATA = 0x80;

/** COSE algorithm identifiers the server can verify. */
export const SUPPORTED_ALGORITHMS = new Map([
  [-7, { name: 'ES256', digest: 'sha256', kty: 'EC' }],
  [-257, { name: 'RS256', digest: 'sha256', kty: 'RSA' }],
  [-8, { name: 'EdDSA', digest: null, kty: 'OKP' }],
]);

/**
 * Base64url encode, without padding.
 * @param {Buffer|Uint8Array} bytes
 * @returns {string}
 */
export function toBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

/**
 * Base64url decode, accepting padded and unpadded input.
 * @param {string} value
 * @returns {Buffer}
 */
export function fromBase64Url(value) {
  return Buffer.from(String(value), 'base64url');
}

/**
 * Parse `clientDataJSON`.
 * @param {string|Buffer} input
 * @returns {{type: string, challenge: string, origin: string, crossOrigin: boolean}}
 */
export function parseClientData(input) {
  let data;
  try {
    data = JSON.parse(Buffer.isBuffer(input) ? input.toString('utf8') : String(input));
  } catch {
    throw new Error('The client data is not valid JSON.');
  }
  if (!data || typeof data !== 'object') throw new Error('The client data is empty.');
  return {
    type: String(data.type ?? ''),
    challenge: String(data.challenge ?? ''),
    origin: String(data.origin ?? ''),
    crossOrigin: data.crossOrigin === true,
  };
}

/**
 * Parse authenticator data.
 * @param {Buffer} buffer
 * @returns {{rpIdHash: Buffer, flags: {up: boolean, uv: boolean, at: boolean, ed: boolean}, counter: number, aaguid: string|null, credentialId: Buffer|null, coseKey: Map|null}}
 */
export function parseAuthenticatorData(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 37) {
    throw new Error('The authenticator data is too short.');
  }
  const rpIdHash = buffer.subarray(0, 32);
  const flagsByte = buffer[32];
  const flags = {
    up: (flagsByte & FLAG_USER_PRESENT) !== 0,
    uv: (flagsByte & FLAG_USER_VERIFIED) !== 0,
    at: (flagsByte & FLAG_ATTESTED_CREDENTIAL) !== 0,
    ed: (flagsByte & FLAG_EXTENSION_DATA) !== 0,
  };
  const counter = buffer.readUInt32BE(33);

  let cursor = 37;
  let aaguid = null;
  let credentialId = null;
  let coseKey = null;

  if (flags.at) {
    if (buffer.length < cursor + 18) throw new Error('The attested credential data is truncated.');
    aaguid = Buffer.from(buffer.subarray(cursor, cursor + 16)).toString('hex');
    const credentialLength = buffer.readUInt16BE(cursor + 16);
    cursor += 18;
    if (buffer.length < cursor + credentialLength) {
      throw new Error('The credential id is truncated.');
    }
    credentialId = Buffer.from(buffer.subarray(cursor, cursor + credentialLength));
    cursor += credentialLength;
    const parsed = decode(buffer, cursor);
    if (!(parsed.value instanceof Map)) throw new Error('The credential public key is not a COSE map.');
    coseKey = parsed.value;
  }

  return { rpIdHash, flags, counter, aaguid, credentialId, coseKey };
}

/**
 * Convert a COSE public key to a JWK and its algorithm.
 * @param {Map} cose
 * @returns {{jwk: Object, alg: number, algorithm: {name: string, digest: string|null}, kty: number}}
 */
export function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error('The COSE key is not a map.');
  const kty = mapGet(cose, 1);
  const alg = mapGet(cose, 3);
  const algorithm = SUPPORTED_ALGORITHMS.get(alg);
  if (!algorithm) throw new Error(`Unsupported credential algorithm ${String(alg)}.`);
  if (algorithm.kty === 'EC' && kty !== 2) throw new Error('The credential key type does not match its algorithm.');
  if (algorithm.kty === 'RSA' && kty !== 3) throw new Error('The credential key type does not match its algorithm.');
  if (algorithm.kty === 'OKP' && kty !== 1) throw new Error('The credential key type does not match its algorithm.');

  if (algorithm.kty === 'EC') {
    const curve = mapGet(cose, -1);
    if (curve !== 1) throw new Error('Only P-256 EC credentials are supported.');
    const x = mapGet(cose, -2);
    const y = mapGet(cose, -3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error('The EC public key coordinates are invalid.');
    }
    return {
      jwk: { kty: 'EC', crv: 'P-256', x: toBase64Url(x), y: toBase64Url(y) },
      alg,
      algorithm,
      kty,
    };
  }

  if (algorithm.kty === 'RSA') {
    const n = mapGet(cose, -1);
    const e = mapGet(cose, -2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || e.length === 0) {
      throw new Error('The RSA public key is invalid.');
    }
    return {
      jwk: { kty: 'RSA', n: toBase64Url(n), e: toBase64Url(e) },
      alg,
      algorithm,
      kty,
    };
  }

  const curve = mapGet(cose, -1);
  if (curve !== 6) throw new Error('Only Ed25519 OKP credentials are supported.');
  const x = mapGet(cose, -2);
  if (!Buffer.isBuffer(x) || x.length !== 32) throw new Error('The Ed25519 public key is invalid.');
  return {
    jwk: { kty: 'OKP', crv: 'Ed25519', x: toBase64Url(x) },
    alg,
    algorithm,
    kty,
  };
}

/**
 * Verify a signature with a JWK.
 * @param {Object} jwk
 * @param {{digest: string|null}} algorithm
 * @param {Buffer} data
 * @param {Buffer} signature
 * @returns {boolean}
 */
export function verifyWithJwk(jwk, algorithm, data, signature) {
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  return verifySignature(algorithm.digest, data, key, signature);
}

/**
 * Validate the client data shared by registration and authentication.
 * @param {Object} clientData
 * @param {Object} options
 * @param {'webauthn.create'|'webauthn.get'} options.type
 * @param {string} options.challenge
 * @param {string} options.origin
 * @returns {void}
 */
function checkClientData(clientData, { type, challenge, origin }) {
  if (clientData.type !== type) {
    throw new Error(`Unexpected client data type "${clientData.type || 'missing'}".`);
  }
  if (clientData.challenge !== challenge) {
    throw new Error('The challenge does not match the pending request.');
  }
  if (clientData.crossOrigin) {
    throw new Error('Cross-origin WebAuthn responses are not accepted.');
  }
  if (clientData.origin !== origin) {
    throw new Error(`The response came from ${clientData.origin || 'an unknown origin'}, expected ${origin}.`);
  }
}

/**
 * Verify a registration response.
 * @param {Object} options
 * @param {Buffer} options.attestationObject - Raw authenticator response.
 * @param {string|Buffer} options.clientDataJSON - Raw client data.
 * @param {string} options.challenge - Expected challenge (base64url).
 * @param {string} options.origin - Expected origin.
 * @param {string} options.rpId - Expected relying party id.
 * @returns {{credentialId: string, publicKey: Object, alg: number, counter: number, uv: boolean, aaguid: string|null, fmt: string}}
 */
export function verifyRegistration({ attestationObject, clientDataJSON, challenge, origin, rpId }) {
  const clientData = parseClientData(clientDataJSON);
  checkClientData(clientData, { type: 'webauthn.create', challenge, origin });

  const attestation = decode(attestationObject, 0).value;
  if (!(attestation instanceof Map)) throw new Error('The attestation object is not a CBOR map.');
  const fmt = String(mapGet(attestation, 'fmt', 'none'));
  const authData = mapGet(attestation, 'authData');
  if (!Buffer.isBuffer(authData)) throw new Error('The attestation object has no authenticator data.');

  const parsed = parseAuthenticatorData(authData);
  if (!parsed.flags.up) throw new Error('The authenticator did not report a user presence check.');
  if (!parsed.flags.at || !parsed.credentialId || !parsed.coseKey) {
    throw new Error('The registration did not include a credential.');
  }
  if (!parsed.rpIdHash.equals(sha256(rpId))) {
    throw new Error('The registration was created for a different relying party.');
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

/**
 * Verify an authentication (assertion) response.
 * @param {Object} options
 * @param {Buffer} options.authenticatorData
 * @param {Buffer} options.signature
 * @param {string|Buffer} options.clientDataJSON
 * @param {string} options.challenge
 * @param {string} options.origin
 * @param {string} options.rpId
 * @param {Object} options.publicKey - Stored JWK.
 * @param {number} options.alg - Stored COSE algorithm.
 * @param {number} [options.counter=0] - Stored signature counter.
 * @returns {{uv: boolean, up: boolean, counter: number}}
 */
export function verifyAssertion({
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

  const parsed = parseAuthenticatorData(authenticatorData);
  if (!parsed.flags.up) throw new Error('The authenticator did not report a user presence check.');
  if (!parsed.rpIdHash.equals(sha256(rpId))) {
    throw new Error('The assertion was created for a different relying party.');
  }

  const algorithm = SUPPORTED_ALGORITHMS.get(alg);
  if (!algorithm) throw new Error(`Unsupported credential algorithm ${String(alg)}.`);

  const signed = Buffer.concat([authenticatorData, sha256(Buffer.from(clientDataJSON))]);
  let valid = false;
  try {
    valid = verifyWithJwk(publicKey, algorithm, signed, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw new Error('The assertion signature is not valid.');

  // Counters of zero mean the authenticator does not track clones; a present
  // counter must increase, otherwise the response may be a replay.
  if (parsed.counter !== 0 && counter !== 0 && parsed.counter <= counter) {
    throw new Error('The authenticator signature counter did not increase.');
  }

  return {
    up: parsed.flags.up,
    uv: parsed.flags.uv,
    counter: parsed.counter === 0 ? counter : parsed.counter,
  };
}
