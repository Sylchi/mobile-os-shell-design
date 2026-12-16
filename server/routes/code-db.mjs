import { sendJson, readJson, wantMethod, limitParam } from '../http.mjs';
import { syncCodeToDb, listCodeFiles, getCodeFile, searchCode, codeStats } from '../../lib/code-store.server.js';

export async function handleCodeDb(req, res, url, pathname) {
  if (pathname === '/api/code-db/stats') {
    if (!wantMethod(req, res, 'GET')) return;
    sendJson(res, 200, await codeStats());
    return;
  }

  if (pathname === '/api/code-db/sync') {
    if (!wantMethod(req, res, 'POST')) return;
    let body = {};
    try { body = await readJson(req); } catch { body = {}; }
    const prefixes = Array.isArray(body.prefixes) ? body.prefixes : null;
    sendJson(res, 200, await syncCodeToDb({ prefixes }));
    return;
  }

  if (pathname === '/api/code-db/list') {
    if (!wantMethod(req, res, 'GET')) return;
    const prefix = String(url.searchParams.get('prefix') || '');
    const q = String(url.searchParams.get('q') || '');
    const limit = limitParam(url, 'limit', 200, 1, 1000);
    sendJson(res, 200, { items: await listCodeFiles({ prefix, q, limit }) });
    return;
  }

  if (pathname === '/api/code-db/search') {
    if (!wantMethod(req, res, 'GET')) return;
    const q = String(url.searchParams.get('q') || '');
    const limit = limitParam(url, 'limit', 50, 1, 200);
    sendJson(res, 200, { items: await searchCode({ q, limit }) });
    return;
  }

  if (pathname === '/api/code-db/file') {
    if (!wantMethod(req, res, 'GET')) return;
    const p = String(url.searchParams.get('path') || '');
    if (!p) { sendJson(res, 400, { error: 'path required' }); return; }
    const file = await getCodeFile(p);
    if (!file) { sendJson(res, 404, { error: 'not found' }); return; }
    sendJson(res, 200, file);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}
