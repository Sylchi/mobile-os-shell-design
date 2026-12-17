import { mongoAtom } from '../lib/store.js';
import { manifestTheme } from '../theme.js';
import {
  EARTH_BRIGHTNESS_DEFAULT,
  clampEarthBrightness,
  normalizeEarthView,
  sameEarthView,
  zoomEarthView,
} from '../lib/planet-view.js';

/** Durable shell preferences. Every value round-trips through MongoDB. */
export const accent = mongoAtom('accent', manifestTheme.accent);
export const wallpaper = mongoAtom('wallpaper', manifestTheme.wallpaper);
export const navMode = mongoAtom('nav-mode', 'gesture');
export const themeLight = mongoAtom('theme-light', false);
export const homeWidget = mongoAtom('home-widget', false);
export const hiddenHomeApps = mongoAtom('hidden-home-apps', []);
export const floatingLayout = mongoAtom('floating-layout', {});

/**
 * Quick-setting keys are the contract between the shade, Settings and the
 * device runtime. Keep the labels identical everywhere so a tile and its
 * settings row always read the same value.
 */
export const toggles = mongoAtom('quick-toggles', {
  'Wi-Fi': true,
  Bluetooth: true,
  'Airplane mode': false,
  'Do not disturb': false,
  Dark: true,
});

/** Behaviour that used to be decorative now has a durable switch. */
export const reduceMotion = mongoAtom('reduce-motion', false);
export const showLockNotifications = mongoAtom('show-lock-notifications', true);
export const allowNotifications = mongoAtom('allow-notifications', true);
export const screenTimeout = mongoAtom('screen-timeout', 30);

export const dismissedNotifications = mongoAtom('notifications-dismissed', []);
export const notificationsClearedAt = mongoAtom('notifications-cleared-at', null);

export const phoneFavorites = mongoAtom('phone-favorites', []);
export const phoneRecentCalls = mongoAtom('phone-recent-calls', []);
export const browserBookmarks = mongoAtom('browser-bookmarks', []);
export const clockAlarms = mongoAtom('clock-alarms', [
  { time: '6:30', days: 'Weekdays', on: true },
  { time: '8:00', days: 'Sat, Sun', on: false },
  { time: '9:00', days: 'Every day', on: true },
]);
export const showHomeLabels = mongoAtom('show-home-labels', true);
export const omnibarOpacity = mongoAtom('omnibar-opacity', 20);
export const earthBrightness = mongoAtom('earth-brightness', EARTH_BRIGHTNESS_DEFAULT);
export const earthSpin = mongoAtom('earth-spin', true);
export const earthView = mongoAtom('earth-view', { yaw: 0, pitch: 0, zoom: 1 });

/** Clamp the omnibar tint opacity to a usable 0–80% range. */
export function setOmnibarOpacity(value) {
  const percent = Number(value);
  if (!Number.isFinite(percent)) return;
  omnibarOpacity.set(Math.max(0, Math.min(80, Math.round(percent))));
}

/** Keep the planet dim enough for widgets/replies to stay legible. */
export function setEarthBrightness(value) {
  const next = clampEarthBrightness(value);
  if (next === clampEarthBrightness(earthBrightness.get())) return next;
  earthBrightness.set(next);
  return next;
}

export function setEarthSpin(enabled) {
  const next = Boolean(enabled);
  if (next === Boolean(earthSpin.get())) return next;
  earthSpin.set(next);
  return next;
}

export function setEarthView(patch = {}) {
  const current = normalizeEarthView(earthView.get());
  const source = patch && typeof patch === 'object' ? patch : {};
  const next = normalizeEarthView({ ...current, ...source });
  if (sameEarthView(current, next)) return current;
  earthView.set(next);
  return next;
}

export function zoomEarth(delta) {
  const current = normalizeEarthView(earthView.get());
  const next = zoomEarthView(current, delta);
  if (sameEarthView(current, next)) return current;
  earthView.set(next);
  return next;
}

export function resetEarthView() {
  return setEarthView({ yaw: 0, pitch: 0, zoom: 1 });
}

function setToggle(label, enabled) {
  toggles.set({ ...toggles.get(), [label]: enabled });
}

/**
 * Flip a simple shell preference. Radios are controlled through the device
 * store (`setWifiPower` / `setBluetoothPower`) because they have real host
 * side effects; keeping them out of this generic helper avoids a toggle that
 * only changes a boolean.
 */
export function toggleQuick(label) {
  setToggle(label, !toggles.get()[label]);
}

export function setToggleValue(label, enabled) {
  if (toggles.get()[label] === enabled) return;
  setToggle(label, enabled);
}

export function styleVars() {
  return {
    '--accent': accent.get(),
    '--wallpaper': `url("${wallpaper.get()}")`,
  };
}
