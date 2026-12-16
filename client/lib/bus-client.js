/**
 * One push stream for the shell: SSE over the append-only event log plus
 * lightweight notifications when personal-data collections change.
 */
import { apiPost } from './api-client.js';
import { isStaticMode } from './runtime.js';
import { subscribeBrowserData, subscribeBrowserEvents } from './browser-events.js';

export function connectBus(handlers = {}) {
  if (isStaticMode()) {
    let disposed = false;
    // Report the local bus as connected on the next tick so callers can finish
    // wiring their handlers before the first callback, matching SSE open.
    queueMicrotask(() => {
      if (disposed) return;
      handlers.onStatus?.(true);
      handlers.onHello?.({ now: new Date().toISOString() });
    });
    const stopEvents = subscribeBrowserEvents(event => {
      if (!disposed) handlers.onEvent?.(event);
    });
    const stopData = subscribeBrowserData(change => {
      if (!disposed) handlers.onData?.(change);
    });
    return () => {
      disposed = true;
      stopEvents();
      stopData();
    };
  }
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') {
    return () => undefined;
  }
  const source = new EventSource('/api/events/stream');
  let disposed = false;
  source.addEventListener('open', () => {
    if (!disposed) handlers.onStatus?.(true);
  });
  source.addEventListener('hello', message => {
    try {
      handlers.onHello?.(JSON.parse(message.data));
    } catch {
      // Ignore malformed frames and keep the stream alive.
    }
  });
  source.addEventListener('event', message => {
    try {
      handlers.onEvent?.(JSON.parse(message.data));
    } catch {
      // Ignore malformed frames and keep the stream alive.
    }
  });
  source.addEventListener('data', message => {
    try {
      handlers.onData?.(JSON.parse(message.data));
    } catch {
      // Ignore malformed frames and keep the stream alive.
    }
  });
  source.addEventListener('error', () => {
    if (!disposed) handlers.onStatus?.(false);
  });
  return () => {
    disposed = true;
    source.close();
  };
}

export async function sendBusEvent(type, payload = {}, extra = {}) {
  try {
    const data = await apiPost('/api/events', { type, payload, ...extra });
    return data?.event ?? null;
  } catch {
    return null;
  }
}

/** Append a command request. Completion arrives later as an event. */
export async function sendCommand(action, value, options = {}) {
  try {
    const data = await apiPost('/api/commands', {
      action,
      value,
      correlationId: options.correlationId,
      idempotencyKey: options.idempotencyKey,
    });
    return { command: data?.command ?? null };
  } catch (error) {
    return {
      command: null,
      error: error?.message || 'The command log is unreachable',
      code: error?.code,
    };
  }
}
