/**
 * Deployment mode helpers.
 *
 * The normal Orbit shell runs next to the Node + MongoDB backend. The static
 * GitHub Pages build has no backend, so the build script marks its HTML with
 * `<meta name="orbit-mode" content="static">`. Browser-side transports check
 * this before opening SSE streams or calling `/api/*` over the network.
 */
export function isStaticMode() {
  if (typeof document === 'undefined') return false;
  try {
    return document.querySelector('meta[name="orbit-mode"]')?.content === 'static';
  } catch {
    return false;
  }
}
