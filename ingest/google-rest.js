import { GoogleAuth } from "./google-oauth.js";

/**
 * Error thrown for non-2xx Google API responses, carrying the HTTP status so
 * callers can branch on it (e.g. Gmail history 404, Calendar sync token 410).
 */
export class GoogleApiError extends Error {
  /**
   * @param {string} message - Error message.
   * @param {number} status - HTTP status code.
   */
  constructor(message, status) {
    super(message);
    this.name = "GoogleApiError";
    /** @type {number} */
    this.status = status;
  }
}

/**
 * Minimal REST client over the Google APIs, backed by GoogleAuth.authFetch.
 * Replaces the `googleapis` package surface (gmail / drive / calendar) with
 * plain fetch calls, written in plain JavaScript with JSDoc.
 */
export class GoogleREST {
  /**
   * @param {GoogleAuth} auth - Authenticated Google client.
   */
  constructor(auth) {
    this.auth = auth;
  }

  /**
   * Build a fully-qualified URL with query params.
   * @param {string} path - API path (already absolute).
   * @param {Object} params - Query params.
   * @returns {string} URL with query string.
   */
  buildUrl(path, params = {}) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        search.append(key, Array.isArray(value) ? value.join(",") : String(value));
      }
    }
    const qs = search.toString();
    return qs ? `${path}?${qs}` : path;
  }

  /**
   * Perform a JSON GET against a Google API path and return the parsed body.
   * @param {string} path - API path (absolute URL).
   * @param {Object} [params] - Query params.
   * @returns {Promise<Object>} Parsed JSON response.
   */
  async request(path, params = {}) {
    const response = await this.auth.authFetch(this.buildUrl(path, params));
    const body = await response.text();
    if (!response.ok) {
      let message = `Google API ${response.status}`;
      try {
        const parsed = body ? JSON.parse(body) : null;
        if (parsed && parsed.error && parsed.error.message) {
          message = parsed.error.message;
        }
      } catch {
        // Keep the generic message when the body is not JSON.
      }
      throw new GoogleApiError(message, response.status);
    }
    if (!body) return {};
    return JSON.parse(body);
  }

  /**
   * Perform a GET that may return raw media bytes (Drive `alt=media`).
   * @param {string} path - API path (absolute URL).
   * @param {Object} [params] - Query params.
   * @returns {Promise<{status: number, data: ArrayBuffer}>} Response status and body.
   */
  async fetchMedia(path, params = {}) {
    const response = await this.auth.authFetch(this.buildUrl(path, params));
    const data = await response.arrayBuffer();
    return { status: response.status, data };
  }
}
