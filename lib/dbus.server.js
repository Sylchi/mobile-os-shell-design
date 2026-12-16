import { spawnSync } from './quickjs.manifest.js';

function run(cmd, timeout = 4000) {
  const r = spawnSync(cmd, { timeout });
  return {
    ok: r.ok,
    status: r.status ?? r.exitCode ?? -1,
    out: String(r.stdout || '').trim(),
    err: String(r.stderr || '').trim(),
  };
}

export function busctlSystem(args, timeout = 4000) {
  return run(['busctl', '--system', ...args], timeout);
}

export function busctlUser(args, timeout = 4000) {
  return run(['busctl', '--user', ...args], timeout);
}

// Parse simple busctl get-property/call outputs.
export function parseBusctlValue(text) {
  const s = String(text || '').trim();
  // e.g. 'i 100', 'd 0', 'u 1', 'b true', 's "foo"'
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

export function dbusGetProperty(service, objectPath, iface, prop) {
  const r = busctlSystem(['get-property', service, objectPath, iface, prop]);
  if (!r.ok) return { ok: false, error: r.err || r.out || 'dbus get-property failed' };
  return { ok: true, value: parseBusctlValue(r.out), raw: r.out };
}

export function dbusCall(service, objectPath, iface, method, signature = '', args = []) {
  const cmd = ['call', service, objectPath, iface, method, signature, ...args.map(String)];
  const r = busctlSystem(cmd);
  if (!r.ok) return { ok: false, error: r.err || r.out || 'dbus call failed', raw: r.out };
  return { ok: true, raw: r.out, value: parseBusctlValue(r.out) };
}
