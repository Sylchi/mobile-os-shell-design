import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { renderHeader } from './shared.js';
import {
  evaluateInWindow,
  formatError,
  formatResult,
} from '../lib/console-eval.js';

// Keep history while navigating between apps (cleared on reload or Clear).
const session = {
  entries: [],
  commands: [],
};
const CONSOLE_HISTORY_KEY = 'orbit-console-history-v1';
let nextId = 0;
const MAX_ENTRIES = 40;
const MAX_COMMANDS = 50;

function readStoredCommands() {
  try {
    const stored = JSON.parse(localStorage.getItem(CONSOLE_HISTORY_KEY) || '[]');
    return Array.isArray(stored)
      ? stored.filter(item => typeof item === 'string' && item.trim()).slice(-MAX_COMMANDS)
      : [];
  } catch {
    return [];
  }
}

function persistCommands(commands) {
  try {
    if (commands.length) localStorage.setItem(CONSOLE_HISTORY_KEY, JSON.stringify(commands.slice(-MAX_COMMANDS)));
    else localStorage.removeItem(CONSOLE_HISTORY_KEY);
  } catch {
    // Storage unavailable: keep the in-memory session history.
  }
}

/** Commands available to the omnibar's Console mode autocomplete. */
export function getConsoleHistory() {
  if (session.commands.length) return [...session.commands];
  return readStoredCommands();
}

/**
 * Console: evaluate JavaScript directly in the shell's window context.
 *
 * Because the app lives in the page, expressions see the same globals, DOM
 * and module stores as the rest of the shell. Input is multiline; Run or
 * Ctrl/Cmd+Enter executes, console output and the return value are captured
 * below. Single expressions, top-level await and explicit `return` work.
 */
