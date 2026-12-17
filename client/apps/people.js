/**
 * People — the single communication surface: identity card, people and
 * devices, one conversation per person, inline messages and video calls.
 *
 * The old Contacts, Messages, Phone and Doorbell silos all live here now.
 * Entities/directory records come from MongoDB; legacy localStorage contacts
 * are migrated into entities on first load; call signaling lives in reach.js
 * so incoming calls work no matter which app is open.
 */
import { OrbitElement, html, nothing, define, ref } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import {
  createEntity,
  getContactsPage,
  getEntities,
  getEntityByEndpoint,
  getInboxPage,
  getThread,
  markThreadRead,
} from '../lib/data-client.js';
import {
  activeCallSnapshot,
  addEndpoint,
  callEntity,
  createEntityFromCard,
  parseCardInput,
  refreshReach,
  removeEndpoint,
  retryEntityMessage,
  sendEntityMessage,
} from '../lib/reach.js';
import {
  cardLink,
  enable as enableOrbit,
  forgetIdentity,
  hangup,
  loadDoorbell,
  profile,
  refreshCard,
  shortId,
} from '../lib/doorbell.js';
import { pushServiceDirectSend } from '../lib/identity.js';
import { channelLabel, dayLabel, displayTime, fullDate, initials, shortTime } from '../lib/format.js';
import { renderAvatar, renderEmpty, renderHeader, renderLoading, renderSearchField } from './shared.js';

const ENDED = ['failed', 'closed', 'disconnected'];

const KIND_LABELS = {
  person: 'Person',
  device: 'Device',
  server: 'Server',
  agent: 'AI agent',
};

const CAPABILITY_TEXT = {
  yes: 'Ready. Firefox can ring this device even while People is closed.',
  no: 'This browser blocks page-originated push. You can still share your card, but direct sending needs Firefox.',
  unknown: 'Push service not recognised. Sending may be blocked in this browser.',
};

const CALL_STATES = {
  gathering: 'Collecting network routes…',
  ringing: 'Ringing…',
  waiting: 'Push accepted · waiting for the peer to answer',
  connecting: 'Connecting…',
  connected: 'Connected',
  open: 'Connected',
  disconnected: 'Peer disconnected',
  failed: 'Call failed',
  closed: 'Call ended',
};

const kindLabel = kind => KIND_LABELS[kind] ?? 'Contact';

function endpointStatus(endpoint) {
  if (endpoint.lastError) return `Last error: ${endpoint.lastError}`;
  if (endpoint.lastDeliveryAt) return `Delivered ${displayTime(endpoint.lastDeliveryAt)}`;
  if (endpoint.lastPushAt) return `Rung ${displayTime(endpoint.lastPushAt)}`;
  return 'Ready · not used yet';
}

function entityIdOfThread(id) {
  return String(id || '').startsWith('entity:') ? String(id).slice('entity:'.length) : '';
}

function endpointLabel(thread, endpointId) {
  if (!endpointId) return '';
  const endpoint = thread?.entity?.endpoints?.find(item => item.id === endpointId);
  return endpoint?.label ?? '';
}

function deliveryLabel(message, thread) {
  if (!message.orbit) return '';
  const label = endpointLabel(thread, message.endpointId);
  if (!message.outgoing) return label ? `Received via ${label}` : 'Received over Orbit';
  if (message.status === 'delivered') return label ? `Delivered · ${label}` : 'Delivered';
  if (message.status === 'sent') return label ? `Sent · ${label} · awaiting receipt` : 'Sent · awaiting receipt';
  if (message.status === 'failed') return message.error ? `Failed · ${message.error}` : 'Failed · no endpoint accepted it';
  return 'Queued';
}

