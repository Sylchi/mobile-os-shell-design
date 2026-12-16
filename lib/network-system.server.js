/**
 * Real host networking for the shell's Wi-Fi and Bluetooth panels.
 *
 * The OS image runs iwd (iwctl) for wireless and BlueZ (bluetoothctl) for
 * Bluetooth; both daemons are reachable from the unprivileged `ken` account
 * the server runs as. Shelling out to the vendor CLIs keeps this module free
 * of extra native bindings and matches the runtime contract: the server owns
 * host access, the browser only sees JSON.
 *
 * Nothing here runs for anonymous callers: the routes check auth first.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const IWCTL = process.env.ORBIT_IWCTL || '/usr/bin/iwctl';
const BLUETOOTHCTL = process.env.ORBIT_BLUETOOTHCTL || '/usr/bin/bluetoothctl';
const WIFI_INTERFACE = process.env.ORBIT_WIFI_INTERFACE || 'wlan0';

const ANSI = /\u001b\[[0-9;]*m/g;
const clean = value => String(value ?? '').replace(ANSI, '').replace(/\r/g, '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class NetworkCommandError extends Error {
  constructor(message, status = 500, code = 'NETWORK_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function run(bin, args, { timeout = 12_000, maxBuffer = 512 * 1024 } = {}) {
  try {
    const { stdout = '', stderr = '' } = await exec(bin, args, {
      timeout,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { ok: true, stdout: clean(stdout), stderr: clean(stderr) };
  } catch (error) {
    return {
      ok: false,
      stdout: clean(error?.stdout),
      stderr: clean(error?.stderr || error?.message || 'Command failed'),
      code: error?.code ?? null,
    };
  }
}

function commandMissing(result) {
  return result?.code === 'ENOENT' || result?.code === 127;
}

/* ------------------------------------------------------------------ Wi-Fi */

const SECURITY_LABELS = {
  open: 'Open',
  psk: 'WPA2',
  sae: 'WPA3',
  owe: 'OWE',
  '8021x': 'Enterprise',
};

function securityLabel(value) {
  const key = String(value || '').toLowerCase();
  return SECURITY_LABELS[key] || (value ? String(value) : 'Unknown');
}

function parseStation(text) {
  const props = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z][A-Za-z0-9 .()/_-]*?)\s{2,}(.+?)\s*$/.exec(line);
    if (match) props.set(match[1].trim(), match[2].trim());
  }
  return props;
}

function parseAdapter(text) {
  for (const line of text.split('\n')) {
    const match = /^\s*(phy\d+)\s+(on|off)\b/.exec(line);
    if (match) return { phy: match[1], powered: match[2] === 'on' };
  }
  return null;
}

function parseNetworks(text) {
  const bySsid = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // "  >  Name                          psk                 ****"
    const match = /^(\s*>)?\s*(.+?)\s{2,}(open|psk|8021x|owe|sae)\s+(\*+)\s*$/.exec(line);
    if (!match) continue;
    const ssid = match[2].trim();
    if (!ssid) continue;
    const stars = match[4].length;
    bySsid.set(ssid, {
      ssid,
      security: securityLabel(match[3]),
      secure: match[3] !== 'open',
      signal: Math.max(1, Math.min(100, Math.round((stars / 4) * 100))),
      connected: Boolean(match[1]),
    });
  }
  return [...bySsid.values()].sort(
    (a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal || a.ssid.localeCompare(b.ssid),
  );
}

function rssiPercent(rssi) {
  const match = /-?\d+(?:\.\d+)?/.exec(String(rssi ?? ''));
  const value = match ? Number(match[0]) : NaN;
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(2 * (value + 100))));
}

async function knownSsids() {
  const result = await run(IWCTL, ['known-networks', 'list'], { timeout: 6_000 });
  if (!result.ok) return new Set();
  const names = new Set();
  for (const line of result.stdout.split('\n')) {
    const match = /^\s{2,}(\S.*?)\s{2,}(psk|open|8021x|owe|sae)\s*$/i.exec(line);
    if (match) names.add(match[1].trim());
  }
  return names;
}

