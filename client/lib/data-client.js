/**
 * Browser-side calls for the personal data bridge. Nothing here touches the
 * Mongo driver; the server exposes small JSON endpoints over the local bridge.
 */
import { apiDelete, apiGet, apiPost, apiPut, queryString } from './api-client.js';
import { cachedGet } from './read-cache.js';

const statePath = key => `/api/state/${encodeURIComponent(key)}`;
const qs = queryString;

/** Full record, including the server timestamp used to settle the mirror. */
export const getOsStateRecord = key =>
  apiGet(statePath(key)).then(data => ({
    key: data?.key ?? key,
    value: data?.value ?? null,
    updatedAt: data?.updatedAt ?? null,
  }));
export const getOsState = key => getOsStateRecord(key).then(record => record.value);
export const putOsState = (key, value) => apiPut(statePath(key), { value }).then(data => data ?? null);
export const saveOsState = (key, value) => putOsState(key, value).then(data => data?.value);

const page = (data, key) => ({
  items: data?.[key] ?? [],
  total: Number(data?.total ?? 0),
  hasMore: Boolean(data?.hasMore),
  nextCursor: data?.nextCursor ?? '',
});

/** Page objects carry `stale` so the list footer can say "offline copy". */
const cachedPage = async (path, key) => {
  const { data, fromCache, cachedAt } = await cachedGet(path);
  return { ...page(data, key), stale: fromCache, cachedAt };
};

export const getInboxPage = ({ channel = '', q = '', limit = 80, cursor = '', sort = '', unread = false } = {}) =>
  cachedPage(`/api/inbox${qs({ channel, q, limit, cursor, sort, unread: unread ? 1 : '' })}`, 'threads');
export const getInbox = ({ channel = '', q = '', limit = 60, cursor = '', sort = '', unread = false } = {}) =>
  getInboxPage({ channel, q, limit, cursor, sort, unread }).then(data => data.items);
export const getThread = (id, { limit = 200, cursor = '' } = {}) =>
  cachedGet(`/api/inbox/${encodeURIComponent(id)}${qs({ limit, cursor })}`).then(({ data, fromCache, cachedAt }) => {
    const thread = data?.thread ?? null;
    return thread ? { ...thread, stale: fromCache, cachedAt } : null;
  });
export const sendThreadMessage = (id, body) =>
  apiPost(`/api/inbox/${encodeURIComponent(id)}/send`, body).then(data => data?.message ?? null);
export const markThreadRead = id =>
  apiPost(`/api/inbox/${encodeURIComponent(id)}/read`).catch(() => null);

export const getContactsPage = ({ q = '', limit = 200, cursor = '', sort = '', filter = '' } = {}) =>
  cachedPage(`/api/contacts${qs({ q, limit, cursor, sort, filter })}`, 'contacts');
export const getContacts = ({ q = '', limit = 400, cursor = '', sort = '', filter = '' } = {}) =>
  getContactsPage({ q, limit, cursor, sort, filter }).then(data => data.items);

/* ------------------------------------------------- entities & endpoints */

const entityPath = id => `/api/entities/${encodeURIComponent(id)}`;

export const getEntities = () => apiGet('/api/entities').then(data => data?.entities ?? []);
export const getEntity = id => apiGet(entityPath(id)).then(data => data?.entity ?? null);
export const getEntityByEndpoint = endpointId =>
  apiGet(`/api/entities/by-endpoint/${encodeURIComponent(endpointId)}`).then(data => data?.entity ?? null);
export const createEntity = ({ name, contactId = null, kind = '' } = {}) =>
  apiPost('/api/entities', { name, contactId, kind }).then(data => data?.entity ?? null);
export const addEntityEndpoint = (id, card) =>
  apiPost(`${entityPath(id)}/endpoints`, { card }).then(data => data?.entity ?? null);
export const removeEntityEndpoint = (id, endpointId) =>
  apiDelete(`${entityPath(id)}/endpoints/${encodeURIComponent(endpointId)}`).then(data => data?.entity ?? null);
export const getEntityMessages = (id, { limit = 200 } = {}) =>
  apiGet(`${entityPath(id)}/messages${qs({ limit })}`).then(data => data?.messages ?? []);
export const createEntityMessage = (id, body) =>
  apiPost(`${entityPath(id)}/messages`, body).then(data => data?.message ?? null);
export const updateEntityMessage = (id, msgId, body) =>
  apiPost(`${entityPath(id)}/messages/${encodeURIComponent(msgId)}/status`, body).then(data => data?.message ?? null);
export const postEntityReceipt = ({ signal, fromEndpointId, msgId }) =>
  apiPost('/api/entities/receipt', { signal, fromEndpointId, msgId });
export const getCalendarPage = ({ from = '', to = '', limit = 500, cursor = '' } = {}) =>
  cachedPage(`/api/calendar${qs({ from, to, limit, cursor })}`, 'events');
export const getCalendar = ({ from = '', to = '', limit = 500, cursor = '' } = {}) =>
  getCalendarPage({ from, to, limit, cursor }).then(data => data.items);
export const getPhotosPage = ({ q = '', limit = 120, cursor = '', favorites = false, filter = '', sort = '' } = {}) =>
  cachedPage(`/api/photos${qs({ q, limit, cursor, favorites: favorites ? 1 : '', filter, sort })}`, 'photos');
export const getPhotos = ({ q = '', limit = 80, cursor = '', favorites = false, filter = '', sort = '' } = {}) =>
  getPhotosPage({ q, limit, cursor, favorites, filter, sort }).then(data => data.items);
