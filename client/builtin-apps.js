import { OrbitElement, html, nothing, define, styleMap } from './lib/element.js';
import { icon } from './lib/icon.js';
import { formatBytes } from './lib/format.js';
import {
  accent,
  navMode,
  themeLight,
  toggles,
  toggleBluetooth,
  setToggleValue,
  wallpaper,
} from './stores/settings.js';
import {
  applyBrightness,
  brightness,
  scanWifi,
  stats,
  systemInfo,
  wifiNetworks,
  wifiScanning,
} from './stores/device.js';
import { renderHeader, renderSearchField } from './apps/shared.js';
import './apps/containers.js';
import './apps/functions.js';
import './apps/local-mirror.js';
import {
  describeCredential,
  getAuthStatus,
  platformAuthenticatorAvailable,
  registerPasskey,
  removePasskey,
  setLockPolicy,
  unlockWithFingerprint,
  webAuthnSupported,
} from './lib/auth.js';
import { fetchHardware } from './lib/system-client.js';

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
                ${[['6:30', 'Weekdays', true], ['8:00', 'Sat, Sun', false], ['9:00', 'Every day', true]].map(
                  ([time, days, on]) => html`
                    <div class="alarm-row">
                      <div><b>${time}</b><small>${days}</small></div>
                      <button class=${`toggle ${on ? 'on' : ''}`} @click=${event => event.currentTarget.classList.toggle('on')}><i></i></button>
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
  ['Network & internet', 'Wi-Fi, mobile, data usage', 'wifi'],
  ['Connected devices', 'Bluetooth, pairing', 'bluetooth'],
  ['Display & brightness', 'Dark theme, sleep, text size', 'sun'],
  ['Wallpaper & style', 'Colors, icons, home screen', 'image'],
  ['Sound & vibration', 'Volume, haptics, ringtones', 'volume'],
  ['Notifications', 'App alerts, lock screen', 'activity'],
  ['Battery', 'About 1 day left', 'battery'],
  ['Storage', 'Local MongoDB data', 'files'],
  ['Services', 'Containers, runtimes', 'server'],
  ['Apps', 'Recent apps, default apps', 'layout-grid'],
  ['Privacy & security', 'Permissions, screen lock', 'shield'],
  ['Accessibility', 'Display, interaction, audio', 'help-circle'],
  ['About device', 'Orbit One · OS 0.5', 'info-circle'],
];

export class SettingsApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  query = '';
  view = '';
  wallpapers = [];
  auth = null;
  hardware = null;
  platformAuth = false;
  securityLoading = false;
  securityBusy = false;
  securityMessage = '';
  securityError = '';
  fingerprintTest = '';
  #loadedWallpapers = false;
  #loadedSecurity = false;

  onConnected() {
    this.subscribeStore(toggles);
    this.subscribeStore(themeLight);
    this.subscribeStore(accent);
    this.subscribeStore(wallpaper);
    this.subscribeStore(navMode);
    this.subscribeStore(brightness);
    this.subscribeStore(stats);
    this.subscribeStore(systemInfo);
    this.subscribeStore(wifiNetworks);
    this.subscribeStore(wifiScanning);
    fetch('/wallpapers/index.json')
      .then(response => response.json())
      .then(list => {
        if (this.#loadedWallpapers) return;
        this.#loadedWallpapers = true;
        this.wallpapers = Array.isArray(list) ? list : [];
        this.requestUpdate();
      })
      .catch(() => {
        this.#loadedWallpapers = true;
      });
  }

  goBack() {
    if (this.view) {
      this.view = '';
      this.requestUpdate();
      return;
    }
    this.onBack?.();
  }

  /* ------------------------------------------------------ passkeys / hardware */

  updated() {
    if (this.view.startsWith('Privacy') && !this.#loadedSecurity && !this.securityLoading) {
      this.loadSecurity();
    }
  }

  /**
   * Read the passkey state and the hardware orbitd sees. `refresh` asks the
   * daemon for a fresh scan instead of using its cached snapshot.
   */
  async loadSecurity(refresh = false) {
    if (this.securityLoading) return;
    this.securityLoading = true;
    this.requestUpdate();
    try {
      const [auth, hardware, platform] = await Promise.all([
        getAuthStatus().catch(() => null),
        fetchHardware({ refresh }).catch(() => null),
        platformAuthenticatorAvailable().catch(() => false),
      ]);
      this.auth = auth;
      this.hardware = hardware;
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

  /** Run one local sensor verification so the user can check the wiring. */
  async testFingerprint() {
    if (this.securityBusy) return;
    this.securityBusy = true;
    this.fingerprintTest = 'Touch the sensor…';
    this.securityError = '';
    this.requestUpdate();
    try {
      await unlockWithFingerprint({ timeoutMs: 30_000 });
      this.fingerprintTest = 'Fingerprint matched.';
      window.dispatchEvent(new CustomEvent('orbit-auth-changed'));
      await this.loadSecurity();
    } catch (error) {
      this.fingerprintTest = '';
      this.securityError = error?.message || 'The fingerprint did not match.';
    } finally {
      this.securityBusy = false;
      this.requestUpdate();
    }
  }

  renderSecurity() {
    const auth = this.auth;
    const hardware = this.hardware;
    const summary = hardware?.summary ?? null;
    const tpm = hardware?.tpm;
    const keys = hardware?.securityKeys ?? [];
    const fingerprint = hardware?.fingerprint ?? [];
    const hidraw = (hardware?.hidraw ?? []).filter(item => item.kind !== 'hid');
    const credentials = auth?.credentials ?? [];
    const sensor = auth?.fingerprint ?? null;
    const sensorReady = Boolean(sensor?.available && sensor?.enrolled?.length);
    const supported = webAuthnSupported();
    const error = this.securityError;
    const message = this.securityMessage;

    const hardwareRow = (label, detail, online) => html`
      <div class="security-row">
        <span>${label}<small>${detail}</small></span>
        <span class=${`security-badge ${online ? '' : 'off'}`}>${online ? 'Detected' : 'Not found'}</span>
      </div>
    `;

    return html`
      <div class="security-section">
        <div class="security-heading">${icon('fingerprint', 14)} Passkeys &amp; biometrics</div>
        <div class="security-card">
          <p>
            ${supported
              ? 'Unlock the shell with a fingerprint reader, face unlock, a YubiKey or any FIDO2 security key. The browser signs a challenge; the server verifies it locally.'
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
              ? 'A platform authenticator is available: the built-in fingerprint or face sensor, backed by the TPM where the OS provides one.'
              : 'No platform authenticator is available in this browser. A USB security key or fingerprint key still works.'}
          </p>
          <div class="security-row">
            <span>Local fingerprint sensor
              <small>${sensor?.available
                ? `${sensor.name || 'fprintd device'}${sensor.username ? ` · ${sensor.username}` : ''} · ${sensor.enrolled.length} finger${sensor.enrolled.length === 1 ? '' : 's'} enrolled`
                : 'fprintd is not reachable from orbitd'}</small>
            </span>
            <span class=${`security-badge ${sensorReady ? '' : 'off'}`}>
              ${sensorReady ? 'Ready' : sensor?.available ? 'Not enrolled' : 'Unavailable'}
            </span>
          </div>
          ${sensorReady
            ? html`
                <div class="security-actions">
                  <button ?disabled=${this.securityBusy} @click=${() => this.testFingerprint()}>
                    ${this.fingerprintTest || 'Test sensor'}
                  </button>
                </div>
                <p class="security-note">
                  A match creates the same unlock session as a passkey. fprintd does the matching
                  on the sensor; orbitd speaks D-Bus directly, with no helper binary.
                </p>
              `
            : html`
                <p class="security-note">
                  Enroll a finger once in the OS with <code>fprintd-enroll</code>. Until then the
                  sensor cannot be used for unlock.
                </p>
              `}
          ${error ? html`<p class="security-note" style="color:#f0b4b8">${error}</p>` : nothing}
          ${message && !error ? html`<p class="security-note" style="color:var(--accent)">${message}</p>` : nothing}
        </div>
      </div>

      <div class="security-section">
        <div class="security-heading">${icon('lock', 14)} Unlock policy</div>
        <div class="security-card">
          <div class="security-row">
            <span>Ask for a passkey when the shell starts
              <small>${credentials.length} credential${credentials.length === 1 ? '' : 's'}${sensorReady ? ' · fingerprint enrolled' : ''}</small>
            </span>
            <button
              class=${`toggle ${auth?.requireUnlock ? 'on' : ''}`}
              ?disabled=${this.securityBusy || (!credentials.length && !sensorReady)}
              @click=${() => this.toggleLock(!auth?.requireUnlock)}
              aria-label="Require a passkey or fingerprint"
            ><i></i></button>
          </div>
          ${credentials.length === 0
            ? html`<p class="security-empty">No passkeys yet.${sensorReady ? ' Fingerprint unlock is ready to use.' : ' Add one above to enable the lock.'}</p>`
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

      <div class="security-section">
        <div class="security-heading">${icon('cpu', 14)} Hardware</div>
        <div class="security-card">
          ${hardwareRow(
            'TPM 2.0',
            tpm?.present ? (tpm.devices?.[0]?.description || tpm.devices?.[0]?.version || 'Trusted Platform Module') : 'Bind the platform authenticator to this machine',
            Boolean(tpm?.present),
          )}
          ${hardwareRow(
            'Security keys',
            keys.length || hidraw.length
              ? [...keys.map(item => item.name || `${item.vendor}:${item.product}`), ...hidraw.map(item => item.name || item.device)].join(', ')
              : 'YubiKey, FIDO2 key or fingerprint key',
            Boolean(keys.length || hidraw.length),
          )}
          ${hardwareRow(
            'Fingerprint reader',
            fingerprint.length ? fingerprint.map(item => item.name || `${item.vendor}:${item.product}`).join(', ') : 'On-chip matcher or platform sensor',
            Boolean(fingerprint.length || this.platformAuth),
          )}
          ${hardwareRow(
            'Docker socket',
            hardware?.docker?.socket ?? '/var/run/docker.sock',
            Boolean(hardware?.docker?.exists && hardware?.docker?.readWrite),
          )}
          <p class="security-note">
            ${hardware
              ? `Read by ${hardware.collectedBy ?? 'orbitd'}${hardware.at ? ` at ${new Date(hardware.at).toLocaleTimeString()}` : ''}. Mount the hardware override to expose /dev/hidraw*, /dev/tpm* and serial readers to orbitd.`
              : 'Hardware inventory is unavailable. Is orbitd running?'}
          </p>
          <div class="security-actions">
            <button ?disabled=${this.securityLoading} @click=${() => this.loadSecurity(true)}>
              ${this.securityLoading ? 'Scanning…' : 'Scan hardware'}
            </button>
          </div>
          <p class="security-note">
            WebAuthn does not need any of these mounts: the browser on the host talks to the sensor or key directly.
            ${summary?.docker ? ' Docker runs through orbitd, so the web server never touches the socket.' : ''}
          </p>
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

  settingToggle(label, on, onClick) {
    return html`
      <div class="setting-line">
        <span>${label}</span>
        <button class=${`toggle ${on ? 'on' : ''}`} @click=${onClick}><i></i></button>
      </div>
    `;
  }

  renderDetail() {
    const view = this.view;
    const current = stats.get();
    if (view.startsWith('Display')) {
      return html`
        <div class="setting-card">
          ${this.settingToggle('Dark theme', toggles.get().Dark ?? true, () => {
            const next = !(toggles.get().Dark ?? true);
            setToggleValue('Dark', next);
            themeLight.set(!next);
          })}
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
        ${['Screen timeout', 'Display size and text', 'Refresh rate'].map(label =>
          this.row({ label, detail: 'Tap to adjust', name: 'adjustments-horizontal', onClick: () => undefined }),
        )}
      `;
    }
    if (view.startsWith('Wallpaper')) {
      return html`
        <div class="wallpaper-options">
          <div class="wallpaper-preview" style=${styleMap({ 'background-image': `url("${wallpaper.get() ?? '/orbit-wallpaper.png'}")` })}></div>
          ${[
            ['Sea glass', '#73b9a2'],
            ['Glacier', '#82a5dc'],
            ['Ember', '#d49b74'],
          ].map(
            ([label, color]) => html`<button class="accent-option" @click=${() => accent.set(color)}>${label}</button>`,
          )}
        </div>
        <div class="wallpaper-switcher">
          <div class="section-label">WALLPAPERS · ${this.wallpapers.length}</div>
          <div class="wallpaper-grid">
            ${this.wallpapers.map(
              item => html`
                <button
                  class=${wallpaper.get() === item.file ? 'selected' : ''}
                  @click=${() => wallpaper.set(item.file)}
                  title=${item.alt}
                >
                  <img src=${item.thumb} alt=${item.alt} loading="lazy" />
                  <small>${item.author}</small>
                </button>
              `,
            )}
          </div>
          <p class="wallpaper-status">Selected · ${wallpaper.get() ?? '/orbit-wallpaper.png'}</p>
        </div>
      `;
    }
    if (view.startsWith('Network')) {
      return html`
        ${['Wi-Fi', 'Bluetooth', 'Airplane mode', 'Mobile data'].map((label, index) =>
          this.settingToggle(label, toggles.get()[label] ?? index < 2, () => {
            if (label === 'Bluetooth') toggleBluetooth();
            else setToggleValue(label, !(toggles.get()[label] ?? index < 2));
          }),
        )}
        <div class="setting-line">
          <span>Nearby networks</span>
          <button class="selection-pill" @click=${() => scanWifi()} ?disabled=${wifiScanning.get()}>
            ${wifiScanning.get() ? 'Scanning…' : 'Scan'}
          </button>
        </div>
        ${wifiNetworks.get().slice(0, 4).map(
          network => html`
            <div class="setting-line">
              <span>${network.ssid}</span><small>${network.signal}% · ${network.security}</small>
            </div>
          `,
        )}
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
          MongoDB is the source of truth. Settings also keep an IndexedDB mirror so the shell
          boots from the last known state and queues edits while the bridge is offline.
        </p>
        <orbit-local-mirror></orbit-local-mirror>
      `;
    }
    if (view.startsWith('Privacy')) {
      return this.renderSecurity();
    }
    if (view.startsWith('Services')) {
      return html`<orbit-services-panel></orbit-services-panel>`;
    }
    if (view.startsWith('Accessibility')) {
      return html`
        <div class="setting-card">
          <div class="setting-line">
            <span>Navigation mode</span>
            <select aria-label="Navigation mode" .value=${navMode.get()} @change=${event => navMode.set(event.target.value)}>
              <option value="gesture">Gesture navigation</option>
              <option value="buttons">3-button navigation</option>
            </select>
          </div>
          <div class="setting-line">
            <span>Reduce motion</span>
            <button class="toggle" @click=${event => event.currentTarget.classList.toggle('on')}><i></i></button>
          </div>
        </div>
      `;
    }
    return ['Use location', 'Show on lock screen', 'Allow notifications'].map((label, index) =>
      this.settingToggle(label, index !== 1, event => event.currentTarget.classList.toggle('on')),
    );
  }

  render() {
    const subtitle = systemInfo.get() ? `${systemInfo.get().host} · ${systemInfo.get().platform}` : 'Orbit One · OS 0.5';
    const viewDescription = this.view === 'Services'
      ? 'Containers, runtimes and service health'
      : `Manage your ${this.view.toLowerCase()} preferences.`;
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
