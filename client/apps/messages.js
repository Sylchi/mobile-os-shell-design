import { OrbitElement, html, nothing, define, ref } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getInboxPage, getThread, sendThreadMessage } from '../lib/data-client.js';
import { channelLabel, dayLabel, fullDate, initials, shortTime } from '../lib/format.js';
import { renderAvatar, renderEmpty, renderHeader, renderLoading } from './shared.js';
import { DataView, renderDataStatus, renderToolbar } from './data-view.js';
import { infiniteScroll } from './paged.js';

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

export class MessagesApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = new DataView({
    key: 'messages',
    pageSize: 80,
    sorts: SORTS,
    filters: FILTERS,
    views: ['list'],
    defaultSort: 'recent',
    defaultFilter: 'all',
    defaultView: 'list',
    searchWait: 200,
    fetch: ({ q, sort, filter, cursor, limit }) =>
      getInboxPage({ q, sort, unread: filter === 'unread', cursor, limit }),
  });

  selected = null;
  thread = null;
  loadingThread = false;
  loadingOlder = false;
  draft = '';
  sending = false;
  error = '';

  onConnected() {
    this.subscribeStore(this.data.view);
    this.onCleanup(this.data.subscribe(() => this.requestUpdate()));
    this.data.start();
  }

  onDisconnected() {
    this.data.stop();
  }

  scrollThreadToBottom() {
    window.requestAnimationFrame(() => {
      if (this.threadScroll) this.threadScroll.scrollTop = this.threadScroll.scrollHeight;
    });
  }

  async openThread(id) {
    this.selected = id;
    this.thread = null;
    this.loadingThread = true;
    this.requestUpdate();
    try {
      this.thread = await getThread(id, { limit: 160 });
      this.scrollThreadToBottom();
    } catch {
      this.thread = { id, name: 'Conversation', messages: [], hasMore: false };
    }
    this.loadingThread = false;
    this.requestUpdate();
  }

  closeThread() {
    this.selected = null;
    this.thread = null;
    this.data.refresh();
    this.requestUpdate();
  }

  async loadOlder() {
    const current = this.thread;
    if (!current?.hasMore || !current?.nextCursor || this.loadingOlder || !this.selected) return;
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
      // Keep the current page if the older fetch fails.
    }
    this.loadingOlder = false;
    this.requestUpdate();
  }

  onThreadScroll(event) {
    if (event.currentTarget.scrollTop < 180) void this.loadOlder();
  }

  async send(event) {
    event.preventDefault();
    const text = this.draft.trim();
    if (!text || !this.selected || this.sending) return;
    this.sending = true;
    this.requestUpdate();
    try {
      await sendThreadMessage(this.selected, {
        text,
        name: this.thread?.name ?? '',
        channel: this.thread?.channel ?? '',
      });
      this.draft = '';
      this.thread = await getThread(this.selected, { limit: 160 });
      this.scrollThreadToBottom();
      this.data.refresh();
    } catch {
      this.error = 'The local outbox could not be written.';
    }
    this.sending = false;
    this.requestUpdate();
  }

  render() {
    const thread = this.thread;
    const messages = thread?.messages ?? [];
    const visible = this.data.items;
    return html`
      <div class="app-page messages-page">
        ${renderHeader({
          title: thread?.name ?? 'Messages',
          subtitle: thread
            ? `${channelLabel(thread.channel)} · unified by contact`
            : `${this.data.total.toLocaleString()} conversations · searchable`,
          onBack: this.selected ? () => this.closeThread() : () => this.onBack?.(),
        })}
        ${this.selected
          ? html`
              <div class="app-scroll" ${ref(element => {
                this.threadScroll = element;
              })} @scroll=${event => this.onThreadScroll(event)}>
                ${this.loadingThread && !thread
                  ? renderLoading()
                  : html`
                      <div class="message-thread">
                        ${this.loadingOlder ? html`<div class="thread-loading">Loading older messages…</div>` : nothing}
                        ${!this.loadingOlder && thread?.hasMore
                          ? html`<button class="thread-load-more" @click=${() => this.loadOlder()}>Load older messages</button>`
                          : nothing}
                        <div class="thread-day">${messages.length ? dayLabel(messages[0]?.at) : 'NO MESSAGES'}</div>
                        ${renderAvatar({
                          src: thread?.avatar,
                          initials: initials(thread?.name),
                          index: 0,
                          className: 'thread-avatar',
                        })}
                        <strong class="thread-name">${thread?.name}</strong>
                        <small class="thread-phone">
                          ${thread?.channel === 'email' ? thread?.email : channelLabel(thread?.channel)}
                        </small>
                        ${messages.map(
                          message => html`
                            <div class=${`thread-bubble ${message.outgoing ? 'outgoing' : 'incoming'}`}>
                              ${message.subject
                                ? html`<b class="block text-[12px] opacity-80">${message.subject}</b>`
                                : nothing}
                              <span class="whitespace-pre-wrap">${message.text}</span>
                              <small class="mt-1 block text-[10px] opacity-60">
                                ${message.channel === 'email' ? 'Email · ' : message.channel === 'chat' ? 'Messenger · ' : ''}
                                ${message.name !== 'You' ? `${message.name} · ` : ''}
                                ${fullDate(message.at)}
                                ${message.local ? ' · local outbox' : ''}
                              </small>
                            </div>
                          `,
                        )}
                        ${!messages.length
                          ? renderEmpty({
                              title: 'No messages in this thread',
                              text: 'The local index has no messages for it yet.',
                            })
                          : nothing}
                      </div>
                    `}
              </div>
              <form class="message-composer" @submit=${event => this.send(event)}>
                <button type="button" aria-label="Add attachment">${icon('message-circle', 19)}</button>
                <input
                  aria-label="Message"
                  placeholder=${`Message ${thread?.name ?? ''} · stored locally`}
                  .value=${this.draft}
                  @input=${event => {
                    this.draft = event.target.value;
                    this.requestUpdate();
                  }}
                />
                <button type="submit" class="send-message" aria-label="Send message" ?disabled=${!this.draft.trim() || this.sending}>
                  ${icon('send', 17)}
                </button>
              </form>
            `
          : html`
              ${renderToolbar(this.data, {
                label: 'Search Messages',
                placeholder: 'Search every person and message',
                countLabel: 'conversations',
              })}
              <div class="app-scroll messages-list" @scroll=${infiniteScroll(this.data)}>
                ${this.data.loading && !visible.length
                  ? renderLoading()
                  : this.data.error
                    ? renderEmpty({
                        title: 'MongoDB unavailable',
                        text: 'Messages are unavailable while MongoDB is offline.',
                      })
                    : visible.length
                      ? visible.map(
                          (item, index) => html`
                            <button
                              class=${`conversation-row ${item.unread ? 'conversation-unread' : ''}`}
                              @click=${() => this.openThread(item.id)}
                            >
                              ${renderAvatar({ src: item.avatar, initials: item.initials ?? initials(item.name), index })}
                              <span class="conversation-copy">
                                <span class="conversation-top">
                                  <b>${item.name}</b>
                                  <small>${item.displayTime || shortTime(item.at)}</small>
                                </span>
                                <span class="conversation-preview">${item.preview}</span>
                                <span class="conversation-channel">
                                  ${channelLabel(item.channel)}${item.unread ? ' · unread' : ''}
                                </span>
                              </span>
                              ${icon('chevron-right', 16)}
                            </button>
                          `,
                        )
                      : renderEmpty({
                          title: 'No conversations',
                          text: 'Messages from email and Messenger will appear together here.',
                        })}
                ${this.error ? html`<p class="local-note">${this.error}</p>` : nothing}
                ${renderDataStatus(this.data, 'conversations')}
              </div>
            `}
      </div>
    `;
  }
}

define('orbit-app-messages', MessagesApp);
