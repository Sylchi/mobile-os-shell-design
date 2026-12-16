/**
 * Seed built-in lambdas into the browser filesystem.
 *
 * Mirrors `lib/lambda-seed.js`: only an untouched seed (content hash still
 * matches `props.seededHash`) is upgraded. A lambda edited in Functions keeps
 * its content until the editor resets it.
 */
import { ensureDir, getNode, hashContent, putNode } from './browser-fs.js';
import { WEB_LAMBDA_PASSES, webLambdaSourceFor } from './web-lambdas.js';
import { WIKI_LAMBDA_PASSES, wikiLambdaSourceFor } from './wiki-lambdas.js';

export async function seedBrowserLambda(name, source) {
  await ensureDir('/fn');
  const digest = await hashContent(source);
  const path = `/fn/${name}`;
  const node = await getNode(path);
  if (!node) {
    await putNode(path, {
      kind: 'lambda',
      content: source,
      props: { backend: 'native', enabled: true, seededHash: digest },
    });
    return { path, action: 'created' };
  }
  if (node.kind !== 'lambda') return { path, action: 'skipped' };
  const current = node.hash ?? (await hashContent(node.content ?? ''));
  if (node.props?.seededHash === current && current !== digest) {
    await putNode(
      path,
      {
        kind: 'lambda',
        content: source,
        props: { ...node.props, seededHash: digest },
      },
      { version: node.version },
    );
    return { path, action: 'upgraded' };
  }
  return { path, action: 'kept' };
}

let ready;

/** Install all built-in lambdas once per page session. */
export function ensureBuiltinLambdas() {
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
    await seedBrowserLambda(name, webLambdaSourceFor(fn));
  }
  for (const pass of WIKI_LAMBDA_PASSES) {
    await seedBrowserLambda(pass.name, wikiLambdaSourceFor(pass.fn, pass.deps));
  }
  return true;
}
