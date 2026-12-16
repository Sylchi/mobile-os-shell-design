import { OrbitElement, html, nothing, define, ref } from './lib/element.js';
import { icon } from './lib/icon.js';
import { buildAnswer } from './lib/assistant.js';
import { apiGet, apiPost } from './lib/api-client.js';

const RESEARCH_STEPS = [
  'Reading local state',
  'Querying MongoDB',
  'Checking system/OpenCode context',
  'Writing answer',
];

const EXAMPLES = [
  'What do you know from my database right now?',
  'Summarize my unread messages',
  'What is on my calendar next?',
  'Show recent OpenCode sessions for this project',
];

const delay = ms => new Promise(resolve => window.setTimeout(resolve, ms));

function getSpeechRecognition() {
  if (typeof window === 'undefined') return undefined;
  return window.SpeechRecognition ?? window.webkitSpeechRecognition;
}

export class AiOverlay extends OrbitElement {
  static properties = {
    open: { type: Boolean },
    onClose: { attribute: false },
  };

  phase = 'idle';
  draft = '';
  messages = [];
  step = 0;
  pending = null;
  state = null;
  stateError = '';

  #body = null;
  #input = null;
  #recognition = null;
  #demoTimer = null;
  #messageId = 0;
  #runToken = 0;
  #wasOpen = false;

