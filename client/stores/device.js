import { atom } from 'nanostores';
import { getNotifications, getStats } from '../lib/data-client.js';
import { sendBusEvent, sendCommand, connectBus } from '../lib/bus-client.js';
import { fetchSystemInfo, setBrightnessPercent } from '../lib/system-client.js';
import {
  accent,
  dismissedNotifications,
  hiddenHomeApps,
  homeWidget,
  navMode,
  notificationsClearedAt,
  toggles,
} from './settings.js';

/** Everything the shell learns from the device/bus, shared with the apps. */
export const systemInfo = atom(null);
export const stats = atom(null);
export const busOnline = atom(false);
export const brightness = atom(72);
export const brightnessNote = atom(null);
export const wifiNetworks = atom([]);
export const wifiScanning = atom(false);
export const notifications = atom([]);
export const time = atom('');
export const dateLabel = atom('');
export const currentDay = atom('');

const notificationIcon = app => {
  if (app === 'Mail') return 'mail';
  if (app === 'Calendar') return 'calendar-event';
  if (app === 'Messages') return 'message-circle';
  if (app === 'Vault') return 'shield';
  return 'info-circle';
};

const hiddenIds = () => new Set(dismissedNotifications.get().map(String));
const clearedAt = () => Date.parse(notificationsClearedAt.get() ?? '');

function withoutHidden(list) {
  const hidden = hiddenIds();
  const cleared = clearedAt();
  return list.filter(note => {
    if (hidden.has(String(note.id))) return false;
    const at = Date.parse(note.at ?? '');
    return !(Number.isFinite(cleared) && Number.isFinite(at) && at <= cleared);
  });
}

/** Dismissals can arrive after the first page, so filter what is on screen too. */
dismissedNotifications.listen(() => notifications.set(withoutHidden(notifications.get())));
notificationsClearedAt.listen(() => notifications.set(withoutHidden(notifications.get())));

export function dismissNotification(id) {
  const key = String(id);
  notifications.set(notifications.get().filter(note => String(note.id) !== key));
  const current = dismissedNotifications.get().map(String);
  dismissedNotifications.set([key, ...current.filter(item => item !== key)].slice(0, 500));
}

export function clearNotifications() {
  notificationsClearedAt.set(new Date().toISOString());
  notifications.set([]);
}

export function pushNotification(app, title, text, timeLabel) {
  const current = notifications.get();
  if (current.some(note => note.app === app && note.title === title && note.text === text)) return;
  notifications.set([
    {
      id: Date.now() + Math.random(),
      app,
      title,
      text,
      time: timeLabel,
      icon: 'info-circle',
    },
    ...current,
  ].slice(0, 12));
}

export function applyBrightness(input) {
  const next = Math.max(1, Math.min(100, Math.round(Number(input) || 0)));
  brightness.set(next);
  if (brightnessTimer !== null) window.clearTimeout(brightnessTimer);
  brightnessTimer = window.setTimeout(async () => {
    brightnessTimer = null;
    const result = await setBrightnessPercent(next);
    brightnessNote.set(
      result.ok ? null : result.requiresRoot ? 'Brightness needs elevated permissions' : (result.error || 'Brightness is not writable'),
    );
  }, 160);
}

let brightnessTimer = null;

let wifiRequestId = null;
let wifiTimeout = null;

function settleWifiScan() {
  wifiRequestId = null;
  if (wifiTimeout !== null) {
    window.clearTimeout(wifiTimeout);
    wifiTimeout = null;
  }
  wifiScanning.set(false);
}

export async function scanWifi() {
  if (wifiScanning.get()) return;
  const timeLabel = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (!busOnline.get()) {
    pushNotification('Wi-Fi', 'Scan unavailable', 'The event stream is offline.', timeLabel);
    return;
  }
  wifiScanning.set(true);
  const { command, error } = await sendCommand('wifi.scan', {});
  if (error || !command?.correlationId) {
    pushNotification('Wi-Fi', 'Scan failed', error || 'The command was not accepted.', timeLabel);
    settleWifiScan();
    return;
  }
  wifiRequestId = command.correlationId;
  if (wifiTimeout !== null) window.clearTimeout(wifiTimeout);
  // One-shot timeout for this request; the user can tap scan again. No polling.
  wifiTimeout = window.setTimeout(() => {
    if (wifiRequestId !== command.correlationId) return;
    settleWifiScan();
    pushNotification('Wi-Fi', 'Scan timed out', 'The device agent did not answer.', timeLabel);
  }, 15_000);
}

