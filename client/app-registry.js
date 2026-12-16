/**
 * Launcher metadata. `icon` is a symbol id in the shared SVG sprite
 * (`public/icons.svg`), resolved through `client/lib/icon.js`.
 */
export const apps = [
  { id: 'people', label: 'People', icon: 'contact-round', color: '#68c99b', subtitle: 'Messages & calls' },
  { id: 'accounts', label: 'Accounts', icon: 'cloud', color: '#73b9a2', subtitle: 'Connections & sync' },
  { id: 'issues', label: 'Issues', icon: 'alert-triangle', color: '#ed7078', subtitle: 'Bugs, tasks & blockers' },
  { id: 'progress', label: 'Progress', icon: 'gauge', color: '#82a5dc', subtitle: 'Goals & pace' },
  { id: 'services', label: 'Services', icon: 'server', color: '#7fc8c0', subtitle: 'Workers, runs & logs' },
  { id: 'calendar', label: 'Calendar', icon: 'calendar-days', color: '#ed7078', subtitle: 'Your schedule' },
  { id: 'photos', label: 'Photos', icon: 'image', color: '#e8aa63', subtitle: 'Recent memories' },
  { id: 'music', label: 'Music', icon: 'music-2', color: '#d47bd1', subtitle: 'Now playing' },
  { id: 'settings', label: 'Settings', icon: 'settings', color: '#8994a2', subtitle: 'System preferences' },
  { id: 'runtime', label: 'Runtime', icon: 'gauge', color: '#7fc8c0', subtitle: 'Capabilities & benchmarks' },
  { id: 'files', label: 'Files', icon: 'folder', color: '#e2b95f', subtitle: 'Browse storage' },
  { id: 'clock', label: 'Clock', icon: 'clock-3', color: '#e8e9eb', subtitle: 'Alarms & timers' },
  { id: 'calculator', label: 'Calculator', icon: 'calculator', color: '#82a5dc', subtitle: 'Quick calculations' },
  { id: 'browser', label: 'Browser', icon: 'globe', color: '#73a7de', subtitle: 'Explore the web' },
  { id: 'mail', label: 'Mail', icon: 'mail', color: '#64a7df', subtitle: 'Inbox' },
  { id: 'camera', label: 'Camera', icon: 'camera', color: '#d3d5d9', subtitle: 'Capture a moment' },
  { id: 'vault', label: 'Vault', icon: 'shield', color: '#c0a46b', subtitle: 'Local secrets' },
  { id: 'console', label: 'Console', icon: 'terminal', color: '#4f8f7d', subtitle: 'Run JavaScript in this window' },
  { id: 'logs', label: 'System Log', icon: 'scroll-text', color: '#8fb7d9', subtitle: 'Logs, events & config' },
];

export const quickItems = [
  { label: 'Wi-Fi', icon: 'wifi' },
  { label: 'Bluetooth', icon: 'bluetooth' },
  { label: 'Airplane mode', icon: 'plane' },
  { label: 'Do not disturb', icon: 'moon' },
  { label: 'Dark', icon: 'moon-stars' },
];

export const APP_ALIASES = {
  phone: 'people',
  contacts: 'people',
  doorbell: 'people',
  messages: 'people',
};

export const canonicalAppId = id => APP_ALIASES[id] ?? id;

export const appById = id => {
  const canonical = canonicalAppId(id);
  return apps.find(app => app.id === canonical) ?? null;
};
