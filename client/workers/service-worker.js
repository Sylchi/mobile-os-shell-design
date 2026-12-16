/**
 * Managed service worker.
 *
 * One dedicated module worker runs one service pipeline. The page-side
 * service manager (`client/lib/service-manager.js`) spawns this worker for a
 * service, sends `start` with pipeline config/state/inputs, and receives
 * logs, cycle results, writes and lifecycle messages back.
 *
 * Protocol (page -> worker):
 *   { type: 'start', service: { id, pipeline, label }, config, state, inputs,
 *     intervalMs, runOnce }
 *   { type: 'stop' }
 *   { type: 'trigger' }
 *   { type: 'update', config?, intervalMs? }
 *   { type: 'input', requestId, config?, inputs, intervalMs? }
 *
 * Protocol (worker -> page):
 *   { type: 'ready', serviceId }
 *   { type: 'phase', serviceId, phase, at }
 *   { type: 'log', serviceId, level, message, data, at }
 *   { type: 'request-input', serviceId, requestId }
 *   { type: 'cycle', serviceId, ok, at, startedAt, state?, stats?, note?,
 *     writes?, error? }
 *   { type: 'fatal', serviceId, error }
 *   { type: 'stopped', serviceId, aborted }
 */
import { PIPELINES } from '../lib/service-pipelines.js';

const post = message => {
  try {
    self.postMessage(message);
  } catch {
    // The page may have terminated this worker during shutdown.
  }
};

let current = null;
let requestSequence = 0;

function abortError(message = 'Service stopped') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

function serializeError(error) {
  if (!error) return { name: 'Error', message: 'Unknown error', code: null, status: null };
  if (typeof error === 'string') return { name: 'Error', message: error, code: null, status: null };
  const status = Number(error.status);
  return {
    name: String(error.name ?? 'Error'),
    message: String(error.message ?? error),
    code: error.code ?? null,
    status: Number.isFinite(status) && status > 0 ? status : null,
  };
}

function normalizeLevel(level) {
  const value = String(level ?? 'info').toLowerCase();
  return ['debug', 'info', 'warn', 'error'].includes(value) ? value : 'info';
}

function sleepInterruptible(run, ms) {
  if (run.aborted || run.triggerRequested) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (run.wake === done) run.wake = null;
      resolve();
    };
    const timer = setTimeout(done, Math.max(1000, Number(ms) || 60_000));
    timer.unref?.();
    run.wake = done;
  });
}

function requestInput(run) {
  return new Promise((resolve, reject) => {
    const requestId = `input-${++requestSequence}`;
    const timer = setTimeout(() => {
      if (run.pendingInput.delete(requestId)) {
        reject(new Error('The service manager did not provide inputs in time.'));
      }
    }, 15_000);
    timer.unref?.();
    run.pendingInput.set(requestId, {
      resolve: value => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: error => {
        clearTimeout(timer);
        reject(error);
      },
    });
    post({ type: 'request-input', serviceId: run.serviceId, requestId });
  });
}

function createContext(run, inputs) {
  return {
    serviceId: run.serviceId,
    pipeline: run.pipeline,
    config: run.config,
    state: run.state,
    inputs: inputs ?? {},
    signal: run.controller.signal,
    now: () => new Date().toISOString(),
    log(level, message, data) {
      if (run.aborted) return;
      post({
        type: 'log',
        serviceId: run.serviceId,
        level: normalizeLevel(level),
        message: String(message ?? ''),
        data: data && typeof data === 'object' ? data : { value: data },
        at: new Date().toISOString(),
      });
    },
  };
}

