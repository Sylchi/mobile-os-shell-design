import { readJson, sendJson, wantMethod, methodNotAllowed } from '../http.mjs';
import { ensureDataIndexes } from '../../lib/mongo.server.js';
import {
  browserTotals,
  clearCookies,
  cookieCount,
  loginsForHost,
  normalizeHost,
  removeLogin,
  saveLogin,
} from '../../lib/data/browser.server.js';

/**
 * Passwords and cookies for the Browser app.
 *
 *   GET    /api/browser/state             totals for the start-page card
 *   GET    /api/browser/logins?host=…      saved logins + live cookie count
 *   POST   /api/browser/logins             save a login captured by the bridge
 *   DELETE /api/browser/logins/:id         forget one saved login
 *   POST   /api/browser/cookies/clear      drop the cookies for one site
 *
 * Values are only returned by the existing `/api/vault/:id/reveal` endpoint,
 * so a list request never carries passwords and the proxy keeps the cookie jar
 * on this machine.
 */

export async function handleBrowser(req, res, url, pathname) {
  try {
    await ensureDataIndexes();
    if (pathname === '/api/browser/state') {
      sendJson(res, 200, await browserTotals());
      return;
    }

    if (pathname === '/api/browser/logins') {
      if (req.method === 'GET') {
        const host = hostFrom(url?.searchParams.get('host'));
        sendJson(res, 200, {
          host,
          logins: await loginsForHost(host),
          cookies: await cookieCount(host),
          totals: await browserTotals(),
        });
        return;
      }
      if (req.method === 'POST') {
        const body = await readJson(req, 2 * 1024 * 1024).catch(() => null);
        if (!body) {
          sendJson(res, 400, { error: 'A JSON body is required' });
          return;
        }
        sendJson(res, 200, { login: await saveLogin(body) });
        return;
      }
      methodNotAllowed(res); return;
    }

    if (pathname.startsWith('/api/browser/logins/')) {
      if (!wantMethod(req, res, 'DELETE')) return;
      const id = pathname.slice('/api/browser/logins/'.length);
      if (!(await removeLogin(id))) {
        sendJson(res, 404, { error: 'Login not found' });
        return;
      }
      sendJson(res, 200, { removed: true });
      return;
    }

    if (pathname === '/api/browser/cookies/clear') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req, 64 * 1024).catch(() => ({}));
      const removed = await clearCookies(body?.host);
      sendJson(res, 200, { removed });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    const status = Number(error?.status) || 503;
    const message = status === 503 ? 'The browser database is unavailable' : error.message;
    sendJson(res, status, { error: message });
  }
}

/** Accept a bare host or a full URL from the client. */
function hostFrom(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    return normalizeHost(new URL(raw.includes('://') ? raw : `https://${raw}`).hostname);
  } catch {
    return normalizeHost(raw);
  }
}
