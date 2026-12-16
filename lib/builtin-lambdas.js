/**
 * Built-in lambdas that ship with the shell.
 *
 * Seeded together at boot and on demand, so every pipeline pass is callable by
 * path and visible in Functions. Each module keeps its own one-time promise;
 * this is only the shared entry point.
 */
import { ensureWebLambdas } from './web-lambdas.js';
import { ensureWikiLambdas } from './wiki-lambdas.js';

export async function ensureBuiltinLambdas() {
  await Promise.all([ensureWebLambdas(), ensureWikiLambdas()]);
}
