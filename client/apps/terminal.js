import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { renderHeader } from './shared.js';
import { TerminalBuffer } from '../lib/terminal-buffer.js';

const CELL_WIDTH = 9;
const CELL_HEIGHT = 18;
const FONT_SIZE = 15;
const FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, monospace';

function encode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function keyBytes(event) {
  if (event.ctrlKey && event.key.length === 1) {
    const code = event.key.toLowerCase().charCodeAt(0) - 96;
    if (code > 0 && code < 27) return new Uint8Array([code]);
  }
  switch (event.key) {
    case 'Enter': return Uint8Array.from([13]);
    case 'Backspace': return Uint8Array.from([127]);
    case 'Tab': return Uint8Array.from([9]);
    case 'Escape': return Uint8Array.from([27]);
    case 'ArrowUp': return Uint8Array.from([27, 91, 65]);
    case 'ArrowDown': return Uint8Array.from([27, 91, 66]);
    case 'ArrowRight': return Uint8Array.from([27, 91, 67]);
    case 'ArrowLeft': return Uint8Array.from([27, 91, 68]);
    case 'Home': return Uint8Array.from([27, 91, 72]);
    case 'End': return Uint8Array.from([27, 91, 70]);
    case 'Delete': return Uint8Array.from([27, 91, 51, 126]);
    case 'PageUp': return Uint8Array.from([27, 91, 53, 126]);
    case 'PageDown': return Uint8Array.from([27, 91, 54, 126]);
    default: break;
  }
  if (event.key.length === 1 && !event.metaKey && !event.altKey) {
    return new TextEncoder().encode(event.key);
  }
  return null;
}

