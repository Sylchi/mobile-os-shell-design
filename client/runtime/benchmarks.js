/* Lightweight, self-contained performance probes for the Runtime app.
 *
 * These are deliberately small workloads that finish in a few hundred
 * milliseconds. Scores are relative to a generic desktop reference, not a
 * hardware specification, and they are only meant to flag big differences
 * between browsers and devices.
 */

const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const logScore = (value, reference) => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return clamp(Math.round((100 * Math.log10(value + 1)) / Math.log10(reference)), 1, 100);
};

const best = values => Math.min(...values.filter(value => Number.isFinite(value)));

/* ---------------------------------------------------------------------- CPU */

function cpuWork(iterations) {
  let value = 0.0001;
  for (let index = 0; index < iterations; index += 1) {
    value = Math.sqrt(value + index * 1e-9);
    if (value > 1e6) value = 0.0001;
  }
  return value;
}

export async function benchmarkCpu() {
  cpuWork(200_000); // warm the JIT
  let iterations = 1_000_000;
  let elapsed = 0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const started = performance.now();
    cpuWork(iterations);
    elapsed = performance.now() - started;
    if (elapsed >= 90 || iterations >= 64_000_000) break;
    iterations *= 2;
  }
  const samples = [];
  let checksum = 0;
  for (let sample = 0; sample < 3; sample += 1) {
    const started = performance.now();
    checksum += cpuWork(iterations);
    samples.push(performance.now() - started);
    await nextFrame();
  }
  const seconds = best(samples) / 1000;
  const mops = iterations / seconds / 1_000_000;
  return {
    value: mops,
    unit: 'Mops/s',
    score: logScore(mops, 400),
    detail: `${(iterations / 1_000_000).toFixed(0)}M sqrt loop`,
    ms: Math.round(best(samples)),
    checksum: Math.round(checksum % 1000),
  };
}

/* ------------------------------------------------------------------- memory */

export async function benchmarkMemory() {
  const chunk = 512 * 1024; // 512K float64 values = 4 MB
  const rounds = 8;
  const bytes = chunk * Float64Array.BYTES_PER_ELEMENT;
  let elapsed = 0;
  let checksum = 0;
  for (let round = 0; round < rounds; round += 1) {
    const started = performance.now();
    const buffer = new Float64Array(chunk);
    const seed = round + 1;
    for (let index = 0; index < chunk; index += 1) buffer[index] = index * seed + 0.5;
    for (let index = 0; index < chunk; index += 1) checksum += buffer[index];
    elapsed += performance.now() - started;
    // Yield outside the timed section so animation frames do not skew MB/s.
    await nextFrame();
  }
  const seconds = elapsed / 1000;
  const megabytes = (bytes * rounds * 2) / 1_048_576; // write + read
  const throughput = megabytes / seconds;
  return {
    value: throughput,
    unit: 'MB/s',
    score: logScore(throughput, 50_000),
    detail: `${rounds} × ${(bytes / 1_048_576).toFixed(0)} MB buffers`,
    ms: Math.round(seconds * 1000),
    checksum: Math.round(checksum % 1000),
  };
}

/* ---------------------------------------------------------------------- GPU */

function createGpuProbe(size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const gl =
    canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' }) ||
    canvas.getContext('webgl', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl) return null;

  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  };

  const vertex = compile(
    gl.VERTEX_SHADER,
    'attribute vec2 position; void main() { gl_Position = vec4(position, 0.0, 1.0); }',
  );
  const fragment = compile(
    gl.FRAGMENT_SHADER,
    'precision mediump float; uniform vec4 tint; void main() { gl_FragColor = tint; }',
  );
  if (!vertex || !fragment) return null;

  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const tint = gl.getUniformLocation(program, 'tint');

  return {
    gl,
    draw(tintValue) {
      gl.viewport(0, 0, size, size);
      gl.uniform4f(tint, tintValue, 0.35, 0.55, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    finish() {
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    },
    dispose() {
      try {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // Disposable context.
      }
    },
  };
}

export async function benchmarkGpu() {
  const size = 512;
  const probe = createGpuProbe(size);
  if (!probe) return null;

  // Warm up compile/driver paths before timing full-screen fill.
  for (let index = 0; index < 8; index += 1) probe.draw(index / 8);
  probe.finish();
  await nextFrame();

  const draws = 1200;
  const started = performance.now();
  for (let index = 0; index < draws; index += 1) probe.draw((index % 16) / 16);
  probe.finish();
  const seconds = (performance.now() - started) / 1000;
  probe.dispose();

  const megapixels = (size * size * draws) / 1_000_000;
  const fillRate = megapixels / seconds;
  return {
    value: fillRate,
    unit: 'Mpx/s',
    score: logScore(fillRate, 120_000),
    detail: `${draws} × ${size}² full-screen quads`,
    ms: Math.round(seconds * 1000),
  };
}

/* --------------------------------------------------------------------- disk */

function openBenchmarkDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open('orbit-runtime-benchmark', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('payloads')) db.createObjectStore('payloads');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
  });
}

