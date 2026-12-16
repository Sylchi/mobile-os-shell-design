import { sendJson, readJson, wantMethod } from '../http.mjs';
import { BrightnessError, readBacklight, readSystemInfo, writeBrightnessPercent } from '../../lib/system-core.mjs';
import { scanHardware } from '../../lib/hardware.server.js';
import { getDb } from '../../lib/mongo.server.js';

/** Latest hardware snapshot stored by the device agent, if any. */
async function readHardwareSnapshot() {
  const db = await getDb();
  const doc = await db.collection('device_state').findOne({ _id: 'hardware' });
  if (!doc?.hardware) return null;
  return { ...doc.hardware, at: doc.hardware.at ?? doc.at ?? null, collectedBy: 'orbitd' };
}

export async function handleHardware(req, res, url) {
  if (!wantMethod(req, res, 'GET')) return;
  const refresh = url.searchParams.get('refresh') === '1';
  if (!refresh) {
    const snapshot = await readHardwareSnapshot().catch(() => null);
    if (snapshot) {
      sendJson(res, 200, snapshot);
      return;
    }
  }
  sendJson(res, 200, { ...(await scanHardware()), collectedBy: 'server' });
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
