/**
 * Window-context automation tools exposed as `window.orbit`.
 *
 * The Console app evaluates in the shell's page realm, so anything installed
 * here is also callable from DevTools: read/write every durable setting,
 * control radios/notifications, drive the shell and omnibar contexts, snapshot
 * state, capture a screenshot through the configured CDP endpoint, and chain
 * actions in one call without repeating boilerplate.
 */
import { canonicalAppId, appById, apps } from '../app-registry.js';
import {
  accent,
  allowNotifications,
  browserBookmarks,
  clockAlarms,
  dismissedNotifications,
  earthBrightness,
  earthSpin,
  earthView,
  floatingLayout,
  hiddenHomeApps,
  homeWidget,
  navMode,
  notificationsClearedAt,
  omnibarOpacity,
  phoneFavorites,
  phoneRecentCalls,
  reduceMotion,
  resetEarthView,
  screenTimeout,
  setEarthBrightness,
  setEarthSpin,
  setEarthView,
  setOmnibarOpacity,
  setToggleValue,
  showHomeLabels,
  showLockNotifications,
  themeLight,
  toggles,
  toggleQuick,
  wallpaper,
  zoomEarth,
} from '../stores/settings.js';
import {
  applyBrightness,
  applyVolume,
  bluetoothState,
  brightness,
  brightnessNote,
  busOnline,
  clearNotifications,
  connectBluetoothDevice,
  connectWifi,
  currentDay,
  dateLabel,
  disconnectBluetoothDevice,
  disconnectWifi,
  dismissNotification,
  forgetBluetooth,
  loadBluetooth,
  loadWifi,
  notifications,
  pairBluetooth,
  pushNotification,
  scanBluetooth,
  scanWifi,
  setBluetoothPower,
  setWifiPower,
  stats,
  systemInfo,
  time,
  volume,
  volumeNote,
  wifiState,
} from '../stores/device.js';
import { connectCdp, listCdpTargets } from './cdp.js';
import { transportConfig } from './transport.js';
import { ORBIT_CONTEXT, resolveContextId } from './omnibar-contexts.js';

const TOOL_VERSION = '1';
const QUICK_LABELS = ['Wi-Fi', 'Bluetooth', 'Airplane mode', 'Do not disturb', 'Dark'];
const SHADE_SURFACES = ['home', 'drawer', 'recents', 'shade', 'edit'];

const SETTING_STORES = {
  accent,
  wallpaper,
  navMode,
  themeLight,
  homeWidget,
  hiddenHomeApps,
  floatingLayout,
  toggles,
  reduceMotion,
  showLockNotifications,
  allowNotifications,
  screenTimeout,
  dismissedNotifications,
  notificationsClearedAt,
  phoneFavorites,
  phoneRecentCalls,
  browserBookmarks,
  clockAlarms,
  showHomeLabels,
  omnibarOpacity,
  earthBrightness,
  earthSpin,
  earthView,
};

const SETTING_ALIASES = {
  'theme-light': 'themeLight',
  'nav-mode': 'navMode',
  'home-widget': 'homeWidget',
  'hidden-home-apps': 'hiddenHomeApps',
  'floating-layout': 'floatingLayout',
  'quick-toggles': 'toggles',
  'reduce-motion': 'reduceMotion',
  'show-lock-notifications': 'showLockNotifications',
  'allow-notifications': 'allowNotifications',
  'screen-timeout': 'screenTimeout',
  'notifications-dismissed': 'dismissedNotifications',
  'notifications-cleared-at': 'notificationsClearedAt',
  'phone-favorites': 'phoneFavorites',
  'phone-recent-calls': 'phoneRecentCalls',
  'browser-bookmarks': 'browserBookmarks',
  'clock-alarms': 'clockAlarms',
  'show-home-labels': 'showHomeLabels',
  'omnibar-opacity': 'omnibarOpacity',
  'earth-brightness': 'earthBrightness',
  'earth-spin': 'earthSpin',
  'earth-view': 'earthView',
};

function cloneValue(value) {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch {
    // Fall through to JSON for values structuredClone cannot copy.
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function resolveSettingKey(raw) {
  const key = String(raw ?? '').trim();
  if (!key) throw new Error('A setting key is required.');
  if (Object.hasOwn(SETTING_STORES, key)) return key;
  if (Object.hasOwn(SETTING_ALIASES, key)) return SETTING_ALIASES[key];
  const lower = key.toLowerCase();
  if (Object.hasOwn(SETTING_ALIASES, lower)) return SETTING_ALIASES[lower];
  const matched = Object.keys(SETTING_STORES).find(name => name.toLowerCase() === lower);
  return matched ?? '';
}

function resolveToggleLabel(raw) {
  const wanted = String(raw ?? '').trim().toLowerCase();
  if (!wanted) return '';
  const known = [...new Set([...QUICK_LABELS, ...Object.keys(toggles.get() ?? {})])];
  return known.find(label => label.toLowerCase() === wanted) ?? '';
}

function quickLabelValue(label) {
  if (label === 'Wi-Fi') return Boolean(wifiState.get().powered);
  if (label === 'Bluetooth') return Boolean(bluetoothState.get().powered);
  return Boolean(toggles.get()?.[label]);
}

function readPath(value, parts) {
  let current = value;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part)) {
      throw new Error(`Unknown setting path: ${parts.join('.')}`);
    }
    current = current[part];
  }
  return current;
}

