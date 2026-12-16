/**
 * Tiny JSON transport shared by the browser-side API modules. It keeps error
 * shape, headers and query-string handling in one place so each feature file
 * only declares its endpoints.
 */
import { isStaticMode } from './runtime.js';
import { handleStaticRequest } from './static-api.js';

export class ApiError extends Error {
  constructor(message, { status = 0, code = undefined, body = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * Host-only routes cannot run in a GitHub Pages tab. A static build can point
 * those calls at a loopback Node bridge with `<meta name="orbit-host-url">`.
 */
function hostBridgeUrl(path) {
  if (typeof path !== 'string' || typeof document === 'undefined') return null;
  const pathname = path.split(/[?#]/, 1)[0];
  const hostOnly = pathname === '/api/system'
    || pathname.startsWith('/api/system/')
    || pathname === '/api/network'
    || pathname.startsWith('/api/network/');
  if (!hostOnly) return null;
  let base = '';
  try {
    base = document.querySelector('meta[name="orbit-host-url"]')?.content?.trim() || '';
  } catch {
    return null;
  }
  if (!base) return null;
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

async function fetchJsonRequest(url, { method = 'GET', body, headers, ...options } = {}) {
  const response = await fetch(url, {
    method,
    ...options,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    throw new ApiError(data?.error ?? `Request failed (${response.status})`, {
      status: response.status,
      code: data?.code,
      body: data,
    });
  }
  return data;
}

export async function requestJson(path, { method = 'GET', body, headers, ...options } = {}) {
  if (isStaticMode()) {
    const bridgeUrl = hostBridgeUrl(path);
    if (bridgeUrl) {
      try {
        return await fetchJsonRequest(bridgeUrl, { method, body, headers, ...options });
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(error?.message ?? 'The Orbit host bridge could not complete the request', {
          status: 503,
          code: 'HOST_BRIDGE_UNAVAILABLE',
          body: null,
        });
      }
    }
    let payload = body;
    if (typeof body === 'string') {
      try {
        payload = JSON.parse(body);
      } catch {
        payload = body;
      }
    }
    try {
      return await handleStaticRequest(path, { method, body: payload });
    } catch (error) {
      throw new ApiError(error?.message ?? 'The static site could not complete the request', {
        status: Number.isFinite(error?.status) ? error.status : 503,
        code: error?.code,
        body: null,
      });
    }
  }
  return await fetchJsonRequest(path, { method, body, headers, ...options });
}

export const apiGet = path => requestJson(path);

export const apiPost = (path, body = {}) => requestJson(path, { method: 'POST', body });

export const apiPut = (path, body = {}) => requestJson(path, { method: 'PUT', body });

export const apiDelete = path => requestJson(path, { method: 'DELETE' });

export function queryString(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}
