/**
 * fprintd over the system bus.
 *
 * The fingerprint sensor does the matching on-chip; fprintd (the standard
 * Linux fingerprint service) owns the device and exposes enrolment and
 * verification on D-Bus. This module speaks that protocol directly through
 * `lib/dbus.client.js`, so no libfprint, no `fprintd-verify` process and no
 * extra npm package is involved.
 *
 * The sensor is a *local user-verification factor*: a match is reported back to
 * the auth layer, which then creates the same HTTP-only session a WebAuthn
 * assertion would. YubiKeys and platform passkeys still go through WebAuthn.
 */
import { SystemBus, currentUser } from './dbus.client.js';
import { std } from './quickjs.manifest.js';
import { readTextFile } from './quickjs.manifest.js';
const fs = { readFile: async (p, enc) => { const t = readTextFile(p); return enc ? t : new TextEncoder().encode(t); } };

/** Manager service and object. */
const FPRINT_SERVICE = 'net.reactivated.Fprint';
const MANAGER_PATH = '/net/reactivated/Fprint/Manager';
const MANAGER_INTERFACE = 'net.reactivated.Fprint.Manager';
const DEVICE_INTERFACE = 'net.reactivated.Fprint.Device';

/**
 * The OS user whose fingerprints should be used.
 *
 * In orbitd's container `os.userInfo()` is `root`, but fprintd enrolments
 * belong to the desktop user. `ORBIT_USER` wins; otherwise the host's
 * `/etc/passwd` (mounted read-only) supplies the first regular account.
 * @returns {Promise<string>}
 */
async function resolveUser() {
  if ((std.getenv('ORBIT_USER'))) return (std.getenv('ORBIT_USER'));
  const passwd = (std.getenv('ORBIT_PASSWD_FILE'));
  if (passwd) {
    try {
      const text = await fs.readFile(passwd, 'utf8');
      for (const line of text.split('\n')) {
        const [name, , uid, , , , shell] = line.trim().split(':');
        const id = Number(uid);
        if (!name || !Number.isFinite(id) || id < 1000 || id >= 65534) continue;
        if (/nologin|false/.test(shell ?? '')) continue;
        return name;
      }
    } catch {
      // Fall through to the process user.
    }
  }
  return currentUser();
}

/**
 * Errors from fprintd carry a name like
 * `net.reactivated.Fprint.Error.NoSuchDevice`.
 */
function reasonOf(error) {
  const name = String(error?.name ?? '');
  if (name.endsWith('NoSuchDevice')) return 'no-device';
  if (name.endsWith('PermissionDenied')) return 'permission';
  if (name.endsWith('AlreadyInUse')) return 'in-use';
  if (name.endsWith('FingerNotFound')) return 'not-enrolled';
  return 'unavailable';
}

/**
 * Look up the default device and its enrolled fingers.
 * @param {{username?: string}} [options]
 * @returns {Promise<{available: boolean, username: string, device: string|null, name: string|null, enrolled: string[], error?: string, reason?: string}>}
 */
export async function fingerprintStatus({ username } = {}) {
  const user = username || (await resolveUser());
  let bus;
  try {
    bus = await SystemBus.connect();
    const device = await bus.call({
      destination: FPRINT_SERVICE,
      path: MANAGER_PATH,
      interface: MANAGER_INTERFACE,
      member: 'GetDefaultDevice',
    });
    const devicePath = device.body[0];
    if (!devicePath) {
      return { available: false, username: user, device: null, name: null, enrolled: [], reason: 'no-device' };
    }
    let name = null;
    try {
      const property = await bus.call({
        destination: FPRINT_SERVICE,
        path: devicePath,
        interface: 'org.freedesktop.DBus.Properties',
        member: 'Get',
        signature: 'ss',
        values: [DEVICE_INTERFACE, 'Name'],
      });
      name = String(property.body?.[0]?.value ?? property.body?.[0] ?? '') || null;
    } catch {
      name = null;
    }
    let enrolled = [];
    try {
      const fingers = await bus.call({
        destination: FPRINT_SERVICE,
        path: devicePath,
        interface: DEVICE_INTERFACE,
        member: 'ListEnrolledFingers',
        signature: 's',
        values: [user],
      });
      enrolled = Array.isArray(fingers.body[0]) ? fingers.body[0] : [];
    } catch (error) {
      if (reasonOf(error) === 'permission') {
        return {
          available: true,
          username: user,
          device: devicePath,
          name,
          enrolled: [],
          reason: 'permission',
          error: error.message,
        };
      }
    }
    return { available: true, username: user, device: devicePath, name, enrolled };
  } catch (error) {
    return {
      available: false,
      username: user,
      device: null,
      name: null,
      enrolled: [],
      reason: reasonOf(error),
      error: error.message,
    };
  } finally {
    bus?.close();
  }
}

