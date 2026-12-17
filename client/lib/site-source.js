/**
 * Browser-local site source store, draft editor state and GitHub release.
 *
 * Source HTML/CSS/JS is bootstrapped from the serving host
 * (`site-source.json` or Node `/api/site/source`) or from a GitHub branch,
 * stored in IndexedDB (`site_files`), edited as drafts, and only committed to
 * GitHub when an explicit release is requested. Applying drafts flips
 * `site-config.draftsActive`; `public/sw.js` reads the same IndexedDB store
 * and serves draft shell assets over the network so the site can update
 * itself without a build step. `?site=base` bypasses drafts if a draft breaks
 * the boot.
 */
import { STORES, dbDelete, dbGet, dbGetAll, dbPut, mutate } from './browser-db.js';
import { isStaticMode } from './runtime.js';
import { commitGitHubRelease, fetchGitHubRepoSource } from './site-github.js';
import {
  SITE_CONFIG_KEY,
  SITE_MAX_FILE_BYTES,
  SITE_SOURCE_FILE,
  byteLength,
  contentHash,
  defaultReleaseMessage,
  inferGitHubRepo,
  isSiteTextPath,
  mimeTypeForSitePath,
  normalizeSitePath,
  normalizeSourceSnapshot,
  planSiteRelease,
  publicReleaseRecord,
  recordStatus,
  repoPathForSitePath,
  sitePathForRepoPath,
  summarizeRecords,
  validateRepoConfig,
} from './site-source-core.js';
import { appendBrowserEvent } from './browser-events.js';

const EMPTY_CONFIG = {
  owner: '',
  repo: '',
  branch: 'main',
  draftsActive: false,
  lastBootstrap: null,
  lastRelease: null,
};

