import { std } from './quickjs.manifest.js';
import { os as osmod } from './quickjs.manifest.js';
import { readTextFile, writeTextFile, exists, platform, listDir } from './quickjs.manifest.js'
import { readKeyboardLayout } from './keyboard.server.js'
import { readBatteryStatus, readKeyboardBacklightStatus, setKeyboardBacklightStatus, setScreenBacklightLogind } from './power.server.js'
const constants = { R_OK: 4, W_OK: 2, X_OK: 1, F_OK: 0 }
const fs = {
  readFile: async (p, enc) => { const t = readTextFile(p); return enc ? t : new TextEncoder().encode(t); },
  writeFile: async (p, data) => { writeTextFile(p, typeof data === 'string' ? data : new TextDecoder().decode(data)); },
  access: async (p) => { if (!exists(p)) { const e = new Error('ENOENT'); e.code='ENOENT'; throw e; } },
  readdir: async (p) => listDir(p).filter(n=>n!=='.'&&n!=='..'),
  stat: async (p) => { const st = osmod.stat(p)[0] ?? osmod.stat(p); return { isDirectory: () => ((st.mode & 0o170000) === 0o040000) }; },
}
const os = {
  hostname: () => platform.env('HOSTNAME') || readTextFile('/etc/hostname').trim() || 'orbit',
  platform: () => 'linux',
  release: () => { try { return readTextFile('/proc/sys/kernel/osrelease').trim(); } catch { return 'unknown'; } },
  arch: () => { try { const u=osmod.uname?.(); return u?.machine || 'x86_64'; } catch { return 'x86_64'; } },
  uptime: () => { try { return Number(readTextFile('/proc/uptime').split(' ')[0]); } catch { return 0; } },
  loadavg: () => { try { return readTextFile('/proc/loadavg').trim().split(/\s+/).slice(0,3).map(Number); } catch { return [0,0,0]; } },
  totalmem: () => { try { const m=readTextFile('/proc/meminfo').match(/MemTotal:\s+(\d+)/); return m?Number(m[1])*1024:0; } catch { return 0; } },
  freemem: () => { try { const m=readTextFile('/proc/meminfo').match(/MemAvailable:\s+(\d+)/); return m?Number(m[1])*1024:0; } catch { return 0; } },
  cpus: () => { try { const n=readTextFile('/proc/cpuinfo').match(/^processor/gm); return (n||[]).map(()=>({})); } catch { return [{}]; } },
}

const POWER_SUPPLY = '/sys/class/power_supply'
const BACKLIGHT = '/sys/class/backlight'
const THERMAL = '/sys/class/thermal'

async function readText(path) {
  try {
    return (await fs.readFile(path, 'utf8')).trim()
  } catch {
    return null
  }
}

/**
 * The host name as seen from inside a container. `os.hostname()` returns the
 * container ID there, so the compose stack mounts the host's /etc/hostname and
 * points this variable at it.
 */
async function readHostname() {
  const file = (std.getenv('ORBIT_HOSTNAME_FILE'))
  if (file) {
    const value = await readText(file)
    if (value) return value.split('\n')[0].trim()
  }
  return os.hostname()
}

