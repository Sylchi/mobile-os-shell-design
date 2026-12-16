import { sendJson, readJson, limitParam, wantMethod } from '../http.mjs';
import { ensureDataIndexes } from '../../lib/mongo.server.js';
import { invalidateThreadCaches } from '../../lib/data/inbox.server.js';
import {
  addEntityEndpoint,
  applyEntityReceipt,
  createEntity,
  createEntityMessage,
  getEntity,
  getEntityByEndpoint,
  listEntities,
  listEntityMessages,
  removeEntityEndpoint,
  updateEntityMessage,
} from '../../lib/data.server.js';

const body = async req => {
  try {
    return (await readJson(req)) ?? {};
  } catch {
    const error = new Error('Invalid JSON body');
    error.status = 400;
    throw error;
  }
};

function fail(res, error, fallback = 'The entity store is unavailable') {
  const status = Number.isFinite(error?.status) && error.status >= 400 && error.status < 500 ? error.status : 503;
  sendJson(res, status, { error: status === 503 ? fallback : String(error?.message || error) });
}

/**
 * `/api/entities` — generic reachable things (people, devices, servers,
 * agents), their Orbit endpoint cards, and the messages exchanged with them.
 */
export async function handleEntities(req, res, url, pathname) {
  try {
    await ensureDataIndexes();
    const parts = pathname.split('/').filter(Boolean).slice(2);
    const [first, second, third, fourth] = parts;

    if (!first) {
      if (req.method === 'GET') {
        if (!wantMethod(req, res, 'GET')) return;
        sendJson(res, 200, { entities: await listEntities() });
        return;
      }
      if (!wantMethod(req, res, 'POST')) return;
      const data = await body(req);
      const entity = await createEntity({
        name: data.name,
        contactId: data.contactId ?? null,
        kind: data.kind ?? '',
      });
      invalidateThreadCaches();
      sendJson(res, 201, { entity });
      return;
    }

    if (first === 'receipt' && parts.length === 1) {
      if (!wantMethod(req, res, 'POST')) return;
      const data = await body(req);
      const result = await applyEntityReceipt({ signal: data.signal ?? data });
      if (result) invalidateThreadCaches();
      sendJson(res, 200, result ? { delivered: true, ...result } : { delivered: false });
      return;
    }

    if (first === 'by-endpoint' && parts.length === 2) {
      if (!wantMethod(req, res, 'GET')) return;
      sendJson(res, 200, { entity: await getEntityByEndpoint(second) });
      return;
    }

    if (parts.length === 1) {
      if (!wantMethod(req, res, 'GET')) return;
      const entity = await getEntity(first);
      if (!entity) {
        sendJson(res, 404, { error: 'Unknown entity' });
        return;
      }
      sendJson(res, 200, { entity });
      return;
    }

    if (parts.length === 2 && second === 'endpoints') {
      if (!wantMethod(req, res, 'POST')) return;
      const data = await body(req);
      const entity = await addEntityEndpoint(first, data.card ?? data);
      invalidateThreadCaches();
      sendJson(res, 201, { entity });
      return;
    }

    if (parts.length === 3 && second === 'endpoints') {
      if (!wantMethod(req, res, 'DELETE')) return;
      const entity = await removeEntityEndpoint(first, third);
      invalidateThreadCaches();
      sendJson(res, 200, { entity });
      return;
    }

    if (parts.length === 2 && second === 'messages') {
      if (req.method === 'GET') {
        if (!wantMethod(req, res, 'GET')) return;
        sendJson(res, 200, {
          messages: await listEntityMessages(first, { limit: limitParam(url, 200, 1, 2000) }),
        });
        return;
      }
      if (!wantMethod(req, res, 'POST')) return;
      const data = await body(req);
      const message = await createEntityMessage(first, {
        msgId: data.msgId,
        direction: data.direction,
        text: data.text,
        endpointId: data.endpointId ?? '',
        fromId: data.fromId ?? '',
        at: data.at ?? null,
      });
      invalidateThreadCaches();
      sendJson(res, 201, { message });
      return;
    }

    if (parts.length === 4 && second === 'messages' && fourth === 'status') {
      if (!wantMethod(req, res, 'POST')) return;
      const data = await body(req);
      const message = await updateEntityMessage(first, third, {
        status: data.status,
        endpointId: data.endpointId,
        error: data.error,
        attempt: data.attempt,
      });
      invalidateThreadCaches();
      sendJson(res, 200, { message });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    fail(res, error);
  }
}
