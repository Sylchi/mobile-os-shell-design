import { sendJson, readJson, wantMethod } from '../http.mjs';
import { readKeyboardBacklightState, setKeyboardBacklightState, BrightnessError } from '../../lib/system-core.mjs';
import { readKeyboardLayout, setKeyboardLayout, listKeyboardLayouts } from '../../lib/keyboard.server.js';

export async function handleKeyboard(req, res, url) {
  const path = url.pathname;

  if (path === '/api/input/keyboard/backlight') {
    if (req.method === 'GET') {
      const state = await readKeyboardBacklightState();
      if (!state.ok) { sendJson(res, 503, { error: state.error || 'Keyboard backlight unavailable' }); return; }
      sendJson(res, 200, state);
      return;
    }
    if (!wantMethod(req, res, 'GET', 'POST')) return;
    let percent;
    try {
      const body = await readJson(req);
      percent = Number(body.percent);
    } catch {
      sendJson(res, 400, { error: 'A JSON body with a numeric percent is required' });
      return;
    }
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      sendJson(res, 400, { error: 'Percent must be between 0 and 100' });
      return;
    }
    try {
      const state = await setKeyboardBacklightState(percent);
      sendJson(res, 200, state);
    } catch (error) {
      if (error instanceof BrightnessError) {
        sendJson(res, error.code === 'PERMISSION' ? 403 : 400, { error: error.message, code: error.code });
        return;
      }
      sendJson(res, 500, { error: String(error?.message ?? error) });
    }
    return;
  }

  if (path === '/api/input/keyboard/layout') {
    if (req.method === 'GET') {
      const state = readKeyboardLayout();
      if (!state.ok) { sendJson(res, 503, { error: state.error || 'Keyboard layout unavailable' }); return; }
      sendJson(res, 200, state);
      return;
    }
    if (!wantMethod(req, res, 'GET', 'POST')) return;
    let layout = '';
    try {
      const body = await readJson(req);
      layout = String(body.layout || '').trim();
    } catch {
      sendJson(res, 400, { error: 'A JSON body with layout is required' });
      return;
    }
    if (!layout) { sendJson(res, 400, { error: 'layout is required' }); return; }
    const result = setKeyboardLayout(layout);
    if (!result.ok) { sendJson(res, result.code === 'BAD_LAYOUT' ? 400 : 500, { error: result.error, code: result.code }); return; }
    sendJson(res, 200, result);
    return;
  }

  if (path === '/api/input/keyboard/layouts') {
    if (!wantMethod(req, res, 'GET')) return;
    const result = listKeyboardLayouts();
    if (!result.ok) { sendJson(res, 503, { error: result.error }); return; }
    sendJson(res, 200, result);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}