async function readNumber(path) {
  const text = await readText(path)
  if (text === null) return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

async function listDirSafe(path) {
  try {
    return listDir(path).filter((n) => n !== '.' && n !== '..')
  } catch {
    return []
  }
}

async function findBacklight() {
  const devices = await listDirSafe(BACKLIGHT)
  for (const device of devices) {
    const max = await readNumber(`${BACKLIGHT}/${device}/max_brightness`)
    if (max && max > 0) return { device, path: `${BACKLIGHT}/${device}/brightness`, max }
  }
  return null
}

export async function readBacklight() {
  const found = await findBacklight()
  if (!found) return { device: null, current: null, max: null, percent: null, writable: false }
  const current = await readNumber(found.path)
  let writable = false
  try {
    await fs.access(found.path, constants.W_OK)
    writable = true
  } catch {
    writable = false
  }
  const percent = current === null ? null : Math.round((current / found.max) * 100)
  return { device: found.device, current, max: found.max, percent, writable }
}

async function readBattery() {
  const entries = await listDirSafe(POWER_SUPPLY)
  for (const entry of entries) {
    const type = await readText(`${POWER_SUPPLY}/${entry}/type`)
    if (type?.toLowerCase() !== 'battery') continue
    const percent = await readNumber(`${POWER_SUPPLY}/${entry}/capacity`)
    const status = await readText(`${POWER_SUPPLY}/${entry}/status`)
    if (percent !== null || status) return { present: true, percent, status, source: 'sysfs', name: entry }
  }
  // Standard: UPower over DBus. Fallback: ectool (Framework EC).
  const b = readBatteryStatus()
  if (b.ok) return b
  return { present: false, percent: null, status: null, source: b.source || 'unknown', error: b.error }
}

export async function readKeyboardBacklightState() {
  const s = readKeyboardBacklightStatus()
  if (s.ok) return s
  // Final fallback: sysfs LED.
  const led = '/sys/class/leds/chromeos::kbd_backlight'
  const cur = await readNumber(`${led}/brightness`)
  const max = await readNumber(`${led}/max_brightness`)
  if (cur === null || !max) return { ok: false, error: s.error || 'keyboard backlight unavailable' }
  return { ok: true, source: 'sysfs', percent: Math.round((cur / max) * 100), current: cur, max }
}

export async function setKeyboardBacklightState(percent) {
  const value = Math.max(0, Math.min(100, Math.round(Number(percent))))
  if (!Number.isFinite(value)) throw new BrightnessError('Percent must be between 0 and 100', 'BAD_VALUE')
  const r = setKeyboardBacklightStatus(value)
  if (r.ok) return readKeyboardBacklightState()
  throw new BrightnessError(r.error || 'Keyboard backlight unavailable', r.code || 'FAILED')
}

async function readMemory() {
  const text = await readText('/proc/meminfo')
  if (!text) return { totalBytes: null, availableBytes: null, usedPercent: null }
  const map = new Map()
  for (const line of text.split('\n')) {
    const match = line.match(/^(\w+):\s+(\d+)\s*kB/)
    if (match) map.set(match[1], Number(match[2]) * 1024)
  }
  const total = map.get('MemTotal') ?? null
  const available = map.get('MemAvailable') ?? map.get('MemFree') ?? null
  const usedPercent =
    total && available !== null ? Math.round(((total - available) / total) * 100) : null
  return { totalBytes: total, availableBytes: available, usedPercent }
}

async function readLoad() {
  const text = await readText('/proc/loadavg')
  if (!text) return null
  const value = Number(text.split(' ')[0])
  return Number.isFinite(value) ? value : null
}

async function readUptime() {
  const text = await readText('/proc/uptime')
  if (!text) return null
  const value = Number(text.split(' ')[0])
  return Number.isFinite(value) ? value : null
}

async function readTemperature() {
  const zones = (await listDirSafe(THERMAL)).filter(zone => zone.startsWith('thermal_zone'))
  let hottest = null
  for (const zone of zones) {
    const raw = await readNumber(`${THERMAL}/${zone}/temp`)
    if (raw === null) continue
    const celsius = raw > 200 ? raw / 1000 : raw
    if (celsius > 0 && celsius < 150) hottest = hottest === null ? celsius : Math.max(hottest, celsius)
  }
  return hottest === null ? null : Math.round(hottest * 10) / 10
}

export async function readSystemInfo() {
  const [hostname, battery, backlight, memory, load, temperatureC, keyboardBacklight, keyboard] = await Promise.all([
    readHostname(),
    readBattery(),
    readBacklight(),
    readMemory(),
    readLoad(),
    readTemperature(),
    readKeyboardBacklightState().catch((e) => ({ ok: false, error: String(e?.message || e) })),
    Promise.resolve().then(() => readKeyboardLayout()).catch((e) => ({ ok: false, error: String(e?.message || e) })),
  ])
  return {
    host: hostname,
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    uptimeSeconds: os.uptime(),
    load,
    cores: os.cpus().length,
    memory,
    battery,
    backlight,
    keyboardBacklight,
    keyboard,
    temperatureC,
    collectedAt: new Date().toISOString(),
  }
}

export class BrightnessError extends Error {
  constructor(message, code = 'FAILED') {
    super(message)
    this.name = 'BrightnessError'
    this.code = code
  }
}

export async function writeBrightnessPercent(percent) {
  const found = await findBacklight()
  if (!found) throw new BrightnessError('No backlight device found', 'NO_DEVICE')
  const n = Number(percent)
  if (!Number.isFinite(n) || n < 1 || n > 100) throw new BrightnessError('Percent must be between 1 and 100', 'BAD_VALUE')
  const value = Math.max(1, Math.min(100, Math.round(n)))

  // Standard: logind session D-Bus (works for active user session, no root).
  const logind = setScreenBacklightLogind(value, found.device, found.max)
  if (logind.ok) return readBacklight()

  // Direct sysfs (works when writable/root).
  const raw = Math.max(1, Math.round((value / 100) * found.max))
  try {
    await fs.writeFile(found.path, String(raw))
    return readBacklight()
  } catch (error) {
    const code = error?.code === 'EACCES' || error?.code === 'EPERM' ? 'PERMISSION' : 'FAILED'
    throw new BrightnessError(`Could not write backlight (${code.toLowerCase()}); logind: ${logind.error || 'failed'}`, code)
  }
}
