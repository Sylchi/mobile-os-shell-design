/**
 * Browser-assisted GitHub OAuth app setup.
 *
 * GitHub has no API for creating an OAuth app or a token, so the shell uses
 * the GitHub session that already lives in the Browser app's cookie jar:
 *
 *   GET  /settings/developers              find an existing "Orbit Shell" app
 *   GET  /settings/applications/new        read the CSRF token
 *   POST /settings/applications            create the app (device flow on,
 *                                          token expiry off)
 *   GET  /settings/applications/:id        read the public client id
 *
 * The app is owned by the signed-in GitHub account, not by a third party. The
 * device flow then issues a non-expiring user token for this shell. No client
 * secret is stored or needed.
 */
import { getDb } from './mongo.server.js';
import { cookieHeaderFor, storeSetCookies } from './data/browser.server.js';

const GITHUB = 'https://github.com';
const APP_NAME = 'Orbit Shell';
const CALLBACK_URL = 'http://localhost:3000/api/ingest/github/callback';
const USER_AGENT = 'OrbitShell/0.2 (+http://localhost:3000)';

/** Error with a machine-readable code for the Accounts UI. */
export class GitHubAppError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code) {
    super(message);
    this.name = 'GitHubAppError';
    if (code) this.code = code;
  }
}

/**
 * Fetch a GitHub HTML page with the Browser app's cookies.
 * @param {string} path
 * @param {{method?: string, body?: string}} [options]
 * @returns {Promise<{status: number, location: string|null, text: string}>}
 */
