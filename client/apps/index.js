/**
 * App elements are registered by import side effect. The shell mounts one by
 * tag name, so it never needs a component map or a dynamic tag helper.
 */
import './phone.js';
import './messages.js';
import './contacts.js';
import './accounts.js';
import './calendar.js';
import './photos.js';
import './files.js';
import './mail.js';
import './browser.js';
import './terminal.js';
import './vault.js';
import './runtime.js';
import './camera.js';
import '../builtin-apps.js';
import './logs.js';

export const APP_TAGS = {
  phone: 'orbit-app-phone',
  contacts: 'orbit-app-contacts',
  accounts: 'orbit-app-accounts',
  calendar: 'orbit-app-calendar',
  photos: 'orbit-app-photos',
  music: 'orbit-app-music',
  settings: 'orbit-app-settings',
  runtime: 'orbit-app-runtime',
  files: 'orbit-app-files',
  clock: 'orbit-app-clock',
  calculator: 'orbit-app-calculator',
  browser: 'orbit-app-browser',
  terminal: 'orbit-app-terminal',
  mail: 'orbit-app-mail',
  camera: 'orbit-app-camera',
  messages: 'orbit-app-messages',
  vault: 'orbit-app-vault',
  logs: 'orbit-app-logs',
};
