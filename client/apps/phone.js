import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getContacts } from '../lib/data-client.js';
import { phoneFavorites, phoneRecentCalls } from '../stores/settings.js';
import { renderAvatar, renderEmpty, renderHeader, renderLoading, renderSearchField } from './shared.js';

const TABS = ['Favorites', 'Recent', 'Contacts', 'Keypad'];
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
const KEY_LETTERS = ['', 'ABC', 'DEF', 'GHI', 'JKL', 'MNO', 'PQRS', 'TUV', 'WXYZ', '', '+', ''];

function callTime(value) {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export class PhoneApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  tab = 'Recent';
  query = '';
  contacts = [];
  loading = true;
  dial = '';
  selected = null;
  notice = null;
  noticeTimer = null;

  onConnected() {
    this.subscribeStore(phoneFavorites);
    this.subscribeStore(phoneRecentCalls);
    this.loadContacts();
    this.onCleanup(() => {
      if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    });
  }

  async loadContacts() {
    this.loading = true;
    this.requestUpdate();
    try {
      this.contacts = await getContacts({ limit: 400 });
    } catch {
      this.contacts = [];
    }
    this.loading = false;
    this.requestUpdate();
  }

  get matchingContacts() {
    const needle = this.query.trim().toLowerCase();
    return this.contacts.filter(contact => {
      if (!needle) return true;
      return `${contact.name} ${contact.phones.join(' ')} ${contact.emails.join(' ')}`.toLowerCase().includes(needle);
    });
  }

  get contactsByName() {
    return new Map(this.contacts.map(contact => [contact.name, contact]));
  }

  get favoriteContacts() {
    return phoneFavorites
      .get()
      .map(id => this.contacts.find(contact => contact.id === id))
      .filter(Boolean);
  }

  isFavorite(id) {
    return phoneFavorites.get().includes(id);
  }

  toggleFavorite(id) {
    const current = phoneFavorites.get();
    phoneFavorites.set(current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  }

  call(name, detail) {
    const label = name || 'Unknown number';
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: label,
      detail: detail || 'Mobile',
      at: new Date().toISOString(),
    };
    phoneRecentCalls.set([entry, ...phoneRecentCalls.get()].slice(0, 30));
    this.notice = `Calling ${label} · simulated call`;
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      this.notice = null;
      this.noticeTimer = null;
      this.requestUpdate();
    }, 3200);
    this.requestUpdate();
  }

  select(contact) {
    this.selected = contact;
    this.requestUpdate();
  }

  contactRow(contact, index) {
    return html`
      <button class="person-row" @click=${() => this.select(contact)}>
        ${renderAvatar({ src: contact.avatar, initials: contact.initials, index })}
        <span class="flex-1 text-left">
          <b>${contact.name}</b>
          <small>${contact.detail}</small>
        </span>
        <span
          class="text-emerald-300"
          role="button"
          tabindex="0"
          aria-label=${`Call ${contact.name}`}
          @click=${event => {
            event.stopPropagation();
            this.call(contact.name, contact.detail);
          }}
          @keydown=${event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              this.call(contact.name, contact.detail);
            }
          }}
        >${icon('phone', 18)}</span>
      </button>
    `;
  }

  render() {
    const selected = this.selected;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: selected?.name ?? 'Phone',
          subtitle: selected ? 'Local contact' : `${this.contacts.length} contacts · MongoDB`,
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
                    phone => html`<button class="contact-action" @click=${() => this.call(selected.name, phone)}>
                      ${icon('phone', 16)} ${phone}
                    </button>`,
                  )}
                  ${(selected.emails ?? []).map(
                    email => html`<a class="contact-action" href=${`mailto:${email}`}>
                      ${icon('mail', 16)} ${email}
                    </a>`,
                  )}
                  <button class="contact-action" @click=${() => this.toggleFavorite(selected.id)}>
                    ${icon('star', 16, { className: this.isFavorite(selected.id) ? 'star-filled' : '' })}
                    ${this.isFavorite(selected.id) ? 'Remove from favorites' : 'Add to favorites'}
                  </button>
                  ${!(selected.phones ?? []).length && !(selected.emails ?? []).length
                    ? html`<div class="detail-line">No phone number or email is stored for this contact.</div>`
                    : nothing}
                </div>
              </div>
            `
          : html`
              <div class="app-tabs">
                ${TABS.map(
                  label => html`<button class=${this.tab === label ? 'active' : ''} @click=${() => {
                    this.tab = label;
                    this.requestUpdate();
                  }}>${label}</button>`,
                )}
              </div>
              ${this.tab === 'Contacts'
                ? renderSearchField({
                    label: 'Search Phone contacts',
                    value: this.query,
                    onInput: value => {
                      this.query = value;
                      this.requestUpdate();
                    },
                    placeholder: 'Search names, numbers, email',
                  })
                : nothing}
              ${this.tab === 'Keypad'
                ? html`
                    <div class="dialer">
                      <div class="dial-number" aria-live="polite">
                        ${this.dial || html`<span class="text-white/20">Enter number</span>`}
                      </div>
                      <div class="keypad">
                        ${KEYS.map(
                          (number, index) => html`
                            <button @click=${() => {
                              this.dial += number;
                              this.requestUpdate();
                            }}>
                              <span>${number}</span>
                              <small>${KEY_LETTERS[index]}</small>
                            </button>
                          `,
                        )}
                      </div>
                      <div class="flex items-center justify-center gap-6">
                        <button class="call-button" aria-label="Place call" @click=${() => this.call(this.dial, 'Dialled number')}>
                          ${icon('phone', 24)}
                        </button>
                        <button class="round-action" aria-label="Delete last digit" @click=${() => {
                          this.dial = this.dial.slice(0, -1);
                          this.requestUpdate();
                        }}>${icon('x', 19)}</button>
                      </div>
                    </div>
                  `
                : html`
                    <div class="app-scroll">
                      ${this.loading && this.tab === 'Contacts'
                        ? renderLoading()
                        : this.tab === 'Favorites'
                          ? this.favoriteContacts.length
                            ? this.favoriteContacts.map((contact, index) => this.contactRow(contact, index))
                            : renderEmpty({
                                title: 'No favorites yet',
                                text: 'Open a contact and add it to favorites to see it here.',
                              })
                          : this.tab === 'Recent'
                            ? phoneRecentCalls.get().length
                              ? phoneRecentCalls.get().map((entry, index) => {
                                  const contact = this.contactsByName.get(entry.name);
                                  return html`
                                    <button class="person-row" @click=${() =>
                                      contact ? this.select(contact) : this.call(entry.name, entry.detail)}>
                                      ${renderAvatar({
                                        src: contact?.avatar,
                                        initials:
                                          contact?.initials ??
                                          entry.name
                                            .split(' ')
                                            .map(part => part[0])
                                            .join('')
                                            .slice(0, 2),
                                        index,
                                      })}
                                      <span class="flex-1 text-left">
                                        <b>${entry.name}</b>
                                        <small>${entry.detail} · ${callTime(entry.at)}</small>
                                      </span>
                                      ${icon('phone', 18, { className: 'text-emerald-300' })}
                                    </button>
                                  `;
                                })
                              : renderEmpty({
                                  title: 'No recent calls',
                                  text: 'Calls you place from this device are saved here.',
                                })
                            : this.matchingContacts.length
                              ? this.matchingContacts.map((contact, index) => this.contactRow(contact, index))
                              : renderEmpty({ title: 'No contacts found', text: 'Try another name or number.' })}
                    </div>
                  `}
              <button class="floating-add" aria-label="Open keypad" @click=${() => {
                this.tab = 'Keypad';
                this.requestUpdate();
              }}>${icon('plus', 22)}</button>
            `}
        ${this.notice ? html`<div class="toast-note">${this.notice}</div>` : nothing}
      </div>
    `;
  }
}

define('orbit-app-phone', PhoneApp);
