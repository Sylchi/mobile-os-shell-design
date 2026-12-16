import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import {
  deleteFunction,
  getCodeRuns,
  getCodeTestSummary,
  getCodeTests,
  getFsRevisions,
  getFunction,
  getFunctions,
  invokeStoredFunction,
  revertFsNode,
  runFunctionTest,
  saveFunction,
} from '../lib/system-client.js';
import { renderLoading } from './shared.js';
import { isStaticMode } from '../lib/runtime.js';

const TEMPLATE = `export default {
  async fetch(request) {
    return Response.json({
      ok: true,
      method: request.method,
      path: request.path,
      query: request.query,
    });
  },
};
`;

const namePattern = /^[a-z][a-z0-9._-]{0,63}$/;

function bytesLabel(bytes) {
  if (!Number.isFinite(bytes)) return '';
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function timeLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/**
 * Settings → Services → Functions.
 *
 * A function is a lambda node under `/fn`; saving writes source to `fs_nodes`
 * and running calls `/api/fn/name` exactly like any other client would. The
 * console deliberately shows the raw status, headers and body, because the
 * whole point of the fetch contract is that a function is an HTTP endpoint.
 */
export class FunctionsPanel extends OrbitElement {
  functions = [];
  loading = true;
  busy = '';
  error = '';
  notice = '';
  selectedName = '';
  name = '';
  source = TEMPLATE;
  backend = 'native';
  enabled = true;
  version = undefined;
  isNew = true;
  runMethod = 'GET';
  runBody = '{\n  "hello": "world"\n}';
  output = null;
  revisions = [];
  runs = [];
  tests = [];
  testSummary = null;
  testResult = null;
  historyLoading = false;
  historyError = '';

  async onConnected() {
    await this.reload();
  }

  async reload(preferred) {
    this.loading = true;
    this.error = '';
    this.requestUpdate();
    try {
      this.functions = await getFunctions();
      const target =
        preferred ??
        (this.functions.some(item => item.name === this.selectedName)
          ? this.selectedName
          : this.functions[0]?.name);
      if (target) {
        await this.load(target);
      } else {
        this.startNew();
      }
    } catch (error) {
      this.error = error?.message ?? 'Functions could not be loaded.';
    } finally {
      this.loading = false;
      this.requestUpdate();
    }
  }

  async load(name) {
    const doc = await getFunction(name);
    if (!doc) throw new Error(`No function named ${name}.`);
    this.selectedName = doc.name;
    this.name = doc.name;
    this.source = doc.source ?? '';
    this.backend = doc.backend === 'wasm' ? 'wasm' : 'native';
    this.enabled = doc.enabled !== false;
    this.version = doc.version;
    this.isNew = false;
    this.output = null;
    this.testResult = null;
    this.notice = '';
    this.error = '';
    await this.loadHistory(doc.name);
  }

  async loadHistory(name = this.selectedName) {
    if (!name) return;
    this.historyLoading = true;
    this.historyError = '';
    this.requestUpdate();
    try {
      const path = `/fn/${name}`;
      const [revisions, runs, tests, testSummary] = await Promise.all([
        getFsRevisions(path, { limit: 12 }),
        getCodeRuns({ name, limit: 8 }),
        getCodeTests({ name, limit: 8 }),
        getCodeTestSummary({ name }),
      ]);
      this.revisions = revisions;
      this.runs = runs;
      this.tests = tests;
      this.testSummary = testSummary;
    } catch (error) {
      this.historyError = error?.message ?? 'History could not be loaded.';
    } finally {
      this.historyLoading = false;
      this.requestUpdate();
    }
  }

  startNew() {
    this.selectedName = '';
    this.name = '';
    this.source = TEMPLATE;
    this.backend = 'native';
    this.enabled = true;
    this.version = undefined;
    this.isNew = true;
    this.output = null;
    this.testResult = null;
    this.notice = '';
    this.error = '';
    this.revisions = [];
    this.runs = [];
    this.tests = [];
    this.testSummary = null;
    this.historyError = '';
    this.requestUpdate();
  }

  async open(name) {
    if (this.busy) return;
    this.busy = `open:${name}`;
    this.requestUpdate();
    try {
      await this.load(name);
    } catch (error) {
      this.error = error?.message ?? `Could not open ${name}.`;
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  async save() {
    if (this.busy) return;
    const name = this.name.trim();
    if (!namePattern.test(name)) {
      this.error = 'Use a lowercase name: a-z, 0-9, dot, dash or underscore.';
      this.requestUpdate();
      return;
    }
    if (!this.source.trim()) {
      this.error = 'The function needs source.';
      this.requestUpdate();
      return;
    }
    this.busy = 'save';
    this.error = '';
    this.notice = '';
    this.requestUpdate();
    try {
      const saved = await saveFunction(name, {
        source: this.source,
        backend: this.backend,
        enabled: this.enabled,
        ...(this.isNew || this.version === undefined ? {} : { version: this.version }),
      });
      this.selectedName = saved.name;
      this.name = saved.name;
      this.version = saved.version;
      this.isNew = false;
      this.notice = `Saved ${saved.name} (${bytesLabel(saved.bytes)}).`;
      this.functions = await getFunctions();
      await this.loadHistory(saved.name);
    } catch (error) {
      this.error = error?.message ?? 'The function could not be saved.';
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  async remove() {
    if (this.busy || this.isNew || !this.selectedName) return;
    if (!globalThis.confirm?.(`Delete ${this.selectedName}?`)) return;
    this.busy = 'delete';
    this.error = '';
    this.requestUpdate();
    try {
      await deleteFunction(this.selectedName);
      this.selectedName = '';
      await this.reload();
    } catch (error) {
      this.error = error?.message ?? 'The function could not be deleted.';
      this.busy = '';
      this.requestUpdate();
    }
  }

  async restore(version) {
    if (this.busy || this.isNew || !this.selectedName) return;
    this.busy = `restore:${version}`;
    this.error = '';
    this.notice = '';
    this.requestUpdate();
    try {
      const node = await revertFsNode(`/fn/${this.selectedName}`, version, {
        currentVersion: this.version,
      });
      this.version = node.version;
      this.source = node.content ?? '';
      this.notice = `Restored v${version} as v${node.version}.`;
      this.functions = await getFunctions();
      await this.loadHistory(this.selectedName);
    } catch (error) {
      this.error = error?.message ?? `Could not restore v${version}.`;
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  async run() {
    if (this.busy || this.isNew || !this.selectedName) return;
    this.busy = 'run';
    this.error = '';
    this.requestUpdate();
    try {
      this.output = await invokeStoredFunction(this.selectedName, {
        method: this.runMethod,
        body: this.runMethod === 'GET' ? undefined : this.runBody,
      });
      this.runs = await getCodeRuns({ name: this.selectedName, limit: 8 });
    } catch (error) {
      this.error = error?.message ?? 'The function call failed.';
      this.output = null;
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  async test() {
    if (this.busy || this.isNew || !this.selectedName) return;
    this.busy = 'test';
    this.error = '';
    this.testResult = null;
    this.requestUpdate();
    try {
      const response = await runFunctionTest(this.selectedName, {
        source: this.source,
        version: this.version,
        expect: undefined,
        request: {
          method: this.runMethod,
          body: this.runMethod === 'GET' ? '' : this.runBody,
        },
      });
      this.testResult = response?.test ?? null;
      this.testSummary = await getCodeTestSummary({ name: this.selectedName });
      this.tests = await getCodeTests({ name: this.selectedName, limit: 8 });
      this.runs = await getCodeRuns({ name: this.selectedName, limit: 8 });
      if (response?.test?.version) this.version = response.test.version;
      this.notice = response?.test?.ok
        ? `Test passed in ${response.test.durationMs} ms.`
        : 'Test failed; the checks below show why.';
    } catch (error) {
      this.error = error?.message ?? 'The test could not be run.';
    } finally {
      this.busy = '';
      this.requestUpdate();
    }
  }

  renderList() {
    if (this.loading && this.functions.length === 0) return renderLoading();
    if (this.functions.length === 0) {
      return html`<p class="security-empty">No functions yet. The editor starts a new one.</p>`;
    }
    return this.functions.map(
      item => html`
        <div class="security-card">
          <div class="security-row">
            <span>
              ${item.name}
              <small>${item.backend} · ${bytesLabel(item.bytes)} · v${item.version}</small>
            </span>
            <button
              class=${item.name === this.selectedName ? 'primary' : ''}
              ?disabled=${Boolean(this.busy)}
              @click=${() => this.open(item.name)}
            >${this.busy === `open:${item.name}` ? 'Opening…' : 'Open'}</button>
          </div>
        </div>
      `,
    );
  }

  renderHistory() {
    if (this.isNew) return nothing;
    return html`
      <div class="security-section">
        <div class="security-heading">
          ${icon('history', 14)} Revisions
          <button
            style="margin-left:auto;font-size:10px"
            ?disabled=${this.historyLoading}
            @click=${() => this.loadHistory()}
          >${this.historyLoading ? 'Loading…' : 'Refresh'}</button>
        </div>
        ${this.historyError
          ? html`<p class="security-note code-error">${this.historyError}</p>`
          : nothing}
        ${this.revisions.length === 0
          ? html`<p class="security-empty">No revisions yet. Saving source creates one.</p>`
          : this.revisions.map(
              revision => html`
                <div class="security-card">
                  <div class="security-row">
                    <span>
                      v${revision.version}
                      <small>
                        ${revision.action} · ${bytesLabel(revision.bytes)} · ${timeLabel(revision.createdAt)}
                        ${revision.hash ? ` · ${revision.hash.slice(0, 10)}` : ''}
                      </small>
                    </span>
                    <button
                      ?disabled=${Boolean(this.busy) || revision.version === this.version}
                      @click=${() => this.restore(revision.version)}
                    >${this.busy === `restore:${revision.version}`
                      ? 'Restoring…'
                      : revision.version === this.version
                        ? 'Current'
                        : 'Restore'}</button>
                  </div>
                </div>
              `,
            )}
      </div>
    `;
  }

  renderRuns() {
    if (this.runs.length === 0) return nothing;
    return html`
      <div class="security-row">
        <span>
          Recent runs
          <small>Newest first · last ${this.runs.length}</small>
        </span>
      </div>
      ${this.runs.map(
        run => html`
          <div class="security-row">
            <span>
              ${run.status} · ${run.durationMs} ms
              <small>
                ${run.steps} step${run.steps === 1 ? '' : 's'} ·
                ${timeLabel(run.createdAt)}${run.error ? ` · ${run.error}` : ''}
              </small>
            </span>
            <span class="security-badge ${run.ok ? '' : 'off'}">${run.ok ? 'ok' : 'error'}</span>
          </div>
        `,
      )}
    `;
  }

  renderTests() {
    const summary = this.testSummary;
    if (!summary?.total && !this.testResult) return nothing;
    return html`
      <div class="security-section">
        <div class="security-heading">
          ${icon('circle-check', 14)} Tests
          ${summary?.total
            ? html`<span class="security-badge ${summary.failed ? 'off' : ''}">
                ${Math.round((summary.passRate ?? 0) * 100)}% · ${summary.passed}/${summary.total}
              </span>`
            : nothing}
        </div>
        ${this.testResult
          ? html`
              <div class="security-card">
                <div class="security-row">
                  <span>
                    Latest result
                    <small>
                      v${this.testResult.version} · ${this.testResult.status} ·
                      ${this.testResult.durationMs} ms · ${timeLabel(this.testResult.createdAt)}
                    </small>
                  </span>
                  <span class="security-badge ${this.testResult.ok ? '' : 'off'}">
                    ${this.testResult.ok ? 'pass' : 'fail'}
                  </span>
                </div>
                ${(this.testResult.checks ?? []).map(
                  check => html`
                    <div class="security-row test-check">
                      <span class=${check.ok ? '' : 'code-error'}>
                        ${check.ok ? '✓' : '✗'} ${check.label}
                        ${check.detail ? html`<small>${check.detail}</small>` : nothing}
                      </span>
                    </div>
                  `,
                )}
              </div>
            `
          : nothing}
        ${(this.tests ?? []).map(
          test => html`
            <div class="security-card">
              <div class="security-row">
                <span>
                  v${test.version} · ${test.status} · ${test.durationMs} ms
                  <small>${timeLabel(test.createdAt)}${test.error ? ` · ${test.error}` : ''}</small>
                </span>
                <span class="security-badge ${test.ok ? '' : 'off'}">${test.ok ? 'pass' : 'fail'}</span>
              </div>
            </div>
          `,
        )}
        <p class="security-note">
          <code>POST /api/code/test</code> saves the source, runs it and records the
          verdict. <code>GET /api/code/tests/summary?name=${this.selectedName || 'name'}</code>
          returns the pass rate and trend.
        </p>
      </div>
    `;
  }

  renderEditor() {
    return html`
      <div class="security-card">
        <div class="security-row">
          <span>
            ${this.isNew ? 'New function' : this.selectedName}
            <small>${this.isNew ? 'Pick a name and save' : `v${this.version}`}</small>
          </span>
          <span class="security-badge ${this.enabled ? '' : 'off'}">
            ${this.enabled ? 'enabled' : 'disabled'}
          </span>
        </div>
        <label class="code-field">
          <span>Name</span>
          <input
            class="code-input"
            .value=${this.name}
            ?readonly=${!this.isNew}
            spellcheck="false"
            autocomplete="off"
            @input=${event => {
              this.name = event.target.value;
            }}
          />
        </label>
        <div class="code-row">
          <label class="code-field">
            <span>Backend</span>
            <select
              class="code-input"
              .value=${this.backend}
              @change=${event => {
                this.backend = event.target.value;
              }}
            >
              <option value="native">native · in-process</option>
              <option value="wasm">label only · same evaluator</option>
            </select>
          </label>
          <label class="code-field">
            <span>Enabled</span>
            <select
              class="code-input"
              .value=${this.enabled ? 'yes' : 'no'}
              @change=${event => {
                this.enabled = event.target.value === 'yes';
              }}
            >
              <option value="yes">yes</option>
              <option value="no">no</option>
            </select>
          </label>
        </div>
        <label class="code-field">
          <span>Source</span>
          <textarea
            class="code-editor"
            spellcheck="false"
            .value=${this.source}
            @input=${event => {
              this.source = event.target.value;
            }}
          ></textarea>
        </label>
        <div class="security-actions">
          <button class="primary" ?disabled=${Boolean(this.busy)} @click=${() => this.save()}>
            ${this.busy === 'save' ? 'Saving…' : 'Save'}
          </button>
          <button
            ?disabled=${Boolean(this.busy) || this.isNew}
            @click=${() => this.run()}
          >${this.busy === 'run' ? 'Running…' : 'Run'}</button>
          <button
            class="primary"
            ?disabled=${Boolean(this.busy) || this.isNew}
            @click=${() => this.test()}
          >${this.busy === 'test' ? 'Testing…' : 'Test'}</button>
          <button
            ?disabled=${Boolean(this.busy) || this.isNew}
            @click=${() => this.remove()}
          >${this.busy === 'delete' ? 'Deleting…' : 'Delete'}</button>
          <button ?disabled=${Boolean(this.busy)} @click=${() => this.startNew()}>New</button>
        </div>
        <p class="security-note">
          A request names the lambda; ${isStaticMode() ? 'the page reads its source from IndexedDB' : 'the server reads its source from Mongo'}
          and evaluates it in-process. <code>call('/fn/name', request)</code> composes
          another stored lambda the same way. Nothing is written to disk.
        </p>
      </div>
    `;
  }

  renderConsole() {
    return html`
      <div class="security-card">
        <div class="security-row">
          <span>
            Test request
            <small>${this.runMethod} /api/fn/${this.selectedName || 'name'}</small>
          </span>
          <select
            class="code-input"
            .value=${this.runMethod}
            @change=${event => {
              this.runMethod = event.target.value;
              this.requestUpdate();
            }}
          >
            <option value="GET">GET</option>
            <option value="POST">POST</option>
          </select>
        </div>
        ${this.runMethod === 'GET'
          ? nothing
          : html`
              <label class="code-field">
                <span>Body</span>
                <textarea
                  class="code-editor code-body"
                  spellcheck="false"
                  .value=${this.runBody}
                  @input=${event => {
                    this.runBody = event.target.value;
                  }}
                ></textarea>
              </label>
            `}
        <div class="security-actions">
          <button
            class="primary"
            ?disabled=${Boolean(this.busy) || this.isNew}
            @click=${() => this.run()}
          >${this.busy === 'run' ? 'Running…' : 'Send'}</button>
        </div>
        ${this.output
          ? html`
              <div class="security-row">
                <span>
                  Response
                  <small>${this.output.status} · ${this.output.durationMs} ms${this.output.headers['x-orbit-steps'] ? ` · ${this.output.headers['x-orbit-steps']} step${this.output.headers['x-orbit-steps'] === '1' ? '' : 's'}` : ''}</small>
                  ${this.output.headers['x-orbit-trace']
                    ? html`<small>${this.output.headers['x-orbit-trace']}</small>`
                    : nothing}
                </span>
                <span class="security-badge ${this.output.ok ? '' : 'off'}">
                  ${this.output.ok ? 'ok' : 'error'}
                </span>
              </div>
              <pre class="security-log code-output">${this.output.body || '(empty body)'}</pre>
            `
          : nothing}
        ${this.renderRuns()}
      </div>
    `;
  }

  render() {
    return html`
      <div class="security-section">
        <div class="security-heading">
          ${icon('code', 14)} Functions
          <button style="margin-left:auto;font-size:10px" @click=${() => this.reload()}>
            Refresh
          </button>
        </div>
        ${this.error ? html`<p class="security-note code-error">${this.error}</p>` : nothing}
        ${this.notice ? html`<p class="security-note">${this.notice}</p>` : nothing}
        ${this.renderList()}
      </div>
      <div class="security-section">
        <div class="security-heading">${icon('terminal', 14)} Editor</div>
        ${this.renderEditor()}
      </div>
      ${this.renderHistory()}
      ${this.renderTests()}
      ${this.isNew
        ? nothing
        : html`<div class="security-section">
            <div class="security-heading">${icon('play', 14)} Console</div>
            ${this.renderConsole()}
          </div>`}
    `;
  }
}

define('orbit-functions-panel', FunctionsPanel);
