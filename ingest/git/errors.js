/**
 * Errors raised by the pure-Node Git client.
 *
 * The indexer already classifies permanent clone failures by message. Keeping
 * a small error type with a stable `code` lets callers distinguish a missing
 * repository from a transient network failure without parsing a child process
 * exit code.
 */
export class GitError extends Error {
  /**
   * @param {string} message - Human-readable message.
   * @param {Object} [options] - Extra context.
   * @param {number} [options.status] - HTTP status, when one was received.
   * @param {string} [options.code] - Stable error code.
   * @param {string} [options.url] - Request URL.
   * @param {Error} [options.cause] - Underlying error.
   */
  constructor(message, { status, code, url, cause } = {}) {
    super(message);
    this.name = 'GitError';
    if (status !== undefined) this.status = status;
    if (code !== undefined) this.code = code;
    if (url !== undefined) this.url = url;
    if (cause !== undefined) this.cause = cause;
  }
}

/** Missing delta base while indexing a pack. */
export class MissingDeltaBaseError extends GitError {
  constructor(message, options = {}) {
    super(message, { ...options, code: 'MISSING_DELTA_BASE' });
    this.name = 'MissingDeltaBaseError';
  }
}
