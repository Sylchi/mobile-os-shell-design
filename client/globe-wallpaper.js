import { OrbitElement, define, html, ref } from './lib/element.js';

/*
 * Procedural home wallpaper.
 *
 * The old raster wallpaper is replaced by a small WebGL canvas whose fragment
 * shader draws a slowly turning globe, atmosphere rim, orbital rings and
 * pointer parallax. It follows the shell accent, switches to a light palette
 * with the theme, freezes on reduce-motion and falls back to a CSS radial
 * glow when WebGL is unavailable.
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

void main() {
  vec2 res = u_res;
  vec2 uv = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
  vec2 p = uv + u_pointer * vec2(0.020, 0.015);
  float t = u_time;

  // Deep space to petrol gradient; pale haze in light mode.
  vec3 darkBg = mix(vec3(0.010, 0.023, 0.030), vec3(0.022, 0.050, 0.061), clamp(uv.y + 0.55, 0.0, 1.0));
  vec3 lightBg = mix(vec3(0.92, 0.95, 0.94), vec3(0.76, 0.84, 0.85), clamp(uv.y + 0.55, 0.0, 1.0));
  vec3 col = mix(darkBg, lightBg, u_light);
  vec3 accent = u_accent;

  // Wide screens pull the globe in between the clock and the dock; narrow
  // portrait screens keep the larger centered globe.
  float aspect = res.x / max(res.y, 1.0);
  float wide = smoothstep(0.9, 1.5, aspect);
  vec2 center = vec2(0.0, mix(-0.02, -0.083, wide));
  float radius = mix(0.355, 0.292, wide);
  vec2 rel = p - center;
  float fold = clamp(u_fold, 0.0, 1.0);
  // Folded flat: squash the sphere into a wide sheet while keeping the same
  // surface shading, so the globe visibly flattens instead of cross-fading.
  vec2 foldedRel = vec2(rel.x / mix(1.0, 1.55, fold), rel.y / mix(1.0, 0.36, fold));
  vec2 shapeRel = mix(rel, foldedRel, fold);
  float gd = length(shapeRel);

  // Soft accent halo spilling out behind the globe.
  float halo = exp(-max(gd - radius, 0.0) * 5.6);
  col += accent * halo * mix(0.22, 0.12, u_light);

  // Sparse twinkling stars, mostly invisible in light mode.
  vec2 starUv = uv * 78.0;
  vec2 starCell = floor(starUv);
  vec2 starF = fract(starUv) - 0.5;
  float starHash = hash21(starCell);
  float star = smoothstep(0.085, 0.0, length(starF)) * step(0.986, starHash);
  float twinkle = 0.55 + 0.45 * sin(t * (0.65 + starHash * 1.8) + starHash * 31.0);
  col += vec3(0.72, 0.92, 0.95) * star * twinkle * mix(0.85, 0.12, u_light) * mix(1.0, 0.45, fold);

  // Tilted elliptical orbit rings + a satellite riding the outer ring.
  float ringRot = -0.34;
  float cr = cos(ringRot);
  float sr = sin(ringRot);
  vec2 rp = vec2(cr * shapeRel.x - sr * shapeRel.y, sr * shapeRel.x + cr * shapeRel.y);
  float ellipse = length(vec2(rp.x / 1.56, rp.y / 0.45));
  float ringInner = smoothstep(0.010, 0.0, abs(ellipse - 0.68));
  float ringOuter = smoothstep(0.007, 0.0, abs(ellipse - 0.82));
  float ringSweep = 0.36 + 0.34 * sin(atan(rp.y, rp.x) * 2.0 + t * 0.32);
  col += accent * (ringInner * 0.42 + ringOuter * 0.17) * ringSweep * mix(1.0, 0.5, u_light);

  float orbit = t * 0.30;
  vec2 satLocal = vec2(cos(orbit) * 1.56 * 0.68, sin(orbit) * 0.45 * 0.68);
  vec2 satWorld = vec2(cr * satLocal.x + sr * satLocal.y, -sr * satLocal.x + cr * satLocal.y);
  vec2 satFolded = vec2(satWorld.x / mix(1.0, 1.55, fold), satWorld.y / mix(1.0, 0.36, fold));
  float satDist = length(shapeRel - satFolded);
  col += accent * exp(-satDist * 130.0) * 1.4;
  col += vec3(0.9, 1.0, 0.96) * exp(-satDist * 420.0) * 0.9;

  // The globe itself: procedural continents, clouds, soft grid and limb glow.
  if (gd < radius * 1.35) {
    if (gd < radius) {
      vec2 q = shapeRel / radius;
      float q2 = dot(q, q);
      float z = sqrt(max(0.0, 1.0 - q2));
      vec3 n = vec3(q.x, q.y, z);

      float spin = t * 0.055;
      float cs = cos(spin);
      float sn = sin(spin);
      vec3 spun = vec3(cs * n.x + sn * n.z, n.y, -sn * n.x + cs * n.z);
      float lon = atan(spun.x, spun.z);
      float lat = asin(clamp(spun.y, -1.0, 1.0));
      vec2 sphereUv = vec2(lon * 0.86, lat * 1.24);

      float landMass = fbm(sphereUv * 1.85 + vec2(0.0, 3.1));
      float detail = fbm(sphereUv * 4.15 + 11.3);
      float land = smoothstep(0.48, 0.57, landMass * 0.72 + detail * 0.34);
      float clouds = smoothstep(0.56, 0.78, fbm(sphereUv * 2.6 + vec2(t * 0.018, 0.0) + 6.0));

      vec3 lightDir = normalize(vec3(-0.42 + u_pointer.x * 0.25, 0.46 + u_pointer.y * 0.2, 0.78));
      float diff = clamp(dot(n, lightDir), 0.0, 1.0);
      float fresnel = pow(1.0 - clamp(n.z, 0.0, 1.0), 2.6);

      vec3 ocean = mix(vec3(0.014, 0.065, 0.092), vec3(0.036, 0.185, 0.215), diff);
      vec3 terrain = mix(vec3(0.055, 0.175, 0.155), vec3(0.155, 0.355, 0.305), diff);
      vec3 surface = mix(ocean, terrain, land);
      surface += accent * (0.09 + 0.20 * land) * (0.25 + diff);
      surface = mix(surface, vec3(0.72, 0.88, 0.86), clouds * 0.32 * (0.3 + diff));

      float latLine = smoothstep(0.972, 1.0, abs(sin(lat * 6.0)));
      float lonLine = smoothstep(0.972, 1.0, abs(sin(lon * 6.0)));
      surface += accent * max(latLine, lonLine) * 0.085 * (0.4 + fresnel);

      surface *= 0.30 + 0.86 * diff;
      surface += accent * fresnel * 0.92;
      surface += vec3(0.55, 0.80, 0.86) * pow(1.0 - z, 4.0) * 0.20;

      vec3 reflected = reflect(-lightDir, n);
      float spec = pow(clamp(reflected.z, 0.0, 1.0), 26.0);
      surface += vec3(0.80, 0.95, 0.92) * spec * 0.34;

      surface = mix(surface, surface * 1.10 + vec3(0.018, 0.026, 0.028), u_light);
      float flatGrid = max(
        smoothstep(0.984, 1.0, abs(sin(shapeRel.x * 28.0))),
        smoothstep(0.984, 1.0, abs(sin(shapeRel.y * 52.0)))
      ) * fold;
      surface += accent * flatGrid * 0.085;
      float mask = smoothstep(1.0, 0.992, sqrt(q2));
      col = mix(col, surface, mask);
    }
    float rim = exp(-abs(gd - radius) * 55.0);
    col += accent * rim * 0.55 * mix(1.0, 0.42, u_light);
  }

  // Sheet fold creases: a couple of soft seams and a slight dimming keep the
  // flattened wallpaper legible behind the assistant window content.
  float sheetMask = 1.0 - smoothstep(radius * 0.35, radius * 2.4, length(vec2(rel.x / 2.25, rel.y)));
  float seams =
    smoothstep(0.013, 0.0, abs(rel.x + radius * 0.12)) +
    smoothstep(0.013, 0.0, abs(rel.x - radius * 0.16)) +
    smoothstep(0.010, 0.0, abs(rel.y)) * 0.7;
  col += accent * fold * sheetMask * seams * 0.055;
  col *= mix(1.0, 0.84, fold * 0.5);

  // Gentle vignette + dithering grain so dark gradients do not band.
  col *= 1.0 - 0.26 * dot(uv, uv) * (1.0 - 0.35 * u_light);
  float grain = (hash21(gl_FragCoord.xy + fract(t) * 7.0) - 0.5) * 0.020;
  col += grain * mix(1.0, 0.22, u_light);

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

const clampByte = value => Math.max(0, Math.min(255, Math.round(value)));

export class OrbitWallpaper extends OrbitElement {
  static properties = {
    accent: { type: String },
    light: { type: Boolean },
    active: { type: Boolean },
    preview: { type: Boolean },
    folded: { attribute: 'folded', type: Boolean },
    reducedMotion: { attribute: 'reduced-motion', type: Boolean },
  };

  #canvas = null;
  #gl = null;
  #program = null;
  #buffer = null;
  #uniforms = null;
  #raf = 0;
  #started = 0;
  #resizeObserver = null;
  #pointer = { x: 0, y: 0 };
  #pointerTarget = { x: 0, y: 0 };
  #foldReady = false;
  #foldTarget = 0;
  #foldValue = 0;
  #foldAnim = null;
  #lastFoldLabel = '';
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
  }

  onConnected() {
    this.on(document, 'visibilitychange', () => {
      if (document.hidden) this.#stop();
      else this.#sync();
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
    this.onCleanup(() => {
      this.#stop();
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
    });
  }

  updated() {
    this.#init();
    this.#syncFold();
    this.#sync();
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
      };
      this.dataset.wallpaperMode = 'webgl';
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
    } catch {
      this.#fallback();
    }
  }

  #fallback() {
    this.dataset.wallpaperMode = 'css';
    if (this.#canvas) this.#canvas.hidden = true;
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
    const time = this.reducedMotion ? 8.0 : Math.max(0, (stamp - this.#started) / 1000);
    const target = this.reducedMotion ? { x: 0, y: 0 } : this.#pointerTarget;
    const ease = this.reducedMotion ? 1 : 0.06;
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
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  #stop() {
    if (this.#raf) window.cancelAnimationFrame(this.#raf);
    this.#raf = 0;
  }

  #start() {
    if (!this.#gl || this.#raf || !this.active || document.hidden) return;
    if (this.reducedMotion) {
      this.#draw(performance.now());
      return;
    }
    this.#started = performance.now();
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