function siteError(message, status = 400, code = 'SITE_ERROR') {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function normalizeConfig(row) {
  const value = row?.value && typeof row.value === 'object' ? row.value : {};
  return {
    ...EMPTY_CONFIG,
    ...value,
    owner: String(value.owner ?? ''),
    repo: String(value.repo ?? ''),
    branch: String(value.branch ?? '') || 'main',
    draftsActive: Boolean(value.draftsActive),
  };
}

async function writeConfigRaw(patch = {}) {
  const previous = normalizeConfig(await dbGet(STORES.kv, SITE_CONFIG_KEY));
  const next = {
    ...previous,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await dbPut(STORES.kv, {
    key: SITE_CONFIG_KEY,
    value: next,
    updatedAt: next.updatedAt,
  });
  return next;
}

export async function getSiteConfig() {
  return normalizeConfig(await dbGet(STORES.kv, SITE_CONFIG_KEY));
}

export async function saveSiteConfig(patch = {}) {
  return mutate('site', async () => {
    const next = {};
    if (patch.owner !== undefined) next.owner = String(patch.owner ?? '').trim();
    if (patch.repo !== undefined) next.repo = String(patch.repo ?? '').trim().replace(/\.git$/i, '');
    if (patch.branch !== undefined) next.branch = String(patch.branch ?? '').trim() || 'main';
    if (patch.draftsActive !== undefined) next.draftsActive = Boolean(patch.draftsActive);
    return writeConfigRaw(next);
  });
}

async function readBrowserGitHubToken() {
  const row = await dbGet(STORES.documents, 'secrets/github_token');
  return String(row?.doc?.value ?? row?.doc?.secret ?? '').trim();
}

function locationInference() {
  if (typeof document === 'undefined') return null;
  let metaValue = '';
  try {
    metaValue = document.querySelector('meta[name="orbit-github-repo"]')?.content?.trim() || '';
  } catch {
    metaValue = '';
  }
  return inferGitHubRepo({
    metaValue,
    hostname: typeof location !== 'undefined' ? location.hostname : '',
    pathname: typeof location !== 'undefined' ? location.pathname : '/',
  });
}

function resolveGitHubTarget({ owner, repo, branch } = {}, config = EMPTY_CONFIG) {
  const merged = {
    owner: String(owner ?? '').trim() || config.owner,
    repo: String(repo ?? '').trim() || config.repo,
    branch: String(branch ?? '').trim() || config.branch || 'main',
  };
  if (!merged.owner || !merged.repo) {
    const inferred = locationInference();
    if (inferred) {
      merged.owner = merged.owner || inferred.owner;
      merged.repo = merged.repo || inferred.repo;
      if (!branch) merged.branch = inferred.branch;
    }
  }
  if (!merged.owner || !merged.repo) return null;
  return validateRepoConfig(merged);
}

async function loadServerSnapshot(fetchImpl = null) {
  const fetcher = fetchImpl ?? fetch;
  let url;
  if (isStaticMode() && typeof document !== 'undefined') {
    url = new URL(SITE_SOURCE_FILE, document.baseURI).href;
  } else {
    url = '/api/site/source';
  }
  let response;
  try {
    response = await fetcher(url, { cache: 'no-store' });
  } catch (error) {
    throw siteError(`Could not load the site source snapshot: ${error?.message ?? error}`, 502, 'SITE_SOURCE_UNAVAILABLE');
  }
  if (!response?.ok) {
    throw siteError(
      `Could not load ${SITE_SOURCE_FILE} (${response?.status ?? 'network error'}). Run npm run build:static for a static deployment.`,
      503,
      'SITE_SOURCE_UNAVAILABLE',
    );
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw siteError(`${SITE_SOURCE_FILE} is not valid JSON.`, 502, 'BAD_SNAPSHOT');
  }
  return normalizeSourceSnapshot({ ...payload, source: payload?.source || 'server' });
}

function publicFile(record) {
  const status = recordStatus(record) ?? 'unchanged';
  return {
    path: record.path,
    repoPath: record.repoPath || repoPathForSitePath(record.path),
    status,
    deleted: Boolean(record.deleted),
    hash: record.hash ?? '',
    baseHash: record.baseHash ?? '',
    size: record.size ?? byteLength(record.content ?? ''),
    baseSize: record.baseSize ?? (record.baseContent == null ? null : byteLength(record.baseContent)),
    encoding: record.encoding || 'utf8',
    contentType: record.contentType || mimeTypeForSitePath(record.path),
    hasBase: record.baseContent != null,
    updatedAt: record.updatedAt ?? null,
    bootstrappedAt: record.bootstrappedAt ?? null,
  };
}

export async function listSiteFiles({ includeContent = false } = {}) {
  const rows = await dbGetAll(STORES.siteFiles);
  return rows
    .map(row =>
      includeContent
        ? { ...row, status: recordStatus(row), hasBase: row.baseContent != null }
        : publicFile(row),
    )
    .sort((a, b) => a.path.localeCompare(b.path));
}

export async function getSiteFile(path) {
  const clean = normalizeSitePath(path);
  const row = await dbGet(STORES.siteFiles, clean);
  if (!row) return null;
  return {
    ...row,
    status: recordStatus(row) ?? 'unchanged',
    hasBase: row.baseContent != null,
  };
}

export async function listSiteReleases({ limit = 20 } = {}) {
  const rows = await dbGetAll(STORES.siteReleases);
  return rows
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, Math.max(1, Number(limit) || 20));
}

export async function getSiteStatus() {
  const [config, rows, releases] = await Promise.all([
    getSiteConfig(),
    dbGetAll(STORES.siteFiles),
    listSiteReleases({ limit: 20 }),
  ]);
  const files = rows.map(publicFile).sort((a, b) => a.path.localeCompare(b.path));
  const counts = summarizeRecords(rows.map(row => ({ ...row, status: recordStatus(row) })));
  const inferred = locationInference();
  return {
    config,
    files,
    counts: { ...counts, hasChanges: counts.changed > 0 },
    releases,
    inferredRepo: inferred,
  };
}

/**
 * Replace stored source with a snapshot from the server or GitHub. Refuses to
 * overwrite unreleased drafts unless `force` is true.
 */
export async function bootstrapSiteSource(options = {}) {
  const {
    source = 'auto',
    owner,
    repo,
    branch,
    force = false,
    snapshot = null,
    token = '',
    fetchImpl = null,
    onProgress = null,
  } = options;
  return mutate('site', async () => {
    const existing = await dbGetAll(STORES.siteFiles);
    const dirty = existing.some(record => recordStatus(record) !== 'unchanged');
    if (dirty && !force) {
      throw siteError(
        'Site drafts are not released yet. Revert them first, or reload the source with force.',
        409,
        'SITE_DIRTY',
      );
    }
    let resolved = snapshot ? normalizeSourceSnapshot(snapshot) : null;
    let resolvedSource = resolved?.source || (snapshot ? 'snapshot' : '');
    let serverError = null;
    let githubTarget = null;

    if (!resolved && (source === 'server' || source === 'auto')) {
      try {
        resolved = await loadServerSnapshot(fetchImpl);
        resolvedSource = 'server';
      } catch (error) {
        serverError = error;
        if (source === 'server') throw error;
      }
    }

    const config = await getSiteConfig();
    if (!resolved && (source === 'github' || source === 'auto')) {
      githubTarget = resolveGitHubTarget({ owner, repo, branch }, config);
      if (!githubTarget) {
        if (source === 'github') {
          throw siteError('Enter a GitHub owner and repository before loading source.', 400, 'BAD_REPO');
        }
        throw (
          serverError ??
          siteError('No site source snapshot is available. Build the static site or configure GitHub.', 503, 'SITE_SOURCE_UNAVAILABLE')
        );
      }
      const auth = String(token ?? '').trim() || (await readBrowserGitHubToken());
      try {
        resolved = await fetchGitHubRepoSource({
          ...githubTarget,
          token: auth,
          onProgress,
        });
        resolvedSource = 'github';
      } catch (error) {
        if (source === 'github') throw error;
        throw serverError ?? error;
      }
    }

    if (!resolved) {
      throw siteError('No site source snapshot was available to bootstrap.', 404, 'SITE_SOURCE_UNAVAILABLE');
    }

    const now = new Date().toISOString();
    const keep = new Set();
    for (const file of resolved.files) {
      const path = normalizeSitePath(file.path);
      keep.add(path);
      const content = String(file.content ?? '');
      const hash = contentHash(content);
      const record = {
        path,
        repoPath: file.repoPath || repoPathForSitePath(path),
        content,
        baseContent: content,
        encoding: 'utf8',
        contentType: file.contentType || mimeTypeForSitePath(path),
        hash,
        baseHash: hash,
        size: byteLength(content),
        baseSize: byteLength(content),
        deleted: false,
        status: 'unchanged',
        bootstrappedAt: now,
        updatedAt: now,
      };
      await dbPut(STORES.siteFiles, record);
    }
    for (const row of existing) {
      if (!keep.has(row.path)) await dbDelete(STORES.siteFiles, row.path);
    }

    const target =
      githubTarget ??
      (owner || repo ? resolveGitHubTarget({ owner, repo, branch }, config) : null);
    if (target && resolvedSource === 'github' && resolved.meta?.branch) {
      target.branch = String(resolved.meta.branch);
    }
    const nextConfig = await writeConfigRaw({
      ...(target ? { owner: target.owner, repo: target.repo, branch: target.branch } : {}),
      draftsActive: false,
      lastBootstrap: {
        source: resolvedSource || resolved.source || 'snapshot',
        at: now,
        ref: String(resolved.meta?.ref ?? ''),
        count: resolved.files.length,
      },
    });
    return {
      files: resolved.files.length,
      source: resolvedSource || resolved.source || 'snapshot',
      generatedAt: resolved.generatedAt ?? null,
      config: nextConfig,
    };
  });
}

/** Auto-bootstrap once on boot when no source has been stored yet. */
export async function ensureSiteSourceBootstrapped() {
  const existing = await dbGetAll(STORES.siteFiles);
  if (existing.length) return { skipped: true, files: existing.length };
  return bootstrapSiteSource({ source: 'auto' });
}

export async function saveSiteDraft(path, content) {
  const clean = normalizeSitePath(path);
  if (!isSiteTextPath(clean)) {
    throw siteError(
      'Only HTML, CSS, JS, JSON, SVG, Markdown and text source files can be edited.',
      400,
      'BAD_TYPE',
    );
  }
  const value = String(content ?? '');
  if (byteLength(value) > SITE_MAX_FILE_BYTES) {
    throw siteError(`${clean} is larger than the ${Math.round(SITE_MAX_FILE_BYTES / 1024)} KB draft limit.`, 413, 'TOO_LARGE');
  }
  return mutate('site', async () => {
    const existing = await dbGet(STORES.siteFiles, clean);
    const now = new Date().toISOString();
    const hash = contentHash(value);
    const size = byteLength(value);
    let record;
    if (existing) {
      record = {
        ...existing,
        path: clean,
        repoPath: existing.repoPath || repoPathForSitePath(clean),
        content: value,
        hash,
        size,
        deleted: false,
        encoding: 'utf8',
        contentType: existing.contentType || mimeTypeForSitePath(clean),
        updatedAt: now,
      };
    } else {
      record = {
        path: clean,
        repoPath: repoPathForSitePath(clean),
        content: value,
        baseContent: null,
        encoding: 'utf8',
        contentType: mimeTypeForSitePath(clean),
        hash,
        baseHash: null,
        size,
        baseSize: null,
        deleted: false,
        status: 'added',
        bootstrappedAt: null,
        updatedAt: now,
      };
    }
    record.status = recordStatus(record) ?? 'unchanged';
    await dbPut(STORES.siteFiles, record);
    return publicFile(record);
  });
}

export async function deleteSiteDraft(path) {
  const clean = normalizeSitePath(path);
  return mutate('site', async () => {
    const existing = await dbGet(STORES.siteFiles, clean);
    if (!existing) throw siteError(`No site source file at ${clean}.`, 404, 'NOT_FOUND');
    if (existing.baseContent == null) {
      await dbDelete(STORES.siteFiles, clean);
      return { path: clean, status: null, removed: true };
    }
    const record = {
      ...existing,
      deleted: true,
      status: 'deleted',
      updatedAt: new Date().toISOString(),
    };
    await dbPut(STORES.siteFiles, record);
    return publicFile(record);
  });
}

export async function revertSiteDraft(path = null) {
  return mutate('site', async () => {
    const now = new Date().toISOString();
    if (path != null) {
      const clean = normalizeSitePath(path);
      const existing = await dbGet(STORES.siteFiles, clean);
      if (!existing) throw siteError(`No site source file at ${clean}.`, 404, 'NOT_FOUND');
      if (existing.baseContent == null) {
        await dbDelete(STORES.siteFiles, clean);
        return { path: clean, removed: true };
      }
      const record = {
        ...existing,
        content: existing.baseContent,
        hash: existing.baseHash ?? contentHash(existing.baseContent),
        size: existing.baseSize ?? byteLength(existing.baseContent),
        deleted: false,
        status: 'unchanged',
        updatedAt: now,
      };
      await dbPut(STORES.siteFiles, record);
      return publicFile(record);
    }
    const rows = await dbGetAll(STORES.siteFiles);
    for (const existing of rows) {
      const clean = normalizeSitePath(existing.path);
      if (existing.baseContent == null) {
        await dbDelete(STORES.siteFiles, clean);
        continue;
      }
      if (recordStatus(existing) === 'unchanged') continue;
      await dbPut(STORES.siteFiles, {
        ...existing,
        content: existing.baseContent,
        hash: existing.baseHash ?? contentHash(existing.baseContent),
        size: existing.baseSize ?? byteLength(existing.baseContent),
        deleted: false,
        status: 'unchanged',
        updatedAt: now,
      });
    }
    const after = await dbGetAll(STORES.siteFiles);
    return { counts: summarizeRecords(after.map(row => ({ ...row, status: recordStatus(row) }))) };
  });
}

export async function setSiteDraftsActive(enabled) {
  return mutate('site', () => writeConfigRaw({ draftsActive: Boolean(enabled) }));
}

async function requestServerRelease({ target, message, plan }) {
  const response = await fetch('/api/site/release', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      message,
      upserts: plan.upserts,
      deletes: plan.deletes,
    }),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    throw siteError(
      data?.error || `The Node bridge could not release the site (${response.status}).`,
      response.status,
      data?.code,
    );
  }
  return data;
}

