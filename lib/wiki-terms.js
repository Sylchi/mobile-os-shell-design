/**
 * Node-side shim for the shared wiki passes. The implementation lives under
 * `client/lib/` so the static browser build can seed and run the same lambdas.
 */
export * from '../client/lib/wiki-terms.js';
