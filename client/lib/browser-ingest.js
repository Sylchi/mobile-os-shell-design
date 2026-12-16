/**
 * Browser-owned Accounts/ingestion state for the static shell.
 *
 * The pipeline catalog is shared with the Node runners
 * (`client/lib/ingest-registry.js`) and with the IndexedDB-backed service
 * manager (`service-manager.js`). Runtime state lives in IndexedDB:
 *
 *   - `services`         managed service definitions, desired state, cursors,
 *                        stats, errors and worker status
 *   - `ingest_accounts`  provider account metadata (never secrets)
 *   - `secrets`          GitHub token / OAuth client id (like the Node vault)
 *   - `ingest_oauth_states` pending GitHub device-flow sign-ins
 *   - `ingest_sources`   legacy per-source flags, migrated into `services`
 *
 * Counts are computed directly from the browser-local collections so the
 * Accounts screen reflects what this device actually holds. GitHub token /
 * device-flow operations talk to github.com directly from the page; pipeline
 * runs go through the service manager, which owns long-lived browser workers
 * and records logs into the unified append-only event log.
 */
import { STORES, dbDelete, dbGetAll, dbPut, mutate } from './browser-db.js';
import {
  GITHUB_OAUTH_SCOPES,
  PROVIDERS,
  SOURCES,
  getSource,
  sourcesFor,
} from './ingest-registry.js';
import {
  ensureServiceManager,
  listServices,
  serviceIdForSource,
  setServiceEnabled,
  triggerService,
} from './service-manager.js';
const TOKEN_URL = 'https://github.com/settings/tokens/new?description=Orbit%20Shell&scopes=repo%2Cread%3Auser';
const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_API = 'https://api.github.com';

const SERVICE_COLLECTIONS = {
  gmail: 'messages',
  contacts: 'contacts',
  calendar: 'calendar',
  drive: 'files',
  photos: 'photos',
  notes: 'notes',
};

const COLLECTION_ALIASES = {
  google_items: null, // resolved by service below
  document: 'docs',
  entity: 'entities',
  event: 'calendar',
  facebook_messages: 'messages',
  facebook_threads: 'threads',
};

function fail(message, status = 400, code = undefined) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  throw error;
}

const docKey = (collection, id) => `${collection}/${id}`;

async function listCollection(collection) {
  const rows = await dbGetAll(STORES.documents);
  return rows.filter(row => row.collection === collection).map(row => row.doc);
}

async function getDoc(collection, id) {
  const rows = await dbGetAll(STORES.documents);
  const row = rows.find(item => item.collection === collection && String(item.id) === String(id));
  return row ? row.doc : null;
}

async function putDoc(collection, id, doc) {
  const record = { ...doc, id: String(id) };
  await dbPut(STORES.documents, {
    key: docKey(collection, id),
    collection,
    id: String(id),
    doc: record,
  });
  return record;
}

async function deleteDoc(collection, id) {
  await dbDelete(STORES.documents, docKey(collection, id));
}

function normalizeGitHubToken(value) {
  const token = String(value ?? '').trim();
  if (!token) fail('A GitHub token is required.', 400);
  if (!/^(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,})$/.test(token)) {
    fail('That does not look like a GitHub token.', 400);
  }
  return token;
}

async function githubRequest(token, path, options = {}) {
  let response;
  try {
    response = await fetch(`${GITHUB_API}${path}`, {
      ...options,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        ...(options.headers ?? {}),
      },
    });
  } catch (error) {
    fail(`GitHub could not be reached: ${error?.message ?? error}`, 502);
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data?.message || `GitHub request failed (${response.status})`;
    fail(message, response.status === 401 ? 401 : 400, response.status === 401 ? 'NEEDS_REAUTH' : undefined);
  }
  return { data, response };
}

