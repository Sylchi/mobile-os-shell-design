import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { formatBytes } from '../lib/format.js';
import { flushStateWrites, forgetLocalMirror, localMirror } from '../lib/store.js';
import { localMirrorStats } from '../lib/local-db.js';
import { clearPageCache } from '../lib/read-cache.js';
import { shellCacheStats } from '../lib/offline.js';
import { isStaticMode } from '../lib/runtime.js';

const timeLabel = value => {
  if (!value) return 'never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'never' : date.toLocaleString();
};

const statusLabel = status =>
  ({
    idle: 'Ready',
    syncing: 'Syncing…',
    synced: 'In sync',
    pending: 'Flushing…',
    offline: 'Queued offline',
    error: 'Mirror error',
  })[status] ?? status;

/**
 * Settings → Storage → Local mirror.
 *
 * In Node mode Mongo remains the source of truth and this panel shows the
 * browser copy/outbox; in static mode IndexedDB is the source of truth and the
 * panel shows the local browser copy. It reads only the small `localMirror`
 * atom, so it works while the bridge is down.
 */
export class LocalMirrorPanel extends OrbitElement {
  stats = null;
  shell = null;
  busy = '';
  notice = '';

  onConnected() {
    this.subscribeStore(localMirror);
    this.loadStats();
  }

  async loadStats() {
    const [stats, shell] = await Promise.all([
      localMirrorStats().catch(() => null),
      shellCacheStats().catch(() => null),
    ]);
    this.stats = stats;
    this.shell = shell;
    this.requestUpdate();
  }

  async sync() {
    if (this.busy) return;
    this.busy = 'sync';
    this.notice = '';
    this.requestUpdate();
    try {
      await flushStateWrites();
      this.notice =
        localMirror.get().pending === 0
          ? isStaticMode()
            ? 'Queued writes reached browser storage.'
            : 'Queued writes reached MongoDB.'
          : '';
    } finally {
      this.busy = '';
      await this.loadStats();
      this.requestUpdate();
    }
  }

  async forget() {
    if (this.busy) return;
    const state = localMirror.get();
    if (state.pending > 0) return;
    if (
      !window.confirm(
        isStaticMode()
          ? 'Delete the local mirror cache? The browser database is not affected.'
          : 'Delete the local IndexedDB copy? MongoDB is not affected.',
      )
    )
      return;
    this.busy = 'forget';
    this.notice = '';
    this.requestUpdate();
    try {
      await forgetLocalMirror();
      this.notice = isStaticMode()
        ? 'Local mirror cache removed. The next read reloads from the browser database.'
        : 'Local copy removed. The next read rebuilds it from MongoDB.';
    } finally {
      this.busy = '';
      await this.loadStats();
      this.requestUpdate();
    }
  }

  async clearPages() {
    if (this.busy) return;
    if (
      !window.confirm(
        isStaticMode() ? 'Delete cached pages?' : 'Delete cached pages? MongoDB is not affected.',
      )
    )
      return;
    this.busy = 'pages';
    this.notice = '';
    this.requestUpdate();
    try {
      await clearPageCache();
      this.notice = 'Cached pages removed. New reads will cache again.';
    } finally {
      this.busy = '';
      await this.loadStats();
      this.requestUpdate();
    }
  }

  render() {
    const state = localMirror.get();
    const stats = this.stats;
    const pending = Number(state.pending ?? 0);
    const offline = state.status === 'offline' || state.status === 'error';
    return html`
      <div class="security-section">
        <div class="security-heading">${icon('database', 14)} Local mirror</div>
        <div class="security-card">
          <div class="security-row">
            <span>
              IndexedDB
              <small>hydrate first · write-through outbox</small>
            </span>
            <span class="security-badge ${state.available ? '' : 'off'}">
              ${state.available ? 'available' : 'unavailable'}
            </span>
          </div>
          <div class="security-row">
            <span>
              Sync
              <small>${timeLabel(state.lastSyncAt)}${offline ? ' · retrying' : ''}</small>
            </span>
            <span class="security-badge ${offline || pending > 0 ? 'off' : ''}">
              ${statusLabel(state.status)}
            </span>
          </div>
          <div class="security-row">
            <span>
              Queued writes
              <small>${isStaticMode()
                ? pending === 1
                  ? '1 change waits to flush'
                  : `${pending} changes wait to flush`
                : pending === 1
                  ? '1 change waits for MongoDB'
                  : `${pending} changes wait for MongoDB`}</small>
            </span>
            <span class="security-badge ${pending > 0 ? 'off' : ''}">${pending}</span>
          </div>
          <div class="security-row">
            <span>
              Local data
              <small>
                ${stats
                  ? `${stats.state} cached key${stats.state === 1 ? '' : 's'}${stats.bytes ? ` · ${formatBytes(stats.bytes)}` : ''}`
                  : 'not readable'}
              </small>
            </span>
            <span class="security-badge ${stats?.state ? '' : 'off'}">${stats?.state ?? 0}</span>
          </div>
          ${state.error
            ? html`<p class="security-note code-error">${state.error}</p>`
            : nothing}
          ${this.notice ? html`<p class="security-note">${this.notice}</p>` : nothing}
          <div class="security-actions">
            <button
              class="primary"
              ?disabled=${this.busy === 'sync' || pending === 0 || !state.available}
              @click=${() => this.sync()}
            >${this.busy === 'sync' ? 'Syncing…' : 'Sync now'}</button>
            <button
              ?disabled=${this.busy === 'forget' || pending > 0}
              @click=${() => this.forget()}
            >${this.busy === 'forget' ? 'Removing…' : 'Forget local copy'}</button>
          </div>
        </div>
        <p class="security-note">
          ${isStaticMode()
            ? 'Browser storage is authoritative. Values are read from and written to IndexedDB in this device.'
            : 'MongoDB is authoritative. Values paint from IndexedDB, refresh from Mongo, and edits are queued locally until the bridge accepts them.'}
          Secrets and photos are not mirrored.
        </p>
      </div>
    `;
  }
}

define('orbit-local-mirror', LocalMirrorPanel);
