/**
 * App elements are registered by import side effect. The shell mounts one by
 * tag name, so it never needs a component map or a dynamic tag helper.
 */
import './people.js';
import './accounts.js';
import './calendar.js';
import './photos.js';
import './files.js';
import './mail.js';
import './browser.js';
import './vault.js';
import './runtime.js';
import './camera.js';
import '../builtin-apps.js';
import './console.js';
import './logs.js';
import './services.js';
import './trackers.js';

export const APP_TAGS = {
  people: 'orbit-app-people',
  phone: 'orbit-app-people',
  contacts: 'orbit-app-people',
  doorbell: 'orbit-app-people',
  accounts: 'orbit-app-accounts',
  issues: 'orbit-app-issues',
  progress: 'orbit-app-progress',
  calendar: 'orbit-app-calendar',
  photos: 'orbit-app-photos',
  music: 'orbit-app-music',
  settings: 'orbit-app-settings',
  runtime: 'orbit-app-runtime',
  files: 'orbit-app-files',
  clock: 'orbit-app-clock',
  calculator: 'orbit-app-calculator',
  browser: 'orbit-app-browser',
  mail: 'orbit-app-mail',
  camera: 'orbit-app-camera',
  messages: 'orbit-app-people',
  vault: 'orbit-app-vault',
  console: 'orbit-app-console',
  logs: 'orbit-app-logs',
  services: 'orbit-app-services',
};