/** Commit drafts as one atomic GitHub commit and rebase records on it. */
export async function releaseSite(options = {}) {
  const { message = '', owner, repo, branch, token = '' } = options;
  return mutate('site', async () => {
    const config = await getSiteConfig();
    const target = resolveGitHubTarget({ owner, repo, branch }, config);
    if (!target) {
      throw siteError('Enter a GitHub owner and repository before releasing.', 400, 'BAD_REPO');
    }
    const rows = await dbGetAll(STORES.siteFiles);
    const plan = planSiteRelease(rows);
    if (!plan.hasChanges) {
      throw siteError('There are no site drafts to release.', 400, 'NO_CHANGES');
    }
    const releaseMessage = String(message ?? '').trim() || defaultReleaseMessage(plan.counts);
    const auth = String(token ?? '').trim() || (await readBrowserGitHubToken());
    let result;
    if (auth) {
      result = await commitGitHubRelease({
        token: auth,
        ...target,
        plan,
        message: releaseMessage,
      });
    } else if (!isStaticMode()) {
      result = await requestServerRelease({ target, message: releaseMessage, plan });
    } else {
      throw siteError('Connect GitHub in Accounts before releasing a site commit.', 401, 'NEEDS_REAUTH');
    }
    if (!result || result.unchanged || !result.commitSha) {
      throw siteError('GitHub did not produce a release commit.', 502, 'GITHUB_COMMIT');
    }

    const now = new Date().toISOString();
    for (const row of rows) {
      const status = recordStatus(row);
      if (status === 'unchanged') continue;
      if (status === 'deleted') {
        await dbDelete(STORES.siteFiles, row.path);
        continue;
      }
      const hash = contentHash(row.content ?? '');
      const size = byteLength(row.content ?? '');
      await dbPut(STORES.siteFiles, {
        ...row,
        baseContent: row.content ?? '',
        baseHash: hash,
        baseSize: size,
        hash,
        size,
        deleted: false,
        status: 'unchanged',
        updatedAt: now,
      });
    }

    const release = publicReleaseRecord({
      id: `release-${Date.now()}-${String(result.commitSha).slice(0, 8)}`,
      at: now,
      commitSha: result.commitSha,
      treeSha: result.treeSha,
      message: releaseMessage,
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      url: result.url,
      files: [
        ...plan.upserts.map(item => item.sitePath),
        ...plan.deletes.map(repoPath => sitePathForRepoPath(repoPath) || repoPath),
      ],
    });
    await dbPut(STORES.siteReleases, release);
    const nextConfig = await writeConfigRaw({
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      lastRelease: {
        commitSha: release.commitSha,
        message: release.message,
        at: release.at,
        url: release.url,
        branch: release.branch,
      },
    });
    try {
      await appendBrowserEvent({
        type: 'site.released',
        source: 'site',
        payload: {
          owner: target.owner,
          repo: target.repo,
          branch: target.branch,
          commitSha: release.commitSha,
          message: release.message,
          files: release.files,
        },
      });
    } catch {
      // The release itself is durable in site_releases.
    }
    return {
      release,
      counts: plan.counts,
      config: nextConfig,
      status: await getSiteStatus(),
    };
  });
}
