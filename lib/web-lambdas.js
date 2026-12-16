/**
 * Node-side seeding for the shared web-pipeline passes. The pure functions and
 * source generator live under `client/lib/` so the static browser build seeds
 * the same lambdas.
 */
import { seedLambda } from './lambda-seed.js';
import {
  WEB_LAMBDA_PASSES,
  rewriteHtml,
  selectResources,
  tokenizeHtml,
  webLambdaSourceFor,
} from '../client/lib/web-lambdas.js';

export { rewriteHtml, selectResources, tokenizeHtml, WEB_LAMBDA_PASSES, webLambdaSourceFor };

let ready;

/**
 * Install the passes the first time they are needed.
 *
 * Only an untouched seed is upgraded. If the shell user edited a pass, its
 * content no longer matches `props.seededHash`, so the edit wins and the seed
 * leaves it alone.
 */
export function ensureWebLambdas() {
  if (!ready) {
    ready = seed().catch(error => {
      ready = undefined;
      throw error;
    });
  }
  return ready;
}

async function seed() {
  for (const [name, fn] of Object.entries(WEB_LAMBDA_PASSES)) {
    await seedLambda(name, webLambdaSourceFor(fn));
  }
}
