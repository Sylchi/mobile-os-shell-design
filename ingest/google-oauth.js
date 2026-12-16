
import { Secrets } from "./db.js";

/**
 * @typedef {Object} AuthTokenSet
 * @property {string} access_token - Bearer token used for API calls.
 * @property {string} [refresh_token] - OAuth refresh token.
 * @property {number} [expiry_date] - Token expiry as epoch milliseconds.
 * @property {string} [token_type] - Token type, e.g. "Bearer".
 * @property {string} [scope] - Granted scopes.
 */

/** Token endpoint used for refresh and code exchange. */
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/**
 * Native Google auth: service accounts and OAuth2 Desktop App credentials,
 * backed by plain `fetch` and a signed JWT (RS256 via crypto shim). Replaces
 * the `google-auth-library` package. Implemented in plain JavaScript with
 * JSDoc so no TypeScript toolchain is needed for the Google path.
 */
export class GoogleAuth {
  /** @private */
  tokens = null;

  /** @private */
  mode = null;

  /** @private */
  serviceAccountEmail = null;

  /** @private */
  serviceAccountKey = null;

  /** @private */
  clientId = null;

  /** @private */
  clientSecret = null;

  /** @private */
  redirectUri = "http://localhost";

  /** @private */
  scopes = [];

  /**
   * @private
   */
  secrets = null;

  /**
   * Create an auth client with credentials loaded from the secret store.
   * @param {Object} [options]
   * @param {boolean} [options.quiet] - Suppress the credential banner.
   * @returns {Promise<GoogleAuth>} Ready instance.
   */
  static async create({ quiet = false } = {}) {
    const auth = new GoogleAuth();
    await auth.loadSecrets({ quiet });
    return auth;
  }

  /**
   * Load credentials and token set from the secret store.
   * @param {Object} [options]
   * @param {boolean} [options.quiet] - Suppress the credential banner.
   * @returns {Promise<void>}
   */
  async loadSecrets({ quiet = false } = {}) {
    this.secrets = await Secrets.create();

    const client = await this.secrets.get("google_oauth_client");
    if (client) {
      const installed = client.installed || client.web || client;
      this.clientId = installed.client_id;
      this.clientSecret = installed.client_secret;
      this.redirectUri = (installed.redirect_uris && installed.redirect_uris[0]) || "http://localhost";
      this.mode = "oauth2";
      if (!quiet) console.log("✓ Using OAuth2 credentials (secret store)");
    } else {
      const creds = await this.secrets.get("google_service_account");
      if (creds) {
        this.serviceAccountEmail = creds.client_email;
        this.serviceAccountKey = creds.private_key;
        this.mode = "service_account";
        if (!quiet) console.log(`✓ Using service account: ${creds.client_email}`);
      }
    }

    this.tokens = await this.secrets.get("google_tokens");
  }

  /**
   * Re-read the token set from the secret store.
   * @returns {Promise<void>}
   */
  async reloadTokens() {
    this.tokens = await this.secrets.get("google_tokens");
  }

  /**
   * Close the secret store connection.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.secrets) await this.secrets.close();
  }

  /** @returns {boolean} True when credentials are configured. */
  get isAuthenticated() {
    return this.mode !== null;
  }

  /** @returns {string} Active auth mode. */
  get authMode() {
    return this.mode || "none";
  }

  /**
   * Get access token for API calls.
   * @returns {Promise<string>} Bearer access token.
   */
  async getAccessToken() {
    if (this.mode === "oauth2") {
      if (!this.tokens) await this.reloadTokens();
      let tokens = this.tokens;
      if (!tokens) throw new Error("No refresh token. Run: ../bin/msr index.js google-auth");

      const expiresAt = (tokens.expiry_date || 0) - 60 * 1000;
      if (tokens.access_token && Date.now() < expiresAt) {
        return tokens.access_token;
      }
      if (!tokens.refresh_token) {
        throw new Error("No refresh token. Run: ../bin/msr index.js google-auth");
      }

      let data;
      try {
        data = await this.refreshAccessToken(tokens.refresh_token);
      } catch (error) {
        // A re-authorization writes a new refresh token to the secret store.
        // Long-running runners keep the old token in memory, so reload once
        // and retry when Google says the token is no longer valid.
        if (!/invalid_grant/.test(error.message)) throw error;
        await this.reloadTokens();
        const fresh = this.tokens?.refresh_token;
        if (!fresh || fresh === tokens.refresh_token) throw error;
        tokens = this.tokens;
        data = await this.refreshAccessToken(fresh);
      }
      await this.saveTokens({
        ...tokens,
        ...data,
        expiry_date: Date.now() + (data.expires_in || 3600) * 1000,
      });
      return this.tokens.access_token;
    }

    const cached = this.tokens;
    const cachedExpiry = (cached?.expiry_date || 0) - 60 * 1000;
    if (cached?.access_token && Date.now() < cachedExpiry) {
      return cached.access_token;
    }
    return this.mintServiceAccountToken();
  }

