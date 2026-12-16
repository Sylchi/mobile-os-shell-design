import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sendJson, readJson, wantMethod } from '../http.mjs';
import { BrightnessError, readBacklight, readSystemInfo, writeBrightnessPercent } from '../../lib/system-core.mjs';

const exec = promisify(execFile);

// PipeWire/PulseAudio resolve the user session through XDG_RUNTIME_DIR; a
// kiosk session started outside a login shell may not export it.
function audioEnv() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  return { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}` };
}

async function runAudio(bin, args) {
  return await exec(bin, args, { timeout: 4_000, env: audioEnv() });
}

/** PulseAudio/PipeWire sink volume, through the first CLI present. */
async function readVolume() {
  for (const [bin, args, parse] of [
    ['/usr/bin/pactl', ['get-sink-volume', '@DEFAULT_SINK@'], text => {
      const match = /(\d+)%/.exec(text);
      return match ? Number(match[1]) : null;
    }],
    ['/usr/bin/wpctl', ['get-volume', '@DEFAULT_AUDIO_SINK@'], text => {
      const match = /Volume:\s*([\d.]+)/.exec(text);
      return match ? Math.round(Number(match[1]) * 100) : null;
    }],
  ]) {
    try {
      const { stdout } = await runAudio(bin, args);
      const percent = parse(stdout);
      if (percent != null) return { percent: Math.max(0, Math.min(100, percent)), sink: '@DEFAULT_SINK@' };
    } catch {
      // Try the next backend.
    }
  }
  return { percent: null, sink: null };
}

export async function handleVolume(req, res) {
  if (req.method === 'GET') {
    sendJson(res, 200, await readVolume());
    return;
  }
  if (!wantMethod(req, res, 'POST')) return;
  let percent;
  try {
    percent = Number((await readJson(req)).percent);
  } catch {
    sendJson(res, 400, { error: 'A JSON body with a numeric percent is required' });
    return;
  }
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    sendJson(res, 400, { error: 'Volume must be between 0 and 100' });
    return;
  }
  const target = `${Math.round(percent)}%`;
  for (const [bin, args] of [
    ['/usr/bin/pactl', ['set-sink-volume', '@DEFAULT_SINK@', target]],
    ['/usr/bin/wpctl', ['set-volume', '@DEFAULT_AUDIO_SINK@', target]],
  ]) {
    try {
      await runAudio(bin, args);
      const volume = await readVolume();
      if (volume.percent != null) {
        sendJson(res, 200, volume);
        return;
      }
    } catch {
      // Try the next backend.
    }
  }
  sendJson(res, 503, { error: 'No writable audio sink was found' });
}

export async function handleSystem(res) {
  sendJson(res, 200, await readSystemInfo());
}

export async function handleBrightness(req, res) {
  if (req.method === 'GET') {
    sendJson(res, 200, { backlight: await readBacklight() });
    return;
  }
  if (!wantMethod(req, res, 'POST')) return;

  let percent;
  try {
    const body = await readJson(req);
    percent = Number(body.percent);
  } catch {
    sendJson(res, 400, { error: 'A JSON body with a numeric percent is required' });
    return;
  }
  if (!Number.isFinite(percent) || percent < 1 || percent > 100) {
    sendJson(res, 400, { error: 'Percent must be between 1 and 100' });
    return;
  }

  try {
    const backlight = await writeBrightnessPercent(percent);
    sendJson(res, 200, { backlight });
  } catch (error) {
    if (error instanceof BrightnessError) {
      sendJson(res, error.code === 'PERMISSION' ? 403 : error.code === 'NO_DEVICE' ? 404 : 500, {
        error: error.message,
        code: error.code,
      });
      return;
    }
    throw error;
  }
}
