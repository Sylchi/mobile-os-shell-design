/**
 * Shared globe preference helpers.
 *
 * The home wallpaper, its settings preview and the durable settings atoms all
 * use the same bounds so a slider, a pinch gesture and a stored value can never
 * drift into different ranges.
 */

export const EARTH_BRIGHTNESS_MIN = 20;
export const EARTH_BRIGHTNESS_MAX = 100;
export const EARTH_BRIGHTNESS_DEFAULT = 55;

export const EARTH_ZOOM_MIN = 0.78;
export const EARTH_ZOOM_MAX = 1.45;
export const EARTH_ZOOM_STEP = 0.12;
export const EARTH_PITCH_LIMIT = 1.05;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const round = (value, digits = 4) => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
const wrapAngle = value => Math.atan2(Math.sin(value), Math.cos(value));

/** Convert the stored brightness percentage into a usable slider value. */
export function clampEarthBrightness(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return EARTH_BRIGHTNESS_DEFAULT;
  return Math.round(clamp(numeric, EARTH_BRIGHTNESS_MIN, EARTH_BRIGHTNESS_MAX));
}

/** Convert brightness percentage to the 0.2–1.0 shader gain. */
export function earthBrightnessGain(value) {
  return clampEarthBrightness(value) / 100;
}

/** Clamp/sanitize a persisted planet view. */
export function normalizeEarthView(view = {}) {
  const source = view && typeof view === 'object' ? view : {};
  const yaw = Number(source.yaw);
  const pitch = Number(source.pitch);
  const zoom = Number(source.zoom);
  return {
    yaw: Number.isFinite(yaw) ? round(wrapAngle(yaw)) : 0,
    pitch: Number.isFinite(pitch) ? round(clamp(pitch, -EARTH_PITCH_LIMIT, EARTH_PITCH_LIMIT)) : 0,
    zoom: Number.isFinite(zoom) ? round(clamp(zoom, EARTH_ZOOM_MIN, EARTH_ZOOM_MAX)) : 1,
  };
}

export function sameEarthView(left, right) {
  return (
    Boolean(left && right) &&
    left.yaw === right.yaw &&
    left.pitch === right.pitch &&
    left.zoom === right.zoom
  );
}

export function zoomEarthView(view, delta) {
  const current = normalizeEarthView(view);
  const step = Number(delta);
  if (!Number.isFinite(step)) return current;
  return normalizeEarthView({ ...current, zoom: current.zoom + step });
}

export function isDefaultEarthView(view) {
  const current = normalizeEarthView(view);
  return current.yaw === 0 && current.pitch === 0 && current.zoom === 1;
}
