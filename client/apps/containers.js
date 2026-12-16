import { OrbitElement, html, nothing, define, styleMap } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import {
  getContainerLogs,
  getContainers,
  getContainerdContainers,
  getContainerdImages,
  getContainerdStatus,
  getDockerStatus,
  getImages,
  runContainerdAction,
  runContainerAction,
} from '../lib/system-client.js';
import { renderLoading } from './shared.js';

const stateColor = {
  running: '#73b9a2',
  exited: '#8994a2',
  stopped: '#8994a2',
  created: '#e2b95f',
  paused: '#e2b95f',
  restarting: '#82a5dc',
  dead: '#ed7078',
  unknown: '#8994a2',
};

export class ServicesPanel extends OrbitElement {
  status = null;
  containerd = null;
  backend = 'docker';
  containers = [];
  images = [];
  loading = true;
  error = '';
  busy = '';
  logs = null;

  async onConnected() {
    await this.reload();
  }

  async reload() {
    this.loading = true;
    this.error = '';
    this.requestUpdate();
    try {
      const [status, containers, images] = await Promise.all([
        getDockerStatus(),
        getContainers(),
        getImages(),
      ]);
      this.backend = 'docker';
      this.containerd = null;
      this.status = status;
      this.containers = containers;
      this.images = images;
    } catch (dockerError) {
      // Docker is the supervisor today; containerd is the path off it. Keep
      // the app useful when only the containerd socket is available.
      try {
        const containerd = await getContainerdStatus();
        const namespace = containerd?.namespace ?? 'moby';
        const [containers, images] = await Promise.all([
          getContainerdContainers({ namespace }),
          getContainerdImages({ namespace }),
        ]);
        this.backend = 'containerd';
        this.containerd = containerd;
        this.status = {
          name: 'containerd',
          version: containerd?.version ?? '',
          apiVersion: namespace,
          os: 'linux',
        };
        this.containers = containers;
        this.images = images;
        this.error = `Docker is unavailable (${dockerError?.message ?? 'unknown error'}); showing containerd namespace ${namespace}.`;
      } catch (containerdError) {
        this.backend = 'docker';
        this.containerd = null;
        this.status = null;
        this.containers = [];
        this.images = [];
        this.error = dockerError?.message ?? containerdError?.message ?? 'No container runtime is reachable.';
      }
    } finally {
      this.loading = false;
      this.requestUpdate();
    }
  }

