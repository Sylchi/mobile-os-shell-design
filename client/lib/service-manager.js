/**
 * IndexedDB-backed service manager.
 *
 * Service definitions come from `service-catalog.js`; durable state lives in
 * the `services` object store (`orbit-browser`). Each running service owns a
 * dedicated module worker (`client/workers/service-worker.js`) that executes a
 * pipeline loop, streams logs and returns cycle results/writes. The manager:
 *
 *   - seeds services from the catalog and persists desired state/config/state
 *   - spawns/stops/restarts/triggers one worker per service
 *   - persists worker writes into the local document collections
 *   - records worker logs as `log.appended` events (`source: service:<id>`)
 *   - tracks run counts, last success/error, cursors, stats and heartbeat
 *   - resumes desired-running workers when the shell boots
 *   - restarts unexpectedly failed workers with bounded backoff
 *
 * All state changes are in IndexedDB, so a reload keeps desired state, logs
 * and cursors. Logs remain in the unified append-only event store and are
 * directly queryable per service.
 */
import {
  STORES,
  dbDelete,
  dbGet,
  dbGetAll,
  dbPut,
  mutate,
} from './browser-db.js';
import { appendBrowserEvent, notifyBrowserData, recentBrowserLogs } from './browser-events.js';
import {
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
  SERVICE_DEFINITIONS,
  getServiceDefinition,
} from './service-catalog.js';

export {
  SERVICE_DEFINITIONS,
  getServiceDefinition,
  getServiceDefinitionForSource,
  listServiceDefinitions,
  serviceIdForSource,
  sourceIdForService,
} from './service-catalog.js';

const WORKER_URL = new URL('../workers/service-worker.js', import.meta.url);
const MAX_WRITES_PER_CYCLE = 500;
const MAX_RESTART_ATTEMPTS = 5;
const MAX_RESTART_DELAY_MS = 30_000;

const DEFAULT_OPTIONS = {
  autoRestart: true,
  restartBaseDelayMs: 1_000,
  readyTimeoutMs: 5_000,
  stopTimeoutMs: 2_000,
};

const workers = new Map();
const listeners = new Set();
const restartAttempts = new Map();
const restartTimers = new Map();

let options = { ...DEFAULT_OPTIONS };
let workerFactory = null;
let initPromise = null;

/* ------------------------------------------------------------------ helpers */

function serviceError(message, status = 400, code = 'SERVICE_ERROR') {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function clone(value) {
  if (value === undefined) return undefined;
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function clampInterval(value, fallback = 60_000) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.round(n)));
}

function normalizeLevel(level) {
  const value = String(level ?? 'info').toLowerCase();
  return ['debug', 'info', 'warn', 'error'].includes(value) ? value : 'info';
}

function serviceLogSource(serviceId) {
  return `service:${serviceId}`;
}

function defaultWorkerFactory() {
  if (typeof Worker !== 'function') return null;
  return new Worker(WORKER_URL, { type: 'module' });
}

function listenWorker(worker, type, listener) {
  if (typeof worker.addEventListener === 'function') {
    worker.addEventListener(type, listener);
    return () => worker.removeEventListener?.(type, listener);
  }
  const key = type === 'message' ? 'onmessage' : 'onerror';
  worker[key] = listener;
  return () => {
    if (worker[key] === listener) worker[key] = null;
  };
}

function postMessageSafe(worker, message) {
  try {
    worker?.postMessage?.(message);
    return true;
  } catch {
    return false;
  }
}

/* --------------------------------------------------------------- public setup */

/** Replace the worker constructor (tests / custom hosts). Pass null to reset. */
export function setServiceWorkerFactory(factory) {
  workerFactory = typeof factory === 'function' ? factory : null;
}

/** Tune timeouts/restart policy (tests). */
export function setServiceManagerOptions(next = {}) {
  options = { ...options, ...next };
}

/** Stop all workers and clear in-memory state without deleting IndexedDB rows. */
export function resetServiceManagerForTests() {
  for (const entry of [...workers.values()]) cleanupWorkerEntry(entry);
  workers.clear();
  for (const timer of restartTimers.values()) clearTimeout(timer);
  restartTimers.clear();
  restartAttempts.clear();
  listeners.clear();
  initPromise = null;
  workerFactory = null;
  options = { ...DEFAULT_OPTIONS };
}

/* ---------------------------------------------------------------- persistence */

