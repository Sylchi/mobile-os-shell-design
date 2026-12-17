import './lib/icons.js';
import { registerOfflineShell } from './lib/offline.js';
import { startReach } from './lib/reach.js';
import { loadDoorbell } from './lib/doorbell.js';
import { installOrbitTools } from './lib/orbit-tools.js';
import { loadManifestTheme } from './theme.js';
import { isStaticMode } from './lib/runtime.js';

const host = document.getElementById('root');

// Expose window.orbit before the shell mounts so Console and DevTools can
// script settings, app/omnibar contexts and screenshots from the first tick.
installOrbitTools();

if (host) {
  // Resolve the manifest before importing the shell so the stores that read
  // `manifestTheme` at module scope start from the real accent and wallpaper.
  loadManifestTheme().finally(async () => {
    await loadDoorbell().catch(() => undefined);
    await import('./os-shell.js');
    host.replaceChildren(document.createElement('orbit-os'));
    // After the import graph is on screen, let the worker cache exactly what
    // this visit fetched so the next boot can work without the bridge.
    registerOfflineShell();
    startReach();

    // The static shell owns its service manager in IndexedDB; resume desired
    // service workers as soon as the app boots.
    if (isStaticMode()) {
      import('./lib/service-manager.js')
        .then(module => module.ensureServiceManager())
        .catch(() => {
          // A storage or worker failure must not block the shell.
        });
    }

    // Keep a copy of the shell source in IndexedDB for the Files -> Site
    // editor. It bootstraps once from the server snapshot or GitHub config;
    // drafts never affect the running shell until explicitly applied.
    const bootstrapSiteSource = () => {
      import('./lib/site-source.js')
        .then(module => module.ensureSiteSourceBootstrapped())
        .catch(() => {
          // The editor can retry with an explicit source selection.
        });
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(bootstrapSiteSource, { timeout: 4000 });
    } else {
      setTimeout(bootstrapSiteSource, 1200);
    }

    // A push notification click opens `/?call=1`; give the shell a beat to
    // mount, then land on People so the queued call is visible.
    if (new URLSearchParams(location.search).has('call')) {
      const shell = host.firstElementChild;
      setTimeout(() => shell?.launch?.('people'), 800);
    }
  });
}
