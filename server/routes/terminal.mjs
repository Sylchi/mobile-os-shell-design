import { spawn } from 'node:child_process';
import { std } from '../../lib/quickjs.manifest.js';
import { os } from '../../lib/quickjs.manifest.js';
import { exists } from '../../lib/quickjs.manifest.js';
import { sendJson } from '../http.mjs';
import { rejectUpgrade, upgrade } from '../websocket.mjs';
import { originAllowed } from './socket.mjs';
import { isUnlocked, unlockRequired } from '../../lib/auth.server.js';

/**
 * Terminal/SSH bridge for the shell's Terminal app.
 *
 * No npm dependency and no PTY addon: util-linux `script` supplies the local
 * pseudo-terminal, and OpenSSH supplies SSH. The browser only sees JSON control
 * frames plus base64 output chunks over the shell's own WebSocket codec.
 */

const PATH = '/api/terminal/stream';
const CONFIG_PATH = '/api/terminal/config';
const PROTOCOL = 'orbit-terminal';
const SCRIPT_BIN = std.getenv('ORBIT_TERMINAL_SCRIPT') || '/usr/bin/script';
const SSH_BIN = std.getenv('ORBIT_TERMINAL_SSH') || '/usr/bin/ssh';
const BASH_BIN = std.getenv('ORBIT_TERMINAL_SHELL') || '/bin/bash';
const MAX_SESSIONS = clamp(std.getenv('ORBIT_TERMINAL_MAX'), 1, 8, 4);
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 32 * 1024;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const IDLE_TIMEOUT_MS = clamp(std.getenv('ORBIT_TERMINAL_IDLE_MS'), 60_000, 24 * 60 * 60_000, 30 * 60_000);

let active = 0;

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function binary(p) {
  try { const st = os.stat(p)[0] ?? os.stat(p); return ((st.mode & 0o170000) === 0o100000); } catch { return false; }
}

export function terminalConfig() {
  return {
    path: PATH,
    protocol: PROTOCOL,
    available: binary(SCRIPT_BIN) && binary(BASH_BIN),
    sshAvailable: binary(SSH_BIN),
    localShell: BASH_BIN,
    maxSessions: MAX_SESSIONS,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
  };
}

export function handleTerminal(req, res, pathname) {
  if (pathname === CONFIG_PATH) {
    sendJson(res, 200, terminalConfig());
    return;
  }
  if (pathname === PATH) {
    sendJson(res, 426, { error: 'Upgrade required' }, { upgrade: 'websocket', connection: 'Upgrade' });
    return;
  }
}

function quote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildCommand(message) {
  const rows = clamp(message.rows, 20, 200, 24);
  const cols = clamp(message.cols, 40, 400, 80);
  const resize = `stty rows ${rows} cols ${cols} 2>/dev/null; `;

  if (message.mode === 'ssh') {
    const user = String(message.user || '').trim();
    const host = String(message.host || '').trim();
    const port = message.port == null || message.port === '' ? '' : String(message.port).trim();
    if (!user || !/^[A-Za-z0-9._-]+$/.test(user)) throw new Error('Invalid SSH user');
    if (!host || !/^[A-Za-z0-9._:-]+$/.test(host)) throw new Error('Invalid SSH host');
    if (port && !/^\d{1,5}$/.test(port)) throw new Error('Invalid SSH port');
    const args = [SSH_BIN, '-tt'];
    if (port) args.push('-p', port);
    args.push(`${user}@${host}`);
    return `${resize}exec ${args.map(quote).join(' ')}`;
  }

  return `${resize}exec ${quote(BASH_BIN)}`;
}

export function attachTerminal(server) {
  const handler = (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      rejectUpgrade(socket, 400, 'Bad request');
      return true;
    }
    if (url.pathname !== PATH) return false;

    if (!originAllowed(req)) {
      rejectUpgrade(socket, 403, 'Cross-origin terminals are not allowed');
      return true;
    }
    if (active >= MAX_SESSIONS) {
      rejectUpgrade(socket, 503, 'Too many terminals are open');
      return true;
    }
    if (!binary(SCRIPT_BIN) || !binary(BASH_BIN)) {
      rejectUpgrade(socket, 503, 'The local PTY is not installed');
      return true;
    }

    unlockRequired().then(async required => {
      const unlocked = required ? await isUnlocked(req).catch(() => false) : true;
      if (!unlocked) {
        rejectUpgrade(socket, 403, 'Unlock the shell before opening a terminal');
        return;
      }
      const ws = upgrade(req, socket, head, { protocol: PROTOCOL });
      if (!ws) return;
      active += 1;
      runTerminalSession(ws).finally(() => { active = Math.max(0, active - 1); });
    }).catch((error) => {
      try { rejectUpgrade(socket, 500, error?.message || 'Terminal unavailable'); } catch {}
    });
    return true;
  };
  if (server && typeof server.on === 'function') server.on('upgrade', handler);
  server.__upgradeHandlers = server.__upgradeHandlers || [];
  server.__upgradeHandlers.push(handler);
}

async function runTerminalSession(ws) {
  // PTY bridge: `script` supplies the pseudo-terminal; Node supplies the pipes.
  let closed = false;
  let child = null;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    if (child) {
      try { child.stdin?.destroy(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    }
  };

  ws.on('message', (payload) => {
    if (closed) return;
    let msg;
    try { msg = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
    if (msg?.type === 'input' && typeof msg.data === 'string') {
      try { child?.stdin?.write(msg.data); } catch {}
    } else if (msg?.type === 'resize') {
      // no live resize for script(1) fallback; ignore
    } else if (msg?.type === 'close') {
      closeAll(); try { ws.close(1000); } catch {}
    } else if (msg?.type === 'open') {
      try {
        const command = buildCommand(msg);
        child = spawn(SCRIPT_BIN, ['-qefc', command, '/dev/null'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: process.env,
        });
        ws.sendText(JSON.stringify({ type: 'opened', mode: msg.mode || 'local' }));
        const emit = (chunk) => {
          if (closed) return;
          try { ws.sendText(JSON.stringify({ type: 'output', data: chunk.toString('base64') })); } catch {}
        };
        child.stdout.on('data', emit);
        child.stderr.on('data', emit);
        child.on('error', (error) => {
          try { ws.sendText(JSON.stringify({ type: 'error', message: String(error?.message || error) })); } catch {}
        });
        child.on('exit', (code, signal) => {
          if (closed) return;
          const exitCode = code == null ? (signal ? 128 : -1) : code;
          try { ws.sendText(JSON.stringify({ type: 'exit', code: exitCode })); } catch {}
          try { ws.close(1000); } catch {}
          closeAll();
        });
      } catch (error) {
        ws.sendText(JSON.stringify({ type: 'error', message: String(error?.message || error) }));
        try { ws.close(1011); } catch {}
      }
    }
  });
  ws.on('close', closeAll);
  ws.on('error', closeAll);
}
