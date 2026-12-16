/**
 * Docker Engine API over the unix socket, in plain HTTP/1.1 over a unix socket.
 *
 * There is no `docker` CLI and no dockerode: the Engine API is JSON over
 * HTTP/1.1, so the shell can list and control containers directly. orbitd is
 * the only process that mounts `/var/run/docker.sock`; the browser reaches it
 * through the MongoDB command bus.
 */
import { connectUnix, httpRequestOverSocket, utf8 } from './quickjs.manifest.js';
// qjs-owned HTTP-over-unix-socket client for Docker Engine API.
function platformEnv(n){ try { return std.getenv(n) ?? undefined; } catch { return undefined; } }
import { std } from './quickjs.manifest.js';
const http = {
  request(options, onRes) {
    // Minimal HTTP-like shim over our unix socket transport.
    const bodyChunks = [];
    let timeout = options.timeout || 8000;
    const req = {
      _headers: options.headers || {},
      on(event, cb) { if(event==='error') this._onErr=cb; if(event==='timeout') this._onTimeout=cb; return this; },
      write(chunk) { bodyChunks.push(typeof chunk==='string'?utf8.encode(chunk):chunk instanceof Uint8Array?chunk:new Uint8Array(chunk)); },
      end() {
        try {
          const sock = connectUnix(options.socketPath || SOCKET);
          const body = bodyChunks.length ? (bodyChunks.length===1?bodyChunks[0]:concatBytes(bodyChunks)) : null;
          const res = httpRequestOverSocket(sock, { method: options.method||'GET', path: options.path||'/', host: 'docker', headers: this._headers, body });
          const resObj = {
            statusCode: res.status,
            headers: res.headers,
            on(event, cb) {
              if (event==='data') { cb(res.body instanceof Uint8Array ? BufferLike.from(res.body) : BufferLike.from(utf8.encode(res.text()))); }
              if (event==='end') { Promise.resolve().then(cb); }
              return this;
            },
          };
          onRes(resObj);
        } catch (e) {
          if (this._onErr) this._onErr(e);
        }
      },
      destroy(err){ if(this._onErr && err) this._onErr(err); },
      setTimeout() {},
    };
    return req;
  }
};
function concatBytes(chunks){ let total=0; for(const c of chunks) total+=c.length; const out=new Uint8Array(total); let off=0; for(const c of chunks){ out.set(c,off); off+=c.length; } return out; }
const BufferLike = { from(v){ if(v instanceof Uint8Array) return { ...v, length:v.length, toString(enc){ return utf8.decode(v); }, subarray:(a,b)=>BufferLike.from(v.subarray(a,b)) , slice:(a,b)=>BufferLike.from(v.slice(a,b)), readUInt32BE(off){ return ((v[off]<<24)|(v[off+1]<<16)|(v[off+2]<<8)|v[off+3])>>>0; } }; if(typeof v==='string') return BufferLike.from(utf8.encode(v)); return BufferLike.from(new Uint8Array(v||0)); }, concat(arr){ return BufferLike.from(concatBytes(arr.map(x=>x instanceof Uint8Array?x:new Uint8Array(x.buffer||x)))); } };

const SOCKET = (globalThis.process?.env?.DOCKER_SOCKET) ?? (typeof std!=='undefined' && std.getenv('DOCKER_SOCKET')) ?? '/var/run/docker.sock';

/** An Engine API failure with a code the route layer can map. */
export class DockerError extends Error {
  constructor(message, code = 'DOCKER_FAILED', status = 0) {
    super(message);
    this.name = 'DockerError';
    this.code = code;
    this.status = status;
  }
}

/**
 * One request against the Engine API.
 * @param {string} pathname
 * @param {{method?: string, body?: *, timeout?: number}} [options]
 * @returns {Promise<{status: number, headers: Object, body: Buffer}>}
 */
function engineRequest(pathname, { method = 'GET', body, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : utf8.encode(JSON.stringify(body));
    const request = http.request(
      {
        socketPath: SOCKET,
        path: pathname,
        method,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': (payload.length ?? payload.byteLength) }
          : undefined,
        timeout,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: BufferLike.concat(chunks),
          }),
        );
      },
    );
    request.on('timeout', () => request.destroy(new DockerError('The Docker daemon did not answer in time.', 'DOCKER_TIMEOUT')));
    request.on('error', (error) => {
      if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'ECONNREFUSED') {
        reject(
          new DockerError(
            'The Docker socket is not reachable. Mount /var/run/docker.sock into orbitd.',
            'DOCKER_UNAVAILABLE',
          ),
        );
        return;
      }
      reject(error instanceof DockerError ? error : new DockerError(error.message, 'DOCKER_FAILED'));
    });
    if (payload) request.write(payload);
    request.end();
  });
}

/**
 * JSON request helper that turns Engine error payloads into DockerError.
 * @param {string} pathname
 * @param {Object} [options]
 * @returns {Promise<*>}
 */
async function jsonRequest(pathname, options = {}) {
  const response = await engineRequest(pathname, options);
  const text = utf8.decode(response.body instanceof Uint8Array ? response.body : new Uint8Array(response.body));
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (response.status >= 400) {
    const message =
      (data && typeof data === 'object' && data.message) ||
      (typeof data === 'string' ? data : `Docker returned HTTP ${response.status}.`);
    throw new DockerError(message, response.status === 404 ? 'NOT_FOUND' : 'DOCKER_FAILED', response.status);
  }
  return data;
}

/**
 * Ping plus version information.
 * @returns {Promise<Object>}
 */
