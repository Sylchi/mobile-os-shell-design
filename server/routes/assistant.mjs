import { sendJson, readJson, wantMethod } from '../http.mjs';
import { buildAssistantAnswer, getAssistantState } from '../../lib/assistant.server.js';
import {
  completeAssistantReply,
  getOpenCodeStatus,
  streamAssistantReply,
} from '../../lib/opencode.server.js';

function answerToText(answer) {
  return [answer?.title, answer?.body, ...(Array.isArray(answer?.bullets) ? answer.bullets.map(item => `• ${item}`) : [])]
    .filter(Boolean)
    .join('\n\n');
}

export async function handleAssistant(req, res, url) {
  if (req.method === 'GET') {
    const sessionID = String(url?.searchParams?.get('session') || '');
    const limit = Number(url?.searchParams?.get('limit') || 8);
    const state = await getAssistantState({ sessionID, limit: Number.isFinite(limit) ? limit : 8 });
    sendJson(res, 200, { ...state, opencode: { ...state.opencode, bridge: getOpenCodeStatus() } });
    return;
  }

  if (!wantMethod(req, res, 'POST')) return;

  let question = '';
  let sessionID = '';
  try {
    const body = await readJson(req);
    if (typeof body.question === 'string') question = body.question.slice(0, 8000);
    if (typeof body.sessionID === 'string') sessionID = body.sessionID.slice(0, 120);
  } catch {
    sendJson(res, 400, { error: 'A JSON body with a question is required' });
    return;
  }
  question = question.trim();
  if (!question) {
    sendJson(res, 400, { error: 'A question is required' });
    return;
  }

  try {
    const reply = await completeAssistantReply({ question, sessionID });
    sendJson(res, 200, {
      title: '',
      body: reply.text,
      bullets: [],
      sources: [{ label: 'OpenCode', detail: 'opencode serve' }],
      sessionID: reply.sessionID,
      collectedAt: new Date().toISOString(),
    });
    return;
  } catch (error) {
    // Keep the local data-grounded assistant as the offline fallback.
    const answer = await buildAssistantAnswer(question, new Date());
    sendJson(res, 200, {
      ...answer,
      fallback: true,
      fallbackReason: String(error?.message || error),
      collectedAt: new Date().toISOString(),
    });
  }
}

/**
 * SSE bridge used by the omnibar. Deltas and timeline updates (reasoning, tool
 * calls and text segments) are relayed live from `opencode serve` so the
 * omnibar can show the agent's work incrementally as it happens.
 */
export async function handleAssistantStream(req, res) {
  if (!wantMethod(req, res, 'POST')) return;

  let question = '';
  let sessionID = '';
  try {
    const body = await readJson(req);
    if (typeof body.question === 'string') question = body.question.slice(0, 8000);
    if (typeof body.sessionID === 'string') sessionID = body.sessionID.slice(0, 120);
  } catch {
    sendJson(res, 400, { error: 'A JSON body with a question is required' });
    return;
  }
  question = question.trim();
  if (!question) {
    sendJson(res, 400, { error: 'A question is required' });
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  let completed = false;
  const abort = new AbortController();
  const send = (event, data) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  res.on('close', () => {
    if (!completed) {
      closed = true;
      abort.abort();
    }
  });
  const ping = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': keep-alive\n\n');
  }, 15_000);

  try {
    let streamedAny = false;
    let currentSession = sessionID;
    await streamAssistantReply({
      question,
      sessionID,
      signal: abort.signal,
      onSession(id) {
        currentSession = id;
        send('session', { sessionID: id });
      },
      onStatus(status) {
        send('status', { ...status, sessionID: currentSession });
      },
      onDelta(delta) {
        streamedAny = true;
        send('delta', { text: delta });
      },
      onTimeline(update) {
        send('timeline', update);
      },
      onDone(done) {
        send('done', {
          text: done.text,
          sessionID: done.sessionID || currentSession,
          interrupted: Boolean(done.interrupted),
        });
      },
    });
    completed = true;
  } catch (error) {
    completed = true;
    if (abort.signal.aborted || error?.name === 'AbortError') return;
    try {
      const reason = String(error?.message || error);
      const fallback = await buildAssistantAnswer(question, new Date());
      const answer = { ...fallback, fallbackReason: reason };
      const text = answerToText(fallback) || reason;
      send('fallback', { reason, answer });
      send('done', { text, sessionID: '', fallback: true, fallbackReason: reason, answer });
    } catch (fallbackError) {
      send('error', { message: String(error?.message || error), detail: String(fallbackError?.message || '') });
    }
  } finally {
    clearInterval(ping);
    if (!closed && !res.writableEnded) res.end();
  }
}
