import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { renderHeader, renderLoading, renderEmpty } from './shared.js';
import { apiGet, apiPost } from '../lib/api-client.js';
import { connectBus } from '../lib/bus-client.js';
import { isStaticMode } from '../lib/runtime.js';

const LEVELS = ['all', 'info', 'warn', 'error'];

export class LogsApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };
  tab = 'logs';
  logs = [];
  events = [];
  config = [];
  level = 'all';
  loading = true;
  error = '';
  configKey = '';
  configValue = '';
  saving = false;

  onConnected() {
    this.load();
    this._stop = connectBus({
      onEvent: event => {
        if (this.events.some(item => item.id === event.id)) return;
        this.events = [...this.events, event].slice(-60);
        if (event.type === 'log.appended') {
          const row = {
            id: event.id,
            at: event.at,
            level: event.payload?.level || 'info',
            source: event.source,
            msg: event.payload?.message ?? '',
            data: event.payload?.data ?? {},
          };
          if (this.level === 'all' || row.level === this.level) {
            this.logs = [...this.logs, row].slice(-120);
          }
        }
        this.requestUpdate();
      },
    });
    this.onCleanup(() => this._stop?.());
  }

  async load(quiet = false) {
    if (!quiet) { this.loading = true; this.requestUpdate(); }
    try {
      const [logs, events, state] = await Promise.all([
        apiGet(`/api/logs?limit=120${this.level !== 'all' ? `&level=${encodeURIComponent(this.level)}` : ''}`),
        apiGet('/api/events?limit=60'),
        apiGet('/api/state'),
      ]);
      this.logs = logs?.logs || [];
      this.events = events?.events || [];
      const values = state?.state || {};
      const updated = state?.updatedAt || {};
      this.config = Object.entries(values)
        .map(([key, value]) => ({ key, value, updatedAt: updated[key] ?? null }))
        .sort((a, b) => a.key.localeCompare(b.key));
      this.error = '';
    } catch (e) {
      this.error = e?.message || 'Could not load observability data';
    }
    this.loading = false;
    this.requestUpdate();
  }

  async saveConfig() {
    const key = this.configKey.trim();
    if (!key) return;
    this.saving = true; this.requestUpdate();
    let value = this.configValue;
    try { value = JSON.parse(this.configValue); } catch { /* keep string */ }
    try {
      await apiPost(`/api/state/${encodeURIComponent(key)}`, { value });
      this.configKey = ''; this.configValue = '';
      await this.load(true);
    } catch (e) { this.error = e?.message || 'Save failed'; }
    this.saving = false; this.requestUpdate();
  }

  fmtTime(v) {
    if (!v) return '';
    try { return new Date(v).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch { return String(v); }
  }

  levelColor(level) {
    if (level === 'error') return '#ed7078';
    if (level === 'warn') return '#e2b95f';
    return '#73b9a2';
  }

  renderLogs() {
    return html`
      <div style="display:flex;gap:8px;padding:0 16px 10px;flex-wrap:wrap">
        ${LEVELS.map(l => html`<button class=${`chip ${this.level===l?'active':''}`} @click=${() => { this.level=l; this.load(); }}>${l}</button>`)}
      </div>
      <div class="app-scroll" style="padding:0 16px 24px">
        ${!this.logs.length ? renderEmpty({ title: 'No logs yet', text: 'System logs will appear here as services emit them.' }) :
          this.logs.slice().reverse().map(row => html`
            <div style="display:flex;gap:10px;padding:10px 0;border-bottom:1px solid rgba(255,255,255,.06);align-items:flex-start">
              <span style=${`font-size:11px;color:${this.levelColor(row.level)};min-width:42px;text-transform:uppercase;font-weight:700`}>${row.level || 'info'}</span>
              <div style="flex:1;min-width:0">
                <div style="font-size:13px;line-height:1.4;word-break:break-word">${row.msg || '(empty)'}</div>
                <div style="font-size:11px;color:#8a9592;margin-top:3px">${this.fmtTime(row.at)} · ${row.source || 'system'}</div>
              </div>
            </div>`)}
      </div>`;
  }

  renderEvents() {
    return html`<div class="app-scroll" style="padding:0 16px 24px">
      ${!this.events.length ? renderEmpty({ title: 'No events yet', text: `Bus events are append-only records stored in ${isStaticMode() ? 'IndexedDB' : 'MongoDB'}.` }) :
        this.events.slice().reverse().map(ev => html`
          <div style="padding:10px 0;border-bottom:1px solid rgba(255,255,255,.06)">
            <div style="display:flex;justify-content:space-between;gap:10px;align-items:center">
              <b style="font-size:13px;color:#d8ece6">${ev.type}</b>
              <span style="font-size:11px;color:#8a9592">${this.fmtTime(ev.at)}</span>
            </div>
            <div style="font-size:11px;color:#8a9592;margin-top:4px">${ev.source || 'system'}${ev.subject ? ` · ${ev.subject}` : ''}</div>
            ${ev.payload && Object.keys(ev.payload).length ? html`<pre style="margin:8px 0 0;padding:10px;border-radius:10px;background:#0000002a;color:#b8c8c3;font-size:11px;overflow:auto;white-space:pre-wrap">${JSON.stringify(ev.payload, null, 2)}</pre>` : nothing}
          </div>`)}
    </div>`;
  }

  renderConfig() {
    return html`<div class="app-scroll" style="padding:0 16px 24px">
      <div style="padding:12px;border:1px solid rgba(255,255,255,.08);border-radius:14px;background:#ffffff05;margin-bottom:14px">
        <div style="font-size:12px;color:#9aa8a4;margin-bottom:8px">State is derived from <code>state.set</code> events in the append-only log.</div>
        <input placeholder="state.key" .value=${this.configKey} @input=${e=>{this.configKey=e.target.value;}} style="width:100%;margin-bottom:8px;padding:10px 12px;border-radius:10px;border:1px solid #ffffff1a;background:#00000022;color:#e8efec;font:inherit" />
        <textarea placeholder='value (JSON or text)' .value=${this.configValue} @input=${e=>{this.configValue=e.target.value;}} style="width:100%;min-height:76px;margin-bottom:8px;padding:10px 12px;border-radius:10px;border:1px solid #ffffff1a;background:#00000022;color:#e8efec;font:inherit;resize:vertical"></textarea>
        <button class="accent-button" ?disabled=${this.saving} @click=${()=>this.saveConfig()}>${this.saving ? 'Saving…' : 'Save state'}</button>
      </div>
      ${!this.config.length ? renderEmpty({ title: 'No state keys', text: 'State values written through events will appear here.' }) :
        this.config.map(row => html`
          <div style="padding:10px 0;border-bottom:1px solid rgba(255,255,255,.06)">
            <div style="display:flex;justify-content:space-between;gap:10px;align-items:center">
              <b style="font-size:13px;color:#d8ece6;word-break:break-all">${row.key}</b>
              <span style="font-size:11px;color:#8a9592">${this.fmtTime(row.updatedAt)}</span>
            </div>
            <pre style="margin:8px 0 0;padding:10px;border-radius:10px;background:#0000002a;color:#b8c8c3;font-size:11px;overflow:auto;white-space:pre-wrap">${JSON.stringify(row.value, null, 2)}</pre>
          </div>`)}
    </div>`;
  }

  render() {
    return html`
      <div class="app-page">
        ${renderHeader({ title: 'System', subtitle: `Logs, events & state (${isStaticMode() ? 'browser' : 'Mongo'})`, onBack: () => this.onBack?.() })}
        <div class="app-tabs">
          ${[['logs','Logs'],['events','Events'],['config','State']].map(([id,label]) => html`
            <button class=${this.tab===id?'active':''} @click=${()=>{this.tab=id; this.requestUpdate();}}>${label}</button>`)}
        </div>
        ${this.error ? html`<div style="margin:0 16px 10px;padding:10px 12px;border-radius:10px;background:#ed70781a;color:#f0b7bc;font-size:12px">${this.error}</div>` : nothing}
        ${this.loading ? renderLoading() : this.tab==='logs' ? this.renderLogs() : this.tab==='events' ? this.renderEvents() : this.renderConfig()}
      </div>`;
  }
}
define('orbit-app-logs', LogsApp);