async function storeGitHubCredential({ token, kind = 'pat', scopes = null }) {
  const safeToken = normalizeGitHubToken(token);
  const { data, response } = await githubRequest(safeToken, '/user');
  const login = String(data?.login ?? '').trim();
  if (!login) fail('GitHub did not return an account identity.', 400);
  const granted =
    scopes ??
    (response.headers.get('x-oauth-scopes')
      ? response.headers.get('x-oauth-scopes').split(',').map(item => item.trim()).filter(Boolean)
      : GITHUB_OAUTH_SCOPES);
  const now = new Date().toISOString();
  await mutate('ingest', async () => {
    await putDoc('secrets', 'github_token', {
      id: 'github_token',
      title: 'GitHub token',
      domain: 'github.com',
      username: login,
      value: safeToken,
      secret: safeToken,
      type: 'token',
      meta: { scopes: granted, kind, nonExpiring: kind === 'oauth' },
      createdAt: (await getDoc('secrets', 'github_token'))?.createdAt ?? now,
      updatedAt: now,
    });
    await putDoc('ingest_accounts', 'github', {
      id: 'github',
      provider: 'github',
      status: 'connected',
      identity: login,
      detail: data?.name ? `${data.name} (@${login})` : `@${login}`,
      scopes: granted,
      lastError: null,
      connectedAt: (await getDoc('ingest_accounts', 'github'))?.connectedAt ?? now,
      verifiedAt: now,
      updatedAt: now,
    });
  });
  return getDoc('ingest_accounts', 'github');
}

async function getGitHubToken() {
  const row = await getDoc('secrets', 'github_token');
  return row?.value ?? row?.secret ?? null;
}

async function githubClientId() {
  const row = await getDoc('secrets', 'github_oauth_client');
  const value = row?.value;
  const id = typeof value === 'string' ? value : value?.client_id;
  return id ? String(id) : '';
}