function isSystemInfo(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.collectedAt === 'string' && typeof value.host === 'string';
}

function isWifiNetwork(value) {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof value.ssid === 'string' &&
    typeof value.signal === 'number' &&
    typeof value.security === 'string'
  );
}

function applySystem(system) {
  if (!isSystemInfo(system)) return;
  systemInfo.set(system);
  if (system.backlight && typeof system.backlight.percent === 'number') {
    brightness.set(system.backlight.percent);
  }
}

function tickClock() {
  const now = new Date();
  time.set(now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  dateLabel.set(now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }));
  currentDay.set(now.toLocaleDateString([], { weekday: 'long' }));
}

let started = false;

/** Start the device pollers once per page. Idempotent. */
export function startDeviceRuntime() {
  if (started) return;
  started = true;

  tickClock();
  window.setInterval(tickClock, 30_000);

  const loadSystem = async () => {
    const info = await fetchSystemInfo();
    if (info) applySystem(info);
  };
  loadSystem();

  const loadData = async () => {
    try {
      const [notes, snapshot] = await Promise.all([getNotifications({ limit: 40 }), getStats()]);
      if (Array.isArray(notes)) {
        notifications.set(
          withoutHidden(notes).map(note => ({
            ...note,
            time: note.displayTime || '',
            icon: notificationIcon(note.app),
          })),
        );
      }
      if (snapshot) stats.set(snapshot);
    } catch {
      // Cached notifications stay usable while MongoDB is unreachable.
    }
  };
  loadData();

  let dataReload = null;
  const reloadDataSoon = () => {
    if (dataReload !== null) window.clearTimeout(dataReload);
    dataReload = window.setTimeout(() => {
      dataReload = null;
      void loadData();
    }, 350);
  };

  let busSettled = false;
  window.setTimeout(() => {
    busSettled = true;
  }, 1800);

  connectBus({
    onStatus: online => {
      busOnline.set(online);
      if (online) loadSystem();
    },
    onHello: hello => applySystem(hello.device?.system),
    onData: change => {
      if (['google_items', 'facebook_messages', 'facebook_threads'].includes(change?.collection)) {
        reloadDataSoon();
      }
    },
    onEvent: event => {
      if (event.type === 'system.snapshot') {
        applySystem(event.payload.system);
      } else if (event.type === 'notification') {
        const payload = event.payload;
        pushNotification(
          typeof payload.app === 'string' ? payload.app : 'System',
          typeof payload.title === 'string' ? payload.title : 'Notification',
          typeof payload.text === 'string' ? payload.text : '',
          typeof payload.time === 'string'
            ? payload.time
            : new Date(event.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
        );
      } else if (
        (event.type === 'command.completed' || event.type === 'command.failed') &&
        wifiRequestId &&
        event.correlationId === wifiRequestId
      ) {
        const result = event.payload?.result;
        const networks = Array.isArray(result) ? result : result?.networks;
        if (event.type === 'command.completed' && Array.isArray(networks)) {
          wifiNetworks.set(networks.filter(isWifiNetwork));
        } else if (event.type === 'command.failed') {
          pushNotification(
            'Wi-Fi',
            'Scan failed',
            String(event.payload?.error?.message ?? event.payload?.error ?? 'The scan failed.'),
            new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
          );
        }
        settleWifiScan();
      }
    },
  });

  let settingsTimer = null;
  const pushSettings = () => {
    if (!busOnline.get() || !busSettled) return;
    if (settingsTimer !== null) window.clearTimeout(settingsTimer);
    settingsTimer = window.setTimeout(() => {
      settingsTimer = null;
      void sendBusEvent('ui.settings', {
        toggles: toggles.get(),
        accent: accent.get(),
        navMode: navMode.get(),
        widget: homeWidget.get(),
        hiddenHomeApps: hiddenHomeApps.get(),
      });
    }, 450);
  };
  for (const store of [toggles, accent, navMode, homeWidget, hiddenHomeApps]) store.listen(pushSettings);
  busOnline.listen(pushSettings);
}