function createServiceRecord(definition, now, preferred = null) {
  const desired =
    preferred?.desired === 'running' || preferred?.desired === 'stopped'
      ? preferred.desired
      : definition.defaultEnabled !== false
        ? 'running'
        : 'stopped';
  return {
    id: definition.id,
    definitionId: definition.id,
    kind: definition.kind,
    sourceId: definition.sourceId ?? null,
    provider: definition.provider ?? null,
    providerLabel: definition.providerLabel ?? definition.provider ?? null,
    pipeline: definition.pipeline ?? null,
    label: definition.label,
    description: definition.description,
    runnable: Boolean(definition.runnable),
    intervalMs: clampInterval(preferred?.intervalMs ?? definition.intervalMs, definition.intervalMs),
    config: preferred?.config && typeof preferred.config === 'object' ? clone(preferred.config) : {},
    state: preferred?.state && typeof preferred.state === 'object' ? clone(preferred.state) : {},
    desired,
    autoStart: Boolean(preferred?.autoStart),
    status: 'stopped',
    phase: 'idle',
    runCount: 0,
    errorCount: 0,
    restartCount: 0,
    lastRunAt: preferred?.lastRunAt ?? null,
    lastAttemptAt: preferred?.lastAttemptAt ?? null,
    lastSuccessAt: preferred?.lastSuccessAt ?? null,
    lastError: preferred?.lastError ?? null,
    lastErrorAt: preferred?.lastErrorAt ?? null,
    nextRunAt: null,
    lastHeartbeatAt: null,
    stats: preferred?.stats && typeof preferred.stats === 'object' ? clone(preferred.stats) : {},
    note: definition.runnable ? '' : definition.reason ?? 'Not runnable in this build.',
    createdAt: now,
    updatedAt: now,
  };
}

function normalizeStoredRecord(record, definition, now) {
  const base = createServiceRecord(definition, record.createdAt ?? now, record);
  return {
    ...base,
    // Live worker state does not survive a page reload; desired state does.
    status: 'stopped',
    phase: record.phase === 'running' ? 'idle' : record.phase ?? 'idle',
    desired: record.desired === 'running' ? 'running' : 'stopped',
    autoStart: typeof record.autoStart === 'boolean' ? record.autoStart : false,
    runCount: Number(record.runCount ?? 0),
    errorCount: Number(record.errorCount ?? 0),
    restartCount: Number(record.restartCount ?? 0),
    nextRunAt: null,
    stats: record.stats && typeof record.stats === 'object' ? clone(record.stats) : {},
    state: record.state && typeof record.state === 'object' ? clone(record.state) : {},
    config: record.config && typeof record.config === 'object' ? clone(record.config) : {},
    intervalMs: clampInterval(record.intervalMs ?? definition.intervalMs, definition.intervalMs),
    updatedAt: record.updatedAt ?? now,
  };
}

function viewRecord(record, definition = getServiceDefinition(record.id)) {
  if (!record) return null;
  return {
    ...clone(record),
    alive: workers.has(record.id),
    runnable: definition ? Boolean(definition.runnable) : Boolean(record.runnable),
    definition: definition ? clone(definition) : null,
  };
}

async function ensureSeeded() {
  await mutate('services:seed', async () => {
    const now = new Date().toISOString();
    const existingRows = await dbGetAll(STORES.services);
    const existing = new Map(existingRows.map(row => [row.id, row]));
    const documentRows = await dbGetAll(STORES.documents);
    const legacySources = new Map(
      documentRows
        .filter(row => row.collection === 'ingest_sources' && row.doc)
        .map(row => [String(row.doc.id ?? row.id), row.doc]),
    );
    for (const definition of SERVICE_DEFINITIONS) {
      const prior = existing.get(definition.id);
      if (!prior) {
        const legacy = legacySources.get(definition.sourceId);
        let preferred = null;
        if (legacy && typeof legacy.enabled === 'boolean') {
          preferred = {
            desired: legacy.enabled ? 'running' : 'stopped',
            ...(legacy.status?.stats ? { stats: legacy.status.stats } : {}),
            ...(legacy.status?.lastRunAt ? { lastRunAt: legacy.status.lastRunAt } : {}),
            ...(legacy.status?.lastSuccessAt ? { lastSuccessAt: legacy.status.lastSuccessAt } : {}),
            ...(legacy.status?.lastError
              ? { lastError: legacy.status.lastError, lastErrorAt: legacy.status.lastErrorAt }
              : {}),
          };
        }
        await dbPut(STORES.services, createServiceRecord(definition, now, preferred));
        continue;
      }
      const normalized = normalizeStoredRecord(prior, definition, now);
      if (JSON.stringify(normalized) !== JSON.stringify(prior)) {
        await dbPut(STORES.services, normalized);
      }
    }
  });
}

