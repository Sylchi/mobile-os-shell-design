/* Browser capability detection for the Runtime app.
 *
 * Every check is a cheap presence or capability probe. Nothing here prompts
 * for permission or sends data anywhere; the only side effect is creating
 * throwaway canvases/media elements to ask what the browser can do.
 */

const check = (label, status, detail = '') => ({
  label,
  status: status === 'partial' ? 'partial' : status === 'yes' ? 'yes' : 'no',
  detail,
});

const yesNo = (label, supported, detail = '') => check(label, supported ? 'yes' : 'no', detail);

const css = (property, value) => {
  try {
    return typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
      ? CSS.supports(property, value)
      : false;
  } catch {
    return false;
  }
};

const selector = value => {
  try {
    return typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
      ? CSS.supports(`selector(${value})`)
      : false;
  } catch {
    return false;
  }
};

const stylesheet = text => {
  try {
    if (typeof CSSStyleSheet === 'undefined') return false;
    const sheet = new CSSStyleSheet();
    if (typeof sheet.replaceSync !== 'function') return false;
    sheet.replaceSync(text);
    return true;
  } catch {
    return false;
  }
};

const media = () => {
  try {
    return document.createElement('video');
  } catch {
    return null;
  }
};

const canPlay = (type, element) => {
  if (!element) return { status: 'no', detail: 'No media element' };
  try {
    const value = element.canPlayType(type);
    return {
      status: value === 'probably' ? 'yes' : value === 'maybe' ? 'partial' : 'no',
      detail: value || 'Not supported',
    };
  } catch {
    return { status: 'no', detail: 'Not supported' };
  }
};

const storageWorks = kind => {
  try {
    const store = window[kind];
    const key = '__orbit_runtime_probe__';
    store.setItem(key, '1');
    const ok = store.getItem(key) === '1';
    store.removeItem(key);
    return ok;
  } catch {
    return false;
  }
};

function webglInfo() {
  let gl = null;
  let version = 0;
  try {
    const canvas = document.createElement('canvas');
    gl = canvas.getContext('webgl2');
    if (gl) version = 2;
    else {
      gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
      if (gl) version = 1;
    }
  } catch {
    return { version: 0 };
  }
  if (!gl) return { version: 0 };

  const debug = (() => {
    try {
      return gl.getExtension('WEBGL_debug_renderer_info');
    } catch {
      return null;
    }
  })();
  const info = {
    renderer: (() => {
      try {
        return debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      } catch {
        return '';
      }
    })(),
    vendor: (() => {
      try {
        return debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      } catch {
        return '';
      }
    })(),
    version: (() => {
      try {
        return gl.getParameter(gl.VERSION);
      } catch {
        return '';
      }
    })(),
    shading: (() => {
      try {
        return gl.getParameter(gl.SHADING_LANGUAGE_VERSION);
      } catch {
        return '';
      }
    })(),
    maxTexture: (() => {
      try {
        return gl.getParameter(gl.MAX_TEXTURE_SIZE);
      } catch {
        return null;
      }
    })(),
    maxRenderbuffer: (() => {
      try {
        return gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
      } catch {
        return null;
      }
    })(),
  };

  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // The probe context is disposable.
  }
  return { version, info };
}

const detailList = values => values.filter(Boolean).join(' · ');

