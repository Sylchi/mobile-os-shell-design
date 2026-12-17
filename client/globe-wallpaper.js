import { OrbitElement, define, html, ref } from './lib/element.js';
import {
  ESRI_IMAGERY_ATTRIBUTION,
  ESRI_IMAGERY_CREDIT,
  loadEarthMosaic,
} from './lib/earth-tiles.js';
import {
  EARTH_BRIGHTNESS_DEFAULT,
  EARTH_PITCH_LIMIT,
  EARTH_ZOOM_MAX,
  EARTH_ZOOM_MIN,
  earthBrightnessGain,
  normalizeEarthView,
} from './lib/planet-view.js';

/*
 * Live Earth home wallpaper.
 *
 * A ray-sphere WebGL shader renders the real planet from bundled NASA
 * textures: Blue Marble daylight, Black Marble night lights, cloud cover and
 * an ocean mask, with a sun terminator, city lights, animated clouds, ocean
 * glint, atmosphere scattering, a layered starfield and subtle orbital arcs.
 *
 * When the network is available it progressively drapes keyless Esri World
 * Imagery tiles (the same public base layer God's Eye View uses) over the
 * bundled globe at z2 then z3. If the tiles are blocked, slow or offline the
 * globe stays on the bundled textures and retries when the browser reconnects.
 *
 * It also keeps the shell's fold transition for the assistant sheet and
 * freezes on reduce-motion.
 */

