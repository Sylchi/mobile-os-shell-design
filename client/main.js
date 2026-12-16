import './lib/icons.js';
import { registerOfflineShell } from './lib/offline.js';
import { startReach } from './lib/reach.js';
import { loadManifestTheme } from './theme.js';
import { isStaticMode } from './lib/runtime.js';

const host = document.getElementById('root');

if (host) {
  // Resolve the manifest before importing the shell so the stores that read
  // `manifestTheme` at module scope start from the real accent and wallpaper.
  loadManifestTheme().finally(async () => {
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

    // A push notification click opens `/?call=1`; give the shell a beat to
    // mount, then land on People so the queued call is visible.
    if (new URLSearchParams(location.search).has('call')) {
      const shell = host.firstElementChild;
      setTimeout(() => shell?.launch?.('people'), 800);
    }
  });
}