  /**
   * Exchange a refresh token for a new access token.
   * @param {string} refreshToken - OAuth refresh token.
   * @returns {Promise<Object>} New token data.
   */
  async refreshAccessToken(refreshToken) {
    const response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: this.clientId || "",
        client_secret: this.clientSecret || "",
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(`Token refresh failed (${response.status}): ${data.error_description || data.error || "unknown"}`);
    }
    return data;
  }

  /**
   * Mint (or refresh) a service-account access token via a signed JWT.
   * @returns {Promise<string>} Bearer access token.
   */
  async mintServiceAccountToken() {
    const cached = this.tokens;
    const cachedExpiry = (cached?.expiry_date || 0) - 60 * 1000;
    if (cached?.access_token && Date.now() < cachedExpiry) {
      return cached.access_token;
    }

    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT" };
    const payload = {
      iss: this.serviceAccountEmail || "",
      scope: this.scopes.join(" "),
      aud: TOKEN_ENDPOINT,
      iat: now,
      exp: now + 3600,
    };
    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const signingInput = `${enc(header)}.${enc(payload)}`;
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const assertion = `${signingInput}.${signer.sign(this.serviceAccountKey || "", "RSA-SHA256").toString("base64url")}`;

    const data = await this.exchangeJwtAssertion(assertion);
    this.tokens = { access_token: data.access_token, expiry_date: Date.now() + (data.expires_in || 3600) * 1000 };
    return data.access_token;
  }

  /**
   * Exchange a signed JWT assertion for a service-account access token.
   * @param {string} assertion - Signed JWT (RS256) for the token endpoint.
   * @returns {Promise<Object>} Token data containing an access token.
   */
  async exchangeJwtAssertion(assertion) {
    const response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(`JWT exchange failed (${response.status}): ${data.error_description || data.error || "unknown"}`);
    }
    return { access_token: data.access_token, expires_in: data.expires_in || 3600 };
  }

  /**
   * Persist the token set to the secret store.
   * @param {AuthTokenSet} tokens - Token set to persist.
   * @returns {Promise<void>}
   */
  async saveTokens(tokens) {
    this.tokens = tokens;
    await this.secrets.set("google_tokens", tokens, {
      domain: "google.com",
      type: "oauth-tokens",
    });
  }

  /**
   * Get a fetch function with auth headers.
   * @param {string} url - Absolute URL.
   * @param {RequestInit} [options] - Fetch options.
   * @returns {Promise<Response>} Authenticated response.
   */
  async authFetch(url, options = {}) {
    const token = await this.getAccessToken();
    return fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...((options.headers || {}) || {}),
      },
    });
  }

  /**
   * OAuth2: Start auth flow.
   * @param {string[]} scopes - Requested scopes.
   * @param {string} [redirectUri] - Override the redirect URI (loopback server).
   * @returns {Promise<void>}
   */
  async startOAuthFlow(scopes, redirectUri) {
    if (this.mode !== "oauth2") {
      console.error("OAuth flow requires google-oauth-credentials.json");
      console.error("Service account doesn't need OAuth flow.");
      return;
    }

    const params = new URLSearchParams({
      client_id: this.clientId || "",
      redirect_uri: redirectUri || this.redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      access_type: "offline",
      prompt: "consent",
    });
    console.log("\n========================================");
    console.log("Google OAuth2 Authorization Required");
    console.log("========================================");
    console.log("\nVisit this URL to authorize access:");
    console.log(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
    console.log("\nThen run: ../bin/msr index.js google-auth <code>");
    console.log("========================================\n");
  }

  /**
   * OAuth2: Exchange an authorization code for tokens.
   * @param {string} code - Authorization code from the OAuth flow.
   * @param {string} [redirectUri] - Redirect URI used in the auth request.
   * @returns {Promise<void>}
   */
  async setTokensFromCode(code, redirectUri) {
    if (this.mode !== "oauth2") throw new Error("Not using OAuth2");
    if (!this.clientId || !this.clientSecret) throw new Error("OAuth2 credentials missing client_id/client_secret");

    const response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code,
        client_id: this.clientId,
        client_secret: this.clientSecret,
        redirect_uri: redirectUri || this.redirectUri,
        grant_type: "authorization_code",
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(`Code exchange failed (${response.status}): ${data.error_description || data.error || "unknown"}`);
    }

    const tokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expiry_date: Date.now() + (data.expires_in || 3600) * 1000,
      token_type: data.token_type || "Bearer",
      scope: data.scope || "",
    };
    await this.saveTokens(tokens);
    console.log("✓ Tokens saved successfully");
  }

  /** @returns {Promise<boolean>} True when tokens are available. */
  async hasTokens() {
    if (this.mode === "service_account") return true; // Service account doesn't need tokens
    await this.reloadTokens();
    return this.tokens !== null;
  }

  /** @returns {string|null} Service account email, when running in service-account mode. */
  getServiceAccountEmail() {
    return this.mode === "service_account" ? this.serviceAccountEmail : null;
  }
}
