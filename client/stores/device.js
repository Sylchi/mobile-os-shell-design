import { atom } from 'nanostores';
import { getNotifications, getStats } from '../lib/data-client.js';
import { sendBusEvent, connectBus } from '../lib/bus-client.js';
import { fetchSystemInfo, fetchVolume, setBrightnessPercent, setVolumePercent } from '../lib/system-client.js';
import {
  getWifi,
  getBluetooth,
  scanWifi as requestWifiScan,
  connectWifi as requestWifiConnect,
  disconnectWifi as requestWifiDisconnect,
  setWifiPower as requestWifiPower,
  scanBluetooth as requestBluetoothScan,
  pairBluetooth as requestBluetoothPair,
  connectBluetooth as requestBluetoothConnect,
  disconnectBluetooth as requestBluetoothDisconnect,
  forgetBluetooth as requestBluetoothForget,
  setBluetoothPower as requestBluetoothPower,
} from '../lib/network-client.js';
import {
  accent,
  dismissedNotifications,
  hiddenHomeApps,
  homeWidget,
  navMode,
  notificationsClearedAt,
  setToggleValue,
  toggles,
} from './settings.js';

/** Everything the shell learns from the device/bus, shared with the apps. */
export const systemInfo = atom(null);
export const stats = atom(null);
export const busOnline = atom(false);
export const brightness = atom(72);
export const brightnessNote = atom(null);
export const volume = atom(null);
export const volumeNote = atom(null);
export const wifiState = atom({
  supported: true,
  powered: true,
  connected: null,
  networks: [],
  scanning: false,
  loading: true,
  busy: '',
  error: '',
});
export const bluetoothState = atom({
  supported: true,
  powered: true,
  adapter: null,
  devices: [],
  scanning: false,
  loading: true,
  busy: '',
  error: '',
});
export const notifications = atom([]);
export const time = atom('');
export const dateLabel = atom('');
export const currentDay = atom('');