  async act(container, action) {
    if (this.busy) return;
    this.busy = `${container.id}:${action}`;
    this.error = '';
    this.requestUpdate();
    try {
      if (this.backend === 'containerd') {
        await runContainerdAction(container.id, action, { namespace: container.namespace });
      } else {
        await runContainerAction(container.id, action);
      }
      await new Promise(resolve => setTimeout(resolve, 350));
      await this.reload();
    } catch (error) {
      this.error = error?.message ?? `Could not ${action} ${container.name}.`;
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  async showLogs(container) {
    this.busy = `${container.id}:logs`;
    this.error = '';
    this.requestUpdate();
    try {
      const data = await getContainerLogs(container.id, 160);
      this.logs = { name: container.name, text: data?.log || '(no output)' };
    } catch (error) {
      this.error = error?.message ?? 'Logs are unavailable.';
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  renderStatus() {
    const status = this.status;
    if (!status) {
      return html`
        <div class="security-card">
          <p>${this.error || 'Neither Docker nor containerd is reachable from orbitd.'}</p>
          <p class="security-note">
            Mount <code>/var/run/docker.sock</code> or
            <code>/run/containerd/containerd.sock</code> into the daemon service. The API server
            never gets either socket; it sends commands over the Mongo bus.
          </p>
          <div class="security-actions"><button @click=${() => this.reload()}>Try again</button></div>
        </div>
      `;
    }
    if (this.backend === 'containerd') {
      const namespaces = this.containerd?.namespaces ?? [];
      return html`
        <div class="security-card">
          <div class="security-row">
            <span>containerd<small>${status.version} · namespace ${status.apiVersion}</small></span>
            <span class="security-badge">Online</span>
          </div>
          ${namespaces.map(namespace => html`
            <div class="security-row">
              <span>${namespace.name}<small>${namespace.running} running of ${namespace.containers} containers</small></span>
              <span class="security-badge off">${namespace.images} images</span>
            </div>
          `)}
          <p class="security-note">
            Docker is not answering, so this is the containerd control surface: pause, resume, kill
            and delete. containerd stores no logs or container names; orbitd labels provide names.
          </p>
        </div>
      `;
    }
    return html`
      <div class="security-card">
        <div class="security-row">
          <span>${status.name ?? 'Docker engine'}<small>${status.version ?? ''} · API ${status.apiVersion ?? '?'} · ${status.os ?? ''}/${status.arch ?? ''}</small></span>
          <span class="security-badge">Online</span>
        </div>
        <div class="security-row">
          <span>Containers<small>${status.running ?? 0} running of ${status.containers ?? this.containers.length}</small></span>
          <span class="security-badge off">${this.images.length} images</span>
        </div>
      </div>
    `;
  }

  renderContainer(container) {
    const color = stateColor[container.state] ?? '#8994a2';
    const running = container.state === 'running';
    const paused = container.state === 'paused';
    const containerd = this.backend === 'containerd';
    return html`
      <div class="security-card">
        <div class="security-row">
          <span style=${styleMap({ display: 'flex', 'align-items': 'center', gap: '8px' })}>
            <span style=${styleMap({ width: '7px', height: '7px', 'border-radius': '50%', background: color, 'flex-shrink': '0' })}></span>
            <span>
              ${container.name}
              <small>${container.image} · ${container.status || container.state}${container.project ? ` · ${container.project}` : ''}</small>
            </span>
          </span>
          <span class="security-badge ${running ? '' : 'off'}">${container.state}</span>
        </div>
        <div class="security-actions">
          ${containerd
            ? html`
                ${running
                  ? html`<button
                      ?disabled=${Boolean(this.busy)}
                      @click=${() => this.act(container, 'pause')}
                    >${this.busy === `${container.id}:pause` ? 'Pausing…' : 'Pause'}</button>`
                  : nothing}
                ${paused
                  ? html`<button
                      ?disabled=${Boolean(this.busy)}
                      @click=${() => this.act(container, 'unpause')}
                    >${this.busy === `${container.id}:unpause` ? 'Resuming…' : 'Resume'}</button>`
                  : nothing}
                ${running || paused
                  ? html`<button
                      ?disabled=${Boolean(this.busy)}
                      @click=${() => this.act(container, 'kill')}
                    >${this.busy === `${container.id}:kill` ? 'Killing…' : 'Kill'}</button>`
                  : html`<button
                      class="primary"
                      ?disabled=${Boolean(this.busy)}
                      @click=${() => this.act(container, 'delete')}
                    >${this.busy === `${container.id}:delete` ? 'Deleting…' : 'Delete'}</button>`}
              `
            : html`
                ${running
                  ? html`
                      <button
                        ?disabled=${Boolean(this.busy)}
                        @click=${() => this.act(container, 'restart')}
                      >${this.busy === `${container.id}:restart` ? 'Restarting…' : 'Restart'}</button>
                      <button
                        ?disabled=${Boolean(this.busy)}
                        @click=${() => this.act(container, 'stop')}
                      >${this.busy === `${container.id}:stop` ? 'Stopping…' : 'Stop'}</button>
                    `
                  : html`
                      <button
                        class="primary"
                        ?disabled=${Boolean(this.busy)}
                        @click=${() => this.act(container, 'start')}
                      >${this.busy === `${container.id}:start` ? 'Starting…' : 'Start'}</button>
                    `}
                <button
                  ?disabled=${Boolean(this.busy)}
                  @click=${() => this.showLogs(container)}
                >${this.busy === `${container.id}:logs` ? 'Reading…' : 'Logs'}</button>
              `}
        </div>
      </div>
    `;
  }

  renderLogs() {
    if (!this.logs) return nothing;
    return html`
      <div class="security-card">
        <div class="security-row">
          <span>${this.logs.name}<small>Last 160 lines</small></span>
          <button @click=${() => {
            this.logs = null;
            this.requestUpdate();
          }}>Close</button>
        </div>
        <pre class="security-log">${this.logs.text}</pre>
      </div>
    `;
  }

  render() {
    return html`
      <div class="security-section">
        <div class="security-heading">
          ${icon('server', 14)} Engine
          <button style="margin-left:auto;font-size:10px" @click=${() => this.reload()}>Refresh</button>
        </div>
        ${this.loading && !this.status ? renderLoading() : this.renderStatus()}
        ${this.error
          ? html`<p class="security-note" style=${styleMap({ color: this.backend === 'containerd' ? '#8994a2' : '#f0b4b8' })}>${this.error}</p>`
          : nothing}
      </div>
      ${this.logs
        ? html`<div class="security-section">
            <div class="security-heading">${icon('list', 14)} Logs</div>
            ${this.renderLogs()}
          </div>`
        : nothing}
      <div class="security-section">
        <div class="security-heading">${icon('server', 14)} Containers</div>
        ${this.containers.length === 0
          ? html`<p class="security-empty">No containers. Start the compose stack first.</p>`
          : this.containers.map(container => this.renderContainer(container))}
      </div>
      <orbit-functions-panel></orbit-functions-panel>
    `;
  }
}

define('orbit-services-panel', ServicesPanel);
