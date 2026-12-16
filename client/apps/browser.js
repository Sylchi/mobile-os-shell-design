import { OrbitElement, html, nothing, define, live, ref, createRef } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { apiDelete, apiGet, apiPost } from '../lib/api-client.js';
import { getDoc, getStats, getWikiArticle, revealSecret, searchLibrary } from '../lib/data-client.js';
import { formatBytes } from '../lib/format.js';
import { cdpTargets, evaluateCdp, transportConfig } from '../lib/transport.js';
import { browserBookmarks } from '../stores/settings.js';
import { renderEmpty, renderHeader, renderLoading } from './shared.js';

/**
 * Browser app.
 *
 * Two surfaces live behind one launcher icon:
 *
 *  - `web` is a real browser. With the Node bridge, a sandboxed iframe points
 *    at `/api/web/p/...`, the server-side framing proxy, so sites that send
 *    `X-Frame-Options` can still be read. Assets load directly from the site
 *    through an injected `<base>`; links and GET forms are handed back to the
 *    shell by a bridge script, which keeps the address bar and history honest.
 *    In static mode (`/api/web/config` reports `proxy: false`) the iframe loads
 *    the site's URL directly. Cross-site framing policies then apply and the
 *    shell cannot inject its bridge or autofill into the frame, but the page
 *    keeps its own cookies/storage under `allow-same-origin` because it is
 *    cross-origin to the shell.
 *  - `library` is the original offline Wikipedia/RFC reader. It stays because
 *    the local library is useful when the network is not.
 *
 * With the Node bridge, pages are served from a dedicated proxy origin
 * (`ORBIT_WEB_PROXY_PORT`), so the iframe can keep `allow-same-origin` — sites
 * need storage to work — while remaining cross-origin to the shell and
 * `/api/*`. If that listener is not available, the proxy falls back to the
 * shell origin and the client drops `allow-same-origin`, giving the document
 * an opaque origin.
 */

const DEFAULT_SEARCH = 'https://html.duckduckgo.com/html/?q=';
const FRAME_NAME = 'orbit-web-frame';
const LOAD_TIMEOUT_MS = 25_000;