const notificationIcon = app => {
  if (app === 'Mail') return 'mail';
  if (app === 'Calendar') return 'calendar-event';
  if (app === 'Messages' || app === 'People') return 'message-circle';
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
let volumeTimer = null;

export function applyVolume(input) {
  const next = Math.max(0, Math.min(100, Math.round(Number(input) || 0)));
  volume.set(next);
  if (volumeTimer !== null) window.clearTimeout(volumeTimer);
  volumeTimer = window.setTimeout(async () => {
    volumeTimer = null;
    const result = await setVolumePercent(next);
    volumeNote.set(result.ok ? null : result.error || 'Volume is not writable');
  }, 140);
}

export async function loadVolume() {
  const data = await fetchVolume();
  if (Number.isFinite(data?.percent)) volume.set(data.percent);
}

const timeLabel = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const errorText = error => error?.message || 'The request failed';

const patchWifi = patch => wifiState.set({ ...wifiState.get(), ...patch });
const patchBluetooth = patch => bluetoothState.set({ ...bluetoothState.get(), ...patch });

/** Read the current radio state without triggering a scan. */
export async function loadWifi({ announce = false } = {}) {
  try {
    const data = await getWifi();
    wifiState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    setToggleValue('Wi-Fi', Boolean(data.powered));
  } catch (error) {
    patchWifi({ loading: false, error: errorText(error) });
    if (announce) pushNotification('Wi-Fi', 'Status unavailable', errorText(error), timeLabel());
  }
}

export async function scanWifi() {
  if (wifiState.get().scanning) return;
  patchWifi({ scanning: true, error: '' });
  try {
    const data = await requestWifiScan();
    wifiState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
  } catch (error) {
    patchWifi({ scanning: false });
    pushNotification('Wi-Fi', 'Scan failed', errorText(error), timeLabel());
  }
}

export async function connectWifi(ssid, password) {
  if (wifiState.get().busy) return { ok: false, error: 'Another Wi-Fi action is running' };
  patchWifi({ busy: ssid, error: '' });
  try {
    const data = await requestWifiConnect(ssid, password);
    wifiState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    setToggleValue('Wi-Fi', true);
    pushNotification('Wi-Fi', `Connected to ${ssid}`, 'The network is ready to use.', timeLabel());
    return { ok: true };
  } catch (error) {
    patchWifi({ busy: '' });
    pushNotification('Wi-Fi', `Could not join ${ssid}`, errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function disconnectWifi() {
  patchWifi({ busy: 'disconnect' });
  try {
    const data = await requestWifiDisconnect();
    wifiState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    return { ok: true };
  } catch (error) {
    patchWifi({ busy: '' });
    pushNotification('Wi-Fi', 'Could not disconnect', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function setWifiPower(on) {
  patchWifi({ busy: 'power' });
  try {
    const data = await requestWifiPower(on);
    wifiState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    setToggleValue('Wi-Fi', Boolean(data.powered));
    return { ok: true };
  } catch (error) {
    patchWifi({ busy: '' });
    pushNotification('Wi-Fi', on ? 'Could not turn Wi-Fi on' : 'Could not turn Wi-Fi off', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function loadBluetooth({ announce = false } = {}) {
  try {
    const data = await getBluetooth();
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    setToggleValue('Bluetooth', Boolean(data.powered));
  } catch (error) {
    patchBluetooth({ loading: false, error: errorText(error) });
    if (announce) pushNotification('Bluetooth', 'Status unavailable', errorText(error), timeLabel());
  }
}

export async function scanBluetooth() {
  if (bluetoothState.get().scanning) return;
  patchBluetooth({ scanning: true, error: '' });
  try {
    const data = await requestBluetoothScan(8);
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
  } catch (error) {
    patchBluetooth({ scanning: false });
    pushNotification('Bluetooth', 'Scan failed', errorText(error), timeLabel());
  }
}

export async function pairBluetooth(address) {
  if (bluetoothState.get().busy) return { ok: false, error: 'Another Bluetooth action is running' };
  patchBluetooth({ busy: address, error: '' });
  try {
    const data = await requestBluetoothPair(address);
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    setToggleValue('Bluetooth', true);
    const device = data.devices?.find(item => item.address === address);
    pushNotification(
      'Bluetooth',
      `Paired ${device?.name || address}`,
      data.connected ? 'The device is connected.' : (data.message || 'The device is paired.'),
      timeLabel(),
    );
    return { ok: true };
  } catch (error) {
    patchBluetooth({ busy: '' });
    pushNotification('Bluetooth', 'Pairing failed', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function connectBluetoothDevice(address) {
  patchBluetooth({ busy: address });
  try {
    const data = await requestBluetoothConnect(address);
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    return { ok: true };
  } catch (error) {
    patchBluetooth({ busy: '' });
    pushNotification('Bluetooth', 'Could not connect', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function disconnectBluetoothDevice(address) {
  patchBluetooth({ busy: address });
  try {
    const data = await requestBluetoothDisconnect(address);
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    return { ok: true };
  } catch (error) {
    patchBluetooth({ busy: '' });
    pushNotification('Bluetooth', 'Could not disconnect', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function forgetBluetooth(address) {
  patchBluetooth({ busy: address });
  try {
    const data = await requestBluetoothForget(address);
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    return { ok: true };
  } catch (error) {
    patchBluetooth({ busy: '' });
    pushNotification('Bluetooth', 'Could not remove the device', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

export async function setBluetoothPower(on) {
  patchBluetooth({ busy: 'power' });
  try {
    const data = await requestBluetoothPower(on);
    bluetoothState.set({ ...data, scanning: false, loading: false, busy: '', error: '' });
    setToggleValue('Bluetooth', Boolean(data.powered));
    return { ok: true };
  } catch (error) {
    patchBluetooth({ busy: '' });
    pushNotification('Bluetooth', on ? 'Could not turn Bluetooth on' : 'Could not turn Bluetooth off', errorText(error), timeLabel());
    return { ok: false, error: errorText(error) };
  }
}

function isSystemInfo(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.collectedAt === 'string' && typeof value.host === 'string';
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
  void loadVolume();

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
      }
    },
  });

  // Radios are host state, not bus events: read them once, then refresh the
  // status line periodically while the shell is visible.
  void loadWifi();
  void loadBluetooth();
  window.setInterval(() => {
    if (document.hidden) return;
    void loadWifi();
  }, 60_000);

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
