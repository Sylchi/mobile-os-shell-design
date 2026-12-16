import { html, nothing } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { mongoAtom } from '../lib/store.js';
import { connectBus } from '../lib/bus-client.js';
import { debounce } from './paged.js';
import { PagedList } from './paged.js';
import { renderSearchField } from './shared.js';

/**
 * Which change-stream collections each data view listens to. `google_items`
 * changes carry the service name, so a Gmail sync does not refresh Photos.
 */
const LIVE_COLLECTIONS = {
  photos: { collections: ['google_items'], services: ['photos'] },
  files: { collections: ['google_items'], services: ['drive'] },
  contacts: { collections: ['google_items'], services: ['contacts'] },
  vault: { collections: ['secrets'] },
  messages: { collections: ['google_items', 'facebook_messages', 'facebook_threads', 'os_outbox', 'entities', 'entity_messages'], services: ['gmail'] },
  mail: { collections: ['google_items'], services: ['gmail'] },
};

/**
 * Search, sort, filter and display-mode state on top of the paged cache.
 * Every change produces a new paged key, so the first page is fetched with the
 * server-side search/sort/filter while later pages use cursors.
 */
export class DataView {
  constructor(options) {
    const {
      key,
      pageSize = 120,
      fetch,
      sorts = [],
      filters = [],
      views = ['list'],
      defaultSort,
      defaultFilter,
      defaultView,
      searchWait = 180,
    } = options;

    this.key = key;
    this.sorts = sorts;
    this.filters = filters;
    this.views = views;
    this.fetch = fetch;
    this.fallbackSort = defaultSort ?? sorts[0]?.value ?? '';
    this.fallbackFilter = defaultFilter ?? filters[0]?.value ?? '';
    this.query = '';
    this.sort = this.fallbackSort;
    this.filter = this.fallbackFilter;
    this.view = mongoAtom(`ui.data.${key}.view`, defaultView ?? views[0] ?? 'list');
    this.list = new PagedList({ pageSize });
    this.setQuery = debounce(value => {
      this.query = value;
      this.load();
      this.notify();
    }, searchWait);
    this.stopBus = null;
  }

  get items() {
    return this.list.items;
  }

  get total() {
    return this.list.total;
  }

  get loading() {
    return this.list.loading;
  }

  get loadingMore() {
    return this.list.loadingMore;
  }

  get error() {
    return this.list.error;
  }

  get hasMore() {
    return this.list.hasMore;
  }

  get stale() {
    return this.list.stale;
  }

  get viewMode() {
    return this.view.get();
  }

  get dirty() {
    return Boolean(this.query.trim()) || this.sort !== this.fallbackSort || this.filter !== this.fallbackFilter;
  }

  notify() {
    for (const listener of this.listeners ?? []) listener();
  }

  subscribe(listener) {
    this.listeners ??= new Set();
    this.listeners.add(listener);
    const offList = this.list.subscribe(listener);
    const offView = this.view.listen(listener);
    return () => {
      this.listeners.delete(listener);
      offList();
      offView();
    };
  }

  load() {
    const q = this.query;
    const s = this.sort;
    const f = this.filter;
    this.list.reset(`${this.key}:${s}:${f}:${q.trim().toLowerCase()}`, (cursor, limit) =>
      this.fetch({ q, sort: s, filter: f, cursor, limit }),
    );
  }

  setSort(value) {
    if (value === this.sort) return;
    this.sort = value;
    this.load();
    this.notify();
  }

  setFilter(value) {
    if (value === this.filter) return;
    this.filter = value;
    this.load();
    this.notify();
  }

  setView(value) {
    this.view.set(value);
  }

  reset() {
    this.query = '';
    this.sort = this.fallbackSort;
    this.filter = this.fallbackFilter;
    this.load();
    this.notify();
  }

  refresh() {
    this.list.refresh();
  }

  more() {
    return this.list.more();
  }

  start() {
    this.load();
    const live = LIVE_COLLECTIONS[this.key];
    if (!live) return;
    const refreshSoon = debounce(() => this.list.refresh(), 350);
    this.stopBus = connectBus({
      onData: change => {
        if (!change || !live.collections.includes(change.collection)) return;
        if (
          change.collection === 'google_items' &&
          change.service &&
          live.services &&
          !live.services.includes(change.service)
        ) {
          return;
        }
        refreshSoon();
      },
    });
  }

  stop() {
    this.stopBus?.();
    this.stopBus = null;
  }
}

/** Search + filter chips + sort select + list/grid toggle. */
export function renderToolbar(data, { label, placeholder, countLabel = 'results' } = {}) {
  const showFilters = data.filters.length > 1;
  const showSort = data.sorts.length > 1;
  const showViews = data.views.length > 1;

  return html`
    <div class="data-toolbar">
      ${renderSearchField({ label, value: data.query, onInput: value => data.setQuery(value), placeholder })}
      ${showFilters || showSort || showViews
        ? html`
            <div class="data-toolbar-controls">
              ${showFilters
                ? html`
                    <div class="data-filter-chips" role="tablist" aria-label="Filter results">
                      ${data.filters.map(
                        option => html`
                          <button
                            role="tab"
                            aria-selected=${data.filter === option.value}
                            class=${data.filter === option.value ? 'active' : ''}
                            @click=${() => data.setFilter(option.value)}
                          >${option.label}</button>
                        `,
                      )}
                    </div>
                  `
                : nothing}
              <div class="data-toolbar-row">
                ${showSort
                  ? html`
                      <label class="data-sort">
                        ${icon('arrow-up-down', 13)}
                        <select aria-label="Sort results" @change=${event => data.setSort(event.currentTarget.value)}>
                          ${data.sorts.map(
                            option => html`<option value=${option.value} ?selected=${data.sort === option.value}>${option.label}</option>`,
                          )}
                        </select>
                      </label>
                    `
                  : nothing}
                <span class="data-count" aria-live="polite">
                  ${data.total.toLocaleString()} ${countLabel}
                </span>
                ${showViews
                  ? html`
                      <div class="data-view-toggle" role="group" aria-label="Display mode">
                        ${data.views.map(
                          mode => html`
                            <button
                              aria-label=${mode === 'grid' ? 'Grid view' : 'List view'}
                              aria-pressed=${data.viewMode === mode}
                              class=${data.viewMode === mode ? 'active' : ''}
                              @click=${() => data.setView(mode)}
                            >${icon(mode === 'grid' ? 'layout-grid' : 'list', 15)}</button>
                          `,
                        )}
                      </div>
                    `
                  : nothing}
              </div>
            </div>
          `
        : nothing}
    </div>
  `;
}

/** Shared "n of total loaded" footer for every paged data view. */
export function renderDataStatus(data, noun = 'items') {
  const prefix = data.stale ? 'Offline copy · ' : '';
  const text = data.loadingMore
    ? `Loading more ${noun}…`
    : data.hasMore
      ? `${data.items.length.toLocaleString()} of ${data.total.toLocaleString()} loaded · keep scrolling`
      : data.items.length
        ? `All ${data.total.toLocaleString()} matching ${noun} loaded`
        : '';
  return html`<div class="infinite-status ${data.stale ? 'stale' : ''}" aria-live="polite">${prefix}${text}</div>`;
}
