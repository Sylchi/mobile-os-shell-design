/**
 * Live Earth imagery tiles for the globe wallpaper.
 *
 * God's Eye View's keyless base layer is Esri World Imagery. We fetch the
 * same public xyz tiles at a whole-world zoom and stitch them into a Web
 * Mercator canvas, which the wallpaper samples with the matching projection.
 * The bundled NASA textures remain the offline/host-unreachable fallback.
 *
 * Attribution: Powered by Esri — Source: Esri, Maxar, Earthstar Geographics,
 * and the GIS User Community.
 */

export const ESRI_IMAGERY_TILE_ROOT =
  'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile';
export const ESRI_IMAGERY_CREDIT =
  'Powered by Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community';
/** Compact on-screen attribution; still names every source in the credit. */
export const ESRI_IMAGERY_ATTRIBUTION =
  'Powered by Esri · Esri, Maxar, Earthstar Geographics, GIS User Community';

export const EARTH_TILE_SIZE = 256;

/** URL of one Esri World Imagery tile in Web Mercator `z/y/x` order. */
export function earthTileUrl(zoom, x, y) {
  return `${ESRI_IMAGERY_TILE_ROOT}/${zoom}/${y}/${x}`;
}

/** Pixel dimensions of a square stitched mosaic at `zoom`. */
export function earthMosaicSize(zoom) {
  return EARTH_TILE_SIZE * 2 ** zoom;
}

/** All tiles of one whole-world zoom level, north-west to south-east. */
export function earthTileCoords(zoom) {
  const count = 2 ** zoom;
  const coords = [];
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) coords.push({ x, y });
  }
  return coords;
}

function abortError() {
  try {
    return new DOMException('Aborted', 'AbortError');
  } catch {
    const error = new Error('Aborted');
    error.name = 'AbortError';
    return error;
  }
}

async function drawableFromBlob(blob) {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob);
    return { drawable: bitmap, release: () => bitmap.close?.() };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    return { drawable: image, release: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/**
 * Fetch a whole-world zoom level and draw it into a clean Web Mercator
 * canvas. Resolves only when every tile is drawn, so callers can keep the
 * bundled globe visible instead of uploading a half-missing mosaic.
 *
 * @param {{zoom?: number, signal?: AbortSignal, timeoutMs?: number,
 *   concurrency?: number, onProgress?: (done: number, total: number) => void}} options
 * @returns {Promise<HTMLCanvasElement>}
 */
export async function loadEarthMosaic({
  zoom = 3,
  signal,
  timeoutMs = 15_000,
  concurrency = 8,
  onProgress,
} = {}) {
  if (typeof document === 'undefined' || typeof fetch !== 'function') {
    throw new Error('Earth tiles need a browser document and fetch');
  }
  const canvas = document.createElement('canvas');
  canvas.width = earthMosaicSize(zoom);
  canvas.height = canvas.width;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Unable to create the earth tile canvas');

  const queue = earthTileCoords(zoom);
  const total = queue.length;
  let done = 0;
  let failure = null;
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const worker = async () => {
    while (!failure) {
      const coord = queue.shift();
      if (!coord) return;
      const response = await fetch(earthTileUrl(zoom, coord.x, coord.y), {
        signal: controller.signal,
        mode: 'cors',
        credentials: 'omit',
      });
      if (!response.ok) {
        throw new Error(`Esri tile ${zoom}/${coord.x}/${coord.y} answered ${response.status}`);
      }
      const blob = await response.blob();
      const { drawable, release } = await drawableFromBlob(blob);
      try {
        if (controller.signal.aborted) throw abortError();
        context.drawImage(
          drawable,
          coord.x * EARTH_TILE_SIZE,
          coord.y * EARTH_TILE_SIZE,
          EARTH_TILE_SIZE,
          EARTH_TILE_SIZE,
        );
      } finally {
        release();
      }
      done += 1;
      onProgress?.(done, total);
    }
  };

  try {
    const workers = Math.max(1, Math.min(concurrency, total));
    await Promise.all(
      Array.from({ length: workers }, () =>
        worker().catch(error => {
          failure ??= error;
          controller.abort();
        }),
      ),
    );
    if (failure) throw failure;
    if (done !== total) throw new Error('Earth tile mosaic is incomplete');
    return canvas;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}
