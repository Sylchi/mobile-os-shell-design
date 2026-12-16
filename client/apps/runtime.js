import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getNetworkStatus } from '../lib/data-client.js';
import { benchmarkDefinitions, overallScore, runBenchmarks } from '../runtime/benchmarks.js';
import { collectEnvironment, detectCapabilities, storageSnapshot } from '../runtime/capabilities.js';
import { renderHeader, renderSearchField } from './shared.js';

const categoryIcons = {
  js: 'binary',
  dom: 'layers',
  graphics: 'sparkles',
  media: 'play',
  storage: 'database',
  network: 'wifi',
  device: 'smartphone',
  security: 'lock',
};

const metricIcons = {
  cpu: 'cpu',
  memory: 'memory-stick',
  gpu: 'zap',
  disk: 'hard-drive',
  network: 'globe',
};

const statusIcons = {
  yes: 'circle-check',
  partial: 'circle-minus',
  no: 'circle-x',
};

const statusLabels = {
  yes: 'Supported',
  partial: 'Partial',
  no: 'Missing',
};

const keyApiLabels = [
  'WebGL 2',
  'WebGPU',
  'Service Worker',
  'Origin Private File System',
  'WebCodecs VideoDecoder',
  'WebTransport',
  'WebAuthn',
  'Wake Lock',
  'Web Share',
  'Clipboard',
  'IndexedDB',
  'WebAssembly',
];

