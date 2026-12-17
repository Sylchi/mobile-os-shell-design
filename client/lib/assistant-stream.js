/**
 * Client transport for the omnibar assistant.
 *
 * On the Node server the reply comes from `opencode serve` through
 * `POST /api/assistant/stream` (server-sent events: session, status, timeline,
 * delta, fallback, done, error). In the browser-only/static build the same call falls
 * back to the local `/api/assistant` answer and reveals it through the same
 * callback shape, so the inline reply pipeline doesn't need two code paths.
 */
import { isStaticMode } from './runtime.js';
import { apiPost } from './api-client.js';

const SESSION_KEY = 'orbit-assistant-session-v1';

export function readAssistantSession() {
  try {
    return localStorage.getItem(SESSION_KEY) || '';
  } catch {
    return '';
  }
}

export function saveAssistantSession(sessionID) {
  if (!sessionID) return;
  try {
    localStorage.setItem(SESSION_KEY, String(sessionID));
  } catch {
    // A full or blocked storage must not break the conversation.
  }
}

export function clearAssistantSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

/** Turn the local assistant's title/body/bullets shape into canvas markdown. */
export function answerToText(answer) {
  const parts = [];
  if (answer?.title) parts.push(`## ${answer.title}`);
  if (answer?.body) parts.push(String(answer.body));
  if (Array.isArray(answer?.bullets) && answer.bullets.length) {
    parts.push(answer.bullets.map(item => `- ${item}`).join('\n'));
  }
  return parts.join('\n\n').trim();
}

/**
 * Parse an SSE body from `/api/assistant/stream`.
 * Resolves with the final `done` payload; calls `onEvent(type, data)` for each
 * frame as soon as it lands.
 */
async function streamFromServer({ question, sessionID, signal, onEvent }) {
  let response;
  try {
    response = await fetch('/api/assistant/stream', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ question, sessionID }),
      signal,
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw abortError();
    throw new Error(error?.message || 'Could not reach the assistant stream');
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = text;
    try {
      const json = text ? JSON.parse(text) : null;
      message = json?.error || json?.message || text;
    } catch {
      // Keep the raw body as the error message.
    }
    throw new Error(message || `Assistant stream failed (${response.status})`);
  }
  if (!response.body) throw new Error('The assistant stream returned no body');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let final = null;
  let streamError = null;
  let fallbackReason = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (true) {
        const delimiter = buffer.match(/\r?\n\r?\n/);
        if (!delimiter || delimiter.index === undefined) break;
        const block = buffer.slice(0, delimiter.index);
        buffer = buffer.slice(delimiter.index + delimiter[0].length);
        let type = 'message';
        let data = '';
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) type = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trimStart();
        }
        if (!data) continue;
        let payload;
        try {
          payload = JSON.parse(data);
        } catch {
          continue;
        }
        if (type === 'error') {
          streamError = new Error(payload.message || 'Assistant failed');
          continue;
        }
        if (type === 'fallback') fallbackReason = String(payload.reason || fallbackReason || '');
        if (type === 'done') final = payload;
        onEvent?.(type, payload);
      }
    }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw abortError();
    throw error;
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore lock cleanup errors.
    }
  }

  if (signal?.aborted) throw abortError();
  if (streamError) throw streamError;
  if (!final) throw new Error('The assistant stream ended before a reply');
  return {
    text: final.text || '',
    sessionID: final.sessionID || sessionID || '',
    fallback: Boolean(final.fallback),
    fallbackReason: String(final.fallbackReason || fallbackReason || ''),
    interrupted: Boolean(final.interrupted),
    answer: final.answer || null,
  };
}

export async function streamAssistantReply({ question, sessionID = '', signal, onEvent } = {}) {
  if (isStaticMode()) {
    const answer = await apiPost('/api/assistant', { question, sessionID });
    if (signal?.aborted) throw abortError();
    const text = answerToText(answer) || String(answer?.body || '');
    onEvent?.('session', { sessionID });
    onEvent?.('status', { state: 'streaming' });
    onEvent?.('delta', { text });
    onEvent?.('done', { text, sessionID, fallback: true, answer });
    return { text, sessionID, fallback: true, answer: answer || null };
  }
  return streamFromServer({ question, sessionID, signal, onEvent });
}
