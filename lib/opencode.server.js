// OpenCode bridge for the omnibar.
//
// The shell talks to an `opencode serve` process instead of a binary. The
// server is started lazily on first use with an ephemeral port and a random
// password, or an explicit server can be supplied through
// OPENCODE_SERVER_URL + OPENCODE_PASSWORD. Sessions live in the project root
// so replies have the same context as the rest of the local OpenCode setup.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(process.env.ORBIT_WORKSPACE_DIR || ROOT);
const SERVER_START_TIMEOUT_MS = 15_000;
const REPLY_TIMEOUT_MS = Number(process.env.ORBIT_OPENCODE_TIMEOUT_MS || 5 * 60_000);
const AGENT_ID = String(process.env.ORBIT_OPENCODE_AGENT || process.env.OPENCODE_AGENT || '').trim();
const MODEL_REF = parseModelRef(process.env.ORBIT_OPENCODE_MODEL || process.env.OPENCODE_MODEL || '');

let service = null;
let starting = null;
const children = new Set();
const configuredSessions = new Set();

function parseModelRef(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const slash = raw.indexOf('/');
  const providerID = slash > 0 ? raw.slice(0, slash).trim() : 'opencode';
  const id = slash > 0 ? raw.slice(slash + 1).trim() : raw;
  if (!providerID || !id) return null;
  return { providerID, id };
}

function basicAuth(password) {
  return password ? `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` : '';
}

function explicitServer() {
  const url = process.env.OPENCODE_SERVER_URL || process.env.OPENCODE_URL;
  if (!url) return null;
  return {
    baseUrl: url.replace(/\/+$/, ''),
    password: process.env.OPENCODE_PASSWORD || '',
    auth: basicAuth(process.env.OPENCODE_PASSWORD || ''),
    child: null,
    alive: true,
    external: true,
  };
}

