import { mongoAtom } from '../lib/store.js';

/**
 * Current repository state seeded into the built-in Issues and Progress apps.
 * Entries mirror the work tracked in this repo; user edits still persist
 * through the atoms below, and an explicitly stored empty/mutated list always
 * wins over these defaults.
 */
const SEEDED_AT = '2026-12-17T00:00:00.000Z';

const seedIssue = ({ id, title, detail, priority = 'normal', status = 'open' }) => ({
  id,
  title,
  detail,
  priority,
  status,
  createdAt: SEEDED_AT,
  updatedAt: SEEDED_AT,
});

const DEFAULT_ISSUES = [
  seedIssue({
    id: 'issue-manual-browser-check',
    title: 'Manual desktop/mobile browser check pending',
    detail:
      'Headless checks at desktop, mobile and landscape sizes cover widget lists, the Save toolbar and live timeline rendering; an interactive touch/visual pass on hardware remains pending.',
  }),
  seedIssue({
    id: 'issue-conversation-actions-discoverability',
    title: 'Confirm conversation actions are discoverable on touch',
    detail:
      'Removing the thread header moved Copy conversation and Clear conversation into the omnibar input context/long-press menu; confirm this is easy enough to find on touch.',
  }),
  seedIssue({
    id: 'issue-mongo-when-stopped',
    title: 'MongoDB-backed state unavailable when mongod is stopped',
    detail:
      'GET /api/state returns 503 while the local replica set is down (observed 2026-12-17). Static/IndexedDB mode is unaffected; the full test suite needs replica set rs0 on 127.0.0.1:27017.',
  }),
  seedIssue({
    id: 'issue-reply-timeout',
    title: 'Assistant replies timed out after five minutes',
    detail:
      'Replaced the fixed timeout with opt-in inactivity timeout ORBIT_OPENCODE_TIMEOUT_MS (disabled by default), reset by SSE activity; Stop/Esc aborts immediately.',
    priority: 'high',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-timeline-streaming',
    title: 'Reasoning and tool work hidden until final text',
    detail:
      'Relay OpenCode reasoning, tool and text events as timeline SSE frames and render them live and incrementally in the omnibar, including persisted/restored timeline entries.',
    priority: 'high',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-width-mismatch',
    title: 'Output narrower than omnibar / bar widened when open',
    detail:
      'Unified the bar, thread and suggestion-stage widths with --om-width and removed the open-state bar width expansion.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-tint-opacity',
    title: 'Omnibar tint opacity not adjustable',
    detail:
      'Added persisted omnibar-opacity state (0-80%, default 20%) with a range control in Settings -> Wallpaper & style.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-thread-header',
    title: 'Thread header clutter and hard top edge',
    detail:
      'Removed the conversation header, moved copy/clear conversation into the input context menu, and faded the top of the thread to transparent.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-render-leftovers',
    title: 'Unused thread render leftovers',
    detail: 'Removed the unused #streamTokens list and dead renderSuggestions helper.',
    priority: 'low',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-dead-header-css',
    title: 'Dead header CSS after removing the thread header',
    detail: 'Removed unused .om-thread-head, .om-thread-tool and .om-kicker rules.',
    priority: 'low',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-markdown-checklists',
    title: 'Assistant-authored checklists were markdown-only',
    detail:
      'Removed the mistaken PROGRESS.md/ISSUES.md files and seeded the built-in Issues and Progress tracker lists so status lives in the shell.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-tracker-widget-lists',
    title: 'Home tracker widgets showed only summary counts',
    detail:
      'Both widgets now list issue titles with status/priority and goal titles with current/target progress in scrollable lists; the header and each row open the full Issues/Progress app. The home stage fades while an omnibar conversation is open so reply text stays readable.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-float-save-action',
    title: 'Floating widgets had no explicit save action',
    detail:
      'Drags, resizes and zooms already autosave through the floating-layout atom; the floating toolbar now also has a Save button that commits the position and confirms with Saved.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-earth-brightness-controls',
    title: 'Bright Earth wallpaper and no way to interact with the planet',
    detail:
      'Globe brightness now defaults to 55% (adjustable 20-100%) and dims further while a conversation is open. Drag rotates, wheel/pinch zooms, and home controls pause spin, zoom and reset the view; preferences persist in earth-brightness, earth-spin and earth-view.',
    priority: 'high',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-omnibar-context-rail',
    title: 'Omnibar surface could not switch between chat and app contexts',
    detail:
      'Added a row of chat heads in the omnibar layer that toggles visibility between the Orbit thread and live app panes in the same container; recent/default app ordering lives in client/lib/omnibar-contexts.js and the busy label moved into the rail.',
    status: 'done',
  }),
  seedIssue({
    id: 'issue-window-orbit-tools',
    title: 'No scriptable window tools for settings, screenshots or chained actions',
    detail:
      'Installed window.orbit (client/lib/orbit-tools.js) with validated settings/apps/omnibar/UI/device tools, state snapshots, CDP screenshots and sequential chain/run helpers usable from Console and DevTools. Also collapsed consecutive tool runs, capped thinking to a scrollable five-line window, and matched app-pane background fades to the Orbit thread.',
    priority: 'high',
    status: 'done',
  }),
];

const seedGoal = ({ id, title, current, target, unit = 'tasks' }) => ({
  id,
  title,
  unit,
  current,
  target,
  createdAt: SEEDED_AT,
  updatedAt: SEEDED_AT,
});

