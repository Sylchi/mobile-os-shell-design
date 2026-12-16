import { std, os as osmod, readTextFile, writeTextFile, exists, platform, listDir, spawnSync } from './quickjs.manifest.js';

/*
 * The small host bridge the browser cannot replace on its own: screen
 * backlight, battery state and basic host facts. Everything here is sysfs
 * first, then the freedesktop D-Bus APIs through `busctl` (logind for the
 * backlight, UPower for the battery) so the kiosk does not need root.
 */

const constants = { R_OK: 4, W_OK: 2, X_OK: 1, F_OK: 0 };
const fs = {
  access: async (p) => {
    if (!exists(p)) {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    }
  },
  writeFile: async (p, data) => writeTextFile(p, String(data)),
};
const os = {
  hostname: () => platform.env('HOSTNAME') || readTextFile('/etc/hostname').trim() || 'orbit',
  platform: () => 'linux',
  release: () => {
    try {
      return readTextFile('/proc/sys/kernel/osrelease').trim();
    } catch {
      return 'unknown';
    }
  },
  arch: () => {
    try {
      const u = osmod.uname?.();
      return u?.machine || 'x86_64';
    } catch {
      return 'x86_64';
    }
  },
  uptime: () => {
    try {
      return Number(readTextFile('/proc/uptime').split(' ')[0]);
    } catch {
      return 0;
    }
  },
  loadavg: () => {
    try {
      return readTextFile('/proc/loadavg').trim().split(/\s+/).slice(0, 3).map(Number);
    } catch {
      return [0, 0, 0];
    }
  },
  cpus: () => {
    try {
      const n = readTextFile('/proc/cpuinfo').match(/^processor/gm);
      return (n || []).map(() => ({}));
    } catch {
      return [{}];
    }
  },
};

const POWER_SUPPLY = '/sys/class/power_supply';
const BACKLIGHT = '/sys/class/backlight';
const THERMAL = '/sys/class/thermal';