function spawnServer() {
  const password = crypto.randomBytes(24).toString('base64url');
  const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: WORKSPACE,
    env: { ...process.env, OPENCODE_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr = `${stderr}${chunk.toString()}`.slice(-2000);
  });

  const entry = {
    baseUrl: '',
    password,
    auth: basicAuth(password),
    child,
    alive: true,
    external: false,
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore shutdown errors.
      }
      children.delete(child);
      reject(new Error('OpenCode server did not start in time'));
    }, SERVER_START_TIMEOUT_MS);

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onData = chunk => {
      buffer = `${buffer}${chunk.toString()}`.slice(-2000);
      const match = buffer.match(/server listening on (http:\/\/\S+)/);
      if (!match || settled) return;
      settled = true;
      cleanup();
      entry.baseUrl = match[1].replace(/\/+$/, '');
      child.stdout.resume();
      resolve(entry);
    };
    const onExit = (code, signal) => {
      children.delete(child);
      entry.alive = false;
      if (service === entry) service = null;
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`OpenCode server exited (${code ?? signal})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`));
    };
    const onError = error => {
      children.delete(child);
      entry.alive = false;
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Could not start OpenCode server: ${error?.message || error}`));
    };
    child.stdout.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function ensureServer() {
  const external = explicitServer();
  if (external) return external;
  if (service?.alive) return service;
  if (!starting) {
    starting = spawnServer()
      .then(entry => {
        service = entry;
        return entry;
      })
      .finally(() => {
        starting = null;
      });
  }
  return starting;
}

function stopOpenCodeServer() {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Best-effort shutdown.
    }
  }
  children.clear();
  service = null;
  starting = null;
}

// Keep the child lifetime tied to this Node process. This server has no other
// SIGINT/SIGTERM handlers, so cleaning up here prevents orphaned `opencode serve`
// processes when the shell is stopped.
process.once('exit', stopOpenCodeServer);
process.once('SIGINT', () => {
  stopOpenCodeServer();
  process.exit(0);
});
process.once('SIGTERM', () => {
  stopOpenCodeServer();
  process.exit(0);
});

export function getOpenCodeStatus() {
  return {
    running: Boolean(service?.alive || (process.env.OPENCODE_SERVER_URL || process.env.OPENCODE_URL)),
    external: Boolean(process.env.OPENCODE_SERVER_URL || process.env.OPENCODE_URL),
    workspace: WORKSPACE,
    agent: AGENT_ID || 'build',
    model: MODEL_REF ? `${MODEL_REF.providerID}/${MODEL_REF.id}` : 'default',
  };
}

async function apiFetch(entry, pathname, { method = 'GET', body, signal, headers = {} } = {}) {
  const requestHeaders = {
    accept: 'application/json',
    ...(entry.auth ? { authorization: entry.auth } : {}),
    ...headers,
  };
  const init = { method, signal, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(`${entry.baseUrl}${pathname}`, init);
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') {
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      throw abortError;
    }
    throw new Error(`OpenCode request failed: ${error?.message || error}`);
  }
  const text = await response.text().catch(() => '');
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    const message =
      json?.message ||
      json?.error?.message ||
      (typeof json?.error === 'string' ? json.error : '') ||
      text ||
      response.statusText ||
      'OpenCode request failed';
    const error = new Error(message);
    error.status = response.status;
    error.body = json;
    throw error;
  }
  return json;
}

async function createSession(entry, title = 'Orbit omnibar') {
  const body = { title, location: { directory: WORKSPACE } };
  if (AGENT_ID) body.agent = AGENT_ID;
  if (MODEL_REF) body.model = MODEL_REF;
  const json = await apiFetch(entry, '/api/session', {
    method: 'POST',
    body,
  });
  const id = json?.data?.id;
  if (!id) throw new Error('OpenCode did not return a session id');
  return id;
}

async function applySessionConfig(entry, sessionID) {
  if ((!AGENT_ID && !MODEL_REF) || configuredSessions.has(sessionID)) return;
  configuredSessions.add(sessionID);
  try {
    if (AGENT_ID) {
      await apiFetch(entry, `/api/session/${encodeURIComponent(sessionID)}/agent`, {
        method: 'POST',
        body: { agent: AGENT_ID },
      });
    }
    if (MODEL_REF) {
      await apiFetch(entry, `/api/session/${encodeURIComponent(sessionID)}/model`, {
        method: 'POST',
        body: { model: MODEL_REF },
      });
    }
  } catch {
    // Existing sessions keep working if the server rejects a config override.
    configuredSessions.delete(sessionID);
  }
}

function validSessionId(value) {
  return /^ses_[A-Za-z0-9_-]+$/.test(String(value || ''));
}

async function resolveSession(entry, sessionID) {
  if (validSessionId(sessionID)) {
    try {
      const json = await apiFetch(entry, `/api/session/${encodeURIComponent(sessionID)}`);
      if (json?.data?.id) {
        await applySessionConfig(entry, json.data.id);
        return json.data.id;
      }
    } catch (error) {
      if (error?.status !== 404 && error?.status !== 400) throw error;
    }
  }
  const id = await createSession(entry);
  if (AGENT_ID || MODEL_REF) configuredSessions.add(id);
  return id;
}

async function readAssistantReply(entry, sessionID) {
  const json = await apiFetch(entry, `/api/session/${encodeURIComponent(sessionID)}/message?order=desc&limit=20`);
  const rows = Array.isArray(json?.data) ? json.data : [];
  const assistant = rows.find(row => row?.type === 'assistant');
  if (!assistant) return { text: '', error: null, finish: null, id: '' };
  const text = (assistant.content || [])
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n\n')
    .trim();
  return {
    text,
    error: assistant.error || null,
    finish: assistant.finish || null,
    id: assistant.id || '',
  };
}

function cleanReplyText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function waitFor(promise, { signal, timeout = REPLY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      const error = new Error('OpenCode timed out while replying');
      error.name = 'TimeoutError';
      reject(error);
    }, timeout);
    promise.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function subscribeToEvents(entry, sessionID, signal, { onDelta, onState }) {
  const controller = new AbortController();
  const relayAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relayAbort, { once: true });
  }
  let response;
  try {
    response = await fetch(`${entry.baseUrl}/api/event`, {
      headers: {
        ...(entry.auth ? { authorization: entry.auth } : {}),
        accept: 'text/event-stream',
      },
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) throw abortError();
    throw new Error(`OpenCode event stream failed: ${error?.message || error}`);
  }
  if (!response.ok || !response.body) {
    throw new Error(`OpenCode event stream failed (${response.status})`);
  }

  let settled = false;
  let resolveDone;
  let rejectDone;
  let started = false;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const settle = (value, error = null) => {
    if (settled) return;
    settled = true;
    if (error) rejectDone(error);
    else resolveDone(value);
  };

  (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        buffer = `${buffer}${decoder.decode(value, { stream: true })}`.replace(/\r\n/g, '\n');
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) data += line.slice(5).trimStart();
          }
          if (!data) continue;
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          const payload = event?.data || {};
          if (payload.sessionID !== sessionID) continue;
          const type = event.type;
          if (type === 'session.execution.started') {
            started = true;
            onState?.({ type });
          } else if (type === 'session.text.delta' && typeof payload.delta === 'string') {
            onDelta?.(payload.delta, payload.assistantMessageID || '');
          } else if (type === 'session.text.ended') {
            onState?.({ type, text: payload.text || '' });
          } else if (type === 'session.execution.succeeded') {
            settle('succeeded');
          } else if (type === 'session.execution.failed') {
            settle('failed');
          } else if (type === 'session.execution.interrupted') {
            settle('interrupted');
          } else if (type === 'session.idle' && started) {
            settle('idle');
          } else if (type === 'permission.asked') {
            onState?.({ type: 'permission' });
          }
        }
      }
      if (!settled) settle('stream-ended');
    } catch (error) {
      if (controller.signal.aborted) settle('aborted');
      else settle('stream-ended', error);
    }
  })();

  return {
    done,
    close() {
      if (!settled) settled = true;
      controller.abort();
      signal?.removeEventListener('abort', relayAbort);
    },
  };
}

/**
 * Stream an OpenCode reply through the event bus.
 * Callbacks are intentionally plain functions so the caller can relay them as
 * SSE frames to the browser without coupling this module to HTTP responses.
 */
export async function streamAssistantReply({
  question,
  sessionID = '',
  signal,
  onSession,
  onStatus,
  onDelta,
  onDone,
}) {
  const entry = await ensureServer();
  const sid = await resolveSession(entry, sessionID);
  onSession?.(sid);

  let accumulated = '';
  let activeMessageId = '';
  let stream = null;
  try {
    stream = await subscribeToEvents(entry, sid, signal, {
      onDelta(delta, assistantMessageID) {
        if (assistantMessageID && activeMessageId && assistantMessageID !== activeMessageId) {
          if (accumulated && !accumulated.endsWith('\n')) {
            accumulated += '\n\n';
            onDelta?.('\n\n');
          }
        }
        if (assistantMessageID) activeMessageId = assistantMessageID;
        accumulated += delta;
        onStatus?.({ state: 'streaming' });
        onDelta?.(delta);
      },
      onState(state) {
        if (state.type === 'session.text.ended' && !accumulated && state.text) {
          accumulated = state.text;
          onDelta?.(state.text);
        } else if (state.type === 'permission') {
          onStatus?.({ state: 'waiting' });
        } else if (state.type === 'session.execution.started') {
          onStatus?.({ state: 'thinking' });
        }
      },
    });

    await apiFetch(entry, `/api/session/${encodeURIComponent(sid)}/prompt`, {
      method: 'POST',
      body: { text: question },
      signal,
    });
    onStatus?.({ state: 'thinking' });

    const outcome = await waitFor(stream.done, { signal, timeout: REPLY_TIMEOUT_MS });
    if (signal?.aborted || outcome === 'aborted') throw abortError();

    if (outcome === 'interrupted') {
      const reply = await readAssistantReply(entry, sid).catch(() => null);
      onDone?.({
        text: cleanReplyText(accumulated || reply?.text || 'Interrupted.'),
        sessionID: sid,
        interrupted: true,
      });
      return { sessionID: sid, text: cleanReplyText(accumulated), interrupted: true };
    }

    const reply = await readAssistantReply(entry, sid).catch(() => null);
    if (outcome === 'failed' || reply?.finish === 'error' || reply?.error) {
      const detail = reply?.error?.message || reply?.error?.name || (reply?.error ? JSON.stringify(reply.error) : '');
      if (detail) throw new Error(detail);
      if (outcome === 'failed') throw new Error('OpenCode execution failed');
    }

    let finalText = cleanReplyText(accumulated);
    if (!finalText && reply?.text) finalText = cleanReplyText(reply.text);
    if (!finalText) finalText = 'No text returned.';
    onDone?.({ text: finalText, sessionID: sid });
    return { sessionID: sid, text: finalText };
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw abortError();
    if (error?.name === 'TimeoutError') {
      try {
        await apiFetch(entry, `/api/session/${encodeURIComponent(sid)}/interrupt`, { method: 'POST' });
      } catch {
        // Best-effort stop on timeout.
      }
    }
    throw error;
  } finally {
    try {
      stream?.close();
    } catch {
      // Ignore stream teardown errors.
    }
  }
}

/** Non-streaming convenience wrapper used by POST /api/assistant. */
export async function completeAssistantReply({ question, sessionID = '', signal } = {}) {
  let text = '';
  const result = await streamAssistantReply({
    question,
    sessionID,
    signal,
    onDelta(delta) {
      text += delta;
    },
    onDone(done) {
      if (done?.text) text = done.text;
    },
  });
  return { sessionID: result.sessionID, text: cleanReplyText(result.text || text) };
}

export { stopOpenCodeServer };