async function githubFetch(path, { method = 'GET', body } = {}) {
  const url = new URL(path, GITHUB);
  const cookie = await cookieHeaderFor(url);
  if (!cookie) {
    throw new GitHubAppError(
      'GitHub is not signed in. Open the Browser app, sign in to github.com, then try again.',
      'GITHUB_SIGNIN_REQUIRED',
    );
  }

  const response = await fetch(url, {
    method,
    redirect: 'manual',
    headers: {
      'user-agent': USER_AGENT,
      accept: 'text/html',
      cookie,
      ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    body,
  });
  await storeSetCookies(url, response.headers);
  const text = await response.text();
  if (response.status === 404) {
    throw new GitHubAppError('GitHub returned 404 for an account settings page.', 'GITHUB_PAGE_MISSING');
  }
  return { status: response.status, location: response.headers.get('location'), text };
}

/** Strip tags and decode the few entities GitHub puts in link text. */
function plainText(html) {
  return String(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Read an attribute from an HTML tag. */
function attr(tag, name) {
  const match = tag.match(new RegExp(`${name}="([^"]*)"`, 'i'));
  return match ? match[1] : '';
}

/** All forms on a page, with their action and inner HTML. */
function forms(html) {
  const result = [];
  for (const match of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = match[1];
    result.push({
      action: attr(attrs, 'action'),
      method: (attr(attrs, 'method') || 'get').toLowerCase(),
      attrs,
      body: match[2],
    });
  }
  return result;
}

/** Form fields, preserving hidden values and checked checkboxes. */
function formFields(form) {
  const fields = new URLSearchParams();
  for (const match of form.body.matchAll(/<input\b([^>]*)>/gi)) {
    const tag = match[0];
    const attrs = match[1];
    const name = attr(attrs, 'name');
    if (!name) continue;
    const type = (attr(attrs, 'type') || 'text').toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'file' || type === 'reset') continue;
    if ((type === 'checkbox' || type === 'radio') && !/\bchecked\b/i.test(tag)) continue;
    fields.append(name, attr(attrs, 'value'));
  }
  return fields;
}

/** Read the public client id from an OAuth app settings page. */
function clientIdFrom(html) {
  const match =
    html.match(/Client ID[\s\S]{0,500}?<code[^>]*>([^<]+)<\/code>/i) ||
    html.match(/<code[^>]*>(Ov23li[A-Za-z0-9]+)<\/code>/i);
  return match ? match[1].trim() : null;
}

/** Whether the page has the device-flow checkbox checked. */
function deviceFlowEnabled(html) {
  const tags = [...html.matchAll(/<input\b[^>]*name="oauth_application\[device_flow_enabled\]"[^>]*>/gi)].map(
    (match) => match[0],
  );
  return tags.some((tag) => /value="1"/.test(tag) && /\bchecked\b/i.test(tag));
}

/** Whether the page has "expire user access tokens" checked. */
function tokenExpiryEnabled(html) {
  const tags = [...html.matchAll(/<input\b[^>]*name="oauth_application\[token_expiration\]"[^>]*>/gi)].map(
    (match) => match[0],
  );
  return tags.some((tag) => /value="1"/.test(tag) && /\bchecked\b/i.test(tag));
}

/** Save the public client id so device flow can start on later boots. */
async function saveClientId(clientId, appId) {
  const db = await getDb();
  const now = new Date();
  await db.collection('secrets').updateOne(
    { _id: 'github_oauth_client' },
    {
      $set: {
        value: { client_id: clientId, app_id: appId, name: APP_NAME, owner: 'local' },
        type: 'oauth-client',
        domain: 'github.com',
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );
}

/** Update device flow / token expiry on an existing app page. */
async function updateAppSettings(appId, html) {
  const form = forms(html).find(
    (entry) =>
      entry.action.includes(`/settings/applications/${appId}`) &&
      entry.body.includes('oauth_application[name]'),
  );
  if (!form) return;
  const fields = formFields(form);
  fields.set('oauth_application[device_flow_enabled]', '1');
  if ([...fields.keys()].some((key) => key === 'oauth_application[token_expiration]')) {
    fields.set('oauth_application[token_expiration]', '0');
  }
  const response = await githubFetch(form.action, { method: 'POST', body: fields.toString() });
  if (response.status >= 400) {
    throw new GitHubAppError('GitHub would not update the OAuth app settings.', 'GITHUB_APP_UPDATE_FAILED');
  }
}

/**
 * Find or create the shell's OAuth app in the signed-in GitHub account.
 * Existing app settings are repaired when needed.
 * @returns {Promise<{clientId: string, appId: number, created: boolean}>}
 */
export async function ensureGitHubOAuthApp() {
  const db = await getDb();
  const stored = await db.collection('secrets').findOne({ _id: 'github_oauth_client' });
  const storedId = stored?.value?.client_id;
  if (storedId) {
    return { clientId: String(storedId), appId: Number(stored?.value?.app_id) || 0, created: false };
  }

  const developers = await githubFetch('/settings/developers');
  if (!/Developer applications|OAuth Apps/i.test(developers.text)) {
    throw new GitHubAppError(
      'GitHub did not show the developer settings page. Sign in to github.com in the Browser app and try again.',
      'GITHUB_SIGNIN_REQUIRED',
    );
  }

  let appId = 0;
  for (const match of developers.text.matchAll(
    /<a\b[^>]*href="\/settings\/applications\/(\d+)"[^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    if (plainText(match[2]) === APP_NAME) {
      appId = Number(match[1]);
      break;
    }
  }

  let created = false;
  if (!appId) {
    const newPage = await githubFetch('/settings/applications/new');
    const form = forms(newPage.text).find((entry) => entry.action === '/settings/applications');
    if (!form) {
      throw new GitHubAppError('GitHub did not return the new OAuth app form.', 'GITHUB_APP_FORM_MISSING');
    }
    const fields = formFields(form);
    fields.set('oauth_application[name]', APP_NAME);
    fields.set('oauth_application[url]', 'http://localhost:3000');
    fields.set(
      'oauth_application[description]',
      'Local Orbit shell GitHub credential (device flow, non-expiring token).',
    );
    fields.set(
      'oauth_application[application_callback_urls_attributes][0][url]',
      CALLBACK_URL,
    );
    fields.set(
      'oauth_application[application_callback_urls_attributes][0][matching_strategy]',
      'strict',
    );
    fields.set('oauth_application[application_callback_urls_attributes][0][_destroy]', 'false');
    fields.set('oauth_application[device_flow_enabled]', '1');
    fields.set('oauth_application[token_expiration]', '0');

    const response = await githubFetch('/settings/applications', {
      method: 'POST',
      body: fields.toString(),
    });
    const location = response.location || '';
    const idMatch = location.match(/\/settings\/applications\/(\d+)/);
    if (!idMatch) {
      throw new GitHubAppError(
        'GitHub did not create the OAuth app. Check that the Browser app is signed in to github.com.',
        'GITHUB_APP_CREATE_FAILED',
      );
    }
    appId = Number(idMatch[1]);
    created = true;
  }

  const appPage = await githubFetch(`/settings/applications/${appId}`);
  const clientId = clientIdFrom(appPage.text);
  if (!clientId) {
    throw new GitHubAppError(
      'The GitHub OAuth app was created but its client id could not be read.',
      'GITHUB_APP_CLIENT_ID_MISSING',
    );
  }

  if (!deviceFlowEnabled(appPage.text) || tokenExpiryEnabled(appPage.text)) {
    await updateAppSettings(appId, appPage.text);
  }

  await saveClientId(clientId, appId);
  return { clientId, appId, created };
}
