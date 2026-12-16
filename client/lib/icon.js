import { html, ifDefined } from './element.js';

/**
 * Lucide-flavoured alias -> Tabler symbol id.
 *
 * The shell grew up on Lucide names; the geometry in `public/icons.svg` is
 * Tabler's. Keeping the alias table means call sites name the glyph they want,
 * while the sprite stays a faithful pinned slice of the Tabler catalog.
 */
const ALIASES = {
  'book-open': 'book',
  'calendar-days': 'calendar-event',
  'circle-help': 'help-circle',
  'clock-3': 'clock',
  'contact-round': 'user-circle',
  disk: 'device-floppy',
  flashlight: 'bulb',
  globe: 'world',
  'grid-2x2': 'layout-grid',
  'hard-drive': 'server',
  image: 'photo',
  images: 'photo',
  'info': 'info-circle',
  'link-2': 'link',
  layers: 'stack-2',
  'loader-circle': 'loader',
  'memory-stick': 'memory',
  mic: 'microphone',
  'monitor-smartphone': 'devices',
  'music-2': 'music',
  'refresh-cw': 'refresh',
  'rotate-cw': 'rotate-clockwise',
  'scroll-text': 'file-text',
  signal: 'antenna-bars-5',
  'skip-forward': 'player-skip-forward',
  'sliders-horizontal': 'adjustments-horizontal',
  smartphone: 'device-mobile',
  'switch-camera': 'camera-rotate',
  timer: 'stopwatch',
  'trash-2': 'trash',
  unplug: 'plug-off',
  zap: 'bolt',
  play: 'player-play',
  pause: 'player-pause',
  'arrow-up-down': 'arrows-up-down',
};

/** Resolve a name to the symbol id in `public/icons.svg`. */
export function iconId(name) {
  return ALIASES[name] ?? name;
}

/**
 * Renders `<orbit-icon>`, the light-DOM element backed by `public/icons.svg`.
 */
export function icon(name, size = 24, { label, className } = {}) {
  return html`<orbit-icon
    name=${iconId(name)}
    size=${size}
    label=${ifDefined(label)}
    class=${ifDefined(className)}
  ></orbit-icon>`;
}
