import { sendJson, readJson, wantMethod } from '../http.mjs';
import { buildAssistantAnswer, getAssistantState } from '../../lib/assistant.server.js';

export async function handleAssistant(req, res, url) {
  if (req.method === 'GET') {
    const sessionID = String(url?.searchParams?.get('session') || '');
    const limit = Number(url?.searchParams?.get('limit') || 8);
    const state = await getAssistantState({ sessionID, limit: Number.isFinite(limit) ? limit : 8 });
    sendJson(res, 200, state);
    return;
  }

  if (!wantMethod(req, res, 'POST')) return;

  let question = '';
  try {
    const body = await readJson(req);
    if (typeof body.question === 'string') question = body.question.slice(0, 500);
  } catch {
    sendJson(res, 400, { error: 'A JSON body with a question is required' });
    return;
  }
  question = question.trim();
  if (!question) {
    sendJson(res, 400, { error: 'A question is required' });
    return;
  }

  const answer = await buildAssistantAnswer(question, new Date());
  sendJson(res, 200, { ...answer, collectedAt: new Date().toISOString() });
}
