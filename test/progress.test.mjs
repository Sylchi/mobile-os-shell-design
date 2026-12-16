import test from './harness.mjs';
import assert from 'node:assert/strict';
import { clampProgress, goalPercent, goalProgress, issueProgress, ratioPercent } from '../client/lib/progress.js';

test('clampProgress keeps percentages within bounds', () => {
  assert.equal(clampProgress(null), 0);
  assert.equal(clampProgress(-4), 0);
  assert.equal(clampProgress(42.4), 42.4);
  assert.equal(clampProgress(120), 100);
  assert.equal(clampProgress(120, 60), 60);
});

test('ratioPercent rounds consistently and tolerates empty totals', () => {
  assert.equal(ratioPercent(0, 0), 0);
  assert.equal(ratioPercent(1, 3), 33);
  assert.equal(ratioPercent(2, 3), 67);
  assert.equal(ratioPercent(4, 2), 100);
});

test('issueProgress counts every status and shares percentage math', () => {
  const issues = [
    { status: 'open' },
    { status: 'doing' },
    { status: 'blocked' },
    { status: 'done' },
    { status: 'done' },
  ];
  assert.deepEqual(issueProgress(issues), {
    done: 2,
    open: 3,
    doing: 1,
    blocked: 1,
    total: 5,
    percent: 40,
  });
  assert.equal(issueProgress([]).percent, 0);
});

test('goalProgress aggregates goal targets and clamps values', () => {
  const goals = [
    { current: 5, target: 10 },
    { current: 20, target: 10 },
    { current: 1.5, target: 4.5 },
  ];
  const summary = goalProgress(goals);
  assert.equal(summary.goals, 3);
  assert.equal(summary.current, 16.5);
  assert.equal(summary.target, 24.5);
  assert.equal(summary.percent, ratioPercent(16.5, 24.5));
  assert.equal(goalPercent(goals[0]), 50);
  assert.equal(goalPercent({ current: 3, target: 0 }), 0);
});