export function detectCapabilities() {
  const nav = navigator;
  const doc = document;
  const win = window;
  const video = media();
  const gl = webglInfo();
  const context = nav.connection || nav.mozConnection || nav.webkitConnection;
  const notificationPermission = typeof Notification !== 'undefined' ? Notification.permission : '';
  const scheduler = nav.scheduling;
  const uaData = nav.userAgentData;

  const categories = [
    {
      id: 'js',
      label: 'JavaScript & WebAssembly',
      items: [
        yesNo('ES modules', 'noModule' in document.createElement('script')),
        yesNo('Async functions', typeof (async () => {}) === 'function'),
        yesNo('WebAssembly', typeof WebAssembly !== 'undefined'),
        yesNo('WASM streaming compile', typeof WebAssembly?.compileStreaming === 'function'),
        yesNo('SharedArrayBuffer', typeof SharedArrayBuffer !== 'undefined',
          typeof SharedArrayBuffer !== 'undefined' && !win.crossOriginIsolated
            ? 'Present, but cross-origin isolation is off'
            : ''),
        yesNo('Atomics.waitAsync', typeof Atomics?.waitAsync === 'function'),
        yesNo('structuredClone', typeof structuredClone === 'function'),
        yesNo('Array.prototype.at', typeof Array.prototype.at === 'function'),
        yesNo('Array.prototype.findLast', typeof Array.prototype.findLast === 'function'),
        yesNo('Object.hasOwn', typeof Object.hasOwn === 'function'),
        yesNo('Object.groupBy', typeof Object.groupBy === 'function'),
        yesNo('Promise.withResolvers', typeof Promise.withResolvers === 'function'),
        yesNo('Iterator helpers', (() => {
          try {
            return typeof [].values().map === 'function';
          } catch {
            return false;
          }
        })()),
        yesNo('String.replaceAll', typeof String.prototype.replaceAll === 'function'),
        yesNo('Intl.Segmenter', typeof Intl?.Segmenter === 'function'),
        yesNo('WeakRef', typeof WeakRef === 'function'),
        yesNo('FinalizationRegistry', typeof FinalizationRegistry === 'function'),
        yesNo('RegExp Unicode sets (v)', (() => {
          try {
            new RegExp('[\\p{Letter}--[a-z]]', 'v');
            return true;
          } catch {
            return false;
          }
        })()),
        yesNo('Temporal', typeof Temporal !== 'undefined'),
        yesNo('crypto.randomUUID', typeof crypto?.randomUUID === 'function'),
        yesNo('queueMicrotask', typeof queueMicrotask === 'function'),
        yesNo('requestIdleCallback', typeof requestIdleCallback === 'function'),
        yesNo('scheduler.postTask', typeof scheduler?.postTask === 'function'),
        yesNo('AbortSignal.timeout', typeof AbortSignal?.timeout === 'function'),
        yesNo('AbortSignal.any', typeof AbortSignal?.any === 'function'),
        yesNo('URLPattern', typeof URLPattern === 'function'),
        yesNo('CompressionStream', typeof CompressionStream === 'function'),
      ],
    },
    {
      id: 'dom',
      label: 'DOM, CSS & UI',
      items: [
        yesNo('CSS Grid', css('display', 'grid')),
        yesNo('CSS Subgrid', css('grid-template-columns', 'subgrid')),
        yesNo('Flexbox', css('display', 'flex')),
        yesNo('Container queries', css('container-type', 'inline-size')),
        yesNo(':has() selector', selector(':has(*)')),
        yesNo('CSS nesting', stylesheet('a { & b { color: red; } }')),
        yesNo('@layer', stylesheet('@layer orbit { .x { color: red; } }')),
        yesNo('color-mix()', css('color', 'color-mix(in srgb, red, blue)')),
        yesNo('oklch()', css('color', 'oklch(50% 0.1 200)')),
        yesNo('aspect-ratio', css('aspect-ratio', '16 / 9')),
        yesNo('backdrop-filter', css('backdrop-filter', 'blur(4px)')),
        yesNo('Dynamic viewport units', css('height', '100dvh')),
        yesNo('View transitions', typeof doc.startViewTransition === 'function'),
        yesNo('CSS anchor positioning', css('anchor-name', '--orbit')),
        yesNo('field-sizing', css('field-sizing', 'content')),
        yesNo('text-wrap: balance', css('text-wrap', 'balance')),
        yesNo('scrollbar-gutter', css('scrollbar-gutter', 'stable')),
        yesNo('Scroll snap', css('scroll-snap-type', 'x mandatory')),
        yesNo('Popover API', typeof HTMLElement?.prototype?.showPopover === 'function'),
        yesNo('<dialog> modal', typeof HTMLDialogElement?.prototype?.showModal === 'function'),
        yesNo('inert attribute', 'inert' in HTMLElement.prototype),
        yesNo('Template element', 'content' in document.createElement('template')),
        yesNo('Shadow DOM', typeof Element?.prototype?.attachShadow === 'function'),
        yesNo('Custom elements', typeof customElements?.define === 'function'),
        yesNo('ElementInternals', typeof ElementInternals !== 'undefined'),
        yesNo('Web Animations', typeof Element?.prototype?.animate === 'function'),
        yesNo('ResizeObserver', typeof ResizeObserver === 'function'),
        yesNo('IntersectionObserver', typeof IntersectionObserver === 'function'),
        yesNo('MutationObserver', typeof MutationObserver === 'function'),
        yesNo('PerformanceObserver', typeof PerformanceObserver === 'function'),
        yesNo('requestAnimationFrame', typeof requestAnimationFrame === 'function'),
        yesNo('Fullscreen API', typeof Element?.prototype?.requestFullscreen === 'function'),
        yesNo('Screen Orientation', 'orientation' in screen),
        yesNo('Document Picture-in-Picture', 'documentPictureInPicture' in win),
        yesNo('Visual Viewport', typeof win.visualViewport !== 'undefined'),
        yesNo('Web Share', typeof nav.share === 'function'),
      ],
    },
    {
      id: 'graphics',
      label: 'Graphics & GPU',
      items: [
        yesNo('Canvas 2D', (() => {
          try {
            return Boolean(document.createElement('canvas').getContext('2d'));
          } catch {
            return false;
          }
        })()),
        yesNo('Canvas roundRect', typeof CanvasRenderingContext2D?.prototype?.roundRect === 'function'),
        yesNo('WebGL 1', gl.version >= 1, gl.info?.renderer || ''),
        yesNo('WebGL 2', gl.version === 2, gl.info?.version || ''),
        yesNo('WebGPU', 'gpu' in nav),
        yesNo('OffscreenCanvas', typeof OffscreenCanvas === 'function'),
        yesNo('ImageBitmap', typeof ImageBitmap === 'function'),
        yesNo('createImageBitmap', typeof createImageBitmap === 'function'),
        yesNo('SVG', typeof SVGSVGElement === 'function'),
        yesNo('Path2D', typeof Path2D === 'function'),
        yesNo('WebXR', 'xr' in nav),
        yesNo('WebGL debug renderer info', Boolean(gl.info?.renderer), gl.info?.vendor || ''),
        check('Max texture size', gl.info?.maxTexture ? 'yes' : 'no', gl.info?.maxTexture ? `${gl.info.maxTexture} px` : 'No WebGL'),
        check('Max renderbuffer size', gl.info?.maxRenderbuffer ? 'yes' : 'no', gl.info?.maxRenderbuffer ? `${gl.info.maxRenderbuffer} px` : 'No WebGL'),
      ],
    },
    {
      id: 'media',
      label: 'Media & Audio',
      items: [
        yesNo('HTML video', typeof HTMLVideoElement === 'function'),
        check('H.264', canPlay('video/mp4; codecs="avc1.42E01E"', video).status, canPlay('video/mp4; codecs="avc1.42E01E"', video).detail),
        check('VP9', canPlay('video/webm; codecs="vp9"', video).status, canPlay('video/webm; codecs="vp9"', video).detail),
        check('AV1', canPlay('video/mp4; codecs="av01.0.05M.08"', video).status, canPlay('video/mp4; codecs="av01.0.05M.08"', video).detail),
        check('HEVC', canPlay('video/mp4; codecs="hvc1.1.6.L93.B0"', video).status, canPlay('video/mp4; codecs="hvc1.1.6.L93.B0"', video).detail),
        check('Opus', canPlay('audio/webm; codecs="opus"', video).status, canPlay('audio/webm; codecs="opus"', video).detail),
        check('AAC', canPlay('audio/mp4; codecs="mp4a.40.2"', video).status, canPlay('audio/mp4; codecs="mp4a.40.2"', video).detail),
        check('MP3', canPlay('audio/mpeg', video).status, canPlay('audio/mpeg', video).detail),
        check('FLAC', canPlay('audio/flac', video).status, canPlay('audio/flac', video).detail),
        yesNo('MediaRecorder', typeof MediaRecorder === 'function'),
        yesNo('WebM recording', typeof MediaRecorder?.isTypeSupported === 'function' && MediaRecorder.isTypeSupported('video/webm;codecs=vp9')),
        yesNo('MP4 recording', typeof MediaRecorder?.isTypeSupported === 'function' && MediaRecorder.isTypeSupported('video/mp4')),
        yesNo('Web Audio', typeof AudioContext === 'function' || typeof webkitAudioContext === 'function'),
        yesNo('OfflineAudioContext', typeof OfflineAudioContext === 'function'),
        yesNo('AudioWorklet', typeof AudioWorkletNode === 'function'),
        yesNo('getUserMedia', typeof nav.mediaDevices?.getUserMedia === 'function'),
        yesNo('getDisplayMedia', typeof nav.mediaDevices?.getDisplayMedia === 'function'),
        yesNo('MediaStreamTrackProcessor', typeof MediaStreamTrackProcessor === 'function'),
        yesNo('WebCodecs VideoDecoder', typeof VideoDecoder === 'function'),
        yesNo('WebCodecs AudioDecoder', typeof AudioDecoder === 'function'),
        yesNo('Picture-in-Picture', typeof HTMLVideoElement?.prototype?.requestPictureInPicture === 'function'),
        yesNo('Media Session', 'mediaSession' in nav),
        yesNo('Speech Synthesis', 'speechSynthesis' in win),
        yesNo('Speech Recognition', 'SpeechRecognition' in win || 'webkitSpeechRecognition' in win),
        yesNo('Audio output selection', typeof HTMLMediaElement?.prototype?.setSinkId === 'function'),
        yesNo('Canvas captureStream', typeof HTMLCanvasElement?.prototype?.captureStream === 'function'),
      ],
    },
    {
      id: 'storage',
      label: 'Storage & Files',
      items: [
        yesNo('localStorage', storageWorks('localStorage')),
        yesNo('sessionStorage', storageWorks('sessionStorage')),
        yesNo('IndexedDB', 'indexedDB' in win),
        yesNo('Cache API', 'caches' in win),
        yesNo('Service Worker', 'serviceWorker' in nav, nav.serviceWorker?.controller ? 'Active controller' : 'Registration available'),
        yesNo('StorageManager', 'storage' in nav),
        yesNo('Storage estimate', typeof nav.storage?.estimate === 'function'),
        yesNo('Persistent storage', typeof nav.storage?.persist === 'function'),
        yesNo('Origin Private File System', typeof nav.storage?.getDirectory === 'function'),
        yesNo('File System Access', 'showOpenFilePicker' in win),
        yesNo('Save file picker', 'showSaveFilePicker' in win),
        yesNo('Directory picker', 'showDirectoryPicker' in win),
        yesNo('File API', typeof File === 'function' && typeof Blob === 'function'),
        yesNo('FileReader', typeof FileReader === 'function'),
        yesNo('Blob.stream', typeof Blob?.prototype?.stream === 'function'),
        yesNo('File.text()', typeof File?.prototype?.text === 'function'),
        yesNo('Drag & drop files', 'ondrop' in document.createElement('div')),
        yesNo('getAsFileSystemHandle', typeof DataTransferItem?.prototype?.getAsFileSystemHandle === 'function'),
      ],
    },
    {
      id: 'network',
      label: 'Network, Workers & Realtime',
      items: [
        yesNo('fetch', typeof fetch === 'function'),
        yesNo('Request / Response', typeof Request === 'function' && typeof Response === 'function'),
        yesNo('AbortController', typeof AbortController === 'function'),
        yesNo('ReadableStream', typeof ReadableStream === 'function'),
        yesNo('WritableStream', typeof WritableStream === 'function'),
        yesNo('TransformStream', typeof TransformStream === 'function'),
        yesNo('WebSocket', typeof WebSocket === 'function'),
        yesNo('WebSocketStream', typeof WebSocketStream === 'function'),
        yesNo('EventSource', typeof EventSource === 'function'),
        yesNo('WebTransport', typeof WebTransport === 'function'),
        yesNo('WebRTC', typeof RTCPeerConnection === 'function'),
        yesNo('RTC DataChannel', typeof RTCDataChannel === 'function'),
        yesNo('BroadcastChannel', typeof BroadcastChannel === 'function'),
        yesNo('MessageChannel', typeof MessageChannel === 'function'),
        yesNo('Web Worker', typeof Worker === 'function'),
        yesNo('Shared Worker', typeof SharedWorker === 'function'),
        yesNo('Web Locks', typeof nav.locks?.request === 'function'),
        yesNo('Background Sync', typeof ServiceWorkerRegistration !== 'undefined' && 'sync' in ServiceWorkerRegistration.prototype),
        yesNo('Push API', 'PushManager' in win),
        yesNo('Notifications', typeof Notification === 'function', notificationPermission ? `Permission: ${notificationPermission}` : ''),
        check('Connection info', context ? 'yes' : 'no', context ? detailList([
          context.effectiveType,
          Number.isFinite(context.downlink) ? `${context.downlink} Mbps` : '',
          Number.isFinite(context.rtt) ? `${context.rtt} ms RTT` : '',
          context.saveData ? 'Data saver' : '',
        ]) : 'Network Information API unavailable'),
        check('Online state', nav.onLine ? 'yes' : 'partial', nav.onLine ? 'Online' : 'Offline'),
        yesNo('sendBeacon', typeof nav.sendBeacon === 'function'),
        yesNo('Background Fetch', typeof BackgroundFetchManager !== 'undefined'),
      ],
    },
    {
      id: 'device',
      label: 'Device, Input & Sensors',
      items: [
        yesNo('Pointer Events', typeof PointerEvent === 'function'),
        check('Touch input', nav.maxTouchPoints > 0 ? 'yes' : 'partial', `${nav.maxTouchPoints || 0} touch points`),
        yesNo('Gamepad API', typeof Gamepad === 'function' || 'getGamepads' in nav),
        yesNo('Vibration', typeof nav.vibrate === 'function'),
        yesNo('Device orientation', typeof DeviceOrientationEvent === 'function'),
        yesNo('Device motion', typeof DeviceMotionEvent === 'function'),
        yesNo('Gyroscope', typeof Gyroscope === 'function'),
        yesNo('Accelerometer', typeof Accelerometer === 'function'),
        yesNo('Magnetometer', typeof Magnetometer === 'function'),
        yesNo('Ambient light sensor', typeof AmbientLightSensor === 'function'),
        yesNo('Battery status', typeof nav.getBattery === 'function'),
        yesNo('Wake Lock', typeof nav.wakeLock?.request === 'function'),
        yesNo('Idle detection', typeof IdleDetector === 'function'),
        yesNo('Geolocation', typeof nav.geolocation?.getCurrentPosition === 'function'),
        yesNo('Permissions API', typeof nav.permissions?.query === 'function'),
        yesNo('Clipboard', typeof nav.clipboard?.writeText === 'function'),
        yesNo('ClipboardItem', typeof ClipboardItem === 'function'),
        yesNo('Contacts Picker', typeof nav.contacts?.select === 'function'),
        yesNo('Web Bluetooth', typeof nav.bluetooth?.requestDevice === 'function'),
        yesNo('Web USB', typeof nav.usb?.requestDevice === 'function'),
        yesNo('Web Serial', typeof nav.serial?.requestPort === 'function'),
        yesNo('WebHID', typeof nav.hid?.requestDevice === 'function'),
        yesNo('Web NFC', typeof nav.nfc?.scan === 'function'),
        yesNo('Web MIDI', typeof nav.requestMIDIAccess === 'function'),
        yesNo('Keyboard Lock', typeof nav.keyboard?.lock === 'function'),
        yesNo('Virtual Keyboard', typeof nav.virtualKeyboard?.show === 'function'),
        yesNo('Payment Request', typeof PaymentRequest === 'function'),
        yesNo('Presentation API', typeof PresentationRequest === 'function'),
        yesNo('Remote Playback', typeof RemotePlayback === 'function'),
        yesNo('Screen Wake Lock', typeof nav.wakeLock?.request === 'function'),
      ],
    },
    {
      id: 'security',
      label: 'Security & Identity',
      items: [
        check('Secure context', win.isSecureContext ? 'yes' : 'partial', win.isSecureContext ? 'HTTPS or localhost' : 'Not a secure context'),
        yesNo('Web Crypto', typeof crypto?.subtle?.digest === 'function'),
        yesNo('getRandomValues', typeof crypto?.getRandomValues === 'function'),
        yesNo('WebAuthn', typeof PublicKeyCredential === 'function'),
        yesNo('Credential Management', typeof nav.credentials?.get === 'function'),
        yesNo('Trusted Types', 'trustedTypes' in win),
        yesNo('Sanitizer API', typeof Element?.prototype?.setHTML === 'function'),
        yesNo('Storage Access API', typeof doc.hasStorageAccess === 'function'),
        yesNo('Cross-origin isolation', win.crossOriginIsolated),
        yesNo('User-Agent Client Hints', typeof uaData?.getHighEntropyValues === 'function'),
        yesNo('measureUserAgentSpecificMemory', typeof performance?.measureUserAgentSpecificMemory === 'function'),
      ],
    },
  ];

  const all = categories.flatMap(category => category.items);
  const totals = {
    total: all.length,
    yes: all.filter(item => item.status === 'yes').length,
    partial: all.filter(item => item.status === 'partial').length,
    no: all.filter(item => item.status === 'no').length,
  };

  return {
    categories,
    totals,
    webgl: gl,
  };
}

