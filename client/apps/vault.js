import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getVaultPage, revealSecret } from '../lib/data-client.js';
import { renderEmpty, renderHeader, renderLoading } from './shared.js';
import { DataView, renderDataStatus, renderToolbar } from './data-view.js';
import { infiniteScroll } from './paged.js';
import { isStaticMode } from '../lib/runtime.js';

const SORTS = [
  { value: 'recent', label: 'Recently updated' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'domain', label: 'Domain A–Z' },
  { value: 'domain-desc', label: 'Domain Z–A' },
];

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'password', label: 'Passwords' },
  { value: 'token', label: 'Tokens' },
  { value: 'cookies', label: 'Cookies' },
  { value: 'other', label: 'Other' },
];

export class VaultApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = new DataView({
    key: 'vault',
    pageSize: 200,
    sorts: SORTS,
    filters: FILTERS,
    views: ['list'],
    defaultSort: 'recent',
    defaultFilter: 'all',
    defaultView: 'list',
    fetch: ({ q, sort, filter, cursor, limit }) => getVaultPage({ q, sort, filter, cursor, limit }),
  });

  revealed = null;
  copied = false;

  onConnected() {
    this.subscribeStore(this.data.view);
    this.onCleanup(this.data.subscribe(() => this.requestUpdate()));
    this.data.start();
  }

  onDisconnected() {
    this.data.stop();
  }

  async reveal(secret) {
    this.copied = false;
    try {
      this.revealed = await revealSecret(secret.id);
    } catch {
      this.revealed = null;
    }
    this.requestUpdate();
  }

  async copy() {
    if (!this.revealed?.value) return;
    try {
      await navigator.clipboard.writeText(this.revealed.value);
      this.copied = true;
      window.setTimeout(() => {
        this.copied = false;
        this.requestUpdate();
      }, 1400);
    } catch {
      this.copied = false;
    }
    this.requestUpdate();
  }

  render() {
    const revealed = this.revealed;
    const visible = this.data.items;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: revealed?.domain ?? 'Vault',
          subtitle: revealed
            ? `${revealed?.type ?? ''} · revealed from ${isStaticMode() ? 'browser storage' : 'MongoDB'}`
            : `${this.data.total.toLocaleString()} secrets · values stay hidden`,
          onBack: revealed
            ? () => {
                this.revealed = null;
                this.requestUpdate();
              }
            : () => this.onBack?.(),
        })}
        ${revealed
          ? html`
              <div class="app-scroll">
                <div class="detail-panel secret-panel">
                  <button class="detail-close" @click=${() => {
                    this.revealed = null;
                    this.requestUpdate();
                  }}>${icon('x')}</button>
                  <span class="row-icon">${icon('shield', 22)}</span>
                  <h2>${revealed.domain}</h2>
                  <p>${revealed.type}${revealed.username ? ` · ${revealed.username}` : ''}</p>
                  <code class="secret-value">${revealed.value}</code>
                  <button class="accent-button" @click=${() => this.copy()}>
                    ${this.copied ? icon('check', 16) : icon('copy', 16)} ${this.copied ? 'Copied' : 'Copy value'}
                  </button>
                  <p class="local-note">
                    ${isStaticMode()
                      ? 'This value was read from local browser storage and is not cached by the UI.'
                      : 'This value was read from the local Mongo database and is not cached by the UI.'}
                  </p>
                </div>
              </div>
            `
          : html`
              ${renderToolbar(this.data, {
                label: 'Search Vault',
                placeholder: 'Search every domain, type or username',
                countLabel: 'secrets',
              })}
              <div class="app-scroll" @scroll=${infiniteScroll(this.data)}>
                ${this.data.loading && !visible.length
                  ? renderLoading()
                  : visible.length
                    ? visible.map(
                        (secret, index) => html`
                          <button class="person-row" @click=${() => this.reveal(secret)}>
                            <span class=${`avatar avatar-${index % 5}`}>${icon('shield', 17)}</span>
                            <span class="flex-1 text-left">
                              <b>${secret.domain}</b>
                              <small>${secret.type}${secret.username ? ` · ${secret.username}` : ''}</small>
                            </span>
                            ${icon('chevron-right', 17, { className: 'text-white/35' })}
                          </button>
                        `,
                      )
                    : renderEmpty({ title: 'No secrets found', text: 'Try another domain, type or filter.' })}
                ${renderDataStatus(this.data, 'secrets')}
              </div>
            `}
      </div>
    `;
  }
}

define('orbit-app-vault', VaultApp);
