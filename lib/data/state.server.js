import { getState, listState, setState } from '../state.server.js';

/** State facade used by the personal-data routes and inbox projection. */

export async function listOsState() {
  try {
    return await listState();
  } catch {
    return { state: {}, updatedAt: {} };
  }
}

export async function getOsState(key) {
  return await getState(key);
}

export async function setOsState(key, value, options = {}) {
  return await setState(key, value, { source: 'api', ...options });
}

export async function markThreadRead(id) {
  if (!id) return null;
  const current = await getState('inbox-read').catch(() => null);
  const markers = current?.value && typeof current.value === 'object' ? { ...current.value } : {};
  const at = new Date().toISOString();
  const ids = id.startsWith('mix:') ? id.slice('mix:'.length).split('|').filter(Boolean) : [id];
  for (const key of ids) markers[key] = at;
  // Keep the marker document small; the oldest entries are not important.
  const entries = Object.entries(markers).sort((a, b) => String(b[1]).localeCompare(String(a[1])));
  const trimmed = Object.fromEntries(entries.slice(0, 400));
  await setState('inbox-read', trimmed, {
    source: 'ui',
    idempotencyKey: `inbox-read:${at}:${ids.join(',')}`,
  });
  return { id, readAt: at };
}
