import { OrbitElement, html, nothing, define, styleMap } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { providerLogo, hasProviderLogo, providerColors } from './logos.js';
import {
  connectGitHub,
  disconnectGitHub,
  disconnectGoogle,
  getIngestion,
  pollGitHubSignIn,
  runIngestion,
  saveGitHubOAuthClient,
  setIngestionEnabled,
  startGitHubSignIn,
  startGoogleConnect,
  verifyGitHubConnect,
  verifyGoogleConnect,
} from '../lib/data-client.js';
import { renderHeader, renderLoading } from './shared.js';
import { isStaticMode } from '../lib/runtime.js';

const statusMeta = {
  ok: { label: 'Synced', color: '#73b9a2' },
  running: { label: 'Syncing', color: '#e2b95f' },
  error: { label: 'Error', color: '#ed7078' },
  paused: { label: 'Paused', color: '#8994a2' },
  blocked: { label: 'Needs account', color: '#e2b95f' },
  idle: { label: 'Idle', color: '#8994a2' },
  indexed: { label: 'Indexed', color: '#8fb7d9' },
  connected: { label: 'Connected', color: '#73b9a2' },
  ready: { label: 'Ready', color: '#73b9a2' },
  needs_reauth: { label: 'Reconnect', color: '#ed7078' },
  needs_setup: { label: 'Set up', color: '#e2b95f' },
  not_connected: { label: 'Not connected', color: '#8994a2' },
};

const formatCount = value => (Number(value) || 0).toLocaleString();

const githubRowStyle = {
  display: 'flex',
  gap: '7px',
  'align-items': 'center',
  width: '100%',
  'flex-wrap': 'wrap',
};

const githubInputStyle = {
  flex: 1,
  'min-width': '160px',
  padding: '8px 10px',
  'border-radius': '10px',
  border: '1px solid #ffffff1a',
  background: '#ffffff08',
  color: '#e8efec',
  font: 'inherit',
  'font-size': '12px',
};

const githubHintStyle = {
  width: '100%',
  color: '#7f8c88',
  'font-size': '10.5px',
  'line-height': 1.45,
};

function compactCount(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  return String(n);
}

