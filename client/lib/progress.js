/**
 * Shared progress arithmetic for trackers, widgets and summaries.
 *
 * Everything that shows a progress meter uses these helpers so a percentage
 * always means the same thing: `done / total`, clamped to 0–100 and rounded
 * for display. Issue completion and goal progress therefore read consistently
 * on the home screen and inside the tracker apps.
 */

export function clampProgress(value, max = 100) {
  const limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : 100;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(limit, numeric);
}

export function ratioPercent(done, total) {
  const target = Number(total);
  const current = Number(done);
  if (!Number.isFinite(target) || target <= 0) return 0;
  if (!Number.isFinite(current) || current <= 0) return 0;
  return Math.round(clampProgress((current / target) * 100));
}

export function goalPercent(goal) {
  return ratioPercent(goal?.current, goal?.target);
}

export function goalProgress(goals) {
  const list = Array.isArray(goals) ? goals : [];
  const totals = list.reduce(
    (sum, goal) => {
      const target = Math.max(0, Number(goal?.target) || 0);
      const current = target > 0 ? Math.min(target, Math.max(0, Number(goal?.current) || 0)) : 0;
      return {
        current: sum.current + current,
        target: sum.target + target,
      };
    },
    { current: 0, target: 0 },
  );
  return {
    current: totals.current,
    target: totals.target,
    percent: ratioPercent(totals.current, totals.target),
    goals: list.length,
  };
}

export function issueProgress(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const done = list.filter(issue => issue?.status === 'done').length;
  const total = list.length;
  const open = total - done;
  const doing = list.filter(issue => issue?.status === 'doing').length;
  const blocked = list.filter(issue => issue?.status === 'blocked').length;
  return {
    done,
    open,
    doing,
    blocked,
    total,
    percent: ratioPercent(done, total),
  };
}
