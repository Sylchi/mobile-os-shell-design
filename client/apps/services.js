import { OrbitElement, html, nothing, define, styleMap } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { renderHeader, renderLoading } from './shared.js';
import { connectBus } from '../lib/bus-client.js';
import {
  getServices,
  startService as startManagedService,
  stopService as stopManagedService,
  restartService as restartManagedService,
  triggerService as triggerManagedService,
  setServiceEnabled,
  getServiceLogs,
  clearServiceLogs,
} from '../lib/data-client.js';

const LEVELS = ['all', 'info', 'warn', 'error'];

const stateMeta = {
  running: { label: 'Running', color: '#73b9a2', spin: true },
  starting: { label: 'Starting', color: '#e2b95f', spin: true },
  error: { label: 'Error', color: '#ed7078' },
  paused: { label: 'Stopped', color: '#8994a2' },
  idle: { label: 'Idle', color: '#8994a2' },
  done: { label: 'Cycle done', color: '#8fb7d9' },
};

function serviceState(service) {
  if (service.status === 'error' || service.status === 'running' && service.phase === 'error') {
    return stateMeta.error;
  }
  if (service.status === 'starting') return stateMeta.starting;
  if (service.status === 'running' && service.phase === 'running') return stateMeta.running;
  if (service.status === 'running') return { label: 'Worker up', color: '#73b9a2' };
  if (service.phase === 'error') return stateMeta.error;
  if (service.desired !== 'running') {
    if (service.lastSuccessAt && service.phase === 'success') return stateMeta.done;
    return stateMeta.paused;
  }
  if (service.lastSuccessAt && service.phase === 'success') return stateMeta.done;
  return service.lastSuccessAt ? { label: 'Ready', color: '#8994a2' } : stateMeta.idle;
}

function relative(iso) {
  if (!iso) return 'never';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'unknown';
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function until(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const seconds = Math.round((ms - Date.now()) / 1000);
  if (seconds <= 0) return 'now';
  if (seconds < 60) return `in ${seconds}s`;
  if (seconds < 3600) return `in ${Math.ceil(seconds / 60)}m`;
  return `in ${Math.ceil(seconds / 3600)}h`;
}

function formatInterval(ms) {
  const value = Math.max(1000, Number(ms) || 0);
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  if (value < 3_600_000) return `${Math.round(value / 60_000)}m`;
  return `${Math.round(value / 3_600_000)}h`;
}

function fmtTime(value) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return String(value);
  }
}

function levelColor(level) {
  if (level === 'error') return '#ed7078';
  if (level === 'warn') return '#e2b95f';
  if (level === 'debug') return '#8a9592';
  return '#73b9a2';
}

function statusBadge(service) {
  const meta = serviceState(service);
  return html`
    <span
      style=${styleMap({
        display: 'inline-flex',
        'align-items': 'center',
        gap: '6px',
        color: meta.color,
        background: `${meta.color}1a`,
        border: `1px solid ${meta.color}33`,
        'border-radius': '999px',
        padding: '4px 9px',
        'font-size': '11px',
        'font-weight': 600,
        'white-space': 'nowrap',
        'flex-shrink': 0,
      })}
    >
      ${meta.spin
        ? icon('loader-2', 11, { className: 'animate-spin' })
        : html`<span style=${styleMap({ width: '5px', height: '5px', 'border-radius': '50%', background: meta.color })}></span>`}
      ${meta.label}
    </span>
  `;
}

function noticeBlock(notice) {
  if (!notice) return nothing;
  const error = notice.type === 'error';
  return html`
    <div
      style=${styleMap({
        display: 'flex',
        gap: '9px',
        'align-items': 'flex-start',
        margin: '0 0 14px',
        padding: '10px 12px',
        'border-radius': '12px',
        background: error ? '#ed707818' : '#73b9a218',
        border: `1px solid ${error ? '#ed707840' : '#73b9a240'}`,
        color: error ? '#f0a3a8' : '#a8d6c9',
        'font-size': '12px',
        'line-height': 1.45,
      })}
    >
      ${error ? icon('alert-triangle', 15, { className: 'shrink-0' }) : icon('check', 15, { className: 'shrink-0' })}
      <span>${notice.text}</span>
    </div>
  `;
}

