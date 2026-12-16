/**
 * Persistent read fallback for the data bridge.
 *
 * The data client is online-first: a successful `GET` always wins and refreshes
 * the local copy. Only a network failure (or a 5xx) falls back to the last
 * successful JSON response, so the offline shell can still show the pages the
 * user has already visited.
 *
 * This is deliberately not a generic HTTP cache. Callers opt in per endpoint,
 * and sensitive endpoints such as `/api/vault` never use it.
 */
import { apiGet } from './api-client.js';
import { cachePage, readCachedPage } from './local-db.js';

/** Pages are only a fallback, but a laptop can stay offline for a while. */
export const PAGE_TTL = 7 * 24 * 60 * 60 * 1000;

function isReachableFailure(error) {
  if (!error) return true;
  // `fetch` rejects with TypeError when the bridge itself is unreachable.
  if (error.name === 'TypeError' || typeof error.status !== 'number') return true;
  return error.status >= 500;
}

/**
 * GET JSON with an IndexedDB fallback.
 *
 * @returns {Promise<{data: any, fromCache: boolean, cachedAt: number|null}>}
 */
export async function cachedGet(path, { ttl = PAGE_TTL } = {}) {
  try {
    const data = await apiGet(path);
    cachePage(path, data).catch(() => {
      // The network copy is already correct; a cache miss is not fatal.
    });
    return { data, fromCache: false, cachedAt: null };
  } catch (error) {
    if (!isReachableFailure(error)) throw error;
    try {
      const cached = await readCachedPage(path, { maxAge: ttl });
      if (cached) {
        return { data: cached.data, fromCache: true, cachedAt: cached.cachedAt };
      }
    } catch {
      // IndexedDB can be denied; fall through to the original error.
    }
    throw error;
  }
}

export { clearPageCache, pageCacheStats } from './local-db.js';