async function updateRecord(id, updater, { silent = false } = {}) {
  const saved = await mutate(`service:${id}`, async () => {
    const current = await dbGet(STORES.services, id);
    if (!current) return null;
    const patch = typeof updater === 'function' ? await updater(current) : updater;
    if (!patch) return current;
    const next = { ...current, ...patch, id, updatedAt: new Date().toISOString() };
    await dbPut(STORES.services, next);
    return next;
  });
  if (saved && !silent) {
    const view = viewRecord(saved);
    notifyBrowserData('services', 'update', id);
    for (const listener of [...listeners]) {
      try {
        listener(view);
      } catch {
        // A broken observer must not stop the manager.
      }
    }
  }
  return saved;
}

async function getDocument(collection, id) {
  const row = await dbGet(STORES.documents, `${collection}/${id}`);
  return row?.doc ?? null;
}

async function listDocuments(collection) {
  const rows = await dbGetAll(STORES.documents);
  return rows
    .filter(row => row.collection === collection)
    .map(row => clone(row.doc));
}

/* --------------------------------------------------------------------- logs */

/** Append a log line for a service into the unified event log. */
export async function logService(serviceId, level, message, data = {}) {
  const id = String(serviceId);
  const source = serviceLogSource(id);
  try {
    const event = await appendBrowserEvent({
      type: 'log.appended',
      source,
      subject: source,
      payload: {
        level: normalizeLevel(level),
        message: String(message ?? '').slice(0, 8000),
        data: data && typeof data === 'object' ? data : { value: data },
        serviceId: id,
      },
    });
    return {
      id: event.id,
      at: event.at,
      recordedAt: event.recordedAt,
      level: event.payload.level,
      source,
      msg: event.payload.message,
      data: event.payload.data,
    };
  } catch {
    return null;
  }
}

export async function getServiceLogs(serviceId, { limit = 100, level = '' } = {}) {
  return recentBrowserLogs({
    limit,
    level: level || undefined,
    source: serviceLogSource(serviceId),
  });
}

export async function clearServiceLogs(serviceId) {
  const source = serviceLogSource(serviceId);
  let removed = 0;
  await mutate('events', async () => {
    const rows = await dbGetAll(STORES.events);
    for (const row of rows) {
      if (row.type === 'log.appended' && row.source === source) {
        await dbDelete(STORES.events, row.id);
        removed += 1;
      }
    }
  });
  return { serviceId: String(serviceId), removed };
}

/* ------------------------------------------------------------- worker inputs */

async function prepareWorkerState(record, definition) {
  const config = { ...(record.config ?? {}) };
  if (definition.provider === 'github') {
    const secret = await getDocument('secrets', 'github_token');
    const token =
      typeof secret?.value === 'string'
        ? secret.value
        : secret?.secret ?? (typeof secret?.value === 'object' ? secret.value?.token : '');
    if (token) config.githubToken = String(token);
  }
  if (definition.provider === 'google') {
    const secret = await getDocument('secrets', 'google_tokens');
    if (secret?.value) config.googleTokens = clone(secret.value);
    else if (secret?.refresh_token || secret?.access_token) {
      config.googleTokens = clone({
        ...(secret.access_token ? { access_token: secret.access_token } : {}),
        ...(secret.refresh_token ? { refresh_token: secret.refresh_token } : {}),
      });
    }
  }

  let inputs = {};
  if (definition.pipeline === 'github.fetch') {
    const repos = await listDocuments('repos');
    const batchSize = Math.max(1, Math.min(25, Number(config.batchSize) || 2));
    inputs.repos = repos
      .filter(repo => repo && !repo.fetchedAt && Number(repo.fetchAttempts ?? 0) < 3)
      .sort(
        (a, b) =>
          Number(b.stars ?? b.stargazers_count ?? 0) - Number(a.stars ?? a.stargazers_count ?? 0) ||
          Number(a.id) - Number(b.id),
      )
      .slice(0, batchSize);
  }
  return {
    config,
    inputs,
    intervalMs: clampInterval(record.intervalMs ?? definition.intervalMs, definition.intervalMs),
  };
}

async function persistWrites(serviceId, writes) {
  if (!Array.isArray(writes) || !writes.length) return 0;
  let count = 0;
  for (const write of writes.slice(0, MAX_WRITES_PER_CYCLE)) {
    if (!write || typeof write !== 'object') continue;
    const collection = String(write.collection ?? '').trim();
    if (!collection) continue;
    if (write.operation === 'delete') {
      const id = String(write.id ?? '').trim();
      if (!id) continue;
      await dbDelete(STORES.documents, `${collection}/${id}`);
      notifyBrowserData(collection, 'delete', id);
      count += 1;
      continue;
    }
    const doc = write.doc && typeof write.doc === 'object' ? clone(write.doc) : null;
    const id = String(write.id ?? doc?.id ?? '').trim();
    if (!id || !doc) continue;
    if (doc.id === undefined || doc.id === null) doc.id = id;
    await dbPut(STORES.documents, { key: `${collection}/${id}`, collection, id, doc });
    notifyBrowserData(collection, 'update', id);
    count += 1;
  }
  if (Array.isArray(writes) && writes.length > MAX_WRITES_PER_CYCLE) {
    void logService(
      serviceId,
      'warn',
      `Dropped ${writes.length - MAX_WRITES_PER_CYCLE} writes above the per-cycle limit.`,
      { limit: MAX_WRITES_PER_CYCLE, attempted: writes.length },
    );
  }
  return count;
}

