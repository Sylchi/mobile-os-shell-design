import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getPhotosPage } from '../lib/data-client.js';
import { formatBytes, fullDate } from '../lib/format.js';
import { renderEmpty, renderHeader, renderLoading } from './shared.js';
import { DataView, renderDataStatus, renderToolbar } from './data-view.js';
import { infiniteScroll } from './paged.js';
import { isStaticMode } from '../lib/runtime.js';

const SORTS = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
];

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'photo', label: 'Photos' },
  { value: 'video', label: 'Videos' },
  { value: 'favorites', label: 'Favorites' },
];

const hue = photo => {
  let value = 0;
  for (const char of String(photo?.id ?? photo?.title ?? '')) value = (value * 31 + char.codePointAt(0)) % 360;
  return value;
};

export class PhotosApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = new DataView({
    key: 'photos',
    pageSize: 120,
    sorts: SORTS,
    filters: FILTERS,
    views: ['grid', 'list'],
    defaultSort: 'newest',
    defaultFilter: 'all',
    defaultView: 'grid',
    fetch: ({ q, sort, filter, cursor, limit }) => getPhotosPage({ q, sort, filter, cursor, limit }),
  });

  selected = null;

  onConnected() {
    this.subscribeStore(this.data.view);
    this.onCleanup(this.data.subscribe(() => this.requestUpdate()));
    this.data.start();
  }

  onDisconnected() {
    this.data.stop();
  }

  get loadedLocal() {
    return this.data.items.filter(photo => photo.hasLocal).length;
  }

  get filterLabel() {
    return FILTERS.find(option => option.value === this.data.filter)?.label ?? 'All';
  }

  get sortLabel() {
    return SORTS.find(option => option.value === this.data.sort)?.label ?? 'Newest first';
  }

  step(delta) {
    const list = this.data.items;
    if (!list.length) return;
    const current = list.findIndex(photo => photo.id === this.selected?.id);
    const next = (Math.max(current, 0) + delta + list.length) % list.length;
    this.selected = list[next];
    if (delta > 0 && next === list.length - 1) void this.data.more();
    this.requestUpdate();
  }

  thumbnail(photo) {
    if (photo.type === 'video' && photo.src && !photo.thumb) {
      return html`<video
        class="photo-image"
        src=${`${photo.src}#t=0.1`}
        preload="metadata"
        muted
        playsinline
        aria-label=${photo.title}
      ></video>`;
    }
    if (photo.thumb || photo.src) {
      return html`<img
        class="photo-image"
        src=${photo.thumb ?? photo.src}
        alt=${photo.title}
        loading="lazy"
        decoding="async"
      />`;
    }
    return html`
      <span
        class="photo-image photo-metadata"
        role="img"
        aria-label=${photo.title}
        style=${`--photo-hue:${hue(photo)}`}
      >
        ${icon('image', 20)}
        <small>${photo.width}×${photo.height}</small>
      </span>
    `;
  }

  render() {
    const view = this.data.viewMode;
    const visible = this.data.items;
    const selected = this.selected;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: 'Photos',
          subtitle: `${this.data.total.toLocaleString()} items · ${this.loadedLocal.toLocaleString()} local on screen`,
          onBack: () => this.onBack?.(),
        })}
        ${renderToolbar(this.data, {
          label: 'Search Photos',
          placeholder: 'Search photo names and labels',
          countLabel: 'items',
        })}
        <div class="app-scroll" @scroll=${infiniteScroll(this.data)}>
          <div class="section-label">${this.filterLabel} · ${this.sortLabel}</div>
          ${this.data.loading && !visible.length
            ? renderLoading()
            : visible.length
              ? view === 'grid'
                ? html`
                    <div class="photo-grid">
                      ${visible.map(
                        photo => html`
                          <button class="photo-cell" @click=${() => {
                            this.selected = photo;
                            this.requestUpdate();
                          }}>
                            ${this.thumbnail(photo)}
                            ${photo.type === 'video'
                              ? html`<span class="video-mark">▶ ${Math.round(photo.durationSeconds ?? 0)}s</span>`
                              : nothing}
                            ${photo.favorite ? html`<span class="photo-favorite">♥</span>` : nothing}
                          </button>
                        `,
                      )}
                    </div>
                  `
                : html`
                    <div class="photo-list">
                      ${visible.map(
                        photo => html`
                          <button class="photo-list-row" @click=${() => {
                            this.selected = photo;
                            this.requestUpdate();
                          }}>
                            <span class="photo-list-thumb">${this.thumbnail(photo)}</span>
                            <span class="flex-1 text-left">
                              <b class="block truncate">${photo.title}</b>
                              <small>
                                ${photo.type === 'video' ? 'Video' : 'Photo'} · ${fullDate(photo.capturedAt)} ·
                                ${formatBytes(photo.sizeBytes)}
                              </small>
                            </span>
                            ${photo.favorite ? html`<span class="photo-favorite-inline">♥</span>` : nothing}
                            ${icon('chevron-right', 16, { className: 'text-white/35' })}
                          </button>
                        `,
                      )}
                    </div>
                  `
              : renderEmpty({ title: 'No photos', text: 'No indexed photo matches this view or search.' })}
          ${this.data.error && !visible.length
            ? html`<p class="local-note">
                ${isStaticMode()
                  ? 'The photo index could not be read from browser storage.'
                  : 'The photo index could not be read. MongoDB may still be starting.'}
              </p>`
            : nothing}
          ${renderDataStatus(this.data, 'items')}
        </div>
        ${selected
          ? html`
              <div class="photo-viewer">
                <button class="detail-close" @click=${() => {
                  this.selected = null;
                  this.requestUpdate();
                }}>${icon('x')}</button>
                ${selected.type === 'video' && selected.src
                  ? html`<video class="photo-image" src=${selected.src} poster=${selected.thumb ?? nothing} controls autoplay playsinline></video>`
                  : selected.src || selected.full || selected.thumb
                    ? html`<img class="photo-image" src=${selected.src ?? selected.full ?? selected.thumb} alt=${selected.title} />`
                    : html`
                        <span class="photo-image photo-metadata large" style=${`--photo-hue:${hue(selected)}`}>
                          ${icon('image', 42)}
                          <b>${selected.title}</b>
                          <small>${selected.width}×${selected.height} · ${formatBytes(selected.sizeBytes)}</small>
                        </span>
                      `}
                <div class="viewer-actions">
                  <button @click=${() => this.step(-1)} aria-label="Previous photo">${icon('chevron-left')}</button>
                  <span>${fullDate(selected.capturedAt)}</span>
                  <button @click=${() => this.step(1)} aria-label="Next photo">${icon('chevron-right')}</button>
                  <button @click=${() => {
                    this.selected = null;
                    this.requestUpdate();
                  }} aria-label="Close viewer">${icon('x')}</button>
                </div>
              </div>
            `
          : nothing}
      </div>
    `;
  }
}

define('orbit-app-photos', PhotosApp);
