import { COLLECTIONS, ensureSchema } from './mongo.server.js';

/** Read-only device status projections stored by the device agent. */

export async function readLatestDeviceState() {
  const db = await ensureSchema();
  const doc = await db.collection(COLLECTIONS.deviceState).findOne({ _id: 'latest' });
  if (!doc) return null;
  return {
    system: doc.system ?? null,
    at: doc.at ? new Date(doc.at).toISOString() : null,
  };
}

export async function readDaemonStatus() {
  const db = await ensureSchema();
  const doc = await db.collection(COLLECTIONS.deviceState).findOne({ _id: 'orbitd' });
  if (!doc) return null;
  const lastSeen = doc.lastSeenAt ? new Date(doc.lastSeenAt).getTime() : 0;
  return {
    name: doc.name ?? 'orbitd',
    pid: typeof doc.pid === 'number' ? doc.pid : null,
    uid: typeof doc.uid === 'number' ? doc.uid : null,
    startedAt: doc.startedAt ? new Date(doc.startedAt).toISOString() : null,
    lastSeenAt: doc.lastSeenAt ? new Date(doc.lastSeenAt).toISOString() : null,
    online: Date.now() - lastSeen < 30000,
  };
}