/* --------------------------------------------------------------- worker glue */

function cleanupWorkerEntry(entry) {
  if (!entry || entry.closed) return;
  entry.closed = true;
  clearTimeout(entry.readyTimer);
  for (const dispose of entry.disposers.splice(0)) {
    try {
      dispose();
    } catch {
      // Listener removal is best-effort during shutdown.
    }
  }
  try {
    entry.worker?.terminate?.();
  } catch {
    // The worker may already be gone.
  }
  if (workers.get(entry.serviceId) === entry) workers.delete(entry.serviceId);
  entry.readyReject?.(
    serviceError('Service worker stopped before it was ready.', 409, 'WORKER_STOPPED'),
  );
  for (const resolve of entry.stopWaiters.splice(0)) {
    try {
      resolve();
    } catch {
      // Ignore waiter errors.
    }
  }
}

async function markWorkerFailure(serviceId, rawError, { allowRestart = true } = {}) {
  const message = String(rawError?.message ?? rawError ?? 'Worker failed');
  const code = rawError?.code ?? null;
  await logService(serviceId, 'error', `Service worker failed: ${message}`, {
    code,
    status: rawError?.status ?? null,
  });
  const saved = await updateRecord(serviceId, current => ({
    status: 'error',
    phase: 'error',
    lastError: message,
    lastErrorAt: new Date().toISOString(),
    lastHeartbeatAt: new Date().toISOString(),
    nextRunAt: null,
    errorCount: Number(current.errorCount ?? 0) + 1,
    note: code ? String(code) : 'Worker error',
  }));
  if (
    allowRestart &&
    options.autoRestart &&
    saved?.desired === 'running' &&
    saved?.autoStart !== false
  ) {
    scheduleRestart(serviceId);
  }
  return saved;
}

async function handleEntryFailure(entry, rawError, { allowRestart = true } = {}) {
  if (!entry || entry.closed) return null;
  cleanupWorkerEntry(entry);
  return markWorkerFailure(entry.serviceId, rawError, { allowRestart });
}

function scheduleRestart(serviceId) {
  if (restartTimers.has(serviceId)) return;
  const attempts = Number(restartAttempts.get(serviceId) ?? 0) + 1;
  if (attempts > MAX_RESTART_ATTEMPTS) {
    void logService(serviceId, 'error', `Giving up restarting worker after ${MAX_RESTART_ATTEMPTS} attempts.`);
    return;
  }
  restartAttempts.set(serviceId, attempts);
  const delay = Math.min(
    MAX_RESTART_DELAY_MS,
    Math.max(250, Number(options.restartBaseDelayMs) || 1000) * 2 ** (attempts - 1),
  );
  void logService(
    serviceId,
    'warn',
    `Restarting worker in ${Math.round(delay / 100) / 10}s (attempt ${attempts}).`,
  );
  const timer = setTimeout(() => {
    restartTimers.delete(serviceId);
    void (async () => {
      const record = await dbGet(STORES.services, serviceId);
      if (!record || record.desired !== 'running' || record.autoStart === false) return;
      if (workers.has(serviceId)) return;
      const definition = getServiceDefinition(serviceId);
      if (!definition?.runnable) return;
      try {
        await updateRecord(serviceId, current => ({
          status: 'starting',
          phase: 'idle',
          nextRunAt: null,
          lastHeartbeatAt: new Date().toISOString(),
        }));
        const { entry, readyPromise } = await spawnWorker(await dbGet(STORES.services, serviceId), {
          runOnce: false,
          resume: true,
        });
        readyPromise.catch(error => {
          void handleEntryFailure(entry, error, { allowRestart: true });
        });
        await updateRecord(serviceId, current => ({
          restartCount: Number(current.restartCount ?? 0) + 1,
        }));
      } catch (error) {
        await markWorkerFailure(serviceId, error, {
          allowRestart: error?.code !== 'NO_WORKER',
        });
      }
    })();
  }, delay);
  timer.unref?.();
  restartTimers.set(serviceId, timer);
}

