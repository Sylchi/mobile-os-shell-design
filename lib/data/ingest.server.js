import * as std from 'qjs:std';
import * as osmod from 'qjs:os';
import { randomUUID, mkdirp, path, platform, fileURLToPath, URLPolyfill } from '../quickjs.manifest.js';
const URLCtor = (typeof globalThis.URL !== 'undefined' ? globalThis.URL : URLPolyfill);
const join = path.join;
const tmpdir = () => platform.tmpdir();
function spawn(cmd, args, opts={}) {
  const argv = [cmd, ...(args||[])];
  const pid = osmod.exec(argv, { block:false, usePath: !String(cmd).includes('/'), cwd: opts.cwd, stdin: '/dev/null', stdout: '/dev/null', stderr: '/dev/null' });
  const handlers = {};
  const child = { pid, unref(){}, on(ev,cb){ (handlers[ev]=handlers[ev]||[]).push(cb); return child; }, kill(sig){ try{ osmod.kill(pid, sig||osmod.SIGTERM); }catch{} } };
  // poll for exit
  const timer = osmod.setInterval(() => {
    try {
      const r = osmod.waitpid(pid, osmod.WNOHANG);
      const ret = r[0]; const status = r[1];
      if (ret !== 0) { osmod.clearInterval(timer); const code = (status & 0x7f)===0 ? ((status>>8)&0xff) : (128+(status&0x7f)); for(const cb of (handlers['close']||[])) cb(code, null); }
    } catch { osmod.clearInterval(timer); for(const cb of (handlers['error']||[])) cb(new Error('waitpid failed')); }
  }, 200);
  return child;
}
function mkdirSync(p, opts){ mkdirp(p); }
function openSync(p, flags){ /* not used in qjs path; best-effort */ return -1; }
function closeSync(fd){ try{ osmod.close(fd);}catch{} }
import { getDataDb, DB_NAME, mongoUri } from '../mongo.server.js';
import {
  GOOGLE_SCOPES,
  PROVIDERS,
  SOURCES,
  getProvider,
  getSource,
  sourcesFor,
} from '../../ingest/registry.js';
import {
  getAccount,
  getEnabledMap,
  readStatuses,
  recordStatus,
  removeAccount,
  saveAccount,
  setSourceEnabled,
} from '../../ingest/status.js';
import { GoogleAuth } from '../../ingest/google-oauth.js';
import { GitHubAPI } from '../../ingest/github.js';
import {
  GITHUB_OAUTH_SCOPES,
  personalTokenUrl,
  pollDeviceFlow,
  startDeviceFlow,
} from '../../ingest/github-oauth.js';
import { ensureGitHubOAuthApp } from '../github-app.server.js';

/** One-shot runner paths, resolved once. */
const GOOGLE_RUNNER = fileURLToPath(new URLCtor('../../ingest/google-runner.js', import.meta.url));
const GITHUB_RUNNER = fileURLToPath(new URLCtor('../../ingest/github-runner.js', import.meta.url));

/** Cached Google refresh-token probe so an invalid grant surfaces in the UI. */
let googleProbe = { at: 0, value: null };
const GOOGLE_PROBE_MS = 5 * 60 * 1000;

/** A run still marked "running" after this long is treated as stalled. */
const STALE_RUN_MS = 30 * 60 * 1000;

/**
 * Check the stored Google refresh token against Google, cached for a few
 * minutes. A revoked grant is the difference between "connected" and a badge
 * that tells the user to reconnect.
 * @param {object} db
 * @returns {Promise<{status: 'connected'|'needs_reauth'|'not_connected'|'unknown', error?: string}>}
 */
async function googleConnectionState(db) {
  if (googleProbe.value && Date.now() - googleProbe.at < GOOGLE_PROBE_MS) return googleProbe.value;
  const tokens = await secretValue(db, 'google_tokens');
  let value;
  if (!tokens?.refresh_token) {
    value = { status: 'not_connected' };
  } else {
    let auth = null;
    try {
      auth = await GoogleAuth.create({ quiet: true });
      await auth.refreshAccessToken(tokens.refresh_token);
      value = { status: 'connected' };
    } catch (error) {
      if (/token refresh failed|invalid_grant|invalid_request|unauthorized/i.test(error.message)) {
        value = { status: 'needs_reauth', error: 'Google rejected the saved authorization.' };
      } else {
        value = { status: 'unknown', error: error.message };
      }
    } finally {
      if (auth) await auth.close().catch(() => undefined);
    }
  }
  googleProbe = { at: Date.now(), value };
  return value;
}

