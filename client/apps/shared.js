import { html, nothing } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { isStaticMode } from '../lib/runtime.js';

/** Presentational fragments shared by every app. No state, no lifecycle. */

export function renderHeader({ title, subtitle, onBack, action, onMore }) {
  return html`
    <div class="app-header flex items-center gap-3 px-5 pb-4 pt-2">
      <button
        aria-label="Back"
        class="back-button"
        @click=${() => (onBack ? onBack() : undefined)}
      >${icon('chevron-left', 23)}</button>
      <div class="min-w-0 flex-1">
        <h1 class="truncate text-[24px] font-semibold tracking-tight">${title}</h1>
        ${subtitle ? html`<p class="mt-0.5 truncate text-[12px] text-white/45">${subtitle}</p>` : nothing}
      </div>
      ${action ?? nothing}
      ${onMore
        ? html`<button class="round-action" aria-label="More options" @click=${onMore}>${icon('sliders-horizontal', 18)}</button>`
        : nothing}
    </div>
  `;
}

export function renderSearchField({ label = 'Search', value = '', onInput, placeholder = 'Search' }) {
  return html`
    <label class="search-field mx-5 mb-4 flex items-center gap-2.5 rounded-xl px-3.5">
      ${icon('search', 17, { className: 'text-white/40' })}
      <input
        aria-label=${label}
        .value=${value}
        @input=${event => onInput?.(event.target.value)}
        placeholder=${placeholder}
      />
    </label>
  `;
}

export function renderEmpty({ title = 'Nothing here yet', text = 'Try a different search.' } = {}) {
  return html`
    <div class="empty-state">
      ${icon('search')}
      <b>${title}</b>
      <small>${text}</small>
    </div>
  `;
}

export function renderLoading() {
  return html`
    <div class="empty-state">
      ${icon('loader-2', 24, { className: 'animate-spin' })}
      <b>Reading local data</b>
      <small>${isStaticMode() ? 'Browser storage · this device' : 'MongoDB · this device'}</small>
    </div>
  `;
}

export function renderAvatar({ src, initials, index = 0, className = '' } = {}) {
  return html`
    <span class=${`avatar avatar-${index % 5}${className ? ` ${className}` : ''}`} aria-hidden="true">
      ${src ? html`<img src=${src} alt="" loading="lazy" />` : initials}
    </span>
  `;
}

export function renderDetailLine(content) {
  return html`<div class="detail-line">${content}</div>`;
}
