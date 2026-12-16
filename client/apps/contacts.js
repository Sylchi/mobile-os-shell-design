import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getContactsPage } from '../lib/data-client.js';
import { initials } from '../lib/format.js';
import { renderAvatar, renderEmpty, renderHeader, renderLoading } from './shared.js';
import { DataView, renderDataStatus, renderToolbar } from './data-view.js';
import { infiniteScroll } from './paged.js';

const SORTS = [
  { value: 'name', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
];

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'phone', label: 'With phone' },
  { value: 'email', label: 'With email' },
  { value: 'address', label: 'With address' },
];

export class ContactsApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = new DataView({
    key: 'contacts',
    pageSize: 200,
    sorts: SORTS,
    filters: FILTERS,
    views: ['list', 'grid'],
    defaultSort: 'name',
    defaultFilter: 'all',
    defaultView: 'list',
    fetch: ({ q, sort, filter, cursor, limit }) => getContactsPage({ q, sort, filter, cursor, limit }),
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

  render() {
    const selected = this.selected;
    const visible = this.data.items;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: selected?.name ?? 'Contacts',
          subtitle: selected ? 'Local contact' : `${this.data.total.toLocaleString()} people · indexed`,
          onBack: selected ? () => this.select(null) : () => this.onBack?.(),
        })}
        ${selected
          ? html`
              <div class="app-scroll">
                <div class="detail-panel">
                  <button class="detail-close" @click=${() => this.select(null)}>${icon('x')}</button>
                  ${renderAvatar({
                    src: selected.avatar,
                    initials: selected.initials,
                    index: 2,
                    className: 'detail-avatar',
                  })}
                  <h2>${selected.name}</h2>
                  <p>${selected.detail}</p>
                  ${(selected.phones ?? []).map(
                    phone => html`<a class="contact-action" href=${`tel:${phone}`}>${icon('phone')}${phone}</a>`,
                  )}
                  ${(selected.emails ?? []).map(
                    email => html`<a class="contact-action" href=${`mailto:${email}`}>${icon('mail')}${email}</a>`,
                  )}
                  ${(selected.addresses ?? []).map(
                    address => html`<div class="detail-line">${icon('map-pin', 15)} ${address}</div>`,
                  )}
                  ${(selected.birthdays ?? []).map(
                    birthday => html`<div class="detail-line">${icon('calendar-days', 15)} ${birthday}</div>`,
                  )}
                  ${(selected.urls ?? []).map(
                    url => html`<a class="detail-line" href=${url} target="_blank" rel="noreferrer">${icon('link-2', 15)} ${url}</a>`,
                  )}
                  ${!(selected.phones ?? []).length && !(selected.emails ?? []).length && !(selected.addresses ?? []).length
                    ? html`<div class="detail-line">No phone number or email is stored for this contact.</div>`
                    : nothing}
                </div>
              </div>
            `
          : html`
              ${renderToolbar(this.data, {
                label: 'Search Contacts',
                placeholder: 'Search every name, number and email',
                countLabel: 'people',
              })}
              <div class="app-scroll" @scroll=${infiniteScroll(this.data)}>
                ${this.data.loading && !visible.length
                  ? renderLoading()
                  : visible.length
                    ? this.data.viewMode === 'grid'
                      ? html`
                          <div class="person-grid">
                            ${visible.map(
                              (contact, index) => html`
                                <button class="person-card" @click=${() => this.select(contact)}>
                                  ${renderAvatar({
                                    src: contact.avatar,
                                    initials: contact.initials ?? initials(contact.name),
                                    index,
                                  })}
                                  <b class="truncate">${contact.name}</b>
                                  <small class="truncate">${contact.detail}</small>
                                </button>
                              `,
                            )}
                          </div>
                        `
                      : visible.map(
                          (contact, index) => html`
                            <button class="person-row" @click=${() => this.select(contact)}>
                              ${renderAvatar({
                                src: contact.avatar,
                                initials: contact.initials ?? initials(contact.name),
                                index,
                              })}
                              <span class="flex-1 text-left">
                                <b>${contact.name}</b>
                                <small>${contact.detail}</small>
                              </span>
                              ${icon('chevron-right', 17, { className: 'text-white/35' })}
                            </button>
                          `,
                        )
                    : renderEmpty({ title: 'No contacts found', text: 'Try another name, number or filter.' })}
                ${renderDataStatus(this.data, 'contacts')}
              </div>
            `}
      </div>
    `;
  }

  select(contact) {
    this.selected = contact;
    this.requestUpdate();
  }
}

define('orbit-app-contacts', ContactsApp);
