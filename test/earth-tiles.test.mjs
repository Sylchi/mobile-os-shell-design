import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  EARTH_TILE_SIZE,
  ESRI_IMAGERY_ATTRIBUTION,
  ESRI_IMAGERY_CREDIT,
  ESRI_IMAGERY_TILE_ROOT,
  earthMosaicSize,
  earthTileCoords,
  earthTileUrl,
  loadEarthMosaic,
} from '../client/lib/earth-tiles.js';

function fakeDom(draws, fetched, respond) {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  const originalBitmap = globalThis.createImageBitmap;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        getContext(kind) {
          assert.equal(kind, '2d');
          return {
            drawImage(image, x, y, w, h) {
              draws.push({ image, x, y, w, h });
            },
          };
        },
      };
    },
  };
  globalThis.fetch = async (url, options) => {
    fetched.push({ url, options });
    if (options?.signal?.aborted) {
      const error = new Error('Aborted');
      error.name = 'AbortError';
      throw error;
    }
    return respond(url, options);
  };
  globalThis.createImageBitmap = async blob => ({ url: blob.url, close() {} });
  return () => {
    globalThis.document = originalDocument;
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalBitmap;
  };
}

test('Esri tile URLs use z/y/x order and carry attribution', () => {
  assert.equal(earthTileUrl(3, 4, 5), `${ESRI_IMAGERY_TILE_ROOT}/3/5/4`);
  assert.equal(earthTileUrl(0, 0, 0), `${ESRI_IMAGERY_TILE_ROOT}/0/0/0`);
  assert.match(ESRI_IMAGERY_TILE_ROOT, /^https:\/\/services\.arcgisonline\.com\//);
  assert.match(ESRI_IMAGERY_CREDIT, /Powered by Esri/);
  assert.match(ESRI_IMAGERY_CREDIT, /Earthstar Geographics/);
  assert.match(ESRI_IMAGERY_ATTRIBUTION, /Powered by Esri/);
});

test('mosaic size and coordinates cover one whole World Mercator square', () => {
  assert.equal(earthMosaicSize(0), EARTH_TILE_SIZE);
  assert.equal(earthMosaicSize(2), 1024);
  assert.equal(earthMosaicSize(3), 2048);
  const coords = earthTileCoords(2);
  assert.equal(coords.length, 16);
  assert.deepEqual(coords[0], { x: 0, y: 0 });
  assert.deepEqual(coords[4], { x: 0, y: 1 });
  assert.deepEqual(coords.at(-1), { x: 3, y: 3 });
});

test('loadEarthMosaic stitches every tile into its Web Mercator slot', async () => {
  const draws = [];
  const fetched = [];
  const restore = fakeDom(draws, fetched, async url => ({
    ok: true,
    status: 200,
    async blob() {
      return { url };
    },
  }));
  try {
    const canvas = await loadEarthMosaic({ zoom: 1, concurrency: 2 });
    assert.equal(canvas.width, 512);
    assert.equal(canvas.height, 512);
    assert.equal(fetched.length, 4);
    assert.equal(draws.length, 4);
    for (const request of fetched) {
      assert.equal(request.options.mode, 'cors');
      assert.equal(request.options.credentials, 'omit');
    }
    assert.deepEqual(
      draws.map(draw => draw.image.url).sort(),
      [
        earthTileUrl(1, 0, 0),
        earthTileUrl(1, 1, 0),
        earthTileUrl(1, 0, 1),
        earthTileUrl(1, 1, 1),
      ].sort(),
    );
    for (const draw of draws) {
      const [, , y, x] = new URL(draw.image.url).pathname.split('/').slice(-4);
      assert.equal(draw.x, Number(x) * EARTH_TILE_SIZE);
      assert.equal(draw.y, Number(y) * EARTH_TILE_SIZE);
      assert.equal(draw.w, EARTH_TILE_SIZE);
      assert.equal(draw.h, EARTH_TILE_SIZE);
    }
  } finally {
    restore();
  }
});

test('loadEarthMosaic rejects instead of showing a partial mosaic', async () => {
  const draws = [];
  const fetched = [];
  const restore = fakeDom(draws, fetched, async url => ({
    ok: false,
    status: url.endsWith('/1/0/0') ? 503 : 200,
    async blob() {
      return { url };
    },
  }));
  try {
    await assert.rejects(
      () => loadEarthMosaic({ zoom: 1, concurrency: 4 }),
      /answered 503/,
    );
  } finally {
    restore();
  }
});

test('loadEarthMosaic honors caller aborts and timeouts', async () => {
  const draws = [];
  const fetched = [];
  const hangingFetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        reject(error);
      });
    });

  let restore = fakeDom(draws, fetched, hangingFetch);
  try {
    const controller = new AbortController();
    const pending = loadEarthMosaic({ zoom: 0, signal: controller.signal });
    controller.abort();
    await assert.rejects(() => pending, error => error.name === 'AbortError');
  } finally {
    restore();
  }

  restore = fakeDom(draws, fetched, hangingFetch);
  try {
    await assert.rejects(
      () => loadEarthMosaic({ zoom: 0, timeoutMs: 15 }),
      error => error.name === 'AbortError',
    );
  } finally {
    restore();
  }
});
