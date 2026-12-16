import { OrbitElement, html, nothing, define, ref } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getPhotos, saveCameraCapture } from '../lib/data-client.js';

const RECORDING_TYPES = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
const MAX_RECORDING_SECONDS = 60;

const formatDuration = seconds => {
  const safe = Math.max(0, Math.round(Number(seconds) || 0));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
};

const recordingMime = () => RECORDING_TYPES.find(type => window.MediaRecorder?.isTypeSupported?.(type)) ?? '';

const blobToDataUrl = blob =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the recording'));
    reader.readAsDataURL(blob);
  });

export class CameraApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  status = 'starting';
  error = '';
  devices = [];
  activeDevice = '';
  mirrored = false;
  mode = 'Photo';
  recording = false;
  recordedSeconds = 0;
  torchSupported = false;
  torchOn = false;
  busy = false;
  flash = false;
  toast = '';
  lastCapture = null;

  #video = null;
  #stream = null;
  #startToken = 0;
  #recorder = null;
  #chunks = [];
  #recorderTimer = null;
  #recorderStartedAt = 0;
  #recorderSize = { width: 0, height: 0 };
  #toastTimer = null;
  #flashTimer = null;
  #disposed = false;

  onConnected() {
    this.#disposed = false;
    this.startCamera();
    navigator.mediaDevices?.addEventListener?.('devicechange', this.refreshDevices);
    getPhotos({ limit: 1 })
      .then(rows => {
        if (rows[0] && !this.lastCapture) {
          this.lastCapture = rows[0];
          this.requestUpdate();
        }
      })
      .catch(() => undefined);
    this.onCleanup(() => this.teardown());
  }

  teardown() {
    this.#disposed = true;
    this.#startToken += 1;
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.refreshDevices);
    if (this.#recorderTimer) window.clearInterval(this.#recorderTimer);
    this.#recorderTimer = null;
    if (this.#recorder) {
      this.#recorder._discard = true;
      if (this.#recorder.state !== 'inactive') this.#recorder.stop();
      this.#recorder = null;
    }
    if (this.#toastTimer) window.clearTimeout(this.#toastTimer);
    if (this.#flashTimer) window.clearTimeout(this.#flashTimer);
    this.stopStream();
  }

  get deviceLabel() {
    return (
      this.devices.find(device => device.deviceId === this.activeDevice)?.label ||
      this.devices[0]?.label ||
      'Camera'
    );
  }

  notify(message) {
    this.toast = message;
    if (this.#toastTimer) window.clearTimeout(this.#toastTimer);
    this.#toastTimer = window.setTimeout(() => {
      this.toast = '';
      this.requestUpdate();
    }, 2400);
    this.requestUpdate();
  }

  stopStream() {
    if (this.#stream) {
      for (const track of this.#stream.getTracks()) track.stop();
      this.#stream = null;
    }
    if (this.#video) this.#video.srcObject = null;
    this.torchOn = false;
  }

  refreshDevices = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      if (!this.#disposed) {
        this.devices = all.filter(device => device.kind === 'videoinput');
        this.requestUpdate();
      }
    } catch {
      // Device labels stay empty until the browser has camera permission.
    }
  };

  async startCamera(deviceId) {
    const token = ++this.#startToken;
    this.stopStream();
    this.status = 'starting';
    this.error = '';
    this.requestUpdate();
    if (!navigator.mediaDevices?.getUserMedia) {
      this.status = 'unsupported';
      this.requestUpdate();
      return;
    }
    const video = {
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
    };
    if (deviceId) video.deviceId = { exact: deviceId };
    else video.facingMode = { ideal: 'environment' };
    try {
      const next = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      if (token !== this.#startToken || this.#disposed) {
        for (const track of next.getTracks()) track.stop();
        return;
      }
      this.#stream = next;
      if (this.#video) {
        this.#video.srcObject = next;
        await this.#video.play().catch(() => undefined);
      }
      const track = next.getVideoTracks()[0];
      const settings = track?.getSettings?.() ?? {};
      const label = track?.label || '';
      this.activeDevice = settings.deviceId || deviceId || '';
      this.mirrored =
        settings.facingMode === 'user' ||
        (!settings.facingMode && !/back|rear|environment|world/i.test(label));
      this.torchSupported = Boolean(track?.getCapabilities?.().torch);
      this.status = 'ready';
      this.requestUpdate();
      await this.refreshDevices();
    } catch (caught) {
      if (token !== this.#startToken || this.#disposed) return;
      const name = caught?.name ?? '';
      if (name === 'NotAllowedError' || name === 'SecurityError') this.status = 'denied';
      else if (name === 'NotFoundError' || name === 'OverconstrainedError') this.status = 'missing';
      else {
        this.status = 'error';
        this.error = caught?.message ?? 'The camera could not be started.';
      }
      this.requestUpdate();
    }
  }

  stopRecording({ discard = false } = {}) {
    if (this.#recorderTimer) window.clearInterval(this.#recorderTimer);
    this.#recorderTimer = null;
    this.recording = false;
    if (!this.#recorder) {
      this.requestUpdate();
      return;
    }
    const active = this.#recorder;
    active._discard = discard;
    this.#recorder = null;
    if (active.state !== 'inactive') active.stop();
    this.requestUpdate();
  }

  async persistCapture(payload, successMessage) {
    this.busy = true;
    this.requestUpdate();
    try {
      const photo = await saveCameraCapture(payload);
      if (!photo) throw new Error('The capture was not saved');
      this.lastCapture = photo;
      this.notify(successMessage);
    } catch (caught) {
      this.notify(caught?.message || 'Could not save the capture');
    } finally {
      if (!this.#disposed) {
        this.busy = false;
        this.requestUpdate();
      }
    }
  }

  async capturePhoto() {
    if (!this.#video || this.status !== 'ready' || this.busy || this.recording) return;
    const width = this.#video.videoWidth;
    const height = this.#video.videoHeight;
    if (!width || !height) {
      this.notify('The camera is still warming up');
      return;
    }
    const scale = Math.min(1, 1920 / width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      this.notify('Could not capture this frame');
      return;
    }
    context.drawImage(this.#video, 0, 0, canvas.width, canvas.height);
    this.flash = true;
    this.requestUpdate();
    if (this.#flashTimer) window.clearTimeout(this.#flashTimer);
    this.#flashTimer = window.setTimeout(() => {
      this.flash = false;
      this.requestUpdate();
    }, 220);
    await this.persistCapture(
      {
        kind: 'photo',
        dataUrl: canvas.toDataURL('image/jpeg', 0.92),
        width: canvas.width,
        height: canvas.height,
      },
      'Photo saved to Photos',
    );
  }

  toggleRecording() {
    if (this.recording) {
      this.stopRecording();
      return;
    }
    if (this.status !== 'ready' || !this.#stream || !this.#video) return;
    if (!window.MediaRecorder) {
      this.notify('Video recording is not supported in this browser');
      return;
    }
    const mimeType = recordingMime();
    if (!mimeType) {
      this.notify('Video recording is not supported in this browser');
      return;
    }
    this.#chunks = [];
    this.#recorderStartedAt = Date.now();
    this.#recorderSize = { width: this.#video.videoWidth, height: this.#video.videoHeight };
    this.recordedSeconds = 0;
    const active = new MediaRecorder(this.#stream, { mimeType, videoBitsPerSecond: 3_000_000 });
    this.#recorder = active;
    active.onerror = () => this.notify('Recording stopped unexpectedly');
    active.ondataavailable = event => {
      if (event.data?.size) this.#chunks.push(event.data);
    };
    active.onstop = async () => {
      const chunks = this.#chunks;
      this.#chunks = [];
      if (active._discard) return;
      const blob = new Blob(chunks, { type: active.mimeType || mimeType });
      if (!blob.size) {
        this.notify('The recording was empty');
        return;
      }
      this.busy = true;
      this.requestUpdate();
      try {
        await this.persistCapture(
          {
            kind: 'video',
            dataUrl: await blobToDataUrl(blob),
            width: this.#recorderSize.width,
            height: this.#recorderSize.height,
            durationSeconds: Math.min(
              MAX_RECORDING_SECONDS,
              Math.max(1, Math.round((Date.now() - this.#recorderStartedAt) / 1000)),
            ),
          },
          'Clip saved to Photos',
        );
      } catch (caught) {
        this.notify(caught?.message || 'Could not save the clip');
      } finally {
        if (!this.#disposed) {
          this.busy = false;
          this.requestUpdate();
        }
      }
    };
    active.start(250);
    this.recording = true;
    this.requestUpdate();
    this.#recorderTimer = window.setInterval(() => {
      const seconds = Math.floor((Date.now() - this.#recorderStartedAt) / 1000);
      this.recordedSeconds = Math.min(MAX_RECORDING_SECONDS, seconds);
      this.requestUpdate();
      if (seconds >= MAX_RECORDING_SECONDS) this.stopRecording();
    }, 250);
  }

  changeMode() {
    if (this.recording) this.stopRecording({ discard: true });
    this.mode = this.mode === 'Photo' ? 'Video' : 'Photo';
    this.requestUpdate();
  }

  switchCamera() {
    if (this.devices.length < 2) return;
    if (this.recording) this.stopRecording({ discard: true });
    const current = this.devices.findIndex(device => device.deviceId === this.activeDevice);
    const next = this.devices[(current + 1 + this.devices.length) % this.devices.length];
    this.startCamera(next.deviceId);
  }

  async toggleTorch() {
    if (!this.torchSupported) {
      this.notify('This camera has no flash control');
      return;
    }
    const track = this.#stream?.getVideoTracks?.()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !this.torchOn }] });
      this.torchOn = !this.torchOn;
      this.requestUpdate();
    } catch {
      this.notify('Could not change the flash');
    }
  }

  openGallery() {
    this.stopStream();
    if (this.onLaunch) this.onLaunch('photos');
    else this.onClose?.();
  }

  shoot() {
    if (this.mode === 'Video') this.toggleRecording();
    else this.capturePhoto();
  }

  get statusTitle() {
    if (this.status === 'denied') return 'Camera access is blocked';
    if (this.status === 'missing') return 'No camera found';
    if (this.status === 'unsupported') return 'Camera not available';
    if (this.status === 'error') return 'Camera unavailable';
    return 'Starting camera…';
  }

  get statusText() {
    if (this.status === 'denied') return 'Allow camera access for this site in your browser, then try again.';
    if (this.status === 'missing') return 'Connect a camera and try again.';
    if (this.status === 'unsupported') return 'This browser does not expose a camera to web apps.';
    if (this.status === 'error') return this.error;
    return 'Your browser may ask for permission first.';
  }

  render() {
    const latest = this.lastCapture;
    return html`
      <div class="camera-view">
        <div class="camera-top">
          <button @click=${() => this.onBack?.()} aria-label="Close camera">${icon('x')}</button>
          <span class="camera-mode-label">${this.recording ? 'REC' : this.mode.toUpperCase()}</span>
          <button @click=${() => this.openGallery()} aria-label="Open gallery">${icon('images')}</button>
        </div>
        <div class=${`camera-scene ${this.status === 'ready' ? 'camera-scene-live' : ''}`}>
          <video
            ${ref(element => {
              this.#video = element;
              if (this.#stream) {
                element.srcObject = this.#stream;
                element.play().catch(() => undefined);
              }
            })}
            class=${`camera-video ${this.mirrored ? 'mirrored' : ''}`}
            autoplay
            playsinline
            muted
            aria-label="Camera preview"
          ></video>
          ${this.status !== 'ready'
            ? html`
                <div class="camera-status">
                  <span class="camera-status-icon">
                    ${this.status === 'starting'
                      ? icon('loader-circle', 26, { className: 'camera-spin' })
                      : icon('camera-off', 26)}
                  </span>
                  <b>${this.statusTitle}</b>
                  <small>${this.statusText}</small>
                  ${this.status === 'starting'
                    ? nothing
                    : html`
                        <div class="camera-status-actions">
                          <button type="button" @click=${() => this.startCamera()}>
                            ${icon('refresh-cw', 15)} Try again
                          </button>
                          <button type="button" @click=${() => this.openGallery()}>Open Photos</button>
                        </div>
                      `}
                </div>
              `
            : html`<span class="camera-device-chip">${this.deviceLabel}</span>`}
          ${this.flash ? html`<div class="camera-flash"></div>` : nothing}
        </div>
        <div class="camera-tools">
          <button
            type="button"
            class=${this.torchOn ? 'camera-tool-on' : ''}
            @click=${() => this.toggleTorch()}
            ?disabled=${!this.torchSupported}
            title=${this.torchSupported ? (this.torchOn ? 'Turn flash off' : 'Turn flash on') : 'Flash is not available on this camera'}
            aria-label=${this.torchOn ? 'Turn flash off' : 'Turn flash on'}
          >${icon('zap')}</button>
          <span class="camera-lens">
            ${this.recording ? formatDuration(this.recordedSeconds) : this.mode === 'Video' ? 'READY' : '1×'}
          </span>
          <button
            type="button"
            @click=${() => this.switchCamera()}
            ?disabled=${this.devices.length < 2}
            aria-label="Switch camera"
            title=${this.devices.length > 1 ? `Switch camera (${this.deviceLabel})` : 'Only one camera is connected'}
          >${icon('switch-camera')}</button>
        </div>
        <div class="camera-shutter-row">
          <button type="button" class="camera-gallery" @click=${() => this.openGallery()} aria-label="Open gallery">
            ${latest?.thumb || (latest?.type !== 'video' && latest?.src)
              ? html`<img src=${latest.thumb ?? latest.src} alt="Latest photo" />`
              : icon('video', 19)}
          </button>
          <button
            type="button"
            class=${`shutter ${this.recording ? 'shutter-recording' : ''}`}
            @click=${() => this.shoot()}
            ?disabled=${this.status !== 'ready' || this.busy}
            aria-label=${this.mode === 'Video' ? (this.recording ? 'Stop recording' : 'Start recording') : 'Take photo'}
          ></button>
          <button type="button" class="camera-mode-toggle" @click=${() => this.changeMode()}>
            ${this.recording ? 'Stop' : this.mode === 'Photo' ? 'Video' : 'Photo'}
          </button>
        </div>
        ${this.toast ? html`<div class="toast-note">${this.toast}</div>` : nothing}
        ${this.busy
          ? html`<div class="camera-saving">${icon('loader-circle', 16, { className: 'camera-spin' })} Saving to Photos…</div>`
          : nothing}
      </div>
    `;
  }
}

define('orbit-app-camera', CameraApp);