const formatMegabytes = bytes => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${Math.round(bytes / 1_048_576)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const formatDistance = kilometers => {
  if (!Number.isFinite(kilometers)) return '';
  return `${Math.round(kilometers).toLocaleString()} km`;
};

const formatClock = value => {
  if (!value) return '';
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

const networkOrder = [
  'Asia',
  'Oceania',
  'Europe',
  'North America',
  'South America',
  'Africa',
  'Middle East',
  'Global',
];

const formatMetric = result => {
  if (!result || result.unsupported) return '—';
  const value = Number(result.value);
  if (!Number.isFinite(value)) return '—';
  if (result.unit === 'ms') return String(Math.round(value));
  if (value >= 1000) return Math.round(value).toLocaleString();
  if (value >= 100) return String(Math.round(value));
  return value.toFixed(1);
};

const browserLabel = () => {
  const brands = navigator.userAgentData?.brands ?? [];
  const brand = brands.find(item => !/not.?a.?brand/i.test(item.brand));
  if (brand) return `${brand.brand} ${brand.version}`;
  const match = navigator.userAgent.match(/(Firefox|Edg|OPR|Chrome|Safari)\/[\d.]+/);
  return match ? match[0] : 'This browser';
};

export class RuntimeApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  tab = 'Overview';
  capabilities = null;
  environment = [];
  storage = null;
  results = {};
  running = null;
  network = null;
  networkLoading = false;
  networkError = '';
  open = new Set();
  query = '';
  copied = false;
  controller = null;

  onConnected() {
    const detected = detectCapabilities();
    this.capabilities = detected;
    this.environment = collectEnvironment();
    const first = detected.categories[0];
    this.open = new Set(first ? [first.id] : []);
    storageSnapshot().then(snapshot => {
      this.storage = snapshot;
      this.requestUpdate();
    });
    this.onCleanup(() => this.controller?.abort());
    this.requestUpdate();
  }

  get totals() {
    return this.capabilities?.totals ?? { total: 0, yes: 0, partial: 0, no: 0 };
  }

  get capabilityPercent() {
    const current = this.totals;
    if (!current.total) return 0;
    return Math.round(((current.yes + current.partial * 0.5) / current.total) * 100);
  }

  get filtered() {
    const detected = this.capabilities;
    if (!detected) return [];
    const term = this.query.trim().toLowerCase();
    if (!term) return detected.categories;
    return detected.categories
      .map(category => ({
        ...category,
        items: category.items.filter(item => `${item.label} ${item.detail ?? ''}`.toLowerCase().includes(term)),
      }))
      .filter(category => category.items.length);
  }

  get highlights() {
    const items = this.capabilities?.categories.flatMap(category => category.items) ?? [];
    return keyApiLabels.map(label => items.find(item => item.label === label)).filter(Boolean);
  }

  get score() {
    return overallScore(this.results);
  }

  get networkGroups() {
    const groups = new Map();
    for (const probe of this.network?.probes ?? []) {
      const items = groups.get(probe.continent) ?? [];
      items.push(probe);
      groups.set(probe.continent, items);
    }
    return networkOrder
      .filter(continent => groups.has(continent))
      .map(continent => {
        const items = groups.get(continent);
        return { label: continent, items, reachable: items.filter(item => item.reachable).length };
      });
  }

  get latencyScale() {
    const values = (this.network?.probes ?? [])
      .filter(probe => probe.reachable && Number.isFinite(probe.avgMs))
      .map(probe => probe.avgMs);
    if (!values.length) return 200;
    return Math.max(200, Math.ceil(Math.max(...values) / 50) * 50);
  }

  selectTab(item) {
    this.tab = item;
    this.requestUpdate();
    if (item === 'Network' && !this.network && !this.networkLoading) void this.loadNetwork();
  }

  async loadNetwork({ refresh = false } = {}) {
    if (this.networkLoading) return;
    this.networkLoading = true;
    this.networkError = '';
    this.requestUpdate();
    try {
      this.network = await getNetworkStatus({ refresh });
    } catch (error) {
      this.networkError = error?.message ?? 'Could not reach the local network bridge';
    }
    this.networkLoading = false;
    this.requestUpdate();
  }

  toggle(id) {
    const next = new Set(this.open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.open = next;
    this.requestUpdate();
  }

  async runAll() {
    if (this.running) return;
    this.controller = new AbortController();
    this.results = {};
    this.requestUpdate();
    const output = await runBenchmarks(
      label => {
        this.running = label;
        this.requestUpdate();
      },
      this.controller.signal,
      result => {
        this.results = { ...this.results, [result.id]: result };
        this.requestUpdate();
      },
    );
    if (!this.controller.signal.aborted) this.results = output;
    this.controller = null;
    this.running = null;
    this.requestUpdate();
  }

  async runOne(definition) {
    if (this.running) return;
    this.running = definition.label;
    this.requestUpdate();
    let output = null;
    try {
      output = await definition.run();
    } catch {
      output = null;
    }
    this.results = {
      ...this.results,
      [definition.id]: output
        ? { ...output, id: definition.id, label: definition.label, blurb: definition.blurb }
        : { id: definition.id, label: definition.label, blurb: definition.blurb, unsupported: true },
    };
    this.running = null;
    this.requestUpdate();
  }

  async copyReport() {
    const current = this.capabilities;
    const lines = [
      `Orbit Runtime report · ${new Date().toLocaleString()}`,
      `Browser: ${browserLabel()}`,
      `Capabilities: ${this.totals.yes} yes · ${this.totals.partial} partial · ${this.totals.no} missing (${this.totals.total} checks)`,
      '',
      'Environment',
      ...this.environment.map(item => `  ${item.label}: ${item.value}`),
      '',
      'Benchmarks',
      ...benchmarkDefinitions.map(definition => {
        const result = this.results[definition.id];
        return `  ${definition.label}: ${result && !result.unsupported ? `${formatMetric(result)} ${result.unit} · score ${result.score ?? '—'}` : 'not run'}`;
      }),
      '',
      'Network',
      ...(this.network?.identity
        ? [
            `  Public IP: ${this.network.identity.ip}${this.network.identity.flag ? ` ${this.network.identity.flag}` : ''}`,
            `  Location: ${[this.network.identity.city, this.network.identity.region, this.network.identity.country].filter(Boolean).join(', ')}`,
            `  Network: ${[this.network.identity.org, this.network.identity.asn ? `AS${this.network.identity.asn}` : ''].filter(Boolean).join(' · ')}`,
            ...(this.network.summary
              ? [
                  `  Reachable: ${this.network.summary.reachable}/${this.network.summary.total} servers · median ${this.network.summary.medianMs} ms · ${this.network.summary.packetLoss}% loss`,
                ]
              : []),
            ...(this.network.probes ?? []).map(
              probe => `    ${probe.reachable ? `${probe.avgMs} ms` : 'unreachable'} · ${probe.label} (${probe.continent})`,
            ),
          ]
        : ['  Not measured — open the Network tab first.']),
      '',
      'Capabilities',
      ...(current?.categories ?? []).flatMap(category => [
        `  [${category.label}]`,
        ...category.items.map(
          item => `    ${item.status.toUpperCase().padEnd(7)} ${item.label}${item.detail ? ` · ${item.detail}` : ''}`,
        ),
      ]),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      this.copied = true;
      window.setTimeout(() => {
        this.copied = false;
        this.requestUpdate();
      }, 1600);
    } catch {
      this.copied = false;
    }
    this.requestUpdate();
  }

  render() {
    const totals = this.totals;
    const capabilities = this.capabilities;
    const network = this.network;
    const score = this.score;
    return html`
      <div class="app-page">
        ${renderHeader({
          title: 'Runtime',
          subtitle: `${browserLabel()} · capabilities & performance`,
          onBack: () => this.onBack?.(),
        })}
        <div class="app-tabs runtime-tabs">
          ${['Overview', 'Capabilities', 'Benchmarks', 'Network', 'Environment'].map(
            item => html`<button class=${this.tab === item ? 'active' : ''} @click=${() => this.selectTab(item)}>${item}</button>`,
          )}
        </div>

        ${this.tab === 'Overview'
          ? html`
              <div class="app-scroll runtime-scroll">
                <div class="runtime-hero">
                  <div
                    class="runtime-ring"
                    style=${`background: conic-gradient(var(--accent) ${this.capabilityPercent}%, #ffffff10 0)`}
                  >
                    <span><b>${this.capabilityPercent}%</b><small>supported</small></span>
                  </div>
                  <div class="runtime-hero-copy">
                    <span class="runtime-kicker">${icon('activity', 11)} LIVE BROWSER AUDIT</span>
                    <b>${totals.yes + totals.partial} of ${totals.total} APIs usable</b>
                    <p>${totals.yes} full · ${totals.partial} partial · ${totals.no} missing</p>
                  </div>
                </div>

                <div class="runtime-section-head">
                  <div><b>Performance</b><small>Relative scores · tap a card to measure</small></div>
                  <button class="runtime-run" @click=${() => this.runAll()} ?disabled=${Boolean(this.running)}>
                    ${this.running
                      ? icon('refresh-cw', 14, { className: 'runtime-spin' })
                      : icon('play', 14)}
                    ${this.running || 'Run all'}
                  </button>
                </div>

                <div class="runtime-metrics">
                  ${benchmarkDefinitions.map(definition => {
                    const result = this.results[definition.id];
                    return html`
                      <button class="runtime-metric" @click=${() => this.runOne(definition)} ?disabled=${Boolean(this.running)}>
                        <span class="runtime-metric-top">
                          <span class="runtime-metric-icon">${icon(metricIcons[definition.id] ?? 'gauge', 14)}</span>
                          <small>${definition.label}</small>
                          <b>${formatMetric(result)}</b>
                          <span>${result?.unsupported ? '' : result?.unit ?? ''}</span>
                        </span>
                        <span class="runtime-bar"><i style=${`width:${result?.score ?? 0}%`}></i></span>
                        <small class="runtime-metric-foot">
                          ${result?.unsupported ? 'Not available in this browser' : result?.detail ?? definition.blurb}
                        </small>
                      </button>
                    `;
                  })}
                </div>

                <div class="runtime-card">
                  <div class="runtime-card-head">
                    ${icon('shield-check', 15)}
                    <b>Key platform APIs</b>
                    <button class="runtime-link" @click=${() => this.selectTab('Capabilities')}>All checks</button>
                  </div>
                  ${this.highlights.map(
                    item => html`
                      <div class="runtime-api-row">
                        ${icon(statusIcons[item.status], 15, { className: `runtime-status ${item.status}` })}
                        <span class="runtime-api-name">${item.label}</span>
                        <small>${item.detail || statusLabels[item.status]}</small>
                      </div>
                    `,
                  )}
                </div>

                <p class="local-note runtime-note">
                  Detection is passive: no permissions are requested and nothing leaves this device.
                  Benchmarks are short synthetic workloads, not a hardware spec.
                </p>
              </div>
            `
          : nothing}

        ${this.tab === 'Capabilities'
          ? html`
              ${renderSearchField({
                label: 'Search capabilities',
                value: this.query,
                onInput: value => {
                  this.query = value;
                  this.requestUpdate();
                },
                placeholder: 'Search APIs, codecs or features',
              })}
              <div class="app-scroll runtime-scroll">
                <div class="runtime-tally">
                  <span><i class="yes"></i> ${totals.yes} supported</span>
                  <span><i class="partial"></i> ${totals.partial} partial</span>
                  <span><i class="no"></i> ${totals.no} missing</span>
                </div>
                ${this.filtered.map(category => {
                  const isOpen = Boolean(this.query.trim()) || this.open.has(category.id);
                  const yes = category.items.filter(item => item.status === 'yes').length;
                  const partial = category.items.filter(item => item.status === 'partial').length;
                  const no = category.items.filter(item => item.status === 'no').length;
                  return html`
                    <div class="runtime-category">
                      <button class="runtime-category-head" @click=${() => this.toggle(category.id)}>
                        <span class="runtime-category-icon">${icon(categoryIcons[category.id] ?? 'gauge', 16)}</span>
                        <span class="flex-1 text-left">
                          <b>${category.label}</b>
                          <small>${yes} of ${category.items.length} supported</small>
                        </span>
                        <span class="runtime-count">${yes}/${category.items.length}</span>
                        ${icon('chevron-down', 16, { className: `runtime-chevron ${isOpen ? 'open' : ''}` })}
                      </button>
                      <div class="runtime-segments" aria-hidden="true">
                        ${yes > 0 ? html`<i class="yes" style=${`flex:${yes}`}></i>` : nothing}
                        ${partial > 0 ? html`<i class="partial" style=${`flex:${partial}`}></i>` : nothing}
                        ${no > 0 ? html`<i class="no" style=${`flex:${no}`}></i>` : nothing}
                      </div>
                      ${isOpen
                        ? html`
                            <div class="runtime-items">
                              ${category.items.map(
                                item => html`
                                  <div class="runtime-item">
                                    ${icon(statusIcons[item.status], 15, { className: `runtime-status ${item.status}` })}
                                    <span class="flex-1">
                                      <b>${item.label}</b>
                                      ${item.detail ? html`<small>${item.detail}</small>` : nothing}
                                    </span>
                                  </div>
                                `,
                              )}
                            </div>
                          `
                        : nothing}
                    </div>
                  `;
                })}
                ${!this.filtered.length
                  ? html`<div class="empty-state">
                      ${icon('search')}
                      <b>No matching capabilities</b>
                      <small>Try a different API name.</small>
                    </div>`
                  : nothing}
              </div>
            `
          : nothing}

        ${this.tab === 'Benchmarks'
          ? html`
              <div class="app-scroll runtime-scroll">
                <div class="runtime-run-card">
                  <div class="runtime-run-copy">
                    <span class="runtime-kicker">${icon('stopwatch', 11)} SYNTHETIC WORKLOADS</span>
                    <b>
                      ${this.running
                        ? `Running ${this.running}…`
                        : score
                          ? `Overall score ${score}`
                          : 'Measure this device'}
                    </b>
                    <small>
                      ${this.running
                        ? 'Keep this screen open for a few seconds.'
                        : 'Five short probes, roughly two seconds total.'}
                    </small>
                  </div>
                  <button class="runtime-run" @click=${() => this.runAll()} ?disabled=${Boolean(this.running)}>
                    ${this.running ? icon('refresh-cw', 14, { className: 'runtime-spin' }) : icon('play', 14)}
                    ${this.running ? 'Running' : score ? 'Run again' : 'Run all'}
                  </button>
                </div>

                ${benchmarkDefinitions.map(definition => {
                  const result = this.results[definition.id];
                  return html`
                    <div class="runtime-bench">
                      <div class="runtime-bench-head">
                        <span class="runtime-category-icon">${icon(metricIcons[definition.id] ?? 'gauge', 16)}</span>
                        <div class="flex-1">
                          <b>${definition.label}</b>
                          <small>${definition.blurb}</small>
                        </div>
                        <div class="runtime-bench-value">
                          <b>${formatMetric(result)}</b>
                          <small>${result?.unsupported ? 'unavailable' : result?.unit ?? 'not run'}</small>
                        </div>
                      </div>
                      <div class="runtime-bar"><i style=${`width:${result?.score ?? 0}%`}></i></div>
                      <div class="runtime-bench-foot">
                        <span>${result?.detail ?? 'Run the suite to populate this row.'}</span>
                        <span>${result?.ms ? `${result.ms} ms` : ''}</span>
                      </div>
                    </div>
                  `;
                })}

                <button class="runtime-copy" @click=${() => this.copyReport()}>
                  ${this.copied ? icon('check', 15) : icon('copy', 15)}
                  ${this.copied ? 'Report copied' : 'Copy full report'}
                </button>
                <p class="local-note runtime-note">
                  Scores are logarithmic and relative to a generic desktop reference. They are useful
                  for comparing this browser against itself over time, not for absolute hardware claims.
                </p>
              </div>
            `
          : nothing}

        ${this.tab === 'Network'
          ? html`
              <div class="app-scroll runtime-scroll">
                <div class="network-hero">
                  <div class="network-hero-top">
                    <span class="runtime-kicker">${icon('globe', 11)} PUBLIC NETWORK</span>
                    <button
                      class="network-refresh"
                      @click=${() => this.loadNetwork({ refresh: true })}
                      ?disabled=${this.networkLoading}
                    >
                      ${icon('refresh-cw', 14, { className: this.networkLoading ? 'runtime-spin' : '' })}
                      ${this.networkLoading ? 'Testing' : 'Refresh'}
                    </button>
                  </div>
                  ${network?.identity
                    ? html`
                        <span class="network-ip-label">PUBLIC IP ADDRESS</span>
                        <b class="network-ip">${network.identity.ip}</b>
                        <span class="network-location">
                          ${network.identity.flag ? `${network.identity.flag} ` : ''}
                          ${[network.identity.city, network.identity.country].filter(Boolean).join(', ') || 'Location unknown'}
                        </span>
                        <div class="network-chips">
                          ${network.identity.org ? html`<span>${network.identity.org}</span>` : nothing}
                          ${network.identity.asn ? html`<span>AS${network.identity.asn}</span>` : nothing}
                          ${network.identity.timezone ? html`<span>${network.identity.timezone}</span>` : nothing}
                        </div>
                        <small class="network-updated">
                          Checked ${formatClock(network.checkedAt)}
                          ${network.identity.source ? ` via ${network.identity.source}` : ''}
                        </small>
                      `
                    : this.networkLoading
                      ? html`<div class="network-loading">
                          ${icon('antenna-bars-5', 20, { className: 'runtime-spin' })}
                          <b>Measuring this connection</b>
                          <small>Finding the public address and pinging regional servers.</small>
                        </div>`
                      : html`<div class="network-loading">
                          ${icon('antenna-bars-5', 20)}
                          <b>Public address unavailable</b>
                          <small>${this.networkError || 'Regional probes still run from this device.'}</small>
                        </div>`}
                </div>

                ${network?.summary
                  ? html`<div class="network-summary">
                      <div>
                        <b>${network.summary.reachable}<i>/${network.summary.total}</i></b>
                        <small>servers reachable</small>
                      </div>
                      <div>
                        <b>${network.summary.medianMs ?? '—'}<i> ms</i></b>
                        <small>median ping</small>
                      </div>
                      <div>
                        <b>${network.summary.packetLoss ?? '—'}<i>%</i></b>
                        <small>avg packet loss</small>
                      </div>
                    </div>`
                  : nothing}

                ${this.networkError && network?.identity ? html`<div class="network-error">${this.networkError}</div>` : nothing}

                ${this.networkGroups.map(
                  group => html`
                    <div class="network-group">
                      <div class="network-group-head">
                        <span>${group.label}</span>
                        <small>${group.reachable}/${group.items.length} up</small>
                      </div>
                      ${group.items.map(probe => {
                        const status = probe.reachable ? (probe.loss > 0 ? 'lossy' : 'online') : 'offline';
                        return html`
                          <div class=${`network-row ${status}`}>
                            <div class="network-row-main">
                              <span class="network-dot"></span>
                              <span class="network-name">
                                <b>${probe.flag ? `${probe.flag} ` : ''}${probe.label}</b>
                                <small>
                                  ${probe.provider}${probe.distanceKm ? ` · ${formatDistance(probe.distanceKm)}` : ''}${probe.method === 'tcp' ? ' · TCP' : ''}
                                </small>
                              </span>
                              <span class="network-ping">
                                <b>${probe.reachable ? probe.avgMs : '—'}${probe.reachable ? html`<i>ms</i>` : nothing}</b>
                                <small>
                                  ${probe.reachable
                                    ? [probe.jitterMs != null ? `±${probe.jitterMs}` : '', probe.loss > 0 ? `${probe.loss}% loss` : '']
                                        .filter(Boolean)
                                        .join(' · ') || 'stable'
                                    : 'unreachable'}
                                </small>
                              </span>
                            </div>
                            <span class="network-track">
                              <i style=${`width:${probe.reachable ? Math.max(2, (probe.avgMs / this.latencyScale) * 100) : 0}%`}></i>
                            </span>
                          </div>
                        `;
                      })}
                    </div>
                  `,
                )}

                <p class="local-note runtime-note">
                  Pings use ICMP from the local Orbit server where the host honours it, and fall
                  back to a TCP connect when ICMP is filtered; distance is a straight line from the
                  public IP location. Latency includes the whole network path, so remote continents
                  are expected to be slower.
                </p>
              </div>
            `
          : nothing}

        ${this.tab === 'Environment'
          ? html`
              <div class="app-scroll runtime-scroll">
                <div class="runtime-card runtime-env">
                  ${this.environment.map(
                    item => html`
                      <div class="runtime-env-row">
                        <span>${item.label}</span>
                        <b class=${item.wrap ? 'wrap' : ''}>${item.value}</b>
                      </div>
                    `,
                  )}
                </div>
                ${this.storage
                  ? html`
                      <div class="runtime-card">
                        <div class="runtime-card-head">${icon('database', 15)}<b>Storage estimate</b></div>
                        <div class="runtime-env-row"><span>Used</span><b>${formatMegabytes(this.storage.usage)}</b></div>
                        <div class="runtime-env-row"><span>Quota</span><b>${formatMegabytes(this.storage.quota)}</b></div>
                        <div class="runtime-env-row">
                          <span>Persistent</span>
                          <b>${this.storage.persisted === null ? 'Unknown' : this.storage.persisted ? 'Granted' : 'Best effort'}</b>
                        </div>
                        <div class="runtime-bar">
                          <i style=${`width:${this.storage.quota ? Math.min(100, (this.storage.usage / this.storage.quota) * 100) : 0}%`}></i>
                        </div>
                      </div>
                    `
                  : nothing}
                <div class="runtime-card">
                  <div class="runtime-card-head">${icon('devices', 15)}<b>Runtime notes</b></div>
                  <p class="runtime-copy-text">
                    This app inspects the browser that is running the Orbit shell. Values marked
                    “not exposed” are hidden by the browser or require a secure context. Capability
                    checks request no permissions and make no third-party requests; only the Network
                    tab contacts outside servers, and only when you open it.
                  </p>
                </div>
              </div>
            `
          : nothing}
      </div>
    `;
  }
}

define('orbit-app-runtime', RuntimeApp);
