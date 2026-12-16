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

export async function requestJson(path, { method = 'GET', body, headers, ...options } = {}) {
  if (isStaticMode()) {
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
  const response = await fetch(path, {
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
