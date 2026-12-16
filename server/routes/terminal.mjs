import * as std from 'qjs:std';
import * as os from 'qjs:os';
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
  // qjs-owned PTY bridge: spawn `script` attached to pipes.
  let closed = false;
  let pid = -1;
  let inW = -1, outR = -1, errR = -1;
  const closeAll = () => {
    if (closed) return; closed = true;
    for (const fd of [inW,outR,errR]) { try { if (fd>=0) os.close(fd); } catch {} }
    if (pid > 0) { try { os.kill(pid, os.SIGTERM); } catch {} try { os.waitpid(pid, os.WNOHANG); } catch {} }
  };

  ws.on('message', (payload, isText) => {
    if (closed) return;
    let msg;
    try { msg = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
    if (msg?.type === 'input' && typeof msg.data === 'string') {
      const bytes = new TextEncoder().encode(msg.data);
      try { if (inW>=0) os.write(inW, bytes.buffer, 0, bytes.length); } catch {}
    } else if (msg?.type === 'resize') {
      // no live resize for script(1) fallback; ignore
    } else if (msg?.type === 'close') {
      closeAll(); try { ws.close(1000); } catch {}
    } else if (msg?.type === 'open') {
      // start process
      try {
        const command = buildCommand(msg);
        const inPipe=os.pipe(); const outPipe=os.pipe(); const errPipe=os.pipe();
        if(!inPipe||!outPipe||!errPipe) throw new Error('pipe failed');
        const [rIn,wIn]=inPipe; const [rOut,wOut]=outPipe; const [rErr,wErr]=errPipe;
        pid = os.exec([SCRIPT_BIN, '-qefc', command, '/dev/null'], { block:false, stdin:rIn, stdout:wOut, stderr:wErr });
        os.close(rIn); os.close(wOut); os.close(wErr);
        inW=wIn; outR=rOut; errR=rErr;
        ws.sendText(JSON.stringify({ type:'opened', mode: msg.mode || 'local' }));
        // pump stdout
        pumpFd(outR, ws, 'output', () => closed);
        pumpFd(errR, ws, 'output', () => closed);
        // watch exit
        watchExit(pid, ws, () => closed, closeAll);
      } catch (e) {
        ws.sendText(JSON.stringify({ type:'error', message:String(e?.message||e) }));
        try { ws.close(1011); } catch {}
      }
    }
  });
  ws.on('close', closeAll);
  ws.on('error', closeAll);
}

function pumpFd(fd, ws, kind, isClosed) {
  // cooperative pump using os.setTimeout slices (qjs single-threaded)
  const step = () => {
    if (isClosed() || fd < 0) return;
    try {
      const b = new Uint8Array(16384);
      if (typeof os.setReadHandler === 'function') {
        os.setReadHandler(fd, () => {
          if (isClosed()) { try{os.setReadHandler(fd,null);}catch{} return; }
          try {
            const n = os.read(fd, b.buffer, 0, b.length);
            if (n > 0) {
              const chunk = b.slice(0, n);
              let bin=''; for(let i=0;i<chunk.length;i++) bin+=String.fromCharCode(chunk[i]);
              ws.sendText(JSON.stringify({ type: kind, data: btoa(bin) }));
            } else {
              try{os.setReadHandler(fd,null);}catch{}
            }
          } catch { try{os.setReadHandler(fd,null);}catch{} }
        });
        return;
      }
      // Fallback without setReadHandler: poll via timeout and attempt a small read.
      // (May block if no data; acceptable only as legacy fallback.)
      const n = os.read(fd, b.buffer, 0, b.length);
      if (n > 0) {
        const chunk = b.slice(0, n);
        let bin=''; for(let i=0;i<chunk.length;i++) bin+=String.fromCharCode(chunk[i]);
        ws.sendText(JSON.stringify({ type: kind, data: btoa(bin) }));
      }
      os.setTimeout(step, 50);
    } catch {}
  };
  os.setTimeout(step, 0);
}

function watchExit(pid, ws, isClosed, closeAll) {
  const tick = () => {
    if (isClosed()) return;
    try {
      const r = os.waitpid(pid, os.WNOHANG);
      if (r[0] !== 0) {
        const status = r[1];
        const code = (status & 0x7f) === 0 ? ((status>>8)&0xff) : (128 + (status & 0x7f));
        try { ws.sendText(JSON.stringify({ type:'exit', code })); } catch {}
        try { ws.close(1000); } catch {}
        closeAll();
        return;
      }
    } catch {}
    os.setTimeout(tick, 200);
  };
  os.setTimeout(tick, 200);
}