export class ServicesApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  services = [];
  summary = null;
  loading = true;
  error = '';
  busy = '';
  notice = null;
  expanded = '';
  logs = [];
  logsLoading = false;
  logsError = '';
  logLevel = 'all';
  pollTimer = null;
  refreshTimer = null;
  stopBus = null;

  onConnected() {
    this.load();
    this.pollTimer = window.setInterval(() => this.load({ quiet: true }), 5000);
    this.stopBus = connectBus({
      onEvent: event => this.onBusEvent(event),
      onData: change => {
        if (change?.collection === 'services') this.scheduleRefresh();
      },
    });
    this.onCleanup(() => {
      if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
      if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
      this.stopBus?.();
    });
  }

  scheduleRefresh() {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this.load({ quiet: true });
    }, 80);
  }

  onBusEvent(event) {
    if (!event || event.type !== 'log.appended' || !this.expanded) return;
    if (event.source !== `service:${this.expanded}`) return;
    const row = {
      id: String(event.id),
      at: event.at,
      level: event.payload?.level || 'info',
      source: event.source,
      msg: event.payload?.message ?? '',
      data: event.payload?.data ?? {},
    };
    if (this.logLevel !== 'all' && row.level !== this.logLevel) return;
    if (this.logs.some(item => item.id === row.id)) return;
    this.logs = [...this.logs, row].slice(-300);
    this.requestUpdate();
  }

  async load({ quiet = false } = {}) {
    if (!quiet) {
      this.loading = true;
      this.requestUpdate();
    }
    try {
      const data = await getServices();
      this.services = data?.services ?? [];
      this.summary = data?.summary ?? null;
      this.error = '';
    } catch (error) {
      this.error = error?.message || 'Could not read services.';
    } finally {
      if (!quiet) this.loading = false;
      this.requestUpdate();
    }
  }

  async loadLogs(id, { quiet = false } = {}) {
    const level = this.logLevel;
    if (!quiet) {
      this.logsLoading = true;
      this.logsError = '';
      this.requestUpdate();
    }
    try {
      const logs = await getServiceLogs(id, {
        limit: 200,
        level: level === 'all' ? '' : level,
      });
      if (this.expanded !== id || this.logLevel !== level) return;
      this.logs = logs;
      this.logsError = '';
    } catch (error) {
      if (this.expanded === id) this.logsError = error?.message || 'Could not read service logs.';
    } finally {
      if (this.expanded === id) {
        this.logsLoading = false;
        this.requestUpdate();
      }
    }
  }

  async act(key, fn) {
    if (this.busy) return;
    this.busy = key;
    this.notice = null;
    this.requestUpdate();
    try {
      await fn();
      await this.load({ quiet: true });
      if (this.expanded) await this.loadLogs(this.expanded, { quiet: true });
    } catch (error) {
      this.notice = { type: 'error', text: error?.message ?? 'The action failed.' };
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  start(service) {
    return this.act(`start-${service.id}`, async () => {
      await startManagedService(service.id);
      this.notice = { type: 'ok', text: `${service.label} worker started.` };
    });
  }

  stop(service) {
    return this.act(`stop-${service.id}`, async () => {
      await stopManagedService(service.id);
      this.notice = { type: 'ok', text: `${service.label} stopped.` };
    });
  }

  restart(service) {
    return this.act(`restart-${service.id}`, async () => {
      await restartManagedService(service.id);
      this.notice = { type: 'ok', text: `${service.label} restarted.` };
    });
  }

  trigger(service) {
    return this.act(`trigger-${service.id}`, async () => {
      const data = await triggerManagedService(service.id);
      const result = data?.result ?? null;
      if (result?.started === false) {
        throw new Error(result.error || `${service.label} did not start.`);
      }
      this.notice = {
        type: 'ok',
        text: result?.oneShot
          ? `${service.label}: one cycle queued.`
          : result?.triggered
            ? `${service.label}: run requested.`
            : `${service.label} started.`,
      };
    });
  }

  toggleEnabled(service) {
    const next = service.desired !== 'running';
    return this.act(`enabled-${service.id}`, async () => {
      await setServiceEnabled(service.id, next);
      this.notice = {
        type: 'ok',
        text: service.runnable
          ? `${service.label} ${next ? 'enabled and started' : 'disabled'}.`
          : `${service.label} marked ${next ? 'enabled' : 'disabled'} for a host runner.`,
      };
    });
  }

  async toggleLogs(service) {
    if (this.expanded === service.id) {
      this.expanded = '';
      this.logs = [];
      this.logsError = '';
      this.requestUpdate();
      return;
    }
    this.expanded = service.id;
    this.logs = [];
    this.logsError = '';
    this.logLevel = 'all';
    this.requestUpdate();
    await this.loadLogs(service.id);
  }

  setLogLevel(level) {
    if (this.logLevel === level) return;
    this.logLevel = level;
    if (this.expanded) void this.loadLogs(this.expanded);
    else this.requestUpdate();
  }

  clearLogs(service) {
    return this.act(`clear-logs-${service.id}`, async () => {
      const result = await clearServiceLogs(service.id);
      this.notice = {
        type: 'ok',
        text: `Cleared ${Number(result?.removed ?? 0)} log entries for ${service.label}.`,
      };
    });
  }

  renderLogPanel(service) {
    return html`
      <div style=${styleMap({ 'border-top': '1px solid rgba(255,255,255,.08)', padding: '10px 0 12px' })}>
        <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '6px', 'flex-wrap': 'wrap', 'margin-bottom': '8px' })}>
          <b style=${styleMap({ 'font-size': '11.5px', color: '#cfe6df', 'margin-right': 'auto' })}>
            ${icon('file-text', 13)} Logs
          </b>
          ${LEVELS.map(
            level => html`
              <button
                @click=${() => this.setLogLevel(level)}
                style=${styleMap({
                  padding: '4px 8px',
                  'border-radius': '999px',
                  border: `1px solid ${this.logLevel === level ? '#73b9a266' : 'rgba(255,255,255,.1)'}`,
                  background: this.logLevel === level ? '#73b9a21f' : 'transparent',
                  color: this.logLevel === level ? '#d9f1e9' : '#8d9a96',
                  'font-size': '10px',
                  'text-transform': 'uppercase',
                  'letter-spacing': '.04em',
                })}
              >${level}</button>
            `,
          )}
          <button
            class="selection-pill"
            title="Refresh logs"
            aria-label="Refresh logs"
            @click=${() => this.loadLogs(service.id)}
            ?disabled=${this.logsLoading}
            style=${styleMap({ padding: '5px 7px' })}
          >${this.logsLoading ? icon('loader-2', 12, { className: 'animate-spin' }) : icon('refresh', 12)}</button>
          <button
            class="selection-pill"
            title="Clear logs"
            aria-label="Clear logs"
            @click=${() => this.clearLogs(service)}
            ?disabled=${Boolean(this.busy)}
            style=${styleMap({ padding: '5px 7px' })}
          >${icon('trash', 12)}</button>
        </div>
        ${this.logsError
          ? html`<p style=${styleMap({ margin: '0 0 8px', color: '#f0a3a8', 'font-size': '11px' })}>${this.logsError}</p>`
          : nothing}
        <div
          style=${styleMap({
            'max-height': '240px',
            overflow: 'auto',
            background: '#050708',
            border: '1px solid rgba(255,255,255,.08)',
            'border-radius': '11px',
            padding: '8px 10px',
          })}
        >
          ${!this.logs.length
            ? html`<div style=${styleMap({ color: '#7f8c88', 'font-size': '11px', padding: '8px 2px' })}>
                No log lines yet. Worker activity will appear here.
              </div>`
            : this.logs
                .slice()
                .reverse()
                .map(
                  row => html`
                    <div
                      style=${styleMap({
                        display: 'flex',
                        gap: '8px',
                        'align-items': 'flex-start',
                        padding: '6px 0',
                        'border-bottom': '1px solid rgba(255,255,255,.05)',
                      })}
                    >
                      <span
                        style=${styleMap({
                          color: levelColor(row.level),
                          'font-size': '9.5px',
                          'font-weight': 700,
                          'text-transform': 'uppercase',
                          'min-width': '38px',
                          'padding-top': '1px',
                        })}
                      >${row.level || 'info'}</span>
                      <div style=${styleMap({ flex: 1, 'min-width': 0 })}>
                        <div style=${styleMap({ color: '#d9e4e0', 'font-size': '11.5px', 'line-height': 1.45, 'word-break': 'break-word' })}>
                          ${row.msg || '(empty)'}
                        </div>
                        <div style=${styleMap({ color: '#6f7b77', 'font-size': '9.5px', 'margin-top': '2px' })}>
                          ${fmtTime(row.at)}
                          ${row.data && Object.keys(row.data).length
                            ? html` · <code>${JSON.stringify(row.data)}</code>`
                            : nothing}
                        </div>
                      </div>
                    </div>
                  `,
                )}
        </div>
      </div>
    `;
  }

  renderService(service) {
    const badge = serviceState(service);
    const workerUp = service.status === 'running' || service.status === 'starting';
    const enabled = service.desired === 'running';
    const busy = Boolean(this.busy);
    const logsOpen = this.expanded === service.id;
    const stats = Object.entries(service.stats ?? {}).filter(([, value]) =>
      ['string', 'number', 'boolean'].includes(typeof value),
    );
    const meta = [
      service.lastSuccessAt ? `Synced ${relative(service.lastSuccessAt)}` : '',
      service.lastRunAt ? `Last run ${relative(service.lastRunAt)}` : '',
      service.desired === 'running' && service.nextRunAt ? `Next ${until(service.nextRunAt)}` : '',
      service.lastHeartbeatAt ? `Heartbeat ${relative(service.lastHeartbeatAt)}` : '',
      `Runs ${Number(service.runCount ?? 0)}`,
      Number(service.errorCount ?? 0) ? `Errors ${service.errorCount}` : '',
      Number(service.restartCount ?? 0) ? `Restarts ${service.restartCount}` : '',
      `Every ${formatInterval(service.intervalMs)}`,
    ].filter(Boolean);

    return html`
      <div class="setting-card" style=${styleMap({ padding: '0 14px', 'margin-bottom': '12px' })}>
        <div class="setting-line" style=${styleMap({ gap: '12px', 'align-items': 'flex-start', padding: '12px 0 8px' })}>
          <span
            style=${styleMap({
              display: 'grid',
              'place-items': 'center',
              width: '38px',
              height: '38px',
              'border-radius': '12px',
              background: `${badge.color}1a`,
              border: `1px solid ${badge.color}33`,
              color: badge.color,
              'flex-shrink': 0,
            })}
          >${icon(service.kind === 'ingestion' ? 'database' : 'server', 19)}</span>
          <div style=${styleMap({ flex: 1, 'min-width': 0 })}>
            <div style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' })}>
              <b style=${styleMap({ 'font-size': '14px' })}>${service.label}</b>
              ${statusBadge(service)}
            </div>
            <small style=${styleMap({ display: 'block', color: '#8d9a96', 'font-size': '11.5px', 'margin-top': '3px', 'line-height': 1.45 })}>
              ${service.description}
            </small>
            <div style=${styleMap({ display: 'flex', gap: '6px', 'flex-wrap': 'wrap', 'margin-top': '7px' })}>
              ${[
                service.providerLabel,
                service.kind,
                service.runnable ? service.pipeline : 'host runner only',
              ]
                .filter(Boolean)
                .map(
                  item => html`<span
                    style=${styleMap({
                      color: '#9aa8a4',
                      background: '#ffffff08',
                      border: '1px solid rgba(255,255,255,.08)',
                      'border-radius': '7px',
                      padding: '2px 6px',
                      'font-size': '9.5px',
                    })}
                  >${item}</span>`,
                )}
              <span
                style=${styleMap({
                  color: '#7f8c88',
                  'font-size': '9.5px',
                  padding: '2px 2px',
                  'font-family': 'ui-monospace, monospace',
                })}
              >${service.id}</span>
            </div>
          </div>
          <button
            class=${`toggle ${enabled ? 'on' : ''}`}
            aria-label=${`${enabled ? 'Disable' : 'Enable'} ${service.label}`}
            aria-pressed=${enabled}
            @click=${() => this.toggleEnabled(service)}
            ?disabled=${busy}
          ><i></i></button>
        </div>

        ${service.lastError
          ? html`
              <div
                style=${styleMap({
                  display: 'flex',
                  gap: '8px',
                  'align-items': 'flex-start',
                  margin: '0 0 9px',
                  padding: '8px 10px',
                  'border-radius': '10px',
                  background: '#ed707814',
                  border: '1px solid #ed707833',
                  color: '#f0b4b8',
                  'font-size': '11px',
                  'line-height': 1.45,
                })}
              >
                ${icon('alert-triangle', 14, { className: 'shrink-0' })}
                <span>
                  ${service.lastError}
                  ${service.lastErrorAt ? html` <span style=${styleMap({ color: '#a87b7f' })}>· ${relative(service.lastErrorAt)}</span>` : nothing}
                </span>
              </div>
            `
          : nothing}

        <div style=${styleMap({ display: 'flex', gap: '5px 12px', 'flex-wrap': 'wrap', color: '#7f8c88', 'font-size': '10.5px', 'padding-bottom': '8px' })}>
          ${meta.map(item => html`<span>${item}</span>`)}
          ${service.note ? html`<span style=${styleMap({ color: '#a8b4b0' })}>· ${service.note}</span>` : nothing}
        </div>
        ${stats.length
          ? html`
              <div style=${styleMap({ display: 'flex', gap: '5px', 'flex-wrap': 'wrap', 'padding-bottom': '8px' })}>
                ${stats.map(
                  ([key, value]) => html`
                    <span
                      style=${styleMap({
                        color: '#b8c8c3',
                        background: '#73b9a212',
                        border: '1px solid #73b9a226',
                        'border-radius': '7px',
                        padding: '2px 6px',
                        'font-size': '9.5px',
                        'font-family': 'ui-monospace, monospace',
                      })}
                    >${key}=${String(value)}</span>
                  `,
                )}
              </div>
            `
          : nothing}

        <div style=${styleMap({ display: 'flex', gap: '7px', 'flex-wrap': 'wrap', 'padding-bottom': '12px' })}>
          ${service.runnable
            ? html`
                ${workerUp
                  ? html`
                      <button
                        class="selection-pill danger"
                        @click=${() => this.stop(service)}
                        ?disabled=${busy}
                      >${this.busy === `stop-${service.id}` ? icon('loader-2', 13, { className: 'animate-spin' }) : icon('player-pause', 13)} Stop</button>
                    `
                  : html`
                      <button
                        class="selection-pill primary"
                        @click=${() => this.start(service)}
                        ?disabled=${busy}
                      >${this.busy === `start-${service.id}` ? icon('loader-2', 13, { className: 'animate-spin' }) : icon('player-play', 13)} Start</button>
                    `}
                <button
                  class="selection-pill"
                  @click=${() => this.trigger(service)}
                  ?disabled=${busy || (workerUp && service.phase === 'running')}
                >${this.busy === `trigger-${service.id}` ? icon('loader-2', 13, { className: 'animate-spin' }) : icon('bolt', 13)} Run now</button>
                <button
                  class="selection-pill"
                  @click=${() => this.restart(service)}
                  ?disabled=${busy}
                >${this.busy === `restart-${service.id}` ? icon('loader-2', 13, { className: 'animate-spin' }) : icon('rotate-clockwise', 13)} Restart</button>
              `
            : html`<span class="local-note" style=${styleMap({ margin: 0, 'align-self': 'center' })}>
                ${service.reason || 'Host runner only in this build.'}
              </span>`}
          <button
            class="selection-pill"
            @click=${() => this.toggleLogs(service)}
            ?disabled=${logsOpen && this.logsLoading}
          >${icon('file-text', 13)} ${logsOpen ? 'Hide logs' : 'Logs'}</button>
          ${enabled && !service.runnable ? html`<span class="local-note" style=${styleMap({ margin: 0, 'align-self': 'center' })}>Enabled for host runner</span>` : nothing}
        </div>

        ${logsOpen ? this.renderLogPanel(service) : nothing}
      </div>
    `;
  }

  render() {
    const summary = this.summary;
    const active = summary?.running ?? 0;
    const total = summary?.total ?? this.services.length;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: 'Services',
          subtitle: `${active}/${total} workers active · IndexedDB`,
          onBack: () => this.onBack?.(),
          action: html`<button
            class="selection-pill"
            @click=${() => this.load()}
            ?disabled=${this.loading || Boolean(this.busy)}
            aria-label="Refresh services"
          >${this.loading ? icon('loader-2', 14, { className: 'animate-spin' }) : icon('refresh', 14)}</button>`,
        })}
        <div class="app-scroll" style=${styleMap({ padding: '0 16px' })}>
          ${this.loading && !this.services.length
            ? renderLoading()
            : html`
                ${noticeBlock(this.notice)}
                ${this.error
                  ? html`
                      <div
                        style=${styleMap({
                          margin: '0 0 12px',
                          padding: '10px 12px',
                          'border-radius': '12px',
                          background: '#ed707818',
                          border: '1px solid #ed707840',
                          color: '#f0a3a8',
                          'font-size': '12px',
                        })}
                      >${this.error}</div>
                    `
                  : nothing}
                <div
                  style=${styleMap({
                    display: 'grid',
                    'grid-template-columns': 'repeat(4, minmax(0, 1fr))',
                    gap: '8px',
                    'margin-bottom': '14px',
                  })}
                >
                  ${[
                    ['Enabled', summary?.enabled ?? 0, '#73b9a2'],
                    ['Active', summary?.running ?? 0, '#8fb7d9'],
                    ['Runnable', summary?.runnable ?? 0, '#e2b95f'],
                    ['Errors', summary?.errors ?? 0, '#ed7078'],
                  ].map(
                    ([label, value, color]) => html`
                      <div
                        style=${styleMap({
                          padding: '9px 10px',
                          'border-radius': '12px',
                          background: '#ffffff06',
                          border: '1px solid rgba(255,255,255,.08)',
                        })}
                      >
                        <div style=${styleMap({ color, 'font-size': '17px', 'font-weight': 650, 'line-height': 1.1 })}>${value}</div>
                        <div style=${styleMap({ color: '#7f8c88', 'font-size': '9.5px', 'text-transform': 'uppercase', 'letter-spacing': '.08em', 'margin-top': '4px' })}>${label}</div>
                      </div>
                    `,
                  )}
                </div>

                <div class="section-label">MANAGED SERVICES</div>
                ${this.services.map(service => this.renderService(service))}

                <p class="local-note" style=${styleMap({ display: 'flex', gap: '6px', 'align-items': 'flex-start', 'margin-top': '4px' })}>
                  ${icon('database', 13, { className: 'shrink-0' })}
                  <span>
                    Desired state, cursors, configs and logs live in IndexedDB. Each running service owns a
                    dedicated worker; enabled services resume automatically on boot and write logs as
                    <code>service:&lt;id&gt;</code> events.
                  </span>
                </p>
              `}
        </div>
      </div>
    `;
  }
}

define('orbit-app-services', ServicesApp);
