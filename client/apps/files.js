import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getFilesPage } from '../lib/data-client.js';
import { formatBytes, fullDate } from '../lib/format.js';
import { renderEmpty, renderHeader, renderLoading } from './shared.js';
import { DataView, renderDataStatus, renderToolbar } from './data-view.js';
import { infiniteScroll } from './paged.js';
import { isStaticMode } from '../lib/runtime.js';
import {
  getCodeTestSummary,
  getCodeTests,
  getFsNode,
  getFsRevisions,
  getFsTree,
  importFsFromDrive,
  putFsNode,
  revertFsNode,
  runFunctionTest,
  saveFunction,
} from '../lib/system-client.js';

const SORTS = [
  { value: 'recent', label: 'Recently updated' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A–Z' },
  { value: 'name-desc', label: 'Name Z–A' },
];

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'images', label: 'Images' },
  { value: 'pdf', label: 'PDF' },
  { value: 'documents', label: 'Documents' },
  { value: 'folders', label: 'Folders' },
];

const isText = mime => {
  const value = String(mime || '').toLowerCase();
  return (
    value.startsWith('text/') ||
    value === 'application/json' ||
    value === 'application/xml' ||
    value === 'application/javascript' ||
    value === 'application/typescript'
  );
};

function fileKind(file) {
  if (file.mimeType === 'application/vnd.google-apps.folder') return 'Folder';
  if (/^image\//.test(file.mimeType ?? '')) return 'Image';
  if (/pdf/.test(file.mimeType ?? '')) return 'PDF';
  if (isText(file.contentMime)) return 'Text';
  return file.mimeType?.split('.').pop()?.replace('vnd.google-apps.', '') ?? 'file';
}

function fileIcon(file, size = 21) {
  const mime = file?.mimeType ?? '';
  if (mime === 'application/vnd.google-apps.folder') return icon('folder', size, { className: 'text-amber-200' });
  if (/^image\//.test(mime)) return icon('image', size, { className: 'text-emerald-300' });
  if (/pdf/.test(mime)) return icon('book-open', size, { className: 'text-destructive' });
  if (isText(file.contentMime)) return icon('file-text', size, { className: 'text-sky-200' });
  return icon('file', size, { className: 'text-sky-200' });
}

export class FilesApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  data = new DataView({
    key: 'files',
    pageSize: 120,
    sorts: SORTS,
    filters: FILTERS,
    views: ['list', 'grid'],
    defaultSort: 'recent',
    defaultFilter: 'all',
    defaultView: 'list',
    fetch: ({ q, sort, filter, cursor, limit }) => getFilesPage({ q, sort, filter, cursor, limit }),
  });

  mode = 'drive';
  selected = null;
  previewText = '';
  previewState = 'idle';

  workspaceNodes = [];
  wsPath = '';
  wsNode = null;
  wsContent = '';
  wsDirty = false;
  wsBusy = '';
  wsNotice = '';
  wsError = '';
  wsRevisions = [];
  wsSummary = null;
  wsTests = [];
  newPath = '/work/notes.md';

  onConnected() {
    this.subscribeStore(this.data.view);
    this.onCleanup(this.data.subscribe(() => this.requestUpdate()));
    this.data.start();
    this.loadWorkspace();
  }

  onDisconnected() {
    this.data.stop();
  }

  /* ------------------------------------------------------------- Drive */

  select(file) {
    this.selected = file;
    this.previewText = '';
    this.previewState = 'idle';
    this.requestUpdate();
    if (file?.editable || isText(file?.contentMime)) this.loadPreview(file);
  }

  async loadPreview(file) {
    const id = file.id;
    this.previewState = 'loading';
    this.requestUpdate();
    try {
      const response = await fetch(`/api/media/drive/${encodeURIComponent(id)}`, {
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(`Preview failed (${response.status})`);
      const text = await response.text();
      if (this.selected?.id !== id) return;
      this.previewText = text.slice(0, 200_000);
      this.previewState = 'ready';
    } catch (error) {
      if (this.selected?.id !== id) return;
      this.previewState = 'error';
      this.previewText = error?.message ?? 'The preview could not be loaded.';
    }
    this.requestUpdate();
  }

  async editCopy() {
    const file = this.selected;
    if (!file || this.wsBusy) return;
    this.wsBusy = 'import';
    this.wsError = '';
    this.requestUpdate();
    try {
      const node = await importFsFromDrive(file.id, { name: file.title });
      await this.loadWorkspace();
      await this.openNode(node.path);
      this.mode = 'workspace';
      this.selected = null;
      this.wsNotice = `Editing a local copy at ${node.path}. The Drive original is untouched.`;
    } catch (error) {
      this.wsError = error?.message ?? 'The file could not be copied into the workspace.';
    } finally {
      this.wsBusy = '';
      this.requestUpdate();
    }
  }

  renderPreview(file) {
    const mime = String(file.contentMime || file.mimeType || '').toLowerCase();
    const src = `/api/media/drive/${encodeURIComponent(file.id)}`;
    if (!file.stored) {
      return html`
        <div class="file-preview-empty">
          ${icon('cloud', 24)}
          <b>Saved in Drive, not on this device yet</b>
          <small>
            The background sync has the index. Content downloads in bounded batches;
            keep this file selected and it will appear after the next Drive cycle.
          </small>
          ${file.link
            ? html`<a class="contact-action" href=${file.link} target="_blank" rel="noreferrer">
                ${icon('external-link')} Open in Google Drive
              </a>`
            : nothing}
        </div>
      `;
    }
    if (/^image\//.test(mime)) {
      return html`<img class="file-preview-image" src=${src} alt=${file.title} loading="lazy" />`;
    }
    if (mime === 'application/pdf') {
      return html`<iframe class="file-preview-frame" src=${src} title=${file.title}></iframe>`;
    }
    if (/^video\//.test(mime)) {
      return html`<video class="file-preview-media" src=${src} controls preload="metadata"></video>`;
    }
    if (/^audio\//.test(mime)) {
      return html`<audio class="file-preview-media" src=${src} controls preload="metadata"></audio>`;
    }
    if (isText(mime)) {
      if (this.previewState === 'loading') return renderLoading();
      return html`
        <pre class="security-log file-preview-text">${this.previewText || '(empty file)'}</pre>
      `;
    }
    return html`
      <div class="file-preview-empty">
        ${icon('file', 24)}
        <b>${fileKind(file)}</b>
        <small>No inline preview for this format. Download it to open locally.</small>
      </div>
    `;
  }

  renderDrive() {
    const selected = this.selected;
    if (selected) {
      const download = `/api/media/drive/${encodeURIComponent(selected.id)}?download=1`;
      return html`
        <div class="app-scroll">
          <div class="detail-panel file-detail">
            <button class="detail-close" @click=${() => this.select(null)}>${icon('x')}</button>
            <h2 class="truncate">${selected.title}</h2>
            <p>${selected.mimeType || selected.contentMime || 'file'}</p>
            <div class="file-actions">
              <a class="contact-action" href=${download} download>
                ${icon('download')} Download
              </a>
              ${selected.editable
                ? html`<button
                    class="contact-action"
                    ?disabled=${Boolean(this.wsBusy)}
                    @click=${() => this.editCopy()}
                  >${icon('file-text')} ${this.wsBusy === 'import' ? 'Copying…' : 'Edit a copy'}</button>`
                : nothing}
              ${selected.link
                ? html`<a class="contact-action" href=${selected.link} target="_blank" rel="noreferrer">
                    ${icon('external-link')} Google Drive
                  </a>`
                : nothing}
            </div>
            <div class="file-meta">
              <span class="security-badge ${selected.stored ? '' : 'off'}">
                ${selected.stored ? 'Stored locally' : 'Index only'}
              </span>
              <span class="detail-line">${icon('database', 15)} ${formatBytes(selected.size)}</span>
              <span class="detail-line">${icon('calendar-days', 15)} Updated ${fullDate(selected.updatedAt)}</span>
              ${selected.contentError ? html`<span class="code-error">${selected.contentError}</span>` : nothing}
            </div>
            ${this.renderPreview(selected)}
            ${this.wsError ? html`<p class="security-note code-error">${this.wsError}</p>` : nothing}
          </div>
        </div>
      `;
    }

    const visible = this.data.items;
    return html`
      ${renderToolbar(this.data, {
        label: 'Search Files',
        placeholder: 'Search every indexed Drive file',
        countLabel: 'files',
      })}
      <div class="app-scroll files-body" @scroll=${infiniteScroll(this.data)}>
        ${this.data.loading && !visible.length
          ? renderLoading()
          : visible.length
            ? this.data.viewMode === 'grid'
              ? html`
                  <div class="file-grid">
                    ${visible.map(
                      file => html`
                        <button class="file-card" @click=${() => this.select(file)}>
                          <span class="file-card-icon">${fileIcon(file, 22)}</span>
                          <b class="truncate">${file.title}</b>
                          <small class="truncate">${fileKind(file)} · ${formatBytes(file.size)}</small>
                        </button>
                      `,
                    )}
                  </div>
                `
              : visible.map(
                  file => html`
                    <button class="file-row" @click=${() => this.select(file)}>
                      ${fileIcon(file)}
                      <span class="flex-1 text-left">
                        <span class="block truncate">${file.title}</span>
                        <small>
                          ${fileKind(file)} · ${formatBytes(file.size)}
                          ${file.stored ? '' : ' · index only'}
                        </small>
                      </span>
                      ${file.stored ? icon('device-floppy', 13, { className: 'file-stored' }) : nothing}
                      ${icon('chevron-right', 16)}
                    </button>
                  `,
                )
            : renderEmpty({ title: 'No files found', text: 'Try a different file name, type or filter.' })}
        ${renderDataStatus(this.data, 'files')}
      </div>
    `;
  }

  /* --------------------------------------------------------- Workspace */

  async loadWorkspace() {
    try {
      const [work, fn] = await Promise.all([
        getFsTree('/work', { content: false }).catch(() => []),
        getFsTree('/fn', { content: false }).catch(() => []),
      ]);
      this.workspaceNodes = [...work, ...fn]
        .filter(node => node.kind === 'file' || node.kind === 'lambda')
        .sort((a, b) => String(a.path).localeCompare(String(b.path)));
      if (this.wsPath && !this.workspaceNodes.some(node => node.path === this.wsPath)) {
        this.wsPath = '';
        this.wsNode = null;
      }
      this.requestUpdate();
    } catch (error) {
      this.wsError = error?.message ?? 'The workspace could not be listed.';
      this.requestUpdate();
    }
  }

  async openNode(path) {
    if (!path || this.wsBusy) return;
    this.wsBusy = 'open';
    this.wsError = '';
    this.wsNotice = '';
    this.requestUpdate();
    try {
      const node = await getFsNode(path);
      if (!node) throw new Error(`No node at ${path}.`);
      this.wsPath = path;
      this.wsNode = node;
      this.wsContent = node.content ?? '';
      this.wsDirty = false;
      await this.loadNodeHistory(node);
    } catch (error) {
      this.wsError = error?.message ?? 'The file could not be opened.';
    } finally {
      this.wsBusy = '';
      this.requestUpdate();
    }
  }

  async loadNodeHistory(node = this.wsNode) {
    if (!node) return;
    this.wsRevisions = await getFsRevisions(node.path, { limit: 10 }).catch(() => []);
    if (node.path.startsWith('/fn/')) {
      const name = node.name;
      [this.wsSummary, this.wsTests] = await Promise.all([
        getCodeTestSummary({ name }).catch(() => null),
        getCodeTests({ name, limit: 6 }).catch(() => []),
      ]);
    } else {
      this.wsSummary = null;
      this.wsTests = [];
    }
  }

  async saveWorkspace() {
    if (!this.wsNode || this.wsBusy) return;
    this.wsBusy = 'save';
    this.wsError = '';
    this.wsNotice = '';
    this.requestUpdate();
    try {
      const node = this.wsPath.startsWith('/fn/')
        ? await saveFunction(this.wsNode.name, {
            source: this.wsContent,
            backend: this.wsNode.props?.backend === 'wasm' ? 'wasm' : 'native',
            enabled: this.wsNode.props?.enabled !== false,
            version: this.wsNode.version,
          }).then(async saved => getFsNode(this.wsPath))
        : await putFsNode({
            path: this.wsPath,
            kind: 'file',
            content: this.wsContent,
            props: this.wsNode.props ?? {},
            version: this.wsNode.version,
          });
      this.wsNode = node;
      this.wsContent = node.content ?? this.wsContent;
      this.wsDirty = false;
      this.wsNotice = `Saved v${node.version}.`;
      await this.loadNodeHistory(node);
      await this.loadWorkspace();
    } catch (error) {
      this.wsError = error?.message ?? 'The file could not be saved.';
    } finally {
      this.wsBusy = '';
      this.requestUpdate();
    }
  }

  async testWorkspace() {
    if (!this.wsNode || !this.wsPath.startsWith('/fn/') || this.wsBusy) return;
    this.wsBusy = 'test';
    this.wsError = '';
    this.wsNotice = '';
    this.requestUpdate();
    try {
      const response = await runFunctionTest(this.wsNode.name, {
        ...(this.wsDirty ? { source: this.wsContent, version: this.wsNode.version } : {}),
        method: 'GET',
      });
      const test = response?.test ?? null;
      if (test?.version) {
        this.wsNode = { ...this.wsNode, version: test.version };
        if (this.wsDirty) this.wsDirty = false;
      }
      this.wsNotice = test?.ok
        ? `Test passed in ${test.durationMs} ms.`
        : 'Test failed; the checks below show why.';
      await this.loadNodeHistory(this.wsNode);
    } catch (error) {
      this.wsError = error?.message ?? 'The test could not be run.';
    } finally {
      this.wsBusy = '';
      this.requestUpdate();
    }
  }

  async restore(version) {
    if (!this.wsNode || this.wsBusy) return;
    this.wsBusy = `restore:${version}`;
    this.wsError = '';
    this.requestUpdate();
    try {
      const node = await revertFsNode(this.wsPath, version, {
        currentVersion: this.wsNode.version,
      });
      this.wsNode = node;
      this.wsContent = node.content ?? '';
      this.wsDirty = false;
      this.wsNotice = `Restored v${version} as v${node.version}.`;
      await this.loadNodeHistory(node);
      await this.loadWorkspace();
    } catch (error) {
      this.wsError = error?.message ?? `Could not restore v${version}.`;
    } finally {
      this.wsBusy = '';
      this.requestUpdate();
    }
  }

  async createNode() {
    const path = this.newPath.trim();
    if (!path || this.wsBusy) return;
    this.wsBusy = 'create';
    this.wsError = '';
    this.requestUpdate();
    try {
      const node = await putFsNode({ path, kind: 'file', content: '' });
      await this.loadWorkspace();
      await this.openNode(node.path);
      this.wsNotice = `Created ${node.path}.`;
    } catch (error) {
      this.wsError = error?.message ?? 'The file could not be created.';
    } finally {
      this.wsBusy = '';
      this.requestUpdate();
    }
  }

  renderWorkspaceList() {
    return html`
      <div class="security-card">
        <div class="security-row">
          <span>
            Local workspace
            <small>Text and code in ${isStaticMode() ? 'IndexedDB' : 'MongoDB'} · versions and tests recorded</small>
          </span>
          <span class="security-badge">${this.workspaceNodes.length}</span>
        </div>
        <div class="workspace-list">
          ${this.workspaceNodes.length === 0
            ? html`<p class="security-empty">
                No files yet. Create one below, or open a text Drive file and choose
                “Edit a copy”.
              </p>`
            : this.workspaceNodes.map(
                node => html`
                  <button
                    class="workspace-row ${node.path === this.wsPath ? 'active' : ''}"
                    @click=${() => this.openNode(node.path)}
                  >
                    ${icon(node.kind === 'lambda' ? 'code' : 'file-text', 15)}
                    <span class="truncate">${node.path}</span>
                    <small>v${node.version}</small>
                  </button>
                `,
              )}
        </div>
        <div class="code-row workspace-create">
          <input
            class="code-input"
            .value=${this.newPath}
            spellcheck="false"
            @input=${event => {
              this.newPath = event.target.value;
            }}
          />
          <button ?disabled=${Boolean(this.wsBusy)} @click=${() => this.createNode()}>
            ${this.wsBusy === 'create' ? 'Creating…' : 'New file'}
          </button>
        </div>
      </div>
    `;
  }

  renderWorkspaceEditor() {
    if (!this.wsNode) return renderEmpty({
      title: 'Open a file to edit',
      text: 'Choose a workspace file, or copy a text Drive file here.',
    });
    const isLambda = this.wsPath.startsWith('/fn/');
    return html`
      <div class="security-card">
        <div class="security-row">
          <span>
            ${this.wsPath}
            <small>
              v${this.wsNode.version}
              ${this.wsDirty ? ' · unsaved changes' : ''}
              ${this.wsNode.bytes ? ` · ${formatBytes(this.wsNode.bytes)}` : ''}
            </small>
          </span>
          <span class="security-badge ${this.wsDirty ? 'off' : ''}">
            ${this.wsDirty ? 'dirty' : isLambda ? 'lambda' : 'saved'}
          </span>
        </div>
        <textarea
          class="code-editor file-editor"
          spellcheck="false"
          .value=${this.wsContent}
          @input=${event => {
            this.wsContent = event.target.value;
            this.wsDirty = true;
          }}
        ></textarea>
        <div class="security-actions">
          <button class="primary" ?disabled=${Boolean(this.wsBusy)} @click=${() => this.saveWorkspace()}>
            ${this.wsBusy === 'save' ? 'Saving…' : 'Save'}
          </button>
          ${isLambda
            ? html`<button ?disabled=${Boolean(this.wsBusy)} @click=${() => this.testWorkspace()}>
                ${this.wsBusy === 'test' ? 'Testing…' : 'Run test'}
              </button>`
            : nothing}
          <button ?disabled=${Boolean(this.wsBusy)} @click=${() => this.loadNodeHistory(this.wsNode)}>
            Refresh history
          </button>
        </div>
        ${this.wsNotice ? html`<p class="security-note">${this.wsNotice}</p>` : nothing}
        ${this.wsError ? html`<p class="security-note code-error">${this.wsError}</p>` : nothing}
        ${isLambda ? this.renderTestSummary() : nothing}
      </div>
      ${this.renderRevisions()}
    `;
  }

  renderTestSummary() {
    if (!this.wsSummary?.total) return nothing;
    return html`
      <div class="file-meta test-summary">
        <span class="security-badge ${this.wsSummary.failed ? 'off' : ''}">
          ${Math.round((this.wsSummary.passRate ?? 0) * 100)}% ·
          ${this.wsSummary.passed}/${this.wsSummary.total}
        </span>
        <span class="detail-line">${icon('activity', 15)} streak ${this.wsSummary.streak ?? 0}</span>
        <span class="detail-line">
          ${icon('clock', 15)} avg ${this.wsSummary.avgDurationMs ?? '—'} ms
        </span>
      </div>
    `;
  }

  renderRevisions() {
    if (!this.wsRevisions.length) return nothing;
    return html`
      <div class="security-section">
        <div class="security-heading">${icon('history', 14)} Revisions</div>
        ${this.wsRevisions.map(
          revision => html`
            <div class="security-card">
              <div class="security-row">
                <span>
                  v${revision.version}
                  <small>
                    ${revision.action} · ${formatBytes(revision.bytes)} ·
                    ${fullDate(revision.createdAt)}
                  </small>
                </span>
                <button
                  ?disabled=${Boolean(this.wsBusy) || revision.version === this.wsNode?.version}
                  @click=${() => this.restore(revision.version)}
                >
                  ${this.wsBusy === `restore:${revision.version}`
                    ? 'Restoring…'
                    : revision.version === this.wsNode?.version
                      ? 'Current'
                      : 'Restore'}
                </button>
              </div>
            </div>
          `,
        )}
      </div>
    `;
  }

  renderWorkspace() {
    return html`
      <div class="app-scroll workspace-body">
        <div class="security-section">
          <div class="security-heading">${icon('files', 14)} Workspace</div>
          ${this.wsError ? html`<p class="security-note code-error">${this.wsError}</p>` : nothing}
          ${this.renderWorkspaceList()}
        </div>
        ${this.renderWorkspaceEditor()}
      </div>
    `;
  }

  render() {
    const selected = this.selected;
    const title = this.mode === 'workspace' ? 'Workspace' : selected?.title ?? 'Files';
    const subtitle =
      this.mode === 'workspace'
        ? `${this.workspaceNodes.length} local files · edit, version, test`
        : selected
          ? selected.mimeType
          : `${this.data.total.toLocaleString()} Drive files · previews, downloads and local copies`;
    return html`
      <div class="app-page">
        ${renderHeader({
          title,
          subtitle,
          onBack: selected
            ? () => this.select(null)
            : this.mode === 'workspace'
              ? () => this.switchMode('drive')
              : () => this.onBack?.(),
          action: html`
            <div class="workspace-toggle">
              <button
                class=${this.mode === 'drive' ? 'active' : ''}
                @click=${() => this.switchMode('drive')}
              >Drive</button>
              <button
                class=${this.mode === 'workspace' ? 'active' : ''}
                @click=${() => this.switchMode('workspace')}
              >Workspace</button>
            </div>
          `,
        })}
        ${this.mode === 'workspace' ? this.renderWorkspace() : this.renderDrive()}
      </div>
    `;
  }

  switchMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.selected = null;
    this.wsError = '';
    this.requestUpdate();
    if (mode === 'workspace') this.loadWorkspace();
  }
}

define('orbit-app-files', FilesApp);