export function collectEnvironment() {
  const nav = navigator;
  const connection = nav.connection || nav.mozConnection || nav.webkitConnection;
  const uaData = nav.userAgentData;
  const heap = performance.memory;
  const storage = nav.storage;

  return [
    { label: 'Browser', value: nav.userAgent, wrap: true },
    { label: 'Platform', value: uaData?.platform ?? nav.platform ?? 'Not exposed' },
    { label: 'Brands', value: uaData?.brands?.map(item => `${item.brand} ${item.version}`).join(', ') || 'Not exposed', wrap: true },
    { label: 'Device type', value: uaData?.mobile ? 'Mobile' : 'Desktop / tablet' },
    { label: 'Language', value: nav.language || 'Not exposed' },
    { label: 'Languages', value: (nav.languages ?? []).join(', ') || 'Not exposed', wrap: true },
    { label: 'Timezone', value: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Not exposed' },
    { label: 'CPU threads', value: nav.hardwareConcurrency ? String(nav.hardwareConcurrency) : 'Not exposed' },
    { label: 'Device memory', value: nav.deviceMemory ? `${nav.deviceMemory} GB (approx.)` : 'Not exposed' },
    { label: 'Screen', value: `${screen.width} × ${screen.height} px` },
    { label: 'Viewport', value: `${innerWidth} × ${innerHeight} px` },
    { label: 'Pixel ratio', value: `${Math.round(devicePixelRatio * 100) / 100}×` },
    { label: 'Colour depth', value: `${screen.colorDepth}-bit` },
    { label: 'Orientation', value: screen.orientation?.type ?? 'Not exposed' },
    { label: 'Touch points', value: String(nav.maxTouchPoints ?? 0) },
    { label: 'Online', value: nav.onLine ? 'Yes' : 'No' },
    { label: 'Connection', value: connection ? detailList([
      connection.effectiveType,
      Number.isFinite(connection.downlink) ? `${connection.downlink} Mbps` : '',
      Number.isFinite(connection.rtt) ? `${connection.rtt} ms RTT` : '',
    ]) || 'Available' : 'Not exposed', wrap: true },
    { label: 'Secure context', value: window.isSecureContext ? 'Yes' : 'No' },
    { label: 'Cookies', value: nav.cookieEnabled ? 'Enabled' : 'Disabled' },
    { label: 'PDF viewer', value: nav.pdfViewerEnabled ? 'Built in' : 'Not exposed' },
    { label: 'Visibility', value: document.visibilityState },
    { label: 'JS heap used', value: heap ? `${Math.round(heap.usedJSHeapSize / 1048576)} MB` : 'Not exposed' },
    { label: 'JS heap limit', value: heap ? `${Math.round(heap.jsHeapSizeLimit / 1048576)} MB` : 'Not exposed' },
    { label: 'Storage API', value: storage ? 'Available' : 'Not exposed' },
  ];
}

export async function storageSnapshot() {
  try {
    if (!navigator.storage?.estimate) return null;
    const estimate = await navigator.storage.estimate();
    let persisted = null;
    if (typeof navigator.storage.persisted === 'function') {
      persisted = await navigator.storage.persisted().catch(() => null);
    }
    return {
      usage: estimate.usage ?? 0,
      quota: estimate.quota ?? 0,
      persisted,
    };
  } catch {
    return null;
  }
}
