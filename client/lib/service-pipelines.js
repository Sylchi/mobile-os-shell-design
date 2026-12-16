/**
 * Worker-side pipeline implementations for the browser service manager.
 *
 * This module runs inside a dedicated worker (and is also callable directly in
 * tests). Pipelines never touch IndexedDB: they receive fresh `inputs` and
 * `config` from the page through the service-worker protocol, perform
 * network/compute work, emit logs and return a cycle result:
 *
 *   { writes: [{ collection, id, doc }], state, stats, note, intervalMs }
 *
 * The manager persists writes to IndexedDB and records runtime state/logs.
 */

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function abortError(message = 'Service stopped') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

function apiError(response, data, text) {
  const message =
    (data && typeof data === 'object' && (data.message || data.error)) ||
    text?.slice(0, 240) ||
    `Request failed (${response.status} ${response.statusText})`;
  const error = new Error(String(message));
  error.status = response.status;
  if (response.status === 401) error.code = 'NEEDS_REAUTH';
  if (response.status === 403 && /rate limit/i.test(String(message))) error.code = 'RATE_LIMITED';
  const remaining = response.headers?.get?.('x-ratelimit-remaining');
  const reset = response.headers?.get?.('x-ratelimit-reset');
  if (remaining !== undefined && remaining !== null) error.rateLimitRemaining = Number(remaining);
  if (reset) error.rateLimitResetAt = new Date(Number(reset) * 1000).toISOString();
  return error;
}

async function fetchJson(ctx, url, options = {}) {
  const timeoutMs = clamp(options.timeoutMs, 1000, 120_000, 20_000);
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(abortError());
  if (ctx.signal?.aborted) throw abortError();
  ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  timer.unref?.();
  let response;
  let text = '';
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    if (ctx.signal?.aborted) throw abortError();
    if (timedOut) throw new Error(`Request timed out after ${timeoutMs} ms`);
    if (error?.name === 'AbortError' && error?.code === 'ABORTED') throw error;
    throw new Error(`Network request failed: ${error?.message ?? error}`);
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw apiError(response, data, text);
  return data;
}

function githubHeaders(token) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function tokenOf(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return String(value.access_token ?? value.token ?? value.value ?? '');
  return String(value);
}

function googlePipeline(label) {
  return {
    async run(ctx) {
      if (!tokenOf(ctx.config?.googleTokens)) {
        const error = new Error(
          'Google is not connected. Google OAuth needs a configured host callback in this build.',
        );
        error.code = 'NEEDS_GOOGLE_AUTH';
        throw error;
      }
      const error = new Error(
        `${label} browser ingestion is not converted to the browser API adapter yet. ` +
          'The saved Google authorization is available for the next pipeline step.',
      );
      error.code = 'PIPELINE_NOT_IMPLEMENTED';
      throw error;
    },
  };
}

function repoOwner(repo) {
  if (repo?.owner) return String(repo.owner);
  return String(repo?.full_name ?? '').split('/')[0] ?? '';
}

function repoName(repo) {
  if (repo?.name) return String(repo.name);
  return String(repo?.full_name ?? '').split('/')[1] ?? '';
}

const MAX_FETCH_ATTEMPTS = 3;

