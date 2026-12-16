/**
 * Hardware inventory read straight from sysfs and /dev.
 *
 * No `lsusb`, `udevadm`, `fprintd` or libfido2: the kernel already exports the
 * data these tools print. The same function runs in the API server (which can
 * see sysfs) and in orbitd (which also sees the device nodes when the hardware
 * override mounts them).
 */
import { std } from './quickjs.manifest.js';
import { os as osmod } from './quickjs.manifest.js';
import { readTextFile, exists, listDir } from './quickjs.manifest.js';
const constants = { R_OK: 4, W_OK: 2, X_OK: 1, F_OK: 0 };
function listDirSafe(p) {
  try { return listDir(p).filter((n) => n !== '.' && n !== '..'); } catch { return []; }
}
const fs = {
  readFile: async (p, enc) => { const t = readTextFile(p); return enc ? t : new TextEncoder().encode(t); },
  access: async (p) => { if (!exists(p)) { const e = new Error('ENOENT'); e.code='ENOENT'; throw e; } },
  readdir: async (p, opts) => {
    const names = listDirSafe(p);
    if (opts?.withFileTypes) return names.map(name => {
      let isDir=false, isLink=false;
      try { const st=osmod.lstat(`${p}/${name}`)[0] ?? osmod.lstat(`${p}/${name}`); const m=st.mode??0; isDir=((m&0o170000)===0o040000); isLink=((m&0o170000)===0o120000); } catch {}
      return { name, isDirectory:()=>isDir, isSymbolicLink:()=>isLink, isFile:()=>!isDir&&!isLink };
    });
    return names;
  },
  readlink: async (p) => osmod.readlink(p)[0] ?? osmod.readlink(p),
  stat: async (p) => { const st = osmod.stat(p)[0] ?? osmod.stat(p); return { ...st, isDirectory: () => ((st.mode & 0o170000) === 0o040000) }; },
  lstat: async (p) => { const st = osmod.lstat(p)[0] ?? osmod.lstat(p); return { ...st, isDirectory: () => ((st.mode & 0o170000) === 0o040000), isSymbolicLink: () => ((st.mode & 0o170000) === 0o120000) }; },
};
const os = {
  hostname: () => { try { return readTextFile('/etc/hostname').trim(); } catch { return 'orbit'; } },
  platform: () => 'linux',
  release: () => { try { return readTextFile('/proc/sys/kernel/osrelease').trim(); } catch { return 'unknown'; } },
  arch: () => 'x86_64',
  cpus: () => { try { const n=readTextFile('/proc/cpuinfo').match(/^processor/gm); return (n||[]).map(()=>({})); } catch { return []; } },
};

const USB_ROOT = '/sys/bus/usb/devices';
const HIDRAW_ROOT = '/sys/class/hidraw';
const TPM_ROOT = '/sys/class/tpm';
const DOCKER_SOCKET = (std.getenv('DOCKER_SOCKET')) ?? '/var/run/docker.sock';

/**
 * Vendors whose USB devices are FIDO2/CTAP security keys. The list is a hint:
 * any HID device can advertise the FIDO usage page, and the browser is the
 * authority on whether WebAuthn can use it.
 */
const SECURITY_KEY_VENDORS = new Map([
  ['1050', 'Yubico'],
  ['096e', 'Feitian'],
  ['20a0', 'Nitrokey'],
  ['18d1', 'Google Titan'],
  ['0483', 'SoloKeys'],
  ['1d50', 'OnlyKey'],
  ['2ccf', 'OpenSK'],
  ['1209', 'pid.codes'],
  ['1fc9', 'NXP'],
]);

/** Vendors known for fingerprint sensors, including on-chip matchers. */
const FINGERPRINT_VENDORS = new Map([
  ['06cb', 'Synaptics'],
  ['138a', 'Validity'],
  ['27c6', 'Goodix'],
  ['04f3', 'Elan'],
  ['08ff', 'AuthenTec'],
  ['1c7a', 'LighTuning'],
  ['2541', 'FocalTech'],
  ['2808', 'Aratek'],
  ['1491', 'Fingerprint Cards'],
]);

async function readText(path) {
  try {
    return (await fs.readFile(path, 'utf8')).trim();
  } catch {
    return null;
  }
}

async function listDirEntries(path) {
  try {
    return (await fs.readdir(path)).sort();
  } catch {
    return [];
  }
}