export async function wifiStatus({ scan = false } = {}) {
  const [adapterResult, stationResult] = await Promise.all([
    run(IWCTL, ['adapter', 'list'], { timeout: 6_000 }),
    run(IWCTL, ['station', WIFI_INTERFACE, 'show'], { timeout: 6_000 }),
  ]);

  if (commandMissing(adapterResult) || commandMissing(stationResult)) {
    return {
      supported: false,
      powered: false,
      scanning: false,
      adapter: WIFI_INTERFACE,
      connected: null,
      networks: [],
      error: 'iwd (iwctl) is not installed on this host',
    };
  }

  if (scan) {
    await run(IWCTL, ['station', WIFI_INTERFACE, 'scan'], { timeout: 15_000 });
    // iwd reports results asynchronously; a short settle keeps the first scan
    // from rendering the stale list that was already cached by the daemon.
    await sleep(1_200);
  }

  const adapter = parseAdapter(adapterResult.stdout);
  const station = parseStation(stationResult.stdout);
  const state = station.get('State') || 'unknown';
  const connectedSsid = station.get('Connected network') || '';
  const networksResult = adapter?.powered === false
    ? { ok: false, stdout: '' }
    : await run(IWCTL, ['station', WIFI_INTERFACE, 'get-networks'], { timeout: 12_000 });
  const known = adapter?.powered === false ? new Set() : await knownSsids();
  const networks = parseNetworks(networksResult.stdout).map(network => ({
    ...network,
    connected: network.connected || network.ssid === connectedSsid,
    known: network.ssid === connectedSsid || known.has(network.ssid),
  }));

  const connected = connectedSsid
    ? {
        ssid: connectedSsid,
        state,
        security: station.get('Security') || '',
        signal: rssiPercent(station.get('RSSI')) ?? null,
        rssi: station.get('RSSI') || '',
        ipv4: station.get('IPv4 address') || '',
        ipv6: station.get('IPv6 address') || '',
        frequency: station.get('Frequency') || '',
        channel: station.get('Channel') || '',
        bitrate: station.get('TxBitrate') || '',
        connectedSince: station.get('ConnectedTime') || '',
      }
    : null;

  return {
    supported: true,
    powered: adapter?.powered ?? true,
    scanning: false,
    adapter: WIFI_INTERFACE,
    phy: adapter?.phy ?? '',
    state,
    connected,
    networks,
  };
}

export async function wifiScan() {
  const status = await wifiStatus({ scan: true });
  return status;
}

export async function wifiConnect({ ssid, password } = {}) {
  const name = String(ssid ?? '').trim();
  if (!name) throw new NetworkCommandError('A network name is required', 400, 'INVALID_SSID');
  if (name.includes('\n') || name.includes('\0')) {
    throw new NetworkCommandError('The network name contains invalid characters', 400, 'INVALID_SSID');
  }
  if (password != null && String(password).length > 256) {
    throw new NetworkCommandError('The passphrase is too long', 400, 'INVALID_PASSPHRASE');
  }

  const args = [];
  // iwctl takes the passphrase on argv; execFile avoids a shell, and the value
  // never reaches logs. An empty password means "use the stored profile".
  if (password) args.push('--passphrase', String(password));
  args.push('station', WIFI_INTERFACE, 'connect', name);

  const result = await run(IWCTL, args, { timeout: 40_000 });
  const output = `${result.stdout}\n${result.stderr}`;
  const failed = !result.ok || /\b(failed|error|invalid|not found|canceled|cancelled)\b/i.test(output);
  if (failed) {
    const detail = output.split('\n').map(line => line.trim()).filter(Boolean).slice(-1)[0];
    throw new NetworkCommandError(detail || `Could not connect to ${name}`, 502, 'WIFI_CONNECT_FAILED');
  }

  await sleep(1_500);
  const status = await wifiStatus();
  if (status.connected?.ssid !== name) {
    throw new NetworkCommandError(
      status.connected
        ? `The adapter is still connected to ${status.connected.ssid}`
        : `The adapter did not join ${name}`,
      502,
      'WIFI_CONNECT_FAILED',
    );
  }
  return status;
}

export async function wifiDisconnect() {
  const result = await run(IWCTL, ['station', WIFI_INTERFACE, 'disconnect'], { timeout: 15_000 });
  if (!result.ok) {
    throw new NetworkCommandError(result.stderr.trim() || 'Could not disconnect', 502, 'WIFI_DISCONNECT_FAILED');
  }
  await sleep(600);
  return wifiStatus();
}