async function runLoop(run) {
  try {
    const pipeline = PIPELINES[run.pipeline];
    if (!pipeline || typeof pipeline.run !== 'function') {
      post({
        type: 'fatal',
        serviceId: run.serviceId,
        error: {
          name: 'PipelineError',
          message: `No worker pipeline is registered for "${run.pipeline}".`,
          code: 'NO_PIPELINE',
          status: null,
        },
      });
      return;
    }

    let first = true;
    while (!run.aborted) {
      let inputs;
      if (first) {
        inputs = run.inputs;
        first = false;
      } else {
        try {
          inputs = await requestInput(run);
        } catch (error) {
          if (run.aborted) break;
          throw error;
        }
      }
      if (run.aborted) break;

      const startedAt = new Date().toISOString();
      post({ type: 'phase', serviceId: run.serviceId, phase: 'running', at: startedAt });

      let result = null;
      let failure = null;
      try {
        result = await pipeline.run(createContext(run, inputs));
      } catch (error) {
        failure = error;
      }
      if (run.aborted) break;

      if (failure) {
        const info = serializeError(failure);
        post({
          type: 'log',
          serviceId: run.serviceId,
          level: 'error',
          message: `${run.label}: ${info.message}`,
          data: { pipeline: run.pipeline, code: info.code ?? null, status: info.status ?? null },
          at: new Date().toISOString(),
        });
        post({
          type: 'cycle',
          serviceId: run.serviceId,
          ok: false,
          at: new Date().toISOString(),
          startedAt,
          state: run.state,
          error: info,
        });
      } else {
        if (result?.state && typeof result.state === 'object') {
          run.state = { ...run.state, ...result.state };
        }
        if (result?.intervalMs) {
          run.intervalMs = Math.max(1000, Number(result.intervalMs) || run.intervalMs);
        }
        post({
          type: 'cycle',
          serviceId: run.serviceId,
          ok: true,
          at: new Date().toISOString(),
          startedAt,
          state: run.state,
          stats: result?.stats && typeof result.stats === 'object' ? result.stats : {},
          note: result?.note ?? null,
          writes: Array.isArray(result?.writes) ? result.writes : [],
          intervalMs: result?.intervalMs ?? null,
        });
      }

      if (run.runOnce) break;
      if (!run.triggerRequested) await sleepInterruptible(run, run.intervalMs);
      run.triggerRequested = false;
    }
  } finally {
    if (current === run) current = null;
    if (!run.stopped) {
      run.stopped = true;
      post({ type: 'stopped', serviceId: run.serviceId, aborted: run.aborted });
    }
  }
}

function startService(message = {}) {
  if (current) current.stop();
  const service = message.service ?? {};
  const serviceId = String(service.id ?? message.serviceId ?? '');
  if (!serviceId) {
    post({
      type: 'fatal',
      serviceId: '',
      error: { name: 'ServiceError', message: 'A service id is required.', code: 'BAD_START', status: null },
    });
    return;
  }
  const run = {
    serviceId,
    pipeline: String(service.pipeline ?? message.pipeline ?? ''),
    label: String(service.label ?? serviceId),
    config: { ...(message.config ?? {}) },
    state: { ...(message.state ?? {}) },
    inputs: message.inputs ?? {},
    intervalMs: Math.max(1000, Number(message.intervalMs) || 60_000),
    runOnce: Boolean(message.runOnce),
    aborted: false,
    stopped: false,
    stoppedPromise: null,
    controller: new AbortController(),
    pendingInput: new Map(),
    triggerRequested: false,
    wake: null,
    stop() {
      if (this.aborted) return;
      this.aborted = true;
      this.triggerRequested = false;
      this.controller.abort(abortError());
      for (const pending of this.pendingInput.values()) pending.reject(abortError());
      this.pendingInput.clear();
      const wake = this.wake;
      this.wake = null;
      wake?.();
    },
    trigger() {
      if (this.aborted) return;
      this.triggerRequested = true;
      const wake = this.wake;
      this.wake = null;
      wake?.();
    },
  };
  current = run;
  post({ type: 'ready', serviceId: run.serviceId });
  runLoop(run).catch(error => {
    if (current === run) current = null;
    if (!run.aborted) {
      post({ type: 'fatal', serviceId: run.serviceId, error: serializeError(error) });
    }
    if (!run.stopped) {
      run.stopped = true;
      post({ type: 'stopped', serviceId: run.serviceId, aborted: run.aborted });
    }
  });
}

self.addEventListener('message', event => {
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'start') {
    startService(message);
    return;
  }
  const run = current;
  if (!run) return;
  if (message.type === 'stop') {
    run.stop();
    return;
  }
  if (message.type === 'trigger') {
    run.trigger();
    return;
  }
  if (message.type === 'update') {
    if (message.intervalMs) {
      run.intervalMs = Math.max(1000, Number(message.intervalMs) || run.intervalMs);
    }
    if (message.config && typeof message.config === 'object') {
      run.config = { ...run.config, ...message.config };
    }
    return;
  }
  if (message.type === 'input' && message.requestId) {
    const pending = run.pendingInput.get(message.requestId);
    if (!pending) return;
    run.pendingInput.delete(message.requestId);
    if (message.config && typeof message.config === 'object') {
      run.config = { ...run.config, ...message.config };
    }
    if (message.intervalMs) {
      run.intervalMs = Math.max(1000, Number(message.intervalMs) || run.intervalMs);
    }
    pending.resolve(message.inputs ?? {});
  }
});