const QUICK_LINKS = [
  { label: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Main_Page' },
  { label: 'Hacker News', url: 'https://news.ycombinator.com/' },
  { label: 'MDN', url: 'https://developer.mozilla.org/' },
  { label: 'Example', url: 'https://example.com/' },
];

const createTab = id => ({
  id,
  url: '',
  src: '',
  address: '',
  title: 'New tab',
  history: [],
  index: -1,
  loading: false,
  token: 0,
});

/**
 * Expression evaluated inside a matching CDP page target. It mirrors the
 * framing proxy's fill bridge: find the visible password field, pick the
 * username input from the same form (or the document), set values through the
 * native setter so frameworks notice, and focus the password field.
 */
function cdpFillExpression({ username, password }) {
  return `(() => {
  const username = ${JSON.stringify(String(username ?? ''))};
  const password = ${JSON.stringify(String(password ?? ''))};
  const visible = input => {
    if (!input || input.disabled || input.readOnly) return false;
    const style = getComputedStyle(input);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = input.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const typeOf = input => (input.getAttribute('type') || 'text').toLowerCase();
  const inputs = Array.from(document.querySelectorAll('input')).filter(visible);
  const passwordField = inputs.find(input => typeOf(input) === 'password');
  if (!passwordField) return { filled: false, fields: 0 };
  const scope = passwordField.form || document;
  const fields = scope === document ? inputs : Array.from(scope.querySelectorAll('input')).filter(visible);
  const candidates = fields.filter(
    input => input !== passwordField && ['text', 'email', 'tel'].includes(typeOf(input)),
  );
  const userField =
    candidates.find(input =>
      /user|email|login|account/i.test(
        [input.name, input.id, input.getAttribute('autocomplete') || '', input.getAttribute('placeholder') || ''].join(' '),
      ),
    ) || candidates[0] || null;
  const setValue = (input, value) => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let count = 0;
  if (userField && username) {
    setValue(userField, username);
    count += 1;
  }
  if (password) {
    setValue(passwordField, password);
    count += 1;
  }
  passwordField.focus();
  return { filled: count > 0, fields: count };
})()`;
}

export class BrowserApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  mode = 'home';
  libraryView = 'home';
  query = '';
  results = [];
  article = null;
  doc = null;
  libraryLoading = false;
  stats = null;
  requestId = 0;
  searchUrl = DEFAULT_SEARCH;
  proxyBase = '';
  proxyStorage = false;
  direct = false;
  tabs = [createTab(1)];
  activeTabId = 1;
  tabsOpen = false;
  notice = '';
  credentialsOpen = false;
  credentialsHost = '';
  credentials = [];
  credentialsCookies = 0;
  credentialsLoading = false;
  credentialsTotals = { logins: 0, cookies: 0 };
  #nextTabId = 2;
  #token = 0;
  #loadTimer = null;
  #noticeTimer = null;
  #credentialsRequest = 0;
  #savedLogin = '';
  frameRef = createRef();

  get tab() {
    return this.tabs.find(tab => tab.id === this.activeTabId) ?? this.tabs[0];
  }

  get bookmarks() {
    return browserBookmarks.get() ?? [];
  }

  onConnected() {
    this.subscribeStore(browserBookmarks);
    this.on(window, 'message', event => this.onFrameMessage(event));
    this.onCleanup(() => {
      clearTimeout(this.#loadTimer);
      clearTimeout(this.#noticeTimer);
    });
    getStats()
      .then(stats => {
        this.stats = stats;
        this.requestUpdate();
      })
      .catch(() => undefined);
    apiGet('/api/browser/state')
      .then(totals => {
        this.credentialsTotals = {
          logins: Number(totals?.logins ?? 0),
          cookies: Number(totals?.cookies ?? 0),
        };
        this.requestUpdate();
      })
      .catch(() => undefined);
    apiGet('/api/web/config')
      .then(config => {
        if (config?.searchUrl) this.searchUrl = config.searchUrl;
        this.direct = config?.proxy === false;
        const proxyPort = Number(config?.proxyPort ?? 0);
        const ownPort = Number(location.port || (location.protocol === 'https:' ? 443 : 80));
        const host = location.hostname;
        const loopback =
          host === '127.0.0.1' || host === '::1' || host === 'localhost' || host.endsWith('.localhost');
        // `orbit-web.localhost` is a loopback alias with its own cookie scope,
        // so a proxied page cannot write cookies for the shell's host. It is
        // only used for plain HTTP: a TLS certificate for the shell's hostname
        // would not cover the alias. Everywhere else the frame stays opaque.
        const alias = loopback && location.protocol === 'http:';
        if (!this.direct && proxyPort && proxyPort !== ownPort) {
          this.proxyBase = `${location.protocol}//${alias ? 'orbit-web.localhost' : host}:${proxyPort}`;
          this.proxyStorage = alias;
        } else {
          this.proxyBase = '';
          this.proxyStorage = false;
        }
        this.requestUpdate();
      })
      .catch(() => undefined);
  }

  /* ---------------------------------------------------------------- web state */

  isHttp(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  hostOf(value) {
    try {
      return new URL(value).host.replace(/^www\./, '');
    } catch {
      return value;
    }
  }

  titleFor(value) {
    try {
      return new URL(value).hostname.replace(/^www\./, '') || value;
    } catch {
      return value;
    }
  }

  hostnameOf(value) {
    try {
      return new URL(value).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      return '';
    }
  }

  matchingCdpTarget(targets) {
    const host = this.hostnameOf(this.tab.url);
    if (!host) return null;
    return (
      (targets ?? []).find(target => {
        if (target?.type !== 'page' || !target.webSocketDebuggerUrl || !this.isHttp(target.url)) return false;
        const targetHost = this.hostnameOf(target.url);
        return targetHost === host || targetHost.endsWith(`.${host}`) || host.endsWith(`.${targetHost}`);
      }) ?? null
    );
  }

  /** Decode tracking redirects that refuse to redirect for non-browser clients. */
  unwrapRedirect(value) {
    try {
      const url = new URL(value);
      const host = url.hostname.replace(/^www\./, '');
      if (host === 'bing.com' && url.pathname === '/ck/a') {
        const encoded = url.searchParams.get('u');
        if (encoded?.startsWith('a1')) {
          const target = this.decodeBase64Url(encoded.slice(2));
          if (this.isHttp(target)) return new URL(target).href;
        }
      }
      if (host === 'duckduckgo.com' && url.pathname === '/l/') {
        const target = url.searchParams.get('uddg');
        if (target && this.isHttp(target)) return new URL(target).href;
      }
      if ((host === 'google.com' || host === 'googleusercontent.com') && url.pathname === '/url') {
        const target = url.searchParams.get('q') || url.searchParams.get('url');
        if (target && this.isHttp(target)) return new URL(target).href;
      }
    } catch {
      // Not a redirect wrapper; use the address as entered.
    }
    return null;
  }

  decodeBase64Url(value) {
    try {
      const padded = value.replace(/-/g, '+').replace(/_/g, '/');
      return atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    } catch {
      return '';
    }
  }

  searchFor(value) {
    const template = this.searchUrl || DEFAULT_SEARCH;
    if (template.includes('{query}')) return template.replaceAll('{query}', encodeURIComponent(value));
    return `${template}${encodeURIComponent(value)}`;
  }

  /** Turn an address-bar string into an http(s) URL or a search result URL. */
  resolveInput(raw) {
    const value = String(raw ?? '').trim();
    if (!value) return null;

    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
      if (this.isHttp(value)) return this.unwrapRedirect(value) ?? new URL(value).href;
      this.notify('Only http and https addresses open here');
      return null;
    }

    if (value.startsWith('//')) {
      const target = `https:${value}`;
      if (this.isHttp(target)) return new URL(target).href;
    }

    const looksLikeHost =
      /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/i.test(value) ||
      /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#].*)?$/.test(value) ||
      /^localhost(:\d+)?([/?#].*)?$/i.test(value);
    if (looksLikeHost) {
      const target = `https://${value}`;
      if (this.isHttp(target)) return new URL(target).href;
    }

    return this.searchFor(value);
  }

  proxyUrl(target, token) {
    const url = new URL(target);
    if (this.direct) return url.href;
    const origin = btoa(url.origin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const params = new URLSearchParams(url.search);
    if (token) params.set('__orbit', String(token));
    const search = params.toString();
    const path = `/api/web/p/${origin}${url.pathname}${search ? `?${search}` : ''}${url.hash}`;
    return this.proxyBase ? `${this.proxyBase}${path}` : path;
  }

  iframeSandbox() {
    const capabilities = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';
    // Proxied frames only get same-origin storage when served from the dedicated
    // proxy origin. In static/direct mode the frame is the real remote site
    // (cross-origin to the shell), so allowing same-origin preserves its own
    // cookies and storage without exposing shell IndexedDB.
    if (this.direct || this.proxyStorage) return `allow-same-origin ${capabilities}`;
    return capabilities;
  }

  frameSource(tab) {
    // `src` trails `url` after a POST so the frame keeps the POST response
    // instead of reloading the form target with GET on the next render.
    return tab.src && this.isHttp(tab.src) ? this.proxyUrl(tab.src, tab.token) : 'about:blank';
  }

  load(tab, target) {
    tab.url = target;
    tab.src = target;
    tab.address = target;
    tab.title = this.titleFor(target);
    tab.loading = true;
    tab.token = ++this.#token;
    this.mode = 'web';
    this.tabsOpen = false;
    this.resetCredentials();
    this.armLoadTimer(tab);
    this.requestUpdate();
  }

  navigate(input, { replace = false, page = false } = {}) {
    const target = page ? (this.isHttp(input) ? new URL(input).href : null) : this.resolveInput(input);
    if (!target) return;

    const tab = this.tab;
    if (replace && tab.index >= 0) {
      tab.history[tab.index] = target;
    } else {
      tab.history = tab.history.slice(0, tab.index + 1);
      tab.history.push(target);
      tab.index = tab.history.length - 1;
    }
    this.load(tab, target);
  }

  goBack() {
    const tab = this.tab;
    if (tab.index <= 0) return;
    tab.index -= 1;
    this.load(tab, tab.history[tab.index]);
  }

  goForward() {
    const tab = this.tab;
    if (tab.index < 0 || tab.index >= tab.history.length - 1) return;
    tab.index += 1;
    this.load(tab, tab.history[tab.index]);
  }

  reload() {
    const tab = this.tab;
    if (!tab.url) return;
    tab.src = tab.url;
    tab.token = ++this.#token;
    tab.loading = true;
    this.armLoadTimer(tab);
    this.requestUpdate();
  }

  goHome() {
    const tab = this.tab;
    tab.url = '';
    tab.src = '';
    tab.address = '';
    tab.loading = false;
    clearTimeout(this.#loadTimer);
    this.mode = 'home';
    this.tabsOpen = false;
    this.resetCredentials();
    this.requestUpdate();
  }

  openFromPage(url, target) {
    if (!this.isHttp(url)) return;
    const safe = this.unwrapRedirect(url) ?? new URL(url).href;
    if (target === 'blank') this.newTab(safe);
    else this.navigate(safe, { page: true });
  }

  async submitFromPage(data) {
    if (!this.isHttp(data?.url)) return;
    const target = new URL(data.url).href;
    if (data.target === 'blank') this.newTab();
    const tab = this.tab;

    tab.history = tab.history.slice(0, tab.index + 1);
    tab.history.push(target);
    tab.index = tab.history.length - 1;
    tab.url = target;
    tab.address = target;
    tab.title = this.titleFor(target);
    tab.loading = true;
    tab.token = ++this.#token;
    this.mode = 'web';
    this.tabsOpen = false;
    this.resetCredentials();
    this.armLoadTimer(tab);
    this.requestUpdate();
    await this.updateComplete;

    const fields = Array.isArray(data.fields)
      ? data.fields.filter(pair => Array.isArray(pair) && pair.length === 2)
      : [];
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = this.proxyUrl(target, tab.token);
    form.target = FRAME_NAME;
    form.style.display = 'none';
    for (const [name, value] of fields) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = String(name);
      input.value = String(value);
      form.append(input);
    }
    this.append(form);
    form.submit();
    form.remove();
  }

  /* -------------------------------------------------------------- credentials */

  resetCredentials() {
    this.credentialsOpen = false;
    this.credentialsHost = '';
    this.credentials = [];
    this.credentialsCookies = 0;
    this.credentialsLoading = false;
    this.#credentialsRequest += 1;
  }

  openCredentials() {
    this.tabsOpen = false;
    this.credentialsOpen = true;
    const host = this.isHttp(this.tab.url) ? new URL(this.tab.url).hostname : '';
    this.credentialsHost = host;
    this.credentials = [];
    this.credentialsCookies = 0;
    this.credentialsLoading = Boolean(host);
    this.requestUpdate();
    void this.refreshCredentials(host);
    void this.refreshTotals();
  }

  async refreshTotals() {
    try {
      const totals = await apiGet('/api/browser/state');
      this.credentialsTotals = {
        logins: Number(totals?.logins ?? 0),
        cookies: Number(totals?.cookies ?? 0),
      };
      this.requestUpdate();
    } catch {
      // Keep the last known counts when MongoDB is unreachable.
    }
  }

  closeCredentials() {
    this.credentialsOpen = false;
    this.requestUpdate();
  }

  async refreshCredentials(host) {
    const request = ++this.#credentialsRequest;
    if (!host) {
      this.credentials = [];
      this.credentialsCookies = 0;
      this.credentialsLoading = false;
      this.requestUpdate();
      return;
    }
    this.credentialsLoading = true;
    this.requestUpdate();
    try {
      const data = await apiGet(`/api/browser/logins?host=${encodeURIComponent(host)}`);
      if (request !== this.#credentialsRequest || host !== this.credentialsHost) return;
      this.credentials = data?.logins ?? [];
      this.credentialsCookies = Number(data?.cookies ?? 0);
      if (data?.totals) {
        this.credentialsTotals = {
          logins: Number(data.totals.logins ?? 0),
          cookies: Number(data.totals.cookies ?? 0),
        };
      }
    } catch {
      if (request === this.#credentialsRequest) {
        this.credentials = [];
        this.credentialsCookies = 0;
      }
    } finally {
      if (request === this.#credentialsRequest) {
        this.credentialsLoading = false;
        this.requestUpdate();
      }
    }
  }

  async fillThroughCdp(login, username, password) {
    const config = transportConfig();
    if (!config.cdpConfigured) {
      this.notify(
        'Direct frames cannot be scripted by the shell; set ORBIT_CDP_URL at build time and open a matching CDP page target to autofill.',
      );
      return;
    }
    try {
      const targets = await cdpTargets({ baseUrl: config.cdpUrl, timeoutMs: 4000 });
      const target = this.matchingCdpTarget(targets);
      if (!target) {
        this.notify(`No CDP page target matches ${this.hostOf(this.tab.url)} at ${config.cdpUrl}`);
        return;
      }
      const result = await evaluateCdp(cdpFillExpression({ username, password }), {
        baseUrl: config.cdpUrl,
        targetId: target.id,
        timeoutMs: 6000,
      });
      if (!result?.value?.filled) {
        this.notify('No login form was found in that CDP target');
        return;
      }
      this.closeCredentials();
      this.notify(`Filled login for ${username || login.domain} via CDP`);
    } catch (error) {
      this.notify(error?.message || 'Could not fill that login through CDP');
    }
  }

  async fillCredential(login) {
    try {
      const secret = await revealSecret(login.id);
      if (!secret?.value) {
        this.notify('That password could not be read');
        return;
      }
      const username = secret.username || login.username || '';
      if (this.direct) {
        await this.fillThroughCdp(login, username, secret.value);
        return;
      }
      const frame = this.frameRef.value;
      if (!frame?.contentWindow) return;
      // An aliased frame shares the proxy origin, so target it explicitly. An
      // opaque sandbox has origin "null", where postMessage needs "*".
      const origin = this.proxyStorage && this.proxyBase ? new URL(this.proxyBase).origin : '*';
      frame.contentWindow.postMessage(
        {
          source: 'orbit-shell',
          type: 'fill',
          username,
          password: secret.value,
        },
        origin,
      );
      this.closeCredentials();
      this.notify(`Filled login for ${username || login.domain}`);
    } catch (error) {
      this.notify(error?.message || 'Could not fill that login');
    }
  }

  async deleteCredential(login) {
    try {
      await apiDelete(`/api/browser/logins/${encodeURIComponent(login.id)}`);
      this.notify('Login removed');
      void this.refreshCredentials(this.credentialsHost);
      void this.refreshTotals();
    } catch (error) {
      this.notify(error?.message || 'Could not remove that login');
    }
  }

  async clearSiteCookies() {
    const host = this.credentialsHost;
    if (!host) return;
    try {
      const result = await apiPost('/api/browser/cookies/clear', { host });
      this.notify(`Cleared ${Number(result?.removed ?? 0)} cookie(s)`);
      void this.refreshCredentials(host);
      void this.refreshTotals();
    } catch (error) {
      this.notify(error?.message || 'Could not clear cookies');
    }
  }

  async saveLoginFromPage(data) {
    if (!this.isHttp(data?.url) || !data?.password) return;
    const host = new URL(data.url).hostname;
    const key = `${host}\u0000${data.username ?? ''}\u0000${data.password}`;
    if (key === this.#savedLogin) return;
    try {
      const result = await apiPost('/api/browser/logins', {
        url: data.url,
        username: data.username ?? '',
        password: data.password,
      });
      const login = result?.login;
      if (!login) return;
      this.#savedLogin = key;
      this.notify(`Saved login for ${login.domain}`);
      void this.refreshTotals();
      if (this.credentialsOpen && this.credentialsHost === host) {
        void this.refreshCredentials(host);
      }
      this.requestUpdate();
    } catch {
      // A failed save must not interrupt the page's own submission.
    }
  }

  /* ------------------------------------------------------------- frame bridge */

  onFrameMessage(event) {
    const frame = this.frameRef.value;
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || data.source !== 'orbit-web') return;

    const tab = this.tab;
    if (data.type !== 'error' && String(data.token ?? '') !== String(tab.token)) return;

    if (data.type === 'ready') {
      if (data.url && this.isHttp(data.url)) {
        this.adoptUrl(tab, data.url);
        const host = new URL(data.url).hostname;
        this.credentialsHost = host;
        void this.refreshCredentials(host);
      }
      this.finishLoad(tab);
      return;
    }
    if (data.type === 'title') {
      if (data.title && data.title !== tab.title) {
        tab.title = data.title;
        this.requestUpdate();
      }
      return;
    }
    if (data.type === 'navigate') {
      this.openFromPage(data.url, data.target);
      return;
    }
    if (data.type === 'submit') {
      void this.submitFromPage(data);
      return;
    }
    if (data.type === 'login') {
      void this.saveLoginFromPage(data);
      return;
    }
    if (data.type === 'error') {
      this.finishLoad(tab);
      this.notify(data.message || 'Could not open this page');
    }
  }

  adoptUrl(tab, url) {
    if (tab.index >= 0 && tab.history[tab.index] !== url) tab.history[tab.index] = url;
    tab.url = url;
    tab.address = url;
  }

  onFrameLoad() {
    const tab = this.tab;
    if (tab.loading) this.finishLoad(tab);
  }

  armLoadTimer(tab) {
    clearTimeout(this.#loadTimer);
    this.#loadTimer = setTimeout(() => {
      if (!tab.loading) return;
      tab.loading = false;
      this.notify('Still loading. Some pages keep a connection open.');
      this.requestUpdate();
    }, LOAD_TIMEOUT_MS);
  }

  finishLoad(tab) {
    clearTimeout(this.#loadTimer);
    if (!tab.loading) return;
    tab.loading = false;
    this.requestUpdate();
  }

  /* ------------------------------------------------------------------ tabs */

  newTab(url = '') {
    const tab = createTab(this.#nextTabId++);
    this.tabs = [...this.tabs, tab];
    this.activeTabId = tab.id;
    this.tabsOpen = false;
    this.mode = 'home';
    this.resetCredentials();
    this.requestUpdate();
    if (url) this.navigate(url);
  }

  activateTab(id) {
    const tab = this.tabs.find(item => item.id === id);
    if (!tab) return;
    this.activeTabId = id;
    this.tabsOpen = false;
    this.mode = tab.url ? 'web' : 'home';
    this.resetCredentials();
    this.requestUpdate();
  }

  closeTab(id) {
    const index = this.tabs.findIndex(tab => tab.id === id);
    if (index === -1) return;
    const remaining = this.tabs.filter(tab => tab.id !== id);

    if (!remaining.length) {
      const tab = createTab(this.#nextTabId++);
      this.tabs = [tab];
      this.activeTabId = tab.id;
      this.mode = 'home';
      this.tabsOpen = false;
    } else {
      this.tabs = remaining;
      if (this.activeTabId === id) {
        const next = remaining[Math.min(index, remaining.length - 1)];
        this.activeTabId = next.id;
        this.mode = next.url ? 'web' : 'home';
      }
    }
    this.resetCredentials();
    this.requestUpdate();
  }

  openTabs() {
    this.credentialsOpen = false;
    this.tabsOpen = true;
    this.requestUpdate();
  }

  openExternal() {
    const tab = this.tab;
    if (!tab.url) return;
    window.open(tab.url, '_blank', 'noopener');
  }

  /* -------------------------------------------------------------- bookmarks */

  isBookmarked(url) {
    return Boolean(url) && this.bookmarks.some(entry => entry.key === `web:${url}`);
  }

  toggleBookmark() {
    const tab = this.tab;
    if (!tab.url) return;
    const key = `web:${tab.url}`;
    const current = this.bookmarks;
    if (current.some(entry => entry.key === key)) {
      browserBookmarks.set(current.filter(entry => entry.key !== key));
      this.notify('Bookmark removed');
      return;
    }
    browserBookmarks.set([
      ...current,
      {
        key,
        kind: 'web',
        title: tab.title || this.titleFor(tab.url),
        url: tab.url,
      },
    ]);
    this.notify('Bookmark saved');
  }

  removeBookmark(key) {
    browserBookmarks.set(this.bookmarks.filter(entry => entry.key !== key));
  }

  openLocalBookmark(bookmark) {
    this.openLibrary();
    void this.search(bookmark.title);
  }

  /* ---------------------------------------------------------- local library */

  openLibrary() {
    this.mode = 'library';
    this.libraryView = 'home';
    this.article = null;
    this.doc = null;
    this.requestUpdate();
  }

  closeLibrary() {
    this.mode = this.tab.url ? 'web' : 'home';
    this.requestUpdate();
  }

  async search(input = this.query) {
    const needle = String(input ?? '').trim();
    if (!needle) return;
    const id = ++this.requestId;
    this.query = needle;
    this.mode = 'library';
    this.libraryView = 'results';
    this.article = null;
    this.doc = null;
    this.libraryLoading = true;
    this.requestUpdate();
    try {
      const results = await searchLibrary(needle);
      if (id === this.requestId) this.results = results;
    } catch {
      if (id === this.requestId) this.results = [];
    }
    if (id === this.requestId) {
      this.libraryLoading = false;
      this.requestUpdate();
    }
  }

  async openResult(result) {
    this.libraryLoading = true;
    this.requestUpdate();
    try {
      if (result.kind === 'wiki') {
        const item = await getWikiArticle(result.title);
        if (item) {
          this.article = item;
          this.libraryView = 'article';
        }
      } else if (result.kind === 'doc') {
        const item = await getDoc(result.id);
        if (item) {
          this.doc = item;
          this.libraryView = 'doc';
        }
      } else if (result.kind === 'file' && result.link) {
        window.open(result.link, '_blank', 'noopener');
      }
    } catch {
      // Keep the result list visible.
    }
    this.libraryLoading = false;
    this.requestUpdate();
  }

  saveBookmark() {
    const item = this.article ?? this.doc;
    if (!item) return;
    const kind = this.article ? 'wiki' : 'doc';
    const key = `${kind}:${item.id}`;
    const current = this.bookmarks;
    if (current.some(entry => entry.key === key)) return;
    browserBookmarks.set([...current, { key, title: item.title, kind }]);
    this.notify('Saved for offline reading');
  }

  goLibraryHome() {
    this.libraryView = 'home';
    this.article = null;
    this.doc = null;
    this.requestUpdate();
  }

  notify(text) {
    this.notice = String(text ?? '');
    clearTimeout(this.#noticeTimer);
    this.#noticeTimer = setTimeout(() => {
      this.notice = '';
      this.requestUpdate();
    }, 2400);
    this.requestUpdate();
  }

  /* ---------------------------------------------------------------- render */

  renderChrome(tab) {
    return html`
      <div class="browser-chrome">
        <button
          class="browser-chrome-button"
          aria-label="Close browser"
          @click=${() => this.onBack?.()}
        >${icon('chevron-left', 21)}</button>
        <form
          class="browser-address"
          @submit=${event => {
            event.preventDefault();
            // Leave the field so the on-screen keyboard closes and the next
            // tap fires `focus` again, which selects the whole URL.
            event.target.querySelector('input')?.blur();
            this.navigate(tab.address);
          }}
        >
          ${icon(tab.url ? 'world' : 'search', 13)}
          <input
            aria-label="Address or search"
            .value=${live(tab.address)}
            @input=${event => {
              tab.address = event.target.value;
              this.requestUpdate();
            }}
            @focus=${event => event.target.select()}
            placeholder=${this.mode === 'home' ? 'Search or enter an address' : 'Address'}
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
          />
          ${tab.address
            ? html`<button
                type="button"
                class="browser-address-clear"
                aria-label="Clear address"
                @click=${() => {
                  tab.address = '';
                  this.requestUpdate();
                }}
              >${icon('x', 13)}</button>`
            : nothing}
        </form>
        <button
          class="browser-chrome-button"
          aria-label="Reload"
          ?disabled=${!tab.url}
          @click=${() => this.reload()}
        >${icon('refresh', 18)}</button>
      </div>
    `;
  }

  renderHome() {
    const webBookmarks = this.bookmarks.filter(entry => entry.kind === 'web' && entry.url);
    const localBookmarks = this.bookmarks.filter(entry => entry.kind !== 'web');
    const stats = this.stats;

    return html`
      <div class="app-scroll browser-home">
        <div class="browser-hero">
          <span class="browser-hero-icon">${icon('globe', 24)}</span>
          <div class="browser-hero-copy">
            <span class="section-label">ORBIT BROWSER</span>
            <b>${this.direct ? 'Sites load directly in the frame' : 'Pages load through this machine'}</b>
            <small>
              ${this.direct
                ? 'Sandboxed frame · IndexedDB logins · direct site connections'
                : 'Sandboxed frames · Mongo cookie jar · local token/rewrite passes'}
            </small>
          </div>
        </div>

        <div class="section-label">START</div>
        <div class="browser-shortcuts">
          ${QUICK_LINKS.map(
            (link, index) => html`
              <button @click=${() => this.navigate(link.url)}>
                <span class=${`shortcut shortcut-${index % 3}`}>${link.label[0]}</span>
                ${link.label}
              </button>
            `,
          )}
        </div>

        ${webBookmarks.length || localBookmarks.length
          ? html`
              <div class="section-label">SAVED</div>
              ${webBookmarks.map(
                bookmark => html`
                  <div class="browser-saved-row">
                    <button class="browser-saved-main" @click=${() => this.navigate(bookmark.url)}>
                      <span class="browser-saved-icon">${icon('world', 17)}</span>
                      <span class="browser-saved-copy">
                        <b>${bookmark.title || bookmark.url}</b>
                        <small>${this.hostOf(bookmark.url)}</small>
                      </span>
                    </button>
                    <button
                      class="browser-saved-remove"
                      aria-label="Remove bookmark"
                      @click=${() => this.removeBookmark(bookmark.key)}
                    >${icon('x', 14)}</button>
                  </div>
                `,
              )}
              ${localBookmarks.map(
                bookmark => html`
                  <div class="browser-saved-row">
                    <button class="browser-saved-main" @click=${() => this.openLocalBookmark(bookmark)}>
                      <span class="browser-saved-icon local">${icon('book-open', 17)}</span>
                      <span class="browser-saved-copy">
                        <b>${bookmark.title}</b>
                        <small>${bookmark.kind}</small>
                      </span>
                    </button>
                    <button
                      class="browser-saved-remove"
                      aria-label="Remove bookmark"
                      @click=${() => this.removeBookmark(bookmark.key)}
                    >${icon('x', 14)}</button>
                  </div>
                `,
              )}
            `
          : nothing}

        <button class="browser-library-card" @click=${() => this.openLibrary()}>
          <span class="browser-library-icon">${icon('book-open', 21)}</span>
          <span class="browser-library-copy">
            <b>Offline library</b>
            <small>
              ${stats
                ? `${Number(stats.counts?.wiki ?? 0).toLocaleString()} Wikipedia articles · ${Number(
                    stats.counts?.docs ?? 0,
                  ).toLocaleString()} standards`
                : 'Wikipedia · RFC · standards, stored locally'}
            </small>
          </span>
          ${icon('chevron-right', 18)}
        </button>

        <button class="browser-library-card browser-credentials-card" @click=${() => this.openCredentials()}>
          <span class="browser-library-icon browser-credentials-icon">${icon('key', 21)}</span>
          <span class="browser-library-copy">
            <b>Passwords &amp; cookies</b>
            <small>
              ${Number(this.credentialsTotals.logins ?? 0).toLocaleString()} logins ·
              ${Number(this.credentialsTotals.cookies ?? 0).toLocaleString()} cookies in
              ${this.direct ? 'IndexedDB' : 'MongoDB'}
            </small>
          </span>
          ${icon('chevron-right', 18)}
        </button>
      </div>
    `;
  }

  renderToolbar(tab) {
    const canBack = tab.index > 0;
    const canForward = tab.index >= 0 && tab.index < tab.history.length - 1;
    const saved = this.isBookmarked(tab.url);

    return html`
      <div class="browser-toolbar">
        <button aria-label="Back" ?disabled=${!canBack} @click=${() => this.goBack()}>
          ${icon('arrow-left', 20)}
        </button>
        <button aria-label="Forward" ?disabled=${!canForward} @click=${() => this.goForward()}>
          ${icon('arrow-right', 20)}
        </button>
        <button aria-label="Start page" @click=${() => this.goHome()}>${icon('world', 19)}</button>
        <button
          class=${saved ? 'active' : ''}
          aria-label=${saved ? 'Remove bookmark' : 'Bookmark this page'}
          ?disabled=${!tab.url}
          @click=${() => this.toggleBookmark()}
        >${icon('star', 19)}</button>
        <button
          class=${`browser-key-button${this.credentials.length ? ' has-logins' : ''}${this.credentialsOpen ? ' active' : ''}`}
          aria-label="Passwords and cookies"
          ?disabled=${!tab.url}
          @click=${() => this.openCredentials()}
        >${icon('key', 19)}</button>
        <button class="browser-tabs-button" aria-label="Tabs" @click=${() => this.openTabs()}>
          ${icon('layout-grid', 19)}<span>${this.tabs.length}</span>
        </button>
        <button aria-label="Open in browser" ?disabled=${!tab.url} @click=${() => this.openExternal()}>
          ${icon('external-link', 18)}
        </button>
      </div>
    `;
  }

  renderTabs() {
    return html`
      <div
        class="browser-sheet-scrim"
        @click=${() => {
          this.tabsOpen = false;
          this.requestUpdate();
        }}
      ></div>
      <div class="browser-sheet" role="dialog" aria-label="Tabs">
        <div class="browser-sheet-head">
          <b>${this.tabs.length} ${this.tabs.length === 1 ? 'tab' : 'tabs'}</b>
          <button class="browser-sheet-new" @click=${() => this.newTab()}>
            ${icon('plus', 16)} New tab
          </button>
          <button
            class="browser-sheet-close"
            aria-label="Close tabs"
            @click=${() => {
              this.tabsOpen = false;
              this.requestUpdate();
            }}
          >${icon('x', 18)}</button>
        </div>
        <div class="browser-tab-list">
          ${this.tabs.map(
            tab => html`
              <div class=${`browser-tab-row${tab.id === this.activeTabId ? ' active' : ''}`}>
                <button class="browser-tab-main" @click=${() => this.activateTab(tab.id)}>
                  <span class="browser-tab-icon">${icon(tab.url ? 'world' : 'file', 16)}</span>
                  <span class="browser-tab-copy">
                    <b>${tab.url ? tab.title || this.titleFor(tab.url) : 'Start page'}</b>
                    <small>${tab.url ? this.hostOf(tab.url) : 'Orbit Browser'}</small>
                  </span>
                </button>
                <button
                  class="browser-tab-close"
                  aria-label="Close tab"
                  @click=${() => this.closeTab(tab.id)}
                >${icon('x', 15)}</button>
              </div>
            `,
          )}
        </div>
      </div>
    `;
  }

  renderCredentials() {
    const host = this.credentialsHost;
    return html`
      <div class="browser-sheet-scrim" @click=${() => this.closeCredentials()}></div>
      <div
        class="browser-sheet browser-credentials-sheet"
        role="dialog"
        aria-label="Passwords and cookies"
      >
        <div class="browser-sheet-head">
          <b>${host ? 'Passwords' : 'Passwords & cookies'}</b>
          <span class="browser-sheet-host">${host || (this.direct ? 'IndexedDB' : 'MongoDB')}</span>
          <button
            class="browser-sheet-close"
            aria-label="Close passwords"
            @click=${() => this.closeCredentials()}
          >${icon('x', 18)}</button>
        </div>

        ${this.credentialsLoading
          ? html`<div class="browser-credentials-empty">${icon('loader', 15)} Loading logins…</div>`
          : host
            ? html`
                <div class="browser-credentials-list">
                  ${this.credentials.length
                    ? this.credentials.map(
                        login => html`
                          <div class="browser-saved-row browser-login-row">
                            <button class="browser-saved-main" @click=${() => this.fillCredential(login)}>
                              <span class="browser-saved-icon browser-login-icon">${icon('key', 16)}</span>
                              <span class="browser-saved-copy">
                                <b>${login.username || login.domain}</b>
                                <small>${login.username ? login.domain : 'saved login'}</small>
                              </span>
                            </button>
                            <button
                              class="browser-saved-remove"
                              aria-label="Remove saved login"
                              @click=${() => this.deleteCredential(login)}
                            >${icon('trash', 15)}</button>
                          </div>
                        `,
                      )
                    : html`<p class="browser-credentials-empty">
                        ${this.direct
                          ? 'No saved logins for this site yet. Direct frames cannot capture form submissions; add or import logins through Vault.'
                          : 'No saved logins for this site yet. Sign in and Orbit saves the login when the form submits.'}
                      </p>`}
                </div>

                <div class="browser-cookie-row">
                  <span class="browser-saved-icon browser-cookie-icon">${icon('cookie', 16)}</span>
                  <span class="browser-cookie-copy">
                    <b>Cookies</b>
                    <small>${this.credentialsCookies} stored for ${host}</small>
                  </span>
                  <button
                    class="browser-cookie-clear"
                    ?disabled=${!this.credentialsCookies}
                    @click=${() => this.clearSiteCookies()}
                  >Clear</button>
                </div>
                <small class="browser-credentials-note">
                  ${this.direct
                    ? 'Stored in this browser with IndexedDB. Direct site frames keep their own cookies.'
                    : 'Stored in MongoDB on this machine. The page never sees the cookie jar.'}
                </small>
              `
            : html`
                <div class="browser-credentials-totals">
                  <div>
                    <b>${Number(this.credentialsTotals.logins ?? 0).toLocaleString()}</b>
                    <small>saved logins</small>
                  </div>
                  <div>
                    <b>${Number(this.credentialsTotals.cookies ?? 0).toLocaleString()}</b>
                    <small>live cookies</small>
                  </div>
                </div>
                <p class="browser-credentials-empty">
                  ${this.direct
                    ? 'Open a site and tap the key in the toolbar to review saved logins. Direct frames keep their own session; use Vault for manual entries.'
                    : 'Open a site and tap the key in the toolbar to fill a saved login. Sign-ins are captured automatically; cookies keep the session between pages.'}
                </p>
                <button
                  class="browser-sheet-new browser-credentials-vault"
                  @click=${() => {
                    this.closeCredentials();
                    this.onLaunch?.('vault');
                  }}
                >${icon('key', 15)} Manage in Vault</button>
                <small class="browser-credentials-note">
                  ${this.direct
                    ? 'The browser keeps its secrets and cookie metadata in IndexedDB.'
                    : 'The same secrets and cookies collections the host-browser import writes.'}
                </small>
              `}
      </div>
    `;
  }

  renderLibrary() {
    const bookmarks = this.bookmarks;
    return html`
      <div class="app-page browser-page">
        ${renderHeader({
          title: 'Local library',
          subtitle: 'Offline-first · this machine',
          onBack: () => this.closeLibrary(),
        })}
        <div class="browser-controls">
          <button aria-label="Library home" @click=${() => this.goLibraryHome()}>${icon('globe')}</button>
          <label>
            ${icon('search', 14)}
            <input
              aria-label="Search the local library"
              .value=${this.query}
              @input=${event => {
                this.query = event.target.value;
                this.requestUpdate();
              }}
              @keydown=${event => {
                if (event.key === 'Enter') void this.search();
              }}
              placeholder="Search Wikipedia and standards"
            />
          </label>
          <button aria-label="Search" @click=${() => this.search()}>${icon('chevron-right')}</button>
        </div>

        ${this.libraryLoading
          ? renderLoading()
          : this.libraryView === 'home'
            ? html`
                <div class="app-scroll browser-offline">
                  <div class="browser-editorial">
                    <span>OFFLINE LIBRARY</span>
                    <div>
                      ${this.stats
                        ? `${(Number(this.stats.counts?.wiki ?? 0) / 1_000_000).toFixed(1)}M articles`
                        : 'Knowledge on this device'}
                    </div>
                    <small>WIKIPEDIA · RFC · STANDARDS</small>
                  </div>
                  <div class="section-label">SEARCH THE LOCAL LIBRARY</div>
                  <div class="browser-shortcuts">
                    ${['Linux', 'Bluetooth', 'RISC-V', 'UEFI', 'HTTP'].map(
                      (item, index) => html`
                        <button @click=${() => this.search(item)}>
                          <span class=${`shortcut shortcut-${index % 3}`}>${item[0]}</span>
                          ${item}
                        </button>
                      `,
                    )}
                  </div>
                  ${this.stats
                    ? html`<p class="local-note">
                        Indexed locally: ${Number(this.stats.counts?.wiki ?? 0).toLocaleString()} Wikipedia
                        articles, ${Number(this.stats.counts?.docs ?? 0).toLocaleString()} standards documents
                        and ${Number(this.stats.counts?.drive ?? 0).toLocaleString()} Drive files. Nothing leaves
                        this machine.
                      </p>`
                    : nothing}
                  ${bookmarks.filter(entry => entry.kind !== 'web').length
                    ? html`
                        <div class="section-label">SAVED</div>
                        ${bookmarks
                          .filter(entry => entry.kind !== 'web')
                          .map(
                            bookmark => html`
                              <button class="file-row" @click=${() => this.search(bookmark.title)}>
                                ${icon('book-open', 19)}
                                <span class="flex-1 text-left">${bookmark.title}</span>
                                <small>${bookmark.kind}</small>
                              </button>
                            `,
                          )}
                      `
                    : nothing}
                </div>
              `
            : this.libraryView === 'results'
              ? html`
                  <div class="app-scroll">
                    <div class="section-label">RESULTS FOR “${this.query}”</div>
                    ${this.results.length
                      ? this.results.map(
                          result => html`
                            <button class="person-row" @click=${() => this.openResult(result)}>
                              <span class="row-icon">
                                ${icon(
                                  result.kind === 'wiki'
                                    ? 'book-open'
                                    : result.kind === 'doc'
                                      ? 'file'
                                      : result.kind === 'message'
                                        ? 'message-circle'
                                        : 'search',
                                  18,
                                )}
                              </span>
                              <span class="flex-1 text-left">
                                <b>${result.title}</b>
                                <small>${result.subtitle ?? result.kind}</small>
                              </span>
                              ${icon('chevron-right', 16)}
                            </button>
                          `,
                        )
                      : renderEmpty({
                          title: 'No local results',
                          text: 'Try a title such as Linux, Bluetooth or RFC.',
                        })}
                  </div>
                `
              : this.libraryView === 'article' && this.article
                ? html`
                    <div class="app-scroll knowledge-article">
                      <div class="knowledge-head">
                        <span class="section-label">OFFLINE WIKIPEDIA</span>
                        <h2>${this.article.title}</h2>
                        <small>${this.article.chars.toLocaleString()} characters · original wikitext</small>
                        <button class="bookmark-button" @click=${() => this.saveBookmark()}>
                          ${icon('book-open', 16)}
                          ${bookmarks.some(entry => entry.key === `wiki:${this.article.id}`)
                            ? 'Saved'
                            : 'Save offline'}
                        </button>
                      </div>
                      <pre class="knowledge-text">${this.article.text}</pre>
                    </div>
                  `
                : this.libraryView === 'doc' && this.doc
                  ? html`
                      <div class="app-scroll knowledge-article">
                        <div class="knowledge-head">
                          <span class="section-label">${this.doc.source?.toUpperCase() ?? 'DOCUMENT'}</span>
                          <h2>${this.doc.title}</h2>
                          <small>${formatBytes(this.doc.bytes)} · RFC ${this.doc.rfc ?? '—'}</small>
                          <button class="bookmark-button" @click=${() => this.saveBookmark()}>
                            ${icon('book-open', 16)}
                            ${bookmarks.some(entry => entry.key === `doc:${this.doc.id}`)
                              ? 'Saved'
                              : 'Save offline'}
                          </button>
                        </div>
                        <pre class="knowledge-text">${this.doc.text}</pre>
                      </div>
                    `
                  : nothing}
        ${this.notice ? html`<div class="browser-toast">${this.notice}</div>` : nothing}
      </div>
    `;
  }

  render() {
    if (this.mode === 'library') return this.renderLibrary();
    const tab = this.tab;

    return html`
      <div class="app-page browser-page">
        ${this.renderChrome(tab)}
        <div class="browser-viewport" ?hidden=${this.mode !== 'web'}>
          ${tab.loading ? html`<span class="browser-loadbar"></span>` : nothing}
          <iframe
            ${ref(this.frameRef)}
            class="browser-frame"
            name=${FRAME_NAME}
            title=${tab.title || 'Web page'}
            src=${this.frameSource(tab)}
            sandbox=${this.iframeSandbox()}
            referrerpolicy="no-referrer"
            @load=${() => this.onFrameLoad()}
          ></iframe>
        </div>
        ${this.mode === 'home' ? this.renderHome() : nothing}
        ${this.renderToolbar(tab)}
        ${this.tabsOpen ? this.renderTabs() : nothing}
        ${this.credentialsOpen ? this.renderCredentials() : nothing}
        ${this.notice ? html`<div class="browser-toast">${this.notice}</div>` : nothing}
      </div>
    `;
  }
}

define('orbit-app-browser', BrowserApp);