function relative(iso) {
  if (!iso) return null;
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function statusBadge(status) {
  const meta = statusMeta[status] ?? statusMeta.idle;
  return html`
    <span
      style=${styleMap({
        display: 'inline-flex',
        'align-items': 'center',
        gap: '6px',
        color: meta.color,
        background: `${meta.color}1a`,
        border: `1px solid ${meta.color}33`,
        'border-radius': '999px',
        padding: '4px 9px',
        'font-size': '11px',
        'font-weight': 600,
        'white-space': 'nowrap',
      })}
    >
      ${status === 'running'
        ? icon('loader-2', 11, { className: 'animate-spin' })
        : html`<span style=${styleMap({ width: '5px', height: '5px', 'border-radius': '50%', background: meta.color })}></span>`}
      ${meta.label}
    </span>
  `;
}

function noticeBlock(notice) {
  if (!notice) return nothing;
  const error = notice.type === 'error';
  return html`
    <div
      style=${styleMap({
        display: 'flex',
        gap: '9px',
        'align-items': 'flex-start',
        margin: '0 0 14px',
        padding: '10px 12px',
        'border-radius': '12px',
        background: error ? '#ed707818' : '#73b9a218',
        border: `1px solid ${error ? '#ed70740' : '#73b9a240'}`,
        color: error ? '#f0a3a8' : '#a8d6c9',
        'font-size': '12px',
        'line-height': 1.45,
      })}
    >
      ${error
        ? icon('alert-triangle', 15, { className: 'shrink-0' })
        : icon('check', 15, { className: 'shrink-0' })}
      <span>${notice.text}</span>
    </div>
  `;
}

export class AccountsApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = null;
  loading = true;
  busy = '';
  notice = null;
  timer = null;
  githubPanel = '';
  githubToken = '';
  githubClientId = '';
  githubSignIn = null;
  githubTimer = null;

  onConnected() {
    this.load();
    this.timer = window.setInterval(() => this.load({ quiet: true }), 20_000);
    this.on(window, 'message', event => {
      if (event.data?.type === 'orbit-ingest-refresh') {
        this.notice = { type: 'ok', text: 'Authorization received. Refreshing status…' };
        this.requestUpdate();
        this.load({ quiet: true });
      }
    });
    this.onCleanup(() => {
      if (this.timer !== null) window.clearInterval(this.timer);
      this.clearGithubPoll();
    });
  }

  async load({ quiet = false } = {}) {
    if (!quiet) {
      this.loading = true;
      this.requestUpdate();
    }
    try {
      this.data = await getIngestion();
    } catch (error) {
      this.notice = { type: 'error', text: error?.message ?? 'Could not read ingestion state.' };
    } finally {
      if (!quiet) this.loading = false;
      this.requestUpdate();
    }
  }

  async act(key, fn) {
    if (this.busy) return;
    this.busy = key;
    this.notice = null;
    this.requestUpdate();
    try {
      await fn();
      await this.load({ quiet: true });
    } catch (error) {
      this.notice = { type: 'error', text: error?.message ?? 'The action failed.' };
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  connectGoogle() {
    return this.act('google-connect', async () => {
      const { url } = await startGoogleConnect(window.location.origin);
      const opened = window.open(url, 'orbit-google-oauth', 'width=520,height=760');
      if (!opened) {
        this.notice = { type: 'error', text: 'Allow pop-ups for this page, then try Connect again.' };
        return;
      }
      this.notice = { type: 'ok', text: 'Finish the Google consent in the opened window.' };
    });
  }

  verifyGoogle() {
    return this.act('google-verify', async () => {
      await verifyGoogleConnect();
      this.notice = { type: 'ok', text: 'Google authorization is valid.' };
    });
  }

  forgetGoogle() {
    return this.act('google-disconnect', async () => {
      if (!window.confirm('Disconnect Google? Indexed data is kept, but sync stops until you reconnect.')) return;
      await disconnectGoogle();
      this.notice = { type: 'ok', text: 'Google authorization removed. Indexed data is untouched.' };
    });
  }

  connectGithub() {
    return this.act('github-connect', async () => {
      const token = this.githubToken.trim();
      if (!token) throw new Error('Paste a GitHub token first.');
      const { account } = await connectGitHub(token);
      this.githubToken = '';
      this.githubPanel = '';
      this.notice = {
        type: 'ok',
        text: `GitHub connected as @${account?.identity ?? 'account'}. The indexer can now use the token.`,
      };
    });
  }

  toggleGithubPanel() {
    if (this.githubPanel) {
      this.closeGithubPanel();
      return;
    }
    this.githubPanel = 'menu';
    this.githubToken = '';
    this.requestUpdate();
  }

  closeGithubPanel() {
    this.clearGithubPoll();
    this.githubSignIn = null;
    this.githubPanel = '';
    this.githubToken = '';
    this.githubClientId = '';
    this.requestUpdate();
  }

  /**
   * Open the verification window before awaiting, so the popup is not blocked,
   * then ask the server for a device code and start polling.
   */
  async beginGithubSignIn() {
    const popup = window.open('about:blank', 'orbit-github-signin', 'width=520,height=780');
    try {
      const flow = await startGitHubSignIn();
      this.githubPanel = 'device';
      this.githubSignIn = { ...flow };
      if (popup) popup.location.replace(flow.verificationUriComplete || flow.verificationUri);
      this.requestUpdate();
      this.scheduleGithubPoll(flow.interval);
    } catch (error) {
      if (popup) popup.close();
      if (error?.code === 'GITHUB_SIGNIN_REQUIRED') {
        this.githubPanel = 'menu';
        this.requestUpdate();
        throw new Error(
          'Sign in to github.com in the Browser app first. The shell uses that session to create its own OAuth app.',
        );
      }
      if (error?.code === 'NO_OAUTH_CLIENT') {
        this.githubPanel = 'setup';
        this.requestUpdate();
        throw new Error(
          'GitHub sign-in needs a one-time OAuth app client id. Create one below, or use a token.',
        );
      }
      throw error;
    }
  }

  signInGithub() {
    return this.act('github-sign-in', () => this.beginGithubSignIn());
  }

  saveGithubClient() {
    return this.act('github-client', async () => {
      const clientId = this.githubClientId.trim();
      if (!clientId) throw new Error('Paste the OAuth app Client ID first.');
      await saveGitHubOAuthClient(clientId);
      await this.load({ quiet: true });
      this.githubClientId = '';
      await this.beginGithubSignIn();
    });
  }

  scheduleGithubPoll(seconds) {
    this.clearGithubPoll();
    const delay = Math.max(3, Number(seconds) || 5) * 1000;
    this.githubTimer = window.setTimeout(() => this.pollGithubSignIn(), delay);
  }

  clearGithubPoll() {
    if (this.githubTimer !== null) {
      window.clearTimeout(this.githubTimer);
      this.githubTimer = null;
    }
  }

  async pollGithubSignIn() {
    const flow = this.githubSignIn;
    this.githubTimer = null;
    if (!flow) return;

    let result;
    try {
      result = await pollGitHubSignIn(flow.id);
    } catch (error) {
      if (this.githubSignIn?.id !== flow.id) return;
      this.clearGithubPoll();
      this.githubSignIn = null;
      this.githubPanel = 'menu';
      this.notice = { type: 'error', text: error?.message ?? 'GitHub sign-in failed.' };
      this.requestUpdate();
      return;
    }

    if (this.githubSignIn?.id !== flow.id) return;
    if (result.status === 'pending') {
      this.scheduleGithubPoll(flow.interval);
      return;
    }
    if (result.status === 'slow_down') {
      this.githubSignIn.interval = result.interval ?? (Number(flow.interval) || 5) + 5;
      this.scheduleGithubPoll(this.githubSignIn.interval);
      return;
    }
    if (result.status === 'connected') {
      this.clearGithubPoll();
      this.githubSignIn = null;
      this.githubPanel = '';
      this.notice = {
        type: 'ok',
        text: `GitHub connected as @${result.account?.identity ?? 'account'}. The indexer can now fetch repositories.`,
      };
      await this.load({ quiet: true });
      return;
    }

    this.clearGithubPoll();
    this.githubSignIn = null;
    this.githubPanel = 'menu';
    this.notice = { type: 'error', text: result.error ?? 'GitHub sign-in did not complete.' };
    this.requestUpdate();
  }

  openGithubVerification() {
    const url = this.githubSignIn?.verificationUriComplete || this.githubSignIn?.verificationUri;
    if (!url) return;
    window.open(url, 'orbit-github-signin', 'width=520,height=780');
  }

  async copyGithubCode() {
    const code = this.githubSignIn?.userCode;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      this.notice = { type: 'ok', text: `Code ${code} copied. Paste it into the GitHub page.` };
    } catch {
      this.notice = { type: 'ok', text: `Enter code ${code} on the GitHub page.` };
    }
    this.requestUpdate();
  }

  createGithubToken(provider) {
    const url =
      provider?.signIn?.tokenUrl ??
      'https://github.com/settings/tokens/new?description=Orbit%20Shell&scopes=repo%2Cread%3Auser';
    const width = 560;
    const height = 780;
    const left = Math.max(0, window.screenX + (window.outerWidth - width) / 2);
    const top = Math.max(0, window.screenY + (window.outerHeight - height) / 2);
    window.open(url, 'orbit-github-token', `width=${width},height=${height},left=${left},top=${top}`);
    this.notice = {
      type: 'ok',
      text: 'Generate the token in the GitHub window, copy it, then press Paste. The scopes are already selected.',
    };
    this.requestUpdate();
  }

  async pasteGithubToken() {
    if (!navigator.clipboard?.readText) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!/^(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,})$/.test(text)) {
        this.notice = { type: 'error', text: 'The clipboard does not contain a GitHub token.' };
        this.requestUpdate();
        return;
      }
      this.githubToken = text;
      this.notice = { type: 'ok', text: 'Token read from the clipboard. Press Save token.' };
    } catch {
      this.notice = { type: 'error', text: 'Clipboard access was blocked. Paste the token into the field.' };
    }
    this.requestUpdate();
  }

  verifyGithub() {
    return this.act('github-verify', async () => {
      const account = await verifyGitHubConnect();
      this.notice = {
        type: 'ok',
        text: `GitHub token is valid for @${account?.identity ?? 'the saved account'}.`,
      };
    });
  }

  forgetGithub() {
    return this.act('github-disconnect', async () => {
      if (!window.confirm('Disconnect GitHub? Indexed repositories are kept, but sync stops until you reconnect.')) return;
      await disconnectGitHub();
      this.closeGithubPanel();
      this.notice = { type: 'ok', text: 'GitHub token removed. Indexed repositories are untouched.' };
    });
  }

  toggle(source) {
    return this.act(`toggle-${source.id}`, () => setIngestionEnabled(source.id, !source.enabled));
  }

  run(source) {
    return this.act(`run-${source.id}`, () => runIngestion(source.id));
  }

  providerActions(provider) {
    const key = provider.id;
    const isBusy = value => this.busy === `${key}-${value}`;
    if (key === 'google') {
      return html`
        <button class="selection-pill" @click=${() => this.connectGoogle()} ?disabled=${Boolean(this.busy)}>
          ${this.busy === 'google-connect'
            ? 'Opening…'
            : provider.status === 'not_connected'
              ? 'Connect'
              : 'Reconnect'}
        </button>
        <button class="selection-pill" @click=${() => this.verifyGoogle()} ?disabled=${Boolean(this.busy)}>
          ${isBusy('verify') ? 'Checking…' : 'Check'}
        </button>
        ${provider.status !== 'not_connected'
          ? html`<button
              class="selection-pill"
              @click=${() => this.forgetGoogle()}
              ?disabled=${Boolean(this.busy)}
              aria-label="Disconnect Google"
            >${icon('unplug', 13)}</button>`
          : nothing}
      `;
    }
    if (key === 'github') {
      const connected = provider.status === 'connected' || provider.status === 'needs_reauth';
      return html`
        <button
          class="selection-pill"
          @click=${() => this.toggleGithubPanel()}
          ?disabled=${Boolean(this.busy)}
        >${connected ? 'Reconnect' : 'Connect'}</button>
        ${connected
          ? html`
              <button class="selection-pill" @click=${() => this.verifyGithub()} ?disabled=${Boolean(this.busy)}>
                ${this.busy === 'github-verify' ? 'Checking…' : 'Check'}
              </button>
              <button
                class="selection-pill"
                @click=${() => this.forgetGithub()}
                ?disabled=${Boolean(this.busy)}
                aria-label="Disconnect GitHub"
              >${icon('unplug', 13)}</button>
            `
          : nothing}
        ${this.githubPanel ? this.renderGitHubPanel(provider) : nothing}
      `;
    }
    return nothing;
  }

  /**
   * GitHub connection panel: device-flow sign-in (no copy/paste) plus a guided
   * token path that works without registering any GitHub app.
   * @param {Object} provider - GitHub provider state.
   * @returns {import('lit').TemplateResult|typeof nothing}
   */
  renderGitHubPanel(provider) {
    const signIn = provider.signIn ?? {};
    const panel = this.githubPanel;
    const autoCreate = Boolean(signIn.available) && !isStaticMode();
    const canDeviceSignIn = autoCreate || Boolean(signIn.appReady);
    const wrapper = {
      width: '100%',
      display: 'flex',
      'flex-direction': 'column',
      gap: '8px',
      'padding-top': '4px',
    };

    if (panel === 'device') {
      const flow = this.githubSignIn;
      if (!flow) return nothing;
      return html`
        <div style=${styleMap(wrapper)}>
          <div style=${styleMap(githubRowStyle)}>
            <span
              style=${styleMap({
                'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
                'font-size': '18px',
                'letter-spacing': '.16em',
                color: '#e8efec',
                padding: '7px 11px',
                'border-radius': '10px',
                background: '#ffffff0a',
                border: '1px dashed #ffffff2b',
              })}
            >${flow.userCode}</span>
            <button class="selection-pill" @click=${() => this.copyGithubCode()}>Copy code</button>
            <button class="selection-pill" @click=${() => this.openGithubVerification()}>Open GitHub</button>
          </div>
          <small style=${styleMap(githubHintStyle)}>
            ${icon('loader-2', 11, { className: 'animate-spin' })}
            Waiting for approval on github.com. This panel finishes on its own.
          </small>
          <div>
            <button class="selection-pill" @click=${() => this.closeGithubPanel()}>Cancel</button>
          </div>
        </div>
      `;
    }

    if (panel === 'token') {
      return html`
        <div style=${styleMap(wrapper)}>
          <div style=${styleMap(githubRowStyle)}>
            <button class="selection-pill" @click=${() => this.createGithubToken(provider)}>
              Create token on GitHub
            </button>
            <button class="selection-pill" @click=${() => this.pasteGithubToken()}>Paste</button>
          </div>
          <div style=${styleMap(githubRowStyle)}>
            <input
              type="password"
              .value=${this.githubToken}
              placeholder="ghp_… or github_pat_…"
              autocomplete="off"
              spellcheck="false"
              aria-label="GitHub access token"
              @input=${event => {
                this.githubToken = event.target.value;
              }}
              @keydown=${event => {
                if (event.key === 'Enter') this.connectGithub();
              }}
              style=${styleMap(githubInputStyle)}
            />
            <button class="selection-pill" @click=${() => this.connectGithub()} ?disabled=${Boolean(this.busy)}>
              ${this.busy === 'github-connect' ? 'Saving…' : 'Save token'}
            </button>
            <button class="selection-pill" @click=${() => this.closeGithubPanel()}>Cancel</button>
          </div>
          <small style=${styleMap(githubHintStyle)}>
            The token page opens with <b>repo</b> and <b>read:user</b> already selected. Generate the token,
            copy it, then press Paste.
          </small>
        </div>
      `;
    }

    if (panel === 'setup') {
      return html`
        <div style=${styleMap(wrapper)}>
          <small style=${styleMap(githubHintStyle)}>
            Sign-in uses GitHub's device flow, which needs a one-time OAuth app: open
            <a href="https://github.com/settings/applications/new" target="_blank" rel="noreferrer" style="color:#73b9a2">github.com/settings/applications/new</a>,
            tick <b>Enable Device Flow</b>, then paste the Client ID here. No client secret is needed.
          </small>
          <div style=${styleMap(githubRowStyle)}>
            <input
              type="text"
              .value=${this.githubClientId}
              placeholder="OAuth App Client ID"
              autocomplete="off"
              spellcheck="false"
              aria-label="GitHub OAuth app client id"
              @input=${event => {
                this.githubClientId = event.target.value;
              }}
              @keydown=${event => {
                if (event.key === 'Enter') this.saveGithubClient();
              }}
              style=${styleMap(githubInputStyle)}
            />
            <button class="selection-pill" @click=${() => this.saveGithubClient()} ?disabled=${Boolean(this.busy)}>
              ${this.busy === 'github-client' ? 'Saving…' : 'Save'}
            </button>
            <button
              class="selection-pill"
              @click=${() => {
                this.githubPanel = 'menu';
                this.requestUpdate();
              }}
            >Back</button>
          </div>
        </div>
      `;
    }

    return html`
      <div style=${styleMap(wrapper)}>
        <div style=${styleMap(githubRowStyle)}>
          <button
            class="selection-pill"
            @click=${() => {
              if (canDeviceSignIn) {
                this.signInGithub();
              } else {
                this.githubPanel = 'setup';
                this.requestUpdate();
              }
            }}
            ?disabled=${Boolean(this.busy)}
          >${this.busy === 'github-sign-in'
            ? 'Opening…'
            : autoCreate
              ? 'Create GitHub credential'
              : signIn.appReady
                ? 'Sign in with GitHub'
                : 'Set up sign-in'}</button>
          <button
            class="selection-pill"
            @click=${() => {
              this.githubPanel = 'token';
              this.requestUpdate();
            }}
            ?disabled=${Boolean(this.busy)}
          >Use a token</button>
          <button class="selection-pill" @click=${() => this.closeGithubPanel()}>Cancel</button>
        </div>
        <small style=${styleMap(githubHintStyle)}>
          ${autoCreate
            ? 'Creates an OAuth app owned by your GitHub account, then authorizes a non-expiring token for this device. Sign in to github.com in Browser first.'
            : signIn.appReady
              ? 'Authorizes a non-expiring token for this device using the saved GitHub OAuth app client id.'
              : isStaticMode()
                ? "Sign-in uses GitHub's device flow, which needs a one-time OAuth app client id. A personal access token works without any app setup."
                : 'A personal access token works without any GitHub app setup: create one, then paste it here.'}
        </small>
      </div>
    `;
  }

  sourcesFor(provider) {
    return (this.data?.sources ?? []).filter(source => source.provider === provider.id);
  }

  renderItemMix() {
    const all = this.data?.providers ?? [];
    const rows = all
      .filter(provider => provider.id !== 'wikipedia' && (provider.count ?? 0) > 0)
      .map(provider => ({
        id: provider.id,
        label: provider.label,
        count: provider.count ?? 0,
        color: providerColors[provider.id] ?? '#8994a2',
      }))
      .sort((a, b) => b.count - a.count);
    const reference = all.find(provider => provider.id === 'wikipedia' && (provider.count ?? 0) > 0);
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    const radius = 37;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;

    return html`
      <div class="setting-card" style=${styleMap({ padding: '14px', 'margin-bottom': '14px' })}>
        ${total === 0
          ? html`<p class="local-note" style=${styleMap({ margin: 0 })}>
              Nothing indexed yet. Connect an account to start filling the library.
            </p>`
          : html`
              <div style=${styleMap({ display: 'flex', gap: '16px', 'align-items': 'center' })}>
                <div style=${styleMap({ position: 'relative', width: '98px', height: '98px', 'flex-shrink': 0 })}>
                  <svg viewBox="0 0 100 100" width="98" height="98" role="img" aria-label="Personal items by service">
                    <circle cx="50" cy="50" r=${radius} fill="none" stroke="#ffffff0d" stroke-width="13"></circle>
                    ${rows.map(row => {
                      const length = (row.count / total) * circumference;
                      const draw = Math.max(0, length - 2.5);
                      const segment = html`
                        <circle
                          cx="50"
                          cy="50"
                          r=${radius}
                          fill="none"
                          stroke=${row.color}
                          stroke-width="13"
                          stroke-dasharray=${`${draw} ${circumference - draw}`}
                          stroke-dashoffset=${-offset}
                          transform="rotate(-90 50 50)"
                          stroke-linecap="butt"
                        ><title>${`${row.label}: ${formatCount(row.count)}`}</title></circle>
                      `;
                      offset += length;
                      return segment;
                    })}
                  </svg>
                  <div
                    style=${styleMap({
                      position: 'absolute',
                      inset: 0,
                      display: 'flex',
                      'flex-direction': 'column',
                      'align-items': 'center',
                      'justify-content': 'center',
                      'pointer-events': 'none',
                    })}
                  >
                    <b style=${styleMap({ 'font-size': '17px', 'font-weight': 650, 'letter-spacing': '-.02em' })}>
                      ${compactCount(total)}
                    </b>
                    <small
                      style=${styleMap({
                        color: '#8d9a96',
                        'font-size': '9px',
                        'text-transform': 'uppercase',
                        'letter-spacing': '.1em',
                      })}
                    >items</small>
                  </div>
                </div>

                <div style=${styleMap({ flex: 1, 'min-width': 0, display: 'flex', 'flex-direction': 'column', gap: '7px' })}>
                  ${rows.map(
                    row => html`
                      <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '8px', 'min-width': 0 })}>
                        <span
                          style=${styleMap({
                            width: '7px',
                            height: '7px',
                            'border-radius': '2px',
                            background: row.color,
                            'flex-shrink': 0,
                          })}
                        ></span>
                        <span
                          style=${styleMap({
                            flex: 1,
                            'min-width': 0,
                            'font-size': '11.5px',
                            color: '#c6d0cc',
                            overflow: 'hidden',
                            'text-overflow': 'ellipsis',
                            'white-space': 'nowrap',
                          })}
                        >${row.label}</span>
                        <span style=${styleMap({ 'font-size': '10.5px', color: '#8d9a96', 'flex-shrink': 0 })}>
                          ${compactCount(row.count)}
                        </span>
                        <span
                          style=${styleMap({
                            'font-size': '10px',
                            color: '#5f6b67',
                            width: '34px',
                            'text-align': 'right',
                            'flex-shrink': 0,
                          })}
                        >${((row.count / total) * 100).toFixed(1)}%</span>
                      </div>
                    `,
                  )}
                </div>
              </div>

              ${reference
                ? html`
                    <div
                      style=${styleMap({
                        display: 'flex',
                        'align-items': 'center',
                        gap: '8px',
                        'margin-top': '12px',
                        'padding-top': '10px',
                        'border-top': '1px solid #ffffff0d',
                      })}
                    >
                      ${providerLogo('wikipedia', 14)}
                      <span style=${styleMap({ 'font-size': '11px', color: '#a8b4b0' })}>Reference corpus</span>
                      <span style=${styleMap({ 'margin-left': 'auto', 'font-size': '10.5px', color: '#8d9a96' })}>
                        ${compactCount(reference.count)} articles
                      </span>
                    </div>
                  `
                : nothing}
            `}
      </div>
    `;
  }

  render() {
    const data = this.data;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: 'Accounts',
          subtitle: data
            ? `${data.summary.connected}/${data.summary.providers} accounts · ${data.summary.active}/${data.summary.sources} pipelines on`
            : 'Connections & ingestion',
          onBack: () => this.onBack?.(),
          action: html`<button
            class="selection-pill"
            @click=${() => this.load()}
            ?disabled=${this.loading || Boolean(this.busy)}
            aria-label="Refresh"
          >${this.loading ? icon('loader-2', 14, { className: 'animate-spin' }) : icon('refresh-cw', 14)}</button>`,
        })}

        <div class="app-scroll" style=${styleMap({ padding: '0 16px' })}>
          ${this.loading && !data
            ? renderLoading()
            : data
              ? html`
                  ${noticeBlock(this.notice)}

                  <div class="section-label">LIBRARY MIX</div>
                  ${this.renderItemMix()}

                  <div class="section-label">CONNECTED ACCOUNTS</div>
                  ${data.providers.map(provider => {
                    const color = providerColors[provider.id] ?? '#8994a2';
                    return html`
                      <div class="setting-card" style=${styleMap({ padding: '0 14px' })}>
                        <div class="setting-line" style=${styleMap({ gap: '12px', 'min-height': '64px' })}>
                          <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '12px', 'min-width': 0 })}>
                            <span
                              style=${styleMap({
                                display: 'grid',
                                'place-items': 'center',
                                width: '40px',
                                height: '40px',
                                'border-radius': '13px',
                                background: `${color}1f`,
                                border: `1px solid ${color}33`,
                                'flex-shrink': 0,
                              })}
                            >
                              ${hasProviderLogo(provider.id) ? providerLogo(provider.id, 22) : icon('cloud', 19)}
                            </span>
                            <span style=${styleMap({ 'min-width': 0 })}>
                              <b style=${styleMap({ display: 'block', 'font-size': '14px' })}>${provider.label}</b>
                              <small
                                style=${styleMap({
                                  display: 'block',
                                  color: '#8d9a96',
                                  'font-size': '11.5px',
                                  'white-space': 'nowrap',
                                  overflow: 'hidden',
                                  'text-overflow': 'ellipsis',
                                })}
                              >${provider.identity || provider.detail}</small>
                            </span>
                          </div>
                          ${statusBadge(provider.status)}
                        </div>
                        <div style=${styleMap({ display: 'flex', gap: '7px', 'flex-wrap': 'wrap', 'padding-bottom': '12px' })}>
                          ${this.providerActions(provider)}
                          ${provider.count > 0
                            ? html`<span class="local-note" style=${styleMap({ margin: 0, 'align-self': 'center' })}>
                                ${formatCount(provider.count)} items
                              </span>`
                            : nothing}
                        </div>
                        ${provider.lastError && provider.status !== 'connected'
                          ? html`<p style=${styleMap({ margin: '0 0 12px', color: '#c98b8f', 'font-size': '11px', 'line-height': 1.45 })}>
                              ${provider.lastError}
                            </p>`
                          : nothing}
                      </div>
                    `;
                  })}

                  <div class="section-label" style=${styleMap({ 'margin-top': '18px' })}>INGESTION</div>
                  ${data.providers
                    .filter(provider => this.sourcesFor(provider).length)
                    .map(provider => {
                      const list = this.sourcesFor(provider);
                      const maxCount = Math.max(1, ...list.map(source => source.count ?? 0));
                      const totalCount = list.reduce((sum, source) => sum + (source.count ?? 0), 0);
                      const color = providerColors[provider.id] ?? '#8994a2';
                      return html`
                        <div style=${styleMap({ 'margin-bottom': '16px' })}>
                          <div
                            style=${styleMap({
                              display: 'flex',
                              'align-items': 'center',
                              gap: '7px',
                              color: '#8d9a96',
                              'font-size': '10.5px',
                              'letter-spacing': '.09em',
                              'text-transform': 'uppercase',
                              padding: '0 2px 8px',
                            })}
                          >
                            ${hasProviderLogo(provider.id) ? providerLogo(provider.id, 13) : nothing}
                            ${provider.label}
                            <span
                              style=${styleMap({
                                'margin-left': 'auto',
                                color: '#5f6b67',
                                'letter-spacing': 0,
                                'text-transform': 'none',
                                'font-size': '10px',
                              })}
                            >${compactCount(totalCount)} items</span>
                          </div>
                          <div class="setting-card" style=${styleMap({ padding: '0 14px', 'margin-bottom': 0 })}>
                            ${list.map(source => {
                              const share = Math.max(0, Math.min(100, ((source.count ?? 0) / maxCount) * 100));
                              return html`
                                <div
                                  class="setting-line"
                                  style=${styleMap({ gap: '12px', 'align-items': 'flex-start', padding: '10px 0' })}
                                >
                                  <div style=${styleMap({ 'min-width': 0, flex: 1 })}>
                                    <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' })}>
                                      <b style=${styleMap({ 'font-size': '13.5px', 'font-weight': 550 })}>${source.label}</b>
                                      ${statusBadge(source.status)}
                                    </div>
                                    <small
                                      style=${styleMap({
                                        display: 'block',
                                        color: '#7f8c88',
                                        'font-size': '11px',
                                        'margin-top': '3px',
                                        'line-height': 1.4,
                                      })}
                                    >
                                      ${source.status === 'error' && source.lastError
                                        ? source.lastError
                                        : source.status === 'running'
                                          ? `Started ${relative(source.lastRunAt) ?? 'just now'}`
                                          : source.lastSuccessAt
                                            ? `Synced ${relative(source.lastSuccessAt)}${source.note && source.note !== 'Synced' ? ` · ${source.note}` : ''}`
                                            : source.note || 'No sync recorded yet'}
                                    </small>
                                    ${source.localCount != null
                                      ? html`<small
                                          style=${styleMap({
                                            display: 'block',
                                            color: '#5f6b67',
                                            'font-size': '10px',
                                            'margin-top': '2px',
                                          })}
                                        >${formatCount(source.localCount)} stored on this device</small>`
                                      : nothing}
                                    <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '8px', 'margin-top': '7px' })}>
                                      <div
                                        style=${styleMap({
                                          flex: 1,
                                          height: '4px',
                                          'border-radius': '999px',
                                          background: '#ffffff0f',
                                          overflow: 'hidden',
                                        })}
                                        title=${`${formatCount(source.count)} of ${formatCount(maxCount)} in ${provider.label}`}
                                      >
                                        <div
                                          style=${styleMap({
                                            width: `${share}%`,
                                            height: '100%',
                                            'border-radius': '999px',
                                            background: source.enabled ? color : '#4a5254',
                                            opacity: source.status === 'running' ? 0.65 : 1,
                                            transition: 'width .45s cubic-bezier(.16,1,.3,1)',
                                          })}
                                        ></div>
                                      </div>
                                      <span
                                        style=${styleMap({
                                          color: '#5f6b67',
                                          'font-size': '9.5px',
                                          'flex-shrink': 0,
                                          width: '42px',
                                          'text-align': 'right',
                                        })}
                                      >${compactCount(source.count)}</span>
                                    </div>
                                  </div>
                                  <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-shrink': 0 })}>
                                    ${source.runnable
                                      ? html`<button
                                          class="selection-pill"
                                          title="Run now"
                                          @click=${() => this.run(source)}
                                          ?disabled=${Boolean(this.busy) || source.status === 'running'}
                                          style=${styleMap({ padding: '7px 9px' })}
                                        >
                                          ${this.busy === `run-${source.id}` || source.status === 'running'
                                            ? icon('loader-2', 13, { className: 'animate-spin' })
                                            : icon('play', 13)}
                                        </button>`
                                      : nothing}
                                    <button
                                      class=${`toggle ${source.enabled ? 'on' : ''}`}
                                      aria-label=${`${source.enabled ? 'Pause' : 'Enable'} ${source.label}`}
                                      aria-pressed=${source.enabled}
                                      @click=${() => this.toggle(source)}
                                      ?disabled=${Boolean(this.busy)}
                                    ><i></i></button>
                                  </div>
                                </div>
                              `;
                            })}
                          </div>
                        </div>
                      `;
                    })}

                  <div
                    style=${styleMap({
                      display: 'flex',
                      gap: '8px',
                      'align-items': 'center',
                      color: '#5f6b67',
                      'font-size': '10.5px',
                      'line-height': 1.5,
                      padding: '2px 2px 8px',
                    })}
                  >
                    ${icon('shield-check', 13)}
                    Credentials stay in ${isStaticMode() ? 'IndexedDB' : 'the local MongoDB vault'}.${isStaticMode() ? '' : ' The browser never talks to MongoDB.'}
                  </div>
                  <p class="local-note" style=${styleMap({ display: 'flex', gap: '5px', 'align-items': 'center' })}>
                    ${icon('external-link', 11)}
                    ${isStaticMode()
                      ? 'Runs execute in IndexedDB-backed browser workers. Open Services to manage workers and logs.'
                      : 'Runners keep working when this screen is closed.'}
                  </p>
                `
              : html`<p class="local-note">The ingestion service is unavailable.</p>`}
        </div>
      </div>
    `;
  }
}

define('orbit-app-accounts', AccountsApp);