/**
 * Count one collection described by a registry count spec.
 * @param {object} db
 * @param {{collection: string, filter?: Object, mode?: string}} spec
 * @returns {Promise<number>}
 */
async function countSpec(db, spec) {
  try {
    const collection = db.collection(spec.collection);
    if (spec.mode === 'estimate') return await collection.estimatedDocumentCount();
    return await collection.countDocuments(spec.filter ?? {});
  } catch {
    return 0;
  }
}

/** Sum every count spec for a source. */
async function countSource(db, source) {
  const values = await Promise.all((source.counts ?? []).map((spec) => countSpec(db, spec)));
  return values.reduce((total, value) => total + value, 0);
}

/** Whether a secret document exists, without reading its value. */
async function secretExists(db, id) {
  return Boolean(
    await db.collection('secrets').findOne({ _id: id }, { projection: { _id: 1 } })
  );
}

/** Read a secret value. Never expose this to the browser. */
async function secretValue(db, id) {
  const row = await db.collection('secrets').findOne({ _id: id });
  return row?.value ?? null;
}

/**
 * Newest source error for a provider, ignoring errors older than a successful
 * account verification (otherwise reconnecting would leave the badge red).
 * @param {string} providerId
 * @param {Object[]} sources
 * @param {Record<string, Object>} statuses
 * @param {Object|null} account
 * @returns {string|null}
 */
function providerError(providerId, sources, statuses, account) {
  const verifiedAt = account?.verifiedAt ? new Date(account.verifiedAt).getTime() : 0;
  let newest = null;
  for (const source of sources) {
    if (source.provider !== providerId) continue;
    const status = statuses[source.id];
    if (status?.state !== 'error' || !status.lastError) continue;
    const at = status.lastErrorAt ? new Date(status.lastErrorAt).getTime() : 0;
    if (at <= verifiedAt) continue;
    if (!newest || at > newest.at) newest = { at, message: status.lastError };
  }
  return newest?.message ?? null;
}

/**
 * Human-readable provider state. Provider connection is independent of the
 * per-source enabled flags.
 * @param {object} db
 * @param {Object} provider - Registry provider.
 * @param {Object|null} account - Stored account doc.
 * @param {Object} counts - Aggregated provider counts.
 * @param {string|null} error - Newest source error for this provider.
 * @returns {Promise<Object>}
 */
