import { OrbitElement, html, nothing, define, styleMap, ref, repeat } from './lib/element.js';
import { icon } from './lib/icon.js';
import { apps, canonicalAppId, quickItems } from './app-registry.js';
import { APP_TAGS } from './apps/index.js';
import './omnibar.js';
import './globe-wallpaper.js';
import {
  accent,
  allowNotifications,
  earthBrightness,
  earthSpin,
  earthView,
  floatingLayout,
  hiddenHomeApps,
  homeWidget,
  omnibarOpacity,
  reduceMotion,
  resetEarthView,
  setEarthSpin,
  setEarthView,
  setToggleValue,
  showHomeLabels,
  showLockNotifications,
  themeLight,
  toggles,
  toggleQuick,
  zoomEarth,
} from './stores/settings.js';
import {
  EARTH_ZOOM_MAX,
  EARTH_ZOOM_MIN,
  EARTH_ZOOM_STEP,
  isDefaultEarthView,
  normalizeEarthView,
} from './lib/planet-view.js';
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
  time,
  volume,
  volumeNote,
  wifiState,
} from './stores/device.js';
import {
  getAuthStatus,
  lockShell,
  registerPasskey,
  unlockWithPasskey,
  webAuthnSupported,
} from './lib/auth.js';
import {
  enable as enableOrbit,
  initializeIdentity,
  loadDoorbell,
} from './lib/doorbell.js';
import { issues, progressGoals } from './stores/trackers.js';
import { goalPercent, goalProgress, issueProgress } from './lib/progress.js';

const DRAWER_CATEGORIES = ['All apps', 'Categories'];
const CATEGORY_APPS = ['Communication', 'Productivity', 'Media', 'Utilities'];

const FLOAT_KEY = 'floating-layout';
const FLOAT_HOLD_MS = 2200;
const FLOAT_MIN_WIDTH = 64;
const FLOAT_MIN_HEIGHT = 44;
const FLOAT_MIN_SCALE = 0.45;
const FLOAT_MAX_SCALE = 2.6;
const FLOAT_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const clampNumber = (value, min, max) => Math.max(min, Math.min(max, value));

