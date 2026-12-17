import { OrbitElement, html, nothing, define } from './lib/element.js';
import { icon } from './lib/icon.js';
import { formatBytes } from './lib/format.js';
import {
  accent,
  allowNotifications,
  clockAlarms,
  earthBrightness,
  earthSpin,
  earthView,
  omnibarOpacity,
  reduceMotion,
  resetEarthView,
  screenTimeout,
  setEarthBrightness,
  setEarthSpin,
  setEarthView,
  setOmnibarOpacity,
  setToggleValue,
  showLockNotifications,
  themeLight,
  toggles,
  zoomEarth,
} from './stores/settings.js';
import {
  EARTH_BRIGHTNESS_MAX,
  EARTH_BRIGHTNESS_MIN,
  EARTH_ZOOM_MAX,
  EARTH_ZOOM_MIN,
  EARTH_ZOOM_STEP,
  clampEarthBrightness,
  normalizeEarthView,
} from './lib/planet-view.js';
import {
  applyBrightness,
  bluetoothState,
  brightness,
  connectBluetoothDevice,
  connectWifi,
  disconnectBluetoothDevice,
  disconnectWifi,
  forgetBluetooth,
  loadBluetooth,
  loadWifi,
  pairBluetooth,
  scanBluetooth,
  scanWifi,
  setBluetoothPower,
  setWifiPower,
  stats,
  systemInfo,
  wifiState,
} from './stores/device.js';
import { renderHeader, renderSearchField } from './apps/shared.js';
import './globe-wallpaper.js';
import './apps/functions.js';
import './apps/local-mirror.js';
import './apps/idb-explorer.js';
import { isStaticMode } from './lib/runtime.js';
import {
  describeCredential,
  getAuthStatus,
  platformAuthenticatorAvailable,
  registerPasskey,
  removePasskey,
  setLockPolicy,
  webAuthnSupported,
} from './lib/auth.js';

/* ------------------------------------------------------------- calculator */

function evaluateExpression(input) {
  const tokens = input.match(/(?:\d+(?:\.\d*)?|\.\d+)|[()+\-*/]/g) ?? [];
  if (!tokens.length || tokens.join('') !== input.replace(/\s/g, '')) throw new Error('Invalid expression');
  let index = 0;
  const primary = () => {
    const token = tokens[index++];
    if (token === '+' || token === '-') return (token === '-' ? -1 : 1) * primary();
    if (token === '(') {
      const value = expression();
      if (tokens[index++] !== ')') throw new Error('Unmatched parenthesis');
      return value;
    }
    const value = Number(token);
    if (!Number.isFinite(value)) throw new Error('Invalid number');
    return value;
  };
  const term = () => {
    let value = primary();
    while (tokens[index] === '*' || tokens[index] === '/') {
      const operator = tokens[index++];
      const next = primary();
      value = operator === '*' ? value * next : value / next;
    }
    return value;
  };
  const expression = () => {
    let value = term();
    while (tokens[index] === '+' || tokens[index] === '-') {
      const operator = tokens[index++];
      const next = term();
      value = operator === '+' ? value + next : value - next;
    }
    return value;
  };
  const result = expression();
  if (index !== tokens.length || !Number.isFinite(result)) throw new Error('Invalid result');
  return result;
}

export class CalculatorApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  calc = '0';
  memory = '';

  press(key) {
    if (key === 'AC') {
      this.calc = '0';
      this.memory = '';
    } else if (key === '⌫') {
      this.calc = this.calc.length > 1 ? this.calc.slice(0, -1) : '0';
    } else if (key === '=') {
      try {
        const expression = this.calc.replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-');
        this.memory = `${this.calc} =`;
        this.calc = String(Number(evaluateExpression(expression).toFixed(8)));
      } catch {
        this.calc = 'Error';
      }
    } else if (key === '±') {
      this.calc = String(Number(this.calc) * -1);
    } else {
      this.calc = this.calc === '0' ? key : this.calc + key;
    }
    this.requestUpdate();
  }

  render() {
    const keys = ['AC', '±', '%', '÷', '7', '8', '9', '×', '4', '5', '6', '−', '1', '2', '3', '+', '⌫', '0', '.', '='];
    return html`
      <div class="app-page calculator-page">
        ${renderHeader({ title: 'Calculator', subtitle: 'Standard', onBack: () => this.onBack?.() })}
        <div class="calc-history">${this.memory}</div>
        <div class="calc-display" aria-live="polite">${this.calc}</div>
        <div class="calc-keys">
          ${keys.map(
            (key, index) => html`
              <button
                class=${`${[3, 7, 11, 15, 19].includes(index) ? 'operator' : ''} ${index === 19 ? 'equals' : ''} ${index < 3 ? 'utility' : ''}`}
                @click=${() => this.press(key)}
              >${key}</button>
            `,
          )}
        </div>
      </div>
    `;
  }
}

/* ------------------------------------------------------------------- clock */

