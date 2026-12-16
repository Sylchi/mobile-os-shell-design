#!/usr/bin/env node
// Raspberry Pi kiosk supervisor: runs the loopback host bridge and keeps
// cage + Chromium pointed at the GitHub Pages shell alive. Started from
// /etc/inittab on tty1; all processes run as root on the dedicated kiosk.
import { spawn } from 'node:child_process';
import { mkdirSync, chmodSync } from 'node:fs';

const KIOSK_URL = process.env.ORBIT_KIOSK_URL || 'https://sylchi.github.io/mobile-os-shell-design/';
const BRIDGE_SCRIPT = process.env.ORBIT_BRIDGE_SCRIPT || '/opt/orbit/scripts/pi-host-bridge.mjs';
const CAGE = process.env.ORBIT_CAGE || '/usr/bin/cage';
const CHROMIUM = process.env.ORBIT_CHROMIUM || '/usr/lib/chromium/chromium';
const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || '/run/orbit';
const STATE_DIR = process.env.ORBIT_STATE_DIR || '/var/lib/orbit';

for (const dir of [
  RUNTIME_DIR,
  STATE_DIR,
  `${STATE_DIR}/chromium`,
  `${STATE_DIR}/config`,
  `${STATE_DIR}/cache`,
  `${STATE_DIR}/data`,
]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
chmodSync(RUNTIME_DIR, 0o700);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function clockLooksValid() {
  return new Date().getUTCFullYear() >= 2024;
}

async function siteReachable() {
  try {
    const response = await fetch(KIOSK_URL, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let shuttingDown = false;
const children = new Set();

function track(child) {
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

function startBridge() {
  const bridge = track(spawn(process.execPath, [BRIDGE_SCRIPT], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, HOME: '/root', XDG_RUNTIME_DIR: RUNTIME_DIR },
  }));
  bridge.once('exit', code => {
    if (shuttingDown) return;
    console.error(`orbit-kiosk: host bridge exited (${code}); restarting`);
    setTimeout(startBridge, 1500);
  });
  return bridge;
}

function chromiumArgs({ software }) {
  return [
    '--kiosk',
    `--app=${KIOSK_URL}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=9222',
    '--remote-allow-origins=https://sylchi.github.io',
    '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,LocalNetworkAccessChecksWebRTC,LocalNetworkAccessChecksWebTransport',
    '--ignore-certificate-errors',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-infobars',
    '--disable-session-crashed-bubble',
    '--disable-translate',
    '--disable-dev-shm-usage',
    '--password-store=basic',
    '--use-mock-keychain',
    '--ozone-platform=wayland',
    `--user-data-dir=${STATE_DIR}/chromium`,
    ...(software ? ['--disable-gpu'] : []),
  ];
}

async function runOnce({ software }) {
  const env = {
    ...process.env,
    HOME: STATE_DIR,
    XDG_RUNTIME_DIR: RUNTIME_DIR,
    XDG_CONFIG_HOME: `${STATE_DIR}/config`,
    XDG_CACHE_HOME: `${STATE_DIR}/cache`,
    XDG_DATA_HOME: `${STATE_DIR}/data`,
    XDG_SESSION_TYPE: 'wayland',
    XCURSOR_THEME: process.env.XCURSOR_THEME || 'capitaine-cursors-dark',
    XCURSOR_SIZE: process.env.XCURSOR_SIZE || '24',
    WLR_BACKENDS: 'drm,libinput',
    ...(software ? { WLR_RENDERER: 'pixman' } : {}),
  };
  const started = Date.now();
  const child = track(spawn(CAGE, ['--', CHROMIUM, ...chromiumArgs({ software })], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env,
  }));
  const result = await new Promise(resolve => {
    child.once('error', error => resolve({ code: 127, error }));
    child.once('exit', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  return { ...result, elapsedMs: Date.now() - started };
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    shuttingDown = true;
    for (const child of children) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
    setTimeout(() => process.exit(0), 500);
  });
}

startBridge();

// Wait for a sane clock and a reachable Pages host; retry forever so the
// kiosk comes up cleanly after DHCP/NTP/Wi-Fi recovery.
for (;;) {
  if (await clockLooksValid() && await siteReachable()) break;
  await sleep(3000);
}

let fastFailures = 0;
for (;;) {
  if (shuttingDown) break;
  const software = fastFailures >= 2;
  const result = await runOnce({ software });
  if (shuttingDown) break;
  if (result.error) console.error(`orbit-kiosk: could not start cage: ${result.error.message}`);
  else console.error(`orbit-kiosk: kiosk exited (${result.code ?? result.signal}) after ${result.elapsedMs}ms${software ? ' [software]' : ''}`);
  if (result.elapsedMs < 10_000) fastFailures += 1;
  else fastFailures = 0;
  await sleep(1500);
}