/** @type {Record<string, { run: (ctx: Object) => Promise<Object> }>} */
export const PIPELINES = {
  'github.discover': {
    async run(ctx) {
      const since = Math.max(0, Number(ctx.state?.since ?? 0) || 0);
      const perPage = clamp(ctx.config?.perPage, 1, 100, 50);
      const token = tokenOf(ctx.config?.githubToken);
      if (!token) {
        ctx.log(
          'warn',
          'No GitHub token is stored; using the unauthenticated GitHub API (low rate limit).',
          { provider: 'github' },
        );
      }
      const repos = await fetchJson(
        ctx,
        `https://api.github.com/repositories?since=${since}&per_page=${perPage}`,
        { headers: githubHeaders(token) },
      );
      if (!Array.isArray(repos)) {
        throw new Error('GitHub returned an unexpected repository list.');
      }
      const now = new Date().toISOString();
      const writes = repos
        .filter(repo => repo && repo.id !== undefined)
        .map(repo => {
          const fullName = String(repo.full_name ?? `${repo.owner?.login ?? ''}/${repo.name ?? ''}`);
          return {
            collection: 'repos',
            id: String(repo.id),
            doc: {
              id: String(repo.id),
              full_name: fullName,
              name: repo.name ?? fullName.split('/')[1] ?? '',
              owner: repo.owner?.login ?? fullName.split('/')[0] ?? '',
              default_branch: repo.default_branch || 'main',
              description: repo.description ?? '',
              stars: Number(repo.stargazers_count ?? 0),
              language: repo.language ?? null,
              size: Number(repo.size ?? 0),
              html_url: repo.html_url ?? '',
              discoveredAt: now,
              updatedAt: now,
            },
          };
        });
      const lastId = repos.length ? Number(repos[repos.length - 1].id) : since;
      if (writes.length) {
        ctx.log(
          'info',
          `Discovered ${writes.length} repositories since ID ${since}; cursor is now ${lastId}.`,
          { count: writes.length, since, lastId },
        );
      } else {
        ctx.log('info', `No repositories returned after ID ${since}.`, { since });
      }
      return {
        writes,
        state: { since: lastId, lastBatchSize: writes.length, lastDiscoveredAt: now },
        stats: { discovered: writes.length, since: lastId },
        note: writes.length ? `Cursor ${lastId}` : `No repos after ${since}`,
      };
    },
  },

  'github.fetch': {
    async run(ctx) {
      const repos = Array.isArray(ctx.inputs?.repos) ? ctx.inputs.repos : [];
      if (!repos.length) {
        ctx.log('info', 'No discovered repositories are waiting to be fetched. Run Repository discovery first.');
        return {
          writes: [],
          stats: { pending: 0, fetched: 0, entries: 0, failed: 0 },
          note: 'Queue empty',
        };
      }
      const token = tokenOf(ctx.config?.githubToken);
      if (!token) {
        ctx.log(
          'warn',
          'No GitHub token is stored; fetching repository trees through the unauthenticated API.',
          { provider: 'github' },
        );
      }
      const maxEntries = clamp(ctx.config?.maxEntries, 1, 500, 50);
      const now = new Date().toISOString();
      const writes = [];
      let fetched = 0;
      let failed = 0;
      let entriesTotal = 0;

      for (const repo of repos) {
        if (ctx.signal?.aborted) throw abortError();
        const owner = encodeURIComponent(repoOwner(repo));
        const name = encodeURIComponent(repoName(repo));
        const branch = encodeURIComponent(repo.default_branch || 'main');
        const label = repo.full_name ?? `${repoOwner(repo)}/${repoName(repo)}`;
        try {
          const tree = await fetchJson(
            ctx,
            `https://api.github.com/repos/${owner}/${name}/git/trees/${branch}?recursive=1`,
            { headers: githubHeaders(token) },
          );
          const entries = Array.isArray(tree?.tree) ? tree.tree : [];
          const limited = entries.slice(0, maxEntries);
          for (const entry of limited) {
            if (!entry?.path) continue;
            writes.push({
              collection: 'tree_entries',
              id: `${repo.id}:${entry.path}`,
              doc: {
                id: `${repo.id}:${entry.path}`,
                repoId: String(repo.id),
                repo: label,
                path: String(entry.path),
                mode: Str(entry.mode),
                type: String(entry.type ?? 'blob'),
                sha: String(entry.sha ?? ''),
                size: entry.size === undefined ? null : Number(entry.size),
                indexedAt: now,
              },
            });
          }
          writes.push({
            collection: 'repos',
            id: String(repo.id),
            doc: {
              ...repo,
              tree_sha: tree?.sha ?? null,
              entry_count: entries.length,
              entries_indexed: limited.length,
              tree_truncated: Boolean(tree?.truncated),
              fetchedAt: now,
              treeStatus: entries.length ? 'indexed' : 'empty',
              fetchError: null,
              fetchAttempts: Number(repo.fetchAttempts ?? 0) + 1,
            },
          });
          fetched += 1;
          entriesTotal += limited.length;
          ctx.log(
            'info',
            `Indexed ${label}: ${entries.length} tree entries (${limited.length} stored).`,
            { repo: label, entries: entries.length, stored: limited.length },
          );
        } catch (error) {
          if (error?.code === 'ABORTED') throw error;
          const status = Number(error?.status ?? 0);
          // Authentication/rate-limit failures affect every repo in this batch;
          // leave the queue untouched and let the worker retry next cycle.
          if (status === 401 || status === 429 || error?.code === 'RATE_LIMITED') throw error;
          failed += 1;
          const attempts = Number(repo.fetchAttempts ?? 0) + 1;
          const permanent =
            status === 404 ||
            status === 409 ||
            status === 451 ||
            (status === 403 && !/rate limit/i.test(String(error?.message ?? '')));
          const giveUp = permanent || attempts >= MAX_FETCH_ATTEMPTS;
          const nextDoc = {
            ...repo,
            fetchAttempts: attempts,
            treeStatus: permanent ? 'unavailable' : giveUp ? 'failed' : 'pending',
            fetchError: String(error?.message ?? error),
            lastFetchAttemptAt: now,
          };
          if (giveUp) nextDoc.fetchedAt = now;
          writes.push({
            collection: 'repos',
            id: String(repo.id),
            doc: nextDoc,
          });
          ctx.log('error', `Failed to index ${label}: ${error?.message ?? error}`, {
            repo: label,
            status: status || null,
            attempts,
            permanent,
          });
        }
      }

      ctx.log(
        'info',
        `Fetch cycle complete: ${fetched} indexed, ${failed} failed, ${entriesTotal} tree entries stored.`,
        { fetched, failed, entries: entriesTotal },
      );
      return {
        writes,
        state: { lastFetchAt: now },
        stats: { pending: repos.length, fetched, failed, entries: entriesTotal },
        note: `${fetched} indexed${failed ? `, ${failed} failed` : ''}`,
      };
    },
  },

  'google.gmail': googlePipeline('Gmail'),
  'google.drive': googlePipeline('Drive'),
  'google.calendar': googlePipeline('Calendar'),
  'google.notes': googlePipeline('Tasks & notes'),
  'google.contacts': googlePipeline('Contacts'),
};

function Str(value) {
  return value === undefined || value === null ? '' : String(value);
}