export class PeopleApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  loading = true;
  loadError = '';
  entities = [];
  contacts = [];
  contactsTotal = 0;
  threads = [];
  search = '';
  loadSeq = 0;

  selected = null;
  thread = null;
  loadingThread = false;
  loadingOlder = false;
  draft = '';
  sending = false;
  threadError = '';

  identityCard = null;
  identityId = '';
  identityName = '';
  capability = 'unknown';
  cardText = '';
  showCard = false;
  detailsOpen = false;
  identityBusy = '';
  identityError = '';
  identityNotice = '';
  confirmReset = false;

  addOpen = false;
  addCard = '';
  addName = '';
  addEmpty = false;
  addBusy = false;
  addError = '';

  endpointInput = '';
  endpointBusy = false;
  endpointError = '';

  call = null;
  callingEntityId = '';
  playbackBlocked = false;
  notice = '';
  noticeError = false;
  noticeTimer = null;

  onConnected() {
    this.on(window, 'orbit-entities', () => void this.loadAll(true));
    this.on(window, 'orbit-reach', event => this.onReach(event.detail));
    this.on(window, 'orbit-call-state', event => this.onCallState(event.detail));
    this.on(window, 'orbit-call', event => this.onCallOpen(event.detail));
    this.on(window, 'orbit-call-media', event => this.onCallMedia(event.detail));
    this.on(window, 'orbit-call-error', event => this.onCallError(event.detail));
    this.onCleanup(() => {
      if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    });
    this.onCleanup(() => {
      const call = this.call;
      this.call = null;
      if (call?.callId && !ENDED.includes(call.state)) hangup(call.callId);
    });
    this.refreshIdentity();
    void loadDoorbell().then(() => {
      this.refreshIdentity();
      this.requestUpdate();
    });
    void this.loadAll().then(() => {
      this.restoreCall();
      void refreshReach().catch(() => {});
    });
  }

  onDisconnected() {}

  /* ------------------------------------------------------------- data */

  async loadAll(quiet = false) {
    const seq = (this.loadSeq += 1);
    if (!quiet) {
      this.loading = true;
      this.requestUpdate();
    }
    try {
      const [entities, contactsPage, inboxPage] = await Promise.all([
        getEntities(),
        getContactsPage({ limit: 1000 }),
        getInboxPage({ limit: 500 }),
      ]);
      if (seq !== this.loadSeq) return;
      this.entities = entities;
      this.contacts = contactsPage.items ?? [];
      this.contactsTotal = Number(contactsPage.total ?? this.contacts.length);
      this.threads = inboxPage.items ?? [];
      this.loadError = '';
      if (this.call?.entityId) {
        const entity = this.entities.find(item => item.id === this.call.entityId);
        if (entity && (this.call.name === 'Call' || !this.call.name)) {
          this.call = { ...this.call, name: entity.name };
        }
      }
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.loadError = String(error?.message || 'Local data is unavailable');
    }
    this.loading = false;
    this.requestUpdate();
  }

  /* ------------------------------------------------------------- router */

  /** Select a person/contact or focus their composer when routed from the omnibar. */
  async applyAction(action) {
    const spec = typeof action === 'string' ? { type: action } : action || {};
    await this.loadAll(true);
    if (spec.threadId) {
      const item = this.otherConversations.find(thread => thread.threadId === String(spec.threadId));
      if (item) {
        this.selectConversation(item);
        await this.updateComplete;
        return true;
      }
    }
    if (spec.entityId) {
      const person = this.people.find(
        item => item.type === 'entity' && item.entityId === String(spec.entityId),
      );
      if (person) {
        this.selectPerson(person);
        await this.updateComplete;
        if (spec.type === 'message' && (person.entity?.endpoints?.length ?? 0) > 0) {
          this.focusComposer();
        }
        return true;
      }
    }
    if (spec.contactId) {
      const person = this.people.find(
        item => item.type === 'contact' && item.contactId === String(spec.contactId),
      );
      if (person) {
        this.selectPerson(person);
        await this.updateComplete;
        return true;
      }
    }
    if (spec.type === 'list') {
      this.clearSelectionState();
      this.requestUpdate();
      return true;
    }
    return false;
  }

  onReach(detail) {
    void this.loadAll(true);
    const entityId = detail?.entityId;
    if (entityId && this.selected?.type === 'entity' && this.selected.entityId === entityId) {
      void this.refreshThread({ toBottom: true });
    }
  }

  get entityMap() {
    return new Map(this.entities.map(entity => [entity.id, entity]));
  }

  get threadByEntity() {
    const map = new Map();
    for (const thread of this.threads) {
      const entityId = entityIdOfThread(thread.id);
      if (entityId) map.set(entityId, thread);
    }
    return map;
  }

  get contactByEntity() {
    const map = new Map();
    for (const contact of this.contacts) {
      if (contact.entityId) map.set(contact.entityId, contact);
    }
    return map;
  }

  get people() {
    const byEntity = this.contactByEntity;
    const threadByEntity = this.threadByEntity;
    const linked = new Set();
    const entities = this.entities.map(entity => {
      const contact =
        this.contacts.find(item => item.id === entity.contactId || item.entityId === entity.id) ??
        byEntity.get(entity.id) ??
        null;
      if (contact) linked.add(contact.id);
      const thread = threadByEntity.get(entity.id) ?? null;
      const endpoints = entity.endpoints ?? [];
      const endpointDetail = `${kindLabel(entity.kind)} · ${endpoints.length ? `${endpoints.length} card${endpoints.length === 1 ? '' : 's'}` : 'No card yet'}`;
      const preview = thread?.preview && thread.preview !== 'No messages yet' ? thread.preview : '';
      return {
        key: `entity:${entity.id}`,
        type: 'entity',
        entityId: entity.id,
        entity,
        contact,
        name: entity.name || contact?.name || 'Unnamed',
        detail: contact?.detail || endpointDetail,
        preview: preview || contact?.detail || endpointDetail,
        at: thread?.at || null,
        time: thread?.displayTime || (thread?.at ? shortTime(thread.at) : ''),
        unread: Boolean(thread?.unread),
        initials: contact?.initials ?? initials(entity.name),
        avatar: contact?.avatar ?? thread?.avatar ?? null,
        search: [
          entity.name,
          kindLabel(entity.kind),
          contact?.detail,
          ...(contact?.phones ?? []),
          ...(contact?.emails ?? []),
          ...(entity.endpoints ?? []).map(endpoint => endpoint.label),
          preview,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
      };
    });
    const directory = this.contacts
      .filter(contact => !linked.has(contact.id) && !contact.entityId)
      .map(contact => ({
        key: `contact:${contact.id}`,
        type: 'contact',
        contactId: contact.id,
        contact,
        name: contact.name || 'Unnamed contact',
        detail: contact.detail || 'Directory contact',
        preview: contact.detail || 'Directory contact',
        at: null,
        time: '',
        unread: false,
        initials: contact.initials ?? initials(contact.name),
        avatar: contact.avatar ?? null,
        search: [
          contact.name,
          contact.detail,
          ...(contact.phones ?? []),
          ...(contact.emails ?? []),
          ...(contact.addresses ?? []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
      }));
    return [...entities, ...directory].sort((a, b) => {
      const atA = a.at ? new Date(a.at).getTime() : 0;
      const atB = b.at ? new Date(b.at).getTime() : 0;
      if (atA || atB) return atB - atA || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });
  }

  get otherConversations() {
    return this.threads
      .filter(thread => !String(thread.id).startsWith('entity:'))
      .map(thread => ({
        key: `thread:${thread.id}`,
        type: 'thread',
        threadId: thread.id,
        name: thread.name || thread.email || 'Conversation',
        detail: channelLabel(thread.channel),
        preview: thread.preview || '',
        at: thread.at || null,
        time: thread.displayTime || displayTime(thread.at) || shortTime(thread.at),
        unread: Boolean(thread.unread),
        initials: thread.initials ?? initials(thread.name),
        avatar: thread.avatar ?? null,
        search: [thread.name, thread.email, thread.preview, channelLabel(thread.channel)]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
      }));
  }

  get query() {
    return this.search.trim().toLowerCase();
  }

  get filteredPeople() {
    const needle = this.query;
    if (!needle) return this.people;
    return this.people.filter(person => person.search.includes(needle));
  }

  get filteredConversations() {
    const needle = this.query;
    if (!needle) return this.otherConversations;
    return this.otherConversations.filter(item => item.search.includes(needle));
  }

  get reachableCount() {
    return this.entities.filter(entity => (entity.endpoints?.length ?? 0) > 0).length;
  }

  get selectedEntity() {
    if (this.selected?.type !== 'entity') return null;
    return this.entities.find(entity => entity.id === this.selected.entityId) ?? null;
  }

  get selectedContact() {
    if (this.selected?.type === 'contact') {
      return this.contacts.find(contact => contact.id === this.selected.contactId) ?? null;
    }
    const entity = this.selectedEntity;
    if (!entity) return null;
    return this.contacts.find(contact => contact.id === entity.contactId || contact.entityId === entity.id) ?? null;
  }

  get selectedThreadSummary() {
    if (this.selected?.type !== 'thread') return null;
    return this.threads.find(thread => thread.id === this.selected.threadId) ?? null;
  }

  get selectionKey() {
    if (!this.selected) return '';
    if (this.selected.type === 'entity') return `entity:${this.selected.entityId}`;
    if (this.selected.type === 'contact') return `contact:${this.selected.contactId}`;
    return `thread:${this.selected.threadId}`;
  }

  /* ------------------------------------------------------- selection/thread */

  resetEndpointForm() {
    this.endpointInput = '';
    this.endpointBusy = false;
    this.endpointError = '';
  }

  selectPerson(person) {
    if (person.type === 'entity') {
      this.selected = { type: 'entity', entityId: person.entityId };
      this.thread = null;
      this.threadError = '';
      this.draft = '';
      this.resetEndpointForm();
      void this.openThread(`entity:${person.entityId}`);
    } else {
      this.selected = { type: 'contact', contactId: person.contactId };
      this.thread = null;
      this.threadError = '';
      this.draft = '';
      this.resetEndpointForm();
      this.requestUpdate();
    }
  }

  selectConversation(item) {
    this.selected = { type: 'thread', threadId: item.threadId };
    this.thread = null;
    this.threadError = '';
    this.draft = '';
    this.resetEndpointForm();
    void this.openThread(item.threadId);
  }

  clearSelectionState() {
    this.selected = null;
    this.thread = null;
    this.draft = '';
    this.threadError = '';
    this.loadingThread = false;
    this.loadingOlder = false;
    this.resetEndpointForm();
  }

  closeSelection() {
    this.clearSelectionState();
    this.requestUpdate();
    void this.loadAll(true);
  }

  scrollThreadToBottom() {
    window.requestAnimationFrame(() => {
      if (this.threadScroll) this.threadScroll.scrollTop = this.threadScroll.scrollHeight;
    });
  }

  async openThread(id) {
    const key = this.selectionKey;
    this.loadingThread = true;
    this.thread = null;
    this.requestUpdate();
    markThreadRead(id).catch(() => {});
    this.threads = this.threads.map(thread =>
      thread.id === id ? { ...thread, unread: false, unreadCount: 0 } : thread,
    );
    try {
      const thread = await getThread(id, { limit: 160 });
      if (this.selectionKey !== key) return;
      this.thread = thread;
      this.scrollThreadToBottom();
    } catch {
      if (this.selectionKey !== key) return;
      this.thread = { id, name: 'Conversation', messages: [], hasMore: false };
    }
    this.loadingThread = false;
    this.requestUpdate();
  }

  async refreshThread({ toBottom = false } = {}) {
    let id = '';
    if (this.selected?.type === 'entity') id = `entity:${this.selected.entityId}`;
    else if (this.selected?.type === 'thread') id = this.selected.threadId;
    if (!id) return;
    const key = this.selectionKey;
    try {
      const thread = await getThread(id, { limit: 160 });
      if (this.selectionKey !== key) return;
      this.thread = thread;
      if (toBottom) this.scrollThreadToBottom();
    } catch {
      // Keep the thread already on screen if a refresh fails.
    }
    this.requestUpdate();
  }

  async loadOlder() {
    const current = this.thread;
    const key = this.selectionKey;
    let id = '';
    if (this.selected?.type === 'entity') id = `entity:${this.selected.entityId}`;
    else if (this.selected?.type === 'thread') id = this.selected.threadId;
    if (!id || !current?.hasMore || !current?.nextCursor || this.loadingOlder) return;
    this.loadingOlder = true;
    const element = this.threadScroll;
    const previousHeight = element?.scrollHeight ?? 0;
    const previousTop = element?.scrollTop ?? 0;
    this.requestUpdate();
    try {
      const older = await getThread(id, { limit: 160, cursor: current.nextCursor });
      if (this.selectionKey !== key) return;
      const seen = new Set((current.messages ?? []).map(message => message.id));
      const merged = {
        ...current,
        ...older,
        messages: [
          ...(older?.messages ?? []).filter(message => !seen.has(message.id)),
          ...(current.messages ?? []),
        ],
      };
      this.thread = merged;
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
    if (!text || this.selected?.type !== 'entity' || this.sending) return;
    const entityId = this.selected.entityId;
    const key = this.selectionKey;
    this.sending = true;
    this.threadError = '';
    this.requestUpdate();
    try {
      const message = await sendEntityMessage(entityId, text);
      if (this.selectionKey === key) {
        this.draft = '';
        await this.refreshThread({ toBottom: true });
        if (message?.status === 'failed') {
          this.threadError = message.error || 'No endpoint accepted the message — it stays queued for retry.';
        }
      } else {
        this.draft = '';
      }
    } catch (error) {
      this.threadError = String(error?.message || error);
    }
    this.sending = false;
    void this.loadAll(true);
    this.requestUpdate();
  }

  async retry(message) {
    if (!message?.orbit || this.sending || this.selected?.type !== 'entity') return;
    const entityId = this.selected.entityId;
    this.sending = true;
    this.threadError = '';
    this.requestUpdate();
    try {
      const updated = await retryEntityMessage(entityId, message.msgId, message.text);
      await this.refreshThread({ toBottom: true });
      if (updated?.status === 'failed') {
        this.threadError = updated.error || 'No endpoint accepted the message yet.';
      }
    } catch (error) {
      this.threadError = String(error?.message || error);
    }
    this.sending = false;
    void this.loadAll(true);
    this.requestUpdate();
  }

  focusComposer() {
    const input = this.querySelector?.('.people-page .message-composer input');
    input?.focus();
  }

  focusEndpointInput() {
    const input = this.querySelector?.('.people-page .orbit-card-input');
    input?.focus();
  }

  /* ----------------------------------------------------------- identity */

  refreshIdentity() {
    const stored = profile();
    this.identityCard = stored.card || null;
    this.identityId = stored.identity?.id || '';
    const storedName = stored.name || '';
    if (!this.identityBusy) this.identityName = storedName || this.identityName || '';
    this.capability = stored.push ? pushServiceDirectSend(stored.push.endpoint) : 'unknown';
    this.cardText = cardLink();
  }

  setIdentityName(value) {
    this.identityName = value;
    this.requestUpdate();
  }

  async enableOrbit() {
    if (this.identityBusy) return;
    this.identityBusy = 'Setting up…';
    this.identityError = '';
    this.identityNotice = '';
    this.requestUpdate();
    try {
      const result = await enableOrbit(this.identityName.trim() || 'Orbit user');
      this.capability = result.capability;
      this.identityBusy = '';
      this.refreshIdentity();
      this.identityNotice = 'Your card is ready. Copy it and give it to someone you trust.';
      void refreshReach().catch(() => {});
    } catch (error) {
      this.identityBusy = '';
      this.identityError = String(error?.message || error);
    }
    this.requestUpdate();
  }

  async saveIdentityName() {
    if (this.identityBusy || !this.identityCard) return;
    this.identityBusy = 'Saving…';
    this.identityError = '';
    this.identityNotice = '';
    this.requestUpdate();
    try {
      await refreshCard(this.identityName.trim() || 'Orbit user');
      this.identityBusy = '';
      this.refreshIdentity();
      this.identityNotice = 'Card updated.';
    } catch (error) {
      this.identityBusy = '';
      this.identityError = String(error?.message || error);
    }
    this.requestUpdate();
  }

  async copyCard() {
    if (!this.cardText) return;
    try {
      await navigator.clipboard.writeText(this.cardText);
      this.identityNotice = 'Card copied to the clipboard.';
      this.identityError = '';
    } catch {
      this.showCard = true;
      this.identityError = 'Clipboard was blocked — select the card text below to copy it.';
    }
    this.requestUpdate();
  }

  async resetIdentity() {
    if (!this.confirmReset) {
      this.confirmReset = true;
      this.requestUpdate();
      return;
    }
    await forgetIdentity();
    this.confirmReset = false;
    this.showCard = false;
    this.detailsOpen = false;
    this.identityNotice = '';
    this.identityError = '';
    this.identityName = '';
    this.refreshIdentity();
    this.notify('Local Orbit card cleared');
    this.requestUpdate();
  }

  /* ------------------------------------------------------- adding people */

  openAddPanel() {
    this.addOpen = !this.addOpen;
    this.addError = '';
    this.requestUpdate();
  }

  async addFromCard() {
    if (this.addBusy) return;
    const raw = this.addCard.trim();
    if (!raw) return;
    this.addBusy = true;
    this.addError = '';
    this.requestUpdate();
    try {
      const card = await parseCardInput(raw);
      if (card.id && card.id === this.identityId) {
        throw new Error('That is your own card — share it with other people instead.');
      }
      const existing = await getEntityByEndpoint(card.id).catch(() => null);
      if (existing) {
        this.addCard = '';
        this.addOpen = false;
        await this.loadAll(true);
        this.selectPerson({ type: 'entity', entityId: existing.id });
        this.notify(`${existing.name} is already in People`);
        this.addBusy = false;
        this.requestUpdate();
        return;
      }
      const { entity } = await createEntityFromCard(raw, {
        name: card.name || 'Contact',
        kind: 'person',
      });
      this.addCard = '';
      this.addOpen = false;
      await this.loadAll(true);
      this.selectPerson({ type: 'entity', entityId: entity.id });
      this.notify(`Added ${entity.name}`);
    } catch (error) {
      this.addError = String(error?.message || error);
    }
    this.addBusy = false;
    this.requestUpdate();
  }

  async createEmptyEntity() {
    if (this.addBusy) return;
    const name = this.addName.trim();
    if (!name) return;
    this.addBusy = true;
    this.addError = '';
    this.requestUpdate();
    try {
      const entity = await createEntity({ name });
      this.addName = '';
      this.addEmpty = false;
      this.addOpen = false;
      await this.loadAll(true);
      this.selectPerson({ type: 'entity', entityId: entity.id });
    } catch (error) {
      this.addError = String(error?.message || error);
    }
    this.addBusy = false;
    this.requestUpdate();
  }

  /* ------------------------------------------------------------- cards */

  async addEndpointForSelection() {
    const input = this.endpointInput.trim();
    if (!input || this.endpointBusy) return;
    this.endpointBusy = true;
    this.endpointError = '';
    this.requestUpdate();
    try {
      if (this.selected?.type === 'entity') {
        await addEndpoint(this.selected.entityId, input);
        this.endpointInput = '';
        await this.loadAll(true);
      } else if (this.selected?.type === 'contact') {
        const contact = this.selectedContact;
        const card = await parseCardInput(input);
        if (card.id && card.id === this.identityId) {
          throw new Error('That is your own card — share it with other people instead.');
        }
        const existing = await getEntityByEndpoint(card.id).catch(() => null);
        if (existing) throw new Error(`That card already belongs to ${existing.name}`);
        const created = await createEntityFromCard(input, {
          name: contact?.name || card.name || 'Contact',
          contactId: contact?.id ?? null,
          kind: 'person',
        });
        this.endpointInput = '';
        await this.loadAll(true);
        this.selectPerson({ type: 'entity', entityId: created.entity.id });
      }
    } catch (error) {
      this.endpointError = String(error?.message || error);
    }
    this.endpointBusy = false;
    this.requestUpdate();
  }

  async removeEndpointForSelection(endpointId) {
    if (this.selected?.type !== 'entity' || this.endpointBusy) return;
    this.endpointBusy = true;
    this.endpointError = '';
    this.requestUpdate();
    try {
      await removeEndpoint(this.selected.entityId, endpointId);
      await this.loadAll(true);
    } catch (error) {
      this.endpointError = String(error?.message || error);
    }
    this.endpointBusy = false;
    this.requestUpdate();
  }

  /* -------------------------------------------------------------- calls */

  notify(message, isError = false) {
    this.notice = message;
    this.noticeError = isError;
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      this.notice = '';
      this.noticeError = false;
      this.noticeTimer = null;
      this.requestUpdate();
    }, 4200);
    this.requestUpdate();
  }

  restoreCall() {
    if (this.call) return;
    const snapshot = activeCallSnapshot();
    if (!snapshot) return;
    this.call = {
      callId: snapshot.callId,
      entityId: snapshot.entityId || '',
      endpointId: snapshot.endpointId || '',
      name: snapshot.name || snapshot.peer || 'Call',
      state: snapshot.state || 'connecting',
      localStream: snapshot.localStream ?? null,
      remoteStream: snapshot.remoteStream ?? null,
      micOn: true,
      cameraOn: true,
      error: snapshot.error || '',
    };
    this.requestUpdate();
  }

  matchesCall(detail) {
    if (!this.call || !detail) return false;
    if (detail.callId && this.call.callId && detail.callId !== this.call.callId) return false;
    if (detail.entityId && this.call.entityId && detail.entityId !== this.call.entityId) return false;
    if (!detail.callId && !detail.entityId) return false;
    return true;
  }

  onCallState(detail) {
    if (!detail) return;
    const replacing =
      this.call && detail.callId && this.call.callId && detail.callId !== this.call.callId;
    if (replacing && ENDED.includes(this.call.state)) {
      this.call = null;
      this.playbackBlocked = false;
    }
    if (!this.call) {
      if (!detail.callId) return;
      // Ignore a late closed/failed event left over from a call we already ended.
      if (ENDED.includes(detail.state)) return;
      this.call = {
        callId: detail.callId,
        entityId: detail.entityId || '',
        endpointId: detail.endpointId || '',
        name: this.entities.find(item => item.id === detail.entityId)?.name || detail.peer || detail.name || 'Call',
        state: detail.state || 'connecting',
        localStream: null,
        remoteStream: null,
        micOn: true,
        cameraOn: true,
        error: '',
      };
      this.playbackBlocked = false;
      this.requestUpdate();
    }
    if (!this.matchesCall(detail)) return;
    this.call = {
      ...this.call,
      callId: detail.callId || this.call.callId,
      endpointId: detail.endpointId || this.call.endpointId,
      entityId: this.call.entityId || detail.entityId || '',
      name: this.call.name || detail.peer || detail.name || 'Call',
      state: detail.state || this.call.state,
    };
    if (detail.state === 'connected' && this.notice.startsWith('Ringing ')) this.notice = '';
    this.requestUpdate();
  }

  onCallOpen(detail) {
    if (!this.matchesCall(detail)) return;
    this.call = {
      ...this.call,
      callId: detail.callId || this.call.callId,
      endpointId: detail.endpointId || this.call.endpointId,
      state: 'connected',
    };
    if (this.notice.startsWith('Ringing ')) this.notice = '';
    this.requestUpdate();
  }

  onCallMedia(detail) {
    if (!this.matchesCall(detail)) return;
    if (!detail.remoteStream) this.playbackBlocked = false;
    this.call = {
      ...this.call,
      callId: detail.callId || this.call.callId,
      endpointId: detail.endpointId || this.call.endpointId,
      localStream: detail.localStream ?? null,
      remoteStream: detail.remoteStream ?? null,
    };
    this.requestUpdate();
  }

  onCallError(detail) {
    if (!detail?.error) return;
    if (this.call && this.matchesCall(detail)) {
      this.call = { ...this.call, error: detail.error };
      this.notify(detail.error, true);
      this.requestUpdate();
    }
  }

  get callHasLocalAudio() {
    return Boolean(
      this.call?.localStream?.getAudioTracks?.().some(track => track.readyState === 'live'),
    );
  }

  get callHasLocalVideo() {
    return Boolean(
      this.call?.localStream?.getVideoTracks?.().some(track => track.readyState === 'live'),
    );
  }

  get callHasRemoteVideo() {
    return Boolean(
      this.call?.remoteStream?.getVideoTracks?.().some(track => track.readyState === 'live'),
    );
  }

  toggleMic() {
    if (!this.call) return;
    const next = this.call.micOn === false;
    for (const track of this.call.localStream?.getAudioTracks?.() ?? []) track.enabled = next;
    this.call = { ...this.call, micOn: next };
    this.requestUpdate();
  }

  toggleCamera() {
    if (!this.call) return;
    const next = this.call.cameraOn === false;
    for (const track of this.call.localStream?.getVideoTracks?.() ?? []) track.enabled = next;
    this.call = { ...this.call, cameraOn: next };
    this.requestUpdate();
  }

  updated(changed) {
    super.updated(changed);
    this.syncVideos();
  }

  syncVideos() {
    const remote = this.querySelector?.('.people-page .call-video.remote');
    if (remote) this.attachStream(remote, this.call?.remoteStream ?? null, { remote: true });
    const local = this.querySelector?.('.people-page .call-video.local');
    if (local) this.attachStream(local, this.call?.localStream ?? null);
  }

  attachStream(video, stream, { remote = false } = {}) {
    if (video.srcObject !== stream) video.srcObject = stream;
    if (!stream) return;
    const attempt = video.play?.();
    if (!remote) return;
    attempt?.catch(() => {
      if (video.muted) return;
      video.muted = true;
      video.play?.().catch(() => {});
      this.playbackBlocked = true;
      this.requestUpdate();
    });
  }

  enableRemoteAudio() {
    if (!this.playbackBlocked) return;
    const video = this.querySelector?.('.people-page .call-video.remote');
    if (!video) return;
    video.muted = false;
    video.play?.().catch(() => {});
    this.playbackBlocked = false;
    this.requestUpdate();
  }

  async startCall(entityId) {
    if (this.callingEntityId) return;
    const entity = this.entities.find(item => item.id === entityId);
    if (!entity) {
      this.notify('Unknown contact', true);
      return;
    }
    if (!entity.endpoints?.length) {
      this.notify(`${entity.name} has no Orbit card yet. Add one to call them.`, true);
      return;
    }
    if (this.call && !ENDED.includes(this.call.state)) {
      this.notify(`Already calling ${this.call.name} — hang up first`, true);
      return;
    }
    this.callingEntityId = entityId;
    this.playbackBlocked = false;
    this.call = {
      callId: '',
      entityId,
      endpointId: '',
      name: entity.name,
      state: 'gathering',
      localStream: null,
      remoteStream: null,
      micOn: true,
      cameraOn: true,
      error: '',
    };
    this.requestUpdate();
    try {
      const result = await callEntity(entityId);
      if (this.call?.entityId === entityId) {
        const stillRinging = this.call.state === 'ringing' || this.call.state === 'gathering';
        this.call = {
          ...this.call,
          callId: result.callId,
          endpointId: result.endpoint?.id ?? this.call.endpointId,
          state:
            this.call.state === 'connected' || this.call.state === 'open'
              ? 'connected'
              : stillRinging
                ? 'waiting'
                : this.call.state,
        };
      }
      this.notify(`Ringing ${entity.name}…`);
    } catch (error) {
      const message = String(error?.message || error);
      if (this.call?.entityId === entityId) {
        this.call = { ...this.call, state: 'failed', error: message };
      }
      this.notify(`Could not call ${entity.name}: ${message}`, true);
    }
    this.callingEntityId = '';
    this.requestUpdate();
  }

  endCall() {
    const call = this.call;
    if (!call) return;
    const ended = ENDED.includes(call.state);
    if (!ended && call.callId) hangup(call.callId);
    this.call = null;
    this.playbackBlocked = false;
    this.requestUpdate();
  }

  /* ------------------------------------------------------------- render */

  renderNotice() {
    if (!this.notice) return nothing;
    return html`<div class=${`toast-note ${this.noticeError ? 'error' : ''}`}>${this.notice}</div>`;
  }

  renderIdentityPanel() {
    if (!this.identityCard) {
      return html`
        <section class="orbit-panel orbit-setup">
          <div class="section-label">THIS DEVICE</div>
          <h2>Set up your Orbit card</h2>
          <p class="orbit-copy">
            One card is your address for messages and video calls. It stays on this device;
            your browser will ask to allow notifications so people can reach you.
          </p>
          <div class="orbit-row">
            <input
              class="orbit-input"
              aria-label="Your name"
              placeholder="Your name"
              .value=${this.identityName}
              @input=${event => this.setIdentityName(event.target.value)}
            />
            <button
              class="orbit-btn primary"
              ?disabled=${Boolean(this.identityBusy)}
              @click=${() => this.enableOrbit()}
            >${this.identityBusy || 'Create my card'}</button>
          </div>
          ${this.identityError ? html`<p class="orbit-error">${this.identityError}</p>` : nothing}
        </section>
      `;
    }
    return html`
      <section class="orbit-panel orbit-you-panel">
        <div class="orbit-you-head">
          ${renderAvatar({ initials: initials(this.identityName || 'You'), index: 3 })}
          <span class="flex-1 min-w-0">
            <b class="truncate">${this.identityName || 'Your card'}</b>
            <small class="truncate">Your Orbit card is ready</small>
          </span>
          <button class="orbit-btn primary" @click=${() => this.copyCard()}>
            ${icon('copy', 15)} Copy card
          </button>
        </div>
        ${this.capability !== 'yes'
          ? html`<p class="orbit-note warn">${CAPABILITY_TEXT[this.capability]}</p>`
          : nothing}
        ${this.identityError ? html`<p class="orbit-error">${this.identityError}</p>` : nothing}
        ${this.identityNotice ? html`<p class="orbit-note good">${this.identityNotice}</p>` : nothing}
        ${this.showCard
          ? html`<textarea
              class="orbit-textarea orbit-card-share"
              readonly
              aria-label="Your Orbit card"
              .value=${this.cardText}
              @focus=${event => event.target.select()}
            ></textarea>`
          : nothing}
        <div class="orbit-row orbit-you-actions">
          <button
            class="orbit-btn"
            @click=${() => {
              this.showCard = !this.showCard;
              this.requestUpdate();
            }}
          >${this.showCard ? 'Hide card' : 'Show card'}</button>
          <button
            class="orbit-btn"
            @click=${() => {
              this.detailsOpen = !this.detailsOpen;
              this.confirmReset = false;
              this.requestUpdate();
            }}
          >${this.detailsOpen ? 'Hide details' : 'Details'}</button>
        </div>
        ${this.detailsOpen
          ? html`
              <div class="orbit-you-details">
                <div class="orbit-row">
                  <input
                    class="orbit-input"
                    aria-label="Your display name"
                    placeholder="Display name"
                    .value=${this.identityName}
                    @input=${event => this.setIdentityName(event.target.value)}
                  />
                  <button
                    class="orbit-btn"
                    ?disabled=${Boolean(this.identityBusy)}
                    @click=${() => this.saveIdentityName()}
                  >${this.identityBusy || 'Save name'}</button>
                </div>
                <div class="orbit-meta">
                  <span>Device card</span><code>${this.identityId ? shortId(this.identityId) : '—'}</code>
                </div>
                <div class="orbit-meta">
                  <span>Direct send</span><code>${this.capability === 'yes' ? 'ready' : this.capability}</code>
                </div>
                <p class="orbit-copy">${CAPABILITY_TEXT[this.capability]}</p>
                <div class="orbit-row">
                  <button class="orbit-btn danger" @click=${() => this.resetIdentity()}>
                    ${this.confirmReset ? 'Tap again to clear' : "Clear this device's card"}
                  </button>
                  ${this.confirmReset
                    ? html`<button
                        class="orbit-btn"
                        @click=${() => {
                          this.confirmReset = false;
                          this.requestUpdate();
                        }}
                      >Cancel</button>`
                    : nothing}
                </div>
              </div>
            `
          : nothing}
      </section>
    `;
  }

  renderAddPanel() {
    if (!this.addOpen) return nothing;
    return html`
      <section class="orbit-panel orbit-add-panel">
        <div class="section-label">ADD SOMEONE</div>
        <p class="orbit-copy">
          Paste the signed card they gave you. Their name comes from the card.
        </p>
        <textarea
          class="orbit-textarea"
          aria-label="Orbit card"
          placeholder="Paste orbit-card:… or card JSON"
          .value=${this.addCard}
          @input=${event => {
            this.addCard = event.target.value;
            this.requestUpdate();
          }}
        ></textarea>
        <div class="orbit-row">
          <button
            class="orbit-btn primary"
            ?disabled=${!this.addCard.trim() || this.addBusy}
            @click=${() => this.addFromCard()}
          >${this.addBusy ? 'Adding…' : 'Add from card'}</button>
          <button
            class="orbit-btn"
            @click=${() => {
              this.addEmpty = !this.addEmpty;
              this.addError = '';
              this.requestUpdate();
            }}
          >${this.addEmpty ? 'Cancel without card' : 'Without a card'}</button>
          <button
            class="orbit-btn"
            @click=${() => {
              this.addOpen = false;
              this.addCard = '';
              this.addName = '';
              this.addEmpty = false;
              this.addError = '';
              this.requestUpdate();
            }}
          >Close</button>
        </div>
        ${this.addEmpty
          ? html`
              <div class="orbit-row orbit-subrow">
                <input
                  class="orbit-input"
                  aria-label="Contact name"
                  placeholder="Name"
                  .value=${this.addName}
                  @input=${event => {
                    this.addName = event.target.value;
                    this.requestUpdate();
                  }}
                />
                <button
                  class="orbit-btn"
                  ?disabled=${!this.addName.trim() || this.addBusy}
                  @click=${() => this.createEmptyEntity()}
                >Create contact</button>
              </div>
            `
          : nothing}
        ${this.addError ? html`<p class="orbit-error">${this.addError}</p>` : nothing}
      </section>
    `;
  }

  renderPersonRow(person, index) {
    return html`
      <button
        class=${`person-row orbit-person-row ${person.unread ? 'orbit-unread' : ''}`}
        @click=${() => this.selectPerson(person)}
      >
        ${renderAvatar({ src: person.avatar, initials: person.initials, index })}
        <span class="flex-1 min-w-0 text-left">
          <b class="truncate">${person.name}</b>
          <small class="truncate">${person.preview || person.detail}</small>
        </span>
        <span class="orbit-row-side">
          ${person.time ? html`<small>${person.time}</small>` : nothing}
          ${person.unread ? html`<i class="orbit-unread-dot" aria-label="Unread"></i>` : nothing}
        </span>
        ${icon('chevron-right', 16, { className: 'text-white/35' })}
      </button>
    `;
  }

  renderConversationRow(item, index) {
    const line = item.preview ? `${item.detail} · ${item.preview}` : item.detail;
    return html`
      <button
        class=${`person-row orbit-person-row ${item.unread ? 'orbit-unread' : ''}`}
        @click=${() => this.selectConversation(item)}
      >
        ${renderAvatar({ src: item.avatar, initials: item.initials, index })}
        <span class="flex-1 min-w-0 text-left">
          <b class="truncate">${item.name}</b>
          <small class="truncate">${line}</small>
        </span>
        <span class="orbit-row-side">
          ${item.time ? html`<small>${item.time}</small>` : nothing}
          ${item.unread ? html`<i class="orbit-unread-dot" aria-label="Unread"></i>` : nothing}
        </span>
        ${icon('chevron-right', 16, { className: 'text-white/35' })}
      </button>
    `;
  }

  renderList() {
    const people = this.filteredPeople;
    const conversations = this.filteredConversations;
    const total = this.people.length;
    return html`
      <div class="app-page people-page">
        ${renderHeader({
          title: 'People',
          subtitle: `${this.reachableCount} reachable · ${total} ${total === 1 ? 'person' : 'people'} · messages & calls`,
          onBack: () => this.onBack?.(),
          action: html`
            <button
              class="round-action"
              aria-label="Add person"
              @click=${() => this.openAddPanel()}
            >${icon('plus', 18)}</button>
          `,
        })}
        ${renderSearchField({
          label: 'Search People',
          value: this.search,
          onInput: value => {
            this.search = value;
            this.requestUpdate();
          },
          placeholder: 'Search people, messages and cards',
        })}
        <div class="app-scroll">
          ${this.renderIdentityPanel()}
          ${this.renderAddPanel()}
          ${this.loading && !this.entities.length && !this.contacts.length ? renderLoading() : nothing}
          ${this.loadError ? html`<p class="orbit-error">${this.loadError}</p>` : nothing}
          ${people.length
            ? html`
                <div class="section-label entity-section-label">PEOPLE <span>${people.length}</span></div>
                ${people.map((person, index) => this.renderPersonRow(person, index))}
              `
            : nothing}
          ${conversations.length
            ? html`
                <div class="section-label entity-section-label">
                  OTHER CONVERSATIONS <span>${conversations.length}</span>
                </div>
                ${conversations.map((item, index) => this.renderConversationRow(item, index))}
              `
            : nothing}
          ${!this.loading && !this.loadError && !people.length && !conversations.length
            ? renderEmpty({
                title: 'No one here yet',
                text: this.search
                  ? 'Try another search.'
                  : 'Copy your card for someone you trust, then paste their card to add them.',
              })
            : nothing}
          ${this.loading && (this.entities.length || this.contacts.length)
            ? html`<div class="infinite-status">Refreshing…</div>`
            : nothing}
        </div>
        ${this.renderNotice()}
      </div>
    `;
  }

  renderMessages() {
    const thread = this.thread;
    const messages = thread?.messages ?? [];
    const entity = this.selectedEntity;
    const endpoints = entity?.endpoints ?? thread?.entity?.endpoints ?? [];
    if (this.loadingThread && !thread) return renderLoading();
    return html`
      <div class="person-messages">
        ${this.loadingOlder ? html`<div class="thread-loading">Loading older messages…</div>` : nothing}
        ${!this.loadingOlder && thread?.hasMore
          ? html`<button class="thread-load-more" @click=${() => this.loadOlder()}>Load older messages</button>`
          : nothing}
        ${entity && messages.length
          ? html`<div class="thread-day">${dayLabel(messages[0]?.at)}</div>`
          : nothing}
        ${messages.map(message => {
          const failed = message.orbit && message.outgoing && message.status === 'failed';
          return html`
            <div
              class=${`thread-bubble ${message.outgoing ? 'outgoing' : 'incoming'} ${failed ? 'failed' : ''}`}
            >
              ${message.subject ? html`<b class="block text-[12px] opacity-80">${message.subject}</b>` : nothing}
              <span class="whitespace-pre-wrap">${message.text}</span>
              <small class="thread-status">
                ${message.orbit
                  ? deliveryLabel(message, thread)
                  : `${channelLabel(message.channel === 'chat' ? 'chat' : message.channel)}${message.name && message.name !== 'You' ? ` · ${message.name}` : ''}`}
                · ${fullDate(message.at)}
              </small>
              ${failed
                ? html`<button class="thread-retry" ?disabled=${this.sending} @click=${() => this.retry(message)}>
                    Retry
                  </button>`
                : nothing}
            </div>
          `;
        })}
        ${!messages.length && !this.loadingThread
          ? renderEmpty({
              title: entity ? 'No messages yet' : 'No messages in this thread',
              text: entity
                ? endpoints.length
                  ? 'Say hello — delivery comes back as a signed receipt.'
                  : 'Add an Orbit card to start messaging.'
                : 'The local index has no messages for it yet.',
            })
          : nothing}
      </div>
    `;
  }

  renderConnectionSection() {
    const entity = this.selectedEntity;
    if (!entity) return nothing;
    const endpoints = entity.endpoints ?? [];
    if (!endpoints.length) {
      return html`
        <div class="orbit-card-form">
          <div class="section-label">ADD THEIR ORBIT CARD</div>
          <p class="orbit-copy">
            Messages and calls stay off until ${entity.name} shares a signed Orbit card with you.
          </p>
          <textarea
            class="orbit-textarea orbit-card-input"
            aria-label="Orbit card for this person"
            placeholder="Paste orbit-card:… or card JSON"
            .value=${this.endpointInput}
            @input=${event => {
              this.endpointInput = event.target.value;
              this.requestUpdate();
            }}
          ></textarea>
          <div class="orbit-row">
            <button
              class="orbit-btn primary"
              ?disabled=${!this.endpointInput.trim() || this.endpointBusy}
              @click=${() => this.addEndpointForSelection()}
            >${this.endpointBusy ? 'Adding…' : 'Add card'}</button>
          </div>
          ${this.endpointError ? html`<p class="orbit-error">${this.endpointError}</p>` : nothing}
        </div>
      `;
    }
    return html`
      <details class="orbit-details">
        <summary>Connection <span>${endpoints.length} card${endpoints.length === 1 ? '' : 's'}</span></summary>
        <div class="orbit-detail-body">
          <div class="endpoint-list">
            ${endpoints.map(
              endpoint => html`
                <div class="endpoint-row">
                  <span
                    class=${`endpoint-dot ${endpoint.lastError ? 'error' : endpoint.lastDeliveryAt ? 'on' : ''}`}
                  >${icon(endpoint.lastError ? 'alert-triangle' : 'radio', 15)}</span>
                  <span class="flex-1 min-w-0">
                    <b class="truncate">${endpoint.label}</b>
                    <small class="truncate">${endpointStatus(endpoint)}</small>
                  </span>
                  <button
                    class="endpoint-remove"
                    aria-label=${`Remove card ${endpoint.label}`}
                    ?disabled=${this.endpointBusy}
                    @click=${() => this.removeEndpointForSelection(endpoint.id)}
                  >${icon('x', 15)}</button>
                </div>
              `,
            )}
          </div>
          <div class="orbit-card-form compact">
            <textarea
              class="orbit-textarea orbit-card-input"
              aria-label="Additional Orbit card"
              placeholder="Paste another card to add a device"
              .value=${this.endpointInput}
              @input=${event => {
                this.endpointInput = event.target.value;
                this.requestUpdate();
              }}
            ></textarea>
            <div class="orbit-row">
              <button
                class="orbit-btn"
                ?disabled=${!this.endpointInput.trim() || this.endpointBusy}
                @click=${() => this.addEndpointForSelection()}
              >${this.endpointBusy ? 'Adding…' : 'Add card'}</button>
            </div>
            ${this.endpointError ? html`<p class="orbit-error">${this.endpointError}</p>` : nothing}
          </div>
        </div>
      </details>
    `;
  }

  renderContactInfo() {
    const contact = this.selectedContact;
    if (!contact) return nothing;
    const phones = contact.phones ?? [];
    const emails = contact.emails ?? [];
    const addresses = contact.addresses ?? [];
    const birthdays = contact.birthdays ?? [];
    const urls = contact.urls ?? [];
    if (!phones.length && !emails.length && !addresses.length && !birthdays.length && !urls.length) {
      return nothing;
    }
    return html`
      <div class="orbit-contact-info">
        <div class="section-label">CONTACT DETAILS</div>
        ${phones.map(phone => html`<a class="orbit-contact-link" href=${`tel:${phone}`}>${icon('phone', 14)} ${phone}</a>`)}
        ${emails.map(email => html`<a class="orbit-contact-link" href=${`mailto:${email}`}>${icon('mail', 14)} ${email}</a>`)}
        ${addresses.map(address => html`<div class="detail-line">${icon('map-pin', 14)} ${address}</div>`)}
        ${birthdays.map(birthday => html`<div class="detail-line">${icon('calendar-days', 14)} ${birthday}</div>`)}
        ${urls.map(
          url => html`<a class="detail-line" href=${url} target="_blank" rel="noreferrer">${icon('link-2', 14)} ${url}</a>`,
        )}
      </div>
    `;
  }

  renderComposer(entity, endpoints) {
    if (!endpoints.length) {
      return html`
        <div class="composer-readonly">
          <span>Add ${entity.name}’s Orbit card to start messaging.</span>
          <button @click=${() => this.focusEndpointInput()}>Add card</button>
        </div>
      `;
    }
    return html`
      <form class="message-composer orbit-composer" @submit=${event => this.send(event)}>
        <input
          aria-label="Message"
          placeholder=${`Message ${entity.name} over Orbit`}
          .value=${this.draft}
          ?disabled=${this.sending}
          @input=${event => {
            this.draft = event.target.value;
            this.requestUpdate();
          }}
        />
        <button
          type="submit"
          class="send-message"
          aria-label="Send message"
          ?disabled=${!this.draft.trim() || this.sending}
        >${icon('send', 17)}</button>
      </form>
    `;
  }

  renderEntityDetail() {
    const entity = this.selectedEntity;
    if (!entity) {
      return this.renderMissingSelection();
    }
    const contact = this.selectedContact;
    const endpoints = entity.endpoints ?? [];
    const subtitle = `${kindLabel(entity.kind)} · ${endpoints.length ? `${endpoints.length} card${endpoints.length === 1 ? '' : 's'}` : 'not reachable yet'}`;
    return html`
      <div class="app-page people-page">
        ${renderHeader({
          title: entity.name,
          subtitle,
          onBack: () => this.closeSelection(),
        })}
        ${endpoints.length
          ? html`
              <div class="orbit-detail-actions orbit-detail-bar">
                <button
                  class="orbit-btn primary"
                  @click=${() => this.focusComposer()}
                >${icon('message-circle', 16)} Message</button>
                <button
                  class="orbit-btn"
                  ?disabled=${Boolean(this.callingEntityId)}
                  @click=${() => this.startCall(entity.id)}
                >${icon('phone', 16)} Call</button>
              </div>
            `
          : nothing}
        <div
          class="app-scroll"
          ${ref(element => {
            this.threadScroll = element;
          })}
          @scroll=${event => this.onThreadScroll(event)}
        >
          ${!endpoints.length
            ? html`<p class="orbit-note orbit-needs-card">Add ${entity.name}’s Orbit card below to turn on messaging and calling.</p>`
            : nothing}
          ${this.renderMessages()}
          ${this.renderConnectionSection()}
          ${this.renderContactInfo()}
        </div>
        ${this.threadError ? html`<p class="composer-error">${this.threadError}</p>` : nothing}
        ${this.renderComposer(entity, endpoints)}
        ${this.renderNotice()}
      </div>
    `;
  }

  renderContactDetail() {
    const contact = this.selectedContact;
    if (!contact) return this.renderMissingSelection();
    return html`
      <div class="app-page people-page">
        ${renderHeader({
          title: contact.name,
          subtitle: 'Directory contact · add an Orbit card to reach them',
          onBack: () => this.closeSelection(),
        })}
        <div class="app-scroll">
          <div class="orbit-card-form">
            <div class="section-label">ADD THEIR ORBIT CARD</div>
            <p class="orbit-copy">
              Paste ${contact.name}’s signed card to turn on messaging and calling.
            </p>
            <textarea
              class="orbit-textarea orbit-card-input"
              aria-label="Orbit card for this contact"
              placeholder="Paste orbit-card:… or card JSON"
              .value=${this.endpointInput}
              @input=${event => {
                this.endpointInput = event.target.value;
                this.requestUpdate();
              }}
            ></textarea>
            <div class="orbit-row">
              <button
                class="orbit-btn primary"
                ?disabled=${!this.endpointInput.trim() || this.endpointBusy}
                @click=${() => this.addEndpointForSelection()}
              >${this.endpointBusy ? 'Adding…' : 'Add card'}</button>
            </div>
            ${this.endpointError ? html`<p class="orbit-error">${this.endpointError}</p>` : nothing}
          </div>
          ${this.renderContactInfo()}
        </div>
        ${this.renderNotice()}
      </div>
    `;
  }

  renderConversationDetail() {
    const summary = this.selectedThreadSummary;
    const thread = this.thread;
    const name = thread?.name || summary?.name || summary?.email || 'Conversation';
    const channel = thread?.channel || summary?.channel || 'email';
    const title = this.loadingThread && !thread ? 'Conversation' : name;
    return html`
      <div class="app-page people-page">
        ${renderHeader({
          title,
          subtitle: `${channelLabel(channel)} · imported history`,
          onBack: () => this.closeSelection(),
        })}
        <div
          class="app-scroll"
          ${ref(element => {
            this.threadScroll = element;
          })}
          @scroll=${event => this.onThreadScroll(event)}
        >
          ${this.renderMessages()}
        </div>
        <div class="composer-readonly">
          <span>Imported history is read-only on this device. Sending needs a provider account it does not hold.</span>
        </div>
        ${this.renderNotice()}
      </div>
    `;
  }

  renderMissingSelection() {
    return html`
      <div class="app-page people-page">
        ${renderHeader({ title: 'Person', onBack: () => this.closeSelection() })}
        <div class="app-scroll">
          ${renderEmpty({ title: 'Person not found', text: 'This contact may have been removed.' })}
        </div>
      </div>
    `;
  }

  renderCallPanel() {
    const call = this.call;
    if (!call) return nothing;
    const connected = call.state === 'connected' || call.state === 'open';
    const ended = ENDED.includes(call.state);
    const localVideo = this.callHasLocalVideo;
    const remoteVideo = this.callHasRemoteVideo;
    const stateLabel = CALL_STATES[call.state] ?? call.state;
    return html`
      <div class="doorbell-call reach-call video-call">
        <div class="call-stage" @click=${() => this.enableRemoteAudio()}>
          <video class="call-video remote" autoplay playsinline></video>
          ${remoteVideo
            ? nothing
            : html`
                <div class="call-stage-placeholder">
                  <span class="call-stage-avatar">${initials(call.name)}</span>
                  <b>${call.name}</b>
                  <small>${stateLabel}</small>
                </div>
              `}
          <video class="call-video local" autoplay playsinline muted ?hidden=${!localVideo}></video>
          ${this.playbackBlocked
            ? html`<span class="call-audio-note">Tap for sound</span>`
            : connected && !remoteVideo
              ? html`<span class="call-audio-note">${localVideo ? 'Audio only' : 'Camera off'}</span>`
              : nothing}
        </div>
        <div class="doorbell-call-head">
          <span class="doorbell-dot ${connected ? 'on' : ''}"></span>
          <b>${call.name}</b>
          <small>${stateLabel}</small>
        </div>
        ${call.error ? html`<p class="orbit-error">${call.error}</p>` : nothing}
        <div class="orbit-row call-controls">
          <button class="orbit-btn" ?disabled=${!this.callHasLocalAudio} @click=${() => this.toggleMic()}>
            ${call.micOn === false ? 'Unmute' : 'Mute'}
          </button>
          <button class="orbit-btn" ?disabled=${!localVideo} @click=${() => this.toggleCamera()}>
            ${call.cameraOn === false ? 'Camera on' : 'Camera off'}
          </button>
          <button class="orbit-btn ${ended ? '' : 'danger'}" @click=${() => this.endCall()}>
            ${ended ? 'Close' : 'Hang up'}
          </button>
        </div>
      </div>
    `;
  }

  renderActiveCall() {
    return html`
      <div class="app-page people-page">
        ${renderHeader({
          title: 'Call',
          subtitle: 'Orbit video call · peer-to-peer WebRTC',
          onBack: () => this.onBack?.(),
        })}
        <div class="app-scroll call-page-scroll">${this.renderCallPanel()}</div>
        ${this.renderNotice()}
      </div>
    `;
  }

  render() {
    if (this.call) return this.renderActiveCall();
    if (this.selected?.type === 'entity') return this.renderEntityDetail();
    if (this.selected?.type === 'contact') return this.renderContactDetail();
    if (this.selected?.type === 'thread') return this.renderConversationDetail();
    return this.renderList();
  }
}

define('orbit-app-people', PeopleApp);