/** Terminal app: local shell or OpenSSH over the shell's own PTY bridge. */
export class TerminalApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
  };

  mode = 'local';
  user = '';
  host = '';
  port = '22';
  status = 'idle';
  error = '';
  config = null;
  socket = null;
  terminal = new TerminalBuffer(80, 24);
  prompt = '';

  async onConnected() {
    this.onCleanup(() => this.#disconnect());
    try {
      const response = await fetch('/api/terminal/config');
      if (response.ok) this.config = await response.json();
    } catch {
      this.config = null;
    }
    this.requestUpdate();
  }

  updated() {
    if (this.status === 'ready' || this.status === 'running') this.#paint();
  }

  #canvas() {
    return this.querySelector('.terminal-canvas');
  }

  #paint() {
    const canvas = this.#canvas();
    if (!canvas) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const context = canvas.getContext('2d');
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.terminal.resize(Math.max(20, Math.floor(width / CELL_WIDTH)),
      Math.max(4, Math.floor(height / CELL_HEIGHT)));
    this.terminal.render(context, { cellWidth: CELL_WIDTH, cellHeight: CELL_HEIGHT, fontFamily: FONT_FAMILY });
  }

  #send(message) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  async connect() {
    this.#disconnect();
    this.error = '';
    this.terminal.reset();
    if (this.mode === 'ssh' && (!this.user.trim() || !this.host.trim())) {
      this.error = 'Enter a user and host.';
      this.requestUpdate();
      return;
    }

    try {
      const response = await fetch('/api/auth/status', { cache: 'no-store' });
      if (response.ok) {
        const status = await response.json();
        if (status.requireUnlock && !status.unlocked) {
          this.error = 'Unlock the shell before opening Terminal.';
          this.status = 'closed';
          this.requestUpdate();
          return;
        }
      }
    } catch {
      // The server-side gate is authoritative; a failed preflight is not fatal.
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/api/terminal/stream`;
    const socket = new WebSocket(url, 'orbit-terminal');
    this.socket = socket;
    this.status = 'connecting';

    socket.onopen = () => {
      this.#send({
        type: 'spawn',
        mode: this.mode,
        user: this.user.trim(),
        host: this.host.trim(),
        port: this.port.trim() || '22',
        term: 'xterm',
        cols: Math.max(20, Math.floor((this.#canvas()?.clientWidth || 600) / CELL_WIDTH)),
        rows: Math.max(4, Math.floor((this.#canvas()?.clientHeight || 400) / CELL_HEIGHT)),
      });
    };

    socket.onmessage = event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'ready') {
        this.status = 'running';
        this.requestUpdate();
        this.#focusInput();
      } else if (message.type === 'output') {
        this.terminal.feed(decodeBase64(message.data));
        this.#paint();
      } else if (message.type === 'error') {
        this.error = message.message || 'Terminal error';
        this.requestUpdate();
      } else if (message.type === 'exit') {
        this.status = 'closed';
        this.terminal.feed(`\r\n[session ended${message.reason ? `: ${message.reason}` : ''}]\r\n`);
        this.#paint();
        this.requestUpdate();
        this.#disconnect();
      }
    };

    socket.onerror = () => {
      this.error = 'The terminal bridge could not be reached.';
      this.status = 'closed';
      this.requestUpdate();
    };

    socket.onclose = () => {
      if (this.status === 'connecting' || this.status === 'running') {
        this.status = 'closed';
        this.requestUpdate();
      }
    };

    this.requestUpdate();
  }

  #disconnect() {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'close' }));
      socket.close();
    } catch {
      /* closing is best effort */
    }
  }

  #focusInput() {
    const input = this.querySelector('.terminal-input');
    if (input) input.focus();
  }

  #keydown(event) {
    const bytes = keyBytes(event);
    if (!bytes) return;
    event.preventDefault();
    if (!this.#send({ type: 'input', data: encode(bytes) })) {
      this.error = 'The terminal is not connected.';
      this.requestUpdate();
    }
  }

  #changeMode(mode) {
    if (this.status === 'running' || this.status === 'connecting') return;
    this.mode = mode;
    this.error = '';
    this.requestUpdate();
  }

  render() {
    const running = this.status === 'running' || this.status === 'connecting';
    return html`
      <div class="flex flex-col h-full" style="min-height:0;background:#08080c;color:#fff">
        ${renderHeader({
          title: 'Terminal',
          subtitle: this.mode === 'ssh' ? 'OpenSSH · remote shell' : 'Local PTY · bash',
          onBack: () => {
            this.#disconnect();
            this.onBack?.();
          },
        })}

        <div class="flex items-center gap-2 px-5 pb-3">
          <div class="flex rounded-xl overflow-hidden" style="border:1px solid #ffffff22">
            <button
              class="px-3 py-2 text-[12px]"
              style=${`background:${this.mode === 'local' ? '#7ee78722' : 'transparent'};color:${this.mode === 'local' ? '#7ee787' : '#ffffffaa'}`}
              @click=${() => this.#changeMode('local')}
            >Local</button>
            <button
              class="px-3 py-2 text-[12px]"
              style=${`background:${this.mode === 'ssh' ? '#7ee78722' : 'transparent'};color:${this.mode === 'ssh' ? '#7ee787' : '#ffffffaa'}`}
              @click=${() => this.#changeMode('ssh')}
            >SSH</button>
          </div>
          ${this.mode === 'ssh' ? html`
            <input
              class="terminal-field"
              aria-label="SSH user"
              placeholder="user"
              .value=${this.user}
              @input=${event => (this.user = event.target.value)}
              style="width:90px"
            />
            <input
              class="terminal-field flex-1"
              aria-label="SSH host"
              placeholder="host"
              .value=${this.host}
              @input=${event => (this.host = event.target.value)}
            />
            <input
              class="terminal-field"
              aria-label="SSH port"
              placeholder="22"
              .value=${this.port}
              @input=${event => (this.port = event.target.value)}
              style="width:64px"
            />
          ` : html`<span class="text-[12px]" style="color:#ffffff70">/bin/bash</span>`}
          ${running
            ? html`<button class="terminal-button" @click=${() => this.#disconnect()}>Disconnect</button>`
            : html`<button class="terminal-button" @click=${() => this.connect()}>Connect</button>`}
        </div>

        ${this.error ? html`<div class="px-5 pb-2 text-[12px]" style="color:#ff8a8a">${this.error}</div>` : nothing}
        ${this.config && !this.config.available
          ? html`<div class="px-5 pb-2 text-[12px]" style="color:#ffd479">The PTY binary is not available on this host.</div>`
          : nothing}

        <div class="relative flex-1 mx-5 mb-5 rounded-2xl overflow-hidden" style="border:1px solid #ffffff18;min-height:0">
          <canvas class="terminal-canvas block w-full h-full" style="background:#0b0b10"></canvas>
          <input
            class="terminal-input absolute inset-0 w-full h-full opacity-0"
            aria-label="Terminal input"
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            spellcheck="false"
            @keydown=${event => this.#keydown(event)}
            @click=${() => this.#focusInput()}
          />
          ${!running ? html`
            <div class="absolute inset-0 grid place-items-center pointer-events-none">
              <div class="text-center">
                <div style="color:#7ee787;font:600 15px ${FONT_FAMILY}">orbit terminal</div>
                <div class="mt-1 text-[12px]" style="color:#ffffff70">
                  ${this.mode === 'ssh' ? 'Connect to a remote SSH host' : 'Connect to a local shell'}
                </div>
              </div>
            </div>
          ` : nothing}
        </div>
      </div>
    `;
  }
}

define('orbit-app-terminal', TerminalApp);