async function providerState(db, provider, account, counts, error, googleState = null) {
  const base = {
    id: provider.id,
    label: provider.label,
    detail: provider.detail,
    auth: provider.auth,
    status: 'not_connected',
    identity: account?.identity ?? null,
    connectedAt: account?.connectedAt ?? null,
    verifiedAt: account?.verifiedAt ?? null,
    lastError: account?.lastError ?? null,
    scopes: account?.scopes ?? [],
    count: counts,
  };

  if (provider.id === 'google') {
    const hasTokens =
      googleState?.status === 'not_connected'
        ? false
        : googleState
          ? true
          : await secretExists(db, 'google_tokens');
    const rejected =
      googleState?.status === 'needs_reauth' ||
      account?.status === 'needs_reauth' ||
      Boolean(error && /invalid_grant|token refresh|unauthorized|401/i.test(error));
    if (rejected && account?.status !== 'needs_reauth') {
      await saveAccount('google', {
        status: 'needs_reauth',
        detail: 'Google rejected the saved authorization.',
        lastError: googleState?.error ?? error ?? 'Authorization expired or was revoked.',
      });
    }
    return {
      ...base,
      status: rejected ? 'needs_reauth' : hasTokens ? 'connected' : 'not_connected',
      identity: account?.identity ?? (hasTokens ? 'Saved Google authorization' : null),
      lastError: rejected ? error ?? account?.lastError ?? googleState?.error ?? null : account?.lastError ?? null,
      detail: rejected
        ? 'Google rejected the saved authorization. Reconnect to resume sync.'
        : provider.detail,
    };
  }

  if (provider.id === 'github') {
    const hasToken = await secretExists(db, 'github_token');
    const rejected = account?.status === 'needs_reauth';
    const clientId = await githubOAuthClientId(db);
    return {
      ...base,
      status: rejected ? 'needs_reauth' : hasToken ? 'connected' : 'not_connected',
      identity: hasToken ? account?.identity ?? 'Saved GitHub token' : null,
      lastError: rejected ? error ?? account?.lastError ?? 'GitHub rejected the saved token.' : account?.lastError ?? null,
      detail: rejected ? 'GitHub rejected the saved token. Reconnect to resume sync.' : provider.detail,
      signIn: {
        // Device flow can create its own OAuth app from the Browser session,
        // so sign-in is available even before a client id is stored.
        available: true,
        appReady: Boolean(clientId),
        scopes: GITHUB_OAUTH_SCOPES,
        tokenUrl: personalTokenUrl(),
      },
    };
  }

  if (provider.id === 'facebook') {
    return {
      ...base,
      status: counts > 0 ? 'ready' : 'not_connected',
      detail: counts > 0 ? 'Archive already stored locally.' : 'No archive imported yet.',
    };
  }

  return {
    ...base,
    status: counts > 0 ? 'ready' : 'idle',
  };
}

/**
 * Derive a source's live status from its flag, stored run state and counts.
 * @param {Object} source
 * @param {boolean} enabled
 * @param {Object} status
 * @param {number} count
 * @param {Object} provider
 * @returns {string}
 */
function sourceState(source, enabled, status, count, provider, providerFailed) {
  if (!enabled) return 'paused';
  if (status?.state === 'error') return 'error';
  if (status?.state === 'running') return 'running';
  if (status?.lastSuccessAt) return 'ok';
  if (providerFailed || (source.auth && !['connected', 'ready'].includes(provider.status))) return 'blocked';
  if (count > 0) return 'indexed';
  return 'idle';
}

/**
 * Full ingestion snapshot for the Accounts app.
 * @returns {Promise<Object>}
 */
