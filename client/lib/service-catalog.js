/**
 * Static service catalog for the browser service manager.
 *
 * Every managed service has a stable id and a worker pipeline. Ingestion
 * services are derived from the shared pipeline catalog
 * (`ingest-registry.js`), so the worker service manager and the Accounts
 * screen describe the same set of pipelines.
 *
 * Runtime state (desired/running state, config, interval, cursors, logs) lives
 * in IndexedDB; this module is dependency-free and safe to import in both the
 * page and dedicated workers.
 */
import { PROVIDERS, SOURCES, getSource } from './ingest-registry.js';

export const SERVICE_SOURCE_PREFIX = 'ingest.';

export function serviceIdForSource(sourceId) {
  return `${SERVICE_SOURCE_PREFIX}${sourceId}`;
}

export function sourceIdForService(serviceId) {
  const id = String(serviceId ?? '');
  return id.startsWith(SERVICE_SOURCE_PREFIX) ? id.slice(SERVICE_SOURCE_PREFIX.length) : null;
}

const PROVIDER_LABELS = Object.fromEntries(PROVIDERS.map(provider => [provider.id, provider.label]));

const INTERVALS = {
  pull: 300_000,
  stream: 60_000,
  enrich: 300_000,
  export: 300_000,
};

const DEFAULT_INTERVAL_MS = 60_000;
export const MIN_INTERVAL_MS = 1_000;
export const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Browser-side pipeline ids, keyed by ingestion source id. */
const PIPELINES = {
  'github.discover': 'github.discover',
  'github.fetch': 'github.fetch',
  'google.gmail': 'google.gmail',
  'google.drive': 'google.drive',
  'google.calendar': 'google.calendar',
  'google.notes': 'google.notes',
  'google.contacts': 'google.contacts',
};

/** @type {Array<Object>} */
export const SERVICE_DEFINITIONS = SOURCES.map(source => {
  const pipeline = PIPELINES[source.id] ?? null;
  const runnable = Boolean(source.runnable && pipeline);
  return {
    id: serviceIdForSource(source.id),
    kind: 'ingestion',
    sourceId: source.id,
    provider: source.provider,
    providerLabel: PROVIDER_LABELS[source.provider] ?? source.provider,
    pipeline,
    label: source.label,
    description: source.detail,
    auth: source.auth ?? null,
    intervalMs: INTERVALS[source.kind] ?? DEFAULT_INTERVAL_MS,
    runnable,
    defaultEnabled: source.defaultEnabled !== false,
    order: Number(source.order ?? 0),
    reason: runnable ? '' : 'This pipeline needs a host runner or import in this build.',
  };
}).sort((a, b) => a.order - b.order);

const BY_ID = new Map(SERVICE_DEFINITIONS.map(definition => [definition.id, definition]));
const BY_SOURCE = new Map(SERVICE_DEFINITIONS.map(definition => [definition.sourceId, definition]));

export function getServiceDefinition(id) {
  return BY_ID.get(String(id ?? '')) ?? null;
}

export function getServiceDefinitionForSource(sourceId) {
  const definition = BY_SOURCE.get(String(sourceId ?? ''));
  if (definition) return definition;
  const source = getSource(sourceId);
  return source ? getServiceDefinition(serviceIdForSource(source.id)) : null;
}

export function listServiceDefinitions() {
  return SERVICE_DEFINITIONS.map(definition => ({ ...definition }));
}
