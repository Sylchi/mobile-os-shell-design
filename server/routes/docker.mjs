/**
 * Docker Engine bridge for the shell. The host service talks to the local
 * Docker socket directly; there is no command-bus fallback path.
 */
import { sendJson, wantMethod } from '../http.mjs';
import {
  containerAction,
  containerLogs,
  DockerError,
  dockerStatus,
  listContainers,
  listImages,
} from '../../lib/docker.server.js';

const STATUS_BY_CODE = {
  DOCKER_UNAVAILABLE: 503,
  DOCKER_TIMEOUT: 504,
  NOT_FOUND: 404,
  BAD_REQUEST: 400,
  BAD_ACTION: 400,
};

const run = (_action, _value, direct) => direct();

function fail(res, error) {
  const code = error?.code ?? 'DOCKER_FAILED';
  sendJson(res, STATUS_BY_CODE[code] ?? 500, { error: error?.message ?? 'The Docker request failed.', code });
}

export async function handleDocker(req, res, url, pathname) {
  try {
    if (pathname === '/api/docker/status') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, await run('docker.status', null, dockerStatus, 6000));
      return;
    }

    if (pathname === '/api/docker/containers') {
      if (!wantMethod(req, res, 'GET')) return;
      const all = url.searchParams.get('all') !== '0';
      const containers = await run('docker.containers', { all }, () => listContainers({ all }));
      sendJson(res, 200, { containers });
      return;
    }

    if (pathname === '/api/docker/images') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, { images: await run('docker.images', null, listImages) });
      return;
    }

    if (pathname.startsWith('/api/docker/containers/')) {
      const rest = pathname.slice('/api/docker/containers/'.length);
      const [rawId, action] = rest.split('/');
      const id = decodeURIComponent(rawId ?? '');
      if (!id) {
        sendJson(res, 400, { error: 'A container id is required.' });
        return;
      }
      if (action === 'logs') {
        if (!wantMethod(req, res, 'GET')) return;
        const tail = Math.max(1, Math.min(2000, Number(url.searchParams.get('tail')) || 120));
        sendJson(
          res,
          200,
          await run('docker.logs', { id, tail }, () => containerLogs(id, tail), 20000),
        );
        return;
      }
      if (!wantMethod(req, res, 'POST')) return;
      const allowed = new Set(['start', 'stop', 'restart', 'pause', 'unpause', 'kill']);
      if (!action || !allowed.has(action)) {
        sendJson(res, 400, { error: `Unknown container action "${action ?? ''}".` });
        return;
      }
      const result = await run(
        'docker.action',
        { id, action },
        () => containerAction(id, action),
      );
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    fail(res, error);
  }
}