  onConnected() {
    this.onCleanup(() => {
      this.#runToken += 1;
      this.#recognition?.abort();
      if (this.#demoTimer !== null) window.clearTimeout(this.#demoTimer);
    });
  }

  updated() {
    if (this.open) {
      window.requestAnimationFrame(() => {
        const body = this.querySelector('.ai-body');
        if (body) body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' });
      });
    }
    if (this.open && !this.#wasOpen) {
      this.#loadState();
      window.setTimeout(() => this.querySelector('.ai-composer input')?.focus(), 280);
    }
    if (!this.open && this.#wasOpen) {
      if (this.phase === 'listening') this.phase = 'idle';
      this.#recognition?.abort();
      this.#recognition = null;
      if (this.#demoTimer !== null) {
        window.clearTimeout(this.#demoTimer);
        this.#demoTimer = null;
      }
    }
    this.#wasOpen = this.open;
  }

  async #loadState() {
    if (this.state || this.stateError) return;
    try {
      this.state = await apiGet('/api/assistant?limit=5');
    } catch (e) {
      this.stateError = String(e?.message || e);
    }
    this.requestUpdate();
  }

  async ask(raw) {
    const question = String(raw ?? '').trim();
    if (!question || this.phase === 'researching') return;
    this.#recognition?.abort();
    this.#recognition = null;
    if (this.#demoTimer !== null) {
      window.clearTimeout(this.#demoTimer);
      this.#demoTimer = null;
    }
    this.messages = [...this.messages, { id: (this.#messageId += 1), role: 'user', text: question }];
    this.draft = '';
    this.step = 0;
    this.pending = question;
    this.phase = 'researching';
    this.requestUpdate();

    const token = ++this.#runToken;
    for (let index = 1; index < RESEARCH_STEPS.length; index += 1) {
      await delay(260);
      if (token !== this.#runToken) return;
      this.step = index;
      this.requestUpdate();
    }

    let answer = null;
    let error = null;
    try {
      answer = await apiPost('/api/assistant', { question });
    } catch (e) {
      error = e;
      // Fallback only when API is unavailable.
      const fallback = buildAnswer(question, new Date());
      answer = { ...fallback, title: fallback.title || 'Local fallback', body: fallback.body || String(e?.message || e) };
    }
    if (token !== this.#runToken) return;

    this.messages = [
      ...this.messages,
      {
        id: (this.#messageId += 1),
        role: 'assistant',
        title: answer?.title || 'Assistant error',
        text: answer?.body || String(error?.message || error || 'Unknown error'),
        bullets: answer?.bullets || (error ? [String(error?.message || error)] : []),
        sources: answer?.sources || [{ label: 'Assistant', detail: error ? 'fallback/local' : 'local' }],
      },
    ];
    this.pending = null;
    this.step = 0;
    this.phase = 'ready';
    this.requestUpdate();
  }

  stopListening() {
    if (this.#demoTimer !== null) {
      window.clearTimeout(this.#demoTimer);
      this.#demoTimer = null;
    }
    this.#recognition?.stop();
    this.#recognition = null;
    if (this.phase === 'listening') this.phase = 'idle';
    this.requestUpdate();
  }

  startListening() {
    if (this.phase === 'listening') {
      this.stopListening();
      return;
    }
    if (this.phase === 'researching') return;
    this.phase = 'listening';
    this.requestUpdate();
    const Speech = getSpeechRecognition();
    if (Speech) {
      try {
        const instance = new Speech();
        instance.lang = 'en-US';
        instance.interimResults = true;
        instance.continuous = false;
        instance.onresult = event => {
          let text = '';
          for (let index = 0; index < event.results.length; index += 1) {
            const result = event.results[index];
            if (result && result[0]) text += result[0].transcript;
          }
          this.draft = text;
          this.requestUpdate();
        };
        instance.onerror = () => {
          if (this.phase === 'listening') this.phase = 'idle';
          this.requestUpdate();
        };
        instance.onend = () => {
          this.#recognition = null;
          if (this.phase === 'listening') this.phase = 'idle';
          this.requestUpdate();
        };
        this.#recognition = instance;
        instance.start();
        return;
      } catch {
        this.phase = 'idle';
      }
    }
    this.#demoTimer = window.setTimeout(() => {
      this.draft = EXAMPLES[Math.floor(Math.random() * EXAMPLES.length)];
      if (this.phase === 'listening') this.phase = 'idle';
      this.#demoTimer = null;
      this.requestUpdate();
    }, 2600);
  }

  get statusLabel() {
    if (this.phase === 'listening') return 'Listening…';
    if (this.phase === 'researching') return RESEARCH_STEPS[this.step];
    if (this.phase === 'ready') return 'Answer ready';
    return 'Ready when you are';
  }

  messageView(message) {
    if (message.role === 'user') return html`<p class="ai-msg user">${message.text}</p>`;
    return html`
      <div class="ai-msg assistant">
        <div class="ai-answer">
          ${message.title ? html`<h3>${message.title}</h3>` : nothing}
          <p>${message.text}</p>
          ${message.bullets
            ? html`<ul>${message.bullets.map(item => html`<li>${item}</li>`)}</ul>`
            : nothing}
          ${message.sources
            ? html`
                <div class="ai-sources">
                  ${message.sources.map(
                    source => html`<span class="ai-source">${icon('globe', 11)} ${source.label} · ${source.detail}</span>`,
                  )}
                </div>
              `
            : nothing}
        </div>
      </div>
    `;
  }

  render() {
    const showGreeting = this.messages.length === 0 && this.phase !== 'researching';
    return html`
      <div
        class=${`ai-overlay ${this.open ? 'open' : ''}`}
        data-phase=${this.phase}
        aria-hidden=${this.open ? 'false' : 'true'}
        ?inert=${!this.open}
      >
        <div class="ai-scrim" @click=${() => this.onClose?.()}></div>
        <section class="ai-panel" role="dialog" aria-modal="true" aria-label="Orbit AI">
          <header class="ai-head">
            <div class="ai-orb"><span class="ai-orb-core"></span></div>
            <div class="ai-title">
              <b>Orbit AI</b>
              <small>${this.statusLabel}</small>
            </div>
            <button class="ai-close" @click=${() => this.onClose?.()} aria-label="Close assistant">${icon('x', 18)}</button>
          </header>

          <div class="ai-body">
            ${showGreeting
              ? html`
                  <div class="ai-greeting">
                    <span class="ai-kicker">${icon('sparkles', 12)} Local context</span>
                    <h2>Ask the OS what it knows.</h2>
                    <p>Answers are grounded in MongoDB, local system state, and OpenCode session history on this machine.</p>
                    ${this.state?.overview?.stats ? html`
                      <div class="ai-sources" style="margin:10px 0 6px">
                        <span class="ai-source">DB · ${this.state.overview.stats.counts.messages.toLocaleString()} msgs</span>
                        <span class="ai-source">Mail · ${this.state.overview.stats.counts.gmail.toLocaleString()}</span>
                        <span class="ai-source">Wiki · ${this.state.overview.stats.counts.wiki.toLocaleString()}</span>
                        <span class="ai-source">Docs · ${this.state.overview.stats.counts.docs.toLocaleString()}</span>
                      </div>` : nothing}
                    ${this.state?.overview?.orbit ? html`
                      <p style="margin:0 0 8px;opacity:.8;font-size:12px">Bus: ${this.state.overview.orbit.commands} commands · ${this.state.overview.orbit.events} events${this.state.overview.daemon ? ` · orbitd ${this.state.overview.daemon.online ? 'online' : 'offline'}` : ''}</p>
                    ` : nothing}
                    ${this.state?.opencode?.sessions?.length ? html`
                      <p style="margin:0 0 8px;opacity:.8;font-size:12px">OpenCode: ${this.state.opencode.sessions[0].id} · ${this.state.opencode.sessions[0].title || 'session'}</p>
                    ` : (this.stateError ? html`<p style="margin:0 0 8px;opacity:.7;font-size:12px">State: ${this.stateError}</p>` : nothing)}
                    <div class="ai-suggest">
                      ${EXAMPLES.map(example => html`<button @click=${() => this.ask(example)}>${example}</button>`)}
                    </div>
                  </div>
                `
              : nothing}

            ${this.messages.map(message => this.messageView(message))}

            ${this.phase === 'researching'
              ? html`
                  <div class="ai-research">
                    ${RESEARCH_STEPS.map(
                      (label, index) => html`
                        <div class=${`ai-step ${index < this.step ? 'done' : index === this.step ? 'active' : ''}`}>
                          <span class="ai-dot">${index < this.step ? icon('check', 9) : nothing}</span>
                          <span>${label}</span>
                        </div>
                      `,
                    )}
                    <div class="ai-shimmer"></div>
                  </div>
                `
              : nothing}

            ${this.phase === 'listening'
              ? html`<div class="ai-wave" aria-hidden="true">
                  ${Array.from({ length: 9 }, (_, index) => html`<span style=${`animation-delay:${index * 90}ms`}></span>`)}
                </div>`
              : nothing}
          </div>

          <form
            class="ai-composer"
            @submit=${event => {
              event.preventDefault();
              this.ask(this.draft);
            }}
          >
            <input
              ${ref(element => {
                this.#input = element;
              })}
              .value=${this.draft}
              @input=${event => {
                this.draft = event.target.value;
                this.requestUpdate();
              }}
              placeholder=${this.phase === 'listening' ? 'Listening…' : 'Ask Orbit anything'}
              aria-label="Ask Orbit AI"
            />
            <button
              type="button"
              class=${`ai-mic ${this.phase === 'listening' ? 'listening' : ''}`}
              @click=${() => this.startListening()}
              aria-label=${this.phase === 'listening' ? 'Stop listening' : 'Start voice input'}
            >${icon('mic', 17)}</button>
            <button
              type="submit"
              class="ai-send"
              ?disabled=${!this.draft.trim() || this.phase === 'researching'}
              aria-label="Send question"
            >${icon('arrow-up', 17)}</button>
          </form>
        </section>
      </div>
    `;
  }
}

define('orbit-ai', AiOverlay);