async function finishWorkerEntry(entry, { natural = false } = {}) {
  if (!entry || entry.closed) return null;
  cleanupWorkerEntry(entry);
  const now = new Date().toISOString();
  const saved = await updateRecord(entry.serviceId, current => ({
    status: 'stopped',
    phase: current.phase === 'running' ? 'idle' : current.phase,
    nextRunAt: null,
    lastHeartbeatAt: now,
    note: entry.oneShot
      ? current.note
      : current.desired === 'running'
        ? current.note || 'Stopped'
        : 'Stopped',
  }));
  if (
    natural &&
    !entry.stopping &&
    !entry.oneShot &&
    saved?.desired === 'running' &&
    saved?.autoStart !== false &&
    options.autoRestart
  ) {
    scheduleRestart(entry.serviceId);
  }
  return saved;
}

async function handleWorkerMessage(entry, message) {
  if (!entry || entry.closed || !message || typeof message !== 'object') return;
  const serviceId = entry.serviceId;
  switch (message.type) {
    case 'ready': {
      await updateRecord(serviceId, current => ({
        status: 'running',
        phase: current.phase === 'error' ? 'error' : current.phase ?? 'idle',
        lastError: null,
        lastErrorAt: null,
        nextRunAt: null,
        lastHeartbeatAt: new Date().toISOString(),
      }));
      entry.readyResolve?.();
      return;
    }
    case 'phase': {
      const at = message.at ?? new Date().toISOString();
      await updateRecord(serviceId, current => ({
        status: 'running',
        phase: 'running',
        lastAttemptAt: at,
        lastRunAt: at,
        lastHeartbeatAt: at,
        nextRunAt: null,
      }));
      return;
    }
    case 'log': {
      await logService(serviceId, message.level, message.message, message.data);
      return;
    }
    case 'request-input': {
      const record = await dbGet(STORES.services, serviceId);
      const definition = getServiceDefinition(serviceId);
      if (!record || !definition || entry.closed) return;
      const prepared = await prepareWorkerState(record, definition);
      postMessageSafe(entry.worker, {
        type: 'input',
        requestId: message.requestId,
        config: prepared.config,
        inputs: prepared.inputs,
        intervalMs: prepared.intervalMs,
      });
      return;
    }
    case 'cycle': {
      let outcome = message;
      if (Array.isArray(message.writes) && message.writes.length) {
        try {
          await persistWrites(serviceId, message.writes);
        } catch (error) {
          await logService(
            serviceId,
            'error',
            `Could not persist pipeline output: ${error?.message ?? error}`,
            { code: error?.code ?? null },
          );
          outcome = {
            ...message,
            ok: false,
            error: {
              name: 'WriteError',
              message: `Could not persist pipeline output: ${error?.message ?? error}`,
              code: error?.code ?? 'WRITE_FAILED',
            },
          };
        }
      }
      const at = outcome.at ?? new Date().toISOString();
      await updateRecord(serviceId, current => {
        if (outcome.ok) {
          restartAttempts.set(serviceId, 0);
          const interval = clampInterval(
            outcome.intervalMs ?? current.intervalMs ?? 60_000,
            current.intervalMs ?? 60_000,
          );
          return {
            status: 'running',
            phase: 'success',
            lastRunAt: at,
            lastAttemptAt: outcome.startedAt ?? at,
            lastSuccessAt: at,
            lastError: null,
            lastErrorAt: null,
            note: outcome.note ?? current.note ?? '',
            runCount: Number(current.runCount ?? 0) + 1,
            state:
              outcome.state && typeof outcome.state === 'object'
                ? clone(outcome.state)
                : current.state,
            stats:
              outcome.stats && typeof outcome.stats === 'object'
                ? { ...current.stats, ...outcome.stats }
                : current.stats,
            nextRunAt:
              current.desired === 'running' && !entry.oneShot
                ? new Date(Date.now() + interval).toISOString()
                : null,
            lastHeartbeatAt: at,
          };
        }
        return {
          status: 'running',
          phase: 'error',
          lastRunAt: at,
          lastAttemptAt: outcome.startedAt ?? at,
          lastError: outcome.error?.message ?? 'Pipeline failed',
          lastErrorAt: at,
          errorCount: Number(current.errorCount ?? 0) + 1,
          note: outcome.error?.code ? String(outcome.error.code) : 'Pipeline error',
          state:
            outcome.state && typeof outcome.state === 'object'
              ? clone(outcome.state)
              : current.state,
          nextRunAt:
            current.desired === 'running' && !entry.oneShot
              ? new Date(Date.now() + Number(current.intervalMs ?? 60_000)).toISOString()
              : null,
          lastHeartbeatAt: at,
        };
      });
      return;
    }
    case 'fatal': {
      await handleEntryFailure(
        entry,
        message.error ?? { message: 'Service worker failed' },
        { allowRestart: !entry.oneShot },
      );
      return;
    }
    case 'stopped': {
      await finishWorkerEntry(entry, { natural: !entry.stopping });
      return;
    }
    default:
      return;
  }
}

