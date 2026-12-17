/**
 * Direct GitHub API transport for site source bootstrap and static releases.
 *
 * Runs from the static browser shell (public repositories via raw URLs, or an
 * authenticated token from Accounts) and from the Node bridge route (using the
 * stored server token). No DOM or IndexedDB imports so both sides share one
 * implementation of the Git Data API commit sequence.
 */
import {
  buildSourceSnapshot,
  isSiteTextPath,
  normalizeSourceSnapshot,
  repoPathForSitePath,
  sitePathForRepoPath,
  validateRepoConfig,
} from './site-source-core.js';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const BLOB_CONCURRENCY = 8;

function fail(message, status = 400, code = undefined) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  throw error;
}

function cleanToken(token) {
  const value = String(token ?? '').trim();
  return value || '';
}

function decodeBase64(value) {
  const clean = String(value ?? '').replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder().decode(bytes);
  }
  if (typeof Buffer !== 'undefined') return Buffer.from(clean, 'base64').toString('utf8');
  fail('This browser cannot decode base64 blobs.', 500, 'NO_BASE64');
}

function encodeRefPath(branch) {
  return String(branch)
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function repoPathOfInput(value) {
  const raw = String(value ?? '').trim().replace(/^\/+/, '');
  if (!raw) fail('A repository path is required.', 400, 'BAD_PATH');
  if (!raw.startsWith('client/') && !raw.startsWith('public/')) {
    fail(`Refusing to release outside the site source: ${raw}`, 400, 'BAD_PATH');
  }
  const parts = raw.split('/');
  if (parts.some(segment => !segment || segment === '.' || segment === '..')) {
    fail(`Invalid repository path: ${raw}`, 400, 'BAD_PATH');
  }
  return raw;
}

export async function githubApiRequest(token, path, { method = 'GET', body, headers = {} } = {}) {
  const auth = cleanToken(token);
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
    });
  } catch (error) {
    fail(`GitHub could not be reached: ${error?.message ?? error}`, 502, 'GITHUB_UNREACHABLE');
  }
  let data = null;
  const text = await response.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const status = response.status;
    fail(
      data?.message || `GitHub request failed (${status})`,
      status,
      status === 401 ? 'NEEDS_REAUTH' : status === 403 ? 'GITHUB_FORBIDDEN' : 'GITHUB_FAILED',
    );
  }
  return data;
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  const lanes = Array.from({ length: Math.min(Math.max(1, limit), items.length || 1) }, () => run());
  await Promise.all(lanes);
  return results;
}

