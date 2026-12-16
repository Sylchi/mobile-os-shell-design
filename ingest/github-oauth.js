/**
 * GitHub OAuth device flow, implemented on plain `fetch`.
 *
 * GitHub does not expose an API for creating personal access tokens, so the
 * only way to mint a credential without leaving the shell is an OAuth app's
 * device flow: the shell shows a short code, the user approves it on
 * github.com (in the shell's popup), and the server exchanges the device code
 * for an access token. The token is stored in the local secret vault and never
 * returned to the browser.
 *
 * Scopes cover the indexer's needs: `repo` for private repositories (it also
 * grants public ones) and `read:user` for the account identity shown in
 * Accounts.
 */

/** Device authorization endpoint. */
const DEVICE_CODE_ENDPOINT = "https://github.com/login/device/code";

/** Token endpoint used to poll the device flow and exchange its code. */
const ACCESS_TOKEN_ENDPOINT = "https://github.com/login/oauth/access_token";

/** Scopes requested from the GitHub account. */
export const GITHUB_OAUTH_SCOPES = ["repo", "read:user"];

/** How long a device-code request may take. */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Error carrying a machine-readable code so the UI can branch on it.
 */
export class GitHubOAuthError extends Error {
  /**
   * @param {string} message - Human-readable message.
   * @param {Object} [options]
   * @param {string} [options.code] - Machine-readable code.
   * @param {number} [options.status] - HTTP status, when there was one.
   */
  constructor(message, { code, status } = {}) {
    super(message);
    this.name = "GitHubOAuthError";
    if (code) this.code = code;
    if (status) this.status = status;
  }
}

/**
 * POST a form to GitHub and parse the JSON reply.
 * @param {string} endpoint - Absolute URL.
 * @param {Object} fields - Form fields.
 * @returns {Promise<{data: Object, status: number}>}
 */
async function postForm(endpoint, fields) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => null);
  return { data, status: response.status };
}

/**
 * Ask GitHub for a device and user code.
 * @param {Object} options
 * @param {string} options.clientId - OAuth app client id.
 * @param {string[]} [options.scopes] - Requested scopes.
 * @returns {Promise<{deviceCode: string, userCode: string, verificationUri: string, expiresIn: number, interval: number}>}
 */
export async function startDeviceFlow({ clientId, scopes = GITHUB_OAUTH_SCOPES }) {
  if (!clientId) {
    throw new GitHubOAuthError("No GitHub OAuth app client id is configured.", {
      code: "NO_OAUTH_CLIENT",
    });
  }

  let result;
  try {
    result = await postForm(DEVICE_CODE_ENDPOINT, {
      client_id: clientId,
      scope: scopes.join(" "),
    });
  } catch (error) {
    throw new GitHubOAuthError(`GitHub could not be reached: ${error.message}`, {
      code: "NETWORK",
    });
  }

  const { data, status } = result;
  if (!data?.device_code) {
    const reason =
      data?.error === "device_flow_disabled"
        ? "Device flow is disabled for this OAuth app. Open the app settings on GitHub and enable device flow."
        : status === 404 || status === 422
          ? "The client id was not recognized. Copy the OAuth App client id again (it starts with Iv1. or Ov23li) and make sure device flow is enabled for that app."
          : data?.error_description || data?.error || `GitHub returned HTTP ${status}.`;
    throw new GitHubOAuthError(`GitHub sign-in is not available: ${reason}`, {
      code: data?.error === "device_flow_disabled" ? "DEVICE_FLOW_DISABLED" : "DEVICE_START_FAILED",
      status,
    });
  }

  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri || "https://github.com/login/device"),
    expiresIn: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 5,
  };
}

/**
 * Poll GitHub for the access token created by an approved device code.
 * @param {Object} options
 * @param {string} options.clientId - OAuth app client id.
 * @param {string} options.deviceCode - Device code from `startDeviceFlow`.
 * @returns {Promise<{status: 'pending'|'slow_down'|'expired'|'denied'|'connected'|'failed', token?: string, scopes?: string[], interval?: number, error?: string}>}
 */
export async function pollDeviceFlow({ clientId, deviceCode }) {
  let result;
  try {
    result = await postForm(ACCESS_TOKEN_ENDPOINT, {
      client_id: clientId,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
  } catch (error) {
    return { status: "pending", error: error.message };
  }

  const { data, status } = result;
  if (data?.access_token) {
    return {
      status: "connected",
      token: String(data.access_token),
      scopes: String(data.scope || "")
        .split(/[,\s]+/)
        .map((scope) => scope.trim())
        .filter(Boolean),
    };
  }

  switch (data?.error) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow_down", interval: Number(data.interval) || 10 };
    case "expired_token":
      return { status: "expired" };
    case "access_denied":
      return { status: "denied" };
    case "device_flow_disabled":
      return {
        status: "failed",
        error: "Device flow is disabled for this OAuth app. Enable it in the app settings.",
      };
    case "incorrect_device_code":
    case "unsupported_grant_type":
      return { status: "failed", error: data?.error_description || data.error };
    default:
      return {
        status: "failed",
        error: data?.error_description || data?.error || `GitHub returned HTTP ${status}.`,
      };
  }
}

/**
 * Page that creates a classic personal access token with the scopes the
 * indexer needs already selected.
 * @returns {string}
 */
export function personalTokenUrl() {
  const params = new URLSearchParams({
    description: "Orbit Shell",
    scopes: GITHUB_OAUTH_SCOPES.join(","),
  });
  return `https://github.com/settings/tokens/new?${params.toString()}`;
}