const ISSUE_STATUS_META = {
  open: { label: 'Open', icon: 'circle-minus' },
  doing: { label: 'In progress', icon: 'activity' },
  blocked: { label: 'Blocked', icon: 'alert-triangle' },
  done: { label: 'Done', icon: 'circle-check' },
};
const ISSUE_STATUS_ORDER = { open: 0, doing: 1, blocked: 2, done: 3 };
const ISSUE_PRIORITY_ORDER = { high: 0, normal: 1, low: 2 };
const issueStatusOf = item => (ISSUE_STATUS_META[item?.status] ? item.status : 'open');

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
  search = '';
  context = null;
  omnibarState = { active: false, open: false, osk: false, hidden: false, panel: '', layer: 'abc' };
  gestureCue = 'none';
  drawerCategory = 'All apps';
  noticeExpanded = null;
  locked = true;
  authReady = false;
  biometric = false;
  auth = null;
  authError = '';
  authBusy = false;
  unlockMethod = '';
  setupName = '';
  setupError = '';
  floating = {};
  activeFloat = '';
  floatArming = '';

  #touchStart = null;
  #pointerStart = null;
  #pointerDragging = false;
  #longPress = null;
  #recentTouchStart = null;
  #shell = null;
  #omnibar = null;
  #mounted = null;
  #mountedId = null;
  #pendingAction = '';
  #biometricTimer = null;
  #authAbort = null;
  #floatHold = null;
  #floatPointers = new Map();
  #floatDrag = null;
  #floatPinch = null;
  #floatResize = null;
  #floatListeners = false;
  #floatZ = 20;
  #floatJust = '';
  #floatJustTimer = null;
  #floatSaved = '';
  #floatSavedTimer = null;
  #suppressNextClick = false;
  #savingFloat = false;

  onConnected() {
    startDeviceRuntime();
    for (const store of [
      accent,
      omnibarOpacity,
      themeLight,
      earthBrightness,
      earthSpin,
      earthView,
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
      brightness,
      brightnessNote,
      volume,
      volumeNote,
      busOnline,
      issues,
      progressGoals,
    ]) {
      this.subscribeStore(store);
    }
    this.onCleanup(
      floatingLayout.subscribe(value => {
        if (this.#savingFloat) return;
        this.applyFloatingLayout(value);
      }),
    );
    this.applyFloatingLayout(floatingLayout.get());
    this.on(window, 'keydown', event => this.onKeydown(event));
    this.on(window, 'orbit-auth-changed', () => this.refreshAuth());
    this.on(window, 'resize', () => {
      if (this.clampAllFloating()) {
        this.saveFloatingLayout();
        this.requestUpdate();
      }
    });
    // A long press that lifts a component (or the release of a drag / the
    // first tap that selects a floating tile) must not also activate it.
    // The pending flag is one-shot and any fresh press clears it.
    this.on(
      window,
      'pointerdown',
      () => {
        this.#suppressNextClick = false;
      },
      true,
    );
    this.on(
      window,
      'click',
      event => {
        if (!this.#suppressNextClick) return;
        this.#suppressNextClick = false;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
    this.onCleanup(() => {
      if (this.#longPress) window.clearTimeout(this.#longPress);
      if (this.#biometricTimer) window.clearTimeout(this.#biometricTimer);
      if (this.#floatJustTimer) window.clearTimeout(this.#floatJustTimer);
      if (this.#floatSavedTimer) window.clearTimeout(this.#floatSavedTimer);
      this.cancelFloatHold();
      this.removeFloatListeners();
    });
    this.refreshAuth();
  }

  /* ------------------------------------------------------- identity gate */

  /**
   * The single entry gate. A page load starts locked: either this device has
   * no grant yet (onboarding) or the user must assert the stored passkey.
   */
  async refreshAuth() {
    await loadDoorbell().catch(() => undefined);
    try {
      const status = await getAuthStatus();
      this.auth = status;
      this.locked = !status?.unlocked;
    } catch (error) {
      this.auth = null;
      this.locked = true;
      this.authError = error?.message || 'The identity store could not be read.';
    } finally {
      this.authReady = true;
    }
    if (this.locked) {
      this.activeApp = null;
      this.context = null;
      this.surface = 'home';
      this.quickPanel = '';
      this.shadeExpanded = false;
    }
    this.requestUpdate();
  }

  /** Lock immediately and drop the in-memory entry session. */
  async lockDevice() {
    this.#authAbort?.abort();
    this.locked = true;
    this.authError = '';
    this.surface = 'home';
    this.activeApp = null;
    this.context = null;
    this.quickPanel = '';
    this.requestUpdate();
    await lockShell();
    this.auth = { ...(this.auth ?? {}), unlocked: false };
    this.requestUpdate();
  }

  /** Assert the stored passkey grant and enter the shell. */
  async unlock(method = 'platform') {
    if (this.authBusy || !this.auth?.configured) return;
    this.authError = '';
    this.authBusy = true;
    this.biometric = true;
    this.unlockMethod = method === 'cross-platform' ? 'key' : 'passkey';
    this.#authAbort = new AbortController();
    this.requestUpdate();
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

  /** Onboarding: sign the first passkey grant and create the local identity. */
  async createGrant(method = 'platform') {
    if (this.authBusy) return;
    const name = String(this.setupName || '').trim();
    if (!name) {
      this.setupError = 'Enter your name first.';
      this.requestUpdate();
      return;
    }
    if (!webAuthnSupported()) {
      this.setupError = 'This browser does not expose WebAuthn. Open the shell at http://localhost or over HTTPS.';
      this.requestUpdate();
      return;
    }
    this.setupError = '';
    this.authError = '';
    this.authBusy = true;
    this.biometric = true;
    this.unlockMethod = method === 'cross-platform' ? 'key' : 'passkey';
    this.#authAbort = new AbortController();
    this.requestUpdate();
    try {
      await registerPasskey({
        label: method === 'platform' ? 'This device' : 'Security key',
        attachment: method,
      });
      await initializeIdentity(name);
      try {
        await enableOrbit(name);
      } catch {
        // The passkey grant and identity exist even when push is unavailable.
      }
      try {
        this.auth = await getAuthStatus();
      } catch {
        this.auth = { ...(this.auth ?? {}), configured: true, unlocked: true };
      }
      this.locked = false;
      this.authError = '';
      this.setupError = '';
      this.setupName = '';
      window.dispatchEvent(new CustomEvent('orbit-identity-changed'));
    } catch (error) {
      this.setupError = error?.message || 'The passkey grant could not be created.';
    } finally {
      this.biometric = false;
      this.authBusy = false;
      this.unlockMethod = '';
      this.#authAbort = null;
      this.requestUpdate();
    }
  }

  updated() {
    this.syncApp();
    if (this.clampAllFloating()) {
      this.saveFloatingLayout();
      this.requestUpdate();
    }
  }

  clampAllFloating() {
    if (!this.#shell) return false;
    let changed = false;
    for (const entry of Object.values(this.floating)) {
      const x = entry.x;
      const y = entry.y;
      this.clampFloat(entry);
      if (entry.x !== x || entry.y !== y) changed = true;
    }
    return changed;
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
    if (this.#pendingAction) {
      const action = this.#pendingAction;
      this.#pendingAction = '';
      element.applyAction?.(action);
    }
  }

  unmountApp() {
    if (this.#mounted && this.#mounted.isConnected) this.#mounted.remove();
    this.#mounted = null;
    this.#mountedId = null;
  }

  /* -------------------------------------------------------------- commands */

  launch(id, action = '') {
    if (this.locked) return;
    id = canonicalAppId(id);
    this.#pendingAction = action || '';
    this.activeApp = id;
    this.recentAppIds = [id, ...this.recentAppIds.filter(item => item !== id)];
    this.surface = 'home';
    this.quickPanel = '';
    this.context = null;
    this.requestUpdate();
  }

  goHome() {
    this.activeApp = null;
    this.surface = 'home';
    this.quickPanel = '';
    this.context = null;
    this.requestUpdate();
  }

  /** Bring the persistent omnibar forward from anywhere on the home surface. */
  openOmnibar() {
    if (this.locked) return;
    this.activeApp = null;
    this.surface = 'home';
    this.quickPanel = '';
    this.shadeExpanded = false;
    this.context = null;
    this.requestUpdate();
    window.requestAnimationFrame(() => this.#omnibar?.openOmnibar());
  }

  back() {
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
    const editing =
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement ||
      Boolean(event.target?.isContentEditable);
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.openOmnibar();
      return;
    }
    if (editing) return;
    if (event.key === 'Escape' || event.key === 'Backspace') {
      event.preventDefault();
      this.back();
      return;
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

  /* ----------------------------------------------------- floating components */

  normalizeFloatingLayout(raw) {
    const next = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return next;
    let maxZ = 20;
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      // Weather was removed, and app-grid/dock/page-dot sources are gone from
      // the home stage; ignore them if an older layout still contains them.
      if (id === 'weather' || id === 'pagination' || id === 'dock' || id.startsWith('app-')) continue;
      const x = Number(entry.x);
      const y = Number(entry.y);
      const w = Number(entry.w);
      const h = Number(entry.h);
      const scale = Number(entry.scale) || 1;
      if (![x, y, w, h].every(Number.isFinite)) continue;
      const z = Number(entry.z) || maxZ + 1;
      next[id] = {
        id,
        x,
        y,
        w: Math.max(FLOAT_MIN_WIDTH, w),
        h: Math.max(FLOAT_MIN_HEIGHT, h),
        baseW: Math.max(FLOAT_MIN_WIDTH, Number(entry.baseW) || w),
        baseH: Math.max(FLOAT_MIN_HEIGHT, Number(entry.baseH) || h),
        scale: clampNumber(scale, FLOAT_MIN_SCALE, FLOAT_MAX_SCALE),
        z,
        label: typeof entry.label === 'string' ? entry.label : id,
        html: typeof entry.html === 'string' ? entry.html : '',
      };
      maxZ = Math.max(maxZ, z);
    }
    return next;
  }

  serializeFloatingLayout(floating = this.floating) {
    const out = {};
    for (const [id, entry] of Object.entries(floating || {})) {
      if (id === 'weather') continue;
      out[id] = {
        x: Math.round(entry.x),
        y: Math.round(entry.y),
        w: Math.round(entry.w),
        h: Math.round(entry.h),
        baseW: Math.round(entry.baseW ?? entry.w),
        baseH: Math.round(entry.baseH ?? entry.h),
        scale: Number(entry.scale.toFixed(3)),
        z: entry.z,
        label: entry.label,
        html: entry.html || '',
      };
    }
    return out;
  }

  applyFloatingLayout(raw) {
    const next = this.normalizeFloatingLayout(raw);
    let maxZ = 20;
    for (const entry of Object.values(next)) maxZ = Math.max(maxZ, entry.z || 0);
    this.floating = next;
    this.#floatZ = maxZ;
    if (this.activeFloat && !next[this.activeFloat]) this.activeFloat = '';
    this.requestUpdate();
  }

  saveFloatingLayout() {
    const serialized = this.serializeFloatingLayout(this.floating);
    this.#savingFloat = true;
    try {
      floatingLayout.set(serialized);
    } finally {
      this.#savingFloat = false;
    }
  }

  /** Explicit toolbar save with brief "Saved" confirmation; drags already autosave. */
  saveFloatPosition(id) {
    if (!this.floating[id]) return;
    this.focusFloating(id);
    this.saveFloatingLayout();
    this.#floatSaved = id;
    window.clearTimeout(this.#floatSavedTimer);
    this.#floatSavedTimer = window.setTimeout(() => {
      this.#floatSavedTimer = null;
      if (this.#floatSaved === id) {
        this.#floatSaved = '';
        this.requestUpdate();
      }
    }, 1400);
    this.requestUpdate();
  }

  shellBounds() {
    return {
      w: this.#shell?.clientWidth || window.innerWidth,
      h: this.#shell?.clientHeight || window.innerHeight,
    };
  }

  clampFloat(entry) {
    const bounds = this.shellBounds();
    const visibleW = entry.w * entry.scale;
    const visibleH = entry.h * entry.scale;
    entry.x = clampNumber(entry.x, 0, Math.max(0, bounds.w - visibleW));
    entry.y = clampNumber(entry.y, 0, Math.max(0, bounds.h - visibleH));
  }

  focusFloating(id, force = false) {
    const entry = this.floating[id];
    if (!entry) return;
    const top = Object.values(this.floating).reduce((max, item) => Math.max(max, item.z || 0), 0);
    const changed = this.activeFloat !== id || force;
    this.activeFloat = id;
    if (entry.z <= top) {
      this.#floatZ += 1;
      entry.z = this.#floatZ;
    }
    if (changed) this.requestUpdate();
  }

  /* Long-press (2.2s) a `[data-floatable]` component to lift it into a
     free-floating glass tile. The source stays hidden in its slot so the
     original layout can be restored with one tap. */
  armFloatHold(event) {
    this.cancelFloatHold();
    if (event.button !== undefined && event.button !== 0) return;
    if (this.surface !== 'home' || this.locked || this.activeApp || this.context) return;
    if (this.omnibarState.open) return;
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest('[data-floatable="true"][data-float-id]');
    if (!target || !this.#shell?.contains(target)) return;
    if (target.closest('.orbit-omnibar, input, textarea, select, [contenteditable="true"]')) return;
    const id = target.getAttribute('data-float-id');
    if (!id) return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const onMove = moveEvent => {
      if (moveEvent.pointerId !== pointerId) return;
      if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) <= 8) return;
      this.cancelFloatHold();
    };
    const onUp = upEvent => {
      if (upEvent.pointerId !== pointerId) return;
      this.cancelFloatHold();
    };
    const onCancel = cancelEvent => {
      if (cancelEvent.pointerId !== undefined && cancelEvent.pointerId !== pointerId) return;
      this.cancelFloatHold();
    };
    // Real mobile browsers fire `contextmenu` around 500ms into a touch hold.
    // Swallow it while our hold is arming so the 2.2s float gesture can finish;
    // a normal right-click (button 2) never arms a hold and stays untouched.
    const onContext = contextEvent => {
      if (contextEvent.sourceCapabilities?.firesTouchEvents || contextEvent.button === -1 || contextEvent.button === 0) {
        contextEvent.preventDefault();
        contextEvent.stopImmediatePropagation();
      }
    };
    const timer = window.setTimeout(() => this.triggerFloatHold(), FLOAT_HOLD_MS);
    this.#floatHold = { id, target, pointerId, timer, onMove, onUp, onCancel, onContext };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('contextmenu', onContext, true);
    this.floatArming = id;
    this.requestUpdate();
  }

  discardFloatHold() {
    const hold = this.#floatHold;
    if (!hold) return;
    window.clearTimeout(hold.timer);
    window.removeEventListener('pointermove', hold.onMove, true);
    window.removeEventListener('pointerup', hold.onUp, true);
    window.removeEventListener('pointercancel', hold.onCancel, true);
    window.removeEventListener('contextmenu', hold.onContext, true);
    this.#floatHold = null;
  }

  cancelFloatHold() {
    if (!this.#floatHold && !this.floatArming) return;
    this.discardFloatHold();
    this.floatArming = '';
    this.requestUpdate();
  }

  triggerFloatHold() {
    const hold = this.#floatHold;
    if (!hold) return;
    this.discardFloatHold();
    this.floatArming = '';
    // Drop the arming scale before measuring so the floating tile starts at
    // the component's true layout size, not its pressed size.
    hold.target.classList.remove('is-arming');
    this.#suppressNextClick = true;
    this.floatComponent(hold.id, hold.target);
    navigator.vibrate?.(12);
  }

  floatComponent(id, source) {
    if (!this.#shell || !source) return;
    const shellRect = this.#shell.getBoundingClientRect();
    const rect = source.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const top = Object.values(this.floating).reduce((max, item) => Math.max(max, item.z || 0), this.#floatZ);
    this.#floatZ = Math.max(this.#floatZ, top) + 1;
    const entry = {
      id,
      x: rect.left - shellRect.left,
      y: rect.top - shellRect.top,
      w: rect.width,
      h: rect.height,
      baseW: rect.width,
      baseH: rect.height,
      scale: 1,
      z: this.#floatZ,
      label: source.getAttribute('data-float-label') || source.getAttribute('aria-label') || id,
      html: source.innerHTML,
    };
    this.clampFloat(entry);
    this.floating = { ...this.floating, [id]: entry };
    this.activeFloat = id;
    this.#floatJust = id;
    window.clearTimeout(this.#floatJustTimer);
    this.#floatJustTimer = window.setTimeout(() => {
      if (this.#floatJust === id) {
        this.#floatJust = '';
        this.requestUpdate();
      }
    }, 520);
    this.saveFloatingLayout();
    this.requestUpdate();
  }

  dockFloating(id) {
    if (!this.floating[id]) return;
    const next = { ...this.floating };
    delete next[id];
    this.floating = next;
    if (this.activeFloat === id) this.activeFloat = '';
    this.saveFloatingLayout();
    this.requestUpdate();
  }

  zoomFloat(id, factor) {
    const entry = this.floating[id];
    if (!entry) return;
    const nextScale = clampNumber(entry.scale * factor, FLOAT_MIN_SCALE, FLOAT_MAX_SCALE);
    if (Math.abs(nextScale - entry.scale) < 0.001) return;
    const visibleW = entry.w * entry.scale;
    const visibleH = entry.h * entry.scale;
    const nextW = entry.w * nextScale;
    const nextH = entry.h * nextScale;
    entry.x += (visibleW - nextW) / 2;
    entry.y += (visibleH - nextH) / 2;
    entry.scale = nextScale;
    this.clampFloat(entry);
    this.activeFloat = id;
    this.saveFloatingLayout();
    this.requestUpdate();
  }

  resetFloatSize(id) {
    const entry = this.floating[id];
    if (!entry) return;
    const centerX = entry.x + (entry.w * entry.scale) / 2;
    const centerY = entry.y + (entry.h * entry.scale) / 2;
    entry.w = Math.max(FLOAT_MIN_WIDTH, entry.baseW || entry.w);
    entry.h = Math.max(FLOAT_MIN_HEIGHT, entry.baseH || entry.h);
    entry.scale = 1;
    entry.x = centerX - entry.w / 2;
    entry.y = centerY - entry.h / 2;
    this.clampFloat(entry);
    this.activeFloat = id;
    this.saveFloatingLayout();
    this.requestUpdate();
  }

  ensureFloatListeners() {
    if (this.#floatListeners) return;
    this.#floatListeners = true;
    window.addEventListener('pointermove', this.onFloatPointerMove, true);
    window.addEventListener('pointerup', this.onFloatPointerUp, true);
    window.addEventListener('pointercancel', this.onFloatPointerUp, true);
  }

  removeFloatListeners() {
    if (!this.#floatListeners) return;
    this.#floatListeners = false;
    window.removeEventListener('pointermove', this.onFloatPointerMove, true);
    window.removeEventListener('pointerup', this.onFloatPointerUp, true);
    window.removeEventListener('pointercancel', this.onFloatPointerUp, true);
    this.#floatPointers.clear();
    this.#floatDrag = null;
    this.#floatPinch = null;
    this.#floatResize = null;
  }

  onFloatPointerDown(event, id) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.float-toolbar, .float-handle')) return;
    event.stopPropagation();
    const entry = this.floating[id];
    if (!entry) return;
    const wasActive = this.activeFloat === id;
    if (!wasActive) {
      // First tap selects an existing floating tile; the second operates it.
      this.#suppressNextClick = true;
    }
    this.focusFloating(id);
    const shellRect = this.#shell.getBoundingClientRect();
    this.#floatPointers.set(event.pointerId, { id, x: event.clientX, y: event.clientY });
    const sameItem = [...this.#floatPointers.entries()].filter(([, point]) => point.id === id);
    if (sameItem.length >= 2) {
      const pair = sameItem.slice(-2).map(([, point]) => point);
      this.#floatDrag = null;
      this.#floatPinch = {
        id,
        distance: Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y) || 1,
        mid: { x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 },
        start: { x: entry.x, y: entry.y, scale: entry.scale },
        shellLeft: shellRect.left,
        shellTop: shellRect.top,
      };
    } else {
      this.#floatDrag = {
        id,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: entry.x,
        originY: entry.y,
        moved: false,
      };
    }
    this.ensureFloatListeners();
  }

  onFloatPointerMove = event => {
    const pointer = this.#floatPointers.get(event.pointerId);
    if (!pointer) return;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    const resize = this.#floatResize;
    if (resize && resize.pointerId === event.pointerId) {
      event.preventDefault();
      const entry = this.floating[resize.id];
      if (!entry) return;
      const bounds = this.shellBounds();
      const dx = event.clientX - resize.startX;
      const dy = event.clientY - resize.startY;
      const s = resize.scale;
      let x = resize.x;
      let y = resize.y;
      let w = resize.w;
      let h = resize.h;
      if (resize.dir.includes('e')) {
        const maxW = Math.max(FLOAT_MIN_WIDTH, (bounds.w - resize.x) / s);
        w = clampNumber(resize.w + dx / s, FLOAT_MIN_WIDTH, maxW);
      }
      if (resize.dir.includes('w')) {
        const right = resize.x + resize.w * s;
        const maxW = Math.max(FLOAT_MIN_WIDTH, right / s);
        w = clampNumber(resize.w - dx / s, FLOAT_MIN_WIDTH, maxW);
        x = right - w * s;
      }
      if (resize.dir.includes('s')) {
        const maxH = Math.max(FLOAT_MIN_HEIGHT, (bounds.h - resize.y) / s);
        h = clampNumber(resize.h + dy / s, FLOAT_MIN_HEIGHT, maxH);
      }
      if (resize.dir.includes('n')) {
        const bottom = resize.y + resize.h * s;
        const maxH = Math.max(FLOAT_MIN_HEIGHT, bottom / s);
        h = clampNumber(resize.h - dy / s, FLOAT_MIN_HEIGHT, maxH);
        y = bottom - h * s;
      }
      entry.x = x;
      entry.y = y;
      entry.w = w;
      entry.h = h;
      this.requestUpdate();
      return;
    }
    const pinch = this.#floatPinch;
    if (pinch && pinch.id === pointer.id) {
      const points = [...this.#floatPointers.values()].filter(point => point.id === pinch.id).slice(-2);
      if (points.length < 2) return;
      event.preventDefault();
      const entry = this.floating[pinch.id];
      if (!entry) return;
      const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) || 1;
      const mid = { x: (points[0].x + points[1].x) / 2, y: (points[0].y + points[1].y) / 2 };
      const scale = clampNumber(pinch.start.scale * (distance / pinch.distance), FLOAT_MIN_SCALE, FLOAT_MAX_SCALE);
      const localX = (pinch.mid.x - pinch.shellLeft - pinch.start.x) / pinch.start.scale;
      const localY = (pinch.mid.y - pinch.shellTop - pinch.start.y) / pinch.start.scale;
      entry.scale = scale;
      entry.x = mid.x - pinch.shellLeft - localX * scale;
      entry.y = mid.y - pinch.shellTop - localY * scale;
      this.clampFloat(entry);
      this.requestUpdate();
      return;
    }
    const drag = this.#floatDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    event.preventDefault();
    const entry = this.floating[drag.id];
    if (!entry) return;
    entry.x = drag.originX + dx;
    entry.y = drag.originY + dy;
    this.clampFloat(entry);
    this.requestUpdate();
  };

  onFloatPointerUp = event => {
    if (!this.#floatPointers.has(event.pointerId)) {
      if (this.#floatResize && this.#floatResize.pointerId === event.pointerId) {
        this.#floatResize = null;
        this.saveFloatingLayout();
        if (!this.#floatPointers.size) this.removeFloatListeners();
      }
      return;
    }
    this.#floatPointers.delete(event.pointerId);
    const resize = this.#floatResize;
    if (resize && resize.pointerId === event.pointerId) {
      this.#floatResize = null;
      this.saveFloatingLayout();
    }
    const drag = this.#floatDrag;
    if (drag && drag.pointerId === event.pointerId) {
      if (drag.moved) {
        this.#suppressNextClick = true;
        this.saveFloatingLayout();
      }
      this.#floatDrag = null;
    }
    if (this.#floatPinch) {
      const remaining = [...this.#floatPointers.values()].filter(point => point.id === this.#floatPinch.id);
      if (remaining.length < 2) {
        this.#floatPinch = null;
        this.saveFloatingLayout();
      }
    }
    if (this.#floatPointers.size === 0 && !this.#floatResize && !this.#floatPinch) {
      this.removeFloatListeners();
    }
  };

  onFloatResizeStart(event, id, dir) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    const entry = this.floating[id];
    if (!entry) return;
    this.focusFloating(id);
    this.#floatResize = {
      id,
      dir,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: entry.x,
      y: entry.y,
      w: entry.w,
      h: entry.h,
      scale: entry.scale,
    };
    this.#floatPointers.set(event.pointerId, { id, x: event.clientX, y: event.clientY });
    this.ensureFloatListeners();
  }

  onFloatWheel(event, id) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    this.zoomFloat(id, event.deltaY < 0 ? 1.06 : 1 / 1.06);
  }

  onFloatClick(event, id) {
    if (!(event.target instanceof Element)) return;
    if (!event.target.closest('.floating-raw')) return;
    const button = event.target.closest('[data-app-id]');
    const appId = button?.getAttribute('data-app-id');
    if (appId) {
      event.preventDefault();
      event.stopPropagation();
      this.launch(appId);
    }
  }

  applyRawFloat(element, entry) {
    if (!element) return;
    const token = `${entry.id}:${(entry.html || '').length}`;
    if (element.dataset.floatRendered === token) return;
    element.dataset.floatRendered = token;
    element.innerHTML = entry.html || '';
  }

  renderFloatingContent(entry) {
    const id = entry.id;
    if (id === 'clock') {
      return html`<div class="clock-widget"><span>${time.get()}</span><small>${dateLabel.get()}</small></div>`;
    }
    if (id === 'ai') {
      return html`
        <button class="ai-launch" @click=${() => this.openOmnibar()} aria-label="Ask Orbit">${icon('sparkles', 17)}</button>
      `;
    }
    if (id === 'edit') {
      return html`
        <button class="edit-trigger" @click=${() => {
          this.surface = 'edit';
          this.requestUpdate();
        }} aria-label="Personalize home"><span></span><span></span><span></span></button>
      `;
    }
    if (id === 'widget-added') {
      return html`
        <button class="widget-added" @click=${() => homeWidget.set(false)}>
          ${icon('calendar-days')} Tap to configure widget
        </button>
      `;
    }
    if (id.startsWith('app-')) {
      const app = apps.find(item => item.id === id.slice('app-'.length));
      if (app) return this.appIcon(app, { onClick: () => this.launch(app.id) });
    }
    return html`<div class="floating-raw" ${ref(element => this.applyRawFloat(element, entry))}></div>`;
  }

  renderFloatingItem(entry) {
    const active = this.activeFloat === entry.id;
    const justLifted = this.#floatJust === entry.id;
    const label = entry.label || entry.id;
    const style = styleMap({
      left: `${entry.x}px`,
      top: `${entry.y}px`,
      width: `${entry.w * entry.scale}px`,
      height: `${entry.h * entry.scale}px`,
      zIndex: String(entry.z || 30),
    });
    const contentStyle = styleMap({
      width: `${entry.w}px`,
      height: `${entry.h}px`,
      transform: `scale(${entry.scale})`,
    });
    return html`
      <div
        class=${`floating-item ${active ? 'active' : ''} ${justLifted ? 'just-lifted' : ''} ${entry.y < 58 ? 'toolbar-below' : ''}`.trim()}
        data-floating-id=${entry.id}
        data-float-active=${active ? 'true' : 'false'}
        data-float-scale=${entry.scale.toFixed(2)}
        style=${style}
        @pointerdown=${event => {
          event.stopPropagation();
          this.onFloatPointerDown(event, entry.id);
        }}
        @pointermove=${event => event.stopPropagation()}
        @pointerup=${event => event.stopPropagation()}
        @pointercancel=${event => event.stopPropagation()}
        @touchstart=${event => event.stopPropagation()}
        @touchmove=${event => event.stopPropagation()}
        @touchend=${event => event.stopPropagation()}
        @touchcancel=${event => event.stopPropagation()}
        @wheel=${event => this.onFloatWheel(event, entry.id)}
        @click=${event => this.onFloatClick(event, entry.id)}
      >
        <div class="floating-content" style=${contentStyle}>
          ${this.renderFloatingContent(entry)}
        </div>
        ${FLOAT_HANDLES.map(
          dir => html`
            <span
              class=${`float-handle float-handle-${dir}`}
              data-float-handle=${dir}
              aria-hidden="true"
              @pointerdown=${event => this.onFloatResizeStart(event, entry.id, dir)}
            ></span>
          `,
        )}
        <div
          class="float-toolbar"
          role="toolbar"
          aria-label=${`Adjust ${label}`}
          @pointerdown=${event => event.stopPropagation()}
        >
          <button
            type="button"
            data-float-action="zoom-out"
            aria-label="Zoom out"
            @click=${() => this.zoomFloat(entry.id, 1 / 1.1)}
          >−</button>
          <button
            type="button"
            data-float-action="reset-size"
            class="float-zoom-value"
            aria-label="Reset zoom and size"
            @click=${() => this.resetFloatSize(entry.id)}
          >${Math.round(entry.scale * 100)}%</button>
          <button
            type="button"
            data-float-action="zoom-in"
            aria-label="Zoom in"
            @click=${() => this.zoomFloat(entry.id, 1.1)}
          >${icon('plus', 13)}</button>
          <span class="float-toolbar-divider" aria-hidden="true"></span>
          <button
            type="button"
            data-float-action="save"
            class=${`float-save ${this.#floatSaved === entry.id ? 'saved' : ''}`.trim()}
            aria-label=${this.#floatSaved === entry.id ? 'Position saved' : 'Save position'}
            @click=${() => this.saveFloatPosition(entry.id)}
          >
            ${icon(this.#floatSaved === entry.id ? 'check' : 'device-floppy', 13)}<span>${this.#floatSaved === entry.id ? 'Saved' : 'Save'}</span>
          </button>
          <button
            type="button"
            data-float-action="dock"
            aria-label="Return to home layout"
            @click=${() => this.dockFloating(entry.id)}
          >${icon('layout-grid', 13)}</button>
        </div>
      </div>
    `;
  }

  renderFloating() {
    const entries = Object.values(this.floating).sort((a, b) => (a.z || 0) - (b.z || 0));
    if (!entries.length) return nothing;
    return html`
      <div class="floating-layer" aria-label="Floating components">
        ${repeat(
          entries,
          entry => entry.id,
          entry => this.renderFloatingItem(entry),
        )}
      </div>
    `;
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
    if (this.locked) return;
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
    if (!this.#touchStart) return;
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
    if (!this.#touchStart) {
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
    this.armFloatHold(event);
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
    if (this.#floatHold && this.#floatHold.pointerId === event.pointerId) this.cancelFloatHold();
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
    if (this.#floatHold) this.cancelFloatHold();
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

  appIcon(app, { small = false, onClick, onContextMenu, floatId = '' } = {}) {
    const lifted = floatId && this.floating[floatId];
    const arming = floatId && this.floatArming === floatId;
    return html`
      <button
        class=${`app-icon group flex flex-col items-center gap-1.5 ${small ? 'w-[58px]' : 'w-[66px]'} ${lifted ? 'is-floating-source' : ''} ${arming ? 'is-arming' : ''}`.replace(/\s+/g, ' ').trim()}
        data-app-id=${app.id}
        data-floatable=${floatId ? 'true' : nothing}
        data-float-id=${floatId || nothing}
        data-float-label=${floatId ? app.label : nothing}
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
    const sourceClass = (id, base) =>
      `${base} ${this.floating[id] ? 'is-floating-source' : ''} ${this.floatArming === id ? 'is-arming' : ''}`
        .replace(/\s+/g, ' ')
        .trim();
    const issueList = (Array.isArray(issues.get()) ? issues.get() : []).filter(
      item => item && typeof item === 'object',
    );
    const goalList = (Array.isArray(progressGoals.get()) ? progressGoals.get() : []).filter(
      item => item && typeof item === 'object',
    );
    const issueSummary = issueProgress(issueList);
    const goalSummary = goalProgress(goalList);
    const sortedIssues = issueList
      .map((item, index) => ({ item, index }))
      .sort(
        (left, right) =>
          ISSUE_STATUS_ORDER[issueStatusOf(left.item)] - ISSUE_STATUS_ORDER[issueStatusOf(right.item)] ||
          (ISSUE_PRIORITY_ORDER[left.item.priority] ?? 1) - (ISSUE_PRIORITY_ORDER[right.item.priority] ?? 1) ||
          left.index - right.index,
      )
      .map(row => row.item);
    const formatGoalTotal = value =>
      Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
    const goalTotal = goal => {
      const target = Math.max(0, Number(goal.target) || 0);
      const current = Math.max(0, Math.min(target, Number(goal.current) || 0));
      return `${formatGoalTotal(current)} / ${formatGoalTotal(target)}${goal.unit ? ` ${goal.unit}` : ''}`;
    };
    const planet = normalizeEarthView(earthView.get());
    const planetSpinning = Boolean(earthSpin.get());
    const planetHeld = Boolean(reduceMotion.get());
    const planetZoomOut = planet.zoom <= EARTH_ZOOM_MIN + 0.001;
    const planetZoomIn = planet.zoom >= EARTH_ZOOM_MAX - 0.001;
    const planetDefault = isDefaultEarthView(planet);
    return html`
      <div class="home-screen home-stage">
        <div class="home-topline">
          <div class="home-tools">
            <button
              class=${sourceClass('ai', 'ai-launch')}
              data-floatable="true"
              data-float-id="ai"
              data-float-label="Orbit AI"
              @click=${() => this.openOmnibar()}
              aria-label="Ask Orbit"
            >${icon('sparkles', 17)}</button>
            <button
              class=${sourceClass('edit', 'edit-trigger')}
              data-floatable="true"
              data-float-id="edit"
              data-float-label="Personalize home"
              @click=${() => {
                this.surface = 'edit';
                this.requestUpdate();
              }}
              aria-label="Personalize home"
            ><span></span><span></span><span></span></button>
          </div>
        </div>
        <div
          class=${sourceClass('clock', 'clock-widget')}
          data-floatable="true"
          data-float-id="clock"
          data-float-label="Clock"
        ><span>${time.get()}</span><small>${dateLabel.get()}</small></div>
        <div class="home-trackers" aria-label="Issue and progress trackers">
          <section class="home-tracker-card" data-tracker="issues" aria-label="Issues">
            <button
              type="button"
              class="home-tracker-head home-tracker-launch"
              aria-label="Open Issues app"
              @click=${() => this.launch('issues')}
            >
              <span class="home-tracker-icon">${icon('alert-triangle', 15)}</span>
              <span class="home-tracker-copy">
                <small>Issues</small>
                <b>${issueSummary.open ? `${issueSummary.open} open` : issueSummary.total ? 'All resolved' : 'No issues'}</b>
              </span>
              <span class="home-tracker-percent">${issueSummary.percent}%</span>
            </button>
            <span class="home-tracker-meter"><i style=${`width:${issueSummary.percent}%`}></i></span>
            ${sortedIssues.length
              ? html`
                  <ul class="home-tracker-list" aria-label="Issues">
                    ${sortedIssues.map(item => {
                      const status = issueStatusOf(item);
                      const meta = ISSUE_STATUS_META[status];
                      const high = item.priority === 'high';
                      return html`
                        <li>
                          <button
                            type="button"
                            class=${`home-tracker-item status-${status}`}
                            aria-label=${`${item.title || 'Untitled issue'} — ${meta.label}${high ? ', high priority' : ''}`}
                            @click=${() => this.launch('issues')}
                          >
                            <span class="home-tracker-item-status ${status}" aria-hidden="true">${icon(meta.icon, 12)}</span>
                            <span class="home-tracker-item-copy">
                              <b>${item.title || 'Untitled issue'}</b>
                              <small>${meta.label}${high ? ' · High priority' : ''}</small>
                            </span>
                          </button>
                        </li>
                      `;
                    })}
                  </ul>
                `
              : html`<p class="home-tracker-empty">No issues yet. Tap to add one.</p>`}
            <small class="home-tracker-foot">${issueSummary.total ? `${issueSummary.done}/${issueSummary.total} resolved` : 'Tap to add'}</small>
          </section>
          <section class="home-tracker-card" data-tracker="progress" aria-label="Progress">
            <button
              type="button"
              class="home-tracker-head home-tracker-launch"
              aria-label="Open Progress app"
              @click=${() => this.launch('progress')}
            >
              <span class="home-tracker-icon">${icon('gauge', 15)}</span>
              <span class="home-tracker-copy">
                <small>Progress</small>
                <b>${goalSummary.goals ? `${goalSummary.percent}%` : 'No goals'}</b>
              </span>
              <span class="home-tracker-percent">${goalSummary.goals ? `${formatGoalTotal(goalSummary.current)}/${formatGoalTotal(goalSummary.target)}` : '—'}</span>
            </button>
            <span class="home-tracker-meter"><i style=${`width:${goalSummary.percent}%`}></i></span>
            ${goalList.length
              ? html`
                  <ul class="home-tracker-list" aria-label="Progress goals">
                    ${goalList.map(
                      goal => html`
                        <li>
                          <button
                            type="button"
                            class="home-tracker-item goal"
                            aria-label=${`${goal.title || 'Untitled goal'} — ${goalPercent(goal)} percent`}
                            @click=${() => this.launch('progress')}
                          >
                            <span class="home-tracker-item-copy">
                              <b>${goal.title || 'Untitled goal'}</b>
                              <small>${goalPercent(goal)}% · ${goalTotal(goal)}</small>
                            </span>
                          </button>
                        </li>
                      `,
                    )}
                  </ul>
                `
              : html`<p class="home-tracker-empty">No goals yet. Tap to add one.</p>`}
            <small class="home-tracker-foot">${goalSummary.goals ? `${goalSummary.goals} goal${goalSummary.goals === 1 ? '' : 's'} tracked` : 'Tap to add'}</small>
          </section>
        </div>
        ${homeWidget.get()
          ? html`
              <div class="home-widget-slot">
                <button
                  class=${sourceClass('widget-added', 'widget-added')}
                  data-floatable="true"
                  data-float-id="widget-added"
                  data-float-label="Calendar widget"
                  @click=${() => homeWidget.set(false)}
                >
                  ${icon('calendar-days')} Tap to configure widget
                </button>
              </div>
            `
          : nothing}
        <div class="planet-controls" role="group" aria-label="Planet controls">
          <button
            type="button"
            class="planet-control"
            aria-label=${planetHeld
              ? 'Planet rotation held by reduced motion'
              : planetSpinning
                ? 'Pause planet rotation'
                : 'Resume planet rotation'}
            aria-pressed=${planetSpinning ? 'true' : 'false'}
            title=${planetHeld
              ? 'Rotation held by reduced motion'
              : planetSpinning
                ? 'Pause rotation'
                : 'Resume rotation'}
            @click=${() => setEarthSpin(!planetSpinning)}
          >
            ${icon(planetSpinning && !planetHeld ? 'player-pause' : 'player-play', 15)}
          </button>
          <button
            type="button"
            class="planet-control"
            aria-label="Zoom out globe"
            title="Zoom out"
            ?disabled=${planetZoomOut}
            @click=${() => zoomEarth(-EARTH_ZOOM_STEP)}
          >
            ${icon('circle-minus', 15)}
          </button>
          <button
            type="button"
            class="planet-control"
            aria-label="Zoom in globe"
            title="Zoom in"
            ?disabled=${planetZoomIn}
            @click=${() => zoomEarth(EARTH_ZOOM_STEP)}
          >
            ${icon('plus', 15)}
          </button>
          <button
            type="button"
            class="planet-control"
            aria-label="Reset globe view"
            title="Reset view"
            ?disabled=${planetDefault}
            @click=${() => resetEarthView()}
          >
            ${icon('rotate-clockwise', 15)}
          </button>
        </div>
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
          <span>Globe shader</span>
          <button class="selection-pill" @click=${() => this.launch('settings')}>Tune</button>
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
                    <small class="system-note">${busOnline.get() ? 'Local data connected' : 'Local data offline'}</small>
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

  renderBiometricOverlay() {
    if (!this.biometric) return nothing;
    return html`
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
    `;
  }

  renderOnboarding() {
    const supported = webAuthnSupported();
    return html`
      <div class="lock-screen onboarding-screen">
        <div class="lock-screen-top">
          <span class="lock-indicator">${icon('lock', 13)} ORBIT ONE</span><span>FIRST RUN</span>
        </div>
        <div class="onboarding-card">
          <span class="onboarding-eyebrow">IDENTITY GRANT</span>
          <h2>Who is this device?</h2>
          <p>
            Enter your name and sign a passkey grant for this origin. The browser keeps
            the credential in this device's database — no password and no server. Next
            visit only your authenticator can open the shell.
          </p>
          <input
            class="onboarding-input"
            aria-label="Your name"
            placeholder="Your name"
            autocomplete="nickname"
            .value=${this.setupName}
            ?disabled=${this.authBusy}
            @input=${event => {
              this.setupName = event.target.value;
              this.setupError = '';
              this.requestUpdate();
            }}
            @keydown=${event => {
              if (event.key === 'Enter') void this.createGrant('platform');
            }}
          />
          <div class="onboarding-actions">
            <button
              class="onboarding-primary"
              ?disabled=${!supported || this.authBusy}
              @click=${() => this.createGrant('platform')}
            >${this.unlockMethod === 'passkey' ? 'Waiting for authenticator…' : 'Use this device'}</button>
            <button
              class="onboarding-secondary"
              ?disabled=${!supported || this.authBusy}
              @click=${() => this.createGrant('cross-platform')}
            >${this.unlockMethod === 'key' ? 'Touch your security key…' : 'Use a security key'}</button>
          </div>
          ${!supported
            ? html`<p class="lock-error">Passkeys need a secure context. Open the shell at http://localhost or over HTTPS.</p>`
            : nothing}
          ${this.auth?.error ? html`<p class="lock-error">${this.auth.error}</p>` : nothing}
          ${this.setupError ? html`<p class="lock-error">${this.setupError}</p>` : nothing}
        </div>
        ${this.renderBiometricOverlay()}
      </div>
    `;
  }

  renderLockScreen() {
    if (!this.authReady) {
      return html`
        <div class="lock-screen onboarding-screen">
          <div class="lock-screen-top">
            <span class="lock-indicator">${icon('lock', 13)} ORBIT ONE</span><span>CHECKING…</span>
          </div>
        </div>
      `;
    }
    if (!this.auth) {
      return html`
        <div class="lock-screen onboarding-screen">
          <div class="lock-screen-top">
            <span class="lock-indicator">${icon('lock', 13)} ORBIT ONE</span><span>LOCKED</span>
          </div>
          <div class="onboarding-card">
            <span class="onboarding-eyebrow">IDENTITY</span>
            <h2>The identity store is unavailable</h2>
            <p>${this.authError || 'This browser could not open its local identity database.'}</p>
            <div class="onboarding-actions">
              <button class="onboarding-primary" @click=${() => this.refreshAuth()}>Try again</button>
            </div>
          </div>
        </div>
      `;
    }
    if (!this.auth.configured) return this.renderOnboarding();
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
          <span>Use your passkey to unlock</span>
          <div class="lock-actions">
            <button
              class=${`fingerprint-button ${this.biometric && this.unlockMethod === 'passkey' ? 'fingerprint-reading' : ''}`}
              @click=${() => this.unlockWithPasskey()}
              ?disabled=${this.authBusy}
              aria-label="Unlock with a passkey"
            >${icon('fingerprint', 31)}</button>
            ${this.auth.methods?.passkey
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
          <span>Platform passkey or security key</span>
          ${this.authError ? html`<span class="lock-error">${this.authError}</span>` : nothing}
        </div>
        ${this.renderBiometricOverlay()}
      </div>
    `;
  }

  render() {
    const light = themeLight.get();
    const isHome = !this.activeApp && (this.surface === 'home' || this.surface === 'edit');
    const wallpaperVisible = this.locked || this.surface === 'home' || this.surface === 'drawer' || this.surface === 'edit';
    const omnibarActive =
      !this.locked && !this.activeApp && (this.surface === 'home' || this.surface === 'edit');
    const omnibarDeck = omnibarActive && this.omnibarState.open && !this.omnibarState.hidden;
    const omnibarOsk = omnibarDeck && this.omnibarState.osk;
    const earth = normalizeEarthView(earthView.get());
    const planetInteractive =
      !this.locked && !this.activeApp && this.surface === 'home' && !omnibarDeck;
    const currentApp = this.activeApp ? apps.find(app => app.id === this.activeApp) : null;
    return html`
      <main
        class=${`os-stage ${light ? 'light-mode' : ''} ${reduceMotion.get() ? 'reduce-motion' : ''}`}
        style=${styleMap({
          '--accent': accent.get(),
          '--om-opacity': `${Math.max(0, Math.min(80, Number(omnibarOpacity.get()) || 0))}%`,
        })}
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
          class=${`phone-shell ${this.locked ? 'locked' : ''} ${omnibarDeck ? 'omnibar-open' : ''} ${omnibarOsk ? 'omnibar-osk' : ''}`.replace(/\s+/g, ' ').trim()}
          ${ref(element => {
            this.#shell = element;
          })}
          data-cue=${this.gestureCue}
          data-omnibar=${this.omnibarState.hidden ? 'hidden' : this.omnibarState.osk ? 'osk' : this.omnibarState.open ? 'open' : 'collapsed'}
        >
          <orbit-wallpaper
            class=${`wallpaper ${wallpaperVisible ? 'wallpaper-visible' : ''}`}
            .accent=${accent.get()}
            .light=${light}
            .active=${wallpaperVisible}
            .reducedMotion=${reduceMotion.get()}
            .brightness=${earthBrightness.get()}
            .dim=${omnibarDeck ? 1 : 0}
            .spin=${earthSpin.get()}
            .yaw=${earth.yaw}
            .pitch=${earth.pitch}
            .zoom=${earth.zoom}
            .interactive=${planetInteractive}
            @orbit-planet-view=${event => setEarthView(event.detail)}
          ></orbit-wallpaper>
          ${isHome ? this.renderHome() : nothing}
          ${this.surface === 'drawer' && !this.activeApp ? this.renderDrawer() : nothing}
          ${this.activeApp
            ? html`<div class="app-window" style=${styleMap({ '--app-accent': currentApp?.color ?? '' })}></div>`
            : nothing}
          ${this.surface === 'edit' && !this.activeApp ? this.renderEditSheet() : nothing}
          ${this.surface === 'recents' ? this.renderRecents() : nothing}
          ${this.surface === 'shade' ? this.renderShade() : nothing}
          ${!this.locked && !this.activeApp && this.surface === 'home' ? this.renderFloating() : nothing}
          ${this.context ? this.renderContext() : nothing}
          ${this.locked ? this.renderLockScreen() : nothing}
          ${!this.locked
            ? html`
                <button
                  class="gesture-bar"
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
          ${!this.locked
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
          <orbit-omnibar
            ${ref(element => {
              this.#omnibar = element;
            })}
            .active=${omnibarActive}
            .recentAppIds=${this.recentAppIds}
            @orbit-launch=${event => this.launch(event.detail.id, event.detail.action)}
            @orbit-open-shade=${() => {
              this.surface = 'shade';
              this.shadeExpanded = false;
              this.quickPanel = '';
              this.requestUpdate();
            }}
            @orbit-omnibar-state=${event => {
              this.omnibarState = event.detail;
              this.requestUpdate();
            }}
          ></orbit-omnibar>
        </div>
      </main>
    `;
  }
}

define('orbit-os', OsShell);