/**
 * Ask the sensor to verify a finger.
 *
 * Resolves as soon as the sensor reports a match or a terminal failure. The
 * caller sets the timeout; fprintd keeps waiting until `VerifyStop` is sent.
 *
 * @param {Object} [options]
 * @param {string} [options.username]
 * @param {number} [options.timeoutMs=30000]
 * @param {(status: {result: string, done: boolean}) => void} [options.onStatus]
 * @param {AbortSignal} [options.signal] - Stop the sensor when the user cancels.
 * @returns {Promise<{matched: boolean, result: string, device: string|null, reason?: string, error?: string}>}
 */
export async function verifyFingerprint({ username, timeoutMs = 30_000, onStatus, signal } = {}) {
  const user = username || (await resolveUser());
  const status = await fingerprintStatus({ username: user });
  if (!status.available) {
    return { matched: false, result: 'unavailable', device: null, reason: status.reason, error: status.error };
  }
  if (status.enrolled.length === 0) {
    return {
      matched: false,
      result: 'not-enrolled',
      device: status.device,
      reason: status.reason ?? 'not-enrolled',
      error: 'No fingerprint is enrolled for this user. Run fprintd-enroll first.',
    };
  }

  const bus = await SystemBus.connect();
  const device = status.device;
  const cleanup = async () => {
    await bus.call({
      destination: FPRINT_SERVICE,
      path: device,
      interface: DEVICE_INTERFACE,
      member: 'VerifyStop',
      timeout: 2500,
    }).catch(() => undefined);
    await bus.call({
      destination: FPRINT_SERVICE,
      path: device,
      interface: DEVICE_INTERFACE,
      member: 'Release',
      timeout: 2500,
    }).catch(() => undefined);
    bus.close();
  };

  let removeListener = () => {};
  let onAbort = null;
  try {
    await bus.call({
      destination: FPRINT_SERVICE,
      path: device,
      interface: DEVICE_INTERFACE,
      member: 'Claim',
      signature: 's',
      values: [user],
      timeout: 5000,
    });
  } catch (error) {
    bus.close();
    return {
      matched: false,
      result: 'claim-failed',
      device,
      reason: reasonOf(error),
      error:
        reasonOf(error) === 'in-use'
          ? 'Another fingerprint operation is already running.'
          : reasonOf(error) === 'permission'
            ? 'fprintd did not allow this user to use the sensor. Enroll the finger for the same user that runs Orbit.'
            : error.message,
    };
  }

  const outcome = await new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ matched: false, result: 'timeout', device });
    }, timeoutMs);
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    onAbort = () => finish({ matched: false, result: 'cancelled', device });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    removeListener = bus.onSignal(message => {
      if (message.path !== device || message.interface !== DEVICE_INTERFACE) return;
      if (message.member === 'VerifyStatus') {
        const [result, done] = message.body;
        onStatus?.({ result: String(result ?? ''), done: Boolean(done) });
        if (done && String(result) === 'verify-match') finish({ matched: true, result: 'verify-match', device });
        else if (String(result) === 'verify-disconnected') {
          finish({ matched: false, result: 'disconnected', device, reason: 'disconnected' });
        }
      } else if (message.member === 'VerifyResult') {
        const [result] = message.body;
        const text = String(result ?? '');
        onStatus?.({ result: text, done: true });
        finish({
          matched: text === 'verify-match',
          result: text,
          device,
          reason: text === 'verify-match' ? undefined : text === 'verify-no-match' ? 'no-match' : 'failed',
        });
      }
    });

    bus
      .call({
        destination: FPRINT_SERVICE,
        path: device,
        interface: DEVICE_INTERFACE,
        member: 'VerifyStart',
        signature: 's',
        values: ['any'],
        timeout: 5000,
      })
      .catch(error => {
        finish({
          matched: false,
          result: 'start-failed',
          device,
          reason: reasonOf(error),
          error: error.message,
        });
      });
  });

  removeListener();
  if (onAbort) signal?.removeEventListener?.('abort', onAbort);
  await cleanup();
  return outcome;
}
