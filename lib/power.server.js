import { busctlSystem, dbusCall, dbusGetProperty } from './dbus.server.js';
import { readKeyboardBacklight as readKeyboardBacklightEc, setKeyboardBacklight as setKeyboardBacklightEc, readEcBattery } from './ectool.server.js';

const UPOWER = 'org.freedesktop.UPower';
const DISPLAY = '/org/freedesktop/UPower/devices/DisplayDevice';
const KBD_ROOT = '/org/freedesktop/UPower/KbdBacklight';
const IF_DEV = 'org.freedesktop.UPower.Device';
const IF_KBD = 'org.freedesktop.UPower.KbdBacklight';

const STATE_MAP = {
  0: 'Unknown',
  1: 'Charging',
  2: 'Discharging',
  3: 'Empty',
  4: 'Fully charged',
  5: 'Pending charge',
  6: 'Pending discharge',
};

function findKbdBacklightPath() {
  const direct = dbusCall(UPOWER, KBD_ROOT, IF_KBD, 'GetMaxBrightness');
  if (direct.ok) return KBD_ROOT;
  const tree = busctlSystem(['tree', '--list', UPOWER]);
  if (!tree.ok) return null;
  const line = tree.out.split(/\r?\n/).map((s) => s.trim()).find((s) => s.startsWith('/org/freedesktop/UPower/KbdBacklight/'));
  return line || null;
}

export function readBatteryStatus() {
  const pct = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'Percentage');
  const state = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'State');
  const energy = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'Energy');
  const energyFull = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'EnergyFull');
  const energyRate = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'EnergyRate');
  const online = dbusGetProperty(UPOWER, '/org/freedesktop/UPower/devices/line_power_ACAD', IF_DEV, 'Online');

  const hasUseful = pct.ok && Number(pct.value) > 0;
  if (hasUseful) {
    const stateNum = state.ok ? Number(state.value) : 0;
    return {
      ok: true,
      source: 'dbus:upower',
      present: true,
      percent: Math.round(Number(pct.value)),
      status: STATE_MAP[stateNum] || 'Unknown',
      state: stateNum,
      acPresent: online.ok ? !!online.value : null,
      energyWh: energy.ok ? Number(energy.value) : null,
      energyFullWh: energyFull.ok ? Number(energyFull.value) : null,
      energyRateW: energyRate.ok ? Number(energyRate.value) : null,
    };
  }

  const ec = readEcBattery();
  if (ec.ok) return { ...ec, ok: true };
  return { ok: false, source: 'dbus:upower', error: pct.error || state.error || 'UPower unavailable', ecError: ec.error };
}

export function readKeyboardBacklightStatus() {
  const path = findKbdBacklightPath();
  if (path) {
    const cur = dbusCall(UPOWER, path, IF_KBD, 'GetBrightness');
    const max = dbusCall(UPOWER, path, IF_KBD, 'GetMaxBrightness');
    if (cur.ok && max.ok) {
      const maxN = Number(max.value);
      const curN = Number(cur.value);
      const percent = maxN > 0 ? Math.round((curN / maxN) * 100) : null;
      return { ok: percent != null, source: 'dbus:upower', path, percent, current: curN, max: maxN };
    }
  }
  const ec = readKeyboardBacklightEc();
  if (ec.ok) return { ...ec, path: null };
  return { ok: false, source: 'dbus:upower', error: ec.error || 'keyboard backlight unavailable' };
}

export function setKeyboardBacklightStatus(percent) {
  const value = Math.max(0, Math.min(100, Math.round(Number(percent))));
  if (!Number.isFinite(value)) return { ok: false, error: 'percent must be a number', code: 'BAD_VALUE' };
  const path = findKbdBacklightPath();
  if (path) {
    const max = dbusCall(UPOWER, path, IF_KBD, 'GetMaxBrightness');
    const maxN = max.ok ? Number(max.value) : 100;
    const raw = maxN === 100 ? value : Math.round((value / 100) * maxN);
    const r = dbusCall(UPOWER, path, IF_KBD, 'SetBrightness', 'i', [raw]);
    if (r.ok) {
      const after = readKeyboardBacklightStatus();
      // Some systems accept call but don't change (observed on root object) - verify.
      if (after.ok && after.percent === value) return { ok: true, source: 'dbus:upower', path, percent: value, rawValue: raw };
      // fall through to ectool
    }
  }
  const ec = setKeyboardBacklightEc(value);
  if (ec.ok) return { ...ec, fallback: 'ectool' };
  return ec;
}

export function readScreenBacklightLogind(device = 'amdgpu_bl1') {
  // logind has no GetBrightness; read sysfs for state, use logind for setting.
  return { ok: false, error: 'logind has no brightness getter; use sysfs read + logind set' };
}

/**
 * The active seat-backed logind session path.
 *
 * `/org/freedesktop/login1/session/auto` is resolved from the caller's login
 * session. A Nomad raw_exec task is not part of one, so `auto` is an unknown
 * object there. Ask logind for its session list and use the seated session
 * instead; this also works when the shell is launched from a system service.
 */
function activeSessionPath() {
  const r = busctlSystem([
    'call',
    'org.freedesktop.login1',
    '/org/freedesktop/login1',
    'org.freedesktop.login1.Manager',
    'ListSessions',
  ]);
  if (!r.ok) return null;
  const sessions = [];
  const tuple = /"([^"]*)"\s+(\d+)\s+"([^"]*)"\s+"([^"]*)"\s+"([^"]*)"/g;
  let match;
  while ((match = tuple.exec(r.out))) {
    const [, id, uid, user, seat, path] = match;
    sessions.push({ id, uid: Number(uid), user, seat, path });
  }
  const seated = sessions.filter(session => session.seat && session.path);
  return (seated.at(-1) ?? sessions.at(-1))?.path ?? null;
}

export function setScreenBacklightLogind(percent, device = 'amdgpu_bl1', max = 65535) {
  const value = Math.max(1, Math.min(100, Math.round(Number(percent))));
  if (!Number.isFinite(value)) return { ok: false, error: 'percent must be a number', code: 'BAD_VALUE' };
  const raw = Math.max(1, Math.round((value / 100) * max));
  const session = activeSessionPath();
  if (!session) return { ok: false, error: 'No active logind session', code: 'FAILED', source: 'dbus:logind' };
  const r = dbusCall('org.freedesktop.login1', session, 'org.freedesktop.login1.Session', 'SetBrightness', 'ssu', ['backlight', device, String(raw)]);
  if (!r.ok) return { ok: false, error: r.error || 'logind SetBrightness failed', code: 'FAILED', source: 'dbus:logind' };
  return { ok: true, source: 'dbus:logind', percent: value, raw, device };
}
