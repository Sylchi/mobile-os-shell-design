import {
  OrbitElement,
  html,
  nothing,
  define,
  ref,
  live,
  repeat,
  classMap,
  styleMap,
  ifDefined,
} from './lib/element.js';
import { icon } from './lib/icon.js';
import { apps, canonicalAppId } from './app-registry.js';
import { APP_TAGS } from './apps/index.js';
import { apiGet, apiPost } from './lib/api-client.js';
import {
  ORBIT_CONTEXT,
  buildContextApps,
  resolveContextId,
} from './lib/omnibar-contexts.js';
import {
  OMNIBAR_MODES,
  applyModeSigil,
  modeById,
  parseModeInput,
  searchAskHistory,
  searchConsoleHistory,
  searchHandleCandidates,
  searchPhoneCandidates,
} from './lib/omnibar-modes.js';
import { getConsoleHistory } from './apps/console.js';
import { getContacts, getEntities } from './lib/data-client.js';
import { buildAnswer } from './lib/assistant.js';
import { callEntity } from './lib/reach.js';
import {
  scoreMatch,
  highlightParts,
  inlineParts,
  parseBlocks,
  replyText,
} from './lib/omnibar-text.js';
import {
  applyTimelineEvent,
  groupTimeline,
  restoreTimeline,
  settleTimeline,
  toolGroupSummary,
  toolPresentation,
  trimTimeline,
} from './lib/omnibar-timeline.js';
import { systemInfo, time, wifiState, bluetoothState } from './stores/device.js';
import {
  clearAssistantSession,
  readAssistantSession,
  saveAssistantSession,
  streamAssistantReply,
} from './lib/assistant-stream.js';

/*
 * The omnibar is the shell's persistent conversation layer.
 *
 * It is a single glass pill when idle. Focusing it opens the fused deck:
 * on landscape the keys split into two banks around a centre spine that is the
 * omnibar itself; on portrait the deck stacks the omnibar above a compact
 * keyboard. The keyboard is ours (inputmode="none"), so no native OSK fights
 * the layout, while hardware keyboards still type into the real <input>.
 *
 * Layouts: Estonian (letters + ä ö ü õ š ž), numbers, and a programming layer
 * with brackets, operators, arrows, Tab/Esc/Del. Long-press a key for accent
 * or symbol alternates; long-press the field or a message for the selection
 * context menu. Emoji and clipboard live in switchable keyboard panels.
 */

const SPLIT_LAYOUTS = {
  abc: {
    left: [
      ['q', 'w', 'e', 'r', 't', 'y'],
      ['a', 's', 'd', 'f', 'g', 'h'],
      ['z', 'x', 'c', 'v', 'b'],
    ],
    right: [
      ['u', 'i', 'o', 'p', 'ü', 'õ'],
      ['j', 'k', 'l', 'ö', 'ä'],
      ['n', 'm', 'š', 'ž'],
    ],
  },
  num: {
    left: [
      ['1', '2', '3', '4', '5'],
      ['-', '+', '=', '/', '*'],
      ['(', ')', '[', ']', '{'],
    ],
    right: [
      ['6', '7', '8', '9', '0'],
      ['%', '$', '&', '@', '#'],
      ['.', ',', '?', '!', ':'],
    ],
  },
  sym: {
    left: [
      ['`', '~', '!', '@', '#', '$'],
      ['%', '^', '&', '*', '\\', '|'],
      ['{', '}', '[', ']', '<', '>'],
    ],
    right: [
      ['-', '_', '=', '+', '/', '?'],
      ['(', ')', ':', ';', '"', "'"],
      ['←', '↓', '↑', '→', '⇥', '⌦'],
    ],
  },
};

const COMPACT_LAYOUTS = {
  abc: [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', 'ü', 'õ'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ö', 'ä'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm', 'š', 'ž'],
  ],
  num: [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '+', '=', '/', '*', '(', ')', '[', ']', '{'],
    ['}', '.', ',', '?', '!', ':', ';', '"', "'", '@'],
  ],
  sym: [
    ['`', '~', '!', '@', '#', '$', '%', '^', '&', '*'],
    ['-', '_', '=', '+', '(', ')', '[', ']', '{', '}'],
    ['\\', '|', '<', '>', '/', '?', ':', ';', '"', "'"],
    ['←', '↓', '↑', '→', '⇥', '⌦', 'Esc'],
  ],
};

const ACTION_CHARS = {
  '←': { type: 'action', action: 'left', repeat: true, label: '←' },
  '→': { type: 'action', action: 'right', repeat: true, label: '→' },
  '↑': { type: 'action', action: 'up', repeat: true, label: '↑' },
  '↓': { type: 'action', action: 'down', repeat: true, label: '↓' },
  '⇥': { type: 'action', action: 'tab', label: 'Tab' },
  '⌦': { type: 'action', action: 'delete', repeat: true, label: 'Del' },
  '⌫': { type: 'action', action: 'backspace', repeat: true, label: '⌫' },
  '↵': { type: 'action', action: 'enter', label: '↵' },
  Esc: { type: 'action', action: 'escape', label: 'Esc' },
};

const KEY_ALTERNATES = {
  a: ['ä', 'á', 'à', 'â', 'ã', 'å'],
  c: ['č', 'ç', 'ć'],
  e: ['é', 'è', 'ê', 'ë'],
  g: ['ğ'],
  i: ['í', 'ì', 'î', 'ï'],
  l: ['ł', 'ľ'],
  n: ['ñ', 'ń', 'ň'],
  o: ['ö', 'õ', 'ó', 'ò', 'ô', 'ø'],
  s: ['š', 'ś', 'ß'],
  u: ['ü', 'ú', 'ù', 'û'],
  y: ['ý', 'ÿ'],
  z: ['ž', 'ź', 'ż'],
  '-': ['–', '—', '−'],
  '.': ['…', '·'],
  ',': ['«', '‹'],
  '?': ['¿'],
  '!': ['¡'],
  '/': ['÷', '⁄'],
  '*': ['×', '•'],
  '=': ['≠', '≈'],
  '+': ['±'],
  '<': ['≤'],
  '>': ['≥'],
  '(': ['[', '{'],
  ')': [']', '}'],
  '"': ['“', '”', '„'],
  "'": ['‘', '’', '`'],
  $: ['€', '£', '¥', '₿'],
  '#': ['№'],
  '&': ['§'],
  '%': ['‰'],
  '^': ['ˆ'],
  '~': ['≈'],
  '\\': ['/'],
  '|': ['¦'],
};

const EMOJI_GROUPS = [
  {
    id: 'smileys',
    label: 'Smileys',
    emojis: [
      '😀', '😁', '😂', '🤣', '😊', '😇', '🙂', '🙃', '😉', '😍',
      '🥰', '😘', '😎', '🤩', '🥳', '😏', '😌', '😔', '😢', '😭',
      '😤', '😡', '🤯', '🥺', '🤔', '🤫', '🤗', '😴', '😷', '🥴',
    ],
  },
  {
    id: 'hands',
    label: 'Hands',
    emojis: ['👍', '👎', '👌', '✌️', '🤞', '🤟', '🤘', '👏', '🙌', '🤝', '🙏', '💪', '✍️', '👀', '🧠', '🫶', '☝️', '👉', '👈', '🖐️'],
  },
  {
    id: 'hearts',
    label: 'Hearts',
    emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '💔', '❣️', '💕', '💞', '💓', '💗', '💖', '💘', '💝', '✨', '💫', '⭐'],
  },
  {
    id: 'nature',
    label: 'Nature',
    emojis: ['🌙', '☀️', '🌤️', '🌧️', '⛈️', '❄️', '🔥', '🌊', '🌈', '🌸', '🌿', '🍀', '🌲', '🌵', '🐱', '🐶', '🦊', '🦉', '🐝', '🦋'],
  },
  {
    id: 'food',
    label: 'Food',
    emojis: ['☕', '🍵', '🧋', '🍺', '🍷', '🍕', '🍔', '🍜', '🍣', '🍎', '🍌', '🍓', '🍰', '🍪', '🥑', '🍞', '🧀', '🍿'],
  },
  {
    id: 'activity',
    label: 'Activity',
    emojis: ['⚽', '🏀', '🎮', '🎧', '🎵', '🎸', '🏃', '🚴', '🧘', '🎯', '🏆', '🎉', '🎊', '🎁', '🎈'],
  },
  {
    id: 'travel',
    label: 'Travel',
    emojis: ['🚀', '✈️', '🚗', '🚲', '🚂', '🚢', '🏠', '🏢', '🌍', '🗺️', '📍', '🏖️', '⛰️', '🌃'],
  },
  {
    id: 'symbols',
    label: 'Symbols',
    emojis: ['✅', '❌', '⚠️', '❗', '❓', '💡', '🔒', '🔑', '📌', '📎', '🔔', '🔕', '⚡', '♻️', '➕', '➖', '💯', '🆗'],
  },
];

const EXAMPLES = [
  'What do you know from my database right now?',
  'Summarize my unread messages',
  'What is on my calendar next?',
  'Show recent OpenCode sessions for this project',
];

const QUICK_PROMPTS = [
  'What is on my calendar next?',
  'Summarize my unread messages',
  'Open Settings',
  'Play music',
];

