/**
 * Flat path-map routes.
 *
 * This is the browsing/editing surface for `fs_nodes`. Lambdas are the same
 * nodes under `/fn`, so `/api/fs?path=/fn` shows the function store and
 * `/api/fs/node?path=/fn/hello` returns its source. All routes require an
 * unlocked session: the lock screen must hide local data, not just the UI.
 */
import { readJson, sendJson, wantMethod, methodNotAllowed } from '../http.mjs';
import { isUnlocked } from '../../lib/auth.server.js';
import { getDriveFile } from '../../lib/data.server.js';
import {
  FsError,
  deleteNode,
  ensureDir,
  getNode,
  getRevision,
  listChildren,
  listRevisions,
  listTree,
  moveNode,
  normalizePath,
  putNode,
  revertNode,
} from '../../lib/fs.server.js';

const STATUS_BY_CODE = {
  BAD_PATH: 400,
  BAD_KIND: 400,
  BAD_CONTENT: 400,
  BAD_PROPS: 400,
  BAD_VERSION: 400,
  CONTENT_TOO_LARGE: 413,
  NOT_FOUND: 404,
  NOT_EMPTY: 409,
  ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 409,
  NOT_A_DIRECTORY: 409,
  FORBIDDEN: 403,
};

function fail(res, error) {
  if (error instanceof FsError) {
    sendJson(res, STATUS_BY_CODE[error.code] ?? 500, {
      error: error.message,
      code: error.code,
    });
    return;
  }
  console.error(new Date().toISOString(), 'fs route failed', error);
  sendJson(res, 500, { error: 'The filesystem request failed.' });
}

function pathParam(url) {
  return normalizePath(url.searchParams.get('path') ?? '/');
}

export async function handleFs(req, res, url, pathname) {
  if (!(await isUnlocked(req))) {
    sendJson(res, 401, { error: 'Unlock the shell first.', code: 'LOCKED' });
    return;
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    sendJson(res, 403, { error: 'Cross-site filesystem access is not allowed.', code: 'CROSS_SITE' });
    return;
  }

  try {
    if (pathname === '/api/fs') {
      if (!wantMethod(req, res, 'GET')) return;
      const path = pathParam(url);
      const node = await getNode(path);
      if (!node) throw new FsError(`No node at ${path}.`, 'NOT_FOUND');
      const children =
        node.kind === 'dir' ? await listChildren(path, { includeContent: false }) : [];
      sendJson(res, 200, { node, children });
      return;
    }

    if (pathname === '/api/fs/tree') {
      if (!wantMethod(req, res, 'GET')) return;
      const includeContent = url.searchParams.get('content') !== '0';
      sendJson(res, 200, {
        nodes: await listTree(pathParam(url), { includeContent }),
      });
      return;
    }

    if (pathname === '/api/fs/revisions') {
      if (!wantMethod(req, res, 'GET')) return;
      const includeContent = url.searchParams.get('content') === '1';
      const limit = Number(url.searchParams.get('limit') ?? 50);
      sendJson(res, 200, {
        revisions: await listRevisions(pathParam(url), { limit, includeContent }),
      });
      return;
    }

    if (pathname === '/api/fs/revision') {
      if (!wantMethod(req, res, 'GET')) return;
      const revision = await getRevision(pathParam(url), url.searchParams.get('version'));
      if (!revision) throw new FsError('No such revision.', 'NOT_FOUND');
      sendJson(res, 200, { revision });
      return;
    }

    if (pathname === '/api/fs/revert') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req);
      const node = await revertNode(body.path, body.version, {
        ...(body.currentVersion === undefined ? {} : { version: body.currentVersion }),
      });
      sendJson(res, 200, { node });
      return;
    }

    if (pathname === '/api/fs/node') {
      if (req.method === 'GET') {
        const path = pathParam(url);
        const node = await getNode(path);
        if (!node) throw new FsError(`No node at ${path}.`, 'NOT_FOUND');
        sendJson(res, 200, { node });
        return;
      }
      if (req.method === 'PUT') {
        const body = await readJson(req, 2 * 1024 * 1024);
        const node = await putNode(
          body.path,
          { kind: body.kind ?? 'file', content: body.content ?? null, props: body.props ?? {} },
          body.version === undefined ? {} : { version: body.version },
        );
        sendJson(res, 200, { node });
        return;
      }
      if (req.method === 'DELETE') {
        const recursive = url.searchParams.get('recursive') === '1';
        await deleteNode(pathParam(url), { recursive });
        sendJson(res, 200, { ok: true });
        return;
      }
      methodNotAllowed(res, 'GET, POST, PUT, DELETE'); return;
    }

    if (pathname === '/api/fs/move') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req);
      sendJson(res, 200, { ['node']: await moveNode(body.from, body.to) });
      return;
    }

    if (pathname === '/api/fs/mkdir') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req);
      sendJson(res, 200, { ['node']: await ensureDir(body.path) });
      return;
    }

    if (pathname === '/api/fs/import') {
      if (!wantMethod(req, res, 'POST')) return;
      const body = await readJson(req);
      const file = await getDriveFile(body.id);
      if (!file) throw new FsError('Drive file not found.', 'NOT_FOUND');
      if (!file.text) {
        throw new FsError(
          'Only downloaded text files can be opened in the editor. Wait for the sync or download the original.',
          'BAD_CONTENT',
        );
      }
      const slug =
        String(body.name || file.title || 'drive-file')
          .replace(/[^a-zA-Z0-9._-]+/g, '-')
          .replace(/^[-.]+|[-.]+$/g, '')
          .slice(0, 80) || 'drive-file';
      let target = body.path ? normalizePath(String(body.path)) : `/work/${slug}`;
      if (!body.path && !body.overwrite) {
        let suffix = 2;
        const base = target;
        while (await getNode(target)) {
          target = `${base}-${suffix}`;
          suffix += 1;
          if (suffix > 99) throw new FsError('Too many copies of this Drive file.', 'ALREADY_EXISTS');
        }
      }
      const node = await putNode(
        target,
        {
          kind: 'file',
          content: file.text,
          props: { source: 'drive', driveId: file.id, mimeType: file.contentMime },
        },
        body.version === undefined ? {} : { version: body.version },
      );
      sendJson(res, 201, { node, file: { id: file.id, title: file.title } });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    fail(res, error);
  }
}
