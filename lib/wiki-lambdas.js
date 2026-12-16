/**
 * Stored lambdas for the wiki term pipeline.
 *
 * The worker imports `lib/wiki-terms.js` directly; these seeds exist so the
 * same passes are callable from the shell (`/api/fn/wiki-strip`, …), editable
 * in Functions, and composable with `call`. The source is the function text
 * plus its dependencies, exactly what the worker runs, so there is one
 * implementation rather than a copy per entry point.
 *
 * `wiki-strip` takes wikitext and returns prose; `wiki-terms` takes wikitext
 * (or `{ text }`) and returns `{ plain, terms }`.
 */
import { stripWiki, tokenizePlain, wikiTerms } from './wiki-terms.js';
import { seedLambda } from './lambda-seed.js';

const PASSES = [
  { name: 'wiki-strip', fn: stripWiki, deps: [] },
  { name: 'wiki-terms', fn: wikiTerms, deps: [stripWiki, tokenizePlain] },
];

function sourceFor(fn, deps) {
  const prelude = deps.map(dep => dep.toString()).join('\n\n');
  return `// Generated from lib/wiki-terms.js. Edit there, not here; an edit in the
// shell wins until the seed changes.
${prelude}

export default {
  async fetch(request) {
    let input = request || {};
    if (typeof input.body === 'string' && input.body.trim()) {
      try {
        const parsed = JSON.parse(input.body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          input = { ...input, ...parsed };
        }
      } catch {}
    }
    // Passes take text. Accept the object form a JSON caller sends
    // (a text field on the envelope) so the request is never stringified.
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      input = input.text ?? input.wikitext ?? input.body ?? '';
    }
    return await (${fn.toString()})(input);
  },
};
`;
}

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
  for (const pass of PASSES) {
    await seedLambda(pass.name, sourceFor(pass.fn, pass.deps));
  }
}
