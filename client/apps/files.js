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
import {
  diffSiteText,
  isSiteTextPath,
  normalizeSitePath,
  validateRepoConfig,
} from '../lib/site-source-core.js';
import {
  bootstrapSiteSource,
  deleteSiteDraft,
  getSiteFile,
  getSiteStatus,
  releaseSite as releaseSiteToGitHub,
  revertSiteDraft,
  saveSiteConfig,
  saveSiteDraft,
  setSiteDraftsActive,
} from '../lib/site-source.js';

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

  siteConfig = null;
  siteFiles = [];
  siteCounts = { total: 0, added: 0, modified: 0, deleted: 0, unchanged: 0, changed: 0 };
  siteReleases = [];
  sitePath = '';
  siteRecord = null;
  siteContent = '';
  siteDirty = false;
  siteBusy = '';
  siteNotice = '';
  siteError = '';
  siteFilter = '';
  siteOnlyChanged = false;
  siteDiffOpen = false;
  siteDiff = null;
  siteConfigLoaded = false;
  siteOwner = '';
  siteRepo = '';
  siteBranch = 'main';
  siteMessage = '';
  siteNewPath = '';
  siteForce = false;
  siteLastLoadSource = '';
  siteProgress = null;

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

  /* -------------------------------------------------------------- Site */

  siteStatusLabel(status) {
    if (status === 'modified') return 'Modified';
    if (status === 'added') return 'Added';
    if (status === 'deleted') return 'Deleted';
    return 'Unchanged';
  }

  siteSourceLabel(source) {
    if (source === 'github') return 'GitHub';
    if (source === 'server') return 'server snapshot';
    if (source === 'indexeddb') return 'IndexedDB';
    return source || 'unknown';
  }

  visibleSiteFiles() {
    const needle = this.siteFilter.trim().toLowerCase();
    return this.siteFiles.filter(file => {
      if (this.siteOnlyChanged && file.status === 'unchanged') return false;
      if (needle && !file.path.toLowerCase().includes(needle)) return false;
      return true;
    });
  }

  async refreshSiteStatus() {
    const status = await getSiteStatus();
    this.siteConfig = status.config;
    this.siteFiles = status.files;
    this.siteCounts = status.counts;
    this.siteReleases = status.releases;
    if (!this.siteConfigLoaded) {
      this.siteConfigLoaded = true;
      this.siteOwner = status.config.owner || status.inferredRepo?.owner || '';
      this.siteRepo = status.config.repo || status.inferredRepo?.repo || '';
      this.siteBranch =
        status.config.branch || status.inferredRepo?.branch || 'main';
    }
    return status;
  }

  async loadSite() {
    if (this.siteBusy) return;
    this.siteError = '';
    try {
      await this.refreshSiteStatus();
      if (this.sitePath) {
        const record = await getSiteFile(this.sitePath).catch(() => null);
        if (record) {
          this.siteRecord = record;
          if (!this.siteDirty) this.siteContent = record.content ?? '';
        } else {
          this.sitePath = '';
          this.siteRecord = null;
          this.siteContent = '';
          this.siteDirty = false;
        }
      }
    } catch (error) {
      this.siteError = error?.message ?? 'The site source status could not be read.';
    }
    this.requestUpdate();
  }

  async openSiteFile(path) {
    if (this.siteBusy || !path) return;
    if (this.siteDirty) {
      this.siteNotice = '';
      this.siteError = 'Save or discard the editor changes before opening another file.';
      this.requestUpdate();
      return;
    }
    this.siteBusy = 'open';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      const record = await getSiteFile(path);
      if (!record) throw new Error(`No site source file at ${path}.`);
      this.sitePath = path;
      this.siteRecord = record;
      this.siteContent = record.content ?? '';
      this.siteDirty = false;
      this.siteDiffOpen = false;
      this.siteDiff = null;
    } catch (error) {
      this.siteError = error?.message ?? `Could not open ${path}.`;
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async saveGitHubConfig() {
    if (this.siteBusy) return;
    this.siteBusy = 'config';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      const target = validateRepoConfig({
        owner: this.siteOwner,
        repo: this.siteRepo,
        branch: this.siteBranch,
      });
      const config = await saveSiteConfig(target);
      this.siteConfig = config;
      this.siteOwner = config.owner;
      this.siteRepo = config.repo;
      this.siteBranch = config.branch;
      this.siteNotice = `Repository set to ${config.owner}/${config.repo}@${config.branch}.`;
    } catch (error) {
      this.siteError = error?.message ?? 'The GitHub repository setting could not be saved.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async loadSiteSource(source, force = false) {
    if (this.siteBusy) return;
    if (this.siteDirty) {
      this.siteError = 'Save or discard the editor changes before reloading site source.';
      this.requestUpdate();
      return;
    }
    this.siteBusy = source === 'github' ? 'load-github' : 'load-server';
    this.siteError = '';
    this.siteNotice = '';
    this.siteForce = false;
    this.siteProgress = null;
    this.siteLastLoadSource = source;
    this.requestUpdate();
    try {
      const options = { source, force };
      if (source === 'github') {
        options.owner = this.siteOwner;
        options.repo = this.siteRepo;
        options.branch = this.siteBranch;
        options.onProgress = progress => {
          this.siteProgress = progress;
          this.requestUpdate();
        };
      }
      const result = await bootstrapSiteSource(options);
      this.siteOwner = result.config.owner || this.siteOwner;
      this.siteRepo = result.config.repo || this.siteRepo;
      this.siteBranch = result.config.branch || this.siteBranch || 'main';
      this.siteConfigLoaded = true;
      this.sitePath = '';
      this.siteRecord = null;
      this.siteContent = '';
      this.siteDirty = false;
      this.siteDiffOpen = false;
      this.siteDiff = null;
      await this.refreshSiteStatus();
      const label = source === 'github' ? 'GitHub' : 'server snapshot';
      this.siteNotice = `Loaded ${result.files} source files from ${label}.`;
    } catch (error) {
      this.siteError = error?.message ?? 'The site source could not be loaded.';
      if (error?.code === 'SITE_DIRTY') {
        this.siteForce = true;
        this.siteLastLoadSource = source;
      }
    } finally {
      this.siteBusy = '';
      this.siteProgress = null;
      this.requestUpdate();
    }
  }

  async forceLoadSiteSource() {
    const source = this.siteLastLoadSource || 'server';
    await this.loadSiteSource(source, true);
  }

  async saveSelectedSiteDraft() {
    if (!this.sitePath || !this.siteRecord || this.siteBusy) return;
    this.siteBusy = 'save';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      await saveSiteDraft(this.sitePath, this.siteContent);
      const record = await getSiteFile(this.sitePath);
      this.siteRecord = record;
      this.siteContent = record?.content ?? this.siteContent;
      this.siteDirty = false;
      await this.refreshSiteStatus();
      this.siteNotice = `Saved draft for ${this.sitePath} (${this.siteStatusLabel(record?.status)}).`;
      if (this.siteDiffOpen) this.updateSiteDiff();
    } catch (error) {
      this.siteError = error?.message ?? 'The site draft could not be saved.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  discardSiteEdits() {
    if (!this.siteRecord) return;
    this.siteContent = this.siteRecord.content ?? '';
    this.siteDirty = false;
    this.siteError = '';
    this.siteNotice = 'Discarded unsaved editor changes.';
    if (this.siteDiffOpen) this.updateSiteDiff();
    this.requestUpdate();
  }

  async deleteSelectedSiteFile() {
    if (!this.sitePath || !this.siteRecord || this.siteBusy) return;
    this.siteBusy = 'delete';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      await deleteSiteDraft(this.sitePath);
      const record = await getSiteFile(this.sitePath).catch(() => null);
      if (record) {
        this.siteRecord = record;
        this.siteContent = record.content ?? '';
        this.siteDirty = false;
        this.siteNotice = `${this.sitePath} will be deleted when drafts are released.`;
      } else {
        this.siteNotice = `Removed added file ${this.sitePath}.`;
        this.sitePath = '';
        this.siteRecord = null;
        this.siteContent = '';
        this.siteDirty = false;
      }
      this.siteDiffOpen = false;
      this.siteDiff = null;
      await this.refreshSiteStatus();
    } catch (error) {
      this.siteError = error?.message ?? 'The site file could not be deleted.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async revertSelectedSiteFile() {
    if (!this.sitePath || !this.siteRecord || this.siteBusy) return;
    this.siteBusy = 'revert';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      const path = this.sitePath;
      const result = await revertSiteDraft(path);
      const record = result?.removed ? null : await getSiteFile(path).catch(() => null);
      if (record) {
        this.siteRecord = record;
        this.siteContent = record.content ?? '';
        this.siteNotice = `Reverted ${path} to its base source.`;
      } else {
        this.siteNotice = `Removed added file ${path}.`;
        this.sitePath = '';
        this.siteRecord = null;
        this.siteContent = '';
      }
      this.siteDirty = false;
      this.siteDiffOpen = false;
      this.siteDiff = null;
      await this.refreshSiteStatus();
    } catch (error) {
      this.siteError = error?.message ?? 'The site draft could not be reverted.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async revertAllSiteDrafts() {
    if (this.siteBusy) return;
    this.siteBusy = 'revert-all';
    this.siteError = '';
    this.siteNotice = '';
    this.siteForce = false;
    this.requestUpdate();
    try {
      const result = await revertSiteDraft(null);
      this.sitePath = '';
      this.siteRecord = null;
      this.siteContent = '';
      this.siteDirty = false;
      this.siteDiffOpen = false;
      this.siteDiff = null;
      await this.refreshSiteStatus();
      const changed = result?.counts?.changed ?? 0;
      this.siteNotice = changed
        ? `Reverted all drafts; ${changed} file(s) still differ from base.`
        : 'Reverted all site drafts to the base source.';
    } catch (error) {
      this.siteError = error?.message ?? 'The site drafts could not be reverted.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async createSiteFile() {
    if (this.siteBusy) return;
    this.siteError = '';
    this.siteNotice = '';
    let clean;
    try {
      clean = normalizeSitePath(this.siteNewPath);
      if (!isSiteTextPath(clean)) {
        throw new Error('Use a text source extension (.html, .css, .js, .json, .svg, .md).');
      }
      if (this.siteFiles.some(file => file.path === clean)) {
        throw new Error(`${clean} already exists; open it from the list instead.`);
      }
    } catch (error) {
      this.siteError = error?.message ?? 'Enter a valid site source path.';
      this.requestUpdate();
      return;
    }
    this.siteBusy = 'create';
    this.requestUpdate();
    try {
      await saveSiteDraft(clean, '');
      this.siteNewPath = '';
      await this.refreshSiteStatus();
      const record = await getSiteFile(clean);
      this.sitePath = clean;
      this.siteRecord = record;
      this.siteContent = record?.content ?? '';
      this.siteDirty = false;
      this.siteDiffOpen = false;
      this.siteDiff = null;
      this.siteNotice = `Added draft ${clean}.`;
    } catch (error) {
      this.siteError = error?.message ?? 'The site file could not be added.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async previewSiteDrafts() {
    if (this.siteBusy) return;
    if (this.siteDirty) {
      this.siteError = 'Save or discard the editor changes before previewing drafts.';
      this.requestUpdate();
      return;
    }
    this.siteBusy = 'preview';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      const config = await setSiteDraftsActive(true);
      this.siteConfig = config;
      this.siteNotice = 'Draft files are active. Reloading the shell…';
      this.requestUpdate();
      const url = new URL(window.location.href);
      url.searchParams.set('site', 'draft');
      window.location.assign(url.href);
    } catch (error) {
      this.siteError = error?.message ?? 'Drafts could not be activated.';
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async reloadBaseSite() {
    if (this.siteBusy) return;
    this.siteBusy = 'base';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      const config = await setSiteDraftsActive(false);
      this.siteConfig = config;
      this.siteNotice = 'Base files are active. Reloading the shell…';
      this.requestUpdate();
      const url = new URL(window.location.href);
      url.searchParams.set('site', 'base');
      window.location.assign(url.href);
    } catch (error) {
      this.siteError = error?.message ?? 'The base site could not be selected.';
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  async releaseSiteDrafts() {
    if (this.siteBusy) return;
    if (this.siteDirty) {
      this.siteError = 'Save the current editor changes before releasing.';
      this.requestUpdate();
      return;
    }
    this.siteBusy = 'release';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    try {
      const result = await releaseSiteToGitHub({
        owner: this.siteOwner,
        repo: this.siteRepo,
        branch: this.siteBranch,
        message: this.siteMessage,
      });
      this.siteMessage = '';
      this.siteConfig = result.config;
      this.siteOwner = result.config.owner || this.siteOwner;
      this.siteRepo = result.config.repo || this.siteRepo;
      this.siteBranch = result.config.branch || this.siteBranch;
      await this.refreshSiteStatus();
      if (this.sitePath) {
        const record = await getSiteFile(this.sitePath).catch(() => null);
        if (record) {
          this.siteRecord = record;
          this.siteContent = record.content ?? '';
          this.siteDirty = false;
          if (this.siteDiffOpen) this.updateSiteDiff();
        }
      }
      const sha = String(result.release?.commitSha ?? '').slice(0, 10);
      this.siteNotice = `Released ${sha} to ${result.config.owner}/${result.config.repo}@${result.config.branch}.`;
    } catch (error) {
      this.siteError = error?.message ?? 'The site release could not be committed to GitHub.';
    } finally {
      this.siteBusy = '';
      this.requestUpdate();
    }
  }

  updateSiteDiff() {
    const record = this.siteRecord;
    if (!record) {
      this.siteDiff = null;
      return;
    }
    this.siteDiff = diffSiteText(record.baseContent ?? '', this.siteContent);
  }

  toggleSiteDiff() {
    if (!this.siteRecord) return;
    this.siteDiffOpen = !this.siteDiffOpen;
    if (this.siteDiffOpen) this.updateSiteDiff();
    this.requestUpdate();
  }

  renderSiteFileList() {
    const files = this.visibleSiteFiles();
    if (!this.siteFiles.length) {
      return html`<p class="security-empty">
        No site source is stored yet. Load the server snapshot or a GitHub repository above.
      </p>`;
    }
    if (!files.length) {
      return html`<p class="security-empty">
        ${this.siteOnlyChanged
          ? 'No drafts match the current filter.'
          : 'No site files match that filter.'}
      </p>`;
    }
    return html`
      <div class="site-file-list">
        ${files.map(
          file => html`
            <button
              class="site-file-row ${file.path === this.sitePath ? 'active' : ''}"
              @click=${() => this.openSiteFile(file.path)}
            >
              ${icon('file-text', 14)}
              <span class="truncate">${file.path}</span>
              <span class="site-status ${file.status}">${this.siteStatusLabel(file.status)}</span>
            </button>
          `,
        )}
      </div>
    `;
  }

  renderSiteEditor() {
    if (!this.sitePath || !this.siteRecord) {
      return html`
        <div class="security-section">
          <div class="security-heading">${icon('file-text', 14)} Site editor</div>
          ${renderEmpty({
            title: 'Open a site file to edit',
            text: 'Choose HTML, CSS or JS from the source list above. Drafts stay in this browser until released.',
          })}
        </div>
      `;
    }
    const record = this.siteRecord;
    const status = record.status;
    const diff = this.siteDiff;
    return html`
      <div class="security-section">
        <div class="security-heading">${icon('file-text', 14)} Site editor</div>
        <div class="security-card">
          <div class="security-row">
            <span>
              ${this.sitePath}
              <small>
                ${this.siteStatusLabel(status)}
                ${this.siteDirty ? ' · unsaved editor changes' : ''}
                · ${formatBytes(record.size ?? 0)}
                · ${record.repoPath}
              </small>
            </span>
            <span class="site-status ${this.siteDirty ? 'modified' : status}">
              ${this.siteDirty ? 'Unsaved' : this.siteStatusLabel(status)}
            </span>
          </div>
          <textarea
            class="code-editor file-editor"
            spellcheck="false"
            aria-label=${`Edit ${this.sitePath}`}
            .value=${this.siteContent}
            @input=${event => {
              this.siteContent = event.target.value;
              this.siteDirty = true;
              if (this.siteDiffOpen) this.updateSiteDiff();
              this.requestUpdate();
            }}
          ></textarea>
          <div class="security-actions">
            <button
              class="primary"
              ?disabled=${Boolean(this.siteBusy) || !this.siteDirty}
              @click=${() => this.saveSelectedSiteDraft()}
            >
              ${this.siteBusy === 'save' ? 'Saving…' : 'Save draft'}
            </button>
            <button
              ?disabled=${Boolean(this.siteBusy) || !this.siteDirty}
              @click=${() => this.discardSiteEdits()}
            >Discard edits</button>
            <button
              ?disabled=${Boolean(this.siteBusy) || status === 'unchanged'}
              @click=${() => this.revertSelectedSiteFile()}
            >Revert to base</button>
            <button
              ?disabled=${Boolean(this.siteBusy)}
              @click=${() => this.deleteSelectedSiteFile()}
            >${record.hasBase ? 'Delete file' : 'Remove added file'}</button>
            ${status === 'modified'
              ? html`<button @click=${() => this.toggleSiteDiff()}>
                  ${this.siteDiffOpen ? 'Hide diff' : 'Show diff'}
                </button>`
              : nothing}
          </div>
          ${this.siteDiffOpen && diff
            ? html`
                <p class="security-note">
                  ${diff.added} line(s) added · ${diff.removed} line(s) removed
                  ${diff.truncated ? ' · display truncated' : ''}
                </p>
                <pre class="security-log site-diff">${diff.lines.length
                  ? `${diff.lines
                      .map(
                        line =>
                          `${line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}${line.text}`,
                      )
                      .join('\n')}${diff.truncated ? '\n… diff truncated' : ''}`
                  : '(no line changes)'}</pre>
              `
            : nothing}
          ${record.deleted
            ? html`<p class="security-note code-error">
                This file is marked for deletion on release. Save a draft to keep it instead.
              </p>`
            : nothing}
        </div>
      </div>
    `;
  }

  renderSiteReleases() {
    if (!this.siteReleases.length) return nothing;
    return html`
      <div class="security-section">
        <div class="security-heading">${icon('history', 14)} Site releases</div>
        ${this.siteReleases.slice(0, 8).map(
          release => html`
            <div class="security-card">
              <div class="security-row">
                <span>
                  <code>${String(release.commitSha).slice(0, 10)}</code> ${release.message}
                  <small>
                    ${release.owner}/${release.repo}@${release.branch} ·
                    ${fullDate(release.at)} · ${release.files.length} file(s)
                  </small>
                </span>
                ${release.url
                  ? html`<a class="contact-action" href=${release.url} target="_blank" rel="noreferrer">
                      ${icon('external-link')} Commit
                    </a>`
                  : nothing}
              </div>
            </div>
          `,
        )}
      </div>
    `;
  }

  renderSite() {
    const config = this.siteConfig ?? {};
    const counts = this.siteCounts;
    const active = Boolean(config.draftsActive);
    const lastBootstrap = config.lastBootstrap;
    const lastRelease = config.lastRelease;
    const busy = Boolean(this.siteBusy);
    return html`
      <div class="app-scroll workspace-body site-body">
        <div class="security-section">
          <div class="security-heading">${icon('cloud', 14)} Site source</div>
          <div class="security-card">
            <div class="security-row">
              <span>
                Browser-local source
                <small>
                  ${counts.total} file(s) · ${active ? 'drafts active in this browser' : 'base files served'}
                  ${lastBootstrap
                    ? ` · loaded from ${this.siteSourceLabel(lastBootstrap.source)} ${fullDate(lastBootstrap.at)}`
                    : ''}
                </small>
              </span>
              <span class="security-badge ${counts.hasChanges ? '' : 'off'}">
                ${counts.changed} draft${counts.changed === 1 ? '' : 's'}
              </span>
            </div>
            <p>
              Edit the deployed HTML, CSS and JS in IndexedDB. Save drafts locally, preview
              the self-updated site, and release to GitHub only when you choose.
            </p>
            <div class="file-meta">
              <span class="site-status added">${counts.added} added</span>
              <span class="site-status modified">${counts.modified} modified</span>
              <span class="site-status deleted">${counts.deleted} deleted</span>
              <span class="site-status unchanged">${counts.unchanged} unchanged</span>
            </div>
            <div class="site-repo-grid">
              <input
                class="code-input"
                aria-label="GitHub owner"
                placeholder="owner"
                spellcheck="false"
                .value=${this.siteOwner}
                @input=${event => {
                  this.siteOwner = event.target.value;
                }}
              />
              <input
                class="code-input"
                aria-label="GitHub repository"
                placeholder="repo"
                spellcheck="false"
                .value=${this.siteRepo}
                @input=${event => {
                  this.siteRepo = event.target.value;
                }}
              />
              <input
                class="code-input"
                aria-label="GitHub branch"
                placeholder="main"
                spellcheck="false"
                .value=${this.siteBranch}
                @input=${event => {
                  this.siteBranch = event.target.value;
                }}
              />
            </div>
            <div class="security-actions">
              <button ?disabled=${busy} @click=${() => this.loadSiteSource('server')}>
                ${this.siteBusy === 'load-server' ? 'Loading…' : 'Load server snapshot'}
              </button>
              <button ?disabled=${busy} @click=${() => this.loadSiteSource('github')}>
                ${this.siteBusy === 'load-github' ? 'Downloading…' : 'Load GitHub source'}
              </button>
              <button ?disabled=${busy} @click=${() => this.saveGitHubConfig()}>
                ${this.siteBusy === 'config' ? 'Saving…' : 'Save repo'}
              </button>
            </div>
            ${this.siteProgress
              ? html`<p class="security-note">
                  Downloading ${this.siteProgress.completed}/${this.siteProgress.total} source files
                  ${this.siteProgress.path ? `· ${this.siteProgress.path}` : ''}
                </p>`
              : nothing}
            ${this.siteForce
              ? html`
                  <p class="security-note code-error">
                    Unreleased drafts would be overwritten. Revert them or reload with force.
                  </p>
                  <div class="security-actions">
                    <button ?disabled=${busy} @click=${() => this.forceLoadSiteSource()}>
                      Discard drafts &amp; reload
                    </button>
                  </div>
                `
              : nothing}
            <div class="security-actions site-preview-actions">
              <button class="primary" ?disabled=${busy} @click=${() => this.previewSiteDrafts()}>
                ${this.siteBusy === 'preview' ? 'Applying…' : 'Apply drafts & reload'}
              </button>
              <button ?disabled=${busy} @click=${() => this.reloadBaseSite()}>
                ${this.siteBusy === 'base' ? 'Switching…' : 'Reload base site'}
              </button>
              <button ?disabled=${busy || !counts.changed} @click=${() => this.revertAllSiteDrafts()}>
                ${this.siteBusy === 'revert-all' ? 'Reverting…' : 'Revert all drafts'}
              </button>
            </div>
            <p class="security-note">
              Draft previews are served by this browser's service worker from IndexedDB.
              If a draft breaks the boot, open <code>?site=base</code> or use
              <em>Reload base site</em>.
            </p>
            ${this.siteNotice ? html`<p class="security-note">${this.siteNotice}</p>` : nothing}
            ${this.siteError ? html`<p class="security-note code-error">${this.siteError}</p>` : nothing}
          </div>
        </div>

        <div class="security-section">
          <div class="security-heading">${icon('send', 14)} Release</div>
          <div class="security-card">
            <div class="security-row">
              <span>
                Commit drafts to GitHub
                <small>
                  One atomic commit on ${this.siteOwner || 'owner'}/${this.siteRepo || 'repo'}@${this.siteBranch || 'main'}
                  ${lastRelease
                    ? ` · last release ${String(lastRelease.commitSha).slice(0, 10)} ${fullDate(lastRelease.at)}`
                    : ' · no release yet'}
                </small>
              </span>
              <span class="security-badge ${counts.hasChanges ? '' : 'off'}">
                ${counts.changed ? `${counts.changed} to release` : 'Clean'}
              </span>
            </div>
            <input
              class="code-input"
              placeholder="Commit message (optional)"
              .value=${this.siteMessage}
              @input=${event => {
                this.siteMessage = event.target.value;
              }}
            />
            <div class="security-actions">
              <button
                class="primary"
                ?disabled=${busy || !counts.changed}
                @click=${() => this.releaseSiteDrafts()}
              >
                ${this.siteBusy === 'release' ? 'Releasing…' : 'Release to GitHub'}
              </button>
            </div>
            <p class="security-note">
              Releasing needs a connected GitHub account in Accounts with repository write
              access. Nothing is pushed until this button is pressed.
            </p>
            ${lastRelease?.url
              ? html`<p class="security-note">
                  <a href=${lastRelease.url} target="_blank" rel="noreferrer">Open last release commit</a>
                </p>`
              : nothing}
          </div>
        </div>

        <div class="security-section">
          <div class="security-heading">${icon('files', 14)} Source files</div>
          <div class="security-card">
            <div class="site-filter-row">
              <input
                class="code-input"
                aria-label="Filter site files"
                placeholder="Filter file paths"
                .value=${this.siteFilter}
                @input=${event => {
                  this.siteFilter = event.target.value;
                  this.requestUpdate();
                }}
              />
              <button
                class=${this.siteOnlyChanged ? 'primary' : ''}
                @click=${() => {
                  this.siteOnlyChanged = !this.siteOnlyChanged;
                  this.requestUpdate();
                }}
              >${this.siteOnlyChanged ? 'Drafts only' : 'All files'}</button>
            </div>
            ${this.renderSiteFileList()}
            <div class="code-row workspace-create">
              <input
                class="code-input"
                aria-label="New site source path"
                placeholder="new-file.css or client/new-app.js"
                spellcheck="false"
                .value=${this.siteNewPath}
                @input=${event => {
                  this.siteNewPath = event.target.value;
                }}
              />
              <button ?disabled=${busy} @click=${() => this.createSiteFile()}>
                ${this.siteBusy === 'create' ? 'Adding…' : 'Add file'}
              </button>
            </div>
          </div>
        </div>

        ${this.renderSiteEditor()}
        ${this.renderSiteReleases()}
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
    const title =
      this.mode === 'workspace'
        ? 'Workspace'
        : this.mode === 'site'
          ? 'Site'
          : selected?.title ?? 'Files';
    const subtitle =
      this.mode === 'workspace'
        ? `${this.workspaceNodes.length} local files · edit, version, test`
        : this.mode === 'site'
          ? `${this.siteFiles.length} source files · edit in IndexedDB, release to GitHub`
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
            : this.mode === 'workspace' || this.mode === 'site'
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
              <button
                class=${this.mode === 'site' ? 'active' : ''}
                @click=${() => this.switchMode('site')}
              >Site</button>
            </div>
          `,
        })}
        ${this.mode === 'workspace'
          ? this.renderWorkspace()
          : this.mode === 'site'
            ? this.renderSite()
            : this.renderDrive()}
      </div>
    `;
  }

  switchMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.selected = null;
    this.wsError = '';
    this.siteError = '';
    this.siteNotice = '';
    this.requestUpdate();
    if (mode === 'workspace') this.loadWorkspace();
    if (mode === 'site') this.loadSite();
  }
}

define('orbit-app-files', FilesApp);
