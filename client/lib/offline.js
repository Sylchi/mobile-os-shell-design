/**
 * Register the app-shell service worker and warm its cache from the requests
 * the page actually made.
 *
 * No bundler means no generated asset list. The page can see its own module,
 * style and font URLs through Resource Timing, so after the worker is active it
 * sends that list over. `public/sw.js` keeps the small core list as a safety
 * net; this pass fills in the rest of the import graph and vendored modules.
 *
 * Every URL is resolved from `import.meta.url` so the same code works at the
 * root of the local bridge and under a GitHub Pages project subpath.
 */

const shellCacheName = names => names.find(name => name.startsWith('orbit-shell-'));
const mediaCacheName = names => names.find(name => name.startsWith('orbit-media-'));
const SW_URL = new URL('../../sw.js', import.meta.url);
const SW_SCOPE = new URL('../../', import.meta.url);

function resourceUrls() {
  const urls = new Set([
    new URL('./', location.href).href,
    new URL('../../icons.svg', import.meta.url).href,
    // Dedicated workers are not listed in the page's Resource Timing entries.
    new URL('../workers/service-worker.js', import.meta.url).href,
  ]);
  if (typeof performance !== 'undefined') {
    for (const entry of performance.getEntriesByType('resource')) {
      try {
        const url = new URL(entry.name);
        if (url.origin !== location.origin) continue;
        if (url.pathname.startsWith('/api/')) continue;
        urls.add(url.href);
      } catch {
        // Ignore entries that are not parseable URLs.
      }
    }
  }
  return [...urls];
}

function warm(registration) {
  const target = navigator.serviceWorker.controller ?? registration.active ?? registration.waiting;
  target?.postMessage({ type: 'warm', urls: resourceUrls() });
}

export function registerOfflineShell() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker
    .register(SW_URL.href, { scope: SW_SCOPE.href, updateViaCache: 'none' })
    .then(registration => {
      navigator.serviceWorker.ready.then(() => warm(registration)).catch(() => {});
      // Fonts and late images finish after the first warm pass.
      window.addEventListener('load', () => warm(registration), { once: true });
      if (document.fonts?.ready) document.fonts.ready.then(() => warm(registration)).catch(() => {});
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') registration.update().catch(() => {});
      });
    })
    .catch(() => {
      // The shell still works online without a worker.
    });
}

/** Cache Storage usage for Settings → Storage. */
export async function shellCacheStats() {
  if (typeof caches === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const names = await caches.keys();
    const shell = shellCacheName(names);
    const media = mediaCacheName(names);
    const count = async name => {
      if (!name) return 0;
      const cache = await caches.open(name);
      return (await cache.keys()).length;
    };
    return {
      active: Boolean(navigator.serviceWorker.controller),
      shell: await count(shell),
      media: await count(media),
    };
  } catch {
    return null;
  }
}
