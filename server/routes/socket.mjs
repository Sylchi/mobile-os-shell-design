import * as std from 'qjs:std';
import * as os from 'qjs:os';
import { connectTcp, utf8 } from '../../lib/quickjs.manifest.js';
import { sendJson } from '../http.mjs';
import { rejectUpgrade, upgrade } from '../websocket.mjs';

/**
 * Raw sockets for client-side JavaScript.
 *
 *   GET /api/net/config                  bridge limits and allowed ports
 *   GET /api/net/socket?host=&port=&tls= WebSocket -> TCP tunnel
 *
 * JS-owned tunnel logic and WS framing. Transport is a qjs fd socket
 * (connectTcp) bridged to a WebSocketConnection.
 */

const PATH = '/api/net/socket';
const TERMINAL_PATH = '/api/terminal/stream';
const PROTOCOL = 'orbit-tcp';
const MAX_PENDING_BYTES = 256 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_PORTS = [80, 443, 8080, 8443];

function clamp(value, min, max, fallback) { const n = Number(value); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; }
function parsePort(value, allowed) { const n = Number(value); if (!Number.isInteger(n) || n<=0 || n>65535) return null; if (allowed && !allowed.has(n)) return null; return n; }
function parsePortList(value) { const raw=String(value??'').trim(); if(!raw) return new Set(DEFAULT_PORTS); const out=new Set(); for(const part of raw.split(',')){ const p=parsePort(part.trim(), null); if(p) out.add(p);} return out.size?out:new Set(DEFAULT_PORTS); }

const ALLOWED_PORTS = parsePortList(std.getenv('ORBIT_SOCKET_PORTS'));
const MAX_TUNNELS = clamp(std.getenv('ORBIT_SOCKET_MAX'), 1, 64, 8);
const IDLE_MS = clamp(std.getenv('ORBIT_SOCKET_IDLE_MS'), 10_000, 3_600_000, 120_000);
let active = 0;

export function socketConfig() {
  return { endpoint: PATH, protocol: PROTOCOL, ports: [...ALLOWED_PORTS].sort((a,b)=>a-b), tls: true, maxTunnels: MAX_TUNNELS, idleMs: IDLE_MS };
}

export function handleSocket(req, res, pathname) {
  if (pathname === '/api/net/config') { sendJson(res, 200, socketConfig()); return true; }
  if (pathname === PATH) { sendJson(res, 426, { error: 'Upgrade required' }, { upgrade: 'websocket', connection: 'Upgrade' }); return true; }
  return false;
}

