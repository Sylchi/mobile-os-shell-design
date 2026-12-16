import { apiDelete, apiGet, apiPost, apiPut, queryString } from './api-client.js';

export async function fetchSystemInfo() {
  try {
    return await apiGet('/api/system');
  } catch {
    return null;
  }
}

export async function setBrightnessPercent(percent) {
  try {
    const data = await apiPost('/api/system/brightness', { percent });
    return { ok: true, backlight: data.backlight };
  } catch (error) {
    return {
      ok: false,
      error: error?.message || 'Brightness could not be updated',
      requiresRoot: error?.code === 'PERMISSION',
    };
  }
}

/**
 * Hardware seen by orbitd: TPM, security keys, fingerprint readers, serial
 * modules and the `/dev` nodes the override mounted.
 * @param {{refresh?: boolean}} [options]
 */
export async function fetchHardware({ refresh = false } = {}) {
  return apiGet(`/api/system/hardware${queryString({ refresh: refresh ? 1 : '' })}`);
}

export const getDockerStatus = () => apiGet('/api/docker/status');
export const getContainers = ({ all = true } = {}) =>
  apiGet(`/api/docker/containers${queryString({ all: all ? 1 : 0 })}`).then((data) => data?.containers ?? []);
export const getImages = () => apiGet('/api/docker/images').then((data) => data?.images ?? []);
export const getContainerLogs = (id, tail = 120) =>
  apiGet(`/api/docker/containers/${encodeURIComponent(id)}/logs${queryString({ tail })}`);
export const runContainerAction = (id, action) =>
  apiPost(`/api/docker/containers/${encodeURIComponent(id)}/${encodeURIComponent(action)}`);

export const getContainerdStatus = () => apiGet('/api/containerd/status');
export const getContainerdNamespaces = () =>
  apiGet('/api/containerd/namespaces').then((data) => data?.namespaces ?? []);
export const getContainerdContainers = ({ namespace } = {}) =>
  apiGet(`/api/containerd/containers${queryString({ namespace })}`).then((data) => data?.containers ?? []);
export const getContainerdImages = ({ namespace } = {}) =>
  apiGet(`/api/containerd/images${queryString({ namespace })}`).then((data) => data?.images ?? []);
export const runContainerdAction = (id, action, { namespace } = {}) =>
  apiPost(
    `/api/containerd/containers/${encodeURIComponent(id)}/${encodeURIComponent(action)}${queryString({ namespace })}`,
  );

/* ------------------------------------------------------------- lambdas */

export const getFunctions = () =>
  apiGet('/api/code/functions').then((data) => data?.functions ?? []);
export const getFunction = (name) =>
  apiGet(`/api/code/functions/${encodeURIComponent(name)}`).then((data) => data?.function ?? null);
export const saveFunction = (name, body) =>
  apiPut(`/api/code/functions/${encodeURIComponent(name)}`, body).then((data) => data?.function ?? null);
export const deleteFunction = (name) =>
  apiDelete(`/api/code/functions/${encodeURIComponent(name)}`);
export const getCodeRuns = ({ name, limit = 20 } = {}) =>
  apiGet(`/api/code/runs${queryString({ name, limit })}`).then((data) => data?.runs ?? []);
export const getCodeTests = ({ name, limit = 20 } = {}) =>
  apiGet(`/api/code/tests${queryString({ name, limit })}`).then((data) => data?.tests ?? []);
export const getCodeTestSummary = ({ name } = {}) =>
  apiGet(`/api/code/tests/summary${queryString({ name })}`).then((data) => data?.summary ?? null);

/**
 * Save-then-run in one request. Supplying the current editor source makes the
 * saved revision and the measured test verdict describe the same bytes.
 */
export const runFunctionTest = (name, body = {}) =>
  apiPost('/api/code/test', { name, ...body });

/**
 * Call a stored function through its public HTTP entry point. Unlike
 * `requestJson`, a lambda result is the response itself: a 404 or 500 is data
 * to show in the console, not a transport error.
 */
export async function invokeStoredFunction(name, { method = 'GET', body, headers = {} } = {}) {
  const started = performance.now();
  const response = await fetch(`/api/fn/${encodeURIComponent(name)}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body } : {}),
  });
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    headers: Object.fromEntries(response.headers),
    body: text,
    durationMs: Math.round(performance.now() - started),
  };
}

/* ---------------------------------------------------------- path map */

export const getFs = (path = '/') => apiGet(`/api/fs${queryString({ path })}`);
export const getFsTree = (path = '/', { content = false } = {}) =>
  apiGet(`/api/fs/tree${queryString({ path, content: content ? '' : 0 })}`).then(
    (data) => data?.nodes ?? [],
  );
export const getFsNode = (path) =>
  apiGet(`/api/fs/node${queryString({ path })}`).then((data) => data?.node ?? null);
export const putFsNode = (body) =>
  apiPut('/api/fs/node', body).then((data) => data?.node ?? null);
export const deleteFsNode = (path, { recursive = false } = {}) =>
  apiDelete(
    `/api/fs/node${queryString({ path, recursive: recursive ? 1 : '' })}`,
  );
export const moveFsNode = (from, to) =>
  apiPost('/api/fs/move', { from, to }).then((data) => data?.node ?? null);
export const makeFsDir = (path) =>
  apiPost('/api/fs/mkdir', { path }).then((data) => data?.node ?? null);
export const importFsFromDrive = (id, body = {}) =>
  apiPost('/api/fs/import', { id, ...body }).then((data) => data?.node ?? null);
export const getFsRevisions = (path, { limit = 50, content = false } = {}) =>
  apiGet(`/api/fs/revisions${queryString({ path, limit, content: content ? 1 : '' })}`).then(
    (data) => data?.revisions ?? [],
  );
export const getFsRevision = (path, version) =>
  apiGet(`/api/fs/revision${queryString({ path, version })}`).then(
    (data) => data?.revision ?? null,
  );
export const revertFsNode = (path, version, { currentVersion } = {}) =>
  apiPost('/api/fs/revert', { path, version, currentVersion }).then(
    (data) => data?.node ?? null,
  );
