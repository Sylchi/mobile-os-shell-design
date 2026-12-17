import test from './harness.mjs';
import assert from 'node:assert/strict';

// Keep the state store from opening a cross-tab channel in Node.
globalThis.BroadcastChannel = undefined;

const { createOrbitTools, installOrbitTools } = await import('../client/lib/orbit-tools.js');
const settingsStores = await import('../client/stores/settings.js');

function makeMocks() {
  const omnibar = {
    active: true,
    open: false,
    hidden: true,
    osk: false,
    busy: false,
    busyLabel: '',
    contextId: 'orbit',
    draft: '',
    messages: [],
    contextApps: [
      { id: 'people', label: 'People' },
      { id: 'calendar', label: 'Calendar' },
    ],
    async submit() {
      const question = this.draft;
      this.draft = '';
      if (!question.trim()) return;
      if (question === 'open calendar') {
        this.open = false;
        this.messages = [...this.messages, { id: 1, role: 'user', text: question }];
        return;
      }
      this.messages = [
        ...this.messages,
        { id: 1, role: 'user', text: question },
        {
          id: 2,
          role: 'assistant',
          title: 'OpenCode',
          text: `reply: ${question}`,
          notice: '',
        },
      ];
    },
    setContext(id) {
      this.contextId = id === 'orbit' || this.contextApps.some(app => app.id === id) ? id : 'orbit';
    },
    hide() {
      this.open = false;
      this.hidden = true;
    },
    clearThread() {
      this.messages = [];
    },
    stop() {
      this.busy = false;
    },
    requestUpdate() {},
  };
  const calls = [];
  const shell = {
    locked: false,
    activeApp: null,
    surface: 'home',
    quickPanel: '',
    shadeExpanded: false,
    context: null,
    recentAppIds: [],
    async unlock(method) {
      calls.push(['unlock', method]);
      this.locked = false;
    },
    async lockDevice() {
      calls.push(['lock']);
      this.locked = true;
    },
    launch(id, action) {
      calls.push(['launch', id, action]);
      this.activeApp = id;
      this.surface = 'home';
    },
    goHome() {
      calls.push(['goHome']);
      this.activeApp = null;
      this.surface = 'home';
      this.quickPanel = '';
    },
    back() {
      calls.push(['back']);
      if (this.activeApp) this.activeApp = null;
    },
    openOmnibar() {
      omnibar.open = true;
      omnibar.hidden = false;
    },
    openQuickPanel(kind) {
      this.quickPanel = kind;
    },
    closeQuickPanel() {
      this.quickPanel = '';
    },
    requestUpdate() {},
  };
  return { shell, omnibar, calls };
}

test('installOrbitTools exposes a stable window.orbit API', async () => {
  const target = {};
  const first = installOrbitTools(target);
  assert.equal(target.orbit, first);
  assert.equal(first.version, '1');
  assert.equal(installOrbitTools(target), first);
  assert.equal(typeof first.settings.set, 'function');
  assert.equal(typeof first.apps.open, 'function');
  assert.equal(typeof first.omnibar.ask, 'function');
  assert.equal(typeof first.screenshot, 'function');
  assert.equal(typeof first.chain, 'function');
  assert.equal(typeof first.run, 'function');
  assert.equal(typeof first.call, 'function');
  const names = first.list().map(tool => tool.name);
  for (const name of ['settings.set', 'apps.open', 'omnibar.context', 'ui.shade', 'device.brightness', 'screenshot', 'wait', 'chain']) {
    assert.ok(names.includes(name), `expected tool ${name}`);
  }
});