function busctl(args) {
  try {
    const r = spawnSync(['busctl', '--system', ...args], { timeout: 4000 });
    return { ok: Boolean(r.ok), out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
  } catch (error) {
    return { ok: false, out: '', err: String(error?.message || error) };
  }
}

function parseBusctlValue(text) {
  const s = String(text || '').trim();
  let m = s.match(/^[a-z]+\s+(-?\d+(?:\.\d+)?)$/i);
  if (m) return Number(m[1]);
  m = s.match(/^[a-z]+\s+(true|false)$/i);
  if (m) return m[1].toLowerCase() === 'true';
  m = s.match(/^[a-z]+\s+"(.*)"$/s);
  if (m) return m[1];
  m = s.match(/^"(.*)"$/s);
  if (m) return m[1];
  return s;
}

function dbusGetProperty(service, objectPath, iface, prop) {
  const r = busctl(['get-property', service, objectPath, iface, prop]);
  if (!r.ok) return { ok: false, error: r.err || 'dbus get-property failed' };
  return { ok: true, value: parseBusctlValue(r.out) };
}

function dbusCall(service, objectPath, iface, method, signature = '', args = []) {
  const r = busctl(['call', service, objectPath, iface, method, signature, ...args.map(String)]);
  if (!r.ok) return { ok: false, error: r.err || 'dbus call failed' };
  return { ok: true, raw: r.out, value: parseBusctlValue(r.out) };
}

async function readText(path) {
  try {
    return (await Promise.resolve(readTextFile(path))).trim();
  } catch {
    return null;
  }
}

async function readNumber(path) {
  const text = await readText(path);
  if (text === null) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function listDirSafe(path) {
  try {
    return listDir(path).filter((n) => n !== '.' && n !== '..');
  } catch {
    return [];
  }
}

async function findBacklight() {
  const devices = listDirSafe(BACKLIGHT);
  for (const device of devices) {
    const max = await readNumber(`${BACKLIGHT}/${device}/max_brightness`);
    if (max && max > 0) return { device, path: `${BACKLIGHT}/${device}/brightness`, max };
  }
  return null;
}

export async function readBacklight() {
  const found = await findBacklight();
  if (!found) return { device: null, current: null, max: null, percent: null, writable: false };
  const current = await readNumber(found.path);
  let writable = false;
  try {
    await fs.access(found.path, constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  const percent = current === null ? null : Math.round((current / found.max) * 100);
  return { device: found.device, current, max: found.max, percent, writable };
}

/** UPower fallback when no battery appears in sysfs. */
function readUpowerBattery(acPresent) {
  const UPOWER = 'org.freedesktop.UPower';
  const DISPLAY = '/org/freedesktop/UPower/devices/DisplayDevice';
  const IF_DEV = 'org.freedesktop.UPower.Device';
  const STATE_MAP = {
    0: 'Unknown',
    1: 'Charging',
    2: 'Discharging',
    3: 'Empty',
    4: 'Fully charged',
    5: 'Pending charge',
    6: 'Pending discharge',
  };
  const pct = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'Percentage');
  if (!pct.ok || !(Number(pct.value) > 0)) {
    return { ok: false, present: false, percent: null, status: null, source: 'upower', error: pct.error };
  }
  const state = dbusGetProperty(UPOWER, DISPLAY, IF_DEV, 'State');
  const stateNum = state.ok ? Number(state.value) : 0;
  const status = STATE_MAP[stateNum] || 'Unknown';
  return {
    ok: true,
    present: true,
    percent: Math.round(Number(pct.value)),
    status,
    charging: stateNum === 1,
    state: stateNum,
    acPresent: acPresent ?? null,
    source: 'upower',
  };
}

async function readBattery() {
  const entries = listDirSafe(POWER_SUPPLY);
  let acPresent = null;
  for (const entry of entries) {
    const type = await readText(`${POWER_SUPPLY}/${entry}/type`);
    if (!type) continue;
    const lower = type.toLowerCase();
    if (lower === 'mains' || /^(ac|adp)/i.test(entry)) {
      const online = await readNumber(`${POWER_SUPPLY}/${entry}/online`);
      if (online !== null) acPresent = online === 1;
    }
  }
  for (const entry of entries) {
    const type = await readText(`${POWER_SUPPLY}/${entry}/type`);
    if (type?.toLowerCase() !== 'battery') continue;
    const percent = await readNumber(`${POWER_SUPPLY}/${entry}/capacity`);
    const status = await readText(`${POWER_SUPPLY}/${entry}/status`);
    if (percent !== null || status) {
      return {
        ok: true,
        present: true,
        percent,
        status,
        charging: /charg/i.test(status || ''),
        acPresent,
        source: 'sysfs',
        name: entry,
      };
    }
  }
  return readUpowerBattery(acPresent);
}

async function readMemory() {
  const text = await readText('/proc/meminfo');
  if (!text) return { totalBytes: null, availableBytes: null, usedPercent: null };
  const map = new Map();
  for (const line of text.split('\n')) {
    const match = line.match(/^(\w+):\s+(\d+)\s*kB/);
    if (match) map.set(match[1], Number(match[2]) * 1024);
  }
  const total = map.get('MemTotal') ?? null;
  const available = map.get('MemAvailable') ?? map.get('MemFree') ?? null;
  const usedPercent = total && available !== null ? Math.round(((total - available) / total) * 100) : null;
  return { totalBytes: total, availableBytes: available, usedPercent };
}

async function readLoad() {
  const text = await readText('/proc/loadavg');
  if (!text) return null;
  const value = Number(text.split(' ')[0]);
  return Number.isFinite(value) ? value : null;
}

async function readUptime() {
  const text = await readText('/proc/uptime');
  if (!text) return null;
  const value = Number(text.split(' ')[0]);
  return Number.isFinite(value) ? value : null;
}

async function readTemperature() {
  const zones = listDirSafe(THERMAL).filter((zone) => zone.startsWith('thermal_zone') && zone !== '.');
  let hottest = null;
  for (const zone of zones) {
    const raw = await readNumber(`${THERMAL}/${zone}/temp`);
    if (raw === null) continue;
    const celsius = raw > 200 ? raw / 1000 : raw;
    if (celsius > 0 && celsius < 150) hottest = hottest === null ? celsius : Math.max(hottest, celsius);
  }
  return hottest === null ? null : Math.round(hottest * 10) / 10;
}

export async function readSystemInfo() {
  const [battery, backlight, memory, load, temperatureC, host] = await Promise.all([
    readBattery().catch((error) => ({ ok: false, present: false, error: String(error?.message || error) })),
    readBacklight(),
    readMemory(),
    readLoad(),
    readTemperature(),
    Promise.resolve(os.hostname()).catch(() => 'orbit'),
  ]);
  return {
    host,
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    uptimeSeconds: os.uptime(),
    load,
    cores: os.cpus().length,
    memory,
    battery,
    backlight,
    temperatureC,
    collectedAt: new Date().toISOString(),
  };
}

export class BrightnessError extends Error {
  constructor(message, code = 'FAILED') {
    super(message);
    this.name = 'BrightnessError';
    this.code = code;
  }
}

function activeSessionPath() {
  const r = busctl(['call', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', 'ListSessions']);
  if (!r.ok) return null;
  const sessions = [];
  const tuple = /"([^"]*)"\s+(\d+)\s+"([^"]*)"\s+"([^"]*)"\s+"([^"]*)"/g;
  let match;
  while ((match = tuple.exec(r.out))) {
    const [, id, uid, user, seat, path] = match;
    sessions.push({ id, uid: Number(uid), user, seat, path });
  }
  const seated = sessions.filter((session) => session.seat && session.path);
  return (seated.at(-1) ?? sessions.at(-1))?.path ?? null;
}

function setScreenBacklightLogind(percent, device, max) {
  const session = activeSessionPath();
  if (!session) return { ok: false, error: 'No active logind session' };
  const raw = Math.max(1, Math.round((percent / 100) * max));
  const r = dbusCall('org.freedesktop.login1', session, 'org.freedesktop.login1.Session', 'SetBrightness', 'ssu', ['backlight', device, String(raw)]);
  if (!r.ok) return { ok: false, error: r.error || 'logind SetBrightness failed' };
  return { ok: true };
}

export async function writeBrightnessPercent(percent) {
  const found = await findBacklight();
  if (!found) throw new BrightnessError('No backlight device found', 'NO_DEVICE');
  const n = Number(percent);
  if (!Number.isFinite(n) || n < 1 || n > 100) throw new BrightnessError('Percent must be between 1 and 100', 'BAD_VALUE');
  const value = Math.max(1, Math.min(100, Math.round(n)));

  // Standard: logind session D-Bus (works for the active user, no root).
  const logind = setScreenBacklightLogind(value, found.device, found.max);
  if (logind.ok) return readBacklight();

  // Direct sysfs (works when writable/root).
  const raw = Math.max(1, Math.round((value / 100) * found.max));
  try {
    await fs.writeFile(found.path, String(raw));
    return readBacklight();
  } catch (error) {
    const code = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'PERMISSION' : 'FAILED';
    throw new BrightnessError(`Could not write backlight (${code.toLowerCase()}); logind: ${logind.error || 'failed'}`, code);
  }
}
