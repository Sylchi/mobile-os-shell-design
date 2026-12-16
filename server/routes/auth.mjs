/**
 * WebAuthn / passkey endpoints for the single local user.
 *
 * The browser creates and asserts credentials with `navigator.credentials`;
 * this route only issues challenges and verifies the signed responses. The
 * session cookie it returns is what the shell treats as "unlocked".
 */
import { readJson, sendJson, wantMethod} from '../http.mjs';
import {
  authStatus,
  beginLogin,
  beginRegistration,
  cancelFingerprintUnlock,
  destroySession,
  finishFingerprintUnlock,
  finishLogin,
  finishRegistration,
  removeCredential,
  SESSION_COOKIE,
  setAuthPolicy,
  startFingerprintUnlock,
} from '../../lib/auth.server.js';

/** Human message for a thrown error, without stack traces. */
function messageOf(error) {
  return error?.message && error.message.length < 400 ? error.message : 'The passkey request failed.';
}

/** HTTP status for an auth error code. */
function statusOf(code) {
  switch (code) {
    case 'LOCKED':
      return 403;
    case 'NOT_CONFIGURED':
    case 'UNKNOWN_CREDENTIAL':
      return 404;
    case 'FINGERPRINT_UNAVAILABLE':
      return 503;
    case 'FINGERPRINT_NOT_ENROLLED':
      return 409;
    case 'NO_CREDENTIALS':
      return 409;
    case 'RP_ID_IP':
      return 400;
    default:
      return 400;
  }
}

function fail(res, error) {
  sendJson(res, statusOf(error?.code), {
    error: messageOf(error),
    code: error?.code ?? 'AUTH_FAILED',
  });
}

function clearCookie(secure) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

export async function handleAuth(req, res, url, pathname) {
  try {
    if (pathname === '/api/auth/status') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, await authStatus(req));
      return;
    }

    if (pathname === '/api/auth/register/begin') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, await beginRegistration(req, { label: body?.label }));
      return;
    }

    if (pathname === '/api/auth/register/finish') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req, { maxBytes: 512 * 1024 }).catch(() => ({}));
      const result = await finishRegistration(req, body);
      sendJson(res, 200, { credential: result.credential }, { 'set-cookie': result.cookie });
      return;
    }

    if (pathname === '/api/auth/login/begin') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req).catch(() => ({}));
      const attachment =
        body?.attachment === 'platform' || body?.attachment === 'cross-platform'
          ? body.attachment
          : undefined;
      sendJson(res, 200, await beginLogin(req, { attachment }));
      return;
    }

    if (pathname === '/api/auth/login/finish') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req, { maxBytes: 512 * 1024 }).catch(() => ({}));
      const result = await finishLogin(req, body);
      sendJson(
        res,
        200,
        {
          credentialId: result.credentialId,
          label: result.label,
          userVerified: result.userVerified,
        },
        { 'set-cookie': result.cookie },
      );
      return;
    }

    if (pathname === '/api/auth/fingerprint/begin') {
      if (!wantMethod(req, res, 'POST')) return;
      sendJson(res, 200, await startFingerprintUnlock(req));
      return;
    }

    if (pathname === '/api/auth/fingerprint/poll') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req).catch(() => ({}));
      const result = await finishFingerprintUnlock(req, body?.id);
      if (result.status === 'ok') {
        sendJson(
          res,
          200,
          { status: 'ok', method: result.method, label: result.label, userVerified: result.userVerified },
          { 'set-cookie': result.cookie },
        );
      } else {
        sendJson(res, 200, { status: 'pending' });
      }
      return;
    }

    if (pathname === '/api/auth/fingerprint/cancel') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, await cancelFingerprintUnlock(body?.id));
      return;
    }

    if (pathname === '/api/auth/logout') {
      if (!wantMethod(req, res, 'POST')) return;
      await destroySession(req);
      sendJson(res, 200, { ok: true }, { 'set-cookie': clearCookie(false) });
      return;
    }

    if (pathname === '/api/auth/policy') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req).catch(() => ({}));
      sendJson(res, 200, await setAuthPolicy(req, { requireUnlock: body?.requireUnlock === true }));
      return;
    }

    if (pathname.startsWith('/api/auth/credentials/')) {
      if (!wantMethod(req, res, 'DELETE', 'POST')) return;
      const id = decodeURIComponent(pathname.slice('/api/auth/credentials/'.length));
      sendJson(res, 200, await removeCredential(req, id));
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    if (error?.message === 'Request body is too large') {
      sendJson(res, 413, { error: 'The passkey response is too large.' });
      return;
    }
    fail(res, error);
  }
}