export async function dockerStatus() {
  const response = await engineRequest('/_ping', { timeout: 3000 });
  if (response.status !== 200) {
    throw new DockerError('The Docker daemon is not answering.', 'DOCKER_UNAVAILABLE', response.status);
  }
  const version = await jsonRequest('/version').catch(() => null);
  const info = await jsonRequest('/info').catch(() => null);
  return {
    ok: true,
    ping: utf8.decode(response.body instanceof Uint8Array ? response.body : new Uint8Array(response.body)).trim() || 'OK',
    version: version?.Version ?? null,
    apiVersion: version?.ApiVersion ?? null,
    os: version?.Os ?? info?.OSType ?? null,
    arch: version?.Arch ?? null,
    kernel: version?.KernelVersion ?? null,
    name: info?.Name ?? null,
    containers: info?.Containers ?? null,
    running: info?.ContainersRunning ?? null,
    images: info?.Images ?? null,
    memory: info?.MemTotal ?? null,
    cpus: info?.NCPU ?? null,
  };
}

/**
 * Containers, including the compose project labels.
 * @param {{all?: boolean}} [options]
 * @returns {Promise<Array<Object>>}
 */
export async function listContainers({ all = true } = {}) {
  const rows = await jsonRequest(`/containers/json?all=${all ? 1 : 0}`);
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: row.Id,
    shortId: String(row.Id ?? '').slice(0, 12),
    name: String(row.Names?.[0] ?? '').replace(/^\//, ''),
    image: row.Image,
    imageId: String(row.ImageID ?? '').slice(0, 12),
    command: row.Command,
    state: row.State,
    status: row.Status,
    created: row.Created ? new Date(row.Created * 1000).toISOString() : null,
    ports: (row.Ports ?? []).map((port) => ({
      private: port.PrivatePort,
      public: port.PublicPort ?? null,
      type: port.Type,
      ip: port.IP ?? null,
    })),
    project: row.Labels?.['com.docker.compose.project'] ?? null,
    service: row.Labels?.['com.docker.compose.service'] ?? null,
  }));
}

/**
 * Images on the daemon.
 * @returns {Promise<Array<Object>>}
 */
export async function listImages() {
  const rows = await jsonRequest('/images/json');
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: String(row.Id ?? '').replace(/^sha256:/, '').slice(0, 12),
    tags: row.RepoTags ?? [],
    size: row.Size ?? 0,
    created: row.Created ? new Date(row.Created * 1000).toISOString() : null,
  }));
}

/** Actions that map onto Engine POST endpoints. */
const ACTIONS = new Set(['start', 'stop', 'restart', 'pause', 'unpause', 'kill']);

/**
 * Start, stop or restart a container.
 * @param {string} id
 * @param {'start'|'stop'|'restart'|'pause'|'unpause'|'kill'} action
 * @param {{timeout?: number}} [options]
 * @returns {Promise<{action: string, id: string, status: number}>}
 */
export async function containerAction(id, action, { timeout = 10 } = {}) {
  if (!ACTIONS.has(action)) throw new DockerError(`Unknown container action "${action}".`, 'BAD_ACTION');
  const target = encodeURIComponent(String(id ?? ''));
  if (!target) throw new DockerError('A container id is required.', 'BAD_REQUEST');
  const query = action === 'stop' || action === 'restart' ? `?t=${Math.max(0, Math.trunc(timeout))}` : '';
  const response = await engineRequest(`/containers/${target}/${action}${query}`, {
    method: 'POST',
    timeout: (timeout + 15) * 1000,
  });
  // 304 means the container is already in the requested state.
  if (response.status >= 400) {
    const text = utf8.decode(response.body instanceof Uint8Array ? response.body : new Uint8Array(response.body));
    throw new DockerError(text || `Docker returned HTTP ${response.status}.`, 'DOCKER_FAILED', response.status);
  }
  return { action, id: String(id), status: response.status };
}

/**
 * Demultiplex Docker's raw log stream (8-byte frame headers).
 * @param {Buffer} buffer
 * @returns {string}
 */
function demuxLogs(buffer) {
  const b = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const parts = [];
  let offset = 0;
  while (offset + 8 <= b.length) {
    const size = view.getUint32(offset + 4, false);
    if (size === 0 || offset + 8 + size > b.length) break;
    parts.push(utf8.decode(b.subarray(offset + 8, offset + 8 + size)));
    offset += 8 + size;
  }
  if (parts.length === 0) return utf8.decode(b);
  return parts.join('');
}

/**
 * Tail a container's logs.
 * @param {string} id
 * @param {number} [tail=120]
 * @returns {Promise<{id: string, lines: number, log: string}>}
 */
export async function containerLogs(id, tail = 120) {
  const target = encodeURIComponent(String(id ?? ''));
  if (!target) throw new DockerError('A container id is required.', 'BAD_REQUEST');
  const rows = Math.max(1, Math.min(2000, Math.trunc(Number(tail) || 120)));
  const response = await engineRequest(
    `/containers/${target}/logs?stdout=1&stderr=1&timestamps=0&tail=${rows}`,
    { timeout: 15000 },
  );
  if (response.status >= 400) {
    throw new DockerError(
      utf8.decode(response.body instanceof Uint8Array ? response.body : new Uint8Array(response.body)) || `Docker returned HTTP ${response.status}.`,
      'DOCKER_FAILED',
      response.status,
    );
  }
  const log = demuxLogs(response.body);
  return { id: String(id), lines: log ? log.split('\n').length : 0, log };
}