export function attachSocketBridge(server) {
  const handler = (req, socket, head) => {
    let url;
    try { url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`); }
    catch { rejectUpgrade(socket, 400, 'Bad request'); return true; }
    if (url.pathname !== PATH) { return false; }
    if (!originAllowed(req)) { rejectUpgrade(socket, 403, 'Cross-origin sockets are not allowed'); return true; }
    const host = (url.searchParams.get('host') ?? '').trim().replace(/^\[|\]$/g, '');
    const port = parsePort(url.searchParams.get('port'), ALLOWED_PORTS);
    const secure = /^(1|true|yes)$/i.test(url.searchParams.get('tls') ?? '');
    if (!host) { rejectUpgrade(socket, 400, 'A host is required'); return true; }
    if (!port) { rejectUpgrade(socket, 403, 'That port is not available through the socket bridge'); return true; }
    if (isPrivateHost(host)) { rejectUpgrade(socket, 403, 'Local addresses are not available through the socket bridge'); return true; }
    if (active >= MAX_TUNNELS) { rejectUpgrade(socket, 503, 'Too many open sockets'); return true; }
    const ws = upgrade(req, socket, head, { protocol: PROTOCOL });
    if (!ws) return true;
    active += 1;
    openTunnel(ws, { host, port, secure }).finally(() => { active = Math.max(0, active - 1); });
    return true;
  };
  if (server && typeof server.on === 'function') server.on('upgrade', handler);
  // also expose for qjs-owned server dispatcher
  server.__upgradeHandlers = server.__upgradeHandlers || [];
  server.__upgradeHandlers.push(handler);
}

function isPrivateHost(host) {
  const h = String(host||'').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m = /^172\.(\d+)\./.exec(h); if (m && Number(m[1])>=16 && Number(m[1])<=31) return true;
  return false;
}

async function openTunnel(ws, { host, port, secure }) {
  // JS-owned tunnel: TCP connect via qjs transport, pump bytes both ways.
  let tcp;
  try {
    if (secure) {
      // TLS: use socat/openssl s_client transport via helper (owned framing policy; transport is system tls tool)
      tcp = connectTls(host, port);
    } else {
      tcp = connectTcp(host, port);
    }
  } catch (error) {
    const message = String(error?.message || error);
    ws.sendText(JSON.stringify({ type: 'error', message }));
    ws.close(1011, message.slice(0,100));
    return;
  }
  ws.sendText(JSON.stringify({ type: 'open', remote: `${host}:${port}`, tls: secure }));
  let done = false;
  const finish = () => { if (done) return; done=true; try{ tcp.close(); }catch{} try{ if(ws.isOpen) ws.close(1000); }catch{} };
  ws.on('message', (payload) => {
    if (done) return;
    try {
      const u = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
      tcp.write(u);
    } catch (e) { ws.sendText(JSON.stringify({type:'error', message:String(e?.message||e)})); finish(); }
  });
  ws.on('close', finish);
  ws.on('error', finish);
  // read pump
  try {
    while (!done) {
      const chunk = tcp.read(65536);
      if (!chunk) break;
      if (ws.send(chunk) === false) {
        // backpressure: small pause
        os.sleep(10);
      }
    }
  } catch (e) {
    if (!done) ws.sendText(JSON.stringify({type:'error', message:String(e?.message||e)}));
  } finally {
    finish();
  }
}

function connectTls(host, port) {
  // JS-owned tunnel state machine, TLS record transport delegated to openssl s_client.
  // This keeps protocol decisions in JS while using system TLS primitive (no Node).
  const openssl = ['/usr/bin/openssl','/usr/local/bin/openssl'].find(p=>{ try{ os.stat(p); return true;}catch{return false;} });
  if (!openssl) throw new Error('TLS unavailable (openssl not found)');
  // For a raw byte tunnel, socat openssl is better than s_client.
  const socat = ['/usr/bin/socat','/usr/local/bin/socat'].find(p=>{ try{ os.stat(p); return true;}catch{return false;} });
  if (socat) {
    const inPipe=os.pipe(); const outPipe=os.pipe(); if(!inPipe||!outPipe) throw new Error('pipe failed');
    const [rIn,wIn]=inPipe; const [rOut,wOut]=outPipe;
    const pid=os.exec([socat,'-',`OPENSSL:${host}:${port},verify=0`],{block:false,stdin:rIn,stdout:wOut,stderr:'/dev/null'});
    os.close(rIn); os.close(wOut);
    return makeProcSocket(pid,rOut,wIn);
  }
  throw new Error('TLS tunnel transport unavailable (need socat+openssl)');
}

function makeProcSocket(pid,rfd,wfd){
  let closed=false;
  return {
    write(data){ const u=data instanceof Uint8Array?data:utf8.encode(String(data)); let off=0; while(off<u.length){ const n=os.write(wfd,u.buffer,u.byteOffset+off,u.length-off); if(n<=0) throw new Error('socket write failed'); off+=n; } },
    read(n=4096){ if(closed) return null; const b=new Uint8Array(n); const got=os.read(rfd,b.buffer,0,n); if(got<=0) return null; return b.slice(0,got); },
    close(){ if(closed) return; closed=true; try{os.close(rfd);}catch{} try{os.close(wfd);}catch{} if(pid){ try{os.kill(pid,os.SIGTERM);}catch{} try{os.waitpid(pid,0);}catch{} } },
  };
}

export function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = String(req.headers.host ?? '').toLowerCase();
    const expected = req.socket?.encrypted ? 'https:' : 'http:';
    return (parsed.protocol === expected || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') && parsed.host.toLowerCase() === host;
  } catch { return false; }
}
