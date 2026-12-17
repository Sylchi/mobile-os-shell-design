import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONTEXT_APP_IDS,
  ORBIT_CONTEXT,
  buildContextApps,
  resolveContextId,
} from '../client/lib/omnibar-contexts.js';

const registry = [
  { id: 'people' },
  { id: 'calendar' },
  { id: 'mail' },
  { id: 'issues' },
  { id: 'progress' },
  { id: 'console' },
  { id: 'camera' },
];

test('buildContextApps puts recent apps first and tops up from defaults', () => {
  const heads = buildContextApps(['console', 'camera'], { apps: registry, max: 6 });
  assert.deepEqual(
    heads.map(app => app.id),
    ['console', 'camera', 'people', 'calendar', 'mail', 'issues'],
  );
});

test('buildContextApps drops unknown ids, duplicates and caps the rail', () => {
  const heads = buildContextApps(
    ['missing', 'console', 'console', 'people'],
    { apps: registry, max: 4 },
  );
  assert.deepEqual(
    heads.map(app => app.id),
    ['console', 'people', 'calendar', 'mail'],
  );
  assert.deepEqual(
    buildContextApps([], { apps: [], max: 6 }),
    [],
  );
});

test('buildContextApps keeps every default when there are no recents', () => {
  const heads = buildContextApps([], { apps: registry, max: 10 });
  assert.deepEqual(
    heads.map(app => app.id),
    DEFAULT_CONTEXT_APP_IDS,
  );
});

test('resolveContextId only keeps contexts that still have a head', () => {
  const heads = buildContextApps([], { apps: registry, max: 6 });
  assert.equal(resolveContextId(ORBIT_CONTEXT, heads), ORBIT_CONTEXT);
  assert.equal(resolveContextId('', heads), ORBIT_CONTEXT);
  assert.equal(resolveContextId('calendar', heads), 'calendar');
  assert.equal(resolveContextId('missing', heads), ORBIT_CONTEXT);
});