async function formPost(url, fields, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = Object.fromEntries(new URLSearchParams(text));
    }
    return { response, data };
  } catch (error) {
    fail(`GitHub sign-in could not be reached: ${error?.message ?? error}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

function sourceCollection(spec) {
  const name = String(spec?.collection ?? '');
  if (name === 'google_items') {
    return SERVICE_COLLECTIONS[spec?.filter?.service] ?? 'google_items';
  }
  return COLLECTION_ALIASES[name] ?? name;
}

async function collectionCounts() {
  const rows = await dbGetAll(STORES.documents);
  const counts = new Map();
  for (const row of rows) {
    const collection = String(row.collection ?? '');
    counts.set(collection, (counts.get(collection) ?? 0) + 1);
  }
  return counts;
}

function countSpec(counts, spec) {
  const collection = sourceCollection(spec);
  return counts.get(collection) ?? 0;
}

function countSource(counts, source) {
  return (source.counts ?? []).reduce((total, spec) => total + countSpec(counts, spec), 0);
}

function sourceState(source, enabled, status, count, provider, providerFailed) {
  if (!enabled) return 'paused';
  if (status?.state === 'error') return 'error';
  if (status?.state === 'running') return 'running';
  if (status?.lastSuccessAt) return 'ok';
  if (providerFailed || (source.auth && !['connected', 'ready'].includes(provider.status))) return 'blocked';
  if (count > 0) return 'indexed';
  return 'idle';
}

async function providerState(provider, account, count, error) {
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
    count,
  };
  if (provider.id === 'google') {
    const tokens = await getDoc('secrets', 'google_tokens');
    const hasTokens = Boolean(tokens?.value ?? tokens?.refresh_token);
    const rejected = account?.status === 'needs_reauth';
    return {
      ...base,
      status: rejected ? 'needs_reauth' : hasTokens ? 'connected' : 'not_connected',
      identity: account?.identity ?? (hasTokens ? 'Saved Google authorization' : null),
      lastError: rejected ? error ?? account?.lastError ?? null : account?.lastError ?? null,
      detail: rejected
        ? 'Google rejected the saved authorization. Reconnect to resume sync.'
        : provider.detail,
    };
  }
  if (provider.id === 'github') {
    const hasToken = Boolean(await getGitHubToken());
    const rejected = account?.status === 'needs_reauth';
    const clientId = await githubClientId();
    return {
      ...base,
      status: rejected ? 'needs_reauth' : hasToken ? 'connected' : 'not_connected',
      identity: hasToken ? account?.identity ?? 'Saved GitHub token' : null,
      lastError: rejected ? error ?? account?.lastError ?? 'GitHub rejected the saved token.' : account?.lastError ?? null,
      detail: rejected ? 'GitHub rejected the saved token. Reconnect to resume sync.' : provider.detail,
      signIn: {
        available: true,
        appReady: Boolean(clientId),
        scopes: GITHUB_OAUTH_SCOPES,
        tokenUrl: TOKEN_URL,
      },
    };
  }
  if (provider.id === 'facebook') {
    return {
      ...base,
      status: count > 0 ? 'ready' : 'not_connected',
      detail: count > 0 ? 'Archive already stored locally.' : 'No archive imported yet.',
    };
  }
  return {
    ...base,
    status: count > 0 ? 'ready' : 'idle',
  };
}

function statusFromService(service) {
  if (!service) return {};
  let state = 'idle';
  if (service.status === 'error' || service.phase === 'error') state = 'error';
  else if (service.status === 'starting' || (service.status === 'running' && service.phase === 'running')) {
    state = 'running';
  } else if (service.desired !== 'running' && service.status === 'stopped') state = 'paused';
  else if (service.lastSuccessAt) state = 'ok';
  return {
    state,
    lastRunAt: service.lastRunAt ?? null,
    lastAttemptAt: service.lastAttemptAt ?? null,
    lastSuccessAt: service.lastSuccessAt ?? null,
    lastError: service.lastError ?? null,
    lastErrorAt: service.lastErrorAt ?? null,
    note: service.note ?? null,
    stats: service.stats ?? null,
    lastHeartbeatAt: service.lastHeartbeatAt ?? null,
    nextRunAt: service.nextRunAt ?? null,
    runCount: service.runCount ?? 0,
    errorCount: service.errorCount ?? 0,
    restartCount: service.restartCount ?? 0,
    phase: service.phase ?? 'idle',
    alive: Boolean(service.alive),
  };
}

/** Full ingestion snapshot for the Accounts app. */
export async function getIngestion() {
  await ensureServiceManager();
  const [accounts, services, counts] = await Promise.all([
    listCollection('ingest_accounts'),
    listServices(),
    collectionCounts(),
  ]);
  const accountMap = Object.fromEntries(accounts.map(row => [row.provider ?? row.id, row]));
  const serviceMap = Object.fromEntries(services.map(row => [row.sourceId, row]));

  const sourceCounts = Object.fromEntries(SOURCES.map(source => [source.id, countSource(counts, source)]));
  const providerCounts = {};
  for (const source of SOURCES) {
    providerCounts[source.provider] = (providerCounts[source.provider] ?? 0) + (sourceCounts[source.id] ?? 0);
  }

  const providerErrors = {};
  for (const provider of PROVIDERS) {
    let newest = null;
    for (const source of sourcesFor(provider.id)) {
      const service = serviceMap[source.id];
      if (!service || (service.status !== 'error' && service.phase !== 'error') || !service.lastErrorAt) continue;
      if (!newest || String(service.lastErrorAt) > String(newest.at)) {
        newest = { at: service.lastErrorAt, error: service.lastError };
      }
    }
    providerErrors[provider.id] = newest?.error ?? null;
  }

  const providers = [];
  for (const provider of PROVIDERS) {
    providers.push(
      await providerState(provider, accountMap[provider.id] ?? null, providerCounts[provider.id] ?? 0, providerErrors[provider.id]),
    );
  }
  const providerMap = Object.fromEntries(providers.map(provider => [provider.id, provider]));

  const localPhotos = (await listCollection('photos')).filter(row => row.hasLocal).length;
  const sources = SOURCES.map(source => {
    const service = serviceMap[source.id] ?? null;
    const status = statusFromService(service);
    const isOn = service ? service.desired === 'running' : source.defaultEnabled !== false;
    const count = sourceCounts[source.id] ?? 0;
    const provider = providerMap[source.provider] ?? { status: 'idle' };
    return {
      id: source.id,
      provider: source.provider,
      providerLabel: provider.label,
      label: source.label,
      detail: source.detail,
      kind: source.kind,
      runner: source.runner,
      runnable: source.runnable,
      serviceId: service?.id ?? serviceIdForSource(source.id),
      enabled: isOn,
      count,
      status: sourceState(source, isOn, status, count, provider, Boolean(providerErrors[source.provider])),
      lastRunAt: status.lastRunAt ?? null,
      lastSuccessAt: status.lastSuccessAt ?? null,
      lastError: status.lastError ?? null,
      lastErrorAt: status.lastErrorAt ?? null,
      note: status.note ?? null,
      stats: status.stats ?? null,
      phase: status.phase ?? 'idle',
      alive: Boolean(status.alive),
      intervalMs: service?.intervalMs ?? null,
      runCount: status.runCount ?? 0,
      errorCount: status.errorCount ?? 0,
      restartCount: status.restartCount ?? 0,
      nextRunAt: status.nextRunAt ?? null,
      ...(source.id === 'google.photos' ? { localCount: localPhotos } : {}),
    };
  }).sort((a, b) => (getSource(a.id)?.order ?? 0) - (getSource(b.id)?.order ?? 0));

  const errors = sources.filter(source => source.status === 'error').length;
  const active = sources.filter(source => source.enabled).length;
  const items = sources.reduce((total, source) => total + source.count, 0);

  return {
    providers,
    sources,
    summary: {
      providers: providers.length,
      connected: providers.filter(provider => ['connected', 'ready'].includes(provider.status)).length,
      sources: sources.length,
      active,
      errors,
      items,
    },
    updatedAt: new Date().toISOString(),
  };
}

export function ingestionCatalog() {
  return {
    providers: PROVIDERS.map(provider => ({
      ...provider,
      sources: sourcesFor(provider.id).map(source => source.id),
    })),
    sources: SOURCES,
  };
}

export async function setIngestionEnabled(id, enabled) {
  const source = getSource(id);
  if (!source) fail('Unknown ingestion source', 400);
  if (typeof enabled !== 'boolean') fail('A boolean `enabled` field is required', 400);
  await setServiceEnabled(serviceIdForSource(id), enabled);
  return getIngestion();
}

export async function runIngestion(id) {
  const source = getSource(id);
  if (!source) fail('Unknown ingestion source', 400);
  if (!source.runnable) fail('This pipeline cannot be started from the app.', 400);
  const result = await triggerService(serviceIdForSource(source.id), { reason: 'accounts run' });
  if (!result.started) {
    fail(result.error || 'The ingestion worker could not start.', 503, 'SERVICE_START_FAILED');
  }
  return {
    id: source.id,
    started: true,
    queued: false,
    serviceId: result.serviceId,
    oneShot: Boolean(result.oneShot),
    triggered: Boolean(result.triggered),
  };
}

/* ---------------------------------------------------------- accounts */

export async function connectGitHub({ token } = {}) {
  const account = await storeGitHubCredential({ token, kind: 'pat' });
  return { account };
}

export async function verifyGitHubConnection() {
  const token = await getGitHubToken();
  if (!token) {
    fail('No GitHub token is stored. Connect an account first.', 400, 'NEEDS_REAUTH');
  }
  try {
    const { data, response } = await githubRequest(token, '/user');
    const login = String(data?.login ?? '').trim();
    const scopes = response.headers.get('x-oauth-scopes')
      ? response.headers.get('x-oauth-scopes').split(',').map(item => item.trim()).filter(Boolean)
      : undefined;
    const previous = (await getDoc('ingest_accounts', 'github')) ?? {};
    const account = await putDoc('ingest_accounts', 'github', {
      ...previous,
      id: 'github',
      provider: 'github',
      status: 'connected',
      identity: login || previous.identity || null,
      detail: data?.name ? `${data.name} (@${login})` : `@${login}`,
      ...(scopes ? { scopes } : {}),
      lastError: null,
      verifiedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return account;
  } catch (error) {
    if (error?.code === 'NEEDS_REAUTH' || error?.status === 401) {
      const previous = (await getDoc('ingest_accounts', 'github')) ?? {};
      await putDoc('ingest_accounts', 'github', {
        ...previous,
        id: 'github',
        provider: 'github',
        status: 'needs_reauth',
        detail: 'GitHub rejected the saved token.',
        lastError: error.message,
        updatedAt: new Date().toISOString(),
      });
      fail('GitHub rejected the saved token. Reconnect the account.', 401, 'NEEDS_REAUTH');
    }
    throw error;
  }
}

export async function disconnectGitHub() {
  await mutate('ingest', async () => {
    await deleteDoc('secrets', 'github_token');
    await deleteDoc('ingest_accounts', 'github');
  });
  return { provider: 'github', status: 'not_connected' };
}

export async function saveGitHubOAuthClient({ clientId } = {}) {
  const value = String(clientId ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{10,96}$/.test(value)) {
    fail('That does not look like a GitHub OAuth app client id.', 400);
  }
  const now = new Date().toISOString();
  await mutate('ingest', async () => {
    const previous = await getDoc('secrets', 'github_oauth_client');
    await putDoc('secrets', 'github_oauth_client', {
      id: 'github_oauth_client',
      title: 'GitHub OAuth client',
      domain: 'github.com',
      type: 'oauth-client',
      value: { client_id: value },
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    });
  });
  return { configured: true, clientId: value };
}

/** Start GitHub's OAuth device flow from the page. */
export async function startGitHubSignIn() {
  const clientId = await githubClientId();
  if (!clientId) {
    fail('GitHub sign-in needs a one-time OAuth app client id.', 400, 'NO_OAUTH_CLIENT');
  }
  const { data } = await formPost(DEVICE_CODE_URL, {
    client_id: clientId,
    scope: GITHUB_OAUTH_SCOPES.join(' '),
  });
  if (!data?.device_code || !data?.user_code) {
    const error = data?.error_description || data?.error || 'GitHub did not start a device flow.';
    fail(error, 400, 'GITHUB_SIGNIN_FAILED');
  }
  const now = Date.now();
  const expiresAt = new Date(now + (Number(data.expires_in) || 900) * 1000);
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `gh-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  await putDoc('ingest_oauth_states', id, {
    id,
    kind: 'github-device',
    deviceCode: data.device_code,
    clientId,
    interval: Number(data.interval) || 5,
    expiresAt: expiresAt.toISOString(),
    createdAt: new Date(now).toISOString(),
  });
  let verificationUriComplete = data.verification_uri;
  try {
    const verification = new URL(data.verification_uri);
    verification.searchParams.set('user_code', data.user_code);
    verificationUriComplete = verification.toString();
  } catch {
    // Keep the plain verification URI.
  }
  return {
    id,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete,
    expiresAt: expiresAt.toISOString(),
    interval: Number(data.interval) || 5,
  };
}

export async function pollGitHubSignIn({ id } = {}) {
  if (!id) fail('A sign-in id is required.', 400);
  const pending = await getDoc('ingest_oauth_states', String(id));
  if (!pending || pending.kind !== 'github-device') {
    fail('This GitHub sign-in expired. Start it again.', 400, 'SIGN_IN_EXPIRED');
  }
  if (pending.expiresAt && new Date(pending.expiresAt).getTime() < Date.now()) {
    await deleteDoc('ingest_oauth_states', String(id));
    fail('This GitHub sign-in expired. Start it again.', 400, 'SIGN_IN_EXPIRED');
  }
  const { data } = await formPost(ACCESS_TOKEN_URL, {
    client_id: pending.clientId,
    device_code: pending.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  if (data?.access_token) {
    await deleteDoc('ingest_oauth_states', String(id));
    const scopeList = typeof data.scope === 'string'
      ? data.scope.split(/[,\s]+/).filter(Boolean)
      : null;
    const account = await storeGitHubCredential({ token: data.access_token, kind: 'oauth', scopes: scopeList }).catch(
      error => {
        fail(error?.message ?? 'GitHub token could not be stored.', error?.status ?? 400, error?.code);
      },
    );
    return { status: 'connected', account };
  }
  if (data?.error === 'authorization_pending') return { status: 'pending' };
  if (data?.error === 'slow_down') {
    const interval = (Number(pending.interval) || 5) + 5;
    await putDoc('ingest_oauth_states', String(id), { ...pending, interval });
    return { status: 'slow_down', interval };
  }
  if (data?.error === 'expired_token' || data?.error === 'access_denied') {
    await deleteDoc('ingest_oauth_states', String(id));
    return {
      status: data.error === 'access_denied' ? 'denied' : 'expired',
      error: data.error === 'access_denied' ? 'The GitHub sign-in was cancelled.' : 'This GitHub sign-in expired. Start it again.',
    };
  }
  await deleteDoc('ingest_oauth_states', String(id));
  return {
    status: 'failed',
    error: data?.error_description || data?.error || 'GitHub sign-in did not complete.',
  };
}

/* ------------------------------------------------------------- Google */

export async function startGoogleConnect() {
  fail(
    'Google OAuth needs a configured client id and a host callback in this build. Use the Node bridge for Google sync.',
    400,
    'NO_OAUTH_CLIENT',
  );
}

export async function completeGoogleConnect() {
  fail('Google OAuth callbacks are handled by the Node bridge.', 400, 'NO_OAUTH_CLIENT');
}

export async function verifyGoogleConnection() {
  const tokens = await getDoc('secrets', 'google_tokens');
  if (!tokens?.value && !tokens?.refresh_token) {
    fail('No Google authorization is stored. Connect an account first.', 401, 'NEEDS_REAUTH');
  }
  const previous = (await getDoc('ingest_accounts', 'google')) ?? {};
  return {
    ...previous,
    id: 'google',
    provider: 'google',
    status: 'connected',
    identity: previous.identity ?? 'Saved Google authorization',
  };
}

export async function disconnectGoogle() {
  await mutate('ingest', async () => {
    await deleteDoc('secrets', 'google_tokens');
    await deleteDoc('ingest_accounts', 'google');
  });
  return { provider: 'google', status: 'not_connected' };
}
