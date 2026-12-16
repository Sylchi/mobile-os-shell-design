/**
 * Server-side re-export of the browser-safe lambda evaluator.
 *
 * The implementation lives under `client/lib/` so the static shell can import
 * it directly without a bundler; the Node bridge keeps the same import path.
 */
export * from '../client/lib/lambda-eval.js';