/**
 * Describe a `/dev` node without opening it.
 * @param {string} path
 * @returns {Promise<{path: string, exists: boolean, readWrite: boolean}>}
 */
async function inspectNode(path) {
  try {
    await fs.access(path, constants.R_OK | constants.W_OK);
    return { path, exists: true, readWrite: true };
  } catch {
    try {
      await fs.access(path, constants.F_OK);
      return { path, exists: true, readWrite: false };
    } catch {
      return { path, exists: false, readWrite: false };
    }
  }
}

/**
 * Read a sysfs attribute, treating an empty value as missing.
 * @param {string} path
 * @returns {Promise<string|null>}
 */
async function attr(path) {
  const value = await readText(path);
  return value === '' ? null : value;
}

/**
 * Parse `0003:00001050:00000407` from a hidraw uevent.
 * @param {string|null} id
 * @returns {{bus: string, vendor: string, product: string}|null}
 */
function parseHidId(id) {
  const match = /^([0-9a-f]{4}):([0-9a-f]{8}):([0-9a-f]{8})$/i.exec(String(id ?? ''));
  if (!match) return null;
  return {
    bus: match[1].toLowerCase(),
    vendor: match[2].slice(-4).toLowerCase(),
    product: match[3].slice(-4).toLowerCase(),
  };
}

/**
 * Classify a USB device from its vendor/product ids and strings.
 * @param {Object} device
 * @returns {'security-key'|'fingerprint'|'hub'|'other'}
 */
function classifyUsb(device) {
  const vendor = String(device.vendor ?? '').toLowerCase();
  const product = String(device.product ?? '').toLowerCase();
  const name = `${device.name ?? ''} ${device.manufacturer ?? ''}`.toLowerCase();
  if (SECURITY_KEY_VENDORS.has(vendor) || /fido|security key|yubikey|u2f/.test(name)) {
    return 'security-key';
  }
  if (FINGERPRINT_VENDORS.has(vendor) || /fingerprint|biometric|touch ?id/.test(name)) {
    return 'fingerprint';
  }
  if (/hub/.test(name) && !product) return 'hub';
  return 'other';
}

/** Enumerate USB devices, including their interfaces. */
async function scanUsb() {
  const devices = [];
  for (const entry of await listDirEntries(USB_ROOT)) {
    const root = `${USB_ROOT}/${entry}`;
    const vendor = await attr(`${root}/idVendor`);
    if (!vendor) continue;
    const vendorId = vendor.toLowerCase();
    const device = {
      id: entry,
      vendor: vendorId,
      product: (await attr(`${root}/idProduct`))?.toLowerCase() ?? null,
      name: (await attr(`${root}/product`)) ?? null,
      manufacturer: (await attr(`${root}/manufacturer`)) ?? null,
      serial: (await attr(`${root}/serial`)) ?? null,
      bus: await attr(`${root}/busnum`),
      address: await attr(`${root}/devnum`),
      speed: await attr(`${root}/speed`),
      interfaces: [],
    };
    for (const child of await listDirEntries(root)) {
      if (!child.startsWith(`${entry}:`)) continue;
      const cls = await attr(`${root}/${child}/bInterfaceClass`);
      const driver = await readText(`${root}/${child}/driver`).catch(() => null);
      device.interfaces.push({
        name: child.split(':').slice(1).join(':'),
        class: cls,
        driver: driver ? driver.split('/').pop() : null,
      });
    }
    device.kind = classifyUsb(device);
    devices.push(device);
  }
  return devices;
}

/** Enumerate /dev/hidraw* with the USB device behind each one. */
async function scanHidraw() {
  const entries = [];
  for (const entry of await listDirEntries(HIDRAW_ROOT)) {
    const root = `${HIDRAW_ROOT}/${entry}`;
    const uevent = await readText(`${root}/device/uevent`);
    const fields = new Map();
    for (const line of String(uevent ?? '').split('\n')) {
      const index = line.indexOf('=');
      if (index > 0) fields.set(line.slice(0, index), line.slice(index + 1));
    }
    const hid = parseHidId(fields.get('HID_ID'));
    const name = fields.get('HID_NAME') ?? null;
    entries.push({
      device: `/dev/${entry}`,
      name,
      unique: fields.get('HID_UNIQ') ?? null,
      vendor: hid?.vendor ?? null,
      product: hid?.product ?? null,
      kind: /fido|security|yubikey/i.test(String(name))
        ? 'security-key'
        : /fingerprint|biometric/i.test(String(name))
          ? 'fingerprint'
          : 'hid',
      deviceNode: await inspectNode(`/dev/${entry}`),
    });
  }
  return entries;
}

