import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import {
  formatIdbRecord,
  idbRecordKey,
  listIdbDatabases,
  readIdbRecords,
} from '../lib/idb-explorer.js';

/**
 * Settings → Storage → IndexedDB explorer.
 *
 * Lists both browser-owned databases, their object stores and record counts,
 * then opens a store read-only with searchable JSON records. It uses its own
 * IndexedDB connections, so it works in static mode and alongside the Node
 * bridge's local mirror.
 */
export class IdbExplorer extends OrbitElement {
  databases = [];
  loading = false;
  error = '';
  selectedDatabase = 'browser';
  selectedStore = '';
  records = null;
  expandedKey = '';
  query = '';
  notice = '';

  onConnected() {
    void this.refresh();
  }

  async refresh() {
    if (this.loading) return;
    this.loading = true;
    this.error = '';
    this.notice = '';
    this.requestUpdate();
    try {
      const databases = await listIdbDatabases();
      this.databases = databases;
      const current = databases.find(item => item.id === this.selectedDatabase) || databases[0];
      if (current) {
        this.selectedDatabase = current.id;
        const store = current.stores.find(item => item.name === this.selectedStore) || current.stores[0];
        this.selectedStore = store?.name || '';
      }
      if (this.selectedStore) {
        await this.loadRecords({ quiet: true });
      } else {
        this.records = null;
      }
    } catch (error) {
      this.error = error?.message || 'Could not read IndexedDB.';
    }
    this.loading = false;
    this.requestUpdate();
  }

  async loadRecords({ quiet = false } = {}) {
    if (!this.selectedDatabase || !this.selectedStore) return;
    if (!quiet) {
      this.loading = true;
      this.error = '';
      this.requestUpdate();
    }
    try {
      this.records = await readIdbRecords(this.selectedDatabase, this.selectedStore);
      this.expandedKey = '';
      this.query = '';
    } catch (error) {
      this.records = null;
      this.error = error?.message || 'Could not read this store.';
    }
    if (!quiet) this.loading = false;
    this.requestUpdate();
  }

  selectDatabase(id) {
    if (this.selectedDatabase === id) return;
    this.selectedDatabase = id;
    const database = this.databases.find(item => item.id === id);
    this.selectedStore = database?.stores?.[0]?.name || '';
    this.records = null;
    this.expandedKey = '';
    this.query = '';
    void this.loadRecords();
  }

  selectStore(name) {
    if (this.selectedStore === name) return;
    this.selectedStore = name;
    this.expandedKey = '';
    this.query = '';
    void this.loadRecords();
  }

  filteredRows() {
    const rows = this.records?.rows ?? [];
    const needle = this.query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(row => {
      const key = idbRecordKey(row, this.records?.keyPath).toLowerCase();
      return key.includes(needle) || formatIdbRecord(row).toLowerCase().includes(needle);
    });
  }

  renderRecords() {
    if (this.loading && !this.records) {
      return html`<p class="security-note">Reading records…</p>`;
    }
    if (!this.records) return nothing;
    const rows = this.filteredRows();
    const keyPath = Array.isArray(this.records.keyPath)
      ? this.records.keyPath.join(' + ')
      : this.records.keyPath || 'inline key';
    return html`
      <div class="idb-records">
        <div class="idb-records-head">
          <span>
            <b>${this.selectedStore}</b>
            <small>${this.records.total} record${this.records.total === 1 ? '' : 's'} · keyPath ${keyPath}${this.records.autoIncrement ? ' · autoIncrement' : ''}</small>
          </span>
          <input
            type="search"
            aria-label="Filter records"
            placeholder="Filter records"
            .value=${this.query}
            @input=${event => {
              this.query = event.target.value;
              this.requestUpdate();
            }}
          />
        </div>
        ${this.records.truncated
          ? html`<p class="security-note">Showing the latest ${this.records.rows.length} of ${this.records.total} records. Filter to narrow the list.</p>`
          : nothing}
        ${rows.length
          ? html`
              <div class="idb-record-list">
                ${rows.map(row => {
                  const key = idbRecordKey(row, this.records.keyPath);
                  const open = this.expandedKey === key;
                  return html`
                    <div class=${`idb-record ${open ? 'open' : ''}`}>
                      <button
                        type="button"
                        class="idb-record-toggle"
                        aria-expanded=${open ? 'true' : 'false'}
                        @click=${() => {
                          this.expandedKey = open ? '' : key;
                          this.requestUpdate();
                        }}
                      >
                        <span class="idb-record-key">${key || '(no key)'}</span>
                        <span class="idb-record-preview">${formatIdbRecord(row, 120)}</span>
                        ${icon(open ? 'chevron-down' : 'chevron-right', 15)}
                      </button>
                      ${open
                        ? html`<pre class="idb-record-json">${formatIdbRecord(row)}</pre>`
                        : nothing}
                    </div>
                  `;
                })}
              </div>
            `
          : html`<p class="security-note">No records match this filter.</p>`}
      </div>
    `;
  }

  render() {
    const selected = this.databases.find(item => item.id === this.selectedDatabase);
    const store = selected?.stores.find(item => item.name === this.selectedStore);
    return html`
      <div class="security-section idb-explorer">
        <div class="security-heading">
          ${icon('database', 14)} IndexedDB explorer
          <button type="button" class="idb-refresh" ?disabled=${this.loading} @click=${() => this.refresh()}>
            ${icon('refresh', 13)} ${this.loading ? 'Reading…' : 'Refresh'}
          </button>
        </div>
        ${this.databases.length
          ? html`
              <div class="security-card">
                <div class="idb-db-tabs" role="tablist" aria-label="IndexedDB databases">
                  ${this.databases.map(
                    database => html`
                      <button
                        type="button"
                        role="tab"
                        aria-selected=${database.id === this.selectedDatabase ? 'true' : 'false'}
                        class=${database.id === this.selectedDatabase ? 'active' : ''}
                        @click=${() => this.selectDatabase(database.id)}
                      >
                        <b>${database.label}</b>
                        <small>${database.available ? `${database.stores.length} stores${database.version ? ` · v${database.version}` : ''}` : 'unavailable'}</small>
                      </button>
                    `,
                  )}
                </div>
                ${selected
                  ? html`
                      <p class="security-note">${selected.detail}${selected.error ? ` · ${selected.error}` : ''}</p>
                      <div class="idb-store-list" role="tablist" aria-label="Object stores">
                        ${selected.stores.map(
                          item => html`
                            <button
                              type="button"
                              role="tab"
                              aria-selected=${item.name === this.selectedStore ? 'true' : 'false'}
                              class=${item.name === this.selectedStore ? 'active' : ''}
                              @click=${() => this.selectStore(item.name)}
                            >
                              <span>${item.name}</span>
                              <small>${item.count}</small>
                            </button>
                          `,
                        )}
                      </div>
                      ${selected.stores.length
                        ? html`${this.renderRecords()}`
                        : html`<p class="security-note">${selected.error || 'No object stores found.'}</p>`}
                    `
                  : nothing}
                ${store && this.records?.truncated
                  ? html`<p class="security-note">Use Refresh after background sync to update counts.</p>`
                  : nothing}
                ${this.error ? html`<p class="security-note code-error">${this.error}</p>` : nothing}
                ${this.notice ? html`<p class="security-note">${this.notice}</p>` : nothing}
              </div>
            `
          : html`<div class="security-card"><p class="security-note">${this.error || 'Reading browser databases…'}</p></div>`}
      </div>
    `;
  }
}

define('orbit-idb-explorer', IdbExplorer);