const VERTEX_SOURCE = `
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const FRAGMENT_SOURCE = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 u_res;
uniform float u_time;
uniform vec3 u_accent;
uniform vec2 u_pointer;
uniform float u_light;
uniform float u_fold;
uniform float u_earth;
uniform float u_liveMix;
uniform float u_gain;
uniform float u_dim;
uniform float u_spinAngle;
uniform float u_pitch;
uniform float u_zoom;
uniform sampler2D u_day;
uniform sampler2D u_night;
uniform sampler2D u_clouds;
uniform sampler2D u_water;
uniform sampler2D u_liveTex;

const float PI = 3.141592653589793;
const float TAU = 6.283185307179586;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float value = 0.0;
  float amplitude = 0.5;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    value += amplitude * noise(p);
    p = rot * p * 2.03 + 13.7;
    amplitude *= 0.5;
  }
  return value;
}

vec3 rotateY(vec3 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec3(c * v.x + s * v.z, v.y, -s * v.x + c * v.z);
}

vec3 rotateZ(vec3 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec3(c * v.x - s * v.y, s * v.x + c * v.y, v.z);
}

vec3 rotateX(vec3 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec3(v.x, c * v.y - s * v.z, s * v.y + c * v.z);
}

vec2 equirectUv(vec3 n) {
  float lon = atan(n.x, n.z);
  float lat = asin(clamp(n.y, -1.0, 1.0));
  return vec2(lon / TAU + 0.5, lat / PI + 0.5);
}

vec2 mercatorUv(vec3 n) {
  float lon = atan(n.x, n.z);
  float lat = asin(clamp(n.y, -1.0, 1.0));
  // Web Mercator's useful latitude limit (the Esri tile pyramid's edge).
  float clamped = clamp(lat, -1.4835, 1.4835);
  float merc = log(tan(PI * 0.25 + clamped * 0.5));
  return vec2(lon / TAU + 0.5, 0.5 + merc / TAU);
}

void main() {
  vec2 res = u_res;
  vec2 screenUv = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
  vec2 uv = screenUv + u_pointer * vec2(0.012, 0.009);
  float t = u_time;

  // Deep space to petrol gradient; pale haze in light mode.
  vec3 darkBg = mix(vec3(0.006, 0.015, 0.024), vec3(0.020, 0.038, 0.055), clamp(uv.y + 0.55, 0.0, 1.0));
  vec3 lightBg = mix(vec3(0.93, 0.96, 0.95), vec3(0.76, 0.85, 0.86), clamp(uv.y + 0.55, 0.0, 1.0));
  vec3 col = mix(darkBg, lightBg, u_light);
  vec3 accent = u_accent;

  // Keep the real-Earth globe comfortably behind UI text. The user-tunable
  // gain dims the planet; an open conversation dims it a little further
  // without adding a heavy panel behind replies.
  float gain = clamp(u_gain, 0.15, 1.0);
  float dim = clamp(u_dim, 0.0, 1.0);
  float earthGain = mix(
    gain * mix(1.0, 0.58, dim),
    mix(0.72, 1.0, gain) * mix(1.0, 0.80, dim),
    u_light
  );
  float glowGain = mix(0.5, 1.0, earthGain);

  // A soft galactic band behind the planet, only in the dark palette.
  float band = exp(-pow(uv.x * 0.44 + uv.y * 0.90 - 0.10, 2.0) * 4.4);
  float dust = fbm(uv * 3.6 + vec2(1.7, 4.2));
  col += vec3(0.065, 0.095, 0.155) * band * (0.30 + 0.70 * dust) * (1.0 - u_light) * 0.62;

  // Two star layers: a dense dim field and a sparse set of brighter stars.
  vec2 sp1 = uv * 92.0 + vec2(t * 0.01, -t * 0.006);
  vec2 cell1 = floor(sp1);
  vec2 f1 = fract(sp1) - 0.5;
  float h1 = hash21(cell1);
  float star1 = smoothstep(0.085, 0.0, length(f1)) * step(0.982, h1);
  float tw1 = 0.55 + 0.45 * sin(t * (0.65 + h1 * 1.8) + h1 * 31.0);
  col += vec3(0.72, 0.86, 1.0) * star1 * tw1 * mix(0.88, 0.12, u_light);

  vec2 sp2 = uv * 43.0 + vec2(11.0, 4.0 - t * 0.008);
  vec2 cell2 = floor(sp2);
  vec2 f2 = fract(sp2) - 0.5;
  float h2 = hash21(cell2);
  float star2 = smoothstep(0.040, 0.0, length(f2)) * step(0.992, h2);
  float tw2 = 0.62 + 0.38 * sin(t * (0.9 + h2 * 2.2) + h2 * 17.0);
  col += vec3(0.98, 0.94, 0.84) * star2 * tw2 * 1.7 * mix(0.9, 0.16, u_light);

  // The globe is the focal point: large in portrait, sized by height in wide
  // viewports and nudged below the clock/tracker stack.
  float aspect = res.x / max(res.y, 1.0);
  float wide = smoothstep(0.9, 1.5, aspect);
  vec2 center = vec2(0.0, mix(-0.172, -0.14, wide));
  float radius = mix(0.435, 0.33, wide) * clamp(u_zoom, 0.6, 1.8);
  vec2 rel = screenUv + u_pointer * vec2(0.016, 0.012) - center;
  float fold = clamp(u_fold, 0.0, 1.0);
  vec2 foldedRel = vec2(rel.x / mix(1.0, 1.55, fold), rel.y / mix(1.0, 0.36, fold));
  vec2 shapeRel = mix(rel, foldedRel, fold);
  float gd = length(shapeRel);

  // Outer atmosphere: a broad atmospheric bloom plus a tighter limb halo.
  vec2 sun2d = normalize(vec2(-0.46, 0.34) + u_pointer * vec2(0.08, 0.04));
  float haloAngle = clamp(dot(rel / max(gd, 1e-4), sun2d) * 0.5 + 0.58, 0.0, 1.0);
  vec3 airColor = mix(vec3(0.26, 0.56, 0.98), accent, 0.38);
  float outerHalo = exp(-max(gd - radius, 0.0) * 7.2);
  float tightHalo = exp(-max(gd - radius, 0.0) * 26.0);
  col += airColor * outerHalo * mix(0.10, 0.78, haloAngle) * mix(1.0, 0.38, u_light) * (1.0 - fold * 0.35) * glowGain;
  col += accent * tightHalo * 0.20 * mix(1.0, 0.45, u_light) * glowGain;

  // Thin orbital arcs around the planet, drawn behind it.
  float ringRot = -0.36;
  float cr = cos(ringRot);
  float sr = sin(ringRot);
  vec2 rp = vec2(cr * shapeRel.x - sr * shapeRel.y, sr * shapeRel.x + cr * shapeRel.y);
  float ellipse = length(vec2(rp.x / 0.74, rp.y / 0.245));
  float ringInner = smoothstep(0.0055, 0.0, abs(ellipse - 0.66));
  float ringOuter = smoothstep(0.0038, 0.0, abs(ellipse - 0.79));
  float ringSweep = 0.28 + 0.30 * sin(atan(rp.y, rp.x) * 2.0 + t * 0.24);
  col += accent * (ringInner * 0.34 + ringOuter * 0.14) * ringSweep * mix(1.0, 0.45, u_light) * (1.0 - fold * 0.75) * glowGain;

  float orbit = t * 0.26;
  vec2 satLocal = vec2(cos(orbit) * 0.74 * 0.66, sin(orbit) * 0.245 * 0.66);
  vec2 satWorld = vec2(cr * satLocal.x + sr * satLocal.y, -sr * satLocal.x + cr * satLocal.y);
  vec2 satFolded = vec2(satWorld.x / mix(1.0, 1.55, fold), satWorld.y / mix(1.0, 0.36, fold));
  float satDist = length(shapeRel - satFolded);
  col += accent * exp(-satDist * 150.0) * 1.05 * (1.0 - fold * 0.8) * glowGain;
  col += vec3(0.94, 1.0, 0.97) * exp(-satDist * 460.0) * mix(0.75, 0.35, u_light) * glowGain;

  // Planet disc.
  if (gd < radius) {
    vec2 q = shapeRel / radius;
    float q2 = dot(q, q);
    float z = sqrt(max(0.0, 1.0 - q2));
    vec3 n = normalize(vec3(q.x, q.y, z));
    vec3 viewDir = vec3(0.0, 0.0, 1.0);
    vec3 sunDir = normalize(vec3(-0.46, 0.34, 0.62) + vec3(u_pointer.x * 0.10, u_pointer.y * 0.06, 0.0));
    float ndl = dot(n, sunDir);
    float dayMix = smoothstep(-0.18, 0.22, ndl);
    float twilight = smoothstep(-0.32, 0.02, ndl) * (1.0 - smoothstep(0.02, 0.34, ndl));
    float lit = smoothstep(-0.12, 0.72, ndl);
    float fresnel = pow(1.0 - clamp(n.z, 0.0, 1.0), 2.8);
    vec3 rim = mix(vec3(0.30, 0.58, 0.98), accent, 0.35);

    vec3 surface;
    if (u_earth > 0.5) {
      // Rotate the texture frame, not the lighting frame: the sphere stays
      // round and the continents drift under a steady sun. Drag adds pitch
      // and yaw; zoom only scales the disc radius above.
      vec3 oriented = rotateY(n, u_spinAngle);
      oriented = rotateZ(oriented, -0.16);
      oriented = rotateX(oriented, clamp(u_pitch, -1.2, 1.2));
      vec2 euv = equirectUv(oriented);
      vec2 cuv = vec2(euv.x + t * 0.00115, euv.y);

      vec3 dayTex = texture2D(u_day, euv).rgb;
      if (u_liveMix > 0.001) {
        vec3 liveTex = texture2D(u_liveTex, mercatorUv(oriented)).rgb;
        dayTex = mix(dayTex, liveTex, u_liveMix);
      }
      // A touch of contrast and life without turning the satellite layer neon.
      float luma = dot(dayTex, vec3(0.299, 0.587, 0.114));
      dayTex = mix(vec3(luma), dayTex, 1.06) * 1.0;

      float ocean = smoothstep(0.18, 0.84, texture2D(u_water, euv).r);
      // The bundled cloud map stores coverage in alpha (its RGB is a flat
      // white palette). Offset the shadow sample toward the sun.
      float cloud = smoothstep(0.02, 0.52, texture2D(u_clouds, cuv).a);
      float cloudShadow = smoothstep(0.05, 0.55, texture2D(u_clouds, cuv + vec2(0.0032, -0.0026)).a);

      vec3 dayLit = dayTex * (0.085 + 1.0 * lit);
      dayLit += dayTex * vec3(0.58, 0.25, 0.07) * twilight * 0.38;
      dayLit *= 1.0 - 0.22 * cloudShadow * (0.35 + 0.65 * lit);

      // Sun glint on open ocean, softened where clouds cover the water.
      vec3 halfVec = normalize(sunDir + viewDir);
      float nh = max(dot(n, halfVec), 0.0);
      float glint = pow(nh, 78.0) * 1.55 + pow(nh, 11.0) * 0.10;
      dayLit += vec3(0.86, 0.95, 1.0) * glint * ocean * (0.25 + 0.75 * dayMix) * (1.0 - cloud * 0.82);

      // The night hemisphere keeps a faint land silhouette and warm city lights.
      float nightMask = 1.0 - smoothstep(-0.22, 0.14, ndl);
      vec3 nightBase = dayTex * vec3(0.018, 0.028, 0.048);
      vec3 nightLights = pow(texture2D(u_night, euv).rgb, vec3(0.85)) * vec3(1.38, 1.08, 0.73) * 1.85;
      vec3 nightLit = nightBase + nightLights * nightMask;
      surface = mix(nightLit, dayLit, dayMix);

      vec3 cloudCol = vec3(0.93, 0.95, 0.98) * (0.045 + 1.02 * smoothstep(-0.12, 0.55, ndl));
      cloudCol = mix(cloudCol, cloudCol * vec3(1.0, 0.68, 0.42), twilight * 0.62);
      surface = mix(surface, cloudCol, clamp(cloud * 0.82, 0.0, 0.92));

      // Light mode reads like a bright desk globe instead of a dark night sky.
      vec3 lightSurface = mix(vec3(luma), dayTex, 0.72) * vec3(0.74, 0.82, 0.84) + vec3(0.16, 0.20, 0.21);
      surface = mix(surface, lightSurface, u_light * 0.42);
    } else {
      // Brief placeholder while the bundled NASA textures decode.
      vec3 placeholder = mix(vec3(0.012, 0.034, 0.054), vec3(0.030, 0.105, 0.145), lit);
      surface = placeholder + rim * fresnel * 0.55;
    }

    float rimSun = clamp(dot(normalize(n.xy + 1e-5), sun2d) * 0.5 + 0.55, 0.0, 1.15);
    surface += rim * fresnel * (0.30 + 0.86 * rimSun) * mix(0.95, 0.55, u_light);
    surface *= earthGain;

    float mask = smoothstep(1.0, 0.992, sqrt(q2));
    col = mix(col, surface, mask);
  }

  // Folded assistant sheet: soft seams/dimming keep text legible over the map.
  float sheetMask = 1.0 - smoothstep(radius * 0.35, radius * 2.6, length(vec2(rel.x / 2.35, rel.y)));
  float seams =
    smoothstep(0.013, 0.0, abs(rel.x + radius * 0.12)) +
    smoothstep(0.013, 0.0, abs(rel.x - radius * 0.16)) +
    smoothstep(0.010, 0.0, abs(rel.y)) * 0.7;
  col += accent * fold * sheetMask * seams * 0.050;
  col *= mix(1.0, 0.78, fold * 0.55);

  // Gentle vignette + dithering grain so dark gradients do not band.
  col *= 1.0 - 0.28 * dot(uv, uv) * (1.0 - 0.35 * u_light);
  float grain = (hash21(gl_FragCoord.xy + fract(t) * 7.0) - 0.5) * 0.020;
  col += grain * mix(1.0, 0.22, u_light);

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

const BUNDLED_ASSETS = [
  ['day', '../textures/earth-day.jpg'],
  ['night', '../textures/earth-night.jpg'],
  ['clouds', '../textures/earth-clouds.png'],
  ['water', '../textures/earth-water.jpg'],
];

const assetUrl = path => new URL(path, import.meta.url).href;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`Unable to load ${url}`));
    image.src = url;
  }).then(async image => {
    try {
      await image.decode?.();
    } catch {
      // `onload` already confirmed the pixels are ready in older engines.
    }
    return image;
  });
}

function pixelTexture(gl, rgba) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array(rgba),
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

const clampByte = value => Math.max(0, Math.min(255, Math.round(value)));

export class OrbitWallpaper extends OrbitElement {
  static properties = {
    accent: { type: String },
    light: { type: Boolean },
    active: { type: Boolean },
    preview: { type: Boolean },
    folded: { attribute: 'folded', type: Boolean },
    reducedMotion: { attribute: 'reduced-motion', type: Boolean },
    brightness: { type: Number },
    dim: { type: Number },
    spin: { type: Boolean },
    yaw: { type: Number },
    pitch: { type: Number },
    zoom: { type: Number },
    interactive: { type: Boolean },
  };

  #canvas = null;
  #gl = null;
  #program = null;
  #buffer = null;
  #uniforms = null;
  #textures = null;
  #anisotropy = null;
  #maxTexture = 0;
  #raf = 0;
  #started = 0;
  #lastFrame = 0;
  #resizeObserver = null;
  #pointer = { x: 0, y: 0 };
  #pointerTarget = { x: 0, y: 0 };
  #foldReady = false;
  #foldTarget = 0;
  #foldValue = 0;
  #foldAnim = null;
  #lastFoldLabel = '';
  #assetsReady = false;
  #assetLoad = null;
  #disposed = false;
  #liveAbort = null;
  #liveLoad = null;
  #liveReady = false;
  #liveBlend = 0;
  #liveBlendTarget = 0;
  #liveRetry = 0;
  #liveFailures = 0;
  #creditEl = null;
  #view = { yaw: 0, pitch: 0, zoom: 1 };
  #propView = { yaw: Number.NaN, pitch: Number.NaN, zoom: Number.NaN };
  #spinAngle = 0.62;
  #planetPointers = new Map();
  #planetDrag = null;
  #planetPinch = null;
  #wheelCommit = 0;
  #tick = now => {
    this.#raf = 0;
    if (!this.active || !this.#gl || document.hidden) return;
    this.#raf = window.requestAnimationFrame(this.#tick);
    this.#draw(now);
  };

  constructor() {
    super();
    this.accent = '#73b9a2';
    this.light = false;
    this.active = true;
    this.preview = false;
    this.folded = false;
    this.reducedMotion = false;
    this.brightness = EARTH_BRIGHTNESS_DEFAULT;
    this.dim = 0;
    this.spin = true;
    this.yaw = 0;
    this.pitch = 0;
    this.zoom = 1;
    this.interactive = false;
  }

  onConnected() {
    this.#disposed = false;
    this.on(document, 'visibilitychange', () => {
      if (document.hidden) this.#stop();
      else {
        this.#sync();
        this.#retryLive();
      }
    });
    this.on(
      window,
      'pointermove',
      event => {
        const rect = this.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        this.#pointerTarget.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        this.#pointerTarget.y = 1 - ((event.clientY - rect.top) / rect.height) * 2;
      },
      { capture: true, passive: true },
    );
    this.on(window, 'pointerdown', event => this.#onPointerDown(event), { capture: true });
    this.on(window, 'pointermove', event => this.#onPointerMove(event), { capture: true });
    this.on(window, 'pointerup', event => this.#onPointerUp(event), { capture: true });
    this.on(window, 'pointercancel', event => this.#onPointerUp(event), { capture: true });
    this.on(window, 'wheel', event => this.#onWheel(event), { capture: true, passive: false });
    this.on(window, 'online', () => this.#retryLive());
    this.onCleanup(() => {
      this.#disposed = true;
      this.#stop();
      this.#liveAbort?.abort();
      this.#liveAbort = null;
      this.#assetLoad = null;
      this.#liveLoad = null;
      if (this.#liveRetry) {
        clearTimeout(this.#liveRetry);
        this.#liveRetry = 0;
      }
      if (this.#wheelCommit) {
        clearTimeout(this.#wheelCommit);
        this.#wheelCommit = 0;
      }
      this.#planetPointers.clear();
      this.#planetDrag = null;
      this.#planetPinch = null;
      this.#resizeObserver?.disconnect();
      this.#resizeObserver = null;
      if (this.#gl) {
        try {
          this.#gl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch {
          // Context teardown is best effort.
        }
      }
      this.#gl = null;
      this.#program = null;
      this.#buffer = null;
      this.#uniforms = null;
      this.#textures = null;
      this.#assetsReady = false;
      this.#liveReady = false;
      this.#liveBlend = 0;
      this.#liveBlendTarget = 0;
      delete this.dataset.wallpaperMode;
      delete this.dataset.credit;
    });
  }

  updated() {
    this.#init();
    this.#syncFold();
    this.#syncViewProps();
    this.#sync();
  }

  #syncViewProps() {
    const yaw = Number(this.yaw);
    const pitch = Number(this.pitch);
    const zoom = Number(this.zoom);
    if (Number.isFinite(yaw) && yaw !== this.#propView.yaw) {
      this.#view.yaw = yaw;
      this.#propView.yaw = yaw;
    }
    if (Number.isFinite(pitch) && pitch !== this.#propView.pitch) {
      this.#view.pitch = pitch;
      this.#propView.pitch = pitch;
    }
    if (Number.isFinite(zoom) && zoom !== this.#propView.zoom) {
      this.#view.zoom = zoom;
      this.#propView.zoom = zoom;
    }
  }

  /* --------------------------------------------------- planet interaction */

  #planetTargetAllowed(event) {
    if (!this.interactive || this.folded) return false;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return false;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return false;
    if (this.preview) return this.contains(target);
    if (!this.active) return false;
    if (!target.closest('.home-screen')) return false;
    if (
      target.closest(
        'button, a, .home-topline, .clock-widget, .home-trackers, .home-widget-slot, .planet-controls, .floating-layer, .orbit-omnibar, .edit-sheet, .app-window',
      )
    ) {
      return false;
    }
    const rect = this.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    // Keep the shell's edge/top/bottom swipe gestures outside the globe drag.
    if (x < 28 || x > rect.width - 28) return false;
    if (y < 56 || y > rect.height - 130) return false;
    return true;
  }

  #onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!this.#planetTargetAllowed(event)) return;
    if (typeof event.pointerId !== 'number') return;
    if (event.cancelable) event.preventDefault();
    this.#planetPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.#planetPointers.size >= 2) {
      const [first, second] = [...this.#planetPointers.values()];
      this.#planetDrag = null;
      this.#planetPinch = {
        distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
        zoom: this.#view.zoom,
        moved: false,
      };
      return;
    }
    this.#planetDrag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      yaw: this.#view.yaw,
      pitch: this.#view.pitch,
      moved: false,
    };
  }

  #onPointerMove(event) {
    const tracked = this.#planetPointers.get(event.pointerId);
    if (!tracked) return;
    tracked.x = event.clientX;
    tracked.y = event.clientY;
    if (this.#planetPinch && this.#planetPointers.size >= 2) {
      const [first, second] = [...this.#planetPointers.values()];
      const distance = Math.max(1, Math.hypot(first.x - second.x, first.y - second.y));
      const ratio = distance / this.#planetPinch.distance;
      const zoom = Math.max(
        EARTH_ZOOM_MIN,
        Math.min(EARTH_ZOOM_MAX, this.#planetPinch.zoom * ratio),
      );
      if (Math.abs(zoom - this.#view.zoom) > 0.0005) {
        this.#view.zoom = zoom;
        this.#planetPinch.moved = true;
        this.#refreshInteractiveFrame();
      }
      if (event.cancelable) event.preventDefault();
      return;
    }
    const drag = this.#planetDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    this.#view.yaw = drag.yaw - dx * 0.006;
    this.#view.pitch = Math.max(
      -EARTH_PITCH_LIMIT,
      Math.min(EARTH_PITCH_LIMIT, drag.pitch - dy * 0.005),
    );
    this.#refreshInteractiveFrame();
    if (event.cancelable) event.preventDefault();
  }

  #onPointerUp(event) {
    if (!this.#planetPointers.has(event.pointerId)) return;
    const pinch = this.#planetPinch;
    const drag = this.#planetDrag;
    this.#planetPointers.delete(event.pointerId);
    if (pinch) {
      this.#planetPinch = null;
      this.#planetDrag = null;
      if (pinch.moved) this.#commitView();
      return;
    }
    if (drag && drag.pointerId === event.pointerId) {
      this.#planetDrag = null;
      if (drag.moved) this.#commitView();
    }
  }

  #onWheel(event) {
    if (!this.interactive || this.folded) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (this.preview) {
      if (!this.contains(target)) return;
    } else {
      if (!this.active || !target.closest('.home-screen')) return;
      if (
        target.closest(
          'input, textarea, select, button, a, .home-topline, .clock-widget, .home-trackers, .home-widget-slot, .planet-controls, .floating-layer, .orbit-omnibar, .edit-sheet, .app-window',
        )
      ) {
        return;
      }
    }
    if (!event.deltaY) return;
    const factor = event.deltaY < 0 ? 1.06 : 1 / 1.06;
    const zoom = Math.max(
      EARTH_ZOOM_MIN,
      Math.min(EARTH_ZOOM_MAX, this.#view.zoom * factor),
    );
    if (Math.abs(zoom - this.#view.zoom) < 0.0005) return;
    if (event.cancelable) event.preventDefault();
    this.#view.zoom = zoom;
    this.#refreshInteractiveFrame();
    if (this.#wheelCommit) clearTimeout(this.#wheelCommit);
    this.#wheelCommit = window.setTimeout(() => {
      this.#wheelCommit = 0;
      this.#commitView();
    }, 180);
  }

  #refreshInteractiveFrame() {
    if (!this.#gl) return;
    if (this.reducedMotion || !this.#raf) this.#draw(performance.now());
  }

  #commitView() {
    const view = normalizeEarthView(this.#view);
    this.#view = { ...view };
    this.dispatchEvent(
      new CustomEvent('orbit-planet-view', {
        detail: { ...view },
        bubbles: true,
        composed: true,
      }),
    );
  }

  #syncFold() {
    const target = this.folded ? 1 : 0;
    this.dataset.foldState = target ? 'folded' : 'globe';
    if (!this.#foldReady) {
      this.#foldReady = true;
      this.#foldTarget = target;
      this.#foldValue = target;
      this.#foldAnim = null;
      this.#writeFoldLabel();
      return;
    }
    if (this.#foldTarget === target) {
      if (this.reducedMotion && this.#foldValue !== target) {
        this.#foldValue = target;
        this.#foldAnim = null;
        this.#writeFoldLabel();
      }
      return;
    }
    this.#foldTarget = target;
    if (this.reducedMotion) {
      this.#foldValue = target;
      this.#foldAnim = null;
    } else {
      this.#foldAnim = {
        from: this.#foldValue,
        to: target,
        start: performance.now(),
        duration: 760,
      };
    }
  }

  #writeFoldLabel() {
    const label = this.#foldValue.toFixed(2);
    if (label === this.#lastFoldLabel) return;
    this.#lastFoldLabel = label;
    this.dataset.fold = label;
  }

  render() {
    return html`
      <canvas
        class="wallpaper-canvas"
        aria-hidden="true"
        ${ref(element => {
          this.#canvas = element || null;
        })}
      ></canvas>
      <span
        class="wallpaper-credit"
        aria-hidden="true"
        ${ref(element => {
          this.#creditEl = element || null;
        })}
      ></span>
    `;
  }

  /* ------------------------------------------------------------- shader core */

  #accentVec() {
    let raw = String(this.accent || '#73b9a2').trim();
    if (raw.startsWith('#')) {
      raw = raw.slice(1);
      if (raw.length === 3) raw = raw.split('').map(ch => ch + ch).join('');
      if (raw.length === 6) {
        const value = Number.parseInt(raw, 16);
        if (Number.isFinite(value)) {
          return [
            clampByte((value >> 16) & 255) / 255,
            clampByte((value >> 8) & 255) / 255,
            clampByte(value & 255) / 255,
          ];
        }
      }
    }
    const rgb = raw.match(/[\d.]+/g);
    if (rgb && rgb.length >= 3) {
      return [Number(rgb[0]) / 255, Number(rgb[1]) / 255, Number(rgb[2]) / 255];
    }
    return [0.451, 0.725, 0.635];
  }

  #compile(gl, type, source) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('Unable to create shader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(log || 'Shader compile failed');
    }
    return shader;
  }

  #init() {
    if (this.#gl || !this.#canvas || this.dataset.wallpaperMode) return;
    const options = { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' };
    let gl = null;
    try {
      gl = this.#canvas.getContext('webgl', options) || this.#canvas.getContext('experimental-webgl', options);
    } catch {
      gl = null;
    }
    if (!gl) {
      this.#fallback();
      return;
    }
    try {
      const vertex = this.#compile(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
      const fragment = this.#compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
      const program = gl.createProgram();
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program);
        gl.deleteProgram(program);
        throw new Error(log || 'Program link failed');
      }

      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, 'a_position');
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

      this.#gl = gl;
      this.#program = program;
      this.#buffer = buffer;
      this.#uniforms = {
        res: gl.getUniformLocation(program, 'u_res'),
        time: gl.getUniformLocation(program, 'u_time'),
        accent: gl.getUniformLocation(program, 'u_accent'),
        pointer: gl.getUniformLocation(program, 'u_pointer'),
        light: gl.getUniformLocation(program, 'u_light'),
        fold: gl.getUniformLocation(program, 'u_fold'),
        earth: gl.getUniformLocation(program, 'u_earth'),
        liveMix: gl.getUniformLocation(program, 'u_liveMix'),
        gain: gl.getUniformLocation(program, 'u_gain'),
        dim: gl.getUniformLocation(program, 'u_dim'),
        spinAngle: gl.getUniformLocation(program, 'u_spinAngle'),
        pitch: gl.getUniformLocation(program, 'u_pitch'),
        zoom: gl.getUniformLocation(program, 'u_zoom'),
        day: gl.getUniformLocation(program, 'u_day'),
        night: gl.getUniformLocation(program, 'u_night'),
        clouds: gl.getUniformLocation(program, 'u_clouds'),
        water: gl.getUniformLocation(program, 'u_water'),
        liveTex: gl.getUniformLocation(program, 'u_liveTex'),
      };
      gl.useProgram(program);
      gl.uniform1i(this.#uniforms.day, 0);
      gl.uniform1i(this.#uniforms.night, 1);
      gl.uniform1i(this.#uniforms.clouds, 2);
      gl.uniform1i(this.#uniforms.water, 3);
      gl.uniform1i(this.#uniforms.liveTex, 4);

      this.#maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
      const aniso =
        gl.getExtension('EXT_texture_filter_anisotropic') ||
        gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic') ||
        gl.getExtension('MOZ_EXT_texture_filter_anisotropic');
      this.#anisotropy = aniso
        ? { pname: aniso.TEXTURE_MAX_ANISOTROPY_EXT, max: gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) }
        : null;

      this.#textures = {
        day: pixelTexture(gl, [8, 17, 27, 255]),
        night: pixelTexture(gl, [0, 0, 0, 255]),
        clouds: pixelTexture(gl, [0, 0, 0, 0]),
        water: pixelTexture(gl, [0, 0, 0, 255]),
        live: pixelTexture(gl, [0, 0, 0, 255]),
      };

      this.dataset.wallpaperMode = 'webgl';
      this.dataset.live = 'bundled';
      this.#canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        this.#stop();
      });

      this.#resize();
      this.#resizeObserver = new ResizeObserver(() => {
        this.#resize();
        if (this.active && !this.#raf) this.#draw(performance.now());
      });
      this.#resizeObserver.observe(this);
      this.#loadAssets();
    } catch {
      this.#fallback();
    }
  }

  #fallback() {
    this.dataset.wallpaperMode = 'css';
    if (this.#canvas) this.#canvas.hidden = true;
  }

  async #loadAssets() {
    if (this.#assetLoad) return this.#assetLoad;
    const gl = this.#gl;
    if (!gl) return null;
    const load = (async () => {
      const results = await Promise.all(
        BUNDLED_ASSETS.map(async ([key, path]) => {
          try {
            return { key, image: await loadImage(assetUrl(path)) };
          } catch (error) {
            return { key, error };
          }
        }),
      );
      if (this.#disposed || this.#gl !== gl) return;
      let dayReady = false;
      for (const { key, image } of results) {
        if (!image) continue;
        this.#uploadImage(this.#textures?.[key], image, {
          repeatS: true,
          clampT: true,
          mipmap: true,
          anisotropy: key === 'day' ? 4 : 2,
        });
        if (key === 'day') dayReady = true;
      }
      if (!dayReady) {
        this.#fallback();
        return;
      }
      this.#assetsReady = true;
      this.#syncCredit();
      this.#sync();
      // The settings preview stays on the bundled globe so opening it never
      // fetches another tile pyramid.
      if (!this.preview) this.#loadLiveTiles();
    })();
    this.#assetLoad = load;
    return load;
  }

  #uploadImage(texture, source, { repeatS = true, clampT = true, mipmap = true, anisotropy = 1 } = {}) {
    const gl = this.#gl;
    if (!gl || !texture) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } finally {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, repeatS ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, clampT ? gl.CLAMP_TO_EDGE : gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (mipmap) gl.generateMipmap(gl.TEXTURE_2D);
    if (mipmap && this.#anisotropy && anisotropy > 1) {
      gl.texParameterf(
        gl.TEXTURE_2D,
        this.#anisotropy.pname,
        Math.min(anisotropy, this.#anisotropy.max),
      );
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  #syncCredit() {
    if (!this.#assetsReady) {
      delete this.dataset.credit;
      if (this.#creditEl) this.#creditEl.textContent = '';
      return;
    }
    if (this.#liveReady && !this.preview) {
      this.dataset.credit = ESRI_IMAGERY_CREDIT;
      if (this.#creditEl) this.#creditEl.textContent = ESRI_IMAGERY_ATTRIBUTION;
      return;
    }
    this.dataset.credit = 'NASA Blue Marble · Black Marble';
    if (this.#creditEl) this.#creditEl.textContent = '';
  }

  #loadLiveTiles() {
    if (this.preview || this.#disposed || this.#liveReady || this.#liveLoad || !this.#gl) return;
    if (typeof fetch !== 'function') {
      this.dataset.live = 'fallback';
      this.#syncCredit();
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.dataset.live = 'fallback';
      this.#syncCredit();
      return;
    }
    const gl = this.#gl;
    const controller = new AbortController();
    this.#liveAbort = controller;
    const load = (async () => {
      this.dataset.live = 'loading';
      const zooms = this.#maxTexture >= 2048 ? [2, 3] : [2];
      let shown = false;
      for (const zoom of zooms) {
        if (controller.signal.aborted) break;
        try {
          const mosaic = await loadEarthMosaic({ zoom, signal: controller.signal });
          if (this.#disposed || this.#gl !== gl || controller.signal.aborted) return;
          this.#uploadImage(this.#textures?.live, mosaic, {
            repeatS: true,
            clampT: true,
            mipmap: true,
            anisotropy: 4,
          });
          this.#liveReady = true;
          this.#liveBlendTarget = 1;
          this.#liveFailures = 0;
          if (this.reducedMotion) this.#liveBlend = 1;
          this.dataset.live = `esri-z${zoom}`;
          this.#syncCredit();
          this.#sync();
          shown = true;
        } catch (error) {
          if (error?.name === 'AbortError' && (this.#disposed || controller.signal.aborted)) return;
          if (!shown) break;
        }
      }
      if (!shown) {
        this.dataset.live = 'fallback';
        this.#scheduleLiveRetry();
      }
    })();
    this.#liveLoad = load;
    load.finally(() => {
      if (this.#liveLoad === load) this.#liveLoad = null;
      if (this.#liveAbort === controller) this.#liveAbort = null;
    });
  }

  #scheduleLiveRetry() {
    if (this.#liveRetry || this.#disposed) return;
    const delay = Math.min(20_000 * 2 ** Math.min(this.#liveFailures, 4), 300_000);
    this.#liveFailures += 1;
    this.#liveRetry = setTimeout(() => {
      this.#liveRetry = 0;
      if (this.#disposed || this.#liveReady) return;
      this.#loadLiveTiles();
    }, delay);
  }

  #retryLive() {
    if (this.preview || this.#disposed || this.#liveReady) return;
    this.#liveFailures = 0;
    if (this.#liveRetry) {
      clearTimeout(this.#liveRetry);
      this.#liveRetry = 0;
    }
    if (!this.#liveLoad) this.#loadLiveTiles();
  }

  #resize() {
    const canvas = this.#canvas;
    if (!canvas) return;
    const rect = this.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    let dpr = Math.min(window.devicePixelRatio || 1, this.preview ? 1.35 : 1.75);
    const maxPixels = this.preview ? 260_000 : 2_300_000;
    const pixels = rect.width * rect.height * dpr * dpr;
    if (pixels > maxPixels) dpr *= Math.sqrt(maxPixels / pixels);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      if (this.#gl) this.#gl.viewport(0, 0, width, height);
      this.dataset.wallpaperSize = `${width}x${height}`;
    }
  }

  #draw(now) {
    const gl = this.#gl;
    const canvas = this.#canvas;
    const uniforms = this.#uniforms;
    if (!gl || !canvas || !uniforms) return;
    if (!canvas.width || !canvas.height) this.#resize();
    const stamp = typeof now === 'number' ? now : performance.now();
    const dt = this.#lastFrame ? Math.min(0.1, Math.max(0, (stamp - this.#lastFrame) / 1000)) : 0.016;
    this.#lastFrame = stamp;
    if (!this.reducedMotion && this.spin) {
      this.#spinAngle += dt * 0.018;
      if (this.#spinAngle > Math.PI * 2) this.#spinAngle -= Math.PI * 2;
    }
    if (this.#foldAnim) {
      const anim = this.#foldAnim;
      const progress = Math.min(1, Math.max(0, (stamp - anim.start) / anim.duration));
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
      this.#foldValue = anim.from + (anim.to - anim.from) * eased;
      if (progress >= 1) {
        this.#foldValue = anim.to;
        this.#foldAnim = null;
      }
    }
    const fold = this.reducedMotion ? (this.folded ? 1 : 0) : this.#foldValue;
    if (fold !== this.#foldValue) this.#foldValue = fold;
    this.#writeFoldLabel();
    if (this.reducedMotion) {
      this.#liveBlend = this.#liveBlendTarget;
    } else if (this.#liveBlend < this.#liveBlendTarget) {
      this.#liveBlend = Math.min(this.#liveBlendTarget, this.#liveBlend + dt * 0.95);
    }
    const time = this.reducedMotion ? 8.0 : Math.max(0, (stamp - this.#started) / 1000);
    const target = this.reducedMotion ? { x: 0, y: 0 } : this.#pointerTarget;
    const ease = this.reducedMotion ? 1 : Math.min(1, dt * 3.6 || 0.06);
    this.#pointer.x += (target.x - this.#pointer.x) * ease;
    this.#pointer.y += (target.y - this.#pointer.y) * ease;
    const [r, g, b] = this.#accentVec();

    gl.useProgram(this.#program);
    gl.uniform2f(uniforms.res, canvas.width, canvas.height);
    gl.uniform1f(uniforms.time, time);
    gl.uniform3f(uniforms.accent, r, g, b);
    gl.uniform2f(uniforms.pointer, this.#pointer.x, this.#pointer.y);
    gl.uniform1f(uniforms.light, this.light ? 1 : 0);
    gl.uniform1f(uniforms.fold, fold);
    gl.uniform1f(uniforms.earth, this.#assetsReady ? 1 : 0);
    gl.uniform1f(uniforms.liveMix, this.#liveBlend);
    gl.uniform1f(uniforms.gain, earthBrightnessGain(this.brightness));
    gl.uniform1f(uniforms.dim, Math.max(0, Math.min(1, Number(this.dim) || 0)));
    gl.uniform1f(uniforms.spinAngle, this.#spinAngle + this.#view.yaw);
    gl.uniform1f(uniforms.pitch, this.#view.pitch);
    gl.uniform1f(uniforms.zoom, this.#view.zoom);

    if (this.#textures) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures.day);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures.night);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures.clouds);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures.water);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures.live);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  #stop() {
    if (this.#raf) window.cancelAnimationFrame(this.#raf);
    this.#raf = 0;
  }

  #start() {
    if (!this.#gl || this.#raf || !this.active || document.hidden) return;
    this.#started = performance.now();
    this.#lastFrame = 0;
    if (this.reducedMotion) {
      this.#draw(performance.now());
      return;
    }
    this.#raf = window.requestAnimationFrame(this.#tick);
  }

  #sync() {
    if (!this.#gl) return;
    this.#resize();
    if (!this.active) {
      this.#stop();
      return;
    }
    this.#start();
  }
}

define('orbit-wallpaper', OrbitWallpaper);