async function reconnectKnownWifi() {
  const status = await wifiStatus();
  if (status.connected) return status;
  const known = await knownSsids();
  if (!known.size) return status;
  const listed = parseNetworks(
    (await run(IWCTL, ['station', WIFI_INTERFACE, 'get-networks'], { timeout: 12_000 })).stdout,
  );
  const candidates = listed
    .filter(network => known.has(network.ssid))
    .sort((a, b) => b.signal - a.signal);
  const target = candidates[0]?.ssid || [...known][0];
  if (!target) return status;
  await run(IWCTL, ['station', WIFI_INTERFACE, 'connect', target], { timeout: 20_000 });
  await sleep(1_200);
  return wifiStatus();
}

export async function wifiPower(on) {
  // rfkill is the safe path on brcmfmac: toggling iwd's adapter Powered
  // property off can crash iwd during the driver teardown, leaving the radio
  // blocked until the daemon restarts. rfkill keeps iwd alive; after unblock
  // iwd does not always run autoconnect, so reconnect to the strongest visible
  // saved network. It needs privilege, so unprivileged hosts still fall back
  // to iwctl below.
  const rfkill = await run('/usr/bin/rfkill', [on ? 'unblock' : 'block', 'wlan'], { timeout: 8_000 });
  if (rfkill.ok) {
    await sleep(900);
    return on ? reconnectKnownWifi() : wifiStatus();
  }

  const adapter = parseAdapter((await run(IWCTL, ['adapter', 'list'], { timeout: 6_000 })).stdout);
  const phy = adapter?.phy || 'phy0';
  const result = await run(IWCTL, ['adapter', phy, 'set-property', 'Powered', on ? 'on' : 'off'], {
    timeout: 15_000,
  });
  if (!result.ok) {
    const fallback = await run('/usr/bin/rfkill', [on ? 'unblock' : 'block', 'wlan'], { timeout: 8_000 });
    if (!fallback.ok) {
      throw new NetworkCommandError(
        result.stderr.trim() || 'Could not change the Wi-Fi radio state',
        502,
        'WIFI_POWER_FAILED',
      );
    }
  }
  await sleep(900);
  return wifiStatus();
}

/* -------------------------------------------------------------- Bluetooth */

function parseController(text) {
  const controller = /^Controller\s+([0-9A-F:]{17})\s+\((\w+)\)/im.exec(text);
  if (!controller) return null;
  const props = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z][A-Za-z0-9 ]*?):\s+(.+?)\s*$/.exec(line);
    if (match) props.set(match[1].trim(), match[2].trim());
  }
  return {
    address: controller[1],
    bus: controller[2],
    name: props.get('Name') || '',
    alias: props.get('Alias') || props.get('Name') || '',
    powered: /^yes$/i.test(props.get('Powered') || ''),
    discovering: /^yes$/i.test(props.get('Discovering') || ''),
    pairable: /^yes$/i.test(props.get('Pairable') || ''),
    discoverable: /^yes$/i.test(props.get('Discoverable') || ''),
  };
}

function parseDeviceList(text) {
  const devices = [];
  for (const line of text.split('\n')) {
    const match = /^Device\s+([0-9A-F:]{17})\s+(.*)$/i.exec(line.trim());
    if (match) devices.push({ address: match[1].toUpperCase(), name: match[2].trim() || match[1] });
  }
  return devices;
}

// BlueZ's Icon property uses freedesktop icon names; translate the common
// ones to glyph ids that exist in the shell sprite and fall back to Bluetooth.
const BLUETOOTH_ICONS = {
  'input-gaming': 'device-gamepad',
  'input-keyboard': 'keyboard',
  'input-mouse': 'mouse',
  phone: 'device-mobile',
  smartphone: 'device-mobile',
  computer: 'device-desktop',
  tv: 'device-tv',
  'audio-headset': 'headphones',
  'audio-headphones': 'headphones',
  'audio-speakers': 'volume',
};

function parseDeviceInfo(text, fallback) {
  const props = new Map();
  for (const line of text.split('\n')) {
    const match = /^\s*(?:LE\.)?([A-Za-z][A-Za-z0-9. ]*?):\s+(.+?)\s*$/.exec(line);
    if (match) props.set(match[1].trim(), match[2].trim());
  }
  const yes = key => /^yes$/i.test(props.get(key) || '');
  return {
    address: fallback.address,
    name: props.get('Alias') || props.get('Name') || fallback.name,
    alias: props.get('Alias') || '',
    icon: BLUETOOTH_ICONS[props.get('Icon')] || 'bluetooth',
    paired: yes('Paired') || yes('LE.Paired'),
    bonded: yes('Bonded') || yes('LE.Bonded'),
    trusted: yes('Trusted'),
    blocked: yes('Blocked'),
    connected: yes('Connected') || yes('LE.Connected'),
    battery: null,
  };
}