async function spawnWorker(record, { runOnce = false, resume = false } = {}) {
  const definition = getServiceDefinition(record.id);
  if (!definition?.runnable) {
    throw serviceError(
      `${definition?.label ?? record.id} cannot run in this build. ${definition?.reason ?? ''}`.trim(),
      400,
      'NOT_RUNNABLE',
    );
  }
  const existing = workers.get(record.id);
  if (existing && !existing.closed) {
    return { entry: existing, readyPromise: existing.readyPromise };
  }
  const prepared = await prepareWorkerState(record, definition);
  const factory = workerFactory ?? defaultWorkerFactory;
  let worker;
  try {
    worker = factory({
      serviceId: record.id,
      pipeline: definition.pipeline,
      runOnce: Boolean(runOnce),
    });
  } catch (error) {
    throw serviceError(
      `Could not create a service worker: ${error?.message ?? error}`,
      503,
      'WORKER_CREATE_FAILED',
    );
  }
  if (!worker) {
    throw serviceError(
      'Dedicated workers are unavailable in this environment.',
      503,
      'NO_WORKER',
    );
  }

  const entry = {
    serviceId: record.id,
    pipeline: definition.pipeline,
    label: definition.label,
    worker,
    oneShot: Boolean(runOnce),
    resume: Boolean(resume),
    stopping: false,
    stopReason: null,
    closed: false,
    chain: Promise.resolve(),
    stopWaiters: [],
    readyResolved: false,
    readyResolve: null,
    readyReject: null,
    readyTimer: null,
    disposers: [],
  };
  entry.readyPromise = new Promise((resolve, reject) => {
    entry.readyResolve = () => {
      if (entry.readyResolved) return;
      entry.readyResolved = true;
      clearTimeout(entry.readyTimer);
      resolve(entry);
    };
    entry.readyReject = error => {
      if (entry.readyResolved) return;
      clearTimeout(entry.readyTimer);
      reject(error);
    };
    entry.readyTimer = setTimeout(() => {
      if (entry.readyResolved) return;
      entry.readyReject(
        serviceError('Service worker did not become ready in time.', 504, 'WORKER_TIMEOUT'),
      );
    }, Math.max(100, Number(options.readyTimeoutMs) || 5_000));
    entry.readyTimer.unref?.();
  });
  entry.readyPromise.catch(() => {});

  const onMessage = event => {
    if (entry.closed) return;
    const message = event?.data;
    if (!message || typeof message !== 'object') return;
    entry.chain = entry.chain
      .then(() => handleWorkerMessage(entry, message))
      .catch(error => {
        void logService(
          entry.serviceId,
          'error',
          `Service manager could not process a worker message: ${error?.message ?? error}`,
        );
      });
  };
  const onError = event => {
    if (entry.closed) return;
    event?.preventDefault?.();
    const error = event?.error ?? new Error(event?.message || 'Service worker crashed');
    void handleEntryFailure(
      entry,
      {
        name: error?.name ?? 'Error',
        message: error?.message ?? String(error),
        code: error?.code ?? 'WORKER_ERROR',
      },
      { allowRestart: !entry.oneShot },
    );
  };
  entry.disposers.push(listenWorker(worker, 'message', onMessage));
  entry.disposers.push(listenWorker(worker, 'error', onError));
  workers.set(record.id, entry);

  try {
    worker.postMessage?.({
      type: 'start',
      service: { id: definition.id, pipeline: definition.pipeline, label: definition.label },
      config: prepared.config,
      state: record.state ?? {},
      inputs: prepared.inputs,
      intervalMs: prepared.intervalMs,
      runOnce: Boolean(runOnce),
    });
  } catch (error) {
    cleanupWorkerEntry(entry);
    throw serviceError(
      `Could not start the service worker: ${error?.message ?? error}`,
      503,
      'WORKER_START_FAILED',
    );
  }
  return { entry, readyPromise: entry.readyPromise };
}

async function requestEntryStop(entry, reason) {
  if (!entry || entry.closed) return;
  entry.stopping = true;
  entry.stopReason = reason;
  await new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(50, Number(options.stopTimeoutMs) || 2_000));
    timer.unref?.();
    entry.stopWaiters.push(finish);
    if (!postMessageSafe(entry.worker, { type: 'stop', reason })) finish();
  });
  if (!entry.closed) cleanupWorkerEntry(entry);
}

/* --------------------------------------------------------------- public API */

