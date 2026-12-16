/**
 * Launcher metadata. `icon` is a symbol id in `db.icons`, not a component:
 * the whole ~7k Tabler catalog is already in MongoDB.
 */
export const apps = [
  { id: 'phone', label: 'Phone', icon: 'phone', color: '#68c99b', subtitle: 'Recent calls' },
  { id: 'contacts', label: 'Contacts', icon: 'contact-round', color: '#61a9e8', subtitle: 'Your people' },
  { id: 'accounts', label: 'Accounts', icon: 'cloud', color: '#73b9a2', subtitle: 'Connections & sync' },
  { id: 'calendar', label: 'Calendar', icon: 'calendar-days', color: '#ed7078', subtitle: 'Your schedule' },
  { id: 'photos', label: 'Photos', icon: 'image', color: '#e8aa63', subtitle: 'Recent memories' },
  { id: 'music', label: 'Music', icon: 'music-2', color: '#d47bd1', subtitle: 'Now playing' },
  { id: 'settings', label: 'Settings', icon: 'settings', color: '#8994a2', subtitle: 'System preferences' },
  { id: 'runtime', label: 'Runtime', icon: 'gauge', color: '#7fc8c0', subtitle: 'Capabilities & benchmarks' },
  { id: 'files', label: 'Files', icon: 'folder', color: '#e2b95f', subtitle: 'Browse storage' },
  { id: 'clock', label: 'Clock', icon: 'clock-3', color: '#e8e9eb', subtitle: 'Alarms & timers' },
  { id: 'calculator', label: 'Calculator', icon: 'calculator', color: '#82a5dc', subtitle: 'Quick calculations' },
  { id: 'browser', label: 'Browser', icon: 'globe', color: '#73a7de', subtitle: 'Explore the web' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal', color: '#7ee787', subtitle: 'Shell & SSH' },
  { id: 'mail', label: 'Mail', icon: 'mail', color: '#64a7df', subtitle: 'Inbox' },
  { id: 'camera', label: 'Camera', icon: 'camera', color: '#d3d5d9', subtitle: 'Capture a moment' },
  { id: 'messages', label: 'Messages', icon: 'message-circle', color: '#68c99b', subtitle: 'Your conversations' },
  { id: 'vault', label: 'Vault', icon: 'shield', color: '#c0a46b', subtitle: 'Local secrets' },
  { id: 'logs', label: 'System Log', icon: 'scroll-text', color: '#8fb7d9', subtitle: 'Logs, events & config' },
];

export const quickItems = [
  { label: 'Wi-Fi', icon: 'wifi' },
  { label: 'Bluetooth', icon: 'bluetooth' },
  { label: 'Airplane', icon: 'plane' },
  { label: 'Flashlight', icon: 'flashlight' },
  { label: 'Rotation', icon: 'rotate-cw' },
  { label: 'Battery saver', icon: 'battery' },
  { label: 'Do not disturb', icon: 'moon' },
  { label: 'Location', icon: 'map-pin' },
];

export const appById = id => apps.find(app => app.id === id) ?? null;
