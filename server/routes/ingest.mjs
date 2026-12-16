import { readJson, sendJson, wantMethod} from '../http.mjs';
import {
  completeGoogleConnect,
  connectGitHub,
  disconnectGitHub,
  disconnectGoogle,
  getIngestion,
  ingestionCatalog,
  pollGitHubSignIn,
  runIngestion,
  saveGitHubOAuthClient,
  setIngestionEnabled,
  startGitHubSignIn,
  startGoogleConnect,
  verifyGitHubConnection,
  verifyGoogleConnection,
} from '../../lib/data.server.js';

/** Minimal HTML result page for the OAuth redirect. */
function sendResult(res, status, { title, message, ok }) {
  const payload = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080b0d;color:#e8efec;font:15px/1.5 system-ui,sans-serif}
  main{max-width:440px;padding:32px;text-align:center}
  h1{font-size:22px;margin:0 0 10px}
  p{color:#9aa9a4;margin:0 0 22px}
  a{color:#73b9a2}
  .mark{font-size:38px;line-height:1;margin-bottom:14px}
</style></head>
<body><main>
  <div class="mark">${ok ? '✓' : '!'}</div>
  <h1>${title}</h1>
  <p>${message}</p>
  <a href="/">Return to Orbit</a>
</main>
<script>
  setTimeout(function () {
    try { if (window.opener) { window.opener.postMessage({ type: 'orbit-ingest-refresh' }, '*'); window.close(); } else { location.href = '/'; } } catch (e) {}
  }, 1400);
</script>
</body></html>`;
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** Human message for a thrown API error, without stack traces. */
function messageOf(error) {
  return error?.message && error.message.length < 400 ? error.message : 'The request failed.';
}

export async function handleIngest(req, res, url, pathname) {
  if (pathname === '/api/ingest' || pathname === '/api/ingest/status') {
    if (!wantMethod(req, res, 'GET')) return;
    try {
      sendJson(res, 200, await getIngestion());
    } catch (error) {
      sendJson(res, 503, { error: 'The ingestion database is unreachable', detail: messageOf(error) });
    }
    return;
  }

  if (pathname === '/api/ingest/catalog') {
    if (!wantMethod(req, res, 'GET')) return;
    sendJson(res, 200, ingestionCatalog());
    return;
  }

  if (pathname === '/api/ingest/oauth/google/callback') {
    const error = url.searchParams.get('error');
    if (error) {
      sendResult(res, 400, {
        ok: false,
        title: 'Google did not authorize access',
        message: String(url.searchParams.get('error_description') || error),
      });
      return;
    }
    try {
      const account = await completeGoogleConnect({
        code: url.searchParams.get('code') ?? '',
        state: url.searchParams.get('state') ?? '',
      });
      sendResult(res, 200, {
        ok: true,
        title: 'Google connected',
        message: `${account.identity ?? 'The account'} is connected. Ingestion will pick it up on the next cycle.`,
      });
    } catch (failure) {
      sendResult(res, 400, {
        ok: false,
        title: 'Google connection failed',
        message: messageOf(failure),
      });
    }
    return;
  }

  const sourceMatch = pathname.match(/^\/api\/ingest\/sources\/([^/]+)\/(enabled|run)$/);
  if (sourceMatch) {
    const id = decodeURIComponent(sourceMatch[1]);
    const action = sourceMatch[2];
    if (!wantMethod(req, res, 'POST')) return;
    try {
      if (action === 'enabled') {
        const body = await readJson(req);
        if (typeof body?.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'A boolean `enabled` field is required' });
          return;
        }
        sendJson(res, 200, await setIngestionEnabled(id, body.enabled));
      } else {
        sendJson(res, 202, await runIngestion(id));
      }
    } catch (failure) {
      sendJson(res, 400, { error: messageOf(failure) });
    }
    return;
  }

  const accountMatch = pathname.match(/^\/api\/ingest\/accounts\/(google|github)\/(connect|verify|check|disconnect|oauth|device|device\/poll)$/);
  if (accountMatch) {
    const provider = accountMatch[1];
    const action = accountMatch[2];
    if (!wantMethod(req, res, 'POST')) return;
    try {
      if (provider === 'google' && action === 'connect') {
        const body = await readJson(req).catch(() => ({}));
        const origin = body?.origin || req.headers.origin || `http://${req.headers.host ?? 'localhost:3000'}`;
        sendJson(res, 200, await startGoogleConnect({ origin }));
        return;
      }
      if (provider === 'google' && action === 'verify') {
        sendJson(res, 200, { account: await verifyGoogleConnection() });
        return;
      }
      if (provider === 'google' && action === 'disconnect') {
        sendJson(res, 200, await disconnectGoogle());
        return;
      }
      if (provider === 'github' && action === 'connect') {
        const body = await readJson(req).catch(() => ({}));
        sendJson(res, 200, { account: await connectGitHub({ token: body?.token }) });
        return;
      }
      if (provider === 'github' && action === 'oauth') {
        const body = await readJson(req).catch(() => ({}));
        sendJson(res, 200, await saveGitHubOAuthClient({ clientId: body?.clientId }));
        return;
      }
      if (provider === 'github' && action === 'device') {
        sendJson(res, 200, await startGitHubSignIn());
        return;
      }
      if (provider === 'github' && action === 'device/poll') {
        const body = await readJson(req).catch(() => ({}));
        sendJson(res, 200, await pollGitHubSignIn({ id: body?.id }));
        return;
      }
      if (provider === 'github' && action === 'verify') {
        sendJson(res, 200, { account: await verifyGitHubConnection() });
        return;
      }
      if (provider === 'github' && action === 'disconnect') {
        sendJson(res, 200, await disconnectGitHub());
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (failure) {
      sendJson(res, failure?.code === 'NEEDS_REAUTH' ? 401 : 400, {
        error: messageOf(failure),
        code: failure?.code ?? undefined,
      });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}
