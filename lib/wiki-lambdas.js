/**
 * Node-side seeding for the shared wiki term lambdas. The source generator
 * lives under `client/lib/` so the static browser build seeds the same code.
 */
import { seedLambda } from './lambda-seed.js';
import { WIKI_LAMBDA_PASSES, wikiLambdaSourceFor } from '../client/lib/wiki-lambdas.js';

let ready;

/** Install the wiki passes once per process. */
export function ensureWikiLambdas() {
  if (!ready) {
    ready = seed().catch(error => {
      ready = undefined;
      throw error;
    });
  }
  return ready;
}

async function seed() {
  for (const pass of WIKI_LAMBDA_PASSES) {
    await seedLambda(pass.name, wikiLambdaSourceFor(pass.fn, pass.deps));
  }
}