test('settings tools read, validate, toggle and persist values', async () => {
  const orbit = createOrbitTools({ getShell: () => null, getOmnibar: () => null });
  const original = {
    themeLight: settingsStores.themeLight.get(),
    omnibarOpacity: settingsStores.omnibarOpacity.get(),
    earthBrightness: settingsStores.earthBrightness.get(),
    toggles: structuredClone(settingsStores.toggles.get()),
    earthView: structuredClone(settingsStores.earthView.get()),
  };
  try {
    assert.equal(await orbit.settings.set('theme-light', true), true);
    assert.equal(settingsStores.themeLight.get(), true);
    assert.equal(settingsStores.toggles.get().Dark, false);
    assert.equal(orbit.settings.get('themeLight'), true);

    assert.equal(await orbit.settings.set('Dark', true), true);
    assert.equal(settingsStores.themeLight.get(), false);
    assert.equal(settingsStores.toggles.get().Dark, true);

    assert.equal(await orbit.settings.toggle('Do not disturb'), true);
    assert.equal(orbit.settings.get('toggles.Do not disturb'), true);
    assert.equal(await orbit.settings.set('toggles.Do not disturb', false), false);
    assert.equal(orbit.settings.get('Do not disturb'), false);

    assert.equal(await orbit.settings.set('omnibarOpacity', 200), 80);
    assert.equal(await orbit.settings.set('earthBrightness', 1), 20);

    const view = await orbit.settings.set('earthView', { yaw: 0.5, pitch: 0.2, zoom: 1.2 });
    assert.deepEqual(view, { yaw: 0.5, pitch: 0.2, zoom: 1.2 });
    assert.equal(orbit.settings.get('earthView.zoom'), 1.2);
    const moved = await orbit.settings.set('earthView.zoom', 1.3);
    assert.equal(moved.zoom, 1.3);

    const all = orbit.settings.list();
    assert.equal(all.themeLight, false);
    assert.equal(all.omnibarOpacity, 80);
    assert.ok(Array.isArray(all.hiddenHomeApps));

    await assert.rejects(() => orbit.settings.set('notASetting', true), /Unknown setting/);
    await assert.rejects(() => orbit.settings.set('themeLight', 'maybe'), /expects true or false/);
    await assert.rejects(() => orbit.settings.set('omnibarOpacity', 'abc'), /finite number/);
  } finally {
    settingsStores.themeLight.set(original.themeLight);
    settingsStores.omnibarOpacity.set(original.omnibarOpacity);
    settingsStores.earthBrightness.set(original.earthBrightness);
    settingsStores.toggles.set(original.toggles);
    settingsStores.earthView.set(original.earthView);
  }
});

test('app, ui and omnibar tools drive the shell without opening new windows', async () => {
  const { shell, omnibar, calls } = makeMocks();
  const orbit = createOrbitTools({
    getShell: () => shell,
    getOmnibar: () => omnibar,
    screenshot: async options => ({ ok: true, format: options?.format || 'png', injected: true }),
  });

  const opened = await orbit.apps.open('calendar');
  assert.equal(opened.app, 'calendar');
  assert.equal(shell.activeApp, 'calendar');

  const back = await orbit.apps.back();
  assert.equal(back.activeApp, null);
  assert.ok(calls.some(item => item[0] === 'launch' && item[1] === 'calendar'));

  await orbit.ui.shade(true);
  assert.equal(shell.surface, 'shade');
  assert.equal(shell.shadeExpanded, true);

  await orbit.ui.quickPanel('wifi');
  assert.equal(shell.surface, 'shade');
  assert.equal(shell.quickPanel, 'wifi');

  const state = await orbit.omnibar.open();
  assert.equal(state.open, true);
  assert.equal(omnibar.hidden, false);

  const context = await orbit.omnibar.context('calendar');
  assert.equal(context.contextId, 'calendar');
  await orbit.omnibar.context('orbit');
  assert.equal(omnibar.contextId, 'orbit');

  const reply = await orbit.omnibar.ask('hello');
  assert.equal(reply.reply, 'reply: hello');
  assert.equal(omnibar.messages.length, 2);

  const command = await orbit.omnibar.ask('open calendar');
  assert.equal(command.command, true);

  assert.equal(orbit.omnibar.clear(), true);
  assert.equal(omnibar.messages.length, 0);
  assert.equal(orbit.omnibar.close(), true);
  assert.equal(omnibar.hidden, true);

  const locked = await orbit.ui.lock();
  assert.equal(locked.locked, true);
  const unlocked = await orbit.ui.unlock('cross-platform');
  assert.equal(unlocked.locked, false);

  const shot = await orbit.screenshot({ format: 'jpeg' });
  assert.equal(shot.injected, true);
  assert.equal(shot.format, 'jpeg');

  const snapshot = orbit.state.snapshot();
  assert.equal(snapshot.apps.surface, 'home');
  assert.equal(snapshot.omnibar.contextId, 'orbit');
  assert.ok(snapshot.settings);
  assert.ok(snapshot.device);
});

test('chain and run compose tool calls and functions sequentially', async () => {
  const { shell, omnibar } = makeMocks();
  const orbit = createOrbitTools({
    getShell: () => shell,
    getOmnibar: () => omnibar,
  });
  const results = await orbit.chain(
    ['ui.home'],
    { tool: 'ui.shade', args: [true] },
    'omnibar.open',
    async (previous, api) => {
      assert.equal(previous.length, 3);
      return api.settings.get('earthSpin');
    },
  );
  assert.equal(results.length, 4);
  assert.equal(typeof results[3], 'boolean');
  assert.equal(shell.surface, 'home');

  const ran = await orbit.run((api, value) => api.wait(value).then(() => value + 1), 4);
  assert.equal(ran, 5);

  const called = await orbit.call('apps.open', 'people');
  assert.equal(called.app, 'people');

  await assert.rejects(
    () => orbit.chain(['settings.get', 'earthSpin'], ['not.a.tool']),
    error => {
      assert.match(error.message, /step 2 \(not\.a\.tool\) failed/);
      assert.equal(error.step, 1);
      assert.equal(error.results.length, 1);
      return true;
    },
  );
});