async function bluetoothDevice(address) {
  const result = await run(BLUETOOTHCTL, ['info', address], { timeout: 4_000 });
  const present = result.stdout
    .split('\n')
    .some(line => /^Device\s/i.test(line) && line.toUpperCase().includes(address));
  return { present, device: parseDeviceInfo(result.stdout, { address, name: address }) };
}

/**
 * BlueZ CLI commands return once the request is queued, not when the link is
 * up. Poll the device state so the UI only reports a result that happened.
 */
async function waitBluetooth(address, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await bluetoothDevice(address);
    if (last.present && predicate(last.device)) return { ok: true, ...last };
    await sleep(600);
  }
  return { ok: false, ...(last ?? { present: false, device: null }) };
}

async function bluetoothDevices() {
  const listed = parseDeviceList((await run(BLUETOOTHCTL, ['devices'], { timeout: 8_000 })).stdout);
  const slice = listed.slice(0, 40);
  const infos = await Promise.all(
    slice.map(async device => {
      const result = await run(BLUETOOTHCTL, ['info', device.address], { timeout: 4_000 });
      return parseDeviceInfo(result.stdout, device);
    }),
  );
  return infos.sort(
    (a, b) =>
      Number(b.connected) - Number(a.connected) ||
      Number(b.paired) - Number(a.paired) ||
      a.name.localeCompare(b.name),
  );
}

export async function bluetoothStatus() {
  const show = await run(BLUETOOTHCTL, ['show'], { timeout: 8_000 });
  if (commandMissing(show)) {
    return {
      supported: false,
      powered: false,
      discovering: false,
      adapter: null,
      devices: [],
      error: 'BlueZ (bluetoothctl) is not installed on this host',
    };
  }
  const controller = parseController(show.stdout);
  if (!controller) {
    return {
      supported: true,
      powered: false,
      discovering: false,
      adapter: null,
      devices: [],
      error: show.stderr.trim() || 'No Bluetooth controller is available',
    };
  }
  const devices = controller.powered ? await bluetoothDevices() : [];
  return {
    supported: true,
    powered: controller.powered,
    discovering: controller.discovering,
    pairable: controller.pairable,
    adapter: controller,
    devices,
  };
}

export async function bluetoothScan({ seconds = 8 } = {}) {
  const duration = Math.max(3, Math.min(20, Number(seconds) || 8));
  const show = await run(BLUETOOTHCTL, ['show'], { timeout: 6_000 });
  const controller = parseController(show.stdout);
  if (!controller) {
    throw new NetworkCommandError('No Bluetooth controller is available', 409, 'BT_UNAVAILABLE');
  }
  if (!controller.powered) {
    throw new NetworkCommandError('Turn Bluetooth on before scanning', 409, 'BT_POWERED_OFF');
  }
  await run(BLUETOOTHCTL, ['--timeout', String(duration), 'scan', 'on'], {
    timeout: (duration + 8) * 1_000,
  });
  return bluetoothStatus();
}

export async function bluetoothSetPower(on) {
  const result = await run(BLUETOOTHCTL, ['power', on ? 'on' : 'off'], { timeout: 12_000 });
  if (!result.ok) {
    throw new NetworkCommandError(result.stderr.trim() || 'Could not change the Bluetooth radio', 502, 'BT_POWER_FAILED');
  }
  await sleep(700);
  return bluetoothStatus();
}

