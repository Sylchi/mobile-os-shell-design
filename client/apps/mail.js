import { OrbitElement, html, nothing, define, ref } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getInboxPage, getThread, sendThreadMessage } from '../lib/data-client.js';
import { fullDate, initials, shortTime } from '../lib/format.js';
import { renderEmpty, renderHeader, renderLoading } from './shared.js';
import { DataView, renderDataStatus, renderToolbar } from './data-view.js';
import { infiniteScroll } from './paged.js';
import { isStaticMode } from '../lib/runtime.js';

const SORTS = [
  { value: 'recent', label: 'Most recent' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
];

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
];

export class MailApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = new DataView({
    key: 'mail',
    pageSize: 80,
    sorts: SORTS,
    filters: FILTERS,
    views: ['list'],
    defaultSort: 'recent',
    defaultFilter: 'all',
    defaultView: 'list',
    searchWait: 200,
    fetch: ({ q, sort, filter, cursor, limit }) =>
      getInboxPage({ channel: 'email', q, sort, unread: filter === 'unread', cursor, limit }),
  });

  selected = null;
  thread = null;
  loadingThread = false;
  loadingOlder = false;
  draft = '';
  sending = false;

  onConnected() {
    this.subscribeStore(this.data.view);
    this.onCleanup(this.data.subscribe(() => this.requestUpdate()));
    this.data.start();
  }

  onDisconnected() {
    this.data.stop();
  }

  async open(id) {
    this.selected = id;
    this.thread = null;
    this.loadingThread = true;
    this.requestUpdate();
    try {
      this.thread = await getThread(id, { limit: 160 });
      window.requestAnimationFrame(() => {
        if (this.threadScroll) this.threadScroll.scrollTop = this.threadScroll.scrollHeight;
      });
    } catch {
      this.thread = { id, name: id, messages: [], hasMore: false };
    }
    this.loadingThread = false;
    this.requestUpdate();
  }

  close() {
    this.selected = null;
    this.thread = null;
    this.data.refresh();
    this.requestUpdate();
  }

  async loadOlder() {
    const current = this.thread;
    if (!current?.hasMore || !current?.nextCursor || this.loadingOlder) return;
    this.loadingOlder = true;
    const element = this.threadScroll;
    const previousHeight = element?.scrollHeight ?? 0;
    const previousTop = element?.scrollTop ?? 0;
    this.requestUpdate();
    try {
      const older = await getThread(this.selected, { limit: 160, cursor: current.nextCursor });
      const seen = new Set((current.messages ?? []).map(message => message.id));
      this.thread = {
        ...current,
        ...older,
        messages: [...(older?.messages ?? []).filter(message => !seen.has(message.id)), ...(current.messages ?? [])],
      };
      window.requestAnimationFrame(() => {
        if (!element) return;
        element.scrollTop = element.scrollHeight - previousHeight + previousTop;
      });
    } catch {
      // Keep the current page on failure.
    }
    this.loadingOlder = false;
    this.requestUpdate();
  }

  async send(event) {
    event.preventDefault();
    if (!this.draft.trim() || !this.selected) return;
    this.sending = true;
    this.requestUpdate();
    try {
      await sendThreadMessage(this.selected, {
        text: this.draft,
        name: this.thread?.name ?? '',
        channel: 'email',
      });
      this.draft = '';
      this.thread = await getThread(this.selected, { limit: 160 });
      window.requestAnimationFrame(() => {
        if (this.threadScroll) this.threadScroll.scrollTop = this.threadScroll.scrollHeight;
      });
      this.data.refresh();
    } catch {
      // Keep the draft visible if the outbox write fails.
    }
    this.sending = false;
    this.requestUpdate();
  }

  render() {
    const thread = this.thread;
    const visible = this.data.items;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: thread?.name ?? 'Mail',
          subtitle: thread ? 'Email thread · local index' : `${this.data.total.toLocaleString()} senders · searchable`,
          onBack: this.selected ? () => this.close() : () => this.onBack?.(),
        })}
        ${this.selected
          ? html`
              <div class="app-scroll" ${ref(element => {
                this.threadScroll = element;
              })} @scroll=${event => {
                if (event.currentTarget.scrollTop < 180) void this.loadOlder();
              }}>
                ${this.loadingThread && !thread
                  ? renderLoading()
                  : html`
                      ${this.loadingOlder ? html`<p class="infinite-status">Loading older mail…</p>` : nothing}
                      ${!this.loadingOlder && thread?.hasMore
                        ? html`<button class="thread-load-more" @click=${() => this.loadOlder()}>Load older mail</button>`
                        : nothing}
                      ${(thread?.messages ?? []).map(
                        message => html`
                          <div class="mail-detail">
                            <span class="mail-meta">
                              <b>${message.outgoing ? 'You' : message.name}</b>
                              <small>${fullDate(message.at)}</small>
                            </span>
                            <strong>${message.subject || message.name}</strong>
                            <div class="message-paper whitespace-pre-wrap">
                              ${message.text || 'No cached body for this message.'}
                            </div>
                          </div>
                        `,
                      )}
                    `}
                <form class="message-composer" @submit=${event => this.send(event)}>
                  <input
                    aria-label="Reply"
                    placeholder="Reply · stored in local outbox"
                    .value=${this.draft}
                    @input=${event => {
                      this.draft = event.target.value;
                      this.requestUpdate();
                    }}
                  />
                  <button type="submit" class="send-message" ?disabled=${!this.draft.trim() || this.sending}>
                    ${icon('send', 17)}
                  </button>
                </form>
              </div>
            `
          : html`
              ${renderToolbar(this.data, {
                label: 'Search Mail',
                placeholder: 'Search every sender, subject and message',
                countLabel: 'senders',
              })}
              <div class="app-scroll" @scroll=${infiniteScroll(this.data)}>
                ${this.data.loading && !visible.length
                  ? renderLoading()
                  : visible.length
                    ? visible.map(
                        (item, index) => html`
                          <button class=${`mail-row ${item.unread ? 'unread' : ''}`} @click=${() => this.open(item.id)}>
                            <span class=${`avatar avatar-${index % 5}`}>${item.initials ?? initials(item.name)}</span>
                            <span class="flex-1 text-left">
                              <span class="mail-meta">
                                <b>${item.name}</b>
                                <small>${item.displayTime || shortTime(item.at)}</small>
                              </span>
                              <strong>${item.preview}</strong>
                              <small class="mail-preview">${item.email}</small>
                            </span>
                            ${item.unread ? html`<span class="mail-dot" />` : nothing}
                          </button>
                        `,
                      )
                    : renderEmpty({ title: 'No email', text: `Gmail messages indexed in ${isStaticMode() ? 'the browser database' : 'MongoDB'} will appear here.` })}
                ${renderDataStatus(this.data, 'senders')}
              </div>
            `}
      </div>
    `;
  }
}

define('orbit-app-mail', MailApp);
