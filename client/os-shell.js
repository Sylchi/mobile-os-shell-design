import { OrbitElement, html, nothing, define, styleMap, ref } from './lib/element.js';
import { icon } from './lib/icon.js';
import { apps, canonicalAppId, quickItems } from './app-registry.js';
import { APP_TAGS } from './apps/index.js';
import './ai-overlay.js';
import {
  accent,
  allowNotifications,
  hiddenHomeApps,
  homeWidget,
  navMode,
  reduceMotion,
  setToggleValue,
  showHomeLabels,
  showLockNotifications,
  themeLight,
  toggles,
  toggleQuick,
  wallpaper,
} from './stores/settings.js';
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
  dateLabel,
  disconnectBluetoothDevice,
  disconnectWifi,
  dismissNotification,
  forgetBluetooth,
  loadBluetooth,
  loadWifi,
  notifications,
  pairBluetooth,
  scanBluetooth,
  scanWifi,
  setBluetoothPower,
  setWifiPower,
  startDeviceRuntime,
  systemInfo,
  time,
  volume,
  volumeNote,
  wifiState,
} from './stores/device.js';
import {
  getAuthStatus,
  lockShell,
  readAuthHint,
  unlockWithPasskey,
} from './lib/auth.js';
import { localMirror } from './lib/store.js';

const HOME_DOCK = ['people', 'photos', 'browser', 'settings'];
const DRAWER_CATEGORIES = ['All apps', 'Categories'];
const CATEGORY_APPS = ['Communication', 'Productivity', 'Media', 'Utilities'];

export class OsShell extends OrbitElement {
  activeApp = null;
  recentAppIds = [];
  surface = 'home';
  shadeExpanded = false;
  quickPanel = '';
  quickMessage = '';
  quickError = '';
  wifiTarget = '';
  wifiPassword = '';
  page = 0;
  search = '';
  context = null;
  aiOpen = false;
  gestureCue = 'none';
  drawerCategory = 'All apps';
  noticeExpanded = null;
  locked = false;
  biometric = false;
  auth = null;
  authError = '';
  authBusy = false;
  unlockMethod = '';

  #touchStart = null;
  #pointerStart = null;
  #pointerDragging = false;
  #longPress = null;
  #recentTouchStart = null;
  #shell = null;
  #mounted = null;
  #mountedId = null;
  #biometricTimer = null;
  #authAbort = null;

  onConnected() {
    startDeviceRuntime();
    for (const store of [
      accent,
      wallpaper,
      navMode,
      themeLight,
      homeWidget,
      hiddenHomeApps,
      toggles,
      allowNotifications,
      reduceMotion,
      showLockNotifications,
      showHomeLabels,
      wifiState,
      bluetoothState,
      notifications,
      time,
      dateLabel,
      systemInfo,
      brightness,
      brightnessNote,
      volume,
      volumeNote,
      busOnline,
      localMirror,
    ]) {
      this.subscribeStore(store);
    }
    this.on(window, 'keydown', event => this.onKeydown(event));
    this.on(window, 'orbit-auth-changed', () => this.refreshAuth());
    this.onCleanup(() => {
      if (this.#longPress) window.clearTimeout(this.#longPress);
      if (this.#biometricTimer) window.clearTimeout(this.#biometricTimer);
    });
    this.refreshAuth();
  }

  /* ------------------------------------------------------------- passkeys */

  /**
   * Read the passkey policy and decide whether the shell starts locked.
   * A manual lock (the power button in the shade) is never undone by a refresh.
   */
  async refreshAuth() {
    try {
      const status = await getAuthStatus();
      const wasManuallyLocked = this.locked;
      this.auth = status;
      this.locked = Boolean(wasManuallyLocked || (status.requireUnlock && !status.unlocked));
    } catch {
      this.auth = null;
      // Offline boot: keep the lock if the last known policy required it and
      // the last known session was not unlocked. The server re-checks later.
      const hint = readAuthHint();
      if (hint?.requireUnlock && !hint.unlocked) this.locked = true;
    }
    this.requestUpdate();
  }

  /** Lock immediately, then drop the server-side unlock session. */
  async lockDevice() {
    this.#authAbort?.abort();
    this.locked = true;
    this.authError = '';
    this.surface = 'home';
    this.quickPanel = '';
    this.requestUpdate();
    await lockShell();
    this.auth = { ...(this.auth ?? {}), unlocked: false };
    this.requestUpdate();
  }

  /**
   * Unlock with a passkey, or the built-in demo when no passkey is enrolled
   * yet. Both end in the same server session.
   * @param {'platform'|'cross-platform'} method
   */
  async unlock(method = 'platform') {
    if (this.authBusy) return;
    const passkeys = this.auth?.methods?.passkey === true || this.auth?.configured === true;
    this.authError = '';
    this.authBusy = true;
    this.biometric = true;
    this.unlockMethod = method === 'cross-platform' ? 'key' : 'passkey';
    this.#authAbort = new AbortController();
    this.requestUpdate();

    if (!passkeys) {
      this.#biometricTimer = window.setTimeout(() => {
        this.#biometricTimer = null;
        this.biometric = false;
        this.authBusy = false;
        this.unlockMethod = '';
        this.locked = false;
        this.requestUpdate();
      }, 900);
      return;
    }

    try {
      await unlockWithPasskey({ attachment: method });
      this.locked = false;
      this.auth = { ...(this.auth ?? {}), unlocked: true };
    } catch (error) {
      if (!/cancelled/i.test(String(error?.message ?? ''))) {
        this.authError = error?.message || 'The passkey could not be verified.';
      }
    } finally {
      this.biometric = false;
      this.authBusy = false;
      this.unlockMethod = '';
      this.#authAbort = null;
      this.requestUpdate();
    }
  }

  unlockWithPasskey() {
    return this.unlock('platform');
  }

  unlockWithSecurityKey() {
    return this.unlock('cross-platform');
  }

  updated() {
    this.syncApp();
  }

  disconnectedCallback() {
    this.unmountApp();
    super.disconnectedCallback();
  }

  /* ------------------------------------------------------------ app mount */

  syncApp() {
    const windowEl = this.querySelector('.app-window');
    if (!windowEl) {
      this.unmountApp();
      return;
    }
    if (this.#mountedId !== this.activeApp) {
      this.unmountApp();
      const tag = APP_TAGS[this.activeApp];
      if (tag) {
        const element = document.createElement(tag);
        windowEl.append(element);
        this.#mounted = element;
        this.#mountedId = this.activeApp;
      }
    }
    const element = this.#mounted;
    if (!element) return;
    element.onBack = () => this.back();
    element.onClose = () => this.goHome();
    element.onLaunch = id => this.launch(id);
  }

