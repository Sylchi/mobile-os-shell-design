import { spawnSync } from './quickjs.manifest.js';
import { std } from './quickjs.manifest.js';

function run(cmd, timeout = 4000) {
  const r = spawnSync(cmd, { timeout });
  return {
    ok: r.ok,
    status: r.status ?? r.exitCode ?? -1,
    out: String(r.stdout || '').trim(),
    err: String(r.stderr || '').trim(),
    cmd,
  };
}

function parseLocalectlStatus(text) {
  const get = (re) => {
    const m = text.match(re);
    return m ? m[1].trim() : null;
  };
  return {
    source: 'localectl',
    layout: get(/X11 Layout:\s*(\S+)/i) || get(/VC Keymap:\s*(\S+)/i),
    model: get(/X11 Model:\s*(.+)/i),
    variant: get(/X11 Variant:\s*(\S+)/i),
    options: get(/X11 Options:\s*(.+)/i),
    vcKeymap: get(/VC Keymap:\s*(\S+)/i),
    raw: text,
  };
}

export function readKeyboardLayout() {
  const r = run(['localectl', 'status']);
  if (!r.ok) return { ok: false, error: r.err || r.out || 'localectl status failed' };
  return { ok: true, ...parseLocalectlStatus(r.out) };
}

export function setKeyboardLayout(layout) {
  const value = String(layout || '').trim();
  if (!/^[A-Za-z0-9,_-]+$/.test(value)) {
    return { ok: false, error: 'Invalid layout', code: 'BAD_LAYOUT' };
  }
  const args = ['localectl', 'set-x11-keymap', value];
  const r = run(['sudo', '-n', ...args]);
  if (!r.ok) {
    return { ok: false, error: r.err || r.out || 'localectl set-x11-keymap failed', code: 'FAILED', layout: value };
  }
  // Best-effort: apply to running Hyprland session too.
  const hypr = run(['hyprctl', 'keyword', 'input:kb_layout', value]);
  const current = readKeyboardLayout();
  return { ok: true, layout: value, applied: current.ok ? current.layout : value, hyprland: { ok: hypr.ok, out: hypr.out, err: hypr.err } };
}

export function listKeyboardLayouts() {
  // localectl list-x11-keymap-layouts is the real source; keep small/cached by caller.
  const r = run(['localectl', 'list-x11-keymap-layouts']);
  if (!r.ok) return { ok: false, error: r.err || r.out || 'localectl list-x11-keymap-layouts failed', layouts: [] };
  const layouts = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return { ok: true, layouts };
}
