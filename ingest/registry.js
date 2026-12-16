/**
 * Node-side shim for the shared ingestion catalog.
 *
 * The catalog lives under `client/lib/` so the static browser build can import
 * the same source of truth as the Node runners and the host server.
 */
export * from '../client/lib/ingest-registry.js';
