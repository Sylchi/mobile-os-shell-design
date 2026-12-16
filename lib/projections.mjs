import { COLLECTIONS, ensureSchema } from './mongo.server.js';

/**
 * Event log -> read-model projections. Projections are derived state: they
 * can always be cleared and rebuilt by replaying the append-only log.
 */
export async function applyEventProjection(event) {
  if (!event || typeof event.type !== 'string') return;
  const db = await ensureSchema();
  const state = db.collection(COLLECTIONS.osState);

  if (event.type === 'state.set' && typeof event.payload?.key === 'string') {
    await state.updateOne(
      { _id: event.payload.key },
      {
        $set: {
          value: event.payload.value ?? null,
          updatedAt: event.at,
          eventId: event._id ?? null,
          source: event.source ?? null,
          recordedAt: event.recordedAt ?? null,
        },
      },
      { upsert: true },
    );
  } else if (event.type === 'state.deleted' && typeof event.payload?.key === 'string') {
    await state.deleteOne({ _id: event.payload.key });
  }
}

/**
 * Clear the state projection and rebuild it from the event log in insertion
 * order. Safe to call on a fresh or test database; in production this is the
 * disaster-recovery / verification path.
 */
export async function rebuildProjections({ clear = true } = {}) {
  const db = await ensureSchema();
  const state = db.collection(COLLECTIONS.osState);
  if (clear) await state.deleteMany({});
  const cursor = db
    .collection(COLLECTIONS.events)
    .find({ type: { $in: ['state.set', 'state.deleted'] } })
    .sort({ _id: 1 });
  for await (const event of cursor) {
    if (event.type === 'state.set' && typeof event.payload?.key === 'string') {
      await state.updateOne(
        { _id: event.payload.key },
        {
          $set: {
            value: event.payload.value ?? null,
            updatedAt: event.at,
            eventId: event._id,
            source: event.source ?? null,
            recordedAt: event.recordedAt ?? null,
          },
        },
        { upsert: true },
      );
    } else if (event.type === 'state.deleted' && typeof event.payload?.key === 'string') {
      await state.deleteOne({ _id: event.payload.key });
    }
  }
  return state;
}
