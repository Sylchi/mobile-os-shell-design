import { connectBluetoothDevice, isBluetoothSupported } from '../lib/bluetooth.js';
import { mongoAtom } from '../lib/store.js';
import { manifestTheme } from '../theme.js';

/** Durable shell preferences. Every value round-trips through MongoDB. */
export const accent = mongoAtom('accent', manifestTheme.accent);
export const wallpaper = mongoAtom('wallpaper', manifestTheme.wallpaper);
export const navMode = mongoAtom('nav-mode', 'gesture');
export const themeLight = mongoAtom('theme-light', false);
export const homeWidget = mongoAtom('home-widget', false);
export const hiddenHomeApps = mongoAtom('hidden-home-apps', []);
export const bluetoothDevice = mongoAtom('bluetooth-device', null);

export const toggles = mongoAtom('quick-toggles', {
  'Wi-Fi': true,
  Bluetooth: true,
  'Airplane mode': false,
  Flashlight: false,
  Rotation: false,
  'Battery saver': false,
  'Do not disturb': false,
  Location: true,
  Dark: true,
});

export const dismissedNotifications = mongoAtom('notifications-dismissed', []);
export const notificationsClearedAt = mongoAtom('notifications-cleared-at', null);

export const phoneFavorites = mongoAtom('phone-favorites', []);
export const phoneRecentCalls = mongoAtom('phone-recent-calls', []);
export const browserBookmarks = mongoAtom('browser-bookmarks', []);

function setToggle(label, enabled) {
  toggles.set({ ...toggles.get(), [label]: enabled });
}

/**
 * Bluetooth is the only quick tile that does real work: it asks the browser for
 * a device and remembers it. Everything else is a durable boolean.
 */
export async function toggleQuick(label) {
  if (label === 'Bluetooth') {
    if (bluetoothDevice.get()) {
      bluetoothDevice.set(null);
      setToggle('Bluetooth', false);
      return;
    }
    if (!isBluetoothSupported()) {
      setToggle('Bluetooth', true);
      return;
    }
    try {
      bluetoothDevice.set(await connectBluetoothDevice());
      setToggle('Bluetooth', true);
    } catch {
      setToggle('Bluetooth', false);
    }
    return;
  }
  setToggle(label, !toggles.get()[label]);
}

/** The settings app toggles Bluetooth through the same path as the shade. */
export function toggleBluetooth() {
  return toggleQuick('Bluetooth');
}

export function setToggleValue(label, enabled) {
  setToggle(label, enabled);
}

export function styleVars() {
  return {
    '--accent': accent.get(),
    '--wallpaper': `url("${wallpaper.get()}")`,
  };
}