/** Seed the store, normalize stale runtime status and resume desired services. */
export function ensureServiceManager() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    await ensureSeeded();
    const rows = await dbGetAll(STORES.services);
    const resume = rows.filter(
      row =>
        row.desired === 'running' &&
        row.autoStart !== false &&
        getServiceDefinition(row.id)?.runnable,
    );
    for (const row of resume) {
      if (workers.has(row.id)) continue;
      void (async () => {
        try {
          await updateRecord(row.id, current => ({
            status: 'starting',
            phase: 'idle',
            nextRunAt: null,
            lastHeartbeatAt: new Date().toISOString(),
          }));
          const current = await dbGet(STORES.services, row.id);
          if (!current || current.desired !== 'running') return;
          const { entry, readyPromise } = await spawnWorker(current, { runOnce: false, resume: true });
          readyPromise.catch(error => {
            void handleEntryFailure(entry, error, { allowRestart: true });
          });
        } catch (error) {
          await markWorkerFailure(row.id, error, {
            allowRestart: error?.code !== 'NO_WORKER',
          });
        }
      })();
    }
  })().catch(error => {
    initPromise = null;
    throw error;
  });
  return initPromise;
}

export async function listServices() {
  await ensureServiceManager();
  const rows = await dbGetAll(STORES.services);
  return rows
    .map(row => viewRecord(row))
    .sort((a, b) => {
      const oa = getServiceDefinition(a.id)?.order ?? 10_000;
      const ob = getServiceDefinition(b.id)?.order ?? 10_000;
      return oa - ob || String(a.label).localeCompare(String(b.label));
    });
}

export async function getService(id) {
  await ensureServiceManager();
  const row = await dbGet(STORES.services, String(id));
  return row ? viewRecord(row) : null;
}

export function subscribeServices(listener) {
  if (typeof listener !== 'function') return () => undefined;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function startService(id) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  if (!definition) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  const existing = await dbGet(STORES.services, serviceId);
  if (!existing) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (!definition.runnable) {
    throw serviceError(
      `${definition.label} cannot be started in this build. ${definition.reason ?? ''}`.trim(),
      400,
      'NOT_RUNNABLE',
    );
  }
  if (restartTimers.has(serviceId)) {
    clearTimeout(restartTimers.get(serviceId));
    restartTimers.delete(serviceId);
  }
  restartAttempts.delete(serviceId);

  const live = workers.get(serviceId);
  if (live && !live.closed && live.oneShot) {
    await requestEntryStop(live, 'replaced by continuous run');
  }

  await updateRecord(serviceId, current => ({
    desired: 'running',
    autoStart: true,
    status: 'starting',
    phase: 'idle',
    nextRunAt: null,
    lastError: current.status === 'error' || current.phase === 'error' ? null : current.lastError,
    lastErrorAt: current.status === 'error' || current.phase === 'error' ? null : current.lastErrorAt,
    lastHeartbeatAt: new Date().toISOString(),
  }));

  const currentLive = workers.get(serviceId);
  if (currentLive && !currentLive.closed) {
    return viewRecord(await dbGet(STORES.services, serviceId), definition);
  }

  await logService(serviceId, 'info', 'Starting service worker.', { reason: 'start' });
  try {
    const record = await dbGet(STORES.services, serviceId);
    const { entry, readyPromise } = await spawnWorker(record, { runOnce: false, resume: false });
    await readyPromise;
    return viewRecord(await dbGet(STORES.services, serviceId), definition);
  } catch (error) {
    const liveEntry = workers.get(serviceId);
    if (liveEntry) cleanupWorkerEntry(liveEntry);
    const saved = await markWorkerFailure(serviceId, error, {
      allowRestart: false,
    });
    return viewRecord(saved ?? (await dbGet(STORES.services, serviceId)), definition);
  }
}

export async function stopService(id, { reason = 'manual', keepDesired = false } = {}) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  const existing = await dbGet(STORES.services, serviceId);
  if (!existing) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (restartTimers.has(serviceId)) {
    clearTimeout(restartTimers.get(serviceId));
    restartTimers.delete(serviceId);
  }
  restartAttempts.delete(serviceId);

  const live = workers.get(serviceId);
  if (live && !live.closed) {
    await requestEntryStop(live, reason);
    await logService(
      serviceId,
      'info',
      keepDesired ? `Worker stopped (${reason}).` : `Service stopped (${reason}).`,
      { reason },
    );
  }

  const saved = await updateRecord(serviceId, current => ({
    desired: keepDesired ? current.desired : 'stopped',
    autoStart: keepDesired ? current.autoStart : false,
    status: 'stopped',
    phase: 'idle',
    nextRunAt: null,
    lastHeartbeatAt: new Date().toISOString(),
    note:
      reason === 'paused from Accounts'
        ? 'Paused'
        : keepDesired
          ? current.note || 'Stopped'
          : 'Stopped',
  }));
  return viewRecord(saved, definition);
}

