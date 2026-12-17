import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  EARTH_BRIGHTNESS_DEFAULT,
  EARTH_BRIGHTNESS_MAX,
  EARTH_BRIGHTNESS_MIN,
  EARTH_PITCH_LIMIT,
  EARTH_ZOOM_MAX,
  EARTH_ZOOM_MIN,
  EARTH_ZOOM_STEP,
  clampEarthBrightness,
  earthBrightnessGain,
  isDefaultEarthView,
  normalizeEarthView,
  sameEarthView,
  zoomEarthView,
} from '../client/lib/planet-view.js';

test('clampEarthBrightness keeps the slider inside its usable range', () => {
  assert.equal(clampEarthBrightness(55), 55);
  assert.equal(clampEarthBrightness(undefined), EARTH_BRIGHTNESS_DEFAULT);
  assert.equal(clampEarthBrightness('not-a-number'), EARTH_BRIGHTNESS_DEFAULT);
  assert.equal(clampEarthBrightness(0), EARTH_BRIGHTNESS_MIN);
  assert.equal(clampEarthBrightness(-20), EARTH_BRIGHTNESS_MIN);
  assert.equal(clampEarthBrightness(150), EARTH_BRIGHTNESS_MAX);
  assert.equal(clampEarthBrightness(54.6), 55);
});

test('earthBrightnessGain converts percent into the shader range', () => {
  assert.equal(earthBrightnessGain(55), 0.55);
  assert.equal(earthBrightnessGain(20), 0.2);
  assert.equal(earthBrightnessGain(100), 1);
  assert.equal(earthBrightnessGain('bad'), EARTH_BRIGHTNESS_DEFAULT / 100);
});

test('normalizeEarthView wraps yaw, clamps pitch and zoom', () => {
  assert.deepEqual(normalizeEarthView(null), { yaw: 0, pitch: 0, zoom: 1 });
  const view = normalizeEarthView({
    yaw: Math.PI * 2,
    pitch: 9,
    zoom: 0.1,
  });
  assert.ok(Math.abs(view.yaw) < 1e-6);
  assert.equal(view.pitch, EARTH_PITCH_LIMIT);
  assert.equal(view.zoom, EARTH_ZOOM_MIN);

  const halfTurn = normalizeEarthView({ yaw: Math.PI * 3, pitch: 0, zoom: 1 });
  assert.ok(Math.abs(Math.abs(halfTurn.yaw) - Math.PI) < 1e-3);

  const back = normalizeEarthView({ yaw: -Math.PI / 2, pitch: -9, zoom: 10 });
  assert.equal(back.yaw, -1.5708);
  assert.equal(back.pitch, -EARTH_PITCH_LIMIT);
  assert.equal(back.zoom, EARTH_ZOOM_MAX);
});

test('zoomEarthView steps and clamps around the current view', () => {
  const start = { yaw: 0.4, pitch: -0.2, zoom: 1 };
  const zoomed = zoomEarthView(start, EARTH_ZOOM_STEP);
  assert.equal(zoomed.zoom, 1.12);
  assert.equal(zoomed.yaw, 0.4);
  assert.equal(zoomed.pitch, -0.2);
  assert.equal(zoomEarthView(start, 5).zoom, EARTH_ZOOM_MAX);
  assert.equal(zoomEarthView(start, -5).zoom, EARTH_ZOOM_MIN);
  assert.deepEqual(zoomEarthView(start, Number.NaN), start);
});

test('sameEarthView and isDefaultEarthView compare normalized values', () => {
  const view = normalizeEarthView({ yaw: 0, pitch: 0, zoom: 1 });
  assert.equal(isDefaultEarthView(view), true);
  assert.equal(isDefaultEarthView({ yaw: 0.1, pitch: 0, zoom: 1 }), false);
  assert.equal(sameEarthView(view, { yaw: 0, pitch: 0, zoom: 1 }), true);
  assert.equal(sameEarthView(view, { yaw: 0, pitch: 0, zoom: 1.1 }), false);
  assert.equal(sameEarthView(view, null), false);
});