async function fetchRawFile({ repoPath, ref, owner, repo }) {
  const url = `${RAW}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${repoPath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
  let response;
  try {
    response = await fetch(url, { headers: { accept: 'text/plain, */*' } });
  } catch (error) {
    fail(`Could not download ${repoPath} from GitHub: ${error?.message ?? error}`, 502, 'GITHUB_UNREACHABLE');
  }
  if (!response.ok) {
    fail(`Could not download ${repoPath} from GitHub (${response.status}).`, response.status, 'GITHUB_FAILED');
  }
  return await response.text();
}

async function fetchBlobFile({ token, owner, repo, sha, repoPath }) {
  const data = await githubApiRequest(token, `/repos/${owner}/${repo}/git/blobs/${sha}`);
  if (data?.encoding === 'base64') return decodeBase64(data.content);
  if (typeof data?.content === 'string') return data.content;
  fail(`GitHub returned no content for ${repoPath}.`, 502, 'GITHUB_FAILED');
}

/**
 * Download the shell text source (public/ + client/) from a GitHub branch.
 * Returns a snapshot accepted by normalizeSourceSnapshot().
 */
export async function fetchGitHubRepoSource({ owner, repo, branch, token = '', onProgress = null } = {}) {
  const config = validateRepoConfig({ owner, repo, branch });
  const auth = cleanToken(token);
  const repoInfo = await githubApiRequest(auth, `/repos/${config.owner}/${config.repo}`);
  let resolvedBranch = config.branch || repoInfo?.default_branch || 'main';
  let ref;
  try {
    ref = await githubApiRequest(
      auth,
      `/repos/${config.owner}/${config.repo}/git/ref/heads/${encodeRefPath(resolvedBranch)}`,
    );
  } catch (error) {
    const fallback = repoInfo?.default_branch;
    if (error?.status === 404 && fallback && fallback !== resolvedBranch) {
      resolvedBranch = fallback;
      ref = await githubApiRequest(
        auth,
        `/repos/${config.owner}/${config.repo}/git/ref/heads/${encodeRefPath(resolvedBranch)}`,
      );
    } else {
      throw error;
    }
  }
  const commitSha = ref?.object?.sha;
  if (!commitSha) fail(`The branch ${resolvedBranch} has no commit.`, 404, 'GITHUB_REF');
  const commit = await githubApiRequest(
    auth,
    `/repos/${config.owner}/${config.repo}/git/commits/${commitSha}`,
  );
  const treeSha = commit?.tree?.sha;
  if (!treeSha) fail(`The branch ${resolvedBranch} has no tree.`, 404, 'GITHUB_TREE');
  const tree = await githubApiRequest(
    auth,
    `/repos/${config.owner}/${config.repo}/git/trees/${treeSha}?recursive=1`,
  );
  if (tree?.truncated) {
    fail('GitHub truncated this repository tree; use a smaller repository or branch.', 400, 'GITHUB_TREE_TRUNCATED');
  }
  const entries = (Array.isArray(tree?.tree) ? tree.tree : [])
    .filter(entry => entry?.type === 'blob')
    .map(entry => {
      const sitePath = sitePathForRepoPath(entry.path);
      if (!sitePath || !isSiteTextPath(sitePath)) return null;
      if (Number(entry.size) > 2 * 1024 * 1024) return null;
      return { sitePath, repoPath: entry.path, sha: entry.sha, size: Number(entry.size) || 0 };
    })
    .filter(Boolean);

  let completed = 0;
  const files = await mapConcurrent(entries, BLOB_CONCURRENCY, async entry => {
    const content = auth
      ? await fetchBlobFile({
          token: auth,
          owner: config.owner,
          repo: config.repo,
          sha: entry.sha,
          repoPath: entry.repoPath,
        })
      : await fetchRawFile({
          repoPath: entry.repoPath,
          ref: commitSha,
          owner: config.owner,
          repo: config.repo,
        });
    completed += 1;
    onProgress?.({ completed, total: entries.length, path: entry.sitePath });
    return {
      sitePath: entry.sitePath,
      repoPath: entry.repoPath,
      content,
    };
  });

  const snapshot = buildSourceSnapshot(files, {
    source: 'github',
    meta: { owner: config.owner, repo: config.repo, branch: resolvedBranch, ref: commitSha },
  });
  return normalizeSourceSnapshot(snapshot);
}

/**
 * Create one atomic GitHub release commit and fast-forward the branch ref.
 * `plan` is the result of planSiteRelease(): { upserts, deletes }.
 */
export async function commitGitHubRelease({
  token,
  owner,
  repo,
  branch,
  plan,
  message,
} = {}) {
  const auth = cleanToken(token);
  if (!auth) {
    fail('Connect GitHub in Accounts before releasing a site commit.', 401, 'NEEDS_REAUTH');
  }
  const config = validateRepoConfig({ owner, repo, branch });
  const commitMessage = String(message ?? '').trim();
  if (!commitMessage) fail('A release message is required.', 400, 'BAD_MESSAGE');
  const upserts = Array.isArray(plan?.upserts) ? plan.upserts : [];
  const deletes = Array.isArray(plan?.deletes) ? plan.deletes : [];
  if (!upserts.length && !deletes.length) {
    return { unchanged: true, commitSha: '', treeSha: '', url: '' };
  }

  const base = `/repos/${config.owner}/${config.repo}/git`;
  const refPath = encodeRefPath(config.branch);
  const ref = await githubApiRequest(auth, `${base}/ref/heads/${refPath}`);
  const parentSha = ref?.object?.sha;
  if (!parentSha) fail(`The branch ${config.branch} has no commit.`, 404, 'GITHUB_REF');
  const parent = await githubApiRequest(auth, `${base}/commits/${parentSha}`);
  const baseTreeSha = parent?.tree?.sha;
  if (!baseTreeSha) fail(`The branch ${config.branch} has no tree.`, 404, 'GITHUB_TREE');

  const treeEntries = [];
  for (const item of upserts) {
    const sitePath = String(item?.sitePath ?? '');
    const repoPath = repoPathOfInput(item?.repoPath || repoPathForSitePath(sitePath));
    const blob = await githubApiRequest(auth, `${base}/blobs`, {
      method: 'POST',
      body: { content: String(item?.content ?? ''), encoding: 'utf-8' },
    });
    if (!blob?.sha) fail(`GitHub did not store a blob for ${repoPath}.`, 502, 'GITHUB_BLOB');
    treeEntries.push({ path: repoPath, mode: '100644', type: 'blob', sha: blob.sha });
  }
  for (const value of deletes) {
    const repoPath = repoPathOfInput(value);
    treeEntries.push({ path: repoPath, mode: '100644', type: 'blob', sha: null });
  }

  const tree = await githubApiRequest(auth, `${base}/trees`, {
    method: 'POST',
    body: { base_tree: baseTreeSha, tree: treeEntries },
  });
  if (!tree?.sha) fail('GitHub did not create the release tree.', 502, 'GITHUB_TREE');
  const commit = await githubApiRequest(auth, `${base}/commits`, {
    method: 'POST',
    body: {
      message: commitMessage,
      tree: tree.sha,
      parents: [parentSha],
    },
  });
  if (!commit?.sha) fail('GitHub did not create the release commit.', 502, 'GITHUB_COMMIT');
  await githubApiRequest(auth, `${base}/refs/heads/${refPath}`, {
    method: 'PATCH',
    body: { sha: commit.sha, force: false },
  });
  return {
    unchanged: false,
    commitSha: commit.sha,
    treeSha: tree.sha,
    parentSha,
    url:
      commit.html_url ||
      `https://github.com/${config.owner}/${config.repo}/commit/${commit.sha}`,
  };
}
