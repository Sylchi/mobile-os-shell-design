/**
 * containerd bridge for the shell. The host service talks to the local
 * containerd socket directly; there is no command-bus fallback path.
 */
import { sendJson, wantMethod } from '../http.mjs';
import {
  ContainerdError,
  containerdAction,
  containerdStatus,
  listContainers,
  listImages,
  listNamespaces,
} from '../../lib/containerd.server.js';

const STATUS_BY_CODE = {
  CONTAINERD_UNAVAILABLE: 503,
  CONTAINERD_TIMEOUT: 504,
  NOT_FOUND: 404,
  BAD_REQUEST: 400,
  BAD_ACTION: 400,
};

const run = (_action, _value, direct) => direct();

function fail(res, error) {
  const code = error?.code ?? 'CONTAINERD_FAILED';
  sendJson(res, STATUS_BY_CODE[code] ?? 500, {
    error: error?.message ?? 'The containerd request failed.',
    code,
  });
}

function namespaceOf(url) {
  const value = url.searchParams.get('namespace');
  return value ? String(value) : undefined;
}

export async function handleContainerd(req, res, url, pathname) {
  try {
    if (pathname === '/api/containerd/status') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, await run('containerd.status', null, containerdStatus, 30000));
      return;
    }

    if (pathname === '/api/containerd/namespaces') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, { namespaces: await run('containerd.namespaces', null, listNamespaces, 6000) });
      return;
    }

    if (pathname === '/api/containerd/containers') {
      if (!wantMethod(req, res, 'GET')) return;
      const namespace = namespaceOf(url);
      const containers = await run(
        'containerd.containers',
        { namespace },
        () => listContainers(namespace),
      );
      sendJson(res, 200, { containers });
      return;
    }

    if (pathname === '/api/containerd/images') {
      if (!wantMethod(req, res, 'GET')) return;
      const namespace = namespaceOf(url);
      sendJson(res, 200, {
        images: await run('containerd.images', { namespace }, () => listImages(namespace)),
      });
      return;
    }

    if (pathname.startsWith('/api/containerd/containers/')) {
      const rest = pathname.slice('/api/containerd/containers/'.length);
      const [rawId, action] = rest.split('/');
      const id = decodeURIComponent(rawId ?? '');
      if (!id) {
        sendJson(res, 400, { error: 'A container id is required.' });
        return;
      }
      if (!wantMethod(req, res, 'POST')) return;
      const allowed = new Set(['stop', 'kill', 'pause', 'unpause', 'delete']);
      if (!action || !allowed.has(action)) {
        sendJson(res, 400, { error: `Unknown containerd action "${action ?? ''}".` });
        return;
      }
      const namespace = namespaceOf(url);
      const result = await run(
        'containerd.action',
        { id, action, namespace },
        () => containerdAction(id, action, { namespace }),
      );
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    fail(res, error);
  }
}
