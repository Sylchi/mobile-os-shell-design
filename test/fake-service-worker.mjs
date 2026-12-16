/**
 * Minimal dedicated-worker stand-in for service-manager tests.
 *
 * The factory records every worker it creates and lets the test script handle
 * page -> worker messages. Workers can emit page-bound messages (`send`) or
 * crash (`fail`), and assert against what the manager posted.
 */
export function createFakeWorkerFactory(handler) {
  const workers = [];

  const factory = info => {
    const listeners = { message: new Set(), error: new Set() };
    const worker = {
      info,
      posted: [],
      terminated: false,
      addEventListener(type, listener) {
        if (!listeners[type]) listeners[type] = new Set();
        listeners[type].add(listener);
      },
      removeEventListener(type, listener) {
        listeners[type]?.delete(listener);
      },
      postMessage(message) {
        worker.posted.push(message);
        try {
          handler?.({ worker, message, info, send: worker.send, fail: worker.fail });
        } catch (error) {
          worker.fail(error);
        }
      },
      send(data) {
        for (const listener of [...(listeners.message ?? [])]) {
          listener({ data });
        }
      },
      fail(error) {
        const event = {
          error,
          message: error?.message ?? String(error),
          preventDefault() {},
        };
        for (const listener of [...(listeners.error ?? [])]) {
          listener(event);
        }
      },
      terminate() {
        worker.terminated = true;
      },
    };
    workers.push(worker);
    return worker;
  };

  factory.workers = workers;
  return factory;
}

/** Wait for an async condition, polling with short timers. */
export async function waitFor(check, { timeoutMs = 2_000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw lastError ?? new Error(`Timed out waiting for ${label}`);
}

/** Build a FakeResponse for pipeline fetch stubs. */
export function jsonResponse(data, { status = 200, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([key, value]) => [String(key).toLowerCase(), String(value)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : String(status),
    headers: {
      get: name => map.get(String(name).toLowerCase()) ?? null,
    },
    async text() {
      return typeof data === 'string' ? data : JSON.stringify(data);
    },
    async json() {
      return data;
    },
  };
}