function writePath(value, parts, next) {
  const root = cloneValue(value);
  if (!root || typeof root !== 'object') {
    throw new Error(`Cannot set nested path on a non-object setting.`);
  }
  let current = root;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!current[part] || typeof current[part] !== 'object') current[part] = {};
    current = current[part];
  }
  current[parts[parts.length - 1]] = next;
  return root;
}

function pushBoolean(value, key) {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${key} expects true or false.`);
}

function pushNumber(value, key, { min = -Infinity, max = Infinity } = {}) {
  const next = Number(value);
  if (!Number.isFinite(next)) throw new Error(`${key} expects a finite number.`);
  if (next < min || next > max) throw new Error(`${key} must be between ${min} and ${max}.`);
  return next;
}

function cloneSettings() {
  const out = {};
  for (const [key, store] of Object.entries(SETTING_STORES)) out[key] = cloneValue(store.get());
  return out;
}

function deviceSnapshot() {
  const wifi = wifiState.get();
  const bluetooth = bluetoothState.get();
  return {
    system: cloneValue(systemInfo.get()),
    stats: cloneValue(stats.get()),
    busOnline: Boolean(busOnline.get()),
    brightness: brightness.get(),
    brightnessNote: brightnessNote.get(),
    volume: volume.get(),
    volumeNote: volumeNote.get(),
    wifi: cloneValue(wifi),
    bluetooth: cloneValue(bluetooth),
    notifications: cloneValue(notifications.get()),
    time: time.get(),
    date: dateLabel.get(),
    day: currentDay.get(),
  };
}

function wait(ms = 0) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise(resolve => setTimeout(resolve, delay));
}

async function nextFrame() {
  if (typeof requestAnimationFrame !== 'function') return;
  await new Promise(resolve => requestAnimationFrame(() => resolve()));
}

async function settle(shell, frames = 2) {
  if (shell?.updateComplete) await shell.updateComplete;
  for (let index = 0; index < frames; index += 1) await nextFrame();
  if (shell?.updateComplete) await shell.updateComplete;
}

function defaultGetShell() {
  if (typeof document === 'undefined') return null;
  return document.querySelector('orbit-os');
}

function defaultGetOmnibar(shell) {
  if (shell?.querySelector) {
    const found = shell.querySelector('orbit-omnibar');
    if (found) return found;
  }
  if (typeof document === 'undefined') return null;
  return document.querySelector('orbit-omnibar');
}

function requireShell(getShell) {
  const shell = getShell();
  if (!shell) throw new Error('The Orbit shell is not mounted.');
  return shell;
}

function requireOmnibar(getShell, getOmnibar) {
  const shell = requireShell(getShell);
  const omnibar = getOmnibar(shell);
  if (!omnibar) throw new Error('The omnibar is not mounted.');
  return { shell, omnibar };
}

function parseShotFormat(value) {
  const format = String(value || 'png').toLowerCase();
  if (format !== 'png' && format !== 'jpeg') {
    throw new Error('Screenshot format must be "png" or "jpeg".');
  }
  return format;
}

function triggerDownload(dataUrl, filename) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new Error('Downloads are only available in the browser page.');
  }
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
}

async function captureScreenshot(options = {}) {
  const format = parseShotFormat(options.format);
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || 8000);
  const cdpUrl = options.cdpUrl || transportConfig().cdpUrl;
  const quality =
    format === 'jpeg' && options.quality != null
      ? Math.max(0, Math.min(100, Math.round(Number(options.quality) || 0)))
      : undefined;
  const includeData = options.includeData !== false;
  const download = options.download === true;

  let connection = null;
  try {
    const targets = await listCdpTargets(cdpUrl, { timeoutMs });
    const pages = targets.filter(target => target?.type === 'page' && target.webSocketDebuggerUrl);
    const here = typeof location !== 'undefined' ? location.href : '';
    const target =
      pages.find(item => item.url === here) ??
      pages[0] ??
      targets.find(item => item.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) {
      throw new Error('No CDP page target with a WebSocket URL was found.');
    }
    connection = await connectCdp(target.webSocketDebuggerUrl, { timeoutMs });
    const params = { format, fromSurface: true };
    if (quality !== undefined) params.quality = quality;
    const shot = await connection.send('Page.captureScreenshot', params, { timeoutMs });
    if (!shot?.data) throw new Error('CDP returned an empty screenshot.');
    const base64 = shot.data;
    const dataUrl = `data:image/${format};base64,${base64}`;
    if (download) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      triggerDownload(dataUrl, `orbit-screenshot-${stamp}.${format === 'jpeg' ? 'jpg' : 'png'}`);
    }
    return {
      ok: true,
      format,
      bytes: Math.floor((base64.length * 3) / 4),
      target: { id: target.id ?? null, url: target.url ?? '' },
      downloaded: download,
      ...(includeData ? { base64, dataUrl } : {}),
    };
  } catch (error) {
    const wrapped = new Error(
      `Screenshot failed via CDP at ${cdpUrl}: ${error?.message ?? error}. ` +
        'Start Chromium with --remote-debugging-port=9222 (and allow this page origin) to enable screenshots.'
    );
    wrapped.code = error?.code || 'SCREENSHOT_FAILED';
    wrapped.cause = error;
    throw wrapped;
  } finally {
    connection?.close?.();
  }
}

const TOOL_DESCRIPTIONS = {
  'settings.list': 'Read every durable shell setting and quick toggle.',
  'settings.get': 'Read one setting (camel key, storage key or quick label).',
  'settings.set': 'Update one setting or dotted path, validated and persisted.',
  'settings.toggle': 'Flip a boolean setting or quick toggle label.',
  'settings.theme': 'Set appearance to "light" or "dark".',
  'apps.list': 'List installable apps with ids, labels and icons.',
  'apps.current': 'Read the currently open app and shell surface.',
  'apps.open': 'Launch an app by id (optional action argument).',
  'apps.home': 'Return to the home surface and unmount the app.',
  'apps.back': 'Run the shell back gesture/action.',
  'omnibar.open': 'Open the omnibar surface.',
  'omnibar.close': 'Hide/close the omnibar.',
  'omnibar.context': 'Switch the omnibar to an app context (or orbit).',
  'omnibar.ask': 'Ask Orbit through the omnibar; waits for the reply by default.',
  'omnibar.clear': 'Clear the current conversation thread.',
  'omnibar.stop': 'Stop an in-flight assistant reply.',
  'omnibar.state': 'Read the omnibar open/context/busy state.',
  'ui.surface': 'Jump to a shell surface: home, drawer, recents, shade, edit.',
  'ui.home': 'Go home.',
  'ui.drawer': 'Open the app drawer.',
  'ui.recents': 'Open the recent apps surface.',
  'ui.shade': 'Open the notification shade (optionally expanded).',
  'ui.quickPanel': 'Open the wifi or bluetooth quick panel (empty closes it).',
  'ui.lock': 'Lock the shell.',
  'ui.unlock': 'Unlock with the passkey or built-in demo unlock.',
  'ui.closeContext': 'Close the app context menu if open.',
  'device.state': 'Snapshot device, radio, notification and clock state.',
  'device.brightness': 'Set display brightness (1-100).',
  'device.volume': 'Set output volume (0-100).',
  'wifi.power': 'Turn Wi-Fi on or off.',
  'wifi.scan': 'Scan for nearby Wi-Fi networks.',
  'wifi.connect': 'Join a Wi-Fi network (ssid, password).',
  'wifi.disconnect': 'Disconnect the current Wi-Fi network.',
  'wifi.refresh': 'Reload Wi-Fi status from the bridge.',
  'bluetooth.power': 'Turn Bluetooth on or off.',
  'bluetooth.scan': 'Scan for nearby Bluetooth devices.',
  'bluetooth.pair': 'Pair a Bluetooth device by address.',
  'bluetooth.connect': 'Connect a paired Bluetooth device by address.',
  'bluetooth.disconnect': 'Disconnect a Bluetooth device by address.',
  'bluetooth.forget': 'Forget/unpair a Bluetooth device by address.',
  'bluetooth.refresh': 'Reload Bluetooth status from the bridge.',
  'notifications.list': 'List current notifications.',
  'notifications.add': 'Push a local notification (app, title, text).',
  'notifications.clear': 'Clear all notifications.',
  'notifications.dismiss': 'Dismiss one notification by id.',
  'state.snapshot': 'Capture settings, device, shell and omnibar state.',
  wait: 'Wait for a number of milliseconds.',
  screenshot: 'Capture the page via CDP; optional download or format/quality.',
  run: 'Run a function with the orbit API and await its result.',
  chain: 'Run tool steps/functions sequentially and return their results.',
};

export function createOrbitTools(options = {}) {
  const getShell = typeof options.getShell === 'function' ? options.getShell : defaultGetShell;
  const getOmnibar =
    typeof options.getOmnibar === 'function'
      ? options.getOmnibar
      : shell => defaultGetOmnibar(shell);
  const screenshot =
    typeof options.screenshot === 'function' ? options.screenshot : captureScreenshot;

  const settings = {
    list() {
      return cloneSettings();
    },

    get(key) {
      const raw = String(key ?? '').trim();
      const label = resolveToggleLabel(raw);
      if (label && !raw.includes('.') && !resolveSettingKey(raw)) {
        return quickLabelValue(label);
      }
      const [root, ...parts] = raw.split('.');
      const canonical = resolveSettingKey(root);
      if (!canonical) throw new Error(`Unknown setting: ${raw}`);
      const value = SETTING_STORES[canonical].get();
      return cloneValue(parts.length ? readPath(value, parts) : value);
    },

    async set(key, value) {
      const raw = String(key ?? '').trim();
      if (!raw) throw new Error('A setting key is required.');
      const [root, ...parts] = raw.split('.');

      if (parts.length) {
        const canonical = resolveSettingKey(root);
        if (!canonical) throw new Error(`Unknown setting: ${raw}`);
        if (canonical === 'toggles' && parts.length === 1) {
          const label = resolveToggleLabel(parts[0]);
          if (!label) throw new Error(`Unknown quick toggle: ${parts[0]}`);
          return await settings.set(label, value);
        }
        const current = SETTING_STORES[canonical].get();
        const next = writePath(current, parts, value);
        return await settings.set(canonical, next);
      }

      const label = resolveToggleLabel(raw);
      if (label && !resolveSettingKey(raw)) {
        return await setQuickLabel(label, value);
      }

      const canonical = resolveSettingKey(raw);
      if (!canonical) throw new Error(`Unknown setting: ${raw}`);
      const next = applySetting(canonical, value);
      return cloneValue(next);
    },

    async toggle(key) {
      const raw = String(key ?? '').trim();
      const label = resolveToggleLabel(raw);
      if (label) {
        const current = quickLabelValue(label);
        await setQuickLabel(label, !current);
        return !current;
      }
      const canonical = resolveSettingKey(raw);
      if (!canonical) throw new Error(`Unknown setting: ${raw}`);
      const current = SETTING_STORES[canonical].get();
      if (typeof current !== 'boolean') throw new Error(`${canonical} is not a boolean setting.`);
      return await settings.set(canonical, !current);
    },
  };

  async function setQuickLabel(label, value) {
    const enabled = pushBoolean(value, label);
    if (label === 'Wi-Fi') {
      const result = await setWifiPower(enabled);
      if (result?.ok === false) throw new Error(result.error || 'Wi-Fi power could not be changed.');
      return enabled;
    }
    if (label === 'Bluetooth') {
      const result = await setBluetoothPower(enabled);
      if (result?.ok === false) throw new Error(result.error || 'Bluetooth power could not be changed.');
      return enabled;
    }
    if (label === 'Airplane mode') {
      setToggleValue('Airplane mode', enabled);
      const [wifi, bluetooth] = await Promise.all([setWifiPower(!enabled), setBluetoothPower(!enabled)]);
      if (wifi?.ok === false) throw new Error(wifi.error || 'Wi-Fi power could not be changed.');
      if (bluetooth?.ok === false) throw new Error(bluetooth.error || 'Bluetooth power could not be changed.');
      return enabled;
    }
    if (label === 'Dark') {
      setToggleValue('Dark', enabled);
      themeLight.set(!enabled);
      return enabled;
    }
    setToggleValue(label, enabled);
    return enabled;
  }

  function applySetting(canonical, value) {
    switch (canonical) {
      case 'themeLight': {
        const light = pushBoolean(value, canonical);
        themeLight.set(light);
        setToggleValue('Dark', !light);
        return light;
      }
      case 'toggles': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('toggles expects an object of quick-toggle labels.');
        }
        const next = { ...toggles.get() };
        for (const [label, raw] of Object.entries(value)) {
          const resolved = resolveToggleLabel(label) || label;
          next[resolved] = pushBoolean(raw, `toggles.${label}`);
        }
        toggles.set(next);
        if (Object.hasOwn(next, 'Dark')) themeLight.set(!next.Dark);
        return cloneValue(next);
      }
      case 'omnibarOpacity': {
        setOmnibarOpacity(pushNumber(value, canonical));
        return omnibarOpacity.get();
      }
      case 'earthBrightness': {
        setEarthBrightness(pushNumber(value, canonical));
        return earthBrightness.get();
      }
      case 'earthSpin': {
        setEarthSpin(pushBoolean(value, canonical));
        return earthSpin.get();
      }
      case 'earthView': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('earthView expects an object ({ yaw, pitch, zoom }).');
        }
        setEarthView(value);
        return cloneValue(earthView.get());
      }
      case 'navMode':
      case 'accent':
      case 'wallpaper': {
        if (typeof value !== 'string') throw new Error(`${canonical} expects a string.`);
        SETTING_STORES[canonical].set(value);
        return value;
      }
      case 'screenTimeout': {
        const seconds = pushNumber(value, canonical, { min: 1, max: 3600 });
        screenTimeout.set(Math.round(seconds));
        return screenTimeout.get();
      }
      case 'hiddenHomeApps':
      case 'dismissedNotifications':
      case 'phoneFavorites':
      case 'phoneRecentCalls':
      case 'browserBookmarks':
      case 'clockAlarms': {
        if (!Array.isArray(value)) throw new Error(`${canonical} expects an array.`);
        SETTING_STORES[canonical].set(cloneValue(value));
        return cloneValue(SETTING_STORES[canonical].get());
      }
      case 'floatingLayout': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('floatingLayout expects an object.');
        }
        floatingLayout.set(cloneValue(value));
        return cloneValue(floatingLayout.get());
      }
      case 'reduceMotion':
      case 'showLockNotifications':
      case 'allowNotifications':
      case 'showHomeLabels':
      case 'homeWidget': {
        const next = pushBoolean(value, canonical);
        SETTING_STORES[canonical].set(next);
        return next;
      }
      case 'notificationsClearedAt': {
        if (value === null || value === undefined || value === '') {
          notificationsClearedAt.set(null);
          return null;
        }
        const at = String(value);
        if (Number.isNaN(Date.parse(at))) throw new Error('notificationsClearedAt expects an ISO date or null.');
        notificationsClearedAt.set(at);
        return at;
      }
      default:
        throw new Error(`No setter is available for setting: ${canonical}`);
    }
  }

  const appsApi = {
    list() {
      return apps.map(app => ({ ...app }));
    },

    current() {
      const shell = requireShell(getShell);
      return {
        activeApp: shell.activeApp ?? null,
        surface: shell.surface ?? 'home',
        quickPanel: shell.quickPanel ?? '',
        contextApp: shell.context?.id ?? null,
      };
    },

    async open(id, action = '') {
      const shell = requireShell(getShell);
      const canonical = canonicalAppId(String(id ?? '').trim());
      if (!appById(canonical)) throw new Error(`Unknown app: ${id}`);
      shell.launch(canonical, action);
      await settle(shell, 2);
      return { ok: true, app: canonical, activeApp: shell.activeApp ?? canonical };
    },

    async home() {
      const shell = requireShell(getShell);
      shell.goHome();
      await settle(shell, 2);
      return { ok: true, activeApp: null, surface: shell.surface };
    },

    async back() {
      const shell = requireShell(getShell);
      shell.back();
      await settle(shell, 2);
      return { ok: true, activeApp: shell.activeApp ?? null, surface: shell.surface };
    },
  };

  async function openOmnibarInternal() {
    const shell = requireShell(getShell);
    if (shell.locked) throw new Error('Unlock the shell before opening the omnibar.');
    if (shell.activeApp || (shell.surface !== 'home' && shell.surface !== 'edit')) {
      shell.goHome();
      await settle(shell, 1);
    }
    shell.openOmnibar();
    await settle(shell, 2);
    const omnibar = getOmnibar(shell);
    if (!omnibar) throw new Error('The omnibar is not mounted.');
    if (!omnibar.open || omnibar.hidden) {
      omnibar.hidden = false;
      omnibar.open = true;
      omnibar.requestUpdate?.();
      await settle(shell, 1);
    }
    return { shell, omnibar };
  }

  function omnibarSnapshot(omnibar) {
    return {
      active: Boolean(omnibar.active),
      open: Boolean(omnibar.open),
      hidden: Boolean(omnibar.hidden),
      osk: Boolean(omnibar.osk),
      busy: Boolean(omnibar.busy),
      busyLabel: omnibar.busyLabel || '',
      contextId: omnibar.contextId || ORBIT_CONTEXT,
      contexts: Array.isArray(omnibar.contextApps)
        ? omnibar.contextApps.map(app => app.id)
        : [],
      messages: Array.isArray(omnibar.messages) ? omnibar.messages.length : 0,
      draft: String(omnibar.draft ?? ''),
    };
  }

  const omnibarApi = {
    async open() {
      const { omnibar } = await openOmnibarInternal();
      return omnibarSnapshot(omnibar);
    },

    close() {
      const { omnibar } = requireOmnibar(getShell, getOmnibar);
      omnibar.hide?.();
      return true;
    },

    async context(id) {
      const raw = String(id ?? ORBIT_CONTEXT).trim() || ORBIT_CONTEXT;
      const { shell, omnibar } = await openOmnibarInternal();
      const canonical = canonicalAppId(raw);
      const target = raw === ORBIT_CONTEXT ? ORBIT_CONTEXT : canonical;
      if (
        target !== ORBIT_CONTEXT &&
        appById(target) &&
        !omnibar.contextApps?.some(app => app.id === target)
      ) {
        const recent = Array.isArray(shell.recentAppIds) ? shell.recentAppIds : [];
        shell.recentAppIds = [target, ...recent.filter(item => item !== target)];
        shell.requestUpdate?.();
        await settle(shell, 2);
      }
      const desired = resolveContextId(target, omnibar.contextApps ?? []);
      omnibar.setContext(desired);
      await settle(shell, 1);
      return { ok: true, contextId: omnibar.contextId, contexts: omnibarSnapshot(omnibar).contexts };
    },

    async ask(question, { wait: waitForReply = true } = {}) {
      const text = String(question ?? '').trim();
      if (!text) throw new Error('A question is required.');
      const { shell, omnibar } = await openOmnibarInternal();
      if (omnibar.busy) throw new Error('The omnibar is already busy with another reply.');
      const before = Array.isArray(omnibar.messages) ? omnibar.messages.length : 0;
      const beforeIds = new Set((Array.isArray(omnibar.messages) ? omnibar.messages : []).map(item => item.id));
      omnibar.draft = text;
      const submission = omnibar.submit();
      if (!waitForReply) {
        Promise.resolve(submission).catch(() => {});
        return { ok: true, started: true };
      }
      await submission;
      await settle(shell, 1);
      const afterMessages = Array.isArray(omnibar.messages) ? omnibar.messages : [];
      const added = afterMessages.filter(message => !beforeIds.has(message.id));
      const reply = [...added].reverse().find(message => message.role === 'assistant');
      if (!reply) {
        return {
          ok: true,
          command: true,
          messagesAdded: Math.max(0, afterMessages.length - before),
        };
      }
      return {
        ok: true,
        command: false,
        title: reply.title || '',
        reply: reply.text || '',
        notice: reply.notice || '',
        messageId: reply.id ?? null,
      };
    },

    clear() {
      const { omnibar } = requireOmnibar(getShell, getOmnibar);
      omnibar.clearThread?.();
      return true;
    },

    stop() {
      const { omnibar } = requireOmnibar(getShell, getOmnibar);
      omnibar.stop?.();
      return true;
    },

    state() {
      const { omnibar } = requireOmnibar(getShell, getOmnibar);
      return omnibarSnapshot(omnibar);
    },
  };

  async function setSurface(name) {
    const shell = requireShell(getShell);
    const surface = String(name ?? '').trim();
    if (!SHADE_SURFACES.includes(surface)) {
      throw new Error(`Surface must be one of: ${SHADE_SURFACES.join(', ')}.`);
    }
    if (shell.activeApp) shell.goHome();
    shell.surface = surface;
    if (surface === 'shade') {
      shell.shadeExpanded = false;
      shell.quickPanel = '';
    }
    shell.requestUpdate?.();
    await settle(shell, 2);
    return { ok: true, surface: shell.surface };
  }

  const ui = {
    surface: setSurface,

    async home() {
      const shell = requireShell(getShell);
      shell.goHome();
      await settle(shell, 2);
      return { ok: true, surface: shell.surface };
    },

    async drawer() {
      const shell = requireShell(getShell);
      if (shell.activeApp) shell.goHome();
      shell.surface = 'drawer';
      shell.requestUpdate?.();
      await settle(shell, 2);
      return { ok: true, surface: shell.surface };
    },

    async recents() {
      const shell = requireShell(getShell);
      if (shell.activeApp) shell.goHome();
      shell.surface = 'recents';
      shell.requestUpdate?.();
      await settle(shell, 2);
      return { ok: true, surface: shell.surface };
    },

    async shade(expanded = false) {
      const shell = requireShell(getShell);
      if (shell.activeApp) shell.goHome();
      shell.surface = 'shade';
      shell.shadeExpanded = Boolean(expanded);
      shell.quickPanel = '';
      shell.requestUpdate?.();
      await settle(shell, 2);
      return { ok: true, surface: shell.surface, expanded: Boolean(shell.shadeExpanded) };
    },

    async quickPanel(kind = 'wifi') {
      const shell = requireShell(getShell);
      const normalized = String(kind ?? '').trim().toLowerCase();
      if (!normalized) {
        shell.closeQuickPanel?.();
        return { ok: true, quickPanel: '' };
      }
      if (normalized !== 'wifi' && normalized !== 'bluetooth') {
        throw new Error('quickPanel expects "wifi", "bluetooth" or an empty value.');
      }
      if (shell.activeApp) shell.goHome();
      shell.surface = 'shade';
      shell.shadeExpanded = false;
      shell.openQuickPanel?.(normalized);
      await settle(shell, 2);
      return { ok: true, surface: shell.surface, quickPanel: shell.quickPanel };
    },

    async lock() {
      const shell = requireShell(getShell);
      await shell.lockDevice?.();
      await settle(shell, 1);
      return { ok: true, locked: Boolean(shell.locked) };
    },

    async unlock(method = 'platform') {
      const shell = requireShell(getShell);
      await shell.unlock?.(method === 'cross-platform' ? 'cross-platform' : 'platform');
      await settle(shell, 1);
      return { ok: !shell.locked, locked: Boolean(shell.locked), error: shell.authError || '' };
    },

    closeContext() {
      const shell = requireShell(getShell);
      shell.context = null;
      shell.requestUpdate?.();
      return true;
    },
  };

  const deviceApi = {
    state() {
      return deviceSnapshot();
    },

    brightness(percent) {
      applyBrightness(pushNumber(percent, 'brightness', { min: 1, max: 100 }));
      return brightness.get();
    },

    volume(percent) {
      applyVolume(pushNumber(percent, 'volume', { min: 0, max: 100 }));
      return volume.get();
    },
  };

  const wifi = {
    async power(on) {
      const result = await setWifiPower(Boolean(on));
      if (result?.ok === false) throw new Error(result.error || 'Wi-Fi power could not be changed.');
      return Boolean(wifiState.get().powered);
    },

    async scan() {
      await scanWifi();
      return cloneValue(wifiState.get());
    },

    async connect(ssid, password = '') {
      const name = String(ssid ?? '').trim();
      if (!name) throw new Error('An SSID is required.');
      const result = await connectWifi(name, password || undefined);
      if (result?.ok === false) throw new Error(result.error || `Could not join ${name}.`);
      return { ok: true, wifi: cloneValue(wifiState.get()) };
    },

    async disconnect() {
      const result = await disconnectWifi();
      if (result?.ok === false) throw new Error(result.error || 'Could not disconnect Wi-Fi.');
      return { ok: true, wifi: cloneValue(wifiState.get()) };
    },

    async refresh() {
      await loadWifi();
      return cloneValue(wifiState.get());
    },
  };

  const bluetooth = {
    async power(on) {
      const result = await setBluetoothPower(Boolean(on));
      if (result?.ok === false) throw new Error(result.error || 'Bluetooth power could not be changed.');
      return Boolean(bluetoothState.get().powered);
    },

    async scan() {
      await scanBluetooth();
      return cloneValue(bluetoothState.get());
    },

    async pair(address) {
      const target = String(address ?? '').trim();
      if (!target) throw new Error('A Bluetooth address is required.');
      const result = await pairBluetooth(target);
      if (result?.ok === false) throw new Error(result.error || `Could not pair ${target}.`);
      return { ok: true, bluetooth: cloneValue(bluetoothState.get()) };
    },

    async connect(address) {
      const target = String(address ?? '').trim();
      if (!target) throw new Error('A Bluetooth address is required.');
      const result = await connectBluetoothDevice(target);
      if (result?.ok === false) throw new Error(result.error || `Could not connect ${target}.`);
      return { ok: true, bluetooth: cloneValue(bluetoothState.get()) };
    },

    async disconnect(address) {
      const target = String(address ?? '').trim();
      if (!target) throw new Error('A Bluetooth address is required.');
      const result = await disconnectBluetoothDevice(target);
      if (result?.ok === false) throw new Error(result.error || `Could not disconnect ${target}.`);
      return { ok: true, bluetooth: cloneValue(bluetoothState.get()) };
    },

    async forget(address) {
      const target = String(address ?? '').trim();
      if (!target) throw new Error('A Bluetooth address is required.');
      const result = await forgetBluetooth(target);
      if (result?.ok === false) throw new Error(result.error || `Could not remove ${target}.`);
      return { ok: true, bluetooth: cloneValue(bluetoothState.get()) };
    },

    async refresh() {
      await loadBluetooth();
      return cloneValue(bluetoothState.get());
    },
  };

  const notificationsApi = {
    list() {
      return cloneValue(notifications.get());
    },

    add(app, title, text = '') {
      const appName = String(app ?? 'Orbit').trim() || 'Orbit';
      const heading = String(title ?? '').trim();
      if (!heading) throw new Error('A notification title is required.');
      const stamp = typeof time !== 'undefined' ? time.get() : '';
      pushNotification(appName, heading, String(text ?? ''), stamp);
      return cloneValue(notifications.get()[0] ?? null);
    },

    clear() {
      clearNotifications();
      return [];
    },

    dismiss(id) {
      dismissNotification(id);
      return cloneValue(notifications.get());
    },
  };

  const state = {
    snapshot() {
      const shell = getShell();
      const omnibar = shell ? getOmnibar(shell) : null;
      return {
        capturedAt: new Date().toISOString(),
        settings: cloneSettings(),
        device: deviceSnapshot(),
        apps: {
          active: shell?.activeApp ?? null,
          recent: [...(shell?.recentAppIds ?? [])],
          surface: shell?.surface ?? null,
          quickPanel: shell?.quickPanel ?? null,
          shadeExpanded: Boolean(shell?.shadeExpanded),
          locked: Boolean(shell?.locked),
          contextApp: shell?.context?.id ?? null,
        },
        omnibar: omnibar ? omnibarSnapshot(omnibar) : null,
        location:
          typeof location !== 'undefined'
            ? { href: location.href, pathname: location.pathname }
            : null,
      };
    },
  };

  // Small conveniences for fast console chains.
  settings.theme = mode => {
    const light = String(mode).toLowerCase() === 'light';
    if (!light && String(mode).toLowerCase() !== 'dark') {
      throw new Error('settings.theme expects "light" or "dark".');
    }
    return settings.set('themeLight', light);
  };
  settings.earth = {
    brightness: value => settings.set('earthBrightness', value),
    spin: value => settings.set('earthSpin', value),
    view: patch => settings.set('earthView', patch),
    zoom: delta => { zoomEarth(Number(delta) || 0); return cloneValue(earthView.get()); },
    reset: () => cloneValue(resetEarthView()),
  };

  const namespaces = {
    settings,
    apps: appsApi,
    omnibar: omnibarApi,
    ui,
    device: deviceApi,
    wifi,
    bluetooth,
    notifications: notificationsApi,
    state,
  };

  const direct = {
    ...namespaces,
    wait,
    screenshot,
  };

  const toolRegistry = new Map();
  for (const [namespace, methods] of Object.entries(namespaces)) {
    for (const [name, fn] of Object.entries(methods)) {
      if (typeof fn === 'function') toolRegistry.set(`${namespace}.${name}`, fn);
    }
  }
  toolRegistry.set('wait', wait);
  toolRegistry.set('screenshot', screenshot);
  toolRegistry.set('chain', chain);
  toolRegistry.set('run', run);

  function list() {
    return [...toolRegistry.keys()]
      .sort()
      .map(name => ({ name, description: TOOL_DESCRIPTIONS[name] || '' }));
  }

  async function call(name, ...args) {
    const key = String(name ?? '').trim();
    const tool = toolRegistry.get(key);
    if (!tool) {
      throw new Error(`Unknown orbit tool: ${name}. Available: ${[...toolRegistry.keys()].sort().join(', ')}`);
    }
    return await tool(...args);
  }

  function normalizeStep(step) {
    if (typeof step === 'function') return { fn: step };
    if (typeof step === 'string') return { tool: step, args: [] };
    if (Array.isArray(step)) {
      if (!step.length || typeof step[0] !== 'string') {
        throw new Error('Array steps must start with a tool name, e.g. ["settings.set", "themeLight", true].');
      }
      return { tool: step[0], args: step.slice(1) };
    }
    if (step && typeof step === 'object') {
      const tool = step.tool ?? step.call ?? step.name;
      if (typeof tool !== 'string' || !tool.trim()) {
        throw new Error('Object steps need a "tool" name and optional "args".');
      }
      const args =
        step.args === undefined
          ? []
          : Array.isArray(step.args)
            ? step.args
            : [step.args];
      return { tool, args };
    }
    throw new Error('Chain steps must be tool arrays, tool names, objects or functions.');
  }

  let api;
  async function chain(...steps) {
    const results = [];
    for (let index = 0; index < steps.length; index += 1) {
      let normalized;
      try {
        normalized = normalizeStep(steps[index]);
      } catch (error) {
        error.message = `orbit.chain step ${index + 1}: ${error.message}`;
        throw error;
      }
      try {
        if (normalized.fn) {
          results.push(await normalized.fn(results, api));
        } else {
          results.push(await call(normalized.tool, ...normalized.args));
        }
      } catch (error) {
        const label = normalized.fn ? 'function' : normalized.tool;
        const wrapped = new Error(
          `orbit.chain step ${index + 1} (${label}) failed: ${error?.message ?? error}`
        );
        wrapped.cause = error;
        wrapped.step = index;
        wrapped.results = results;
        throw wrapped;
      }
    }
    return results;
  }

  async function run(fn, ...args) {
    if (typeof fn !== 'function') {
      throw new Error('orbit.run expects a function, e.g. orbit.run(o => o.settings.set(...)).');
    }
    return await fn(api, ...args);
  }

  api = {
    version: TOOL_VERSION,
    ...direct,
    list,
    call,
    chain,
    run,
  };
  return api;
}

/**
 * Install the tools on a target global (window by default). Idempotent so
 * hot reloads or duplicate imports keep the same surface.
 */
export function installOrbitTools(target = typeof window !== 'undefined' ? window : globalThis, options = {}) {
  if (!target) throw new Error('No global target is available to install orbit tools.');
  if (target.orbit && target.orbit.version === TOOL_VERSION && typeof target.orbit.chain === 'function') {
    return target.orbit;
  }
  const tools = createOrbitTools(options);
  target.orbit = tools;
  return tools;
}

export { captureScreenshot };