function idbWrite(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('payloads', 'readwrite');
    tx.objectStore('payloads').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Write failed'));
    tx.onabort = () => reject(tx.error || new Error('Write aborted'));
  });
}

function idbRead(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('payloads', 'readonly');
    const request = tx.objectStore('payloads').get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Read failed'));
  });
}

function closeAndDelete(db) {
  try {
    db?.close();
  } catch {
    // Ignore cleanup errors.
  }
  return new Promise(resolve => {
    try {
      const request = indexedDB.deleteDatabase('orbit-runtime-benchmark');
      const done = () => resolve();
      request.onsuccess = done;
      request.onerror = done;
      request.onblocked = done;
      // Never let cleanup block the next run indefinitely.
      window.setTimeout(done, 1500);
    } catch {
      resolve();
    }
  });
}

export async function benchmarkDisk() {
  let db = null;
  const bytes = 4 * 1_048_576;
  try {
    db = await openBenchmarkDb();
    const payload = new Uint8Array(bytes);
    for (let index = 0; index < payload.length; index += 4096) payload[index] = index & 0xff;

    const writeStart = performance.now();
    await idbWrite(db, 'sample', payload);
    const writeSeconds = (performance.now() - writeStart) / 1000;

    const readStart = performance.now();
    const restored = await idbRead(db, 'sample');
    const readSeconds = (performance.now() - readStart) / 1000;
    const readBytes = restored?.byteLength ?? 0;

    await idbWrite(db, 'sample', null);
    await closeAndDelete(db);

    const writeThroughput = bytes / 1_048_576 / writeSeconds;
    const readThroughput = readBytes / 1_048_576 / readSeconds;
    const throughput = Math.sqrt(Math.max(writeThroughput, 0.01) * Math.max(readThroughput, 0.01));
    return {
      value: throughput,
      unit: 'MB/s',
      score: logScore(throughput, 4_000),
      detail: `IndexedDB · write ${writeThroughput.toFixed(1)} · read ${readThroughput.toFixed(1)} MB/s`,
      ms: Math.round((writeSeconds + readSeconds) * 1000),
    };
  } catch {
    await closeAndDelete(db);
    return null;
  }
}

/* ------------------------------------------------------------------ network */

export async function benchmarkNetwork() {
  const samples = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const started = performance.now();
    try {
      const response = await fetch(`/manifest.webmanifest?runtime-probe=${Date.now()}-${attempt}`, {
        cache: 'no-store',
      });
      await response.arrayBuffer();
      samples.push(performance.now() - started);
    } catch {
      // A single failed probe makes the result unreliable.
    }
  }
  if (samples.length < 2) return null;
  const median = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
  return {
    value: median,
    unit: 'ms',
    score: clamp(Math.round(100 - median * 1.5), 1, 100),
    detail: 'Local route round trip · median of ' + samples.length,
    ms: Math.round(median),
  };
}

/* ------------------------------------------------------------------- runner */

export const benchmarkDefinitions = [
  { id: 'cpu', label: 'CPU', icon: 'cpu', run: benchmarkCpu, blurb: 'Arithmetic, square roots and branches' },
  { id: 'memory', label: 'Memory', icon: 'memory', run: benchmarkMemory, blurb: 'Allocate, fill and read typed arrays' },
  { id: 'gpu', label: 'GPU', icon: 'gpu', run: benchmarkGpu, blurb: 'WebGL full-screen fill rate' },
  { id: 'disk', label: 'Disk', icon: 'disk', run: benchmarkDisk, blurb: 'IndexedDB write and read throughput' },
  { id: 'network', label: 'Local route', icon: 'network', run: benchmarkNetwork, blurb: 'Local HTTP route latency' },
];

export async function runBenchmarks(onProgress, signal, onResult) {
  const results = {};
  for (const definition of benchmarkDefinitions) {
    if (signal?.aborted) break;
    onProgress?.(definition.label);
    try {
      const result = await definition.run();
      results[definition.id] = result
        ? { ...result, id: definition.id, label: definition.label, blurb: definition.blurb }
        : { id: definition.id, label: definition.label, blurb: definition.blurb, unsupported: true };
    } catch {
      results[definition.id] = { id: definition.id, label: definition.label, blurb: definition.blurb, unsupported: true };
    }
    onResult?.(results[definition.id]);
    await nextFrame();
  }
  onProgress?.(null);
  return results;
}

export function overallScore(results) {
  const scores = Object.values(results)
    // The network probe only measures the local HTTP route, so it would
    // overstate device performance in the headline score.
    .filter(result => result?.id !== 'network')
    .map(result => result?.score)
    .filter(score => Number.isFinite(score) && score > 0);
  if (!scores.length) return null;
  return Math.round(scores.reduce((total, score) => total + score, 0) / scores.length);
}
