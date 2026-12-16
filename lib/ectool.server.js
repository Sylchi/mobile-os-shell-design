import { spawnSync } from './quickjs.manifest.js';

function run(args, { sudo = true, timeout = 5000 } = {}) {
  const cmd = sudo ? ['sudo', '-n', 'ectool', ...args] : ['ectool', ...args];
  const r = spawnSync(cmd, { timeout });
  const out = String(r.stdout || '').trim();
  const err = String(r.stderr || '').trim();
  return { ok: r.ok, status: r.status ?? r.exitCode ?? -1, out, err, cmd };
}

function pickRun(args, opts) {
  const direct = run(args, { ...opts, sudo: false });
  if (direct.ok) return direct;
  const sudo = run(args, { ...opts, sudo: true });
  if (sudo.ok) return sudo;
  return sudo.err || sudo.out ? sudo : direct;
}

export function readEcBattery() {
  const r = pickRun(['battery']);
  if (!r.ok) return { ok: false, error: r.err || r.out || 'ectool battery failed', source: 'ectool' };
  const lines = r.out.split(/\r?\n/);
  const get = (re) => {
    const line = lines.find((l) => re.test(l));
    if (!line) return null;
    const m = line.match(/(-?\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : null;
  };
  const flagLine = lines.find((l) => /Flags\s+/i.test(l)) || '';
  const flags = (flagLine.match(/0x[0-9a-f]+/i) || [null])[0];
  const presentMv = get(/Present voltage\s+(-?\d+)/i);
  const designVoltage = get(/Design output voltage\s+(-?\d+)/i);
  const remaining = get(/Remaining capacity\s+(-?\d+)/i);
  const full = get(/Last full charge:\s+(-?\d+)/i);
  const current = get(/Present current\s+(-?\d+)/i);
  const desiredCurrent = get(/Desired current\s+(-?\d+)/i);
  const acPresent = /AC_PRESENT/i.test(flagLine) || /AC_PRESENT/i.test(r.out);
  const charging = /CHARGING/i.test(flagLine);
  const discharging = /DISCHARGING/i.test(flagLine);
  const percent = full > 0 && remaining != null ? Math.max(0, Math.min(100, Math.round((remaining / full) * 100))) : null;
  let status = 'Unknown';
  if (acPresent && !discharging) status = percent === 100 ? 'Full' : 'AC';
  if (charging) status = 'Charging';
  if (discharging) status = 'Discharging';
  if (!acPresent && presentMv > 0) status = 'Discharging';
  return {
    ok: true,
    source: 'ectool',
    present: acPresent || presentMv > 0 || remaining > 0 || full > 0,
    percent,
    status,
    acPresent,
    charging,
    discharging,
    currentMa: current,
    desiredCurrentMa: desiredCurrent,
    remainingMah: remaining,
    fullMah: full,
    voltageMv: presentMv,
    designVoltageMv: designVoltage,
    flags,
    raw: r.out,
  };
}

export function readKeyboardBacklight() {
  const r = pickRun(['pwmgetkblight']);
  if (!r.ok) return { ok: false, source: 'ectool', error: r.err || r.out || 'ectool pwmgetkblight failed' };
  const m = r.out.match(/Current keyboard backlight percent:\s*(\d+)/i) || r.out.match(/(\d+)\s*%?/);
  const percent = m ? Math.max(0, Math.min(100, Number(m[1]))) : null;
  return { ok: percent != null, source: 'ectool', percent, raw: r.out, error: percent == null ? 'parse failed' : undefined };
}

export function setKeyboardBacklight(percent) {
  const value = Math.max(0, Math.min(100, Math.round(Number(percent))));
  if (!Number.isFinite(value)) return { ok: false, error: 'percent must be a number', code: 'BAD_VALUE' };
  const r = pickRun(['pwmsetkblight', String(value)]);
  if (!r.ok) return { ok: false, source: 'ectool', error: r.err || r.out || 'ectool pwmsetkblight failed', code: 'FAILED', percent: value };
  return { ok: true, source: 'ectool', percent: value, raw: r.out };
}

export function ectoolAvailable() {
  const r = pickRun(['version']);
  return { ok: r.ok, out: r.out, err: r.err || r.out };
}
