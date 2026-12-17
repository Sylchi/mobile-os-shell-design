/**
 * Site source bootstrap and optional server-side GitHub release.
 *
 * Editing drafts and release state live in the browser's IndexedDB. The Node
 * bridge only supplies the repository source snapshot (`public/` + `client/`)
 * and, when the GitHub token belongs to the server account store, performs the
 * same atomic Git Data API commit the static browser release does.
 */
import { os } from '../../lib/quickjs.manifest.js';
import { exists, fileURLToPath, listDir, path, readTextFile } from '../../lib/quickjs.manifest.js';
import { readJson, sendJson, wantMethod } from '../http.mjs';
import { isUnlocked } from '../../lib/auth.server.js';
import { getStoredGitHubToken } from '../../lib/data.server.js';
import {
  buildSourceSnapshot,
  isSiteTextPath,
  SITE_MAX_FILE_BYTES,
  validateRepoConfig,
} from '../../client/lib/site-source-core.js';
import { commitGitHubRelease } from '../../client/lib/site-github.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function isDirectory(full) {
  try {
    const stat = os.stat(full)[0] ?? os.stat(full);
    return ((stat.mode & 0o170000) === 0o040000);
  } catch {
    return false;
  }
}

function collectTextFiles(dir, prefix, out, depth = 0) {
  if (depth > 12) return;
  const names = listDir(dir);
  for (const name of Array.isArray(names) ? names : []) {
    if (!name || name === '.' || name === '..' || String(name).startsWith('.')) continue;
    const full = path.join(dir, name);
    const repoPath = `${prefix}${name}`;
    if (isDirectory(full)) {
      collectTextFiles(full, `${repoPath}/`, out, depth + 1);
      continue;
    }
    if (!isSiteTextPath(name) || repoPath === 'public/site-source.json') continue;
    try {
      const stat = os.stat(full)[0] ?? os.stat(full);
      if (Number(stat.size) > SITE_MAX_FILE_BYTES) continue;
    } catch {
      continue;
    }
    try {
      if (exists(full)) out.push({ repoPath, content: readTextFile(full) });
    } catch {
      // One unreadable source file should not block the snapshot.
    }
  }
}

export function buildServerSiteSnapshot() {
  const files = [];
  collectTextFiles(path.join(root, 'public'), 'public/', files);
  collectTextFiles(path.join(root, 'client'), 'client/', files);
  return buildSourceSnapshot(files, {
    generatedAt: new Date().toISOString(),
    source: 'server',
  });
}

function messageOf(error) {
  return error?.message && error.message.length < 400 ? error.message : 'The site request failed.';
}

export async function handleSite(req, res, url, pathname) {
  try {
    if (pathname === '/api/site/source') {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, buildServerSiteSnapshot());
      return;
    }
    if (pathname === '/api/site/release') {
      if (!wantMethod(req, res, 'POST')) return;
      if (!(await isUnlocked(req))) {
        sendJson(res, 401, { error: 'Unlock the shell first.', code: 'LOCKED' });
        return;
      }
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(res, 403, { error: 'Cross-site site release is not allowed.', code: 'CROSS_SITE' });
        return;
      }
      const body = await readJson(req, 16 * 1024 * 1024);
      const config = validateRepoConfig({
        owner: body?.owner,
        repo: body?.repo,
        branch: body?.branch,
      });
      const token = await getStoredGitHubToken();
      if (!token) {
        sendJson(res, 401, {
          error: 'Connect GitHub in Accounts before releasing a site commit.',
          code: 'NEEDS_REAUTH',
        });
        return;
      }
      const result = await commitGitHubRelease({
        token,
        ...config,
        message: body?.message,
        plan: {
          upserts: Array.isArray(body?.upserts) ? body.upserts : [],
          deletes: Array.isArray(body?.deletes) ? body.deletes : [],
        },
      });
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    const status = Number.isFinite(error?.status) ? error.status : 500;
    sendJson(res, status, {
      error: messageOf(error),
      ...(error?.code ? { code: error.code } : {}),
    });
  }
}