export const getFilesPage = ({ q = '', limit = 120, cursor = '', filter = '', sort = '' } = {}) =>
  cachedPage(`/api/files${qs({ q, limit, cursor, filter, sort })}`, 'files');
export const getFiles = ({ q = '', limit = 80, cursor = '', filter = '', sort = '' } = {}) =>
  getFilesPage({ q, limit, cursor, filter, sort }).then(data => data.items);
export const searchLibrary = q =>
  cachedGet(`/api/library/search${qs({ q })}`).then(({ data, fromCache, cachedAt }) => {
    const results = data?.results ?? [];
    return Object.assign(results, { stale: fromCache, cachedAt });
  });
export const getWikiArticle = title =>
  cachedGet(`/api/knowledge/wiki${qs({ title })}`).then(({ data, fromCache, cachedAt }) => {
    const article = data?.article ?? null;
    return article ? { ...article, stale: fromCache, cachedAt } : null;
  });
export const getDoc = id =>
  cachedGet(`/api/knowledge/doc/${encodeURIComponent(id)}`).then(({ data, fromCache, cachedAt }) => {
    const doc = data?.doc ?? null;
    return doc ? { ...doc, stale: fromCache, cachedAt } : null;
  });
export const getVaultPage = ({ q = '', limit = 200, cursor = '', filter = '', sort = '' } = {}) =>
  apiGet(`/api/vault${qs({ q, limit, cursor, filter, sort })}`).then(data => page(data, 'secrets'));
export const getVault = ({ q = '', limit = 500, cursor = '', filter = '', sort = '' } = {}) =>
  getVaultPage({ q, limit, cursor, filter, sort }).then(data => data.items);
export const revealSecret = id =>
  apiPost(`/api/vault/${encodeURIComponent(id)}/reveal`).then(data => data?.secret ?? null);
export const getNotifications = ({ limit = 12 } = {}) =>
  cachedGet(`/api/notifications${qs({ limit })}`).then(({ data }) => data?.notifications ?? []);
export const getStats = () => cachedGet('/api/stats').then(({ data }) => data?.stats ?? null);
export const getDashboard = () => cachedGet('/api/dashboard').then(({ data }) => data?.dashboard ?? null);
export const askAssistant = question => apiPost('/api/assistant', { question });

/* -------------------------------------------------------------------- network */

export const getNetworkStatus = ({ refresh = false } = {}) =>
  apiGet(`/api/network/status${refresh ? '?refresh=1' : ''}`);

/* --------------------------------------------------------------------- camera */

export const saveCameraCapture = capture =>
  apiPost('/api/camera/captures', capture).then(data => data?.photo ?? null);

/* ------------------------------------------------------------------ ingestion */

export const getIngestion = () => apiGet('/api/ingest');
export const getIngestionCatalog = () => apiGet('/api/ingest/catalog');
export const setIngestionEnabled = (id, enabled) =>
  apiPost(`/api/ingest/sources/${encodeURIComponent(id)}/enabled`, { enabled });
export const runIngestion = id =>
  apiPost(`/api/ingest/sources/${encodeURIComponent(id)}/run`);
export const startGoogleConnect = origin =>
  apiPost('/api/ingest/accounts/google/connect', { origin });
export const verifyGoogleConnect = () =>
  apiPost('/api/ingest/accounts/google/verify');
export const disconnectGoogle = () =>
  apiPost('/api/ingest/accounts/google/disconnect');
export const connectGitHub = token =>
  apiPost('/api/ingest/accounts/github/connect', { token });
export const verifyGitHubConnect = () =>
  apiPost('/api/ingest/accounts/github/verify');
export const disconnectGitHub = () =>
  apiPost('/api/ingest/accounts/github/disconnect');
export const startGitHubSignIn = () =>
  apiPost('/api/ingest/accounts/github/device');
export const pollGitHubSignIn = id =>
  apiPost('/api/ingest/accounts/github/device/poll', { id });
export const saveGitHubOAuthClient = clientId =>
  apiPost('/api/ingest/accounts/github/oauth', { clientId });

/* ------------------------------------------------------------------ services */

const servicePath = id => `/api/services/${encodeURIComponent(id)}`;

export const getServices = () => apiGet('/api/services');
export const getService = id => apiGet(servicePath(id)).then(data => data?.service ?? null);
export const startService = id => apiPost(`${servicePath(id)}/start`).then(data => data?.service ?? null);
export const stopService = id => apiPost(`${servicePath(id)}/stop`).then(data => data?.service ?? null);
export const restartService = id => apiPost(`${servicePath(id)}/restart`).then(data => data?.service ?? null);
export const triggerService = id => apiPost(`${servicePath(id)}/trigger`);
export const setServiceEnabled = (id, enabled) =>
  apiPost(`${servicePath(id)}/enabled`, { enabled }).then(data => data?.service ?? null);
export const setServiceInterval = (id, intervalMs) =>
  apiPost(`${servicePath(id)}/interval`, { intervalMs }).then(data => data?.service ?? null);
export const updateServiceConfig = (id, config) =>
  apiPost(`${servicePath(id)}/config`, { config }).then(data => data?.service ?? null);
export const getServiceLogs = (id, { limit = 120, level = '' } = {}) =>
  apiGet(`${servicePath(id)}/logs${qs({ limit, level })}`).then(data => data?.logs ?? []);
export const clearServiceLogs = id => apiDelete(`${servicePath(id)}/logs`);