export class ClockApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  tab = 'Alarm';
  timer = 0;
  stopwatch = 0;
  running = false;
  clockTime = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  #ticker = null;
  #ticks = 0;

  onConnected() {
    this.#ticker = window.setInterval(() => this.tick(), 100);
    this.subscribeStore(clockAlarms);
    this.onCleanup(() => window.clearInterval(this.#ticker));
  }

  tick() {
    let changed = false;
    this.#ticks += 1;
    if (this.#ticks % 150 === 0) {
      this.clockTime = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      changed = true;
    }
    if (this.running) {
      if (this.tab === 'Timer' && this.timer > 0 && this.#ticks % 10 === 0) {
        this.timer = Math.max(0, this.timer - 1);
        changed = true;
        if (this.timer === 0) this.running = false;
      }
      if (this.tab === 'Stopwatch') {
        this.stopwatch += 1;
        changed = true;
      }
    }
    if (changed) this.requestUpdate();
  }

  render() {
    const display =
      this.tab === 'Timer'
        ? `${String(Math.floor(this.timer / 60)).padStart(2, '0')}:${String(this.timer % 60).padStart(2, '0')}`
        : this.tab === 'Stopwatch'
          ? `${String(Math.floor(this.stopwatch / 600)).padStart(2, '0')}:${String(Math.floor(this.stopwatch / 10) % 60).padStart(2, '0')}.${this.stopwatch % 10}`
          : '9:41';
    return html`
      <div class="app-page">
        ${renderHeader({ title: 'Clock', subtitle: 'Time & alarms', onBack: () => this.onBack?.() })}
        <div class="app-tabs">
          ${['Alarm', 'Clock', 'Stopwatch', 'Timer'].map(
            label => html`<button class=${this.tab === label ? 'active' : ''} @click=${() => {
              this.tab = label;
              this.requestUpdate();
            }}>${label}</button>`,
          )}
        </div>
        <div class="app-scroll clock-body">
          ${this.tab === 'Alarm'
            ? html`
                <div class="clock-now">
                  ${this.clockTime.split(' ')[0]}<span>${this.clockTime.split(' ')[1] ?? ''}</span>
                </div>
                <div class="section-label">ALARMS</div>
                ${clockAlarms.get().map(
                  (alarm, index) => html`
                    <div class="alarm-row">
                      <div><b>${alarm.time}</b><small>${alarm.days}</small></div>
                      <button
                        class=${`toggle ${alarm.on ? 'on' : ''}`}
                        aria-label=${`${alarm.time} alarm`}
                        aria-pressed=${alarm.on ? 'true' : 'false'}
                        @click=${() => clockAlarms.set(clockAlarms.get().map((item, i) => (i === index ? { ...item, on: !item.on } : item)))}
                      ><i></i></button>
                    </div>
                  `,
                )}
              `
            : html`
                <div class="timer-display">
                  ${display}<small>${this.tab === 'Timer' ? 'TIMER' : this.tab.toUpperCase()}</small>
                </div>
                ${this.tab === 'Timer'
                  ? html`
                      <div class="timer-actions">
                        <button @click=${() => {
                          this.timer = Math.max(0, this.timer - 60);
                          this.requestUpdate();
                        }}>− 1 min</button>
                        <button @click=${() => {
                          this.timer += 60;
                          this.requestUpdate();
                        }}>+ 1 min</button>
                        <button class="accent-button" @click=${() => {
                          this.running = !this.running;
                          this.requestUpdate();
                        }}>${this.running ? 'Pause' : 'Start'}</button>
                      </div>
                    `
                  : this.tab === 'Stopwatch'
                    ? html`
                        <div class="timer-actions">
                          <button @click=${() => {
                            this.running = false;
                            this.stopwatch = 0;
                            this.requestUpdate();
                          }}>Reset</button>
                          <button class="accent-button" @click=${() => {
                            this.running = !this.running;
                            this.requestUpdate();
                          }}>${this.running ? 'Pause' : 'Start stopwatch'}</button>
                        </div>
                      `
                    : nothing}
              `}
        </div>
      </div>
    `;
  }
}

/* ------------------------------------------------------------------- music */

const TRACKS = [
  'Weightless · Marconi Union',
  'Pink + White · Frank Ocean',
  'Holocene · Bon Iver',
  'Show Me How · Men I Trust',
];

export class MusicApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  tab = 'Listen now';
  playing = false;

  applyAction(action) {
    if (action === 'play') this.playing = true;
    else if (action === 'pause') this.playing = false;
    this.requestUpdate();
  }

  render() {
    return html`
      <div class="app-page">
        ${renderHeader({ title: 'Music', subtitle: 'Your music', onBack: () => this.onBack?.() })}
        <div class="app-tabs">
          ${['Listen now', 'Library', 'Playlists'].map(
            label => html`<button class=${this.tab === label ? 'active' : ''} @click=${() => {
              this.tab = label;
              this.requestUpdate();
            }}>${label}</button>`,
          )}
        </div>
        <div class="app-scroll music-body">
          <div class="section-label">MADE FOR YOU</div>
          <button class="album-feature" @click=${() => {
            this.playing = !this.playing;
            this.requestUpdate();
          }}>
            <div class="album-art"><span>slow<br />hours</span><small>VOL. 03</small></div>
            <span class="album-meta">
              <b>Quiet Hours</b>
              <small>A softer kind of evening</small>
              <span class="play-chip">
                ${this.playing ? icon('pause', 14) : icon('play', 14)} ${this.playing ? 'Now playing' : 'Play mix'}
              </span>
            </span>
          </button>
          <div class="section-label mt-6">RECENTLY PLAYED</div>
          ${TRACKS.map(
            (track, index) => html`
              <button class="track-row" @click=${() => {
                this.playing = !this.playing;
                this.requestUpdate();
              }}>
                <span class=${`track-art track-${index}`}>${index === 0 ? '◌' : index === 1 ? 'P' : '♪'}</span>
                <span class="flex-1 text-left">
                  <b>${track.split(' · ')[0]}</b>
                  <small>${track.split(' · ')[1]}</small>
                </span>
                <span class="text-white/50">···</span>
              </button>
            `,
          )}
        </div>
        <div class="mini-player">
          <span class="mini-art">◌</span>
          <span class="flex-1"><b>Weightless</b><small>Marconi Union</small></span>
          <button @click=${() => {
            this.playing = !this.playing;
            this.requestUpdate();
          }} aria-label=${this.playing ? 'Pause' : 'Play'}>${this.playing ? icon('pause') : icon('play')}</button>
          <button aria-label="Next track">${icon('skip-forward')}</button>
        </div>
      </div>
    `;
  }
}