const WORD_CHAR = /[\p{L}\p{N}_'’-]/u;
const LETTER_CHAR = /^[a-zäöüõšž]$/i;
const CLIPBOARD_KEY = 'orbit-clipboard-history';
const EMOJI_RECENT_KEY = 'orbit-emoji-recent';
const THREAD_KEY = 'orbit-omnibar-thread-v1';
const DRAFT_KEY = 'orbit-omnibar-draft-v1';
const ASKS_KEY = 'orbit-omnibar-asks-v1';
const COMMANDS_KEY = 'orbit-omnibar-commands-v1';
const MAX_MESSAGES = 60;
const MAX_ASKS = 40;

function truncateLabel(value, max = 64) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function readStoredJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export class OrbitOmnibar extends OrbitElement {
  // Every piece of view state is reactive: classes, visibility, panel mode,
  // keyboard layer and popup placement all render from these fields. No CSS
  // reaches into the omnibar from outside, and no DOM is patched by hand.
  static properties = {
    active: { type: Boolean },
    open: { state: true },
    osk: { state: true },
    hidden: { state: true },
    layer: { state: true },
    shift: { state: true },
    draft: { state: true },
    messages: { state: true },
    busy: { state: true },
    busyLabel: { state: true },
    panel: { state: true },
    emojiCategory: { state: true },
    emojiRecent: { state: true },
    clipboardHistory: { state: true },
    clipboardStatus: { state: true },
    popup: { state: true },
    menu: { state: true },
    dragging: { state: true },
    dragY: { state: true },
    autoOsk: { state: true },
    contacts: { state: true },
    entities: { state: true },
    commandHistory: { state: true },
    activeIndex: { state: true },
    showJump: { state: true },
    status: { state: true },
    contextId: { state: true },
    recentAppIds: { attribute: false },
  };

  #input = null;
  #thread = null;
  #layer = null;
  #appStack = null;
  #appPanes = new Map();
  #observedShell = null;
  #resizeObserver = null;
  #messageId = 0;
  #press = null;
  #textPress = null;
  #menuText = '';
  #menuElement = null;
  #savedSelection = null;
  #stateSignature = '';
  #hardwareKeyboard = false;
  #inputPress = false;
  #autoOskOpen = false;
  #runId = 0;
  #streamAbort = null;
  #pinned = true;
  #persistTimer = null;
  #draftTimer = null;
  #historyCursor = -1;
  #historyDraft = '';
  #draftHistory = [];

  constructor() {
    super();
    // Assign reactive defaults in the constructor rather than as class fields:
    // class fields shadow Lit's property accessors and stop updates.
    this.active = false;
    this.open = false;
    this.osk = false;
    this.hidden = false;
    this.layer = 'abc';
    this.shift = false;
    this.draft = '';
    this.messages = [];
    this.busy = false;
    this.busyLabel = 'Asking OpenCode…';
    this.panel = '';
    this.emojiCategory = 'smileys';
    this.emojiRecent = [];
    this.clipboardHistory = [];
    this.clipboardStatus = '';
    this.popup = null;
    this.menu = null;
    this.dragging = false;
    this.dragY = 0;
    this.autoOsk = false;
    this.contacts = [];
    this.entities = [];
    this.commandHistory = [];
    this.activeIndex = -1;
    this.showJump = false;
    this.status = '';
    this.contextId = ORBIT_CONTEXT;
    this.recentAppIds = [];
  }

  onConnected() {
    for (const store of [time, systemInfo, wifiState, bluetoothState]) this.subscribeStore(store);
    void this.#refreshDirectory();
    void this.#refreshHistory();
    this.on(window, 'orbit-entities', () => void this.#refreshDirectory());
    this.on(window, 'resize', () => this.#syncLayerBounds());
    if (typeof ResizeObserver !== 'undefined') {
      this.#resizeObserver = new ResizeObserver(() => this.#syncLayerBounds());
    }

    try {
      const recent = JSON.parse(localStorage.getItem(EMOJI_RECENT_KEY) || '[]');
      this.emojiRecent = Array.isArray(recent) ? recent.slice(0, 30) : [];
    } catch {
      this.emojiRecent = [];
    }
    try {
      const history = JSON.parse(localStorage.getItem(CLIPBOARD_KEY) || '[]');
      this.clipboardHistory = Array.isArray(history) ? history.slice(0, 30) : [];
    } catch {
      this.clipboardHistory = [];
    }
    this.#restoreLocalState();

    // Tap outside collapses the conversation and keyboard; the pill stays.
    this.on(document, 'pointerdown', event => {
      if (event.target instanceof Element && event.target.closest('.orbit-omnibar')) return;
      if (this.menu) this.closeMenu();
      if (this.popup) this.closeKeyPopup();
      if (!this.open) return;
      this.open = false;
      this.osk = false;
      this.panel = '';
      this.activeIndex = -1;
      this.#autoOskOpen = false;
      this.#resetScrollPin();
    });

    this.on(window, 'pagehide', () => this.#flushLocalState());

    this.onCleanup(() => {
      this.#flushLocalState();
      window.clearTimeout(this.#persistTimer);
      window.clearTimeout(this.#draftTimer);
      this.#persistTimer = null;
      this.#draftTimer = null;
      this.#runId += 1;
      this.#streamAbort?.abort();
      this.#streamAbort = null;
      this.#resizeObserver?.disconnect();
      this.#resizeObserver = null;
      this.#observedShell = null;
      this.#teardownAppPanes();
    });

    // Auto-open the on-screen deck only on touch-first hardware. A fine
    // pointer + hover (laptop/desktop) or any real keyboard event marks a
    // physical keyboard as present, so the deck stays compact there.
    this.#refreshAutoOsk();
    const fineQuery = window.matchMedia?.('(any-hover: hover) and (any-pointer: fine)');
    const coarseQuery = window.matchMedia?.('(any-pointer: coarse)');
    const onMediaChange = () => this.#refreshAutoOsk();
    fineQuery?.addEventListener?.('change', onMediaChange);
    coarseQuery?.addEventListener?.('change', onMediaChange);
    this.onCleanup(() => {
      fineQuery?.removeEventListener?.('change', onMediaChange);
      coarseQuery?.removeEventListener?.('change', onMediaChange);
    });
    this.on(
      window,
      'pointerup',
      () => {
        this.#inputPress = false;
      },
      true,
    );
    this.on(
      window,
      'pointercancel',
      () => {
        this.#inputPress = false;
      },
      true,
    );
    this.on(
      window,
      'keydown',
      event => {
        if (!event.key || event.key === 'Unidentified') return;
        if (this.#hardwareKeyboard) return;
        this.#hardwareKeyboard = true;
        const wasAutoOsk = this.autoOsk;
        this.#refreshAutoOsk();
        // If the deck only opened because the device looked touch-only,
        // fold it away as soon as a physical keyboard starts typing.
        if (wasAutoOsk && this.#autoOskOpen && this.osk) this.osk = false;
        this.#autoOskOpen = false;
      },
      true,
    );

    this.on(document, 'copy', () => this.captureDocumentSelection());
    this.on(document, 'cut', () => this.captureDocumentSelection());

    this.on(
      document,
      'keydown',
      event => {
        if (event.key !== 'Escape') return;
        if (this.menu) {
          event.preventDefault();
          event.stopPropagation();
          this.closeMenu();
        } else if (this.popup) {
          event.preventDefault();
          event.stopPropagation();
          this.closeKeyPopup();
        } else if (this.busy && this.open) {
          event.preventDefault();
          event.stopPropagation();
          this.stop();
        } else if (this.open && this.contextId !== ORBIT_CONTEXT) {
          event.preventDefault();
          event.stopPropagation();
          this.setContext(ORBIT_CONTEXT);
        }
      },
      true,
    );
  }

  willUpdate(changed) {
    // Leaving the home surface (app launch, shade, lock…) folds the omnibar.
    if (changed.has('active') && !this.active) {
      this.open = false;
      this.osk = false;
      this.panel = '';
      this.#autoOskOpen = false;
      this.menu = null;
      this.popup = null;
      this.#clearKeyPress(false);
      this.#cancelTextPress();
      this.#input?.blur();
    }
  }

  #syncLayerBounds() {
    const layer = this.#layer;
    const shell = this.querySelector('.omnibar-shell');
    if (!layer || !shell) return;
    if (this.#resizeObserver && shell !== this.#observedShell) {
      this.#resizeObserver.disconnect();
      this.#resizeObserver.observe(shell);
      this.#observedShell = shell;
    }
    const strip = this.querySelector('.om-status-strip');
    const stripBottom = strip?.getBoundingClientRect().bottom || 0;
    const topClear = Math.max(44, stripBottom + 12);
    const max = Math.max(0, Math.floor(shell.getBoundingClientRect().top - 10 - topClear));
    layer.style.setProperty('--om-layer-max', `${max}px`);
  }

  updated(changed) {
    if (changed.has('messages')) {
      this.#schedulePersistThread();
      this.#scrollThinking();
    }
    if (changed.has('draft')) this.#schedulePersistDraft();
    if (this.#thread && this.open && this.#pinned && this.contextId === ORBIT_CONTEXT) {
      // Follow new messages while the reader is at the bottom.
      this.#thread.scrollTop = this.#thread.scrollHeight;
    }
    this.#syncContextPanes();
    this.#syncLayerBounds();
    const state = {
      active: this.active,
      open: this.open,
      osk: this.osk,
      hidden: this.hidden,
      panel: this.panel,
      layer: this.layer,
    };
    const signature = `${+state.active}${+state.open}${+state.osk}${+state.hidden}|${state.panel}|${state.layer}`;
    if (signature !== this.#stateSignature) {
      this.#stateSignature = signature;
      this.dispatchEvent(new CustomEvent('orbit-omnibar-state', { detail: state, bubbles: true, composed: true }));
    }
  }

  get batteryLevel() {
    const battery = systemInfo.get()?.battery;
    return Number.isFinite(battery?.percent) ? battery.percent : null;
  }

  renderStatusStrip() {
    const level = this.batteryLevel;
    const battery = systemInfo.get()?.battery;
    const wifi = wifiState.get() || {};
    const bluetooth = bluetoothState.get() || {};
    const powerLabel = level != null ? `${Math.round(level)}%` : battery?.acPresent ? 'AC' : '—';
    return html`
      <button
        type="button"
        class="om-status-strip"
        aria-label="Open notifications and quick settings"
        @click=${() => this.#openShade()}
      >
        <span class="om-status-group">
          <span class="om-status-time">${time.get()}</span>
          <span class="status-dot"></span>
        </span>
        <span class="om-status-group om-status-icons">
          ${bluetooth.powered
            ? icon('bluetooth', 13)
            : icon('bluetooth-off', 13, { className: 'status-icon-off' })}
          ${icon('signal', 15)}
          ${wifi.powered
            ? icon('wifi', 15)
            : icon('wifi-off', 15, { className: 'status-icon-off' })}
          <span class="battery-shell">
            <span style=${`width:${level != null ? Math.max(6, Math.min(100, level)) : 0}%`}></span>
          </span>
          <span class="om-status-battery-label">${powerLabel}</span>
        </span>
      </button>
    `;
  }

  #shouldAutoOsk() {
    const hasTouch =
      (navigator.maxTouchPoints || 0) > 0 || Boolean(window.matchMedia?.('(any-pointer: coarse)').matches);
    if (!hasTouch) return false;
    if (this.#hardwareKeyboard) return false;
    if (window.matchMedia?.('(any-hover: hover) and (any-pointer: fine)').matches) return false;
    return true;
  }

  #refreshAutoOsk() {
    const next = this.#shouldAutoOsk();
    if (this.autoOsk !== next) this.autoOsk = next;
    return next;
  }

  /** Called by the shell (home pill / Cmd-K). */
  openOmnibar() {
    if (!this.active) return;
    this.hidden = false;
    this.open = true;
    this.#resetScrollPin();
    const auto = this.#refreshAutoOsk();
    this.osk = auto;
    this.#autoOskOpen = auto;
    this.panel = '';
    this.contextId = resolveContextId(this.contextId, this.contextApps);
    window.requestAnimationFrame(() => this.#focusInput());
  }

  /** Open the emoji selector from the compact pill without forcing the keys. */
  openEmojiPicker() {
    this.hidden = false;
    this.open = true;
    this.showPanel('emoji');
    window.requestAnimationFrame(() => this.#focusInput());
  }

  /** Switch the input sigil mode (~ ! # @ /) without opening the OSK. */
  setMode(sigil) {
    const next = applyModeSigil(this.draft, sigil);
    this.#historyCursor = -1;
    this.activeIndex = -1;
    this.hidden = false;
    this.open = true;
    this.closeMenu();
    this.closeKeyPopup();
    this.#setDraftFromRecall(next);
  }

  get parsedMode() {
    return parseModeInput(this.draft);
  }

  get inputPlaceholder() {
    const parsed = this.parsedMode;
    if (!parsed.explicit) return 'Ask Orbit, open an app, call or find a handle…';
    return modeById(parsed.modeId)?.placeholder ?? 'Type a command…';
  }

  #openFromInput() {
    this.#inputPress = false;
    this.hidden = false;
    this.open = true;
    this.#resetScrollPin();
    if (this.panel) this.panel = '';
    if (this.#refreshAutoOsk()) {
      this.osk = true;
      this.#autoOskOpen = true;
    }
    if (document.activeElement !== this.#input) this.#focusInput();
  }

  #focusInput() {
    const input = this.#input;
    if (!input) return;
    input.focus({ preventScroll: true });
    const end = this.draft.length;
    try {
      input.setSelectionRange(end, end);
    } catch {
      // Some browsers refuse selection changes on hidden inputs.
    }
    this.#savedSelection = { start: end, end };
  }

  #dismiss() {
    if (this.hidden) return;
    if (this.panel) {
      this.panel = '';
    } else if (this.osk) {
      this.osk = false;
      this.#autoOskOpen = false;
    } else if (this.open) {
      this.open = false;
      this.#autoOskOpen = false;
    } else {
      this.hidden = true;
    }
  }

  toggleOsk() {
    this.osk = !this.osk;
    this.#autoOskOpen = false;
    if (this.osk) {
      this.hidden = false;
      this.open = true;
      window.requestAnimationFrame(() => this.#focusInput());
    } else {
      this.panel = '';
    }
  }

  restore() {
    this.hidden = false;
    this.open = true;
    this.#resetScrollPin();
    const auto = this.#refreshAutoOsk();
    this.osk = auto;
    this.#autoOskOpen = auto;
    this.panel = '';
    this.contextId = resolveContextId(this.contextId, this.contextApps);
    window.requestAnimationFrame(() => this.#focusInput());
  }

  /* ------------------------------------------------------------ contexts */

  get contextApps() {
    const base = buildContextApps(this.recentAppIds, { apps, max: 6 });
    const active = this.contextId;
    if (!active || active === ORBIT_CONTEXT || base.some(app => app.id === active)) return base;
    const app = apps.find(item => item.id === canonicalAppId(active));
    return app ? [app, ...base].slice(0, 6) : base;
  }

  get activeContextApp() {
    if (this.contextId === ORBIT_CONTEXT) return null;
    return this.contextApps.find(app => app.id === this.contextId) ?? null;
  }

  /**
   * Switch which pane is visible in the omnibar container. The assistant
   * thread and app panes stay mounted; only their visibility changes.
   */
  setContext(id) {
    const next = resolveContextId(id, this.contextApps);
    if (this.contextId === next) return;
    this.contextId = next;
    this.activeIndex = -1;
    this.panel = '';
    this.closeMenu();
    this.closeKeyPopup();
    this.#clearKeyPress(false);
    if (next === ORBIT_CONTEXT) {
      this.open = true;
      this.hidden = false;
      window.requestAnimationFrame(() => this.#focusInput());
    } else {
      this.osk = false;
      this.#autoOskOpen = false;
      this.#input?.blur();
    }
    this.requestUpdate();
  }

  #mountAppPane(stack, app) {
    const existing = this.#appPanes.get(app.id);
    if (existing) return existing;
    const tag = APP_TAGS[app.id];
    if (!tag) return null;
    const wrapper = document.createElement('div');
    wrapper.className = 'om-app-pane';
    wrapper.dataset.app = app.id;
    wrapper.hidden = true;
    const element = document.createElement(tag);
    element.onBack = () => this.setContext(ORBIT_CONTEXT);
    element.onClose = () => this.hide();
    element.onLaunch = id => {
      const canonical = canonicalAppId(id);
      const target = resolveContextId(canonical, this.contextApps);
      if (target === ORBIT_CONTEXT) this.launchApp(canonical);
      else this.setContext(target);
    };
    wrapper.append(element);
    stack.append(wrapper);
    const pane = { wrapper, element, appId: app.id };
    this.#appPanes.set(app.id, pane);
    return pane;
  }

  #syncContextPanes() {
    const stack = this.#appStack;
    const app = this.open && stack ? this.activeContextApp : null;
    if (this.open && this.contextId !== ORBIT_CONTEXT && !app) {
      this.contextId = ORBIT_CONTEXT;
      this.#hideAllAppPanes();
      return;
    }
    if (!this.open || !stack) {
      this.#teardownAppPanes();
      return;
    }
    if (!app) {
      this.#hideAllAppPanes();
      return;
    }
    if (!this.#mountAppPane(stack, app)) {
      this.contextId = ORBIT_CONTEXT;
      this.#hideAllAppPanes();
      return;
    }
    for (const [id, pane] of this.#appPanes) {
      const active = id === app.id;
      pane.wrapper.hidden = !active;
      pane.wrapper.classList.toggle('active', active);
    }
  }

  #hideAllAppPanes() {
    for (const pane of this.#appPanes.values()) {
      pane.wrapper.hidden = true;
      pane.wrapper.classList.remove('active');
    }
  }

  #teardownAppPanes() {
    for (const pane of this.#appPanes.values()) pane.wrapper.remove();
    this.#appPanes.clear();
  }

  /** Open an app inside the omnibar pane and deliver an action to its handler. */
  async #openContextApp(appId, action = null) {
    const canonical = canonicalAppId(appId);
    const app = apps.find(item => item.id === canonical);
    if (!app) return false;
    this.hidden = false;
    this.open = true;
    this.osk = false;
    this.#autoOskOpen = false;
    this.panel = '';
    this.activeIndex = -1;
    this.closeMenu();
    this.closeKeyPopup();
    this.#clearKeyPress(false);
    this.#input?.blur();
    this.contextId = canonical;
    this.requestUpdate();
    await this.updateComplete;
    this.#syncContextPanes();
    const pane = this.#appPanes.get(canonical);
    if (!pane) return false;
    try {
      await pane.element.updateComplete;
    } catch {
      // The app pane still receives the action.
    }
    if (action && typeof pane.element.applyAction === 'function') {
      try {
        return (await pane.element.applyAction(action)) !== false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Slide the whole deck away; the small "Ask" chip brings it back. */
  hide() {
    this.hidden = true;
    this.open = false;
    this.osk = false;
    this.#autoOskOpen = false;
    this.panel = '';
    this.#resetScrollPin();
    this.closeMenu();
    this.closeKeyPopup();
    this.#clearKeyPress(false);
    this.#input?.blur();
  }

  closeThread() {
    this.open = false;
    this.osk = false;
    this.#autoOskOpen = false;
    this.panel = '';
    this.#resetScrollPin();
    this.closeMenu();
    this.closeKeyPopup();
    this.#cancelTextPress();
    this.#clearKeyPress(false);
    this.#input?.blur();
  }

  clearThread() {
    this.#cancelAssistantRun();
    this.messages = [];
    this.busy = false;
    this.busyLabel = '';
    this.activeIndex = -1;
    this.#resetScrollPin();
    clearAssistantSession();
    this.#persistThread();
    this.#announce('Conversation cleared.');
  }

  #cancelAssistantRun() {
    this.#runId += 1;
    this.#streamAbort?.abort();
    this.#streamAbort = null;
  }

  #patchMessage(id, patch) {
    this.messages = this.messages.map(message =>
      message.id === id ? { ...message, ...patch } : message,
    );
  }

  /* ------------------------------------------------------- local persistence */

  #restoreLocalState() {
    const stored = readStoredJson(THREAD_KEY, []);
    if (Array.isArray(stored) && stored.length) {
      const messages = [];
      let maxId = 0;
      for (const item of stored.slice(-MAX_MESSAGES)) {
        if (!item || typeof item !== 'object') continue;
        if (item.role !== 'user' && item.role !== 'assistant') continue;
        const text = String(item.text ?? '');
        if (item.role === 'user' && !text.trim()) continue;
        messages.push({
          id: Math.max(0, Math.floor(Number(item.id) || 0)),
          role: item.role,
          title: typeof item.title === 'string' ? item.title : undefined,
          text,
          streaming: false,
          bullets: Array.isArray(item.bullets) ? item.bullets.filter(Boolean) : [],
          timeline: restoreTimeline(item.timeline),
          notice: typeof item.notice === 'string' ? item.notice : '',
          sources: Array.isArray(item.sources) ? item.sources : [],
        });
      }
      const used = new Set();
      for (const message of messages) if (message.id) maxId = Math.max(maxId, message.id);
      for (const message of messages) {
        if (!message.id || used.has(message.id)) {
          maxId += 1;
          message.id = maxId;
        }
        used.add(message.id);
      }
      if (messages.length) {
        this.messages = messages;
        this.#messageId = maxId;
      }
    }

    const draft = localStorage.getItem(DRAFT_KEY);
    if (typeof draft === 'string' && draft) this.draft = draft;

    const asks = readStoredJson(ASKS_KEY, []);
    if (Array.isArray(asks)) {
      this.#draftHistory = asks.filter(item => typeof item === 'string' && item.trim()).slice(0, MAX_ASKS);
    }

    const commands = readStoredJson(COMMANDS_KEY, []);
    if (Array.isArray(commands) && commands.length) {
      this.commandHistory = commands
        .filter(item => item && typeof item.action === 'string' && item.action.trim())
        .map(item => ({
          action: item.action,
          value: item.value ?? null,
          at: item.at ?? '',
          status: item.status || 'requested',
        }))
        .slice(0, 12);
    }
  }

  #serializedMessages() {
    const kept = [];
    for (const message of this.messages.slice(-MAX_MESSAGES)) {
      if (message.role === 'user') {
        const text = String(message.text ?? '');
        if (!text.trim()) continue;
        kept.push({ id: message.id, role: 'user', text });
        continue;
      }
      if (message.role !== 'assistant') continue;
      const text = String(message.text ?? '');
      const bullets = Array.isArray(message.bullets) ? message.bullets.filter(Boolean) : [];
      const timeline = trimTimeline(message.timeline);
      const notice = String(message.notice || '');
      if (!text.trim() && !bullets.length && !notice.trim() && !timeline.length) continue;
      const row = {
        id: message.id,
        role: 'assistant',
        title: message.title || 'OpenCode',
        text,
        bullets,
        notice,
        sources: Array.isArray(message.sources) ? message.sources : [],
      };
      if (timeline.length) row.timeline = timeline;
      kept.push(row);
    }
    return kept;
  }

  #persistThread() {
    try {
      const rows = this.#serializedMessages();
      if (rows.length) localStorage.setItem(THREAD_KEY, JSON.stringify(rows));
      else localStorage.removeItem(THREAD_KEY);
    } catch {
      // Storage full or blocked: the live thread still works.
    }
  }

  #schedulePersistThread() {
    if (this.#persistTimer != null) return;
    this.#persistTimer = window.setTimeout(() => {
      this.#persistTimer = null;
      this.#persistThread();
    }, 350);
  }

  #persistDraft() {
    try {
      if (this.draft) localStorage.setItem(DRAFT_KEY, this.draft);
      else localStorage.removeItem(DRAFT_KEY);
    } catch {
      // Ignore storage failures.
    }
  }

  #schedulePersistDraft() {
    if (this.#draftTimer != null) return;
    this.#draftTimer = window.setTimeout(() => {
      this.#draftTimer = null;
      this.#persistDraft();
    }, 250);
  }

  #persistCommands() {
    try {
      localStorage.setItem(COMMANDS_KEY, JSON.stringify(this.commandHistory.slice(0, 12)));
    } catch {
      // Ignore storage failures.
    }
  }

  #flushLocalState() {
    window.clearTimeout(this.#persistTimer);
    window.clearTimeout(this.#draftTimer);
    this.#persistTimer = null;
    this.#draftTimer = null;
    this.#persistThread();
    this.#persistDraft();
    this.#persistCommands();
  }

  #rememberAsk(question) {
    const clean = String(question ?? '').trim();
    if (!clean) return;
    this.#draftHistory = [clean, ...this.#draftHistory.filter(item => item !== clean)].slice(0, MAX_ASKS);
    this.#historyCursor = -1;
    this.#historyDraft = '';
    try {
      localStorage.setItem(ASKS_KEY, JSON.stringify(this.#draftHistory));
    } catch {
      // Ignore storage failures.
    }
  }

  #announce(text) {
    this.status = String(text ?? '');
  }

  #resetScrollPin() {
    this.#pinned = true;
    if (this.showJump) this.showJump = false;
  }

  /* --------------------------------------------- database suggestions */

  async #refreshDirectory() {
    try {
      const [entities, contacts] = await Promise.all([
        getEntities().catch(() => []),
        getContacts({ limit: 1000 }).catch(() => []),
      ]);
      if (Array.isArray(entities)) this.entities = entities;
      if (Array.isArray(contacts)) this.contacts = contacts;
    } catch {
      // Keep the latest known directory; the omnibar still works offline.
    }
  }

  async #refreshHistory() {
    try {
      const data = await apiGet('/api/commands?limit=24');
      const rows = Array.isArray(data?.commands) ? data.commands : [];
      const next = [];
      const seen = new Set();
      const push = entry => {
        if (!entry?.action) return;
        const value = entry.value ?? null;
        const key = `${entry.action}:${typeof value === 'string' ? value : JSON.stringify(value)}`;
        if (seen.has(key)) return;
        seen.add(key);
        next.push(entry);
      };
      for (const row of rows) {
        push({
          action: String(row?.request?.action ?? '').trim(),
          value: row?.request?.value ?? null,
          at: row?.request?.at ?? '',
          status: row?.status || 'requested',
        });
        if (next.length >= 12) break;
      }
      // Keep local entries the log has not caught up with (offline or pending).
      for (const entry of this.commandHistory) push(entry);
      this.commandHistory = next.slice(0, 12);
      this.#persistCommands();
    } catch {
      // The local optimistic history stays visible if the log is unreachable.
    }
  }

  #logCommand(action, value = null) {
    const name = String(action ?? '').trim();
    if (!name) return;
    const entry = { action: name, value: value ?? null, at: new Date().toISOString() };
    const key = `${name}:${typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value)}`;
    this.commandHistory = [
      entry,
      ...this.commandHistory.filter(
        item => `${item.action}:${typeof item.value === 'string' ? item.value : JSON.stringify(item.value)}` !== key,
      ),
    ].slice(0, 12);
    this.#persistCommands();
    apiPost('/api/commands', { action: name, value: entry.value, source: 'omnibar' })
      .then(() => this.#refreshHistory())
      .catch(() => {
        // The command itself already ran; history sync is best-effort.
      });
  }

  #normalizeCommand(raw) {
    return String(raw ?? '')
      .trim()
      .replace(/^\//, '')
      .replace(/\s+/g, ' ');
  }

  #findApp(term) {
    const needle = String(term ?? '').trim().toLowerCase();
    if (!needle) return null;
    const canonical = canonicalAppId(needle);
    const ranked = apps
      .map(app => ({
        app,
        score: Math.max(
          scoreMatch(app.label, needle) * 1.2,
          scoreMatch(app.id, needle),
          scoreMatch(app.subtitle, needle) * 0.6,
          app.id === canonical ? 1400 : -1,
        ),
      }))
      .filter(item => item.score >= 0)
      .sort((a, b) => b.score - a.score);
    return ranked[0]?.app ?? null;
  }

  #nearApps(term, limit = 3) {
    const needle = String(term ?? '').trim().toLowerCase();
    if (!needle) return [];
    return apps
      .map(app => ({ app, score: scoreMatch(app.label, needle) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(item => item.app);
  }

  #findContact(target) {
    const needle = String(target ?? '').trim().toLowerCase();
    if (!needle) return null;
    const contacts = this.contacts ?? [];
    const exact = contacts.find(item => {
      const id = String(item.id ?? item._id ?? '').toLowerCase();
      const name = String(item.name ?? item.title ?? '').toLowerCase();
      const emails = (item.emails ?? []).map(value => String(value).toLowerCase());
      const phones = (item.phones ?? []).map(value => String(value).toLowerCase());
      return id === needle || name === needle || emails.includes(needle) || phones.includes(needle);
    });
    if (exact) return exact;
    const scored = contacts
      .map(item => {
        const hay = [
          item.name ?? item.title,
          ...(item.phones ?? []),
          ...(item.emails ?? []),
          ...(item.urls ?? []),
        ]
          .filter(Boolean)
          .join(' ');
        return { item, score: Math.max(scoreMatch(item.name ?? item.title, needle), scoreMatch(hay, needle) * 0.6) };
      })
      .filter(entry => entry.score >= 0)
      .sort((a, b) => b.score - a.score);
    return scored[0]?.item ?? null;
  }

  #findEntity(target) {
    const needle = String(target ?? '').trim().toLowerCase();
    if (!needle) return null;
    const entities = this.entities ?? [];
    const contacts = this.contacts ?? [];
    const byId = entities.find(entity => String(entity.id).toLowerCase() === needle);
    if (byId) return byId;
    const exact = entities.find(entity => String(entity.name || '').toLowerCase() === needle);
    if (exact) return exact;
    const endpointMatch = entities.find(entity =>
      (entity.endpoints ?? []).some(
        endpoint =>
          String(endpoint.id ?? '').toLowerCase() === needle ||
          String(endpoint.label ?? '').toLowerCase() === needle,
      ),
    );
    if (endpointMatch) return endpointMatch;
    const contact = this.#findContact(needle);
    if (contact) {
      const linked = entities.find(
        entity => entity.contactId === contact.id || (contact.entityId && entity.id === contact.entityId),
      );
      if (linked) return linked;
    }
    const candidates = [];
    for (const entity of entities) {
      const score = Math.max(
        scoreMatch(entity.name, needle),
        ...(entity.endpoints ?? []).map(endpoint =>
          Math.max(scoreMatch(endpoint.id, needle), scoreMatch(endpoint.label, needle) * 0.8),
        ),
      );
      if (score >= 0) candidates.push({ entity, score });
    }
    for (const item of contacts) {
      const hay = [
        item.name ?? item.title,
        ...(item.phones ?? []),
        ...(item.emails ?? []),
        ...(item.urls ?? []),
      ]
        .filter(Boolean)
        .join(' ');
      const score = Math.max(scoreMatch(item.name ?? item.title, needle), scoreMatch(hay, needle) * 0.6);
      if (score < 0) continue;
      const linked = entities.find(
        entity => entity.contactId === item.id || (item.entityId && entity.id === item.entityId),
      );
      if (linked) candidates.push({ entity: linked, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.entity ?? null;
  }

  #entityName(value) {
    const entity = this.#findEntity(value);
    if (entity?.name) return entity.name;
    return String(value ?? '').trim();
  }

  #callCandidates(term = '') {
    return searchPhoneCandidates({
      contacts: this.contacts ?? [],
      entities: this.entities ?? [],
      query: term,
      limit: 6,
    });
  }

  async #openPersonCandidate(candidate) {
    if (!candidate) return;
    this.draft = '';
    const target = candidate.entityId
      ? { type: 'open', entityId: candidate.entityId }
      : { type: 'open', contactId: candidate.contactId };
    const opened = await this.#openContextApp('people', target);
    if (!opened) this.#notice(`Could not open ${candidate.name || 'that contact'} in People.`);
  }

  #callSuggestion(candidate) {
    const callable = Boolean(candidate.callable);
    return {
      id: `call:${candidate.key}`,
      label: callable ? `Call ${candidate.name}` : `Open ${candidate.name}`,
      detail: candidate.detail,
      icon: callable ? 'phone' : 'user-circle',
      color: '#58c4a3',
      action: () => {
        if (callable) {
          this.draft = '';
          void this.#invokeCall(candidate.entityId || candidate.name);
        } else {
          this.#openPersonCandidate(candidate);
        }
      },
    };
  }

  #historyLabel(item) {
    if (!item || !item.action) return '';
    const value = item.value == null ? '' : String(item.value).trim();
    switch (item.action) {
      case 'ask':
        return value ? `Ask: ${value}` : '';
      case 'open': {
        if (!value) return '';
        const app = this.#findApp(value);
        return `Open ${app?.label || value}`;
      }
      case 'call':
        return value ? `Call ${this.#entityName(value)}` : '';
      case 'message':
        return value ? `Message ${this.#entityName(value)}` : 'Open messages';
      case 'console':
        return value ? `Console: ${truncateLabel(value)}` : 'Open Console';
      case 'play':
        return 'Play music';
      case 'pause':
        return 'Pause music';
      case 'shade':
        return 'Open notifications';
      default:
        return '';
    }
  }

  #historySuggestion(item) {
    const label = this.#historyLabel(item);
    if (!label) return null;
    return {
      id: `history:${item.action}:${String(item.value ?? '')}`,
      label,
      detail: 'Recent command',
      icon: 'history',
      color: '#8fb8d8',
      action: () => this.#runHistory(item),
    };
  }

  #runHistory(item) {
    const value = item?.value == null ? '' : String(item.value).trim();
    switch (item?.action) {
      case 'ask':
        if (value) {
          this.draft = value;
          void this.submit();
        }
        break;
      case 'open':
        this.#runOpen(value);
        break;
      case 'call':
        if (value) void this.#invokeCall(value);
        break;
      case 'message':
        this.#invokeMessage(value);
        break;
      case 'console':
        this.#runConsole(value);
        break;
      case 'play':
        this.#runPlay();
        break;
      case 'pause':
        this.#runPause();
        break;
      case 'shade':
        this.#openShade();
        break;
      default:
        break;
    }
  }

  #runOpen(target) {
    const app = this.#findApp(target) || this.#findApp(canonicalAppId(target));
    if (!app) return false;
    this.#logCommand('open', app.id);
    this.launchApp(app.id);
    return true;
  }

  #runPlay() {
    this.#logCommand('play', 'music');
    this.launchApp('music', 'play');
  }

  #runPause() {
    this.#logCommand('pause', 'music');
    this.launchApp('music', 'pause');
  }

  #openShade() {
    this.open = false;
    this.osk = false;
    this.panel = '';
    this.#autoOskOpen = false;
    this.#resetScrollPin();
    this.closeMenu();
    this.closeKeyPopup();
    this.#clearKeyPress(false);
    this.#input?.blur();
    this.dispatchEvent(new CustomEvent('orbit-open-shade', { bubbles: true, composed: true }));
  }

  #notice(text) {
    const message = String(text ?? '').trim();
    if (!message) return;
    this.hidden = false;
    this.open = true;
    this.contextId = ORBIT_CONTEXT;
    this.#resetScrollPin();
    this.activeIndex = -1;
    this.#announce(message);
    this.messages = [
      ...this.messages,
      {
        id: (this.#messageId += 1),
        role: 'assistant',
        title: 'Orbit',
        text: message,
        streaming: false,
        sources: [],
      },
    ];
  }

  async #invokeCall(target) {
    const wanted = String(target ?? '').trim();
    if (!wanted) {
      const opened = await this.#openContextApp('people', { type: 'list' });
      if (!opened) this.#notice('Could not open People.');
      return;
    }
    let entity = this.#findEntity(wanted);
    if (!entity) {
      const [candidate] = searchPhoneCandidates({
        contacts: this.contacts ?? [],
        entities: this.entities ?? [],
        query: wanted,
        limit: 1,
      });
      if (candidate?.entity) entity = candidate.entity;
      else if (candidate && !candidate.entityId) {
        this.#notice(
          `${candidate.name} has no Orbit card yet. Open People to add one before calling.`,
        );
        return;
      }
    }
    if (!entity) {
      const contact = this.#findContact(wanted);
      if (contact) {
        this.#notice(
          `${contact.name || contact.title || wanted} has no Orbit card yet. Open People to add one before calling.`,
        );
        return;
      }
      this.#notice(`I could not find a reachable contact matching “${wanted}”.`);
      return;
    }
    const name = entity.name || 'contact';
    if (!entity.endpoints?.length) {
      this.#notice(`${name} has no Orbit card yet. Open People to add one before calling.`);
      return;
    }
    this.#logCommand('call', entity.id);
    try {
      await callEntity(entity.id);
      this.launchApp('people');
    } catch (error) {
      this.#notice(`Could not call ${name}: ${error?.message || error}`);
    }
  }

  async #invokeMessage(target) {
    const wanted = String(target ?? '').trim();
    if (!wanted) {
      this.#logCommand('message', '');
      const opened = await this.#openContextApp('people', { type: 'list' });
      if (!opened) this.#notice('Could not open People.');
      return;
    }
    let entity = this.#findEntity(wanted);
    if (!entity) {
      const [candidate] = searchPhoneCandidates({
        contacts: this.contacts ?? [],
        entities: this.entities ?? [],
        query: wanted,
        limit: 1,
      });
      if (candidate?.entity) entity = candidate.entity;
    }
    if (!entity) {
      const contact = this.#findContact(wanted);
      if (contact) {
        this.#notice(
          `${contact.name || contact.title || wanted} has no Orbit card yet. Open People to add one before messaging.`,
        );
        return;
      }
      this.#notice(`I could not find a contact matching “${wanted}”.`);
      return;
    }
    const name = entity.name || 'contact';
    if (!entity.endpoints?.length) {
      this.#notice(`${name} has no Orbit card yet. Open People to add one before messaging.`);
      return;
    }
    this.#logCommand('message', entity.id);
    const opened = await this.#openContextApp('people', { type: 'message', entityId: entity.id });
    if (!opened) this.#notice(`Could not open ${name} in People.`);
  }

  #runConsole(code) {
    const source = String(code ?? '').trim();
    this.draft = '';
    if (!source) {
      void this.#openContextApp('console').then(opened => {
        if (!opened) this.#notice('Could not open Console.');
      });
      return;
    }
    this.#logCommand('console', source);
    void this.#openContextApp('console', { type: 'run', code: source }).then(opened => {
      if (!opened) this.#notice('Could not run that code in Console.');
    });
  }

  #askOrbit(question) {
    const textValue = String(question ?? '').trim();
    if (!textValue) {
      this.#focusInput();
      return;
    }
    this.draft = '';
    void this.#ask(textValue);
  }

  async #tryCommand(raw) {
    const command = this.#normalizeCommand(raw);
    if (!command) return false;
    const lower = command.toLowerCase();
    const consume = () => {
      this.draft = '';
    };

    const direct = apps.find(
      app => app.label.toLowerCase() === lower || app.id === canonicalAppId(lower) || app.id === lower,
    );
    if (direct) {
      consume();
      this.#runOpen(direct.id);
      return true;
    }

    const openMatch = lower.match(/^(?:open|launch|start)(?:\s+(.+))?$/);
    if (openMatch) {
      const target = (openMatch[1] || '').trim();
      const app = target ? this.#findApp(target) : null;
      if (app) {
        consume();
        this.#runOpen(app.id);
        return true;
      }
      if (target) {
        const near = this.#nearApps(target);
        const hint = near.length
          ? `No app named “${target}”. Did you mean ${near.map(item => item.label).join(' or ')}?`
          : `No app named “${target}”.`;
        this.#notice(hint);
        return true;
      }
    }

    if (/^(?:play|resume)(?:\s+(?:music|mix|songs?|tunes|something|playback))?$/.test(lower)) {
      consume();
      this.#runPlay();
      return true;
    }
    if (/^(?:pause|stop)(?:\s+(?:music|playback|playing|the\s+music))?$/.test(lower)) {
      consume();
      this.#runPause();
      return true;
    }

    const call = lower.match(/^(?:call|dial|phone)(?:\s+(.+))?$/);
    if (call) {
      consume();
      await this.#invokeCall((call[1] || '').trim());
      return true;
    }

    const text = lower.match(/^(?:text|sms|message)(?:\s+(.+))?$/);
    if (text) {
      consume();
      await this.#invokeMessage((text[1] || '').trim());
      return true;
    }

    if (/^(?:notifications|shade|quick settings|toggle shade)$/.test(lower)) {
      consume();
      this.#logCommand('shade', null);
      this.#openShade();
      return true;
    }

    return false;
  }

  /** Dragging the pill (or spine chrome) down slides it out of the way. */
  #startDrag = event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('input, button')) return;
    if (!this.open) return;
    const startY = event.clientY;
    let dy = 0;
    this.dragging = true;
    this.dragY = 0;
    const move = e => {
      dy = Math.max(0, e.clientY - startY);
      this.dragY = dy;
    };
    const end = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      this.dragging = false;
      this.dragY = 0;
      if (dy > 70) this.hide();
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  };

  /* ----------------------------------------------------------- input editing */

  #saveSelection() {
    const input = this.#input;
    if (!input) return;
    const length = this.draft.length;
    const start = Math.max(0, Math.min(input.selectionStart ?? length, length));
    const end = Math.max(start, Math.min(input.selectionEnd ?? start, length));
    this.#savedSelection = { start, end };
  }

  #selection() {
    const input = this.#input;
    const value = this.draft;
    if (input && document.activeElement === input) {
      const start = Math.max(0, Math.min(input.selectionStart ?? value.length, value.length));
      const end = Math.max(start, Math.min(input.selectionEnd ?? start, value.length));
      this.#savedSelection = { start, end };
      return { start, end };
    }
    const saved = this.#savedSelection;
    if (saved) {
      const start = Math.max(0, Math.min(saved.start, value.length));
      const end = Math.max(start, Math.min(saved.end, value.length));
      return { start, end };
    }
    return { start: value.length, end: value.length };
  }

  #normalize(text) {
    return String(text).replace(/\r?\n+/g, ' ');
  }

  #replaceRange(start, end, text) {
    if (this.#historyCursor >= 0) this.#historyCursor = -1;
    if (this.activeIndex >= 0) this.activeIndex = -1;
    const value = this.draft;
    const from = Math.max(0, Math.min(start, value.length));
    const to = Math.max(from, Math.min(end, value.length));
    this.draft = value.slice(0, from) + text + value.slice(to);
    const cursor = from + text.length;
    this.#savedSelection = { start: cursor, end: cursor };
    window.requestAnimationFrame(() => {
      const field = this.#input;
      if (!field) return;
      try {
        if (document.activeElement !== field) field.focus({ preventScroll: true });
        field.setSelectionRange(cursor, cursor);
      } catch {
        // Selection is a nicety, not a requirement.
      }
    });
  }

  insertText(text) {
    const clean = this.#normalize(text);
    const range = this.#selection();
    const input = this.#input;
    if (input && document.activeElement !== input) {
      input.focus({ preventScroll: true });
    }
    this.#replaceRange(range.start, range.end, clean);
  }

  pressChar(char) {
    const upper = this.layer === 'abc' && this.shift && LETTER_CHAR.test(char);
    this.insertText(upper ? char.toLocaleUpperCase() : char);
    if (upper) {
      this.shift = false;
      }
  }

  pressBackspace() {
    const input = this.#input;
    const { start, end } = this.#selection();
    if (input && document.activeElement !== input) {
      input.focus({ preventScroll: true });
    }
    const value = this.draft;
    if (start === 0 && end === 0) return;
    const from = start === end ? start - 1 : start;
    this.#replaceRange(from, end, '');
  }

  deleteForward() {
    const input = this.#input;
    const { start, end } = this.#selection();
    if (input && document.activeElement !== input) {
      input.focus({ preventScroll: true });
    }
    const value = this.draft;
    if (start === end && start >= value.length) return;
    this.#replaceRange(start, start === end ? Math.min(value.length, end + 1) : end, '');
  }

  moveCaret(direction) {
    const input = this.#input;
    if (!input) return;
    const value = this.draft;
    const { start, end } = this.#selection();
    if (document.activeElement !== input) input.focus({ preventScroll: true });
    let pos;
    if (direction === 'home') pos = 0;
    else if (direction === 'end') pos = value.length;
    else if (start !== end) pos = direction < 0 ? start : end;
    else pos = Math.max(0, Math.min(value.length, start + direction));
    this.#savedSelection = { start: pos, end: pos };
    try {
      input.setSelectionRange(pos, pos);
    } catch {
      // Ignore caret placement failures.
    }
  }

  cycleLayer() {
    this.layer = this.layer === 'abc' ? 'num' : this.layer === 'num' ? 'sym' : 'abc';
    this.shift = false;
    this.panel = '';
    this.closeKeyPopup();
  }

  setLayer(layer) {
    this.layer = layer;
    this.shift = false;
  }

  toggleShift() {
    this.shift = !this.shift;
  }

  /* ----------------------------------------------------------- key presses */

  keyLabel(char) {
    const action = ACTION_CHARS[char];
    if (action) return action.label;
    if (this.layer === 'abc' && LETTER_CHAR.test(char)) return char.toUpperCase();
    return char;
  }

  popupLabel(option) {
    if (this.layer === 'abc' && /\p{L}/u.test(option)) return option.toLocaleUpperCase();
    return option;
  }

  #beginKeyPress(event, spec) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    const input = this.#input;
    if (input && document.activeElement !== input) input.focus({ preventScroll: true });
    this.#clearKeyPress(false);
    if (this.popup) this.popup = null;
    this.closeMenu();

    const press = {
      spec,
      startX: event.clientX,
      startY: event.clientY,
      button: event.currentTarget,
      holdTimer: null,
      repeatTimer: null,
      repeatInterval: null,
      popupChar: null,
      done: false,
      canceled: false,
    };
    this.#press = press;

    const alternates = spec.type === 'char' ? (KEY_ALTERNATES[spec.char] ?? []) : [];
    if (spec.type === 'char' && alternates.length) {
      press.holdTimer = window.setTimeout(() => {
        if (this.#press !== press || press.canceled) return;
        const options = [spec.char, ...alternates];
        const rect = press.button.getBoundingClientRect();
        const half = Math.min((options.length * 42 + 20) / 2, window.innerWidth / 2 - 8);
        const x = Math.max(half + 8, Math.min(window.innerWidth - half - 8, rect.left + rect.width / 2));
        this.popup = { char: spec.char, options, active: spec.char, x, y: Math.max(56, rect.top - 8) };
        press.popupChar = spec.char;
        navigator.vibrate?.(8);
      }, 360);
    } else if (spec.type === 'char') {
      this.performKey(spec);
      press.done = true;
    } else if (spec.repeat) {
      this.performKey(spec);
      press.repeatTimer = window.setTimeout(() => {
        press.repeatInterval = window.setInterval(() => this.performKey(spec), 55);
      }, 420);
    } else {
      this.performKey(spec);
      press.done = true;
    }

    press.onMove = e => {
      if (this.#press !== press) return;
      if (press.popupChar) {
        const target = document.elementFromPoint(e.clientX, e.clientY);
        const alt = target instanceof Element ? target.closest('.okb-alt') : null;
        const value = alt?.dataset.char;
        if (value && value !== this.popup?.active) {
          this.popup = { ...this.popup, active: value };
        }
      } else if (Math.hypot(e.clientX - press.startX, e.clientY - press.startY) > 16) {
        window.clearTimeout(press.holdTimer);
        press.holdTimer = null;
        if (spec.type === 'char') press.canceled = true;
      }
    };
    press.onUp = e => this.#clearKeyPress(e.type === 'pointerup');

    window.addEventListener('pointermove', press.onMove, true);
    window.addEventListener('pointerup', press.onUp, true);
    window.addEventListener('pointercancel', press.onUp, true);
  }

  #clearKeyPress(commit) {
    const press = this.#press;
    if (!press) return;
    this.#press = null;
    window.removeEventListener('pointermove', press.onMove, true);
    window.removeEventListener('pointerup', press.onUp, true);
    window.removeEventListener('pointercancel', press.onUp, true);
    window.clearTimeout(press.holdTimer);
    window.clearTimeout(press.repeatTimer);
    window.clearInterval(press.repeatInterval);

    const popup = press.popupChar && this.popup ? this.popup : null;
    if (popup) this.popup = null;
    if (commit && !press.canceled) {
      if (popup) {
        this.performKey({ type: 'char', char: popup.active });
      } else if (press.spec.type === 'char' && !press.done) {
        this.performKey(press.spec);
      }
    }
  }

  performKey(spec) {
    if (spec.type === 'char') {
      this.pressChar(spec.char);
      return;
    }
    switch (spec.action) {
      case 'backspace':
        this.pressBackspace();
        break;
      case 'delete':
        this.deleteForward();
        break;
      case 'left':
        this.moveCaret(-1);
        break;
      case 'right':
        this.moveCaret(1);
        break;
      case 'up':
        this.moveCaret('home');
        break;
      case 'down':
        this.moveCaret('end');
        break;
      case 'tab':
        this.insertText('  ');
        break;
      case 'enter':
        this.submit();
        break;
      case 'escape':
        this.#dismiss();
        break;
      case 'shift':
        this.toggleShift();
        break;
      case 'layer':
        this.cycleLayer();
        break;
      default:
        break;
    }
  }

  openKeyPopupFromElement(button, char) {
    const alternates = KEY_ALTERNATES[char] ?? [];
    if (!alternates.length) return;
    this.closeMenu();
    const rect = button.getBoundingClientRect();
    const options = [char, ...alternates];
    const half = Math.min((options.length * 42 + 20) / 2, window.innerWidth / 2 - 8);
    const x = Math.max(half + 8, Math.min(window.innerWidth - half - 8, rect.left + rect.width / 2));
    this.popup = { char, options, active: char, x, y: Math.max(56, rect.top - 8) };
  }

  closeKeyPopup() {
    if (!this.popup) return;
    this.popup = null;
  }

  /* ---------------------------------------------------------- scroll and keys */

  #onThreadScroll = event => {
    const el = event.currentTarget;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distance < 28;
    this.#pinned = pinned;
    const show = !pinned && el.scrollHeight > el.clientHeight + 48;
    if (this.showJump !== show) this.showJump = show;
  };

  #jumpToLatest() {
    this.#pinned = true;
    if (this.showJump) this.showJump = false;
    const el = this.#thread;
    if (el) el.scrollTop = el.scrollHeight;
  }

  /** Keep streaming thinking text pinned to its newest line inside the 5-line window. */
  #scrollThinking() {
    window.requestAnimationFrame(() => {
      for (const node of this.querySelectorAll('.om-tl-think.streaming')) {
        node.scrollTop = node.scrollHeight;
      }
    });
  }

  #scrollActiveSuggestion() {
    window.requestAnimationFrame(() => {
      if (this.activeIndex < 0) return;
      const node = this.querySelector(`#om-suggest-${this.activeIndex}`);
      node?.scrollIntoView({ block: 'nearest' });
    });
  }

  #recallAsk(step) {
    const list = this.#draftHistory;
    if (!list.length) return false;
    const input = this.#input;
    const caretAtStart = !input || (input.selectionStart ?? 0) === 0;
    if (step < 0) {
      if (!caretAtStart || this.#historyCursor >= list.length - 1) return false;
      if (this.#historyCursor < 0) this.#historyDraft = this.draft;
      this.#historyCursor += 1;
      this.#setDraftFromRecall(list[this.#historyCursor]);
      return true;
    }
    if (this.#historyCursor < 0) return false;
    this.#historyCursor -= 1;
    this.#setDraftFromRecall(
      this.#historyCursor < 0 ? this.#historyDraft : list[this.#historyCursor],
    );
    return true;
  }

  #setDraftFromRecall(text) {
    this.activeIndex = -1;
    this.draft = text;
    const end = text.length;
    this.#savedSelection = { start: end, end };
    window.requestAnimationFrame(() => this.#focusInput());
  }

  /* -------------------------------------------------------------- suggestions */

  get suggestions() {
    const parsed = parseModeInput(this.draft);
    if (parsed.explicit) return this.#modeSuggestions(parsed);
    return this.#defaultSuggestions(this.draft);
  }

  #defaultSuggestions(rawInput, { includeEmpty = false } = {}) {
    const raw = this.#normalizeCommand(rawInput);
    if (!raw && !includeEmpty) return [];
    const query = raw.toLowerCase();
    if (
      query.includes('?') &&
      !/^(?:open|launch|start|call|dial|phone|text|sms|message)\b/.test(query)
    ) {
      return [];
    }

    const out = [];
    const seen = new Set();
    const add = item => {
      if (!item?.id || seen.has(item.id)) return;
      seen.add(item.id);
      out.push(item);
    };

    const call = query.match(/^(?:call|dial|phone)(?:\s+(.*))?$/);
    if (call) {
      const term = (call[1] || '').trim();
      const candidates = this.#callCandidates(term);
      for (const candidate of candidates) add(this.#callSuggestion(candidate));
      if (!term && !candidates.length) {
        add({
          id: 'people:call',
          label: 'Open People',
          detail: 'No callable contacts loaded yet',
          icon: 'phone',
          color: '#58c4a3',
          action: () => void this.#openContextApp('people', { type: 'list' }),
        });
      }
    }

    const text = query.match(/^(?:text|sms|message)(?:\s+(.*))?$/);
    if (text) {
      const term = (text[1] || '').trim();
      const candidates = term
        ? searchHandleCandidates({
            contacts: this.contacts ?? [],
            entities: this.entities ?? [],
            query: term,
            limit: 6,
          })
        : [];
      for (const candidate of candidates) {
        add({
          id: `message:${candidate.key}`,
          label: `Message ${candidate.name}`,
          detail: candidate.detail,
          icon: 'message-circle',
          color: '#6aa9e8',
          action: () => {
            this.draft = '';
            void this.#invokeMessage(candidate.entityId || candidate.name);
          },
        });
      }
      if (!candidates.length) {
        add({
          id: `people:text:${term}`,
          label: term ? `Message “${term}”` : 'New message',
          detail: term
            ? 'No loaded contact matches — check People before sending'
            : 'Open People and find a conversation',
          icon: 'message-circle',
          color: '#6aa9e8',
          action: () => void this.#invokeMessage(term),
        });
      }
    }

    if (/^(?:play|resume)(?:\s|$)/.test(query)) {
      add({
        id: 'music:play',
        label: 'Play music',
        detail: 'Open Music and start playing',
        icon: 'player-play',
        color: '#d47bd1',
        action: () => this.#runPlay(),
      });
    }
    if (/^(?:pause|stop)(?:\s|$)/.test(query)) {
      add({
        id: 'music:pause',
        label: 'Pause music',
        detail: 'Open Music',
        icon: 'player-pause',
        color: '#d47bd1',
        action: () => this.#runPause(),
      });
    }

    const openCommand = query.match(/^(?:open|launch|start)(?:\s+(.*))?$/);
    const term = openCommand ? (openCommand[1] || '').trim() : query;
    if (!query || openCommand || !/^(?:play|resume|pause|stop)\b/.test(query)) {
      const matches = apps
        .map(app => ({
          app,
          score: term
            ? Math.max(
                scoreMatch(app.label, term) * 1.2,
                scoreMatch(app.id, term),
                scoreMatch(app.subtitle, term) * 0.6,
              )
            : 0,
        }))
        .filter(item => item.score >= 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, openCommand ? 5 : includeEmpty && !term ? 6 : 3)
        .map(item => item.app);
      for (const app of matches) {
        add({
          id: `app:${app.id}`,
          label: `Open ${app.label}`,
          detail: app.subtitle,
          icon: app.icon,
          color: app.color,
          action: () => this.#runOpen(app.id),
        });
      }
    }

    if (!call && !text) {
      const historyMatches = [];
      for (const item of this.commandHistory) {
        const label = this.#historyLabel(item);
        if (!label) continue;
        const score = Math.max(
          scoreMatch(label, query),
          scoreMatch(`${item.action} ${String(item.value ?? '')}`, query) * 0.8,
        );
        if (score < 0) continue;
        historyMatches.push({ item, score });
      }
      historyMatches.sort((a, b) => b.score - a.score);
      for (const { item } of historyMatches) {
        add(this.#historySuggestion(item));
        if (out.length >= 8) break;
      }
    }

    return out.slice(0, 8);
  }

  #modeSuggestions(parsed) {
    const query = parsed.query;
    const out = [];
    const seen = new Set();
    const add = item => {
      if (!item?.id || seen.has(item.id)) return;
      seen.add(item.id);
      out.push(item);
    };

    if (parsed.modeId === 'commands') {
      return this.#defaultSuggestions(query, { includeEmpty: true }).slice(0, 8);
    }

    if (parsed.modeId === 'orbit') {
      if (query) {
        add({
          id: `orbit:ask:${query.toLowerCase()}`,
          label: `Ask Orbit: ${truncateLabel(query, 72)}`,
          detail: 'Send to the assistant',
          icon: 'sparkles',
          color: '#73b9a2',
          action: () => this.#askOrbit(query),
        });
      }
      const asks = searchAskHistory(this.#draftHistory, query, query ? 4 : 6);
      for (const ask of asks) {
        if (query && ask.trim().toLowerCase() === query.toLowerCase()) continue;
        add({
          id: `orbit:history:${ask}`,
          label: `Ask again: ${truncateLabel(ask, 72)}`,
          detail: 'Recent ask',
          icon: 'history',
          color: '#8fb8d8',
          action: () => this.#askOrbit(ask),
        });
      }
      if (!query && !asks.length) {
        for (const example of EXAMPLES) {
          add({
            id: `orbit:example:${example}`,
            label: truncateLabel(example, 76),
            detail: 'Example prompt',
            icon: 'sparkles',
            color: '#73b9a2',
            action: () => this.#askOrbit(example),
          });
        }
      }
      return out.slice(0, 8);
    }

    if (parsed.modeId === 'console') {
      if (query) {
        add({
          id: `console:run:${query}`,
          label: `Run in Console: ${truncateLabel(query, 56)}`,
          detail: 'Evaluate JavaScript in this window',
          icon: 'terminal',
          color: '#4f8f7d',
          action: () => this.#runConsole(query),
        });
      } else {
        add({
          id: 'console:open',
          label: 'Open Console',
          detail: 'Evaluate JavaScript in this window',
          icon: 'terminal',
          color: '#4f8f7d',
          action: () => void this.#openContextApp('console'),
        });
      }
      const history = searchConsoleHistory(getConsoleHistory(), query, 6);
      history.forEach((code, index) => {
        if (query && code === query) return;
        add({
          id: `console:history:${index}`,
          label: `Run: ${truncateLabel(code, 60)}`,
          detail: 'Console history',
          icon: 'history',
          color: '#4f8f7d',
          action: () => this.#runConsole(code),
        });
      });
      return out.slice(0, 8);
    }

    if (parsed.modeId === 'phone') {
      const candidates = searchPhoneCandidates({
        contacts: this.contacts ?? [],
        entities: this.entities ?? [],
        query,
        limit: 8,
      });
      for (const candidate of candidates) add(this.#callSuggestion(candidate));
      return out.slice(0, 8);
    }

    if (parsed.modeId === 'handle') {
      const candidates = searchHandleCandidates({
        contacts: this.contacts ?? [],
        entities: this.entities ?? [],
        query,
        limit: 8,
      });
      for (const candidate of candidates) {
        add({
          id: `handle:${candidate.key}`,
          label: `Open ${candidate.name}`,
          detail: candidate.detail,
          icon: 'user-circle',
          color: '#6aa9e8',
          action: () => this.#openPersonCandidate(candidate),
        });
      }
      return out.slice(0, 8);
    }

    return [];
  }

  #searchTerm() {
    const parsed = parseModeInput(this.draft);
    const raw = parsed.query.toLowerCase();
    if (!raw) return '';
    const verb = raw.match(/^(?:open|launch|start|call|dial|phone|text|sms|message)\s+(.*)$/);
    return (verb ? verb[1] : raw).trim();
  }

  /* ---------------------------------------------------------------- actions */

  launchApp(id, action = '') {
    this.hidden = false;
    this.open = false;
    this.osk = false;
    this.panel = '';
    this.draft = '';
    this.activeIndex = -1;
    this.#resetScrollPin();
    this.closeMenu();
    this.closeKeyPopup();
    this.#clearKeyPress(false);
    this.dispatchEvent(new CustomEvent('orbit-launch', { detail: { id, action }, bubbles: true, composed: true }));
  }

  async submit() {
    const question = this.draft.trim();
    if (!question || this.busy) return;
    this.activeIndex = -1;
    const parsed = parseModeInput(question);
    if (parsed.explicit) {
      await this.#submitMode(parsed);
      return;
    }
    if (this.contextId !== ORBIT_CONTEXT) this.setContext(ORBIT_CONTEXT);

    if (await this.#tryCommand(question)) return;
    await this.#ask(question);
  }

  async #submitMode(parsed) {
    const query = parsed.query;
    if (parsed.modeId === 'orbit') {
      if (!query) {
        this.#focusInput();
        return;
      }
      if (this.contextId !== ORBIT_CONTEXT) this.setContext(ORBIT_CONTEXT);
      this.#askOrbit(query);
      return;
    }
    if (parsed.modeId === 'console') {
      this.#runConsole(query);
      return;
    }
    if (parsed.modeId === 'phone') {
      this.draft = '';
      if (!query) {
        const opened = await this.#openContextApp('people', { type: 'list' });
        if (!opened) this.#notice('Could not open People.');
        return;
      }
      await this.#invokeCall(query);
      return;
    }
    if (parsed.modeId === 'handle') {
      this.draft = '';
      if (!query) {
        const opened = await this.#openContextApp('people', { type: 'list' });
        if (!opened) this.#notice('Could not open People.');
        return;
      }
      const [match] = searchHandleCandidates({
        contacts: this.contacts ?? [],
        entities: this.entities ?? [],
        query,
        limit: 1,
      });
      if (!match) {
        this.#notice(`No contact or handle matching “${query}”.`);
        return;
      }
      const opened = await this.#openContextApp('people', {
        type: 'open',
        ...(match.entityId ? { entityId: match.entityId } : { contactId: match.contactId }),
      });
      if (!opened) this.#notice(`Could not open ${match.name} in People.`);
      return;
    }
    if (parsed.modeId === 'commands') {
      if (!query) {
        this.#notice('Type an app or command after /. Try /settings, /play or /call <name>.');
        return;
      }
      if (this.contextId !== ORBIT_CONTEXT) this.setContext(ORBIT_CONTEXT);
      this.draft = '';
      if (await this.#tryCommand(query)) return;
      this.#notice(`No app or command matches “${query}”. Try /settings, /play or /call <name>.`);
    }
  }

  /** Re-run the question behind an assistant message. */
  async retryMessage(id) {
    if (this.busy) return;
    const index = this.messages.findIndex(message => message.id === id);
    if (index < 0) return;
    if (this.contextId !== ORBIT_CONTEXT) this.setContext(ORBIT_CONTEXT);
    const question = [...this.messages.slice(0, index)]
      .reverse()
      .find(message => message.role === 'user' && String(message.text || '').trim())?.text;
    if (!question) return;
    this.messages = this.messages.slice(0, index);
    this.open = true;
    this.hidden = false;
    this.#resetScrollPin();
    await this.#ask(question, { log: false });
  }

  /** Cancel the in-flight reply, keeping whatever text already streamed in. */
  stop() {
    if (!this.busy) return;
    this.#cancelAssistantRun();
    this.busy = false;
    this.busyLabel = '';
    const target = [...this.messages]
      .reverse()
      .find(message => message.role === 'assistant' && message.streaming);
    if (target) {
      const partial = String(target.text || '').trim();
      const hasTimeline = Array.isArray(target.timeline) && target.timeline.length > 0;
      this.#patchMessage(target.id, {
        streaming: false,
        text: partial || hasTimeline ? target.text : 'Stopped before a reply arrived.',
        timeline: settleTimeline(target.timeline, 'stopped'),
        notice: partial ? 'Stopped — showing the partial reply.' : '',
      });
    }
    this.#announce('Reply stopped.');
    this.requestUpdate();
  }

  copyThread() {
    const lines = this.#serializedMessages().map(message => {
      if (message.role === 'user') return `You: ${message.text}`;
      const body = replyText(message);
      return `${message.title || 'Orbit'}: ${body}${message.notice ? `\n(${message.notice})` : ''}`;
    });
    if (!lines.length) return;
    void this.writeClipboard(lines.join('\n\n'));
  }

  #runSuggestion(item) {
    this.activeIndex = -1;
    this.closeMenu();
    this.closeKeyPopup();
    item.action();
  }

  async #ask(question, { log = true } = {}) {
    this.draft = '';
    this.activeIndex = -1;
    this.contextId = ORBIT_CONTEXT;
    this.osk = false;
    this.open = true;
    this.hidden = false;
    this.panel = '';
    this.#resetScrollPin();
    this.closeMenu();
    this.closeKeyPopup();
    if (log) this.#logCommand('ask', question);
    this.#rememberAsk(question);
    this.messages = [...this.messages, { id: (this.#messageId += 1), role: 'user', text: question }];
    this.busy = true;
    this.busyLabel = 'Asking OpenCode…';
    this.#announce('Asking OpenCode.');
    window.requestAnimationFrame(() => this.#focusInput());

    const assistantId = (this.#messageId += 1);
    this.messages = [
      ...this.messages,
      {
        id: assistantId,
        role: 'assistant',
        title: 'OpenCode',
        text: '',
        timeline: [],
        streaming: true,
        sources: [{ label: 'OpenCode', detail: 'opencode serve' }],
      },
    ];

    this.#streamAbort?.abort();
    const controller = new AbortController();
    this.#streamAbort = controller;
    const runId = (this.#runId += 1);
    let sessionID = readAssistantSession();

    let streamedText = '';
    let fallbackSource = false;
    let fallbackReason = '';
    try {
      const result = await streamAssistantReply({
        question,
        sessionID,
        signal: controller.signal,
        onEvent: (type, data) => {
          if (runId !== this.#runId) return;
          if (type === 'session' && data?.sessionID) {
            sessionID = data.sessionID;
            saveAssistantSession(sessionID);
          } else if (type === 'status') {
            const state = data?.state;
            if (state === 'thinking') this.busyLabel = 'OpenCode is thinking…';
            else if (state === 'streaming') this.busyLabel = 'Streaming reply…';
            else if (state === 'waiting') {
              this.busyLabel = 'Waiting for approval…';
              this.#announce('Waiting for approval.');
            } else if (state === 'tool') {
              const tool = toolPresentation(data?.name);
              this.busyLabel = data?.detail ? `${tool.label} · ${data.detail}` : tool.label;
            }
            this.requestUpdate();
          } else if (type === 'timeline' && data) {
            const message = this.messages.find(item => item.id === assistantId);
            const timeline = applyTimelineEvent(message?.timeline, data);
            if (timeline !== message?.timeline) {
              this.#patchMessage(assistantId, { timeline, streaming: true });
            }
          } else if (type === 'delta' && data?.text) {
            streamedText += data.text;
            this.#patchMessage(assistantId, { text: streamedText, streaming: true });
          } else if (type === 'fallback') {
            fallbackSource = true;
            fallbackReason = String(data?.reason || fallbackReason || '');
            this.#patchMessage(assistantId, {
              title: 'Local fallback',
              sources: [{ label: 'Assistant', detail: 'local fallback' }],
            });
          }
        },
      });
      if (runId !== this.#runId) return;
      const isFallback = Boolean(result.fallback || fallbackSource);
      const text = (result.text || streamedText || 'No text returned.').trim();
      if (result.sessionID) {
        sessionID = result.sessionID;
        saveAssistantSession(sessionID);
      }
      const fallbackAnswer =
        isFallback && result.answer && typeof result.answer === 'object' ? result.answer : null;
      const reason = String(
        result.fallbackReason || fallbackAnswer?.fallbackReason || fallbackReason || '',
      ).trim();
      const finalMessage = this.messages.find(item => item.id === assistantId);
      this.#patchMessage(assistantId, {
        title: isFallback ? fallbackAnswer?.title || 'Local fallback' : 'OpenCode',
        text: fallbackAnswer?.body || text,
        bullets: Array.isArray(fallbackAnswer?.bullets) ? fallbackAnswer.bullets : [],
        timeline: settleTimeline(finalMessage?.timeline, 'done'),
        notice: isFallback
          ? reason
            ? `OpenCode unavailable — ${reason}`
            : 'Showing local fallback answer.'
          : '',
        streaming: false,
        sources: isFallback
          ? fallbackAnswer?.sources || [{ label: 'Assistant', detail: 'local fallback' }]
          : [{ label: 'OpenCode', detail: 'opencode serve' }],
      });
      this.#announce(isFallback ? 'Local fallback reply ready.' : 'Reply ready.');
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || runId !== this.#runId) {
        return;
      }
      let answer = null;
      try {
        answer = await apiPost('/api/assistant', { question, sessionID });
      } catch (fallbackError) {
        const local = buildAnswer(question);
        answer = {
          ...local,
          title: local.title || 'Local fallback',
          body: local.body || String(fallbackError?.message || error?.message || error),
        };
      }
      if (runId !== this.#runId) return;
      const reason = String(
        answer?.fallbackReason || error?.message || error || 'Unknown error',
      ).trim();
      const failedMessage = this.messages.find(item => item.id === assistantId);
      this.#patchMessage(assistantId, {
        title: answer?.title || 'Local fallback',
        text: answer?.body || String(error?.message || error || 'Unknown error'),
        bullets: answer?.bullets || [],
        timeline: settleTimeline(failedMessage?.timeline, 'stopped'),
        notice: `OpenCode unavailable — ${reason}`,
        sources: answer?.sources || [{ label: 'Assistant', detail: 'local fallback' }],
        streaming: false,
      });
      this.#announce('OpenCode unavailable — showing a local fallback.');
    } finally {
      if (runId === this.#runId) {
        this.busy = false;
        this.busyLabel = '';
        if (this.#streamAbort === controller) this.#streamAbort = null;
      }
    }
  }

  /* --------------------------------------------------------------- panels */

  togglePanel(name) {
    if (this.panel === name) {
      this.panel = '';
    } else {
      this.showPanel(name);
      return;
    }
  }

  showPanel(name) {
    this.panel = name;
    this.closeMenu();
    this.closeKeyPopup();
    this.#clearKeyPress(false);
    if (name === 'emoji') {
      this.emojiCategory = this.emojiRecent.length ? 'recent' : 'smileys';
    }
  }

  emojiGroups() {
    const groups = EMOJI_GROUPS.map(group => ({ ...group }));
    if (this.emojiRecent.length) {
      groups.unshift({ id: 'recent', label: 'Recent', emojis: [...this.emojiRecent] });
    }
    return groups;
  }

  pickEmoji(emoji) {
    this.insertText(emoji);
    this.emojiRecent = [emoji, ...this.emojiRecent.filter(item => item !== emoji)].slice(0, 30);
    try {
      localStorage.setItem(EMOJI_RECENT_KEY, JSON.stringify(this.emojiRecent));
    } catch {
      // Storage unavailable: keep the in-memory recent list.
    }
  }

  persistClipboard() {
    try {
      localStorage.setItem(CLIPBOARD_KEY, JSON.stringify(this.clipboardHistory.slice(0, 30)));
    } catch {
      // Storage unavailable: keep the in-memory history.
    }
  }

  rememberClipboard(text) {
    const clean = this.#normalize(text);
    if (!clean.trim()) return;
    const existing = this.clipboardHistory.filter(item => item.text !== clean);
    this.clipboardHistory = [
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text: clean, at: Date.now() },
      ...existing,
    ].slice(0, 30);
    this.persistClipboard();
  }

  captureDocumentSelection() {
    const input = this.#input;
    let text = '';
    if (input && document.activeElement === input) {
      const start = input.selectionStart ?? 0;
      const end = input.selectionEnd ?? start;
      text = this.draft.slice(start, end);
    } else {
      text = window.getSelection?.()?.toString() ?? '';
    }
    if (text.trim()) this.rememberClipboard(text);
  }

  async writeClipboard(text) {
    const clean = this.#normalize(text);
    if (!clean.trim()) return;
    this.rememberClipboard(clean);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(clean);
      } else {
        this.#legacyCopy(clean);
      }
      this.clipboardStatus = 'Copied';
    } catch {
      this.#legacyCopy(clean);
      this.clipboardStatus = 'Copied locally';
    }
  }

  #legacyCopy(text) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    } catch {
      // The internal history still holds the text.
    }
  }

  async readClipboard() {
    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text.trim()) {
          this.rememberClipboard(text);
          return this.#normalize(text);
        }
      }
    } catch {
      // Permission denied or insecure context: fall back to local history.
    }
    return this.clipboardHistory[0]?.text ?? '';
  }

  async pasteIntoInput(start, end) {
    const range = start === undefined ? this.#selection() : { start, end };
    const text = await this.readClipboard();
    if (!text) return;
    this.#replaceRange(range.start, range.end, text);
    this.#focusInput();
  }

  async pasteFromSystem() {
    const text = await this.readClipboard();
    if (text) this.insertText(text);
    this.panel = '';
  }

  useClipboardItem(text) {
    this.insertText(text);
    this.panel = '';
  }

  removeClipboard(id) {
    this.clipboardHistory = this.clipboardHistory.filter(item => item.id !== id);
    this.persistClipboard();
  }

  clearClipboard() {
    this.clipboardHistory = [];
    this.persistClipboard();
  }

  clipboardTime(at) {
    const diff = Date.now() - at;
    if (diff < 60_000) return 'just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  /* ------------------------------------------------------ selection + menu */

  #selectWordAtCaret() {
    const input = this.#input;
    if (!input) return '';
    const value = this.draft;
    let start = input.selectionStart ?? value.length;
    let end = input.selectionEnd ?? start;
    if (start === end) {
      while (start > 0 && WORD_CHAR.test(value[start - 1])) start -= 1;
      while (end < value.length && WORD_CHAR.test(value[end])) end += 1;
      if (start !== end) {
        this.#savedSelection = { start, end };
        try {
          input.setSelectionRange(start, end);
        } catch {
          // Selection is best-effort.
        }
      }
    }
    return value.slice(start, end);
  }

  #selectWordFromPoint(x, y) {
    let node = null;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, y);
      node = pos?.offsetNode ?? null;
      offset = pos?.offset ?? 0;
    } else if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(x, y);
      node = range?.startContainer ?? null;
      offset = range?.startOffset ?? 0;
    }
    if (!node || node.nodeType !== Node.TEXT_NODE) return '';
    const text = node.textContent ?? '';
    let start = offset;
    let end = offset;
    while (start > 0 && WORD_CHAR.test(text[start - 1])) start -= 1;
    while (end < text.length && WORD_CHAR.test(text[end])) end += 1;
    if (start === end) return '';
    try {
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } catch {
      return '';
    }
    return text.slice(start, end);
  }

  #startTextPress(event, kind, text, element) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (kind === 'message' && event.target instanceof Element && event.target.closest('button')) return;
    this.#cancelTextPress();
    const press = { x: event.clientX, y: event.clientY, timer: null, kind, text, element };
    const onMove = e => {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cleanup();
    };
    const cleanup = () => {
      window.clearTimeout(press.timer);
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', cleanup, true);
      window.removeEventListener('pointercancel', cleanup, true);
      if (this.#textPress === press) this.#textPress = null;
    };
    press.cleanup = cleanup;
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', cleanup, true);
    window.addEventListener('pointercancel', cleanup, true);
    press.timer = window.setTimeout(() => {
      cleanup();
      if (press.kind === 'input') this.openInputContextMenu(press.x, press.y, true);
      else this.openMessageContextMenu(press.x, press.y, press.text, press.element, true);
    }, 460);
    this.#textPress = press;
  }

  #cancelTextPress() {
    this.#textPress?.cleanup?.();
    this.#textPress = null;
  }

  openInputContextMenu(x, y, fromLongPress = false) {
    const input = this.#input;
    if (!input) return;
    const fallback = this.#selection();
    if (document.activeElement !== input) {
      input.focus({ preventScroll: true });
      try {
        input.setSelectionRange(fallback.start, fallback.end);
      } catch {
        // Ignore.
      }
    }
    if (fromLongPress) this.#selectWordAtCaret();
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const hasSelection = end > start;
    const items = [];
    if (hasSelection) {
      items.push({ label: 'Cut', icon: 'circle-minus', action: () => this.cutInputSelection() });
      items.push({ label: 'Copy', icon: 'copy', action: () => this.copyInputSelection() });
    }
    items.push({ label: 'Paste', icon: 'file-text', action: () => this.pasteIntoInput() });
    items.push({ label: 'Select all', icon: 'layout-grid', action: () => this.selectAllInput() });
    if (this.draft) items.push({ label: 'Clear', icon: 'trash', danger: true, action: () => this.clearDraft() });
    if (this.messages.length) {
      items.push({ label: 'Copy conversation', icon: 'copy', action: () => this.copyThread() });
      items.push({
        label: 'Clear conversation',
        icon: 'trash',
        danger: true,
        action: () => this.clearThread(),
      });
    }
    this.openMenu(x, y, items);
    if (fromLongPress) navigator.vibrate?.(8);
  }

  openMessageContextMenu(x, y, text, element, fromLongPress = false) {
    this.#menuText = text;
    this.#menuElement = element;
    if (fromLongPress) this.#selectWordFromPoint(x, y);
    const items = [
      {
        label: 'Copy',
        icon: 'copy',
        action: () => {
          const selected = window.getSelection?.()?.toString() ?? '';
          this.writeClipboard(selected || text);
        },
      },
      {
        label: 'Select all',
        icon: 'layout-grid',
        action: () => {
          if (!element) return;
          try {
            const range = document.createRange();
            range.selectNodeContents(element);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
          } catch {
            // Ignore selection failures.
          }
        },
      },
    ];
    this.openMenu(x, y, items);
    if (fromLongPress) navigator.vibrate?.(8);
  }

  openMenu(x, y, items) {
    const width = 208;
    const height = items.length * 40 + 12;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, x - width / 2));
    const top = y - height - 12 > 8 ? y - height - 12 : Math.min(window.innerHeight - height - 8, y + 16);
    this.menu = { x: left, y: top, items };
    this.closeKeyPopup();
  }

  closeMenu() {
    if (!this.menu) return;
    this.menu = null;
  }

  copyInputSelection() {
    const input = this.#input;
    if (!input) return;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const text = this.draft.slice(start, end);
    if (text) this.writeClipboard(text);
    this.#restoreInputSelection(start, end);
  }

  cutInputSelection() {
    const input = this.#input;
    if (!input) return;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const text = this.draft.slice(start, end);
    if (text) this.writeClipboard(text);
    this.#replaceRange(start, end, '');
    window.requestAnimationFrame(() => this.#focusInput());
  }

  selectAllInput() {
    const input = this.#input;
    if (!input) return;
    input.focus({ preventScroll: true });
    this.#savedSelection = { start: 0, end: this.draft.length };
    try {
      input.setSelectionRange(0, this.draft.length);
    } catch {
      // Ignore.
    }
  }

  clearDraft() {
    this.draft = '';
    this.#savedSelection = { start: 0, end: 0 };
    window.requestAnimationFrame(() => this.#focusInput());
  }

  #restoreInputSelection(start, end) {
    const input = this.#input;
    if (!input) return;
    input.focus({ preventScroll: true });
    this.#savedSelection = { start, end };
    try {
      input.setSelectionRange(start, end);
    } catch {
      // Ignore.
    }
  }

  /* --------------------------------------------------------------- fragments */

  #onPointerDown = event => {
    event.stopPropagation();
    const target = event.target instanceof Element ? event.target : null;
    if (this.popup && !target?.closest('.okb-popup')) this.popup = null;
    if (this.menu && !target?.closest('.om-menu')) this.menu = null;
    // Keep focus (and the caret) in the input while pressing any control.
    if (target?.closest('button')) event.preventDefault();
  };

  renderKey(char) {
    const actionSpec = ACTION_CHARS[char];
    const spec = actionSpec ?? { type: 'char', char };
    const label = this.keyLabel(char);
    return html`
      <button
        type="button"
        class=${classMap({ 'okb-key': true, 'okb-glyph': Boolean(actionSpec) })}
        data-key=${char}
        data-key-action=${actionSpec?.action ?? ''}
        aria-label=${actionSpec?.label ?? label}
        @pointerdown=${event => this.#beginKeyPress(event, spec)}
        @contextmenu=${event => {
          event.preventDefault();
          if (!actionSpec) this.openKeyPopupFromElement(event.currentTarget, char);
        }}
      >${label}</button>
    `;
  }

  renderLayerKey() {
    const next = this.layer === 'abc' ? '123' : this.layer === 'num' ? '#+=' : 'ABC';
    return html`
      <button
        type="button"
        class="okb-key okb-mod okb-wide-sm"
        data-action="layer"
        @pointerdown=${event => this.#beginKeyPress(event, { type: 'action', action: 'layer' })}
      >${next}</button>
    `;
  }

  renderShiftKey(wide = true) {
    return html`
      <button
        type="button"
        class=${classMap({
          'okb-key': true,
          'okb-mod': true,
          'okb-glyph': true,
          'okb-wide-lg': wide,
          on: this.shift,
        })}
        data-action="shift"
        aria-label="Shift"
        aria-pressed=${this.shift ? 'true' : 'false'}
        @pointerdown=${event => this.#beginKeyPress(event, { type: 'action', action: 'shift' })}
      >⇧</button>
    `;
  }

  renderBackspace(extraClass = 'okb-wide-lg') {
    return html`
      <button
        type="button"
        class=${`okb-key okb-mod okb-glyph ${extraClass}`.trim()}
        data-action="backspace"
        aria-label="Backspace"
        @pointerdown=${event => this.#beginKeyPress(event, { type: 'action', action: 'backspace', repeat: true })}
      >⌫</button>
    `;
  }

  renderEnter() {
    return html`
      <button
        type="button"
        class="okb-key okb-enter okb-wide-sm"
        data-action="enter"
        aria-label="Send"
        @pointerdown=${event => this.#beginKeyPress(event, { type: 'action', action: 'enter' })}
      >${icon('arrow-up', 15)}</button>
    `;
  }

  renderBank(side) {
    const rows = SPLIT_LAYOUTS[this.layer][side];
    return html`
      <div class=${`okb-bank okb-${side}`} role="group" aria-label=${`On-screen keyboard ${side}`}>
        ${rows.map(row => html`<div class="okb-row">${row.map(char => this.renderKey(char))}</div>`)}
        <div class="okb-row okb-row-bottom">
          ${side === 'left'
            ? html`
                ${this.renderLayerKey()}
                ${this.layer === 'abc' ? this.renderShiftKey() : nothing}
                ${this.layer === 'sym'
                  ? html`
                      <button
                        type="button"
                        class="okb-key okb-mod okb-action"
                        data-action="escape"
                        @pointerdown=${event => this.#beginKeyPress(event, { type: 'action', action: 'escape' })}
                      >Esc</button>
                    `
                  : nothing}
                ${this.renderKey(',')}
              `
            : html`
                ${this.renderKey('.')}
                ${this.renderBackspace()}
                ${this.renderEnter()}
              `}
        </div>
      </div>
    `;
  }

  renderCompact() {
    const rows = COMPACT_LAYOUTS[this.layer];
    return html`
      <div class="okb-compact" role="group" aria-label="On-screen keyboard">
        ${rows.map(
          (row, index) => html`
            <div class="okb-row">
              ${index === 2 && this.layer === 'abc' ? this.renderShiftKey(false) : nothing}
              ${row.map(char => this.renderKey(char))}
              ${index === rows.length - 1 ? this.renderBackspace('okb-back') : nothing}
            </div>
          `,
        )}
        <div class="okb-row okb-row-bottom">
          ${this.renderLayerKey()}
          <button
            type="button"
            class=${classMap({
              'okb-key': true,
              'okb-mod': true,
              'okb-panel-toggle': true,
              on: this.panel === 'emoji',
            })}
            data-panel="emoji"
            aria-label="Emoji"
            @click=${() => this.togglePanel('emoji')}
          >${icon('smile', 14)}</button>
          <button
            type="button"
            class=${classMap({
              'okb-key': true,
              'okb-mod': true,
              'okb-panel-toggle': true,
              on: this.panel === 'clipboard',
            })}
            data-panel="clipboard"
            aria-label="Clipboard"
            @click=${() => this.togglePanel('clipboard')}
          >${icon('copy', 14)}</button>
          <button
            type="button"
            class="okb-key okb-space"
            data-action="space"
            @pointerdown=${event => this.#beginKeyPress(event, { type: 'char', char: ' ' })}
          >space</button>
          ${this.renderEnter()}
        </div>
      </div>
    `;
  }

  renderPanel() {
    if (!this.panel) return nothing;
    return html`
      <div class="okb-panel" role="group" aria-label=${this.panel === 'emoji' ? 'Emoji picker' : 'Clipboard history'}>
        <div class="okb-panel-head">
          <div class="okb-panel-tabs">
            <button
              type="button"
              class=${classMap({ on: this.panel === 'emoji' })}
              data-panel="emoji"
              @click=${() => this.showPanel('emoji')}
            >Emoji</button>
            <button
              type="button"
              class=${classMap({ on: this.panel === 'clipboard' })}
              data-panel="clipboard"
              @click=${() => this.showPanel('clipboard')}
            >Clipboard</button>
          </div>
          <button type="button" class="okb-panel-abc" data-action="panel-close" @click=${() => this.showPanel('')}>
            ${icon('keyboard', 14)} <span>ABC</span>
          </button>
        </div>
        <div class="okb-panel-body">
          ${this.panel === 'emoji' ? this.renderEmojiPanel() : this.renderClipboardPanel()}
        </div>
      </div>
    `;
  }

  renderEmojiPanel() {
    const groups = this.emojiGroups();
    const current = groups.find(group => group.id === this.emojiCategory) ?? groups[0];
    return html`
      <div class="okb-emoji">
        <div class="okb-emoji-cats" role="tablist">
          ${repeat(
            groups,
            group => group.id,
            group => html`
              <button
                type="button"
                role="tab"
                data-emoji-cat=${group.id}
                aria-selected=${current.id === group.id ? 'true' : 'false'}
                class=${classMap({ selected: current.id === group.id })}
                @click=${() => {
                  this.emojiCategory = group.id;
                }}
              >${group.label}</button>
            `,
          )}
        </div>
        ${current.emojis.length
          ? html`
              <div class="okb-emoji-grid" role="group">
                ${repeat(
                  current.emojis,
                  emoji => emoji,
                  emoji => html`
                    <button
                      type="button"
                      class="okb-emoji"
                      data-emoji=${emoji}
                      @click=${() => this.pickEmoji(emoji)}
                    >${emoji}</button>
                  `,
                )}
              </div>
            `
          : html`<p class="okb-panel-empty">Emoji you pick show up here for quick reuse.</p>`}
      </div>
    `;
  }

  renderClipboardPanel() {
    const items = this.clipboardHistory;
    return html`
      <div class="okb-clip">
        <div class="okb-clip-actions">
          <button type="button" class="okb-clip-paste" data-action="clipboard-paste" @click=${() => this.pasteFromSystem()}>
            ${icon('download', 13)} Paste from system
          </button>
          ${items.length
            ? html`<button
                type="button"
                class="okb-clip-clear"
                data-action="clipboard-clear"
                @click=${() => this.clearClipboard()}
              >Clear</button>`
            : nothing}
        </div>
        ${items.length
          ? html`
              <div class="okb-clip-list">
                ${repeat(
                  items,
                  item => item.id,
                  item => html`
                    <div class="okb-clip-item">
                      <button
                        type="button"
                        class="okb-clip-main"
                        data-clipboard=${item.id}
                        @click=${() => this.useClipboardItem(item.text)}
                      >
                        <span class="okb-clip-text">${item.text}</span>
                        <small>${this.clipboardTime(item.at)} · ${item.text.length} chars</small>
                      </button>
                      <button
                        type="button"
                        class="okb-clip-icon"
                        data-action="clipboard-copy"
                        data-clip-id=${item.id}
                        aria-label="Copy again"
                        @click=${() => this.writeClipboard(item.text)}
                      >${icon('copy', 13)}</button>
                      <button
                        type="button"
                        class="okb-clip-icon"
                        data-action="clipboard-remove"
                        data-clip-id=${item.id}
                        aria-label="Remove clip"
                        @click=${() => this.removeClipboard(item.id)}
                      >${icon('x', 13)}</button>
                    </div>
                  `,
                )}
              </div>
            `
          : html`<p class="okb-panel-empty">
              Copy text anywhere and it lands here. Clip a message, a code snippet or a number and paste it back with one tap.
            </p>`}
      </div>
    `;
  }

  #renderInline(text) {
    return inlineParts(text).map(part => {
      if (part.type === 'code') return html`<code class="om-md-code">${part.text}</code>`;
      if (part.type === 'bold') return html`<strong>${part.text}</strong>`;
      if (part.type === 'link') {
        return html`<a class="om-md-link" href=${part.href} target="_blank" rel="noopener noreferrer">${part.text}</a>`;
      }
      return part.text;
    });
  }

  #renderBlock(block) {
    if (block.type === 'code') {
      return html`
        <div class="om-code">
          <div class="om-code-head">
            <span>${block.lang || 'code'}</span>
            <button
              type="button"
              class="om-code-copy"
              data-action="copy-code"
              aria-label="Copy code block"
              @click=${() => void this.writeClipboard(block.text)}
            >${icon('copy', 11)}<span>Copy</span></button>
          </div>
          <pre><code>${block.text}</code></pre>
        </div>
      `;
    }
    if (block.type === 'list') {
      return html`
        <ul class="om-md-list">
          ${block.items.map(item => html`<li>${this.#renderInline(item)}</li>`)}
        </ul>
      `;
    }
    if (block.type === 'heading') {
      return html`<h4 class="om-md-heading">${this.#renderInline(block.text)}</h4>`;
    }
    return html`<p class="om-md-para">${this.#renderInline(block.text)}</p>`;
  }

  renderTimelineEntry(entry, message) {
    if (!entry || typeof entry !== 'object') return nothing;
    if (entry.kind === 'reasoning') {
      const text = String(entry.text ?? '');
      const streaming = entry.status === 'streaming' && Boolean(message.streaming);
      if (!text.trim() && !streaming) return nothing;
      return html`
        <details class=${classMap({ 'om-tl-entry': true, 'om-tl-reasoning': true, streaming })} open>
          <summary class="om-tl-head">
            <span class="om-tl-icon">
              ${streaming
                ? html`<span class="om-spin">${icon('loader-2', 12)}</span>`
                : icon('sparkles', 12)}
            </span>
            <span class="om-tl-label">${streaming ? 'Thinking' : 'Thought'}</span>
            <span class="om-tl-chevron" aria-hidden="true">${icon('chevron-down', 12)}</span>
          </summary>
          ${text
            ? html`<div class=${classMap({ 'om-tl-text': true, 'om-tl-think': true, streaming })}>${text}${streaming
                ? html`<span class="om-caret" aria-hidden="true"></span>`
                : nothing}</div>`
            : nothing}
        </details>
      `;
    }
    if (entry.kind === 'tool') {
      const tool = toolPresentation(entry.name);
      const status = ['running', 'success', 'failed', 'stopped'].includes(entry.status)
        ? entry.status
        : 'running';
      const detail = String(entry.detail ?? '');
      const input = String(entry.input ?? '');
      const output = String(entry.output ?? '');
      const error = String(entry.error ?? '');
      return html`
        <div class=${classMap({ 'om-tl-entry': true, 'om-tl-tool': true, [status]: true })}>
          <div class="om-tl-tool-head">
            <span class="om-tl-tool-icon">${icon(tool.icon, 12)}</span>
            <b class="om-tl-tool-label">${tool.label}</b>
            ${detail ? html`<code class="om-tl-tool-detail">${detail}</code>` : nothing}
            <span class="om-tl-tool-status" aria-label=${`Tool ${status}`}>
              ${status === 'running'
                ? html`<span class="om-spin">${icon('loader-2', 12)}</span>`
                : status === 'success'
                  ? icon('check', 12)
                  : status === 'failed'
                    ? icon('alert-triangle', 12)
                    : icon('circle-minus', 12)}
            </span>
          </div>
          ${error
            ? html`<div class="om-tl-tool-error">${error}</div>`
            : status === 'failed'
              ? html`<div class="om-tl-tool-error">Tool failed.</div>`
              : nothing}
          ${input || output
            ? html`
                <details class="om-tl-tool-details">
                  <summary>${input && output ? 'Input & output' : output ? 'Output' : 'Input'}</summary>
                  ${input
                    ? html`<div class="om-tl-tool-section"><span>Input</span><pre>${input}</pre></div>`
                    : nothing}
                  ${output
                    ? html`<div class="om-tl-tool-section"><span>Output</span><pre>${output}</pre></div>`
                    : nothing}
                </details>
              `
            : nothing}
        </div>
      `;
    }
    if (entry.kind === 'text') {
      const blocks = parseBlocks(String(entry.text ?? ''));
      const streaming = entry.status === 'streaming' && Boolean(message.streaming);
      if (!blocks.length && !streaming) return nothing;
      return html`
        <div class="om-tl-entry om-tl-text om-md">
          ${blocks.map(block => this.#renderBlock(block))}${streaming
            ? html`<span class="om-caret" aria-hidden="true"></span>`
            : nothing}
        </div>
      `;
    }
    return nothing;
  }

  renderTimelineGroup(group, message) {
    if (!group) return nothing;
    if (group.type !== 'tools') return this.renderTimelineEntry(group.entry, message);
    const summary = toolGroupSummary(group.entries);
    const preview = summary.labels.join(' · ');
    return html`
      <details class=${classMap({ 'om-tl-tool-group': true, [summary.status]: true })}>
        <summary class="om-tl-group-head">
          <span class="om-tl-group-icon">
            ${summary.status === 'running'
              ? html`<span class="om-spin">${icon('loader-2', 12)}</span>`
              : summary.status === 'failed'
                ? icon('alert-triangle', 12)
                : summary.status === 'stopped'
                  ? icon('circle-minus', 12)
                  : icon('check', 12)}
          </span>
          <b class="om-tl-group-label">${summary.count} tool calls</b>
          ${preview ? html`<span class="om-tl-group-preview">${preview}</span>` : nothing}
          <span class="om-tl-chevron" aria-hidden="true">${icon('chevron-down', 12)}</span>
        </summary>
        <div class="om-tl-group-tools">
          ${group.entries.map(entry => this.renderTimelineEntry(entry, message))}
        </div>
      </details>
    `;
  }

  messageView(message) {
    const text = String(message.text ?? '');
    if (message.role === 'user') {
      return html`
        <div
          class="om-msg user"
          data-role="user"
          @pointerdown=${event => this.#startTextPress(event, 'message', text, event.currentTarget)}
          @contextmenu=${event => {
            event.preventDefault();
            this.openMessageContextMenu(event.clientX, event.clientY, text, event.currentTarget);
          }}
        >${text}</div>
      `;
    }
    if (message.role !== 'assistant') return nothing;
    const bullets = Array.isArray(message.bullets) ? message.bullets.filter(Boolean) : [];
    const timeline = Array.isArray(message.timeline) ? message.timeline : [];
    const timelineHasText = timeline.some(
      entry => entry?.kind === 'text' && String(entry.text ?? '').trim(),
    );
    const blocks = timelineHasText ? [] : parseBlocks(text);
    const notice = String(message.notice || '').trim();
    const index = this.messages.findIndex(item => item.id === message.id);
    const canRetry =
      !message.streaming &&
      !this.busy &&
      Array.isArray(message.sources) &&
      message.sources.length > 0 &&
      index > 0 &&
      this.messages.slice(0, index).some(item => item.role === 'user');
    if (!blocks.length && !bullets.length && !notice && !timeline.length) return nothing;
    return html`
      <div
        class=${classMap({
          'om-msg': true,
          assistant: true,
          streaming: Boolean(message.streaming),
        })}
        data-role="assistant"
      >
        ${notice
          ? html`
              <div class="om-msg-notice" role="status">
                ${icon('alert-triangle', 11)}<span>${notice}</span>
              </div>
            `
          : nothing}
        ${timeline.length
          ? html`
              <div class="om-timeline" aria-label="Agent timeline">
                ${repeat(
                  groupTimeline(timeline),
                  group => group.id,
                  group => this.renderTimelineGroup(group, message),
                )}
              </div>
            `
          : nothing}
        ${blocks.length
          ? html`
              <div class="om-msg-text om-md">
                ${blocks.map(block => this.#renderBlock(block))}${message.streaming && !timeline.length
                  ? html`<span class="om-caret" aria-hidden="true"></span>`
                  : nothing}
              </div>
            `
          : nothing}
        ${bullets.length
          ? html`
              <ul class="om-msg-bullets">
                ${bullets.map(item => html`<li>${item}</li>`)}
              </ul>
            `
          : nothing}
        ${!message.streaming && (text.trim() || bullets.length)
          ? html`
              <div class="om-msg-actions">
                <button
                  type="button"
                  class="om-msg-action"
                  data-action="copy-reply"
                  aria-label="Copy reply"
                  title="Copy reply"
                  @click=${() => void this.writeClipboard(replyText(message))}
                >${icon('copy', 12)}</button>
                ${canRetry
                  ? html`
                      <button
                        type="button"
                        class="om-msg-action"
                        data-action="retry-reply"
                        aria-label="Ask again"
                        title="Ask again"
                        @click=${() => void this.retryMessage(message.id)}
                      >${icon('refresh', 12)}</button>
                    `
                  : nothing}
              </div>
            `
          : nothing}
      </div>
    `;
  }

  renderPromptSuggestions() {
    const history = [];
    const seen = new Set();
    for (const item of this.commandHistory) {
      const suggestion = this.#historySuggestion(item);
      if (!suggestion) continue;
      const key = suggestion.label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      history.push(suggestion);
      if (history.length >= 4) break;
    }
    return html`
      <div class="omnibar-suggest quick" aria-label="Recent and quick prompts">
        ${repeat(
          history,
          item => item.id,
          item => html`
            <button
              type="button"
              class="om-match om-prompt"
              data-history=${item.id}
              @click=${() => item.action()}
            >
              <span class="om-match-icon" style=${`--app-color:${item.color}`}>${icon(item.icon, 14)}</span>
              <span><b>${item.label}</b><small>${item.detail}</small></span>
            </button>
          `,
        )}
        ${repeat(
          QUICK_PROMPTS.filter(prompt => !seen.has(prompt.toLowerCase())),
          prompt => prompt,
          prompt => html`
            <button
              type="button"
              class="om-match om-prompt"
              data-prompt=${prompt}
              @click=${() => {
                this.draft = prompt;
                this.submit();
              }}
            >
              <span class="om-match-icon" style="--app-color:var(--accent, #73b9a2)">${icon('sparkles', 14)}</span>
              <span><b>${prompt}</b></span>
            </button>
          `,
        )}
      </div>
    `;
  }

  renderActiveSuggestions() {
    const items = this.suggestions;
    if (!items.length) return nothing;
    const active = this.activeIndex >= 0 && this.activeIndex < items.length ? this.activeIndex : -1;
    const term = this.#searchTerm();
    return html`
      <div class="omnibar-suggest active" id="omnibar-suggestions" role="listbox" aria-label="Suggestions">
        ${items.map(
          (item, index) => html`
            <button
              type="button"
              id=${`om-suggest-${index}`}
              role="option"
              class=${classMap({ 'om-match': true, active: index === active })}
              aria-selected=${index === active ? 'true' : 'false'}
              data-suggest=${item.id}
              @click=${() => this.#runSuggestion(item)}
            >
              <span class="om-match-icon" style=${`--app-color:${item.color}`}>${icon(item.icon, 15)}</span>
              <span>
                <b>${highlightParts(item.label, term).map(part =>
                  part.hit ? html`<mark>${part.text}</mark>` : part.text,
                )}</b>
                <small>${item.detail}</small>
              </span>
            </button>
          `,
        )}
      </div>
    `;
  }

  renderStageSuggestions() {
    if (!this.open || !this.osk || this.panel || this.messages.length || this.busy) return nothing;
    if (this.draft.trim() && !this.suggestions.length) return nothing;
    const suggestions = this.draft.trim() ? this.renderActiveSuggestions() : this.renderPromptSuggestions();
    return html`<div class="omnibar-stage-suggest">${suggestions}</div>`;
  }

  renderThread() {
    if (!this.open) return nothing;
    // While typing with the deck up, the spine already shows prompts and
    // suggestions. Keep the stage clear until there is an actual conversation.
    if (this.osk && !this.messages.length && !this.busy) return nothing;
    const showExamples = this.messages.length === 0 && !this.draft.trim();
    const recent = showExamples
      ? this.commandHistory
          .map(item => this.#historySuggestion(item))
          .filter(Boolean)
          .slice(0, 4)
      : [];
    return html`
      <div class=${classMap({ 'omnibar-thread': true, 'context-hidden': this.contextId !== ORBIT_CONTEXT })}>
        <div
          class="om-thread-scroll"
          @scroll=${this.#onThreadScroll}
          ${ref(element => { this.#thread = element; })}
        >
          ${showExamples
            ? html`
                <div class="om-greeting">
                  <h3>Ask, open, message or call.</h3>
                  <p>Grounded in what is on this device.</p>
                  <p class="om-hint">
                    <kbd>↑</kbd><kbd>↓</kbd> choose · <kbd>Enter</kbd> run · <kbd>Esc</kbd> stop or close
                  </p>
                  <div class="om-suggest">
                    ${EXAMPLES.map(
                      example => html`
                        <button
                          type="button"
                          data-example=${example}
                          @click=${() => {
                            this.draft = example;
                            this.submit();
                          }}
                        >${example}</button>
                      `,
                    )}
                    ${recent.map(
                      item => html`
                        <button
                          type="button"
                          data-history=${item.id}
                          @click=${() => item.action()}
                        >${icon('history', 12)} ${item.label}</button>
                      `,
                    )}
                  </div>
                </div>
              `
            : nothing}
          ${repeat(
            this.messages,
            message => message.id,
            message => this.messageView(message),
          )}
          ${this.renderActiveSuggestions()}
        </div>
        ${this.showJump
          ? html`
              <button
                type="button"
                class="om-jump"
                data-action="jump-latest"
                aria-label="Jump to latest message"
                @click=${() => this.#jumpToLatest()}
              >${icon('chevron-down', 14)}</button>
            `
          : nothing}
      </div>
    `;
  }

  renderContextSurface() {
    if (!this.open) return nothing;
    const appActive = this.contextId !== ORBIT_CONTEXT;
    return html`
      ${this.renderThread()}
      <div
        class="om-app-stack"
        ?hidden=${!appActive}
        ${ref(element => { this.#appStack = element; })}
      ></div>
    `;
  }

  renderContextRail() {
    if (!this.open) return nothing;
    const appContexts = this.contextApps;
    const active = resolveContextId(this.contextId, appContexts);
    const activeApp = active === ORBIT_CONTEXT ? null : appContexts.find(app => app.id === active);
    const label = activeApp?.label || 'Orbit';
    const statusText = this.busy ? this.busyLabel || 'Working…' : label;
    return html`
      <div class="om-context-rail" role="toolbar" aria-label="Omnibar contexts">
        <div class="om-context-heads" role="group" aria-label="Switch context">
          <button
            type="button"
            class=${classMap({
              'om-context-head': true,
              orbit: true,
              active: active === ORBIT_CONTEXT,
              thinking: this.busy,
            })}
            data-context=${ORBIT_CONTEXT}
            aria-label=${this.busy ? `Orbit — ${this.busyLabel || 'working'}` : 'Orbit assistant'}
            aria-pressed=${active === ORBIT_CONTEXT ? 'true' : 'false'}
            title="Orbit"
            @click=${() => this.setContext(ORBIT_CONTEXT)}
          >${icon('sparkles', 15)}</button>
          ${repeat(
            appContexts,
            app => app.id,
            app => html`
              <button
                type="button"
                class=${classMap({ 'om-context-head': true, active: active === app.id })}
                data-context=${app.id}
                style=${`--head-color:${app.color}`}
                aria-label=${app.label}
                aria-pressed=${active === app.id ? 'true' : 'false'}
                title=${`${app.label} · ${app.subtitle}`}
                @click=${() => this.setContext(app.id)}
              >${icon(app.icon, 15)}</button>
            `,
          )}
        </div>
        <span class=${classMap({ 'om-rail-status': true, busy: this.busy })} role="status" aria-live="polite">
          ${this.busy ? html`<span class="om-spin">${icon('loader-2', 12)}</span>` : nothing}
          <span>${statusText}</span>
        </span>
      </div>
    `;
  }

  renderKeyPopup() {
    if (!this.popup) return nothing;
    return html`
      <div class="okb-popup" role="listbox" style=${`left:${this.popup.x}px; top:${this.popup.y}px`}>
        ${this.popup.options.map(
          option => html`
            <button
              type="button"
              class=${classMap({ 'okb-alt': true, active: this.popup.active === option })}
              data-char=${option}
              aria-label=${option}
              @pointerdown=${event => {
                event.preventDefault();
                event.stopPropagation();
                if (this.#press) return;
                this.popup = null;
                this.performKey({ type: 'char', char: option });
                window.requestAnimationFrame(() => this.#focusInput());
              }}
            >${this.popupLabel(option)}</button>
          `,
        )}
      </div>
    `;
  }

  renderMenu() {
    if (!this.menu) return nothing;
    return html`
      <div
        class="om-menu"
        role="menu"
        style=${`left:${this.menu.x}px; top:${this.menu.y}px`}
        @pointerdown=${event => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        ${this.menu.items.map(
          item => html`
            <button
              type="button"
              role="menuitem"
              class=${classMap({ 'om-menu-item': true, danger: Boolean(item.danger) })}
              data-menu=${item.label}
              @click=${() => {
                const action = item.action;
                this.menu = null;
                action();
              }}
            >${item.icon ? icon(item.icon, 15) : nothing}<span>${item.label}</span></button>
          `,
        )}
      </div>
    `;
  }

  render() {
    const shellStyle = this.dragging
      ? styleMap({
          transform: `translateY(${this.dragY}px)`,
          opacity: String(Math.max(0.3, 1 - this.dragY / 260)),
        })
      : styleMap({});
    const inputSuggestions = this.suggestions;
    const activeSuggestion =
      this.activeIndex >= 0 && this.activeIndex < inputSuggestions.length ? this.activeIndex : -1;
    const parsedMode = parseModeInput(this.draft);

    return html`
      <section
        class=${classMap({
          'orbit-omnibar': true,
          inactive: !this.active,
          open: this.open,
          osk: this.osk,
          hidden: this.hidden,
          panel: Boolean(this.panel),
        })}
        data-state=${this.hidden ? 'hidden' : this.osk ? 'osk' : this.open ? 'open' : 'collapsed'}
        data-auto-osk=${this.autoOsk ? 'true' : 'false'}
        data-input-mode=${this.autoOsk ? 'touch' : 'keyboard'}
        data-layer=${this.layer}
        data-panel=${this.panel || 'keys'}
        data-context=${this.contextId}
        data-mode=${parsedMode.explicit ? parsedMode.modeId : 'default'}
        aria-label="Omnibar"
        @pointerdown=${this.#onPointerDown}
        @pointermove=${event => event.stopPropagation()}
        @pointerup=${event => event.stopPropagation()}
        @pointercancel=${event => event.stopPropagation()}
        @touchstart=${event => event.stopPropagation()}
        @touchmove=${event => event.stopPropagation()}
        @touchend=${event => event.stopPropagation()}
        @touchcancel=${event => event.stopPropagation()}
      >
        ${this.renderStatusStrip()}

        <div class="omnibar-dock">
          <div class="omnibar-layer" ${ref(element => { this.#layer = element; })}>
            ${this.renderContextSurface()}
            ${this.renderContextRail()}
            ${this.renderStageSuggestions()}
          </div>

          <div
            class=${classMap({ 'omnibar-shell': true, dragging: this.dragging })}
            style=${shellStyle}
          >
            ${this.renderBank('left')}

            <div class="omnibar-core" @pointerdown=${this.#startDrag}>
              <div class="omnibar-inputrow">
              <div class="omnibar-modes" role="group" aria-label="Omnibar mode">
                ${OMNIBAR_MODES.map(mode => {
                  const active = parsedMode.explicit && parsedMode.modeId === mode.id;
                  return html`
                    <button
                      type="button"
                      class=${classMap({ 'omnibar-mode': true, on: active })}
                      data-mode=${mode.id}
                      data-sigil=${mode.sigil}
                      aria-label=${`${mode.sigil} ${mode.label} — ${mode.description}`}
                      aria-pressed=${active ? 'true' : 'false'}
                      title=${`${mode.sigil} ${mode.label} · ${mode.source}`}
                      @click=${event => {
                        event.preventDefault();
                        event.stopPropagation();
                        this.setMode(mode.sigil);
                      }}
                    >${mode.sigil}</button>
                  `;
                })}
              </div>
              <input
                ${ref(element => { this.#input = element; })}
                type="text"
                inputmode="none"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                data-role="omnibar-input"
                role="combobox"
                aria-label="Omnibar"
                aria-autocomplete="list"
                aria-controls="omnibar-suggestions"
                aria-expanded=${inputSuggestions.length ? 'true' : 'false'}
                aria-activedescendant=${ifDefined(
                  activeSuggestion >= 0 ? `om-suggest-${activeSuggestion}` : undefined,
                )}
                placeholder=${this.inputPlaceholder}
                .value=${live(this.draft)}
                @pointerdown=${event => {
                  this.#inputPress = true;
                  this.#startTextPress(event, 'input', this.draft, this.#input);
                }}
                @click=${() => this.#openFromInput()}
                @contextmenu=${event => {
                  event.preventDefault();
                  this.openInputContextMenu(event.clientX, event.clientY);
                }}
                @input=${event => {
                  this.draft = event.target.value;
                  this.activeIndex = -1;
                  this.#historyCursor = -1;
                  this.#saveSelection();
                  if (!this.open) {
                    this.open = true;
                    this.hidden = false;
                  }
                }}
                @select=${() => this.#saveSelection()}
                @keyup=${() => this.#saveSelection()}
                @blur=${() => this.#saveSelection()}
                @focus=${() => {
                  // A press-and-hold expands the deck on click instead, so the
                  // keyboard never mounts underneath the finger mid-tap.
                  if (this.#inputPress) return;
                  if (!this.open) {
                    this.hidden = false;
                    this.open = true;
                    const auto = this.#refreshAutoOsk();
                    this.osk = auto;
                    this.#autoOskOpen = auto;
                  }
                }}
                @keydown=${event => {
                  if (event.isComposing) return;
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (this.menu) this.closeMenu();
                    else if (this.popup) this.closeKeyPopup();
                    else if (this.panel) this.panel = '';
                    else this.#dismiss();
                    return;
                  }
                  if (event.altKey || event.ctrlKey || event.metaKey) return;
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    const items = this.suggestions;
                    const step = event.key === 'ArrowDown' ? 1 : -1;
                    if (items.length) {
                      event.preventDefault();
                      const current = this.activeIndex >= items.length ? -1 : this.activeIndex;
                      let next = current + step;
                      if (next >= items.length) next = -1;
                      if (next < -1) next = items.length - 1;
                      this.activeIndex = next;
                      this.#scrollActiveSuggestion();
                    } else if (this.#recallAsk(step)) {
                      event.preventDefault();
                    }
                    return;
                  }
                  if (event.key === 'Tab' && !event.shiftKey) {
                    const items = this.suggestions;
                    if (!items.length) return;
                    event.preventDefault();
                    const chosen = items[this.activeIndex] || items[0];
                    if (chosen) this.#runSuggestion(chosen);
                    return;
                  }
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    const items = this.suggestions;
                    const chosen = this.activeIndex >= 0 ? items[this.activeIndex] : null;
                    if (chosen) this.#runSuggestion(chosen);
                    else this.submit();
                  }
                }}
              />
              <button
                type="button"
                class=${classMap({ 'omnibar-tool': true, on: this.osk })}
                data-action="toggle-osk"
                aria-label=${this.osk ? 'Hide keyboard' : 'Show keyboard'}
                aria-pressed=${this.osk ? 'true' : 'false'}
                @click=${() => this.toggleOsk()}
              >${icon('keyboard', 16)}</button>
              ${this.busy
                ? html`
                    <button
                      type="button"
                      class="omnibar-send stop"
                      data-action="stop"
                      aria-label="Stop reply"
                      title="Stop reply (Esc)"
                      @click=${() => this.stop()}
                    >${icon('player-stop', 14)}</button>
                  `
                : html`
                    <button
                      type="button"
                      class="omnibar-send"
                      data-action="send"
                      aria-label="Send"
                      ?disabled=${!this.draft.trim()}
                      @click=${() => this.submit()}
                    >${icon('arrow-up', 16)}</button>
                  `}
              <button
                type="button"
                class=${classMap({ 'omnibar-orb': true, on: this.panel === 'emoji' })}
                data-action="emoji-picker"
                aria-label="Emoji picker"
                aria-pressed=${this.panel === 'emoji' ? 'true' : 'false'}
                @click=${() => this.openEmojiPicker()}
              >${icon('smile', 16)}</button>
            </div>
            ${this.osk
              ? html`
                  <div class="omnibar-spine-actions">
                    <button
                      type="button"
                      class="okb-space"
                      data-action="space"
                      @pointerdown=${event => this.#beginKeyPress(event, { type: 'char', char: ' ' })}
                    >space</button>
                    <button
                      type="button"
                      class=${classMap({ 'okb-tool': true, on: this.panel === 'emoji' })}
                      data-panel="emoji"
                      aria-label="Emoji"
                      @click=${() => this.togglePanel('emoji')}
                    >${icon('smile', 16)}</button>
                    <button
                      type="button"
                      class=${classMap({ 'okb-tool': true, on: this.panel === 'clipboard' })}
                      data-panel="clipboard"
                      aria-label="Clipboard"
                      @click=${() => this.togglePanel('clipboard')}
                    >${icon('copy', 15)}</button>
                    <button
                      type="button"
                      class="okb-hide"
                      data-action="hide-osk"
                      aria-label="Hide keyboard"
                      @click=${() => this.toggleOsk()}
                    >${icon('chevron-down', 15)}</button>
                  </div>
                `
              : nothing}
          </div>

            ${this.renderBank('right')}
            ${this.renderCompact()}
            ${this.renderPanel()}
          </div>
        </div>

        <button
          type="button"
          class=${classMap({ 'omnibar-restore': true, busy: this.busy })}
          data-action="restore"
          aria-label=${this.busy ? 'Show omnibar — reply in progress' : 'Show omnibar'}
          @click=${() => this.restore()}
        >${icon(this.busy ? 'loader-2' : 'sparkles', 13)} <span>${this.busy ? 'Working…' : 'Ask'}</span></button>
        <div class="om-sr" role="status" aria-live="polite" aria-atomic="true">${this.status}</div>
        ${this.renderKeyPopup()}
        ${this.renderMenu()}
      </section>
    `;
  }
}

define('orbit-omnibar', OrbitOmnibar);
