/**
 * Seed a built-in stored lambda.
 *
 * The pass lives in a normal module for tests and direct use; the same
 * function source is written into `fs_nodes` so the shell can call it by path.
 * Only an untouched seed is upgraded: if the stored content no longer matches
 * `props.seededHash` the user edited it, so the edit wins.
 */
export async function seedLambda(name, source) {
  // Imported lazily so pure passes can be loaded under Node, where the
  // filesystem layer's qjs-only imports are unavailable.
  const { ensureDir, getNode, putNode } = await import('./fs.server.js');
  const { createHash } = await import('node:crypto');
  await ensureDir('/fn');
  const digest = createHash('sha256').update(source).digest('hex');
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
  const current = node.hash ?? createHash('sha256').update(node.content ?? '').digest('hex');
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