/** Enumerate TPM devices and their versions. */
async function scanTpm() {
  const devices = [];
  for (const entry of await listDirEntries(TPM_ROOT)) {
    const root = `${TPM_ROOT}/${entry}`;
    const major = await attr(`${root}/tpm_version_major`);
    const version = Number(major);
    devices.push({
      sysfs: root,
      device: `/dev/${entry}`,
      version: Number.isFinite(version) && version > 0 ? `${version}.0` : null,
      description: await attr(`${root}/device/description`),
      deviceNode: await inspectNode(`/dev/${entry}`),
      resourceManager: await inspectNode(`/dev/tpmrm${entry.replace(/^tpm/, '')}`),
    });
  }
  const resourceManagers = (await listDirEntries('/dev'))
    .filter((name) => name.startsWith('tpmrm'))
    .map((name) => `/dev/${name}`);
  return {
    present: devices.length > 0 || resourceManagers.length > 0,
    devices,
    resourceManagers: await Promise.all(resourceManagers.map(inspectNode)),
  };
}

/** Serial ports often carry an on-chip fingerprint module (R307, GT-521F). */
async function scanSerial() {
  const names = (await listDirEntries('/dev')).filter(
    (name) => name.startsWith('ttyUSB') || name.startsWith('ttyACM'),
  );
  return Promise.all(
    names.slice(0, 8).map(async (name) => {
      const tty = `/sys/class/tty/${name}`;
      const driver = await readText(`${tty}/device/uevent`).catch(() => null);
      let vendor = null;
      let product = null;
      let usb = null;
      try {
        usb = await fs.readlink(`${tty}/device/../..`).catch(() => null);
      } catch {
        usb = null;
      }
      const uevent = String(driver ?? '');
      const id = /PRODUCT=([0-9a-f]+)\/([0-9a-f]+)\//i.exec(uevent);
      if (id) {
        vendor = id[1].toLowerCase();
        product = id[2].toLowerCase();
      }
      return { device: `/dev/${name}`, vendor, product, usb, deviceNode: await inspectNode(`/dev/${name}`) };
    }),
  );
}

/** The device nodes the shell cares about. */
async function scanNodes() {
  const wanted = [
    '/dev/tpm0',
    '/dev/tpmrm0',
    '/dev/uinput',
    '/dev/uhid',
    '/dev/dri/card0',
    '/dev/dri/renderD128',
    '/dev/video0',
    '/dev/snd',
    '/dev/input/event0',
  ];
  const nodes = {};
  for (const path of wanted) nodes[path] = await inspectNode(path);
  return nodes;
}

/** Docker's unix socket, if the daemon can reach it. */
async function scanDocker() {
  const node = await inspectNode(DOCKER_SOCKET);
  return { socket: DOCKER_SOCKET, ...node };
}

/**
 * Full hardware inventory.
 * @returns {Promise<Object>}
 */
export async function scanHardware() {
  const [usb, hidraw, tpm, serial, nodes, docker] = await Promise.all([
    scanUsb(),
    scanHidraw(),
    scanTpm(),
    scanSerial(),
    scanNodes(),
    scanDocker(),
  ]);
  const securityKeys = usb.filter((device) => device.kind === 'security-key');
  const fingerprint = usb.filter((device) => device.kind === 'fingerprint');
  const fidoHid = hidraw.filter((device) => device.kind === 'security-key');

  return {
    at: new Date().toISOString(),
    host: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    tpm,
    usb: usb.map(({ id, vendor, product, name, manufacturer, kind, speed }) => ({
      id,
      vendor,
      product,
      name,
      manufacturer,
      kind,
      speed,
    })),
    securityKeys,
    fingerprint,
    hidraw,
    serial,
    nodes,
    docker,
    summary: {
      tpm: tpm.present,
      securityKeys: securityKeys.length + fidoHid.length,
      fingerprint: fingerprint.length,
      hidraw: hidraw.length,
      serial: serial.length,
      docker: docker.exists && docker.readWrite,
      // A browser platform authenticator (Windows Hello, Touch ID, a fingerprint
      // security key) is what turns any of these into a WebAuthn credential.
      webauthn: 'browser',
    },
  };
}
