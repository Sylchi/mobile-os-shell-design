import { mongoAtom } from '../lib/store.js';

/**
 * Durable issue and goal trackers.
 *
 * Both lists are `mongoAtom` state values, so every change lands in the
 * IndexedDB state mirror/outbox immediately and syncs through `/api/state`
 * (the browser database in static mode, MongoDB in bridge mode). The UI reads
 * the same atoms, and the Storage explorer can inspect the stored records.
 */
export const issues = mongoAtom('issues', []);
export const progressGoals = mongoAtom('progress-goals', []);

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