export async function getIngestion() {
  const db = await getDataDb();
  const [enabled, accounts, statuses, counts] = await Promise.all([
    getEnabledMap(true),
    Promise.all(PROVIDERS.map(async (provider) => [provider.id, await getAccount(provider.id).catch(() => null)])),
    readStatuses(SOURCES.map((source) => source.id)),
    Promise.all(SOURCES.map((source) => countSource(db, source).catch(() => 0))),
  ]);

  const accountMap = Object.fromEntries(accounts);
  const countMap = Object.fromEntries(SOURCES.map((source, index) => [source.id, counts[index]]));

  const providerCounts = {};
  for (const source of SOURCES) {
    providerCounts[source.provider] = (providerCounts[source.provider] ?? 0) + countMap[source.id];
  }

  const providerErrors = Object.fromEntries(
    PROVIDERS.map((provider) => [
      provider.id,
      providerError(provider.id, SOURCES, statuses, accountMap[provider.id]),
    ])
  );

  const googleState = await googleConnectionState(db).catch(() => null);
  const localPhotos = await db
    .collection('google_items')
    .countDocuments({ service: 'photos', localPath: { $ne: null } })
    .catch(() => 0);

  const providers = await Promise.all(
    PROVIDERS.map((provider) =>
      providerState(
        db,
        provider,
        accountMap[provider.id],
        providerCounts[provider.id] ?? 0,
        providerErrors[provider.id],
        provider.id === 'google' ? googleState : null
      )
    )
  );
  const providerMap = Object.fromEntries(providers.map((provider) => [provider.id, provider]));

  const sources = SOURCES.map((source) => {
    const provider = providerMap[source.provider] ?? { status: 'idle' };
    const rawStatus = statuses[source.id] ?? {};
    const stalled =
      rawStatus.state === 'running' &&
      rawStatus.lastRunAt &&
      Date.now() - new Date(rawStatus.lastRunAt).getTime() > STALE_RUN_MS;
    const status = stalled
      ? { ...rawStatus, state: 'error', lastError: 'The last run stopped responding. Try again or check the runner log.' }
      : rawStatus;
    const isOn = enabled[source.id] !== false;
    const count = countMap[source.id] ?? 0;
    return {
      id: source.id,
      provider: source.provider,
      providerLabel: provider.label,
      label: source.label,
      detail: source.detail,
      kind: source.kind,
      runner: source.runner,
      runnable: source.runnable,
      enabled: isOn,
      count,
      status: sourceState(source, isOn, status, count, provider, Boolean(providerErrors[source.provider])),
      lastRunAt: status.lastRunAt ?? null,
      lastSuccessAt: status.lastSuccessAt ?? null,
      lastError: status.lastError ?? null,
      lastErrorAt: status.lastErrorAt ?? null,
      note: status.note ?? null,
      stats: status.stats ?? null,
      ...(source.id === 'google.photos' ? { localCount: localPhotos } : {}),
    };
  }).sort((a, b) => (getSource(a.id)?.order ?? 0) - (getSource(b.id)?.order ?? 0));

  const errors = sources.filter((source) => source.status === 'error').length;
  const active = sources.filter((source) => source.enabled).length;
  const items = sources.reduce((total, source) => total + source.count, 0);

  return {
    providers,
    sources,
    summary: {
      providers: providers.length,
      connected: providers.filter((provider) => ['connected', 'ready'].includes(provider.status)).length,
      sources: sources.length,
      active,
      errors,
      items,
    },
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Enable or disable one pipeline.
 * @param {string} id - Source id.
 * @param {boolean} enabled
 * @returns {Promise<Object>}
 */
export async function setIngestionEnabled(id, enabled) {
  if (!getSource(id)) throw new Error('Unknown ingestion source');
  await setSourceEnabled(id, Boolean(enabled));
  await recordStatus(id, { state: enabled ? 'idle' : 'paused', note: enabled ? 'Enabled' : 'Paused' });
  return getIngestion();
}

/** Normalize a browser origin to an acceptable loopback redirect base. */
function loopbackOrigin(input) {
  try {
    const url = new URLCtor(String(input || ''));
    if (['localhost', '127.0.0.1'].includes(url.hostname)) return url.origin;
  } catch {
    // Fall through to the default.
  }
  return `http://localhost:${(std.getenv('PORT')) ?? 3000}`;
}

/**
 * Begin Google OAuth. Returns a URL the browser should open.
 * @param {Object} options
 * @param {string} [options.origin] - Browser origin that will receive the callback.
 * @returns {Promise<{url: string, redirectUri: string}>}
 */
export async function startGoogleConnect({ origin } = {}) {
  const db = await getDataDb();
  const secret = await secretValue(db, 'google_oauth_client');
  const installed = secret?.installed || secret?.web || secret;
  if (!installed?.client_id) {
    throw new Error('No Google OAuth client is stored in the secret store.');
  }

  const redirectUri = `${loopbackOrigin(origin)}/api/ingest/oauth/google/callback`;
  const state = randomUUID();
  await db.collection('ingest_oauth_states').createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 }).catch(() => undefined);
  await db.collection('ingest_oauth_states').insertOne({
    _id: state,
    redirectUri,
    createdAt: new Date(),
  });

  const params = new URLSearchParams({
    client_id: installed.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    redirectUri,
  };
}

/** Fetch the signed-in Google identity without leaking tokens. */
async function googleIdentity(auth) {
  const response = await auth.authFetch('https://www.googleapis.com/oauth2/v3/userinfo');
  if (!response.ok) throw new Error(`Google userinfo failed (${response.status})`);
  const data = await response.json();
  return data.email || data.name || 'Google account';
}

/**
 * Finish Google OAuth. Exchanges the code, verifies the refresh token and
 * stores the account identity.
 * @param {Object} options
 * @param {string} options.code
 * @param {string} options.state
 * @returns {Promise<Object>}
 */
export async function completeGoogleConnect({ code, state }) {
  if (!code || !state) throw new Error('The authorization response is incomplete.');
  const db = await getDataDb();
  const pending = await db.collection('ingest_oauth_states').findOneAndDelete({ _id: String(state) });
  const row = pending?.value ?? pending;
  if (!row) throw new Error('This authorization link expired. Start the connection again.');
  if (Date.now() - new Date(row.createdAt).getTime() > 15 * 60 * 1000) {
    throw new Error('This authorization link expired. Start the connection again.');
  }

  let auth;
  try {
    auth = await GoogleAuth.create();
    auth.redirectUri = row.redirectUri;
    await auth.setTokensFromCode(code, row.redirectUri);
    const tokens = await secretValue(db, 'google_tokens');
    if (!tokens?.refresh_token) throw new Error('Google did not return a refresh token. Try connecting again.');

    // Validate the refresh token now, not five minutes from now.
    const refreshed = await auth.refreshAccessToken(tokens.refresh_token);
    await auth.saveTokens({
      ...tokens,
      ...refreshed,
      expiry_date: Date.now() + (refreshed.expires_in || 3600) * 1000,
    });

    const identity = await googleIdentity(auth);
    googleProbe = { at: 0, value: null };
    const account = await saveAccount('google', {
      status: 'connected',
      identity,
      detail: 'Google account connected',
      scopes: String(tokens.scope || '').split(/\s+/).filter(Boolean),
      lastError: null,
    });
    await auth.close();
    return account;
  } catch (error) {
    if (auth) await auth.close().catch(() => undefined);
    await saveAccount('google', {
      status: 'needs_reauth',
      detail: 'Google authorization failed',
      lastError: error.message,
    });
    throw error;
  }
}

/**
 * Validate the stored Google refresh token and refresh the account identity.
 * @returns {Promise<Object>}
 */
export async function verifyGoogleConnection() {
  const db = await getDataDb();
  const tokens = await secretValue(db, 'google_tokens');
  if (!tokens?.refresh_token) {
    await saveAccount('google', {
      status: 'needs_reauth',
      detail: 'No Google authorization is stored.',
      lastError: 'No refresh token',
    });
    const error = new Error('No Google authorization is stored. Connect the account first.');
    error.code = 'NEEDS_REAUTH';
    throw error;
  }

  const auth = await GoogleAuth.create();
  try {
    const refreshed = await auth.refreshAccessToken(tokens.refresh_token);
    await auth.saveTokens({
      ...tokens,
      ...refreshed,
      expiry_date: Date.now() + (refreshed.expires_in || 3600) * 1000,
    });
    const identity = await googleIdentity(auth);
    const account = await saveAccount('google', {
      status: 'connected',
      identity,
      scopes: String(tokens.scope || '').split(/\s+/).filter(Boolean),
      detail: 'Google account connected',
      lastError: null,
    });
    googleProbe = { at: 0, value: null };
    return account;
  } catch (error) {
    const needsAuth = /invalid_grant|token refresh|unauthorized|401/i.test(error.message);
    googleProbe = { at: 0, value: null };
    await saveAccount('google', {
      status: needsAuth ? 'needs_reauth' : 'error',
      detail: needsAuth ? 'Google rejected the saved authorization.' : 'Google verification failed.',
      lastError: error.message,
    });
    const wrapped = new Error(
      needsAuth
        ? 'Google rejected the saved authorization. Reconnect the account.'
        : `Google verification failed: ${error.message}`
    );
    if (needsAuth) wrapped.code = 'NEEDS_REAUTH';
    throw wrapped;
  } finally {
    await auth.close();
  }
}

/** Remove the saved Google authorization (indexed data is kept). */
export async function disconnectGoogle() {
  const db = await getDataDb();
  await db.collection('secrets').deleteOne({ _id: 'google_tokens' });
  await removeAccount('google');
  googleProbe = { at: 0, value: null };
  return { provider: 'google', status: 'not_connected' };
}

/**
 * Read the signed-in GitHub identity and token scopes without leaking the
 * token back to the browser.
 * @param {GitHubAPI} api - Authenticated GitHub client.
 * @returns {Promise<{login: string, name: string, avatarUrl: string|null, scopes: string[]}>}
 */
async function githubIdentity(api) {
  const response = await api.doFetch('/user');
  const data = await response.json();
  const scopes = String(response.headers.get('x-oauth-scopes') || '')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean);
  return {
    login: data.login || data.name || 'GitHub account',
    name: data.name || '',
    avatarUrl: data.avatar_url ?? null,
    scopes,
  };
}