export async function bluetoothPair(address) {
  const target = String(address ?? '').trim().toUpperCase();
  if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(target)) {
    throw new NetworkCommandError('A device address is required', 400, 'INVALID_ADDRESS');
  }

  // NoInputNoOutput is the BlueZ "Just Works" agent: it accepts the numeric
  // confirmation automatically, which is what a headless server can offer.
  const paired = await run(
    BLUETOOTHCTL,
    ['--agent', 'NoInputNoOutput', '--timeout', '25', 'pair', target],
    { timeout: 35_000 },
  );
  const pairedOutput = `${paired.stdout}\n${paired.stderr}`;
  if (!paired.ok && !/already (paired|exists)/i.test(pairedOutput)) {
    throw new NetworkCommandError(
      pairedOutput.split('\n').map(line => line.trim()).filter(Boolean).slice(-1)[0] || 'Pairing failed',
      502,
      'BT_PAIR_FAILED',
    );
  }

  const bond = await waitBluetooth(target, device => device.paired, 10_000);
  if (!bond.ok) {
    throw new NetworkCommandError(
      pairedOutput.split('\n').map(line => line.trim()).filter(Boolean).slice(-1)[0] ||
        'The device did not complete pairing. Make sure it is in pairing mode and in range.',
      502,
      'BT_PAIR_FAILED',
    );
  }

  await run(BLUETOOTHCTL, ['trust', target], { timeout: 8_000 });
  // Many BLE sensors only bond and do not expose a connectable profile; the
  // pair result is the contract, so try to connect but report a connect error
  // only as a note rather than undoing a successful bond.
  await run(BLUETOOTHCTL, ['--timeout', '12', 'connect', target], { timeout: 20_000 });
  const link = await waitBluetooth(target, device => device.connected, 4_000);
  const status = await bluetoothStatus();
  return {
    ...status,
    paired: true,
    connected: link.ok,
    message: link.ok ? undefined : 'Paired. The device did not open a connection; it may connect when used.',
  };
}

export async function bluetoothConnect(address) {
  const target = String(address ?? '').trim().toUpperCase();
  if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(target)) {
    throw new NetworkCommandError('A device address is required', 400, 'INVALID_ADDRESS');
  }
  const result = await run(BLUETOOTHCTL, ['--timeout', '12', 'connect', target], { timeout: 22_000 });
  if (!result.ok) {
    throw new NetworkCommandError(result.stderr.trim() || 'Could not connect the device', 502, 'BT_CONNECT_FAILED');
  }
  const link = await waitBluetooth(target, device => device.connected, 8_000);
  if (!link.ok) {
    throw new NetworkCommandError(
      `${link.device ? 'The device did not connect' : 'The device is not known any more'}. Make sure it is powered on and in range.`,
      502,
      'BT_CONNECT_FAILED',
    );
  }
  return bluetoothStatus();
}

export async function bluetoothDisconnect(address) {
  const target = String(address ?? '').trim().toUpperCase();
  if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(target)) {
    throw new NetworkCommandError('A device address is required', 400, 'INVALID_ADDRESS');
  }
  const before = await bluetoothDevice(target);
  if (!before.present) {
    throw new NetworkCommandError('The device is no longer known to BlueZ', 404, 'BT_NOT_FOUND');
  }
  if (!before.device.connected) return bluetoothStatus();
  const result = await run(BLUETOOTHCTL, ['disconnect', target], { timeout: 12_000 });
  if (!result.ok) {
    throw new NetworkCommandError(result.stderr.trim() || 'Could not disconnect the device', 502, 'BT_DISCONNECT_FAILED');
  }
  const link = await waitBluetooth(target, device => !device.connected, 6_000);
  if (!link.ok) {
    throw new NetworkCommandError('The device is still connected', 502, 'BT_DISCONNECT_FAILED');
  }
  return bluetoothStatus();
}

export async function bluetoothForget(address) {
  const target = String(address ?? '').trim().toUpperCase();
  if (!/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(target)) {
    throw new NetworkCommandError('A device address is required', 400, 'INVALID_ADDRESS');
  }
  const result = await run(BLUETOOTHCTL, ['remove', target], { timeout: 12_000 });
  if (!result.ok) {
    throw new NetworkCommandError(result.stderr.trim() || 'Could not remove the device', 502, 'BT_FORGET_FAILED');
  }
  const gone = await bluetoothDevice(target);
  if (gone.present) {
    throw new NetworkCommandError('BlueZ still lists the device', 502, 'BT_FORGET_FAILED');
  }
  return bluetoothStatus();
}

/* ---------------------------------------------------------------- exports */

export async function networkOverview() {
  const [wifi, bluetooth] = await Promise.all([
    wifiStatus().catch(error => ({
      supported: false,
      powered: false,
      connected: null,
      networks: [],
      error: error?.message || 'Wi-Fi is unavailable',
    })),
    bluetoothStatus().catch(error => ({
      supported: false,
      powered: false,
      adapter: null,
      devices: [],
      error: error?.message || 'Bluetooth is unavailable',
    })),
  ]);
  return { wifi, bluetooth, checkedAt: new Date().toISOString() };
}

export { NetworkCommandError, WIFI_INTERFACE };