/* ---------------------------------------------------------------- settings */

const sections = [
  ['Network & internet', 'Wi-Fi, airplane mode', 'wifi'],
  ['Connected devices', 'Pair and connect Bluetooth', 'bluetooth'],
  ['Display & brightness', 'Dark theme and brightness', 'sun'],
  ['Wallpaper & style', 'Globe shader and accent color', 'image'],
  ['Notifications', 'Alerts, do not disturb, lock screen', 'activity'],
  ['Battery', 'Power source and charge', 'battery'],
  ['Storage', 'Local MongoDB data', 'files'],
  ['Privacy & security', 'Passkeys and screen lock', 'shield'],
  ['Accessibility', 'Navigation and motion', 'help-circle'],
  ['About device', 'Host, OS version and runtime', 'info-circle'],
];

export class SettingsApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  query = '';
  view = '';
  auth = null;
  platformAuth = false;
  securityLoading = false;
  securityBusy = false;
  securityMessage = '';
  securityError = '';
  wifiTarget = '';
  wifiPassword = '';
  networkMessage = '';
  networkError = '';
  #loadedSecurity = false;
  #networkView = '';

  onConnected() {
    this.subscribeStore(toggles);
    this.subscribeStore(themeLight);
    this.subscribeStore(accent);
    this.subscribeStore(omnibarOpacity);
    this.subscribeStore(earthBrightness);
    this.subscribeStore(earthSpin);
    this.subscribeStore(earthView);
    this.subscribeStore(brightness);
    this.subscribeStore(stats);
    this.subscribeStore(systemInfo);
    this.subscribeStore(wifiState);
    this.subscribeStore(bluetoothState);
    this.subscribeStore(reduceMotion);
    this.subscribeStore(allowNotifications);
    this.subscribeStore(showLockNotifications);
    this.subscribeStore(screenTimeout);
  }

  goBack() {
    if (this.view) {
      this.view = '';
      this.requestUpdate();
      return;
    }
    this.onBack?.();
  }

  /* ------------------------------------------------------------- passkeys */

  updated() {
    if (this.view.startsWith('Privacy') && !this.#loadedSecurity && !this.securityLoading) {
      this.loadSecurity();
    }
    if (
      (this.view.startsWith('Network') || this.view.startsWith('Connected')) &&
      this.#networkView !== this.view
    ) {
      this.#networkView = this.view;
      this.networkMessage = '';
      this.networkError = '';
      this.wifiTarget = '';
      this.wifiPassword = '';
      void loadWifi();
      void loadBluetooth();
    }
  }

  /**
   * Read the passkey state and whether this browser has a platform
   * authenticator.
   */
  async loadSecurity() {
    if (this.securityLoading) return;
    this.securityLoading = true;
    this.requestUpdate();
    try {
      const [auth, platform] = await Promise.all([
        getAuthStatus().catch(() => null),
        platformAuthenticatorAvailable().catch(() => false),
      ]);
      this.auth = auth;
      this.platformAuth = platform;
      this.#loadedSecurity = true;
    } finally {
      this.securityLoading = false;
      this.requestUpdate();
    }
  }

  async addPasskey(attachment) {
    if (this.securityBusy) return;
    this.securityBusy = true;
    this.securityError = '';
    this.securityMessage = 'Waiting for the authenticator…';
    this.requestUpdate();
    try {
      const label = attachment === 'platform' ? 'This device' : 'Security key';
      const credential = await registerPasskey({ label, attachment });
      this.securityMessage = `${credential?.label ?? label} added.`;
      window.dispatchEvent(new CustomEvent('orbit-auth-changed'));
      await this.loadSecurity();
    } catch (error) {
      this.securityMessage = '';
      this.securityError = error?.message || 'The passkey could not be added.';
    } finally {
      this.securityBusy = false;
      this.requestUpdate();
    }
  }

  async forgetPasskey(id) {
    if (this.securityBusy) return;
    this.securityBusy = true;
    this.securityError = '';
    this.securityMessage = '';
    this.requestUpdate();
    try {
      await removePasskey(id);
      this.securityMessage = 'Passkey removed.';
      window.dispatchEvent(new CustomEvent('orbit-auth-changed'));
      await this.loadSecurity();
    } catch (error) {
      this.securityError = error?.message || 'The passkey could not be removed.';
    } finally {
      this.securityBusy = false;
      this.requestUpdate();
    }
  }

  async toggleLock(on) {
    if (this.securityBusy) return;
    this.securityBusy = true;
    this.securityError = '';
    this.securityMessage = '';
    this.requestUpdate();
    try {
      await setLockPolicy(on);
      this.securityMessage = on ? 'Passkey unlock is on.' : 'Passkey unlock is off.';
      window.dispatchEvent(new CustomEvent('orbit-auth-changed'));
      await this.loadSecurity();
    } catch (error) {
      this.securityError = error?.message || 'The lock policy could not be changed.';
    } finally {
      this.securityBusy = false;
      this.requestUpdate();
    }
  }

  renderSecurity() {
    const auth = this.auth;
    const credentials = auth?.credentials ?? [];
    const supported = webAuthnSupported();
    const error = this.securityError;
    const message = this.securityMessage;

    return html`
      <div class="security-section">
        <div class="security-heading">${icon('fingerprint', 14)} Passkeys &amp; biometrics</div>
        <div class="security-card">
          <p>
            ${supported
              ? 'Unlock the shell with a platform passkey (fingerprint, face or device PIN) or a FIDO2 security key. The browser signs a challenge; the server verifies it locally.'
              : 'This browser does not expose WebAuthn, so passkeys cannot be enrolled here.'}
          </p>
          <div class="security-actions">
            <button
              class="primary"
              ?disabled=${!supported || this.securityBusy}
              @click=${() => this.addPasskey('platform')}
            >${this.platformAuth ? 'Use this device' : 'Add platform passkey'}</button>
            <button
              ?disabled=${!supported || this.securityBusy}
              @click=${() => this.addPasskey('cross-platform')}
            >Add security key</button>
          </div>
          <p class="security-note">
            ${this.platformAuth
              ? 'A platform authenticator is available in this browser and is backed by the device hardware where the OS provides it.'
              : 'No platform authenticator is available in this browser. A USB security key still works.'}
          </p>
          ${error ? html`<p class="security-note" style="color:#f0b4b8">${error}</p>` : nothing}
          ${message && !error ? html`<p class="security-note" style="color:var(--accent)">${message}</p>` : nothing}
        </div>
      </div>

      <div class="security-section">
        <div class="security-heading">${icon('lock', 14)} Unlock policy</div>
        <div class="security-card">
          <div class="security-row">
            <span>Ask for a passkey when the shell starts
              <small>${credentials.length} credential${credentials.length === 1 ? '' : 's'}</small>
            </span>
            <button
              class=${`toggle ${auth?.requireUnlock ? 'on' : ''}`}
              ?disabled=${this.securityBusy || !credentials.length}
              @click=${() => this.toggleLock(!auth?.requireUnlock)}
              aria-label="Require a passkey"
            ><i></i></button>
          </div>
          ${credentials.length === 0
            ? html`<p class="security-empty">No passkeys yet. Add one above to enable the lock.</p>`
            : credentials.map(
                credential => html`
                  <div class="security-row">
                    <span>${credential.label}<small>${describeCredential(credential)} · added ${new Date(credential.createdAt).toLocaleDateString()}</small></span>
                    <button @click=${() => this.forgetPasskey(credential.id)}>Remove</button>
                  </div>
                `,
              )}
        </div>
      </div>
    `;
  }

  row({ label, detail, name, onClick }) {
    return html`
      <button class="settings-row flex w-full items-center gap-3.5 px-4 py-3.5 text-left" @click=${onClick}>
        <span class="row-icon">${icon(name, 19)}</span>
        <span class="min-w-0 flex-1">
          <span class="block text-[14px] font-medium">${label}</span>
          <span class="mt-0.5 block truncate text-[12px] text-white/45">${detail}</span>
        </span>
        ${icon('chevron-right', 16, { className: 'text-white/35' })}
      </button>
    `;
  }

  settingToggle(label, on, onClick, { detail = '', status = '', busy = false, disabled = false } = {}) {
    return html`
      <div class="setting-line ${detail ? 'setting-line-stack' : ''}">
        <span class="setting-copy">
          <b>${label}</b>
          ${detail ? html`<small>${detail}</small>` : nothing}
        </span>
        <span class="setting-control">
          ${status ? html`<small class="setting-status">${status}</small>` : nothing}
          <button
            class=${`toggle ${on ? 'on' : ''}`}
            ?disabled=${disabled || busy}
            aria-pressed=${on ? 'true' : 'false'}
            aria-label=${label}
            @click=${onClick}
          ><i></i></button>
        </span>
      </div>
    `;
  }

  async changeWifiPower(on) {
    this.networkMessage = '';
    this.networkError = '';
    const result = await setWifiPower(on);
    if (!result.ok) this.networkError = result.error || 'Could not change the Wi-Fi radio.';
    this.requestUpdate();
  }

  async changeBluetoothPower(on) {
    this.networkMessage = '';
    this.networkError = '';
    const result = await setBluetoothPower(on);
    if (!result.ok) this.networkError = result.error || 'Could not change the Bluetooth radio.';
    this.requestUpdate();
  }

  async toggleAirplaneMode() {
    const next = !toggles.get()['Airplane mode'];
    setToggleValue('Airplane mode', next);
    this.networkMessage = next
      ? 'Airplane mode on: Wi-Fi and Bluetooth are off.'
      : 'Airplane mode off: Wi-Fi and Bluetooth can be used again.';
    this.networkError = '';
    await Promise.all([setWifiPower(!next), setBluetoothPower(!next)]);
    this.requestUpdate();
  }

  async runWifiScan() {
    this.networkError = '';
    await scanWifi();
    this.requestUpdate();
  }

  async joinNetwork(network, { secure = network.secure } = {}) {
    if (secure && this.wifiTarget !== network.ssid) {
      // First tap reveals the passphrase field for secured networks.
      this.wifiTarget = network.ssid;
      this.wifiPassword = '';
      this.networkError = '';
      this.requestUpdate();
      return;
    }
    this.networkError = '';
    this.networkMessage = `Joining ${network.ssid}…`;
    this.requestUpdate();
    const result = await connectWifi(network.ssid, secure ? this.wifiPassword : undefined);
    if (result.ok) {
      this.wifiTarget = '';
      this.wifiPassword = '';
      this.networkMessage = `Connected to ${network.ssid}.`;
    } else {
      this.networkMessage = '';
      this.networkError = result.error || `Could not join ${network.ssid}.`;
    }
    this.requestUpdate();
  }

  async leaveNetwork() {
    this.networkError = '';
    this.networkMessage = '';
    const result = await disconnectWifi();
    if (!result.ok) this.networkError = result.error || 'Could not disconnect.';
    else this.networkMessage = 'Disconnected from the Wi-Fi network.';
    this.requestUpdate();
  }

  async runBluetoothScan() {
    this.networkError = '';
    await scanBluetooth();
    this.requestUpdate();
  }

  async pairDevice(device) {
    this.networkError = '';
    this.networkMessage = `Pairing ${device.name || device.address}…`;
    this.requestUpdate();
    const result = await pairBluetooth(device.address);
    if (result.ok) this.networkMessage = `${device.name || device.address} is paired.`;
    else {
      this.networkMessage = '';
      this.networkError = result.error || `Could not pair ${device.name || device.address}.`;
    }
    this.requestUpdate();
  }

  async toggleDeviceConnection(device) {
    this.networkError = '';
    this.networkMessage = '';
    const result = device.connected
      ? await disconnectBluetoothDevice(device.address)
      : await connectBluetoothDevice(device.address);
    if (!result.ok) {
      this.networkError = result.error || 'The device state could not be changed.';
    } else {
      this.networkMessage = device.connected
        ? `${device.name || device.address} disconnected.`
        : `${device.name || device.address} connected.`;
    }
    this.requestUpdate();
  }

  async removeDevice(device) {
    this.networkError = '';
    this.networkMessage = '';
    const result = await forgetBluetooth(device.address);
    if (!result.ok) this.networkError = result.error || 'Could not unpair the device.';
    else this.networkMessage = `${device.name || device.address} removed.`;
    this.requestUpdate();
  }

  renderNetworkPanel() {
    const wifi = wifiState.get();
    const busy = Boolean(wifi.busy);
    const connected = wifi.connected;
    const networks = wifi.networks ?? [];
    const airplane = Boolean(toggles.get()['Airplane mode']);

    return html`
      <div class="setting-card">
        ${this.settingToggle(
          'Wi-Fi',
          wifi.powered,
          () => this.changeWifiPower(!wifi.powered),
          {
            detail: 'Join wireless networks. Turning this off disconnects the current network.',
            status: wifi.powered
              ? connected
                ? `Connected to ${connected.ssid}`
                : 'On · not connected'
              : 'Off',
            busy: busy || wifi.scanning,
            disabled: !wifi.supported,
          },
        )}
        ${!wifi.supported && wifi.error ? html`<p class="setting-help error">${wifi.error}</p>` : nothing}
        ${wifi.supported && wifi.error ? html`<p class="setting-help error">${wifi.error}</p>` : nothing}
        ${connected
          ? html`
              <div class="radio-current">
                <span class="radio-badge">${icon('wifi', 17)}</span>
                <span class="setting-copy">
                  <b>${connected.ssid}</b>
                  <small>
                    ${connected.ipv4 || 'No IPv4 address'} · ${connected.security || 'Unknown security'}${connected.signal != null
                      ? ` · ${connected.signal}% signal`
                      : ''}
                  </small>
                </span>
                <button class="selection-pill" ?disabled=${busy} @click=${() => this.leaveNetwork()}>
                  ${wifi.busy === 'disconnect' ? 'Leaving…' : 'Disconnect'}
                </button>
              </div>
            `
          : nothing}
      </div>

      ${this.settingToggle('Airplane mode', airplane, () => this.toggleAirplaneMode(), {
        detail: 'Turns off both Wi-Fi and Bluetooth radios in one switch.',
        status: airplane ? 'Radios off' : 'Radios available',
        busy: Boolean(wifi.busy || bluetoothState.get().busy),
      })}

      <div class="setting-line setting-line-stack">
        <span class="setting-copy">
          <b>Mobile data</b>
          <small>No cellular modem is installed on this device, so there is no mobile data radio to switch.</small>
        </span>
        <span class="setting-status">Unavailable</span>
      </div>

      ${wifi.supported && wifi.powered
        ? html`
            <div class="radio-section-head">
              <span class="setting-copy">
                <b>Nearby networks</b>
                <small>${networks.length ? `${networks.length} network${networks.length === 1 ? '' : 's'} found` : 'Scan to look for networks'}</small>
              </span>
              <button class="selection-pill" ?disabled=${busy || wifi.scanning} @click=${() => this.runWifiScan()}>
                ${wifi.scanning ? 'Scanning…' : 'Scan'}
              </button>
            </div>
            <div class="setting-card radio-list">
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
                                <button
                                  class="selection-pill"
                                  ?disabled=${busy}
                                  @click=${() => this.joinNetwork(network)}
                                >
                                  ${isBusy ? 'Joining…' : 'Connect'}
                                </button>
                              `}
                        ${prompting && !network.connected
                          ? html`
                              <form
                                class="radio-join"
                                @submit=${event => {
                                  event.preventDefault();
                                  void this.joinNetwork(network);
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
          `
        : nothing}
    `;
  }

  renderBluetoothPanel() {
    const bt = bluetoothState.get();
    const busy = Boolean(bt.busy);
    const paired = (bt.devices ?? []).filter(device => device.paired || device.connected);
    const nearby = (bt.devices ?? []).filter(device => !device.paired && !device.connected);
    const connected = paired.find(device => device.connected);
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
                  <button class="selection-pill" ?disabled=${busy} @click=${() => this.toggleDeviceConnection(device)}>
                    ${isBusy ? 'Working…' : device.connected ? 'Disconnect' : 'Connect'}
                  </button>
                  <button class="selection-pill danger" ?disabled=${busy} @click=${() => this.removeDevice(device)}>Unpair</button>
                `
              : html`
                  <button class="selection-pill" ?disabled=${busy} @click=${() => this.pairDevice(device)}>
                    ${isBusy ? 'Pairing…' : 'Pair'}
                  </button>
                `}
          </span>
        </div>
      `;
    };

    return html`
      <div class="setting-card">
        ${this.settingToggle(
          'Bluetooth',
          bt.powered,
          () => this.changeBluetoothPower(!bt.powered),
          {
            detail: 'Pair and connect keyboards, headphones, phones and other Bluetooth devices.',
            status: bt.powered
              ? connected
                ? `Connected to ${connected.name}`
                : paired.length
                  ? `${paired.length} paired device${paired.length === 1 ? '' : 's'}`
                  : 'On · no paired devices'
              : 'Off',
            busy: busy || bt.scanning,
            disabled: !bt.supported,
          },
        )}
        ${!bt.supported && bt.error ? html`<p class="setting-help error">${bt.error}</p>` : nothing}
        ${bt.supported && bt.powered && bt.error ? html`<p class="setting-help error">${bt.error}</p>` : nothing}
        ${bt.adapter && bt.powered
          ? html`<p class="setting-help">Adapter: ${bt.adapter.alias || bt.adapter.name || bt.adapter.address} · ${bt.adapter.address}</p>`
          : nothing}
      </div>
      ${bt.supported && bt.powered
        ? html`
            <div class="radio-section-head">
              <span class="setting-copy">
                <b>Bluetooth devices</b>
                <small>Paired devices stay bonded; discovered devices can be paired here.</small>
              </span>
              <button class="selection-pill" ?disabled=${busy || bt.scanning} @click=${() => this.runBluetoothScan()}>
                ${bt.scanning ? 'Searching…' : 'Scan'}
              </button>
            </div>
            <div class="setting-card radio-list">
              ${paired.length
                ? html`<div class="radio-group-title">Paired</div>${paired.map(deviceRow)}`
                : nothing}
              ${nearby.length
                ? html`<div class="radio-group-title">Available nearby</div>${nearby.map(deviceRow)}`
                : nothing}
              ${!paired.length && !nearby.length
                ? html`<p class="setting-help">No Bluetooth devices found. Tap Scan to search for nearby devices.</p>`
                : nothing}
            </div>
          `
        : nothing}
    `;
  }

  renderDetail() {
    const view = this.view;
    const current = stats.get();
    if (view.startsWith('Display')) {
      return html`
        <div class="setting-card">
          ${this.settingToggle(
            'Dark theme',
            toggles.get().Dark ?? true,
            () => {
              const next = !(toggles.get().Dark ?? true);
              setToggleValue('Dark', next);
              themeLight.set(!next);
            },
            {
              detail: 'Use the dark interface across the shell and apps.',
              status: toggles.get().Dark ?? true ? 'Dark' : 'Light',
            },
          )}
          <div class="setting-line"><span>Brightness</span><span>${brightness.get()}%</span></div>
          <input
            aria-label="Brightness"
            class="range-control"
            type="range"
            min="1"
            max="100"
            .value=${String(brightness.get())}
            @input=${event => applyBrightness(Number(event.target.value))}
          />
        </div>
      `;
    }
    if (view.startsWith('Wallpaper')) {
      const opacity = Math.max(0, Math.min(80, Number(omnibarOpacity.get()) || 0));
      const earth = clampEarthBrightness(earthBrightness.get());
      const spinning = Boolean(earthSpin.get());
      const held = Boolean(reduceMotion.get());
      const planet = normalizeEarthView(earthView.get());
      const zoomedOut = planet.zoom <= EARTH_ZOOM_MIN + 0.001;
      const zoomedIn = planet.zoom >= EARTH_ZOOM_MAX - 0.001;
      return html`
        <div class="wallpaper-options">
          <orbit-wallpaper
            class="wallpaper-preview"
            .accent=${accent.get()}
            .light=${themeLight.get()}
            .preview=${true}
            .brightness=${earth}
            .spin=${spinning}
            .yaw=${planet.yaw}
            .pitch=${planet.pitch}
            .zoom=${planet.zoom}
            .interactive=${true}
            @orbit-planet-view=${event => setEarthView(event.detail)}
          ></orbit-wallpaper>
          ${[
            ['Sea glass', '#73b9a2'],
            ['Glacier', '#82a5dc'],
            ['Ember', '#d49b74'],
          ].map(
            ([label, color]) => html`<button class="accent-option" @click=${() => accent.set(color)}>${label}</button>`,
          )}
        </div>
        <div class="setting-card">
          <div class="setting-line"><span>Earth brightness</span><span>${earth}%</span></div>
          <input
            aria-label="Earth brightness"
            class="range-control"
            type="range"
            min=${EARTH_BRIGHTNESS_MIN}
            max=${EARTH_BRIGHTNESS_MAX}
            step="5"
            .value=${String(earth)}
            @input=${event => setEarthBrightness(event.target.value)}
          />
          <p class="setting-help">
            Dims the globe behind widgets and replies. Drag the preview to rotate; scroll or pinch
            to zoom. The home globe also dims while a conversation is open.
          </p>
          ${this.settingToggle('Auto-rotate globe', spinning, () => setEarthSpin(!spinning), {
            detail: reduceMotion.get()
              ? 'Reduced motion keeps the globe still until it is turned off.'
              : 'Pause or resume the planet spin.',
            status: held ? 'Held' : spinning ? 'Spinning' : 'Paused',
          })}
          <div class="planet-setting-actions">
            <button
              type="button"
              ?disabled=${zoomedOut}
              @click=${() => zoomEarth(-EARTH_ZOOM_STEP)}
            >${icon('circle-minus', 14)} Zoom out</button>
            <button
              type="button"
              ?disabled=${zoomedIn}
              @click=${() => zoomEarth(EARTH_ZOOM_STEP)}
            >${icon('plus', 14)} Zoom in</button>
            <button type="button" @click=${() => resetEarthView()}>
              ${icon('rotate-clockwise', 14)} Reset view
            </button>
          </div>
        </div>
        <div class="setting-card">
          <div class="setting-line"><span>Omnibar opacity</span><span>${opacity}%</span></div>
          <input
            aria-label="Omnibar opacity"
            class="range-control"
            type="range"
            min="0"
            max="80"
            step="1"
            .value=${String(opacity)}
            @input=${event => setOmnibarOpacity(event.target.value)}
          />
          <p class="setting-help">Tint behind the omnibar and its replies. 0% is fully clear.</p>
        </div>
        <div class="wallpaper-switcher">
          <div class="section-label">GLOBE SHADER</div>
          <p class="wallpaper-status">Real-Earth globe · live Esri imagery online, bundled NASA textures offline</p>
        </div>
      `;
    }
    if (view.startsWith('Network') || view.startsWith('Connected')) {
      const content = view.startsWith('Network') ? this.renderNetworkPanel() : this.renderBluetoothPanel();
      return html`
        ${this.networkMessage
          ? html`<p class="setting-feedback" role="status">${this.networkMessage}</p>`
          : nothing}
        ${this.networkError
          ? html`<p class="setting-feedback error" role="alert">${this.networkError}</p>`
          : nothing}
        ${content}
      `;
    }
    if (view.startsWith('Storage')) {
      const rows = [
        ['Database', current?.database ?? 'db'],
        ['Uncompressed data', formatBytes(current?.dataSize)],
        ['On disk', formatBytes(current?.storageSize)],
        ['Messages', (current?.counts?.messages ?? 0).toLocaleString()],
        ['Email', (current?.counts?.gmail ?? 0).toLocaleString()],
        ['Contacts', (current?.counts?.contacts ?? 0).toLocaleString()],
        ['Photos', (current?.counts?.photos ?? 0).toLocaleString()],
        ['Wikipedia articles', (current?.counts?.wiki ?? 0).toLocaleString()],
        ['Documents', (current?.counts?.docs ?? 0).toLocaleString()],
        ['Secrets', (current?.counts?.secrets ?? 0).toLocaleString()],
      ];
      return html`
        <div class="setting-card">
          ${rows.map(
            ([label, value]) => html`<div class="setting-line"><span>${label}</span><small>${value}</small></div>`,
          )}
        </div>
        <p class="local-note">
          ${isStaticMode()
            ? 'IndexedDB is the source of truth in this build. The orbit-browser database stores shell data and orbit-local mirrors state, queued writes and cached pages.'
            : 'MongoDB is the source of truth. Settings also keep an IndexedDB mirror so the shell boots from the last known state and queues edits while the bridge is offline.'}
        </p>
        <orbit-local-mirror></orbit-local-mirror>
        <orbit-idb-explorer></orbit-idb-explorer>
      `;
    }
    if (view.startsWith('Privacy')) {
      return this.renderSecurity();
    }
    if (view.startsWith('Battery')) {
      const battery = systemInfo.get()?.battery;
      const rows = [
        ['Power source', battery?.acPresent ? 'Plugged in' : battery?.present ? 'Battery' : 'Unknown'],
        ['Charge', battery?.percent != null ? `${battery.percent}%` : 'Not reported by the controller'],
        ['Status', battery?.status || 'Unknown'],
        ['Charging', battery?.charging ? 'Yes' : 'No'],
        ['Telemetry source', battery?.source || 'unavailable'],
      ];
      return html`
        <div class="setting-card">
          ${rows.map(
            ([label, value]) => html`<div class="setting-line"><span>${label}</span><small>${value}</small></div>`,
          )}
        </div>
        <p class="local-note">
          Battery state is read from the host power controller (sysfs or UPower). When the
          controller does not report a percentage, the shell shows the power source instead of
          inventing a charge level.
        </p>
      `;
    }
    if (view.startsWith('About')) {
      const info = systemInfo.get();
      const rows = [
        ['Product', 'Orbit One'],
        ['OS version', '0.5'],
        ['Host', info?.host ?? 'Unavailable'],
        ['Platform', info ? `${info.platform} ${info.release ?? ''}`.trim() : 'Unavailable'],
        ['Architecture', info?.arch ?? 'Unavailable'],
        ['Uptime', info?.uptimeSeconds != null ? `${Math.floor(info.uptimeSeconds / 3600)}h ${Math.floor((info.uptimeSeconds % 3600) / 60)}m` : 'Unavailable'],
        ['Runtime', 'Node.js (server) · Lit 3 (shell)'],
      ];
      return html`
        <div class="setting-card">
          ${rows.map(
            ([label, value]) => html`<div class="setting-line"><span>${label}</span><small>${value}</small></div>`,
          )}
        </div>
      `;
    }
    if (view.startsWith('Accessibility')) {
      return html`
        <div class="setting-card">
          ${this.settingToggle(
            'Reduce motion',
            reduceMotion.get(),
            () => reduceMotion.set(!reduceMotion.get()),
            {
              detail: 'Stop interface animations and transitions.',
              status: reduceMotion.get() ? 'Reduced' : 'Standard',
            },
          )}
        </div>
      `;
    }
    return html`
      <div class="setting-card">
        ${this.settingToggle(
          'Allow notifications',
          allowNotifications.get(),
          () => allowNotifications.set(!allowNotifications.get()),
          {
            detail: 'Show app alerts in the notification shade.',
            status: allowNotifications.get() ? 'On' : 'Off',
          },
        )}
        ${this.settingToggle(
          'Show notifications on lock screen',
          showLockNotifications.get(),
          () => showLockNotifications.set(!showLockNotifications.get()),
          {
            detail: 'Display recent alerts before the device is unlocked.',
            status: showLockNotifications.get() ? 'On' : 'Off',
            disabled: !allowNotifications.get(),
          },
        )}
        ${this.settingToggle(
          'Do not disturb',
          Boolean(toggles.get()['Do not disturb']),
          () => setToggleValue('Do not disturb', !toggles.get()['Do not disturb']),
          {
            detail: 'Mute the shade and lock screen until this is switched off.',
            status: toggles.get()['Do not disturb'] ? 'Muted' : 'Alerts on',
          },
        )}
      </div>
    `;
  }

  render() {
    const subtitle = systemInfo.get() ? `${systemInfo.get().host} · ${systemInfo.get().platform}` : 'Orbit One · OS 0.5';
    const descriptions = {
      'Network & internet': 'Choose a Wi-Fi network and control airplane mode.',
      'Connected devices': 'Pair, connect and remove Bluetooth devices.',
      'Display & brightness': 'Dark theme and screen brightness.',
      'Wallpaper & style': 'Globe shader, accent color and omnibar tint.',
      Notifications: 'Control alerts, do not disturb and lock-screen previews.',
      Battery: 'Power source and battery charge reported by the host.',
      Storage: 'What is stored in MongoDB and the local mirror.',
      Services: 'Containers, runtimes and service health.',
      'Privacy & security': 'Passkeys and unlock policy.',
      Accessibility: 'Navigation mode and motion preferences.',
      'About device': 'Host, runtime and OS version.',
    };
    const viewDescription = descriptions[this.view] ?? `Manage your ${this.view.toLowerCase()} preferences.`;
    const needle = this.query.trim().toLowerCase();
    return html`
      <div class="app-page">
        ${renderHeader({
          title: this.view || 'Settings',
          subtitle: this.view ? viewDescription : subtitle,
          onBack: () => this.goBack(),
        })}
        ${this.view
          ? html`
              <button class="settings-subtitle" @click=${() => {
                this.view = '';
                this.requestUpdate();
              }}>${icon('chevron-left', 17)} Settings</button>
              <div class="settings-subpage">
                <h2>${this.view}</h2>
                <p class="subpage-description">${viewDescription}</p>
                ${this.renderDetail()}
              </div>
            `
          : html`
              ${renderSearchField({
                label: 'Search settings',
                value: this.query,
                onInput: value => {
                  this.query = value;
                  this.requestUpdate();
                },
                placeholder: 'Search settings',
              })}
              <div class="app-scroll settings-list">
                ${sections
                  .filter(item => !needle || item[0].toLowerCase().includes(needle))
                  .map(item =>
                    this.row({
                      label: item[0],
                      detail: item[1],
                      name: item[2],
                      onClick: () => {
                        this.view = item[0];
                        this.requestUpdate();
                      },
                    }),
                  )}
                <div class="build-number">ORBIT OS · VERSION 0.5</div>
              </div>
            `}
      </div>
    `;
  }
}

define('orbit-app-calculator', CalculatorApp);
define('orbit-app-clock', ClockApp);
define('orbit-app-music', MusicApp);
define('orbit-app-settings', SettingsApp);