  unmountApp() {
    if (this.#mounted && this.#mounted.isConnected) this.#mounted.remove();
    this.#mounted = null;
    this.#mountedId = null;
  }

  /* -------------------------------------------------------------- commands */

  launch(id) {
    if (this.locked) return;
    id = canonicalAppId(id);
    this.activeApp = id;
    this.recentAppIds = [id, ...this.recentAppIds.filter(item => item !== id)];
    this.surface = 'home';
    this.quickPanel = '';
    this.context = null;
    this.aiOpen = false;
    this.requestUpdate();
  }

  goHome() {
    this.activeApp = null;
    this.surface = 'home';
    this.quickPanel = '';
    this.context = null;
    this.requestUpdate();
  }

  back() {
    if (this.aiOpen) {
      this.aiOpen = false;
      this.requestUpdate();
      return;
    }
    if (this.context) {
      this.context = null;
      this.requestUpdate();
      return;
    }
    if (this.surface === 'shade') {
      if (this.quickPanel) {
        this.closeQuickPanel();
        return;
      }
      this.surface = 'home';
      this.shadeExpanded = false;
    } else if (this.surface === 'drawer' || this.surface === 'recents' || this.surface === 'edit') {
      this.surface = 'home';
    } else if (this.activeApp) {
      this.activeApp = null;
    }
    this.requestUpdate();
  }

  onKeydown(event) {
    if (this.locked) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.aiOpen = !this.aiOpen;
      this.requestUpdate();
      return;
    }
    if (
      event.key === 'Escape' ||
      (event.key === 'Backspace' &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement) &&
        !(event.target instanceof HTMLSelectElement) &&
        !event.target?.isContentEditable)
    ) {
      event.preventDefault();
      this.back();
      return;
    }
    if (event.key === 'ArrowLeft' && !this.activeApp && !this.aiOpen) {
      this.page = Math.max(0, this.page - 1);
      this.requestUpdate();
    }
    if (event.key === 'ArrowRight' && !this.activeApp && !this.aiOpen) {
      this.page = Math.min(1, this.page + 1);
      this.requestUpdate();
    }
  }

  get homeApps() {
    const hidden = hiddenHomeApps.get();
    return apps.filter(app => !hidden.includes(app.id));
  }

  get filteredApps() {
    const needle = this.search.trim().toLowerCase();
    return apps.filter(app => !needle || app.label.toLowerCase().includes(needle));
  }

  get recentApps() {
    return this.recentAppIds.map(id => apps.find(app => app.id === id)).filter(Boolean);
  }

  get batteryLevel() {
    const battery = systemInfo.get()?.battery;
    return Number.isFinite(battery?.percent) ? battery.percent : null;
  }

  /* -------------------------------------------------------------- gestures */

  localPoint(point) {
    const rect = this.#shell?.getBoundingClientRect();
    return {
      x: rect ? point.clientX - rect.left : point.clientX,
      y: rect ? point.clientY - rect.top : point.clientY,
      w: rect ? rect.width : window.innerWidth,
      h: rect ? rect.height : window.innerHeight,
    };
  }

  beginGesture(point) {
    if (this.aiOpen || this.locked) return;
    this.#touchStart = { ...point, time: Date.now(), lastMove: Date.now() };
    if (this.gestureCue !== 'none') {
      this.gestureCue = 'none';
      this.requestUpdate();
    }
    if (this.activeApp && point.y < point.h - 130) {
      const app = apps.find(item => item.id === this.activeApp);
      if (app) this.#longPress = window.setTimeout(() => this.openContext(app), 550);
    }
  }

  moveGesture(point) {
    if (this.aiOpen || !this.#touchStart) return;
    const start = this.#touchStart;
    const dx = point.x - start.x;
    const dy = point.y - start.y;
    start.lastMove = Date.now();
    if ((Math.abs(dx) > 10 || Math.abs(dy) > 10) && this.#longPress) {
      window.clearTimeout(this.#longPress);
      this.#longPress = null;
    }
    const vertical = Math.abs(dy) >= Math.abs(dx);
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const fromBottom = start.y > start.h - 130;
    const fromTop = start.y < 52;
    const fromSide = start.x < 26 || start.x > start.w - 26;
    let cue = 'none';
    if (this.surface === 'shade') {
      if (dy > 30 && vertical) cue = 'shade';
    } else if (fromBottom && dy < -26 && vertical) cue = 'home';
    else if (fromTop && dy > 26 && vertical) cue = 'shade';
    else if (fromSide && Math.abs(dx) > 26 && horizontal) cue = 'back';
    if (cue !== this.gestureCue) {
      this.gestureCue = cue;
      this.requestUpdate();
    }
  }

  endGesture(point) {
    if (this.#longPress) {
      window.clearTimeout(this.#longPress);
      this.#longPress = null;
    }
    this.gestureCue = 'none';
    if (this.aiOpen || !this.#touchStart) {
      this.requestUpdate();
      return;
    }
    const start = this.#touchStart;
    const dx = point.x - start.x;
    const dy = point.y - start.y;
    const vertical = Math.abs(dy) >= Math.abs(dx);
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const fromBottom = start.y > start.h - 130;
    const fromTop = start.y < 52;
    const fromLeft = start.x < 26;
    const fromRight = start.x > start.w - 26;
    this.#touchStart = null;

    if (this.surface === 'shade') {
      if (this.quickPanel) {
        this.requestUpdate();
        return;
      }
      if (vertical && dy > 55) this.shadeExpanded = true;
      else if (vertical && dy < -60) {
        if (this.shadeExpanded) this.shadeExpanded = false;
        else {
          this.surface = 'home';
          this.quickPanel = '';
        }
      }
      this.requestUpdate();
      return;
    }
    if (fromTop && vertical && dy > 85) {
      this.surface = 'shade';
      this.shadeExpanded = dy > start.h * 0.3;
      this.quickPanel = '';
    } else if (fromBottom && vertical && dy < -70) {
      const held = Date.now() - start.lastMove > 200;
      if (held) {
        this.activeApp = null;
        this.surface = 'recents';
      } else if (this.activeApp) this.goHome();
      else if (this.surface === 'home') this.surface = 'drawer';
      else if (this.surface === 'drawer') this.surface = 'recents';
      else this.goHome();
    } else if ((fromLeft && dx > 60) || (fromRight && dx < -60)) {
      this.back();
      return;
    } else if (!this.activeApp && this.surface === 'home' && horizontal && Math.abs(dx) > 60) {
      this.page = dx < 0 ? 1 : 0;
    } else if (this.surface === 'drawer' && horizontal && Math.abs(dx) > 70) {
      this.drawerCategory = dx < 0 ? 'Categories' : 'All apps';
    }
    this.requestUpdate();
  }

  onTouchStart(event) {
    this.beginGesture(this.localPoint(event.touches[0]));
  }

  onTouchMove(event) {
    this.moveGesture(this.localPoint(event.touches[0]));
  }

  onTouchEnd(event) {
    this.endGesture(this.localPoint(event.changedTouches[0]));
  }

  onPointerDown(event) {
    if (event.pointerType === 'touch' || event.button !== 0) return;
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable="true"]')
    ) {
      return;
    }
    this.#pointerStart = { id: event.pointerId, x: event.clientX, y: event.clientY };
    this.#pointerDragging = false;
    this.beginGesture(this.localPoint(event));
  }

  onPointerMove(event) {
    const start = this.#pointerStart;
    if (!start) return;
    if (!this.#pointerDragging) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 8) return;
      this.#pointerDragging = true;
    }
    if (event.cancelable) event.preventDefault();
    this.moveGesture(this.localPoint(event));
  }

  onPointerUp(event) {
    const wasActive = Boolean(this.#pointerStart);
    const dragged = this.#pointerDragging;
    this.#pointerStart = null;
    this.#pointerDragging = false;
    if (!wasActive) return;
    if (dragged) {
      this.endGesture(this.localPoint(event));
      return;
    }
    if (this.#longPress) {
      window.clearTimeout(this.#longPress);
      this.#longPress = null;
    }
    this.gestureCue = 'none';
    this.#touchStart = null;
    this.requestUpdate();
  }

  onPointerCancel() {
    this.#pointerStart = null;
    this.#pointerDragging = false;
    if (this.#longPress) {
      window.clearTimeout(this.#longPress);
      this.#longPress = null;
    }
    this.gestureCue = 'none';
    this.#touchStart = null;
    this.requestUpdate();
  }

  startLongPress(app) {
    if (this.#longPress) window.clearTimeout(this.#longPress);
    this.#longPress = window.setTimeout(() => this.openContext(app), 500);
  }

  openContext(app) {
    this.context = app;
    this.requestUpdate();
  }

  tapGestureBar() {
    if (this.surface === 'home' && !this.activeApp) {
      this.surface = 'recents';
      this.requestUpdate();
    } else {
      this.goHome();
    }
  }

  /* ----------------------------------------------------------- fragments */

  appIcon(app, { small = false, onClick, onContextMenu } = {}) {
    return html`
      <button
        class=${`app-icon group flex flex-col items-center gap-1.5 ${small ? 'w-[58px]' : 'w-[66px]'}`}
        @click=${onClick ?? (() => undefined)}
        @contextmenu=${onContextMenu ?? (() => undefined)}
        aria-label=${`Open ${app.label}`}
      >
        <span
          class=${`icon-tile grid place-items-center ${small ? 'size-[52px]' : 'size-[58px]'}`}
          style=${styleMap({ '--app-color': app.color })}
        >${icon(app.icon, small ? 23 : 25)}</span>
        ${small || !showHomeLabels.get() ? nothing : html`<span class="max-w-full truncate text-[11px] leading-tight text-white/90">${app.label}</span>`}
      </button>
    `;
  }

  renderStatusBar() {
    const level = this.batteryLevel;
    const battery = systemInfo.get()?.battery;
    const wifi = wifiState.get();
    const bluetooth = bluetoothState.get();
    const powerLabel = level != null ? `${level}%` : battery?.acPresent ? 'AC' : '—';
    return html`
      <button
        class="status-bar absolute inset-x-0 top-0 z-20 flex h-12 items-center justify-between px-7 text-[12px] font-semibold text-white"
        @click=${() => {
          this.surface = 'shade';
          this.shadeExpanded = false;
          this.quickPanel = '';
          this.requestUpdate();
        }}
        aria-label="Open notifications and quick settings"
      >
        <span class="flex items-center gap-1.5"><span>${time.get()}</span><span class="status-dot"></span></span>
        <span class="flex items-center gap-1.5">
          ${bluetooth.powered
            ? icon('bluetooth', 13)
            : icon('bluetooth-off', 13, { className: 'status-icon-off' })}
          ${icon('signal', 15)}
          ${wifi.powered
            ? icon('wifi', 15)
            : icon('wifi-off', 15, { className: 'status-icon-off' })}
          <span class="battery-shell">
            <span
              style=${`width:${level != null ? Math.max(6, Math.min(100, level)) : 0}%`}
            ></span>
          </span>
          <span class="text-[10px]">${powerLabel}</span>
        </span>
      </button>
    `;
  }

  /** Airplane mode is a real composite switch: both radios follow it. */
  async toggleAirplane() {
    const next = !toggles.get()['Airplane mode'];
    setToggleValue('Airplane mode', next);
    await Promise.all([setWifiPower(!next), setBluetoothPower(!next)]);
    this.requestUpdate();
  }

  /* ------------------------------------------- quick Wi-Fi / Bluetooth panels */

  openQuickPanel(kind) {
    this.quickPanel = kind;
    this.quickMessage = '';
    this.quickError = '';
    this.wifiTarget = '';
    this.wifiPassword = '';
    if (kind === 'wifi') void loadWifi();
    if (kind === 'bluetooth') void loadBluetooth();
    this.requestUpdate();
  }

  closeQuickPanel() {
    this.quickPanel = '';
    this.quickMessage = '';
    this.quickError = '';
    this.wifiTarget = '';
    this.wifiPassword = '';
    this.requestUpdate();
  }

  async changeWifiPower(on) {
    this.quickMessage = '';
    this.quickError = '';
    if (on && toggles.get()['Airplane mode']) setToggleValue('Airplane mode', false);
    const result = await setWifiPower(on);
    if (!result.ok) this.quickError = result.error || 'Could not change the Wi-Fi radio.';
    else this.quickMessage = on ? 'Wi-Fi is on.' : 'Wi-Fi is off.';
    this.requestUpdate();
  }

  async changeBluetoothPower(on) {
    this.quickMessage = '';
    this.quickError = '';
    if (on && toggles.get()['Airplane mode']) setToggleValue('Airplane mode', false);
    const result = await setBluetoothPower(on);
    if (!result.ok) this.quickError = result.error || 'Could not change the Bluetooth radio.';
    else this.quickMessage = on ? 'Bluetooth is on.' : 'Bluetooth is off.';
    this.requestUpdate();
  }

  async scanQuick(kind) {
    this.quickMessage = '';
    this.quickError = '';
    if (kind === 'wifi') await scanWifi();
    else await scanBluetooth();
    this.quickMessage = kind === 'wifi' ? 'Wi-Fi scan complete.' : 'Bluetooth scan complete.';
    this.requestUpdate();
  }

  async joinQuickNetwork(network, { secure = network.secure } = {}) {
    if (secure && this.wifiTarget !== network.ssid) {
      this.wifiTarget = network.ssid;
      this.wifiPassword = '';
      this.quickMessage = '';
      this.quickError = '';
      this.requestUpdate();
      return;
    }
    this.quickMessage = `Joining ${network.ssid}…`;
    this.quickError = '';
    this.requestUpdate();
    const result = await connectWifi(network.ssid, secure ? this.wifiPassword : undefined);
    if (result.ok) {
      this.wifiTarget = '';
      this.wifiPassword = '';
      this.quickMessage = `Connected to ${network.ssid}.`;
    } else {
      this.quickMessage = '';
      this.quickError = result.error || `Could not join ${network.ssid}.`;
    }
    this.requestUpdate();
  }

  async disconnectQuickWifi() {
    this.quickMessage = '';
    this.quickError = '';
    const result = await disconnectWifi();
    if (!result.ok) this.quickError = result.error || 'Could not disconnect.';
    else this.quickMessage = 'Disconnected from Wi-Fi.';
    this.requestUpdate();
  }

  async pairQuickDevice(device) {
    this.quickMessage = `Pairing ${device.name || device.address}…`;
    this.quickError = '';
    this.requestUpdate();
    const result = await pairBluetooth(device.address);
    if (result.ok) this.quickMessage = `${device.name || device.address} is paired.`;
    else {
      this.quickMessage = '';
      this.quickError = result.error || `Could not pair ${device.name || device.address}.`;
    }
    this.requestUpdate();
  }

  async toggleQuickDevice(device) {
    this.quickMessage = '';
    this.quickError = '';
    const result = device.connected
      ? await disconnectBluetoothDevice(device.address)
      : await connectBluetoothDevice(device.address);
    if (!result.ok) this.quickError = result.error || 'The device state could not be changed.';
    else this.quickMessage = device.connected
      ? `${device.name || device.address} disconnected.`
      : `${device.name || device.address} connected.`;
    this.requestUpdate();
  }

  async forgetQuickDevice(device) {
    this.quickMessage = '';
    this.quickError = '';
    const result = await forgetBluetooth(device.address);
    if (!result.ok) this.quickError = result.error || 'Could not unpair the device.';
    else this.quickMessage = `${device.name || device.address} removed.`;
    this.requestUpdate();
  }

  renderQuickRadio({ label, iconName, powered, busy, disabled, detail, onToggle }) {
    return html`
      <div class=${`quick-radio ${powered ? 'on' : ''}`}>
        <span class="quick-radio-icon">${icon(iconName, 20)}</span>
        <span class="setting-copy">
          <b>${label}</b>
          <small>${detail}</small>
        </span>
        <button
          class=${`toggle ${powered ? 'on' : ''}`}
          type="button"
          role="switch"
          aria-label=${`${label} power`}
          aria-checked=${powered ? 'true' : 'false'}
          ?disabled=${busy || disabled}
          @click=${onToggle}
        ><i></i></button>
      </div>
    `;
  }

  renderWifiQuickPanel() {
    const wifi = wifiState.get();
    const busy = Boolean(wifi.busy);
    const connected = wifi.connected;
    const networks = wifi.networks ?? [];
    const detail = wifi.powered
      ? connected
        ? `Connected to ${connected.ssid}`
        : 'On · not connected'
      : 'Off';
    return html`
      ${this.renderQuickRadio({
        label: 'Wi-Fi',
        iconName: 'wifi',
        powered: wifi.powered,
        busy: busy || wifi.scanning,
        disabled: !wifi.supported,
        detail,
        onToggle: () => this.changeWifiPower(!wifi.powered),
      })}
      ${wifi.error ? html`<p class="setting-help error">${wifi.error}</p>` : nothing}
      ${!wifi.powered
        ? html`<p class="setting-help">Turn on Wi-Fi to scan for and join wireless networks.</p>`
        : html`
            ${connected
              ? html`
                  <div class="quick-connected">
                    <span class="radio-badge">${icon('wifi', 17)}</span>
                    <span class="setting-copy">
                      <b>${connected.ssid}</b>
                      <small>
                        ${connected.ipv4 || 'No IPv4 address'} · ${connected.security || 'Unknown security'}${connected.signal != null
                          ? ` · ${connected.signal}% signal`
                          : ''}
                      </small>
                    </span>
                    <button class="selection-pill" ?disabled=${busy} @click=${() => this.disconnectQuickWifi()}>
                      ${wifi.busy === 'disconnect' ? 'Leaving…' : 'Disconnect'}
                    </button>
                  </div>
                `
              : nothing}
            <div class="quick-section-head">
              <span class="setting-copy">
                <b>Nearby networks</b>
                <small>${networks.length ? `${networks.length} network${networks.length === 1 ? '' : 's'} found` : 'Scan to look for networks'}</small>
              </span>
              <button class="selection-pill" ?disabled=${busy || wifi.scanning} @click=${() => this.scanQuick('wifi')}>
                ${wifi.scanning ? 'Scanning…' : 'Scan'}
              </button>
            </div>
            <div class="quick-list">
              ${networks.length
                ? networks.map(network => {
                    const isBusy = wifi.busy === network.ssid;
                    const prompting = this.wifiTarget === network.ssid;
                    return html`
                      <div class=${`radio-row ${network.connected ? 'connected' : ''}`}>
                        <span class="radio-badge">${icon(network.secure ? 'lock' : 'wifi', 16)}</span>
                        <span class="setting-copy">
                          <b>${network.ssid}</b>
                          <small>
                            ${network.security}${network.signal != null ? ` · ${network.signal}% signal` : ''}${network.known ? ' · saved' : ''}
                          </small>
                        </span>
                        ${network.connected
                          ? html`<span class="radio-state">${icon('check', 14)} Connected</span>`
                          : prompting
                            ? nothing
                            : html`
                                <button class="selection-pill" ?disabled=${busy} @click=${() => this.joinQuickNetwork(network)}>
                                  ${isBusy ? 'Joining…' : 'Connect'}
                                </button>
                              `}
                        ${prompting && !network.connected
                          ? html`
                              <form
                                class="radio-join"
                                @submit=${event => {
                                  event.preventDefault();
                                  void this.joinQuickNetwork(network);
                                }}
                              >
                                <label>
                                  <span>Password for ${network.ssid}</span>
                                  <input
                                    type="password"
                                    autocomplete="current-password"
                                    placeholder="Enter the network passphrase"
                                    .value=${this.wifiPassword}
                                    @input=${event => {
                                      this.wifiPassword = event.target.value;
                                    }}
                                  />
                                </label>
                                <span class="radio-actions">
                                  <button
                                    class="selection-pill"
                                    type="button"
                                    ?disabled=${busy}
                                    @click=${() => {
                                      this.wifiTarget = '';
                                      this.wifiPassword = '';
                                      this.requestUpdate();
                                    }}
                                  >Cancel</button>
                                  <button class="selection-pill primary" type="submit" ?disabled=${busy}>
                                    ${isBusy ? 'Joining…' : 'Join network'}
                                  </button>
                                </span>
                              </form>
                            `
                          : nothing}
                      </div>
                    `;
                  })
                : html`<p class="setting-help">No networks found yet. Make sure Wi-Fi is on, then tap Scan.</p>`}
            </div>
            ${toggles.get()['Airplane mode']
              ? html`<p class="setting-help">Airplane mode is on; turning Wi-Fi on disables it.</p>`
              : nothing}
          `}
    `;
  }

  renderBluetoothQuickPanel() {
    const bt = bluetoothState.get();
    const busy = Boolean(bt.busy);
    const paired = (bt.devices ?? []).filter(device => device.paired || device.connected);
    const nearby = (bt.devices ?? []).filter(device => !device.paired && !device.connected);
    const connected = paired.find(device => device.connected);
    const detail = bt.powered
      ? connected
        ? `Connected to ${connected.name}`
        : paired.length
          ? `${paired.length} paired device${paired.length === 1 ? '' : 's'}`
          : 'On · no paired devices'
      : 'Off';
    const deviceRow = device => {
      const isBusy = bt.busy === device.address;
      const pairedDevice = device.paired || device.connected;
      return html`
        <div class="radio-row">
          <span class="radio-badge">${icon(device.icon || 'bluetooth', 16)}</span>
          <span class="setting-copy">
            <b>${device.name || device.address}</b>
            <small>${device.address}${device.connected ? ' · connected' : device.paired ? ' · paired' : ' · available'}</small>
          </span>
          <span class="radio-actions">
            ${pairedDevice
              ? html`
                  <button class="selection-pill" ?disabled=${busy} @click=${() => this.toggleQuickDevice(device)}>
                    ${isBusy ? 'Working…' : device.connected ? 'Disconnect' : 'Connect'}
                  </button>
                  <button class="selection-pill danger" ?disabled=${busy} @click=${() => this.forgetQuickDevice(device)}>Unpair</button>
                `
              : html`
                  <button class="selection-pill" ?disabled=${busy} @click=${() => this.pairQuickDevice(device)}>
                    ${isBusy ? 'Pairing…' : 'Pair'}
                  </button>
                `}
          </span>
        </div>
      `;
    };
    return html`
      ${this.renderQuickRadio({
        label: 'Bluetooth',
        iconName: 'bluetooth',
        powered: bt.powered,
        busy: busy || bt.scanning,
        disabled: !bt.supported,
        detail,
        onToggle: () => this.changeBluetoothPower(!bt.powered),
      })}
      ${bt.error ? html`<p class="setting-help error">${bt.error}</p>` : nothing}
      ${bt.adapter && bt.powered
        ? html`<p class="setting-help">Adapter: ${bt.adapter.alias || bt.adapter.name || bt.adapter.address} · ${bt.adapter.address}</p>`
        : nothing}
      ${!bt.powered
        ? html`<p class="setting-help">Turn on Bluetooth to pair and connect devices.</p>`
        : html`
            <div class="quick-section-head">
              <span class="setting-copy">
                <b>Bluetooth devices</b>
                <small>Paired devices stay bonded; nearby devices can be paired here.</small>
              </span>
              <button class="selection-pill" ?disabled=${busy || bt.scanning} @click=${() => this.scanQuick('bluetooth')}>
                ${bt.scanning ? 'Searching…' : 'Scan'}
              </button>
            </div>
            <div class="quick-list">
              ${paired.length
                ? html`<div class="quick-group-title">Paired</div>${paired.map(deviceRow)}`
                : nothing}
              ${nearby.length
                ? html`<div class="quick-group-title">Available nearby</div>${nearby.map(deviceRow)}`
                : nothing}
              ${!paired.length && !nearby.length
                ? html`<p class="setting-help">No Bluetooth devices found. Tap Scan to search for nearby devices.</p>`
                : nothing}
            </div>
          `}
    `;
  }

  renderQuickPanel() {
    const kind = this.quickPanel;
    if (!kind) return nothing;
    const title = kind === 'wifi' ? 'Wi-Fi' : 'Bluetooth';
    return html`
      <section class="quick-panel" aria-label=${`${title} controls`}>
        <div class="quick-panel-head">
          <button class="quick-panel-back" @click=${() => this.closeQuickPanel()}>
            ${icon('chevron-left', 18)}<span>Back</span>
          </button>
          <b>${title}</b>
          <button
            class="quick-panel-done"
            @click=${() => {
              this.quickPanel = '';
              this.surface = 'home';
              this.shadeExpanded = false;
              this.requestUpdate();
            }}
          >Done</button>
        </div>
        ${this.quickError ? html`<p class="quick-feedback error">${this.quickError}</p>` : nothing}
        ${this.quickMessage ? html`<p class="quick-feedback">${this.quickMessage}</p>` : nothing}
        <div class="quick-panel-scroll">
          ${kind === 'wifi' ? this.renderWifiQuickPanel() : this.renderBluetoothQuickPanel()}
        </div>
      </section>
    `;
  }

  /** One line under a quick tile that says what the switch actually does. */
  quickDetail(label, on) {
    const wifi = wifiState.get();
    const bluetooth = bluetoothState.get();
    if (label === 'Wi-Fi') {
      if (wifi.busy === 'power') return 'Changing…';
      if (!on) return 'Off';
      if (wifi.connected?.ssid) return wifi.connected.ssid;
      return 'Not connected';
    }
    if (label === 'Bluetooth') {
      if (bluetooth.busy === 'power') return 'Changing…';
      if (!on) return 'Off';
      const connected = bluetooth.devices.filter(device => device.connected);
      if (connected.length) return connected[0].name;
      const paired = bluetooth.devices.filter(device => device.paired);
      return paired.length ? `${paired.length} paired` : 'No devices';
    }
    if (label === 'Airplane mode') return on ? 'Radios off' : 'Radios on';
    if (label === 'Do not disturb') return on ? 'Notifications muted' : 'Notifications on';
    if (label === 'Dark') return on ? 'Dark theme' : 'Light theme';
    return on ? 'On' : 'Off';
  }

  quickEnabled(label, current) {
    if (label === 'Wi-Fi') return wifiState.get().powered;
    if (label === 'Bluetooth') return bluetoothState.get().powered;
    return Boolean(current[label]);
  }

  quickBusy(label) {
    if (label === 'Wi-Fi') return Boolean(wifiState.get().busy);
    if (label === 'Bluetooth') return Boolean(bluetoothState.get().busy);
    if (label === 'Airplane mode') return Boolean(wifiState.get().busy || bluetoothState.get().busy);
    return false;
  }

  renderHome() {
    const homeApps = this.homeApps;
    const dock = HOME_DOCK.map(id => apps.find(app => app.id === id)).filter(Boolean);
    return html`
      <div class="home-screen">
        <div class="home-topline">
          <button class="weather-chip" @click=${() => this.launch('browser')}>
            ${icon('cloud', 19)}
            <span><b>19°</b><small>Clear skies</small></span>
          </button>
          <div class="home-tools">
            <button class="ai-launch" @click=${() => {
              this.aiOpen = true;
              this.requestUpdate();
            }} aria-label="Open Orbit AI">${icon('sparkles', 17)}</button>
            <button class="edit-trigger" @click=${() => {
              this.surface = 'edit';
              this.requestUpdate();
            }} aria-label="Personalize home"><span></span><span></span><span></span></button>
          </div>
        </div>
        <div class="clock-widget"><span>${time.get()}</span><small>${dateLabel.get()}</small></div>
        ${this.page === 0
          ? html`
              <div class="home-grid">
                ${homeApps.slice(0, 8).map(
                  app => html`
                    <div
                      @contextmenu=${event => {
                        event.preventDefault();
                        this.openContext(app);
                      }}
                      @touchstart=${() => this.startLongPress(app)}
                      @touchend=${() => {
                        if (this.#longPress) {
                          window.clearTimeout(this.#longPress);
                          this.#longPress = null;
                        }
                      }}
                    >
                      ${this.appIcon(app, {
                        onClick: () => this.launch(app.id),
                        onContextMenu: event => {
                          event.preventDefault();
                          this.openContext(app);
                        },
                      })}
                    </div>
                  `,
                )}
              </div>
              ${this.renderHomeSearch()}
            `
          : html`
              <div class="home-grid home-grid-secondary">
                ${homeApps.slice(8).map(
                  app => html`
                    <div @contextmenu=${event => {
                      event.preventDefault();
                      this.openContext(app);
                    }}>${this.appIcon(app, { onClick: () => this.launch(app.id) })}</div>
                  `,
                )}
                ${homeWidget.get()
                  ? html`<button class="widget-added" @click=${() => homeWidget.set(false)}>
                      ${icon('calendar-days')} Tap to configure widget
                    </button>`
                  : nothing}
              </div>
              ${this.renderHomeSearch()}
            `}
        <div class="home-pagination">
          <button class=${this.page === 0 ? 'selected' : ''} @click=${() => {
            this.page = 0;
            this.requestUpdate();
          }}></button>
          <button class=${this.page === 1 ? 'selected' : ''} @click=${() => {
            this.page = 1;
            this.requestUpdate();
          }}></button>
        </div>
        <div class="dock">
          ${dock.map(app => this.appIcon(app, { small: true, onClick: () => this.launch(app.id) }))}
        </div>
      </div>
    `;
  }

  renderHomeSearch() {
    return html`
      <div
        class="home-search"
        role="button"
        tabindex="0"
        @click=${() => {
          this.surface = 'drawer';
          this.requestUpdate();
        }}
        @keydown=${event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            this.surface = 'drawer';
            this.requestUpdate();
          }
        }}
      >
        ${icon('search', 17)}<span>Search anything</span>
        <button
          type="button"
          class="ai-trigger"
          @click=${event => {
            event.stopPropagation();
            this.aiOpen = true;
            this.requestUpdate();
          }}
          aria-label="Ask Orbit AI"
        >${icon('sparkles', 15)}</button>
      </div>
    `;
  }

  renderDrawer() {
    const recent = this.recentApps.length ? this.recentApps : apps.slice(0, 4);
    return html`
      <div class="drawer-screen">
        <div class="drawer-grab"></div>
        <div class="drawer-title">
          <div><small>YOUR LIBRARY</small><h2>Apps</h2></div>
          <button @click=${() => {
            this.surface = 'home';
            this.requestUpdate();
          }}>${icon('x')}</button>
        </div>
        <label class="search-field drawer-search">
          ${icon('search', 17)}
          <input
            autofocus
            placeholder="Search apps"
            .value=${this.search}
            @input=${event => {
              this.search = event.target.value;
              this.requestUpdate();
            }}
          />
        </label>
        <div class="drawer-categories">
          ${DRAWER_CATEGORIES.map(
            label => html`<button class=${this.drawerCategory === label ? 'active' : ''} @click=${() => {
              this.drawerCategory = label;
              this.requestUpdate();
            }}>${label}</button>`,
          )}
        </div>
        ${this.drawerCategory === 'Categories'
          ? html`
              <div class="category-chips">
                ${CATEGORY_APPS.map(
                  label => html`<button @click=${() => {
                    this.search = label === 'Media' ? 'Photos' : label === 'Utilities' ? 'Clock' : label === 'Communication' ? 'People' : 'Calendar';
                    this.requestUpdate();
                  }}>${label}</button>`,
                )}
              </div>
            `
          : nothing}
        <div class="section-label">RECENT</div>
        <div class="recent-apps">
          ${recent.slice(0, 4).map(app => this.appIcon(app, { onClick: () => this.launch(app.id) }))}
        </div>
        <div class="section-label all-app-title">ALL APPLICATIONS <span>${this.filteredApps.length}</span></div>
        <div class="drawer-list">
          ${this.filteredApps.map(
            app => html`
              <button
                @click=${() => this.launch(app.id)}
                @contextmenu=${event => {
                  event.preventDefault();
                  this.openContext(app);
                }}
              >
                <span class="mini-app-icon" style=${styleMap({ '--app-color': app.color })}>${icon(app.icon, 20)}</span>
                <span>${app.label}</span>${icon('chevron-right', 16)}
              </button>
            `,
          )}
        </div>
      </div>
    `;
  }

  renderEditSheet() {
    return html`
      <div class="edit-sheet">
        <div class="drawer-grab"></div>
        <div class="sheet-title">
          <b>Personalize home</b>
          <button @click=${() => {
            this.surface = 'home';
            this.requestUpdate();
          }}>${icon('check')}</button>
        </div>
        <p>Make this space yours.</p>
        <div class="setting-line">
          <span>Grid size</span>
          <small>Adapts to screen width</small>
        </div>
        <div class="setting-line">
          <span>App labels</span>
          <button
            class=${`toggle ${showHomeLabels.get() ? 'on' : ''}`}
            aria-label="App labels"
            aria-pressed=${showHomeLabels.get() ? 'true' : 'false'}
            @click=${() => showHomeLabels.set(!showHomeLabels.get())}
          ><i></i></button>
        </div>
        <div class="setting-line">
          <span>Wallpaper</span>
          <button class="selection-pill" @click=${() => this.launch('settings')}>Change</button>
        </div>
        <button class="edit-action" @click=${() => homeWidget.set(!homeWidget.get())}>
          ${icon('plus', 18)} ${homeWidget.get() ? 'Remove widget' : 'Add a widget'}
        </button>
        <button class="edit-action" @click=${() => {
          this.surface = 'drawer';
          this.requestUpdate();
        }}>${icon('grid-2x2', 18)} Add apps</button>
      </div>
    `;
  }

  renderRecents() {
    const recent = this.recentApps;
    return html`
      <div class="recents-screen">
        <div class="recents-top">
          <span>Recent apps</span>
          <button @click=${() => this.goHome()}>Done</button>
        </div>
        <div class="recent-cards">
          ${recent.length
            ? recent.map(
                app => html`
                  <div
                    class="recent-card"
                    @click=${() => this.launch(app.id)}
                    @touchstart=${event => {
                      this.#recentTouchStart = event.touches[0].clientY;
                      this.startLongPress(app);
                    }}
                    @touchend=${event => {
                      const start = this.#recentTouchStart;
                      if (this.#longPress) {
                        window.clearTimeout(this.#longPress);
                        this.#longPress = null;
                      }
                      if (start !== null && start - event.changedTouches[0].clientY > 70) {
                        this.recentAppIds = this.recentAppIds.filter(id => id !== app.id);
                        this.requestUpdate();
                      }
                      this.#recentTouchStart = null;
                    }}
                  >
                    <div class="recent-preview">
                      <div class="recent-app-head">
                        <span class="mini-app-icon" style=${styleMap({ '--app-color': app.color })}>${icon(app.icon, 15)}</span>
                        ${app.label}
                        <button
                          @click=${event => {
                            event.stopPropagation();
                            this.recentAppIds = this.recentAppIds.filter(id => id !== app.id);
                            this.requestUpdate();
                          }}
                          aria-label=${`Close ${app.label}`}
                        >${icon('x', 15)}</button>
                      </div>
                      <div class="recent-preview-content">
                        ${icon(app.icon, 25)}<b>${app.label}</b><small>${app.subtitle}</small>
                      </div>
                    </div>
                  </div>
                `,
              )
            : html`<div class="empty-recents">No recent apps yet</div>`}
        </div>
        <button class="clear-recent" @click=${() => {
          this.recentAppIds = [];
          this.goHome();
        }}>${icon('x', 16)} Clear all</button>
      </div>
    `;
  }

  renderShade() {
    const allow = allowNotifications.get();
    const list = allow ? notifications.get() : [];
    const currentToggles = toggles.get();
    const quiet = Boolean(currentToggles['Do not disturb']);
    return html`
      <div class=${`shade-screen ${this.shadeExpanded ? 'expanded' : ''} ${this.quickPanel ? 'panel-open' : ''}`}>
        <div class="shade-handle" @click=${() => {
          this.shadeExpanded = !this.shadeExpanded;
          this.requestUpdate();
        }}><span></span></div>
        ${this.quickPanel
          ? this.renderQuickPanel()
          : html`
              <div class="shade-heading">
                <div><strong>${time.get()}</strong><span>${dateLabel.get()}</span></div>
                <div class="shade-actions">
                  <button @click=${() => this.launch('settings')} aria-label="Settings">${icon('settings', 20)}</button>
                  <button @click=${() => this.lockDevice()} aria-label="Lock device">${icon('lock', 18)}</button>
                </div>
              </div>
              <div class="shade-body">
                <div class="shade-controls">
                  <div class="quick-grid">
                    ${quickItems.slice(0, this.shadeExpanded ? 8 : 4).map(({ label, icon: name }) => {
                      const on = this.quickEnabled(label, currentToggles);
                      const busy = this.quickBusy(label);
                      const detail = this.quickDetail(label, on);
                      const opensPanel = label === 'Wi-Fi' || label === 'Bluetooth';
                      const handle = () => {
                        if (label === 'Wi-Fi') return this.openQuickPanel('wifi');
                        if (label === 'Bluetooth') return this.openQuickPanel('bluetooth');
                        if (label === 'Airplane mode') return this.toggleAirplane();
                        if (label === 'Dark') {
                          toggleQuick('Dark');
                          themeLight.set(on);
                          return undefined;
                        }
                        toggleQuick(label);
                        return undefined;
                      };
                      return html`
                        <button
                          class=${`quick-tile ${on ? 'enabled' : ''} ${busy ? 'busy' : ''} ${opensPanel ? 'quick-tile-panel' : ''}`}
                          ?disabled=${busy}
                          aria-pressed=${on ? 'true' : 'false'}
                          aria-haspopup=${opensPanel ? 'dialog' : nothing}
                          aria-label=${`${label}: ${detail}${opensPanel ? ' — open controls' : ''}`}
                          @click=${handle}
                        >
                          <span>${icon(name, 19)}</span><b>${label}</b><small>${busy ? 'Working…' : detail}</small>
                        </button>
                      `;
                    })}
                  </div>
                  <div class="shade-sliders">
                    <div>
                      ${icon('sun', 16)}
                      <input
                        aria-label="Brightness"
                        type="range"
                        min="1"
                        max="100"
                        .value=${String(brightness.get())}
                        @input=${event => applyBrightness(Number(event.target.value))}
                      />
                      <span>${brightness.get()}%</span>
                    </div>
                    ${brightnessNote.get() ? html`<small class="system-note">${brightnessNote.get()}</small>` : nothing}
                    <small class="system-note">${busOnline.get() ? 'Mongo bus connected' : 'Mongo bus offline'}${localMirror.get().pending > 0 ? ` · ${localMirror.get().pending} queued locally` : ''}</small>
                    <div>
                      ${icon('volume-2', 16)}
                      <input
                        aria-label="Volume"
                        type="range"
                        min="0"
                        max="100"
                        .value=${String(volume.get() ?? 0)}
                        ?disabled=${volume.get() == null}
                        @input=${event => applyVolume(Number(event.target.value))}
                      />
                      <span>${volume.get() == null ? '—' : `${volume.get()}%`}</span>
                    </div>
                    ${volumeNote.get() ? html`<small class="system-note">${volumeNote.get()}</small>` : nothing}
                  </div>
                </div>
                <div class="shade-notifications">
                  <div class="notification-heading">
                    <b>Notifications</b>
                    <button @click=${() => (list.length ? clearNotifications() : this.launch('settings'))}>
                      ${list.length ? 'Clear all' : 'Manage'}
                    </button>
                  </div>
                  <div class="notifications-list">
                    ${!allow
                      ? html`<div class="notifications-empty">Notifications are turned off in Settings.</div>`
                      : quiet
                        ? html`<div class="notifications-empty">Do not disturb is on. New alerts are hidden.</div>`
                        : list.length
                          ? list.map(
                              note => html`
                                <div
                                  class=${`notification ${this.noticeExpanded === note.id ? 'notification-open' : ''}`}
                                  @click=${() => {
                                    this.noticeExpanded = this.noticeExpanded === note.id ? null : note.id;
                                    this.requestUpdate();
                                  }}
                                >
                                  <span class="notification-icon">${icon(note.icon ?? 'info-circle', 16)}</span>
                                  <div class="flex-1">
                                    <div class="notification-meta"><b>${note.app}</b><small>${note.time}</small></div>
                                    <strong>${note.title}</strong>
                                    <p>${note.text}</p>
                                    ${this.noticeExpanded === note.id
                                      ? html`
                                          <div class="notification-actions">
                                            <button>Reply</button>
                                            <button @click=${event => {
                                              event.stopPropagation();
                                              dismissNotification(note.id);
                                            }}>Dismiss</button>
                                          </div>
                                        `
                                      : nothing}
                                  </div>
                                  <button
                                    class="notification-dismiss"
                                    @click=${event => {
                                      event.stopPropagation();
                                      dismissNotification(note.id);
                                    }}
                                    aria-label="Dismiss notification"
                                  >${icon('x', 15)}</button>
                                </div>
                              `,
                            )
                          : html`<div class="notifications-empty">You&apos;re all caught up.</div>`}
                  </div>
                  <div class="shade-footer">
                    <span>Manage</span>
                    <button @click=${() => {
                      this.surface = 'home';
                      this.shadeExpanded = false;
                      this.quickPanel = '';
                      this.requestUpdate();
                    }}>Done</button>
                  </div>
                </div>
              </div>
            `}
      </div>
    `;
  }

  renderContext() {
    const app = this.context;
    if (!app) return nothing;
    const hidden = hiddenHomeApps.get().includes(app.id);
    return html`
      <div class="context-backdrop" @click=${() => {
        this.context = null;
        this.requestUpdate();
      }}>
        <div class="context-menu" @click=${event => event.stopPropagation()}>
          <div class="context-app">
            <span class="mini-app-icon" style=${styleMap({ '--app-color': app.color })}>${icon(app.icon, 20)}</span>
            <b>${app.label}</b>
          </div>
          <button @click=${() => this.launch(app.id)}>${icon('play', 17)} Open</button>
          <button @click=${() => {
            this.context = null;
            this.launch('settings');
          }}>${icon('info', 17)} App info</button>
          <button @click=${() => {
            const current = hiddenHomeApps.get();
            hiddenHomeApps.set(current.includes(app.id) ? current.filter(id => id !== app.id) : [...current, app.id]);
            this.context = null;
            this.requestUpdate();
          }}>
            ${icon('trash-2', 17)} ${hidden ? 'Add to home' : 'Remove from home'}
          </button>
        </div>
      </div>
    `;
  }

  renderLockScreen() {
    const quiet = Boolean(toggles.get()['Do not disturb']);
    const list = showLockNotifications.get() && allowNotifications.get() && !quiet ? notifications.get() : [];
    const [clock, meridiem] = time.get().split(' ');
    return html`
      <div class="lock-screen">
        <div class="lock-screen-top">
          <span class="lock-indicator">${icon('lock', 13)} ORBIT ONE</span><span>${dateLabel.get()}</span>
        </div>
        <div class="lock-clock"><strong>${clock}</strong><span>${meridiem ?? ''}</span></div>
        <div class="lock-date">${dateLabel.get()}</div>
        <div class="lock-notifications">
          ${list.slice(0, 2).map(
            note => html`
              <div class="lock-notification">
                <span class="lock-message-icon">${icon(note.icon ?? 'info-circle', 17)}</span>
                <div>
                  <div class="lock-notification-head"><b>${note.app}</b><small>${note.time}</small></div>
                  <strong>${note.title}</strong>
                  <p>${note.text}</p>
                </div>
              </div>
            `,
          )}
        </div>
        <div class="lock-screen-bottom">
          <span>${this.auth?.configured
            ? 'Use your passkey to unlock'
            : 'No passkey enrolled'}</span>
          <div class="lock-actions">
            <button
              class=${`fingerprint-button ${this.biometric && this.unlockMethod === 'passkey' ? 'fingerprint-reading' : ''}`}
              @click=${() => this.unlockWithPasskey()}
              ?disabled=${this.authBusy}
              aria-label="Unlock with a passkey"
            >${icon('fingerprint', 31)}</button>
            ${this.auth?.methods?.passkey
              ? html`
                  <button
                    class=${`lock-key-button ${this.biometric && this.unlockMethod === 'key' ? 'fingerprint-reading' : ''}`}
                    @click=${() => this.unlockWithSecurityKey()}
                    ?disabled=${this.authBusy}
                    aria-label="Unlock with a security key"
                  >${icon('shield-check', 26)}</button>
                `
              : nothing}
          </div>
          <span>${this.auth?.configured
            ? 'Platform passkey or security key'
            : 'Add one in Settings › Privacy & security'}</span>
          ${this.authError ? html`<span class="lock-error">${this.authError}</span>` : nothing}
        </div>
        ${this.biometric
          ? html`
              <div class="biometric-overlay" role="status" aria-live="polite">
                <div class="biometric-dialog">
                  <div class="biometric-symbol">${icon(this.unlockMethod === 'key' ? 'key' : 'fingerprint', 32)}</div>
                  <b>Confirm it&apos;s you</b>
                  <p>${this.unlockMethod === 'key' ? 'Touch your security key' : 'Confirm with your passkey'}</p>
                  <span class="biometric-progress">Waiting for the authenticator…</span>
                  <button @click=${() => {
                    this.#authAbort?.abort();
                    this.#authAbort = null;
                    this.biometric = false;
                    this.authBusy = false;
                    this.unlockMethod = '';
                    if (this.#biometricTimer) window.clearTimeout(this.#biometricTimer);
                    this.#biometricTimer = null;
                    this.requestUpdate();
                  }}>Cancel</button>
                </div>
              </div>
            `
          : nothing}
      </div>
    `;
  }

  render() {
    const light = themeLight.get();
    const mode = navMode.get();
    const isHome = !this.activeApp && (this.surface === 'home' || this.surface === 'edit');
    const wallpaperVisible = this.surface === 'home' || this.surface === 'drawer' || this.surface === 'edit';
    const currentApp = this.activeApp ? apps.find(app => app.id === this.activeApp) : null;
    return html`
      <main
        class=${`os-stage ${light ? 'light-mode' : ''} ${reduceMotion.get() ? 'reduce-motion' : ''}`}
        style=${styleMap({ '--accent': accent.get(), '--wallpaper': `url("${wallpaper.get() || './orbit-wallpaper.png'}")` })}
        @touchstart=${event => this.onTouchStart(event)}
        @touchmove=${event => this.onTouchMove(event)}
        @touchend=${event => this.onTouchEnd(event)}
        @pointerdown=${event => this.onPointerDown(event)}
        @pointermove=${event => this.onPointerMove(event)}
        @pointerup=${event => this.onPointerUp(event)}
        @pointercancel=${() => this.onPointerCancel()}
        @touchcancel=${() => this.onPointerCancel()}
      >
        <div
          class="phone-shell"
          ${ref(element => {
            this.#shell = element;
          })}
          data-cue=${this.gestureCue}
        >
          <div class=${`wallpaper ${wallpaperVisible ? 'wallpaper-visible' : ''}`}></div>
          ${this.renderStatusBar()}
          ${isHome ? this.renderHome() : nothing}
          ${this.surface === 'drawer' && !this.activeApp ? this.renderDrawer() : nothing}
          ${this.activeApp
            ? html`<div class="app-window" style=${styleMap({ '--app-accent': currentApp?.color ?? '' })}></div>`
            : nothing}
          ${this.surface === 'edit' && !this.activeApp ? this.renderEditSheet() : nothing}
          ${this.surface === 'recents' ? this.renderRecents() : nothing}
          ${this.surface === 'shade' ? this.renderShade() : nothing}
          ${this.context ? this.renderContext() : nothing}
          ${this.locked ? this.renderLockScreen() : nothing}
          ${mode === 'buttons' && !this.locked
            ? html`
                <div class="three-button-nav">
                  <button @click=${() => this.back()}>${icon('chevron-left')}</button>
                  <button @click=${() => this.goHome()}><span></span></button>
                  <button @click=${() => {
                    this.surface = 'recents';
                    this.requestUpdate();
                  }}>${icon('grid-2x2')}</button>
                </div>
              `
            : nothing}
          ${!this.locked
            ? html`
                <button
                  class=${`gesture-bar ${mode === 'buttons' ? 'nav-buttons' : ''}`}
                  aria-label="Go home"
                  @click=${() => this.tapGestureBar()}
                  @contextmenu=${event => {
                    event.preventDefault();
                    this.surface = 'recents';
                    this.requestUpdate();
                  }}
                ><span></span></button>
              `
            : nothing}
          ${!this.locked ? html`<div class="gesture-hint" aria-hidden="true"></div>` : nothing}
          ${!this.locked && mode === 'gesture'
            ? html`
                <div class="edge-back" aria-hidden="true"></div>
                <div class="side-gesture" aria-hidden="true"></div>
                <div class="gesture-zone" aria-hidden="true"></div>
              `
            : nothing}
          <div class="gesture-cue" aria-hidden="true">
            <span class="cue-pill"></span>
            <span class="cue-label">
              ${this.gestureCue === 'recents'
                ? 'Recent apps'
                : this.gestureCue === 'home'
                  ? 'Home'
                  : this.gestureCue === 'shade'
                    ? 'Notifications'
                    : ''}
            </span>
          </div>
          <div class="edge-cue edge-cue-left" aria-hidden="true"></div>
          <div class="edge-cue edge-cue-right" aria-hidden="true"></div>
          <orbit-ai .open=${this.aiOpen && !this.locked} .onClose=${() => {
            this.aiOpen = false;
            this.requestUpdate();
          }}></orbit-ai>
        </div>
      </main>
    `;
  }
}

define('orbit-os', OsShell);
