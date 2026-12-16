import { std } from '../lib/quickjs.manifest.js';
import { os } from '../lib/quickjs.manifest.js';
import { exists, readBinaryFile, path } from '../lib/quickjs.manifest.js';

const MIME = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8', '.svg':'image/svg+xml',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.gif':'image/gif',
  '.ico':'image/x-icon', '.woff2':'font/woff2', '.ttf':'font/ttf', '.mp4':'video/mp4', '.webm':'video/webm',
  '.txt':'text/plain; charset=utf-8', '.wasm':'application/wasm',
};

function extname(p){ const b=String(p||''); const i=b.lastIndexOf('.'); return i<0?'':b.slice(i).toLowerCase(); }
function safeJoin(root, urlPath) {
  const raw = decodeURIComponent(String(urlPath||'/').split('?')[0].split('#')[0]);
  const rel = raw.replace(/^\/+/, '') || 'index.html';
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + '/')) return null;
  return full;
}

export function createStaticHandler(root, { fallback='/index.html', cache='public, max-age=60' } = {}) {
  return async function serveStatic(req, res, urlPath) {
    let file = safeJoin(root, urlPath);
    if (!file) { res.writeHead(403); res.end('Forbidden'); return true; }
    let st;
    try { st = os.stat(file)[0] ?? os.stat(file); } catch { st = null; }
    const isDir = st && ((st.mode & 0o170000) === 0o040000);
    if (isDir) file = path.join(file, 'index.html');
    if (!exists(file)) {
      if (fallback) {
        const fb = safeJoin(root, fallback);
        if (fb && exists(fb)) file = fb;
        else { return false; }
      } else return false;
    }
    try {
      const body = readBinaryFile(file);
      const type = MIME[extname(file)] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'content-length': String(body.length), 'cache-control': cache });
      res.end(body);
      return true;
    } catch (e) {
      res.writeHead(500); res.end('Static read error'); return true;
    }
  };
}
