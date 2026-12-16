// qjs-owned HTTP helpers (no HTTP).

export function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(new TextEncoder().encode(body).length), ...headers });
  res.end(body);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType, 'content-length': String(new TextEncoder().encode(text).length) });
  res.end(text);
}

export function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      const u = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk));
      total += u.length;
      if (total > limit) { reject(new Error('Body too large')); req.destroy?.(); return; }
      chunks.push(u);
    });
    req.on('end', () => {
      let t = 0; for (const c of chunks) t += c.length;
      const out = new Uint8Array(t); let off=0; for(const c of chunks){ out.set(c,off); off+=c.length; }
      resolve(new TextDecoder().decode(out));
    });
    req.on('error', reject);
  });
}

export async function readJson(req, limit) {
  const text = await readBody(req, limit);
  try { return JSON.parse(text || 'null'); } catch { throw new Error('Invalid JSON'); }
}


export function limitParam(url, name, def, min=1, max=1000) {
  const raw = url?.searchParams?.get?.(name);
  const n = Number(raw ?? def);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function cursorParam(url, name='cursor') {
  const raw = url?.searchParams?.get?.(name);
  if (raw == null || raw === '') return null;
  return String(raw);
}

export function boolParam(url, name) {
  const raw = url?.searchParams?.get?.(name);
  if (raw == null) return false;
  return raw === '1' || raw === 'true' || raw === 'yes';
}


export async function readText(req, limit = 1024 * 1024) {
  return await readBody(req, limit);
}

export function methodNotAllowed(res, allow) {
  const headers = allow ? { allow } : {};
  sendJson(res, 405, { error: 'Method not allowed' }, headers);
}

export function badRequest(res, error = 'Bad request') {
  sendJson(res, 400, { error });
}

export function unavailable(res, error = 'Service unavailable') {
  sendJson(res, 503, { error });
}

export function wantMethod(req, res, ...methods) {
  if (methods.includes(req.method)) return true;
  methodNotAllowed(res, methods.join(', '));
  return false;
}
