/**
 * Context heads shown along the bottom of the omnibar surface.
 *
 * The omnibar is one container with several panes; a head only changes which
 * pane is visible. The assistant is always the first context, and app contexts
 * come from the apps the user has opened recently, topped up with a small
 * default set so the rail is useful on a fresh device.
 */

export const ORBIT_CONTEXT = 'orbit';

export const DEFAULT_CONTEXT_APP_IDS = ['people', 'calendar', 'mail', 'issues', 'progress'];

/**
 * Build the ordered app contexts for the rail.
 *
 * Recent apps win, then defaults fill the remaining slots. Unknown ids and
 * duplicates are dropped so the rail never renders a dead head.
 *
 * @param {string[]} recentAppIds
 * @param {{ apps?: Array<{id: string}>, max?: number }} options
 * @returns {Array<{id: string}>}
 */
export function buildContextApps(recentAppIds = [], { apps = [], max = 6 } = {}) {
  const byId = new Map();
  for (const app of apps) {
    if (app?.id) byId.set(app.id, app);
  }
  const out = [];
  const seen = new Set();
  const push = rawId => {
    const id = typeof rawId === 'string' ? rawId : rawId?.id;
    if (!id || seen.has(id)) return;
    const app = byId.get(id);
    if (!app) return;
    seen.add(id);
    out.push(app);
  };
  for (const id of Array.isArray(recentAppIds) ? recentAppIds : []) push(id);
  for (const id of DEFAULT_CONTEXT_APP_IDS) push(id);
  return out.slice(0, Math.max(0, Number(max) || 0));
}

/**
 * Keep the requested context only when it still has a head; otherwise fall
 * back to the assistant. This is what makes a stale persisted context safe.
 */
export function resolveContextId(candidate, appContexts = []) {
  if (!candidate || candidate === ORBIT_CONTEXT) return ORBIT_CONTEXT;
  return appContexts.some(app => app?.id === candidate) ? candidate : ORBIT_CONTEXT;
}