export async function restartService(id) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  if (!definition) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (!definition.runnable) {
    throw serviceError(
      `${definition.label} cannot be started in this build. ${definition.reason ?? ''}`.trim(),
      400,
      'NOT_RUNNABLE',
    );
  }
  const existing = await dbGet(STORES.services, serviceId);
  if (!existing) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (workers.has(serviceId)) {
    await stopService(serviceId, { reason: 'restart', keepDesired: true });
  } else if (restartTimers.has(serviceId)) {
    clearTimeout(restartTimers.get(serviceId));
    restartTimers.delete(serviceId);
  }
  return startService(serviceId);
}

export async function triggerService(id, { reason = 'manual' } = {}) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  if (!definition) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (!definition.runnable) {
    throw serviceError(
      `${definition.label} cannot be started in this build. ${definition.reason ?? ''}`.trim(),
      400,
      'NOT_RUNNABLE',
    );
  }
  const record = await dbGet(STORES.services, serviceId);
  if (!record) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (restartTimers.has(serviceId)) {
    clearTimeout(restartTimers.get(serviceId));
    restartTimers.delete(serviceId);
  }

  const live = workers.get(serviceId);
  if (live && !live.closed) {
    postMessageSafe(live.worker, { type: 'trigger', reason });
    await logService(serviceId, 'info', `Run requested (${reason}).`, { reason });
    return { serviceId, started: true, oneShot: false, triggered: true };
  }

  if (record.desired === 'running' && record.autoStart !== false) {
    const started = await startService(serviceId);
    return {
      serviceId,
      started: started?.status !== 'error',
      oneShot: false,
      triggered: false,
    };
  }

  await updateRecord(serviceId, current => ({
    status: 'starting',
    phase: 'idle',
    nextRunAt: null,
    lastHeartbeatAt: new Date().toISOString(),
  }));
  await logService(serviceId, 'info', `Running one cycle (${reason}).`, { reason });
  try {
    const current = await dbGet(STORES.services, serviceId);
    const { readyPromise } = await spawnWorker(current, { runOnce: true, resume: false });
    await readyPromise;
    return { serviceId, started: true, oneShot: true, triggered: false };
  } catch (error) {
    const liveEntry = workers.get(serviceId);
    if (liveEntry) cleanupWorkerEntry(liveEntry);
    const saved = await markWorkerFailure(serviceId, error, { allowRestart: false });
    return {
      serviceId,
      started: false,
      oneShot: true,
      triggered: false,
      error: saved?.lastError ?? String(error?.message ?? error),
    };
  }
}

export async function setServiceEnabled(id, enabled) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  const record = await dbGet(STORES.services, serviceId);
  if (!definition || !record) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (typeof enabled !== 'boolean') {
    throw serviceError('A boolean `enabled` field is required', 400, 'BAD_REQUEST');
  }
  if (!definition.runnable) {
    if (restartTimers.has(serviceId)) {
      clearTimeout(restartTimers.get(serviceId));
      restartTimers.delete(serviceId);
    }
    const saved = await updateRecord(serviceId, current => ({
      desired: enabled ? 'running' : 'stopped',
      autoStart: false,
      status: 'stopped',
      phase: 'idle',
      nextRunAt: null,
      note: definition.reason ?? (enabled ? 'Not runnable in this build.' : 'Paused'),
    }));
    return viewRecord(saved, definition);
  }
  return enabled
    ? startService(serviceId)
    : stopService(serviceId, { reason: 'paused from Accounts' });
}

export async function setServiceInterval(id, intervalMs) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  const record = await dbGet(STORES.services, serviceId);
  if (!definition || !record) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  const next = clampInterval(intervalMs, record.intervalMs ?? definition.intervalMs);
  const saved = await updateRecord(serviceId, () => ({ intervalMs: next }));
  const live = workers.get(serviceId);
  if (live && !live.closed) {
    postMessageSafe(live.worker, { type: 'update', intervalMs: next });
  }
  return viewRecord(saved, definition);
}

export async function updateServiceConfig(id, patch = {}) {
  await ensureServiceManager();
  const serviceId = String(id);
  const definition = getServiceDefinition(serviceId);
  const record = await dbGet(STORES.services, serviceId);
  if (!definition || !record) throw serviceError(`Unknown service: ${serviceId}`, 404, 'NOT_FOUND');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw serviceError('A config object patch is required', 400, 'BAD_REQUEST');
  }
  const config = { ...(record.config ?? {}), ...clone(patch) };
  const saved = await updateRecord(serviceId, () => ({ config }));
  const live = workers.get(serviceId);
  if (live && !live.closed) {
    postMessageSafe(live.worker, { type: 'update', config: clone(config) });
  }
  return viewRecord(saved, definition);
}