const DEFAULT_PROGRESS_GOALS = [
  seedGoal({
    id: 'goal-omnibar-interaction',
    title: 'Omnibar interaction and persistence',
    current: 8,
    target: 8,
  }),
  seedGoal({
    id: 'goal-omnibar-appearance',
    title: 'Omnibar appearance and layout',
    current: 5,
    target: 5,
  }),
  seedGoal({
    id: 'goal-assistant-reliability',
    title: 'Assistant reply reliability and live timeline',
    current: 5,
    target: 5,
  }),
  seedGoal({
    id: 'goal-verification',
    title: 'Tests and verification',
    current: 4,
    target: 5,
  }),
  seedGoal({
    id: 'goal-tracker-visibility',
    title: 'In-shell issue and progress visibility',
    current: 3,
    target: 3,
  }),
  seedGoal({
    id: 'goal-floating-components',
    title: 'Floating component placement and saving',
    current: 3,
    target: 3,
  }),
  seedGoal({
    id: 'goal-planet-interaction',
    title: 'Globe readability and planet interaction',
    current: 4,
    target: 4,
  }),
];

/**
 * Durable issue and goal trackers.
 *
 * Both lists are `mongoAtom` state values, so every change lands in the
 * IndexedDB state mirror/outbox immediately and syncs through `/api/state`
 * (the browser database in static mode, MongoDB in bridge mode). The UI reads
 * the same atoms, and the Storage explorer can inspect the stored records.
 */
export const issues = mongoAtom('issues', DEFAULT_ISSUES.map(item => ({ ...item })));
export const progressGoals = mongoAtom('progress-goals', DEFAULT_PROGRESS_GOALS.map(item => ({ ...item })));

export const ISSUE_STATUSES = ['open', 'doing', 'blocked', 'done'];
export const ISSUE_PRIORITIES = ['low', 'normal', 'high'];

const list = store => {
  const value = store.get();
  return Array.isArray(value) ? value : [];
};

const nextId = prefix => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

const cleanText = (value, max = 240) =>
  String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, max);

const numberOr = (value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, numeric));
};

const nowIso = () => new Date().toISOString();

export function addIssue({ title, detail = '', priority = 'normal' } = {}) {
  const cleanTitle = cleanText(title, 160);
  if (!cleanTitle) return null;
  const at = nowIso();
  const item = {
    id: nextId('issue'),
    title: cleanTitle,
    detail: cleanText(detail, 1200),
    priority: ISSUE_PRIORITIES.includes(priority) ? priority : 'normal',
    status: 'open',
    createdAt: at,
    updatedAt: at,
  };
  issues.set([...list(issues), item]);
  return item;
}

export function updateIssue(id, patch = {}) {
  let updated = null;
  const next = list(issues).map(item => {
    if (item?.id !== id) return item;
    updated = {
      ...item,
      ...('title' in patch ? { title: cleanText(patch.title, 160) || item.title } : {}),
      ...('detail' in patch ? { detail: cleanText(patch.detail, 1200) } : {}),
      ...('priority' in patch
        ? { priority: ISSUE_PRIORITIES.includes(patch.priority) ? patch.priority : item.priority }
        : {}),
      ...('status' in patch
        ? { status: ISSUE_STATUSES.includes(patch.status) ? patch.status : item.status }
        : {}),
      updatedAt: nowIso(),
    };
    return updated;
  });
  if (updated) issues.set(next);
  return updated;
}

export function setIssueStatus(id, status) {
  return updateIssue(id, { status });
}

export function removeIssue(id) {
  const current = list(issues);
  const next = current.filter(item => item?.id !== id);
  if (next.length === current.length) return false;
  issues.set(next);
  return true;
}

export function addGoal({ title, current = 0, target = 1, unit = '' } = {}) {
  const cleanTitle = cleanText(title, 160);
  if (!cleanTitle) return null;
  const cleanTarget = numberOr(target, 1, 0.01, 1_000_000_000);
  const at = nowIso();
  const item = {
    id: nextId('goal'),
    title: cleanTitle,
    unit: cleanText(unit, 24),
    current: numberOr(current, 0, 0, cleanTarget),
    target: cleanTarget,
    createdAt: at,
    updatedAt: at,
  };
  progressGoals.set([...list(progressGoals), item]);
  return item;
}

export function updateGoal(id, patch = {}) {
  let updated = null;
  const next = list(progressGoals).map(item => {
    if (item?.id !== id) return item;
    const target = numberOr(patch.target ?? item.target, item.target, 0.01, 1_000_000_000);
    const current = numberOr(patch.current ?? item.current, item.current, 0, target);
    updated = {
      ...item,
      ...('title' in patch ? { title: cleanText(patch.title, 160) || item.title } : {}),
      ...('unit' in patch ? { unit: cleanText(patch.unit, 24) } : {}),
      current,
      target,
      updatedAt: nowIso(),
    };
    return updated;
  });
  if (updated) progressGoals.set(next);
  return updated;
}

export function adjustGoal(id, delta) {
  const goal = list(progressGoals).find(item => item?.id === id);
  if (!goal) return null;
  return updateGoal(id, { current: (Number(goal.current) || 0) + Number(delta || 0) });
}

export function removeGoal(id) {
  const current = list(progressGoals);
  const next = current.filter(item => item?.id !== id);
  if (next.length === current.length) return false;
  progressGoals.set(next);
  return true;
}
