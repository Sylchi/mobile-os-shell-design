/**
 * Browser-side WebAuthn for the local shell.
 *
 * Everything the user touches — a laptop fingerprint reader through the
 * platform authenticator, a YubiKey, a fingerprint security key, a phone — is
 * driven by `navigator.credentials`. The server verifies the signed response
 * and hands back an HTTP-only unlock session. No native library or helper
 * binary is involved.
 */
import { apiGet, apiPost, requestJson } from './api-client.js';

const decoder = new TextDecoder();

/** True when the browser exposes WebAuthn at all. */
export function webAuthnSupported() {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function';
}

/** True when this device has a platform authenticator (Touch ID, Hello, ...). */
export async function platformAuthenticatorAvailable() {
  if (!webAuthnSupported()) return false;
  const probe = window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable;
  if (typeof probe !== 'function') return false;
  try {
    return await probe.call(window.PublicKeyCredential);
  } catch {
    return false;
  }
}

/** Decode base64url into the ArrayBuffer WebAuthn APIs expect. */
function fromBase64Url(value) {
  const text = String(value ?? '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = text + '='.repeat((4 - (text.length % 4 || 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

/** Encode an ArrayBuffer as unpadded base64url. */
function toBase64Url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Turn a DOMException into something the lock screen can show. */
function describe(error) {
  if (!error) return 'The passkey request failed.';
  if (error.name === 'NotAllowedError') {
    return 'The passkey prompt was cancelled or timed out.';
  }
  if (error.name === 'SecurityError') {
    return 'This address cannot use passkeys. Open the shell at http://localhost:3000 or over HTTPS.';
  }
  if (error.name === 'InvalidStateError') {
    return 'That authenticator is already registered here.';
  }
  if (error.name === 'NotSupportedError') {
    return 'This authenticator does not support the algorithms the shell asks for.';
  }
  if (error.name === 'AbortError') return 'The passkey prompt was interrupted.';
  return error.message || 'The passkey request failed.';
}

/**
 * Full auth state: credentials, lock policy and whether this browser has an
 * unlocked session.
 *
 * The last successful policy is kept locally so an offline boot does not
 * silently bypass a lock that was enabled online. The hint is not a session:
 * when the bridge returns, the server response still decides.
 */
const AUTH_HINT = 'orbit.auth.hint';

function rememberAuthHint(status) {
  try {
    localStorage.setItem(
      AUTH_HINT,
      JSON.stringify({
        requireUnlock: Boolean(status?.requireUnlock),
        unlocked: Boolean(status?.unlocked),
        at: Date.now(),
      }),
    );
  } catch {
    // Private mode or denied storage: the online path still works.
  }
}

export function readAuthHint() {
  try {
    const value = JSON.parse(localStorage.getItem(AUTH_HINT) ?? 'null');
    if (!value || typeof value !== 'object') return null;
    return { requireUnlock: value.requireUnlock === true, unlocked: value.unlocked === true, at: value.at ?? null };
  } catch {
    return null;
  }
}

export const getAuthStatus = () =>
  apiGet('/api/auth/status').then(status => {
    rememberAuthHint(status);
    return status;
  });

/**
 * Register a passkey. The browser picks the authenticator unless `attachment`
 * pins one (`platform` for a built-in fingerprint/face sensor, `cross-platform`
 * for a USB security key).
 * @param {{label?: string, attachment?: 'platform'|'cross-platform'}} options
 */
export async function registerPasskey({ label = '', attachment = undefined } = {}) {
  if (!webAuthnSupported()) {
    throw new Error('This browser does not expose WebAuthn.');
  }
  const { options } = await apiPost('/api/auth/register/begin', { label });
  const publicKey = {
    ...options,
    challenge: fromBase64Url(options.challenge),
    user: { ...options.user, id: fromBase64Url(options.user.id) },
    excludeCredentials: (options.excludeCredentials ?? []).map((item) => ({
      ...item,
      id: fromBase64Url(item.id),
    })),
  };
  if (attachment) {
    publicKey.authenticatorSelection = {
      ...(publicKey.authenticatorSelection ?? {}),
      authenticatorAttachment: attachment,
    };
  }

  let credential;
  try {
    credential = await navigator.credentials.create({ publicKey });
  } catch (error) {
    throw new Error(describe(error));
  }
  if (!credential) throw new Error('The authenticator returned no credential.');

  const response = credential.response;
  const transports =
    typeof response.getTransports === 'function' ? response.getTransports() : undefined;

  const result = await apiPost('/api/auth/register/finish', {
    label,
    transports,
    clientDataJSON: toBase64Url(response.clientDataJSON),
    attestationObject: toBase64Url(response.attestationObject),
  });
  return result.credential;
}

/**
 * Assert an existing passkey and start an unlock session.
 * @param {{attachment?: 'platform'|'cross-platform'}} options
 */
export async function unlockWithPasskey({ attachment = undefined } = {}) {
  if (!webAuthnSupported()) {
    throw new Error('This browser does not expose WebAuthn.');
  }
  const { options } = await apiPost('/api/auth/login/begin', { attachment });
  const publicKey = {
    ...options,
    challenge: fromBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials ?? []).map((item) => ({
      ...item,
      id: fromBase64Url(item.id),
    })),
  };

  let credential;
  try {
    credential = await navigator.credentials.get({ publicKey });
  } catch (error) {
    throw new Error(describe(error));
  }
  if (!credential) throw new Error('The authenticator returned no assertion.');

  const response = credential.response;
  return apiPost('/api/auth/login/finish', {
    credentialId: toBase64Url(credential.rawId),
    clientDataJSON: toBase64Url(response.clientDataJSON),
    authenticatorData: toBase64Url(response.authenticatorData),
    signature: toBase64Url(response.signature),
  });
}

/** Drop the current unlock session. */
export const lockShell = () => apiPost('/api/auth/logout').catch(() => null);

/** Start a local sensor verification (fprintd through orbitd). */
export const startFingerprintUnlock = () => apiPost('/api/auth/fingerprint/begin');

/** Poll a sensor verification. */
export const pollFingerprintUnlock = id => apiPost('/api/auth/fingerprint/poll', { id });

/** Stop a sensor verification and release the device. */
export const cancelFingerprintUnlock = id =>
  apiPost('/api/auth/fingerprint/cancel', { id }).catch(() => null);

/**
 * Verify a finger and start an unlock session.
 *
 * Polling is deliberate: the sensor prompt is a long-lived operation owned by
 * orbitd, while the HTTP request can return as soon as the match lands.
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
 */
export async function unlockWithFingerprint({ timeoutMs = 45_000, signal } = {}) {
  const { id } = await startFingerprintUnlock();
  const onAbort = () => {
    cancelFingerprintUnlock(id);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw new Error('The fingerprint prompt was cancelled.');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('The fingerprint prompt was cancelled.');
      const result = await pollFingerprintUnlock(id);
      if (result?.status === 'ok') return result;
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    throw new Error('The fingerprint sensor timed out. Try again.');
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/** Turn the passkey requirement on or off. */
export const setLockPolicy = requireUnlock => apiPost('/api/auth/policy', { requireUnlock });

/** Forget a credential. */
export const removePasskey = id =>
  requestJson(`/api/auth/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** Human label for a credential's transports. */
export function describeCredential(credential) {
  const transports = credential?.transports ?? [];
  if (transports.includes('internal')) return 'This device';
  if (transports.includes('hybrid')) return 'Phone or tablet';
  if (transports.includes('usb')) return 'USB security key';
  if (transports.includes('nfc')) return 'NFC security key';
  if (transports.includes('ble')) return 'Bluetooth security key';
  return credential?.lastUsedAt ? 'Passkey' : 'New passkey';
}

/** Exposed for tests and for the self-check panel. */
export const _internal = { fromBase64Url, toBase64Url, decoder };