/**
 * Read the configured OAuth app client id, if any. `GITHUB_OAUTH_CLIENT_ID`
 * wins so a deployment can configure sign-in without touching the vault.
 * @param {object} db
 * @returns {Promise<string|null>}
 */
async function githubOAuthClientId(db) {
  const fromEnv = String((std.getenv('GITHUB_OAUTH_CLIENT_ID')) ?? '').trim();
  if (fromEnv) return fromEnv;
  const stored = await secretValue(db, 'github_oauth_client');
  const value = stored?.client_id ?? stored?.clientId ?? null;
  return value ? String(value).trim() : null;
}

/**
 * Validate a token against GitHub and save it as the active GitHub credential.
 * Used by both the paste-a-token flow and the OAuth device flow.
 * @param {object} db
 * @param {Object} options
 * @param {string} options.token - Access token.
 * @param {'pat'|'oauth'} [options.kind] - How the token was obtained.
 * @param {string[]} [options.scopes] - Scopes granted by OAuth.
 * @returns {Promise<Object>} Saved account document.
 */
async function storeGitHubCredential(db, { token, kind = 'pat', scopes = [] } = {}) {
  const value = String(token ?? '').trim();
  if (!value) throw new Error('A GitHub token is required.');
  const api = new GitHubAPI(value);
  let identity;
  try {
    identity = await githubIdentity(api);
  } catch (error) {
    const message = error?.status === 401
      ? 'GitHub rejected the token. Check that it has not expired and includes repository access.'
      : `GitHub could not verify the token: ${error?.message ?? 'request failed'}`;
    const wrapped = new Error(message);
    if (error?.status === 401) wrapped.code = 'INVALID_TOKEN';
    throw wrapped;
  }

  const granted = scopes.length ? scopes : identity.scopes;
  const now = new Date();
  await db.collection('secrets').updateOne(
    { _id: 'github_token' },
    {
      $set: {
        value,
        type: kind === 'oauth' ? 'oauth-token' : 'token',
        domain: 'github.com',
        username: identity.login,
        meta: {
          scopes: granted,
          avatarUrl: identity.avatarUrl,
          kind,
          nonExpiring: kind === 'oauth',
        },
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );
  return saveAccount('github', {
    status: 'connected',
    identity: identity.login,
    detail: identity.name ? `${identity.name} (@${identity.login})` : `@${identity.login}`,
    scopes: granted,
    lastError: null,
  });
}

/**
 * Validate and store a GitHub personal access token. The token is written to
 * the local secret store only; the UI receives the account identity.
 * @param {Object} options
 * @param {string} options.token - Personal access token.
 * @returns {Promise<Object>} Saved account document.
 */
export async function connectGitHub({ token } = {}) {
  const value = String(token ?? '').trim();
  if (!value) throw new Error('A GitHub token is required.');
  const db = await getDataDb();
  return storeGitHubCredential(db, { token: value, kind: 'pat' });
}

/**
 * Remember an OAuth app client id so the shell can run GitHub's device flow.
 * Only the public client id is needed: device flow has no client secret.
 * @param {Object} options
 * @param {string} options.clientId - OAuth app client id.
 * @returns {Promise<{configured: boolean, clientId: string}>}
 */
export async function saveGitHubOAuthClient({ clientId } = {}) {
  const value = String(clientId ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{10,96}$/.test(value)) {
    throw new Error('That does not look like a GitHub OAuth app client id.');
  }
  const db = await getDataDb();
  const now = new Date();
  await db.collection('secrets').updateOne(
    { _id: 'github_oauth_client' },
    {
      $set: {
        value: { client_id: value },
        type: 'oauth-client',
        domain: 'github.com',
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );
  return { configured: true, clientId: value };
}

/**
 * Begin GitHub sign-in. Returns the user code the shell displays and the id
 * the UI polls; the device code itself never leaves the server.
 * @returns {Promise<{id: string, userCode: string, verificationUri: string, expiresAt: string, interval: number}>}
 */
export async function startGitHubSignIn() {
  const db = await getDataDb();
  let clientId = await githubOAuthClientId(db);
  if (!clientId) {
    // First use creates an OAuth app owned by the signed-in GitHub account.
    // The Browser app supplies the session cookies; no client secret is used.
    const app = await ensureGitHubOAuthApp();
    clientId = app.clientId;
  }

  let flow;
  try {
    flow = await startDeviceFlow({ clientId });
  } catch (error) {
    // The OAuth app may have been deleted or had device flow turned off.
    // Drop the cached id and let ensureGitHubOAuthApp find or repair it once.
    if (error?.code !== 'DEVICE_START_FAILED' && error?.code !== 'DEVICE_FLOW_DISABLED') throw error;
    await db.collection('secrets').deleteOne({ _id: 'github_oauth_client' });
    const app = await ensureGitHubOAuthApp();
    clientId = app.clientId;
    flow = await startDeviceFlow({ clientId });
  }
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + flow.expiresIn * 1000);
  await db
    .collection('ingest_oauth_states')
    .createIndex({ createdAt: 1 }, { expireAfterSeconds: 900 })
    .catch(() => undefined);
  await db.collection('ingest_oauth_states').insertOne({
    _id: id,
    kind: 'github-device',
    deviceCode: flow.deviceCode,
    clientId,
    interval: flow.interval,
    expiresAt,
    createdAt: new Date(),
  });

  const verification = new URLCtor(flow.verificationUri);
  verification.searchParams.set('user_code', flow.userCode);
  return {
    id,
    userCode: flow.userCode,
    verificationUri: flow.verificationUri,
    verificationUriComplete: verification.toString(),
    expiresAt: expiresAt.toISOString(),
    interval: flow.interval,
  };
}

/**
 * Poll a pending GitHub sign-in. The UI calls this until the status stops
 * being `pending`; a `connected` result includes the saved account.
 * @param {Object} options
 * @param {string} options.id - Sign-in id from `startGitHubSignIn`.
 * @returns {Promise<{status: string, account?: Object, interval?: number, error?: string}>}
 */
export async function pollGitHubSignIn({ id } = {}) {
  if (!id) throw new Error('A sign-in id is required.');
  const db = await getDataDb();
  const pending = await db
    .collection('ingest_oauth_states')
    .findOne({ _id: String(id), kind: 'github-device' });

  if (!pending) {
    const error = new Error('This GitHub sign-in expired. Start it again.');
    error.code = 'SIGN_IN_EXPIRED';
    throw error;
  }
  if (pending.expiresAt && new Date(pending.expiresAt).getTime() < Date.now()) {
    await db.collection('ingest_oauth_states').deleteOne({ _id: pending._id });
    const error = new Error('This GitHub sign-in expired. Start it again.');
    error.code = 'SIGN_IN_EXPIRED';
    throw error;
  }

  const result = await pollDeviceFlow({ clientId: pending.clientId, deviceCode: pending.deviceCode });
  if (result.status === 'connected') {
    await db.collection('ingest_oauth_states').deleteOne({ _id: pending._id });
    const account = await storeGitHubCredential(db, {
      token: result.token,
      kind: 'oauth',
      scopes: result.scopes,
    });
    return { status: 'connected', account };
  }
  if (result.status === 'slow_down') {
    const interval = result.interval ?? (Number(pending.interval) || 5) + 5;
    await db.collection('ingest_oauth_states').updateOne({ _id: pending._id }, { $set: { interval } });
    return { status: 'slow_down', interval };
  }
  if (result.status === 'expired' || result.status === 'denied' || result.status === 'failed') {
    await db.collection('ingest_oauth_states').deleteOne({ _id: pending._id });
    return {
      status: result.status,
      error:
        result.error ??
        (result.status === 'denied'
          ? 'The GitHub sign-in was cancelled.'
          : 'This GitHub sign-in expired. Start it again.'),
    };
  }
  return { status: 'pending' };
}

/**
 * Re-check the stored GitHub token and refresh the account identity.
 * @returns {Promise<Object>} Saved account document.
 */
export async function verifyGitHubConnection() {
  const db = await getDataDb();
  const token = await secretValue(db, 'github_token');
  if (!token) {
    const error = new Error('No GitHub token is stored. Connect an account first.');
    error.code = 'NEEDS_REAUTH';
    throw error;
  }
  const api = new GitHubAPI(token);
  try {
    const identity = await githubIdentity(api);
    return saveAccount('github', {
      status: 'connected',
      identity: identity.login,
      detail: identity.name ? `${identity.name} (@${identity.login})` : `@${identity.login}`,
      scopes: identity.scopes,
      lastError: null,
    });
  } catch (error) {
    const needsAuth = error?.status === 401 || /bad credentials|unauthorized/i.test(error?.message ?? '');
    await saveAccount('github', {
      status: needsAuth ? 'needs_reauth' : 'error',
      detail: needsAuth ? 'GitHub rejected the saved token.' : 'GitHub verification failed.',
      lastError: error?.message ?? 'GitHub verification failed.',
    });
    const wrapped = new Error(
      needsAuth
        ? 'GitHub rejected the saved token. Reconnect the account.'
        : `GitHub verification failed: ${error?.message ?? 'request failed'}`,
    );
    if (needsAuth) wrapped.code = 'NEEDS_REAUTH';
    throw wrapped;
  }
}

/** Remove the saved GitHub token (indexed repositories are kept). */
export async function disconnectGitHub() {
  const db = await getDataDb();
  await db.collection('secrets').deleteOne({ _id: 'github_token' });
  await removeAccount('github');
  return { provider: 'github', status: 'not_connected' };
}

/** Spawn a detached one-shot run for a source. */
function spawnOnce(source) {
  const env = {
    MONGODB_URI: mongoUri(),
    MONGODB_DB: DB_NAME,
  };
  let script;
  let args;
  if (source.provider === 'google') {
    script = GOOGLE_RUNNER;
    args = [script];
    env.INGEST_ONCE = '1';
    env.GOOGLE_ONLY = source.id;
    env.SLEEP_MS = '0';
  } else if (source.provider === 'github') {
    script = GITHUB_RUNNER;
    args = [script];
    env.GITHUB_ONCE = '1';
    env.GITHUB_MODE = source.id === 'github.discover' ? 'discover' : 'fetch';
    env.SLEEP_MS = '0';
  } else {
    throw new Error('This pipeline does not support a manual run yet.');
  }
  const logDir = join(tmpdir(), 'orbit-ingest');
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, `${source.id.replace(/[^a-zA-Z0-9._-]/g, '_')}.log`);
  const logFd = openSync(logPath, 'a');
  const child = spawn(process.execPath, args, {
    cwd: fileURLToPath(new URLCtor('../../ingest/', import.meta.url)),
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env,
  });
  closeSync(logFd);
  child.on('exit', code => {
    if (code !== 0) {
      recordStatus(source.id, {
        state: 'error',
        error: `The runner exited with code ${code}. See ${logPath}.`,
      }).catch(() => undefined);
    }
  });
  child.unref();
  return { logPath };
}

/**
 * Trigger one source now.
 * @param {string} id
 * @returns {Promise<Object>}
 */
export async function runIngestion(id) {
  const source = getSource(id);
  if (!source) throw new Error('Unknown ingestion source');
  if (!source.runnable) throw new Error('This pipeline cannot be started from the app.');
  spawnOnce(source);
  await recordStatus(id, { state: 'running', note: 'Started from Accounts' });
  return { id, started: true };
}

/**
 * Group sources by provider for the UI.
 * @returns {Object}
 */
export function ingestionCatalog() {
  return {
    providers: PROVIDERS.map((provider) => ({
      ...provider,
      sources: sourcesFor(provider.id).map((source) => source.id),
    })),
    sources: SOURCES,
  };
}