export class ConsoleApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  input = '';
  busy = false;
  entries = [];
  commands = [];
  #historyIndex = null;
  #draft = '';

  onConnected() {
    if (!session.commands.length) session.commands = readStoredCommands();
    this.entries = session.entries;
    this.commands = session.commands;
  }

  saveSession() {
    session.entries = this.entries;
    session.commands = this.commands;
    persistCommands(this.commands);
  }

  /** Run or prefill JavaScript routed from the omnibar's Console mode. */
  async applyAction(action) {
    const spec = typeof action === 'string' ? { type: 'run', code: action } : action || {};
    const code = String(spec.code ?? '').trim();
    if (spec.type === 'open' && !code) return;
    if (!code) return;
    this.input = code;
    this.requestUpdate();
    await this.updateComplete;
    await this.run();
  }

  async scrollToEnd() {
    await this.updateComplete;
    const history = this.querySelector('.console-history');
    if (history) history.scrollTop = history.scrollHeight;
  }

  async run() {
    if (this.busy) return;
    const code = this.input;
    if (!code.trim()) return;

    const lastCommand = this.commands[this.commands.length - 1];
    if (lastCommand !== code) {
      this.commands = [...this.commands, code].slice(-MAX_COMMANDS);
    }
    this.#historyIndex = null;
    this.#draft = '';

    const entry = {
      id: `console-${Date.now()}-${++nextId}`,
      code,
      status: 'running',
      logs: [],
      durationMs: null,
      hasResult: false,
      result: '',
      error: '',
    };
    this.entries = [...this.entries, entry].slice(-MAX_ENTRIES);
    this.busy = true;
    this.saveSession();
    this.requestUpdate();
    void this.scrollToEnd();

    const outcome = await evaluateInWindow(code, {
      target: window,
      onConsole: log => {
        entry.logs = [...entry.logs, log];
        this.requestUpdate();
        void this.scrollToEnd();
      },
    });

    const finished = {
      ...entry,
      status: outcome.ok ? 'done' : 'error',
      logs: outcome.logs,
      durationMs: outcome.durationMs,
      hasResult: outcome.ok && outcome.value !== undefined,
      result: outcome.ok && outcome.value !== undefined ? formatResult(outcome.value) : '',
      error: outcome.ok ? '' : formatError(outcome.error),
    };
    this.entries = this.entries
      .map(item => (item.id === entry.id ? finished : item))
      .slice(-MAX_ENTRIES);
    this.busy = false;
    this.saveSession();
    this.requestUpdate();
    void this.scrollToEnd();
  }

  clear() {
    this.entries = [];
    this.commands = [];
    this.#historyIndex = null;
    this.#draft = '';
    this.saveSession();
    this.requestUpdate();
  }

  async setInput(value, caret = 'end') {
    this.input = value;
    this.requestUpdate();
    await this.updateComplete;
    const field = this.querySelector('.console-input');
    if (!field) return;
    field.focus();
    const position = caret === 'start' ? 0 : value.length;
    try {
      field.setSelectionRange(position, position);
    } catch {
      // Some input modes do not expose selection.
    }
  }

  recall(direction) {
    if (!this.commands.length) return;
    if (direction > 0) {
      if (this.#historyIndex === null) {
        this.#draft = this.input;
        this.#historyIndex = this.commands.length - 1;
      } else {
        this.#historyIndex = Math.max(0, this.#historyIndex - 1);
      }
      void this.setInput(this.commands[this.#historyIndex] ?? '');
    } else {
      if (this.#historyIndex === null) return;
      if (this.#historyIndex >= this.commands.length - 1) {
        this.#historyIndex = null;
        void this.setInput(this.#draft);
      } else {
        this.#historyIndex += 1;
        void this.setInput(this.commands[this.#historyIndex] ?? '');
      }
    }
  }

  onInputKeydown(event) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void this.run();
      return;
    }
    if (event.key === 'Escape') {
      event.stopPropagation();
      return;
    }
    const field = event.target;
    if (event.key === 'ArrowUp' && field.selectionStart === 0 && field.selectionEnd === 0) {
      event.preventDefault();
      this.recall(1);
    } else if (
      event.key === 'ArrowDown' &&
      field.selectionStart === field.value.length &&
      field.selectionEnd === field.value.length
    ) {
      event.preventDefault();
      this.recall(-1);
    }
  }

  renderEntry(entry) {
    return html`
      <article class=${`console-entry ${entry.status}`}>
        <div class="console-entry-head">
          <span class="console-prompt" aria-hidden="true">›</span>
          <pre class="console-source">${entry.code}</pre>
          <span class="console-duration">
            ${entry.status === 'running' ? 'Running…' : `${entry.durationMs} ms`}
          </span>
        </div>
        ${entry.logs.length
          ? html`
              <div class="console-stream">
                ${entry.logs.map(
                  log => html`
                    <div class=${`console-line ${log.level}`}>
                      ${log.level !== 'log'
                        ? html`<span class="console-level">${log.level}</span>`
                        : nothing}
                      <pre>${log.text}</pre>
                    </div>
                  `,
                )}
              </div>
            `
          : nothing}
        ${entry.error
          ? html`<pre class="console-error">${entry.error}</pre>`
          : entry.hasResult
            ? html`<pre class="console-result">${entry.result}</pre>`
            : nothing}
      </article>
    `;
  }

  render() {
    return html`
      <div class="app-page console-page">
        ${renderHeader({
          title: 'Console',
          subtitle: 'JavaScript · this window',
          onBack: () => this.onBack?.(),
        })}
        <div class="console-toolbar">
          <span>Global window scope · top-level await supported</span>
          <button
            aria-label="Clear console history"
            ?disabled=${!this.entries.length && !this.commands.length}
            @click=${() => this.clear()}
          >${icon('trash', 14)} Clear</button>
        </div>
        <div class="app-scroll console-history" aria-live="polite">
          ${this.entries.length
            ? this.entries.map(entry => this.renderEntry(entry))
            : html`
                <div class="console-empty">
                  <b>Evaluate JavaScript in this window</b>
                  Runs in the shell's global scope with top-level
                  <code>await</code>. Try <code>document.title</code>,
                  <code>location.href</code> or
                  <code>Object.keys(window).slice(0, 10)</code>.
                </div>
              `}
        </div>
        <div class="console-composer">
          <label class="code-field">
            <span>JavaScript</span>
            <textarea
              class="code-editor console-input"
              spellcheck="false"
              autocapitalize="off"
              autocomplete="off"
              placeholder="document.title"
              .value=${this.input}
              @input=${event => {
                this.input = event.target.value;
              }}
              @keydown=${event => this.onInputKeydown(event)}
            ></textarea>
          </label>
          <div class="console-actions">
            <span class="console-hint">Ctrl/⌘ + Enter · ↑ history</span>
            <button
              class="primary"
              ?disabled=${this.busy}
              @click=${() => this.run()}
            >${this.busy ? 'Running…' : 'Run'}</button>
          </div>
        </div>
      </div>
    `;
  }
}

define('orbit-app-console', ConsoleApp);
