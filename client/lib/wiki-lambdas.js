/**
 * Stored lambdas for the wiki term pipeline.
 *
 * The pure passes live in `client/lib/wiki-terms.js`; this module derives the
 * self-contained lambda sources so both the Node bridge and the static shell
 * seed the same `/fn/wiki-strip` and `/fn/wiki-terms` functions.
 */
import { stripWiki, tokenizePlain, wikiTerms } from './wiki-terms.js';

export const WIKI_LAMBDA_PASSES = [
  { name: 'wiki-strip', fn: stripWiki, deps: [] },
  { name: 'wiki-terms', fn: wikiTerms, deps: [stripWiki, tokenizePlain] },
];

export function wikiLambdaSourceFor(fn, deps = []) {
  const prelude = deps.map(dep => dep.toString()).join('\n\n');
  return `// Generated from client/lib/wiki-terms.js. Edit there, not here; an edit in the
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
