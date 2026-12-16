import './lib/icons.js';
import { registerOfflineShell } from './lib/offline.js';
import { loadManifestTheme } from './theme.js';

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
  });
}
