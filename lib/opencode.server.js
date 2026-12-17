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
// Optional inactivity timeout for a reply. Unset/0 (the default) means the
// bridge waits for as long as the agent needs; the client aborts via `signal`
// when the user presses Stop.
const REPLY_IDLE_TIMEOUT_MS = Math.max(0, Number(process.env.ORBIT_OPENCODE_TIMEOUT_MS || 0) || 0);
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

const TIMELINE_DETAIL_LIMIT = 180;
const TIMELINE_INPUT_LIMIT = 3000;
const TIMELINE_OUTPUT_LIMIT = 6000;
const TIMELINE_ERROR_LIMIT = 1800;

function clipTimeline(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

function safeJson(value, space = 0) {
  try {
    return JSON.stringify(value, null, space) || '';
  } catch {
    return '';
  }
}

function displayToolPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const normalized = raw.replace(/\\/g, '/');
  const base = WORKSPACE.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized === base) return '.';
  if (base && normalized.startsWith(`${base}/`)) return normalized.slice(base.length + 1);
  return normalized;
}

/** A short human detail and a bounded payload for a tool call's input. */
export function summarizeToolInput(name, input) {
  if (input == null) return { detail: '', input: '' };
  if (typeof input !== 'object') {
    const raw = String(input);
    return {
      detail: clipTimeline(raw.split('\n')[0], TIMELINE_DETAIL_LIMIT),
      input: clipTimeline(raw, TIMELINE_INPUT_LIMIT),
    };
  }
  const key = String(name || '').toLowerCase();
  const pick = keys => {
    for (const field of keys) {
      const value = input[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (typeof value === 'number') return String(value);
    }
    return '';
  };
  let detail = '';
  if (key === 'grep') {
    const pattern = pick(['pattern']);
    const where = pick(['path', 'filePath', 'glob']);
    if (pattern && where) detail = `${pattern} · ${displayToolPath(where)}`;
    else detail = pattern || displayToolPath(where);
  } else if (['read', 'write', 'edit', 'patch', 'apply_patch', 'list', 'glob', 'ls'].includes(key)) {
    detail = displayToolPath(pick(['path', 'filePath', 'file', 'directory', 'pattern']));
  } else if (['bash', 'shell', 'terminal', 'run'].includes(key)) {
    detail = pick(['command', 'cmd', 'script']).split('\n')[0].trim();
  } else if (key === 'webfetch' || key === 'web_fetch') {
    detail = pick(['url']);
  } else if (key === 'websearch' || key === 'web_search') {
    detail = pick(['query']);
  } else if (key === 'task' || key === 'agent') {
    detail = pick(['description', 'prompt', 'title']);
  } else if (key === 'todowrite' || key === 'todoread' || key === 'todo_write' || key === 'todo_read') {
    detail = pick(['title', 'description']);
  }
  if (!detail) {
    detail = pick(['path', 'filePath', 'file', 'pattern', 'command', 'query', 'url', 'description', 'title', 'name', 'prompt']);
  }
  if (!detail) {
    for (const value of Object.values(input)) {
      if (typeof value === 'string' && value.trim()) {
        detail = value.trim().split('\n')[0];
        break;
      }
    }
  }
  if (!detail) detail = safeJson(input);
  return {
    detail: clipTimeline(detail, TIMELINE_DETAIL_LIMIT),
    input: clipTimeline(safeJson(input, 2), TIMELINE_INPUT_LIMIT),
  };
}

export function extractToolOutput(content) {
  if (typeof content === 'string') return clipTimeline(content.trim(), TIMELINE_OUTPUT_LIMIT);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string' && part.text) parts.push(part.text);
    else if (typeof part.content === 'string' && part.content) parts.push(part.content);
  }
  return clipTimeline(parts.join('\n').trim(), TIMELINE_OUTPUT_LIMIT);
}

export function extractToolError(error) {
  if (!error) return '';
  if (typeof error === 'string') return clipTimeline(error, TIMELINE_ERROR_LIMIT);
  if (typeof error.message === 'string' && error.message) {
    return clipTimeline(error.message, TIMELINE_ERROR_LIMIT);
  }
  return clipTimeline(safeJson(error) || 'Tool failed', TIMELINE_ERROR_LIMIT);
}

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function waitFor(promise, { signal, timeout = REPLY_IDLE_TIMEOUT_MS } = {}) {
  let touch = () => {};
  const done = new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => settle(reject, abortError());
    const arm = () => {
      if (!timeout || settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new Error('OpenCode timed out while replying');
        error.name = 'TimeoutError';
        settle(reject, error);
      }, timeout);
    };
    touch = () => {
      if (!settled) arm();
    };
    if (signal?.aborted) {
      settle(reject, abortError());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    arm();
    promise.then(
      value => settle(resolve, value),
      error => settle(reject, error),
    );
  });
  return { done, touch };
}

async function subscribeToEvents(entry, sessionID, signal, { onEvent, onActivity }) {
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
          onActivity?.(event);
          const type = event.type;
          onEvent?.(type, payload);
          if (type === 'session.execution.started') {
            started = true;
          } else if (type === 'session.execution.succeeded') {
            settle('succeeded');
          } else if (type === 'session.execution.failed') {
            settle('failed');
          } else if (type === 'session.execution.interrupted') {
            settle('interrupted');
          } else if (type === 'session.idle' && started) {
            settle('idle');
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
  onTimeline,
  onDone,
}) {
  const entry = await ensureServer();
  const sid = await resolveSession(entry, sessionID);
  onSession?.(sid);

  let accumulated = '';
  let activeMessageId = '';
  let stream = null;
  let touchReply = () => {};
  let lastStatus = '';
  const textSeen = new Set();
  const toolNames = new Map();

  const emitStatus = status => {
    const key = `${status?.state || ''}|${status?.name || ''}|${status?.detail || ''}`;
    if (key === lastStatus) return;
    lastStatus = key;
    onStatus?.(status);
  };
  const appendAccumulated = (messageId, text) => {
    if (!text) return;
    if (messageId && activeMessageId && messageId !== activeMessageId) {
      if (accumulated && !accumulated.endsWith('\n')) {
        accumulated += '\n\n';
        onDelta?.('\n\n');
      }
    }
    if (messageId) activeMessageId = messageId;
    accumulated += text;
  };

  try {
    stream = await subscribeToEvents(entry, sid, signal, {
      onActivity() {
        touchReply();
      },
      onEvent(type, payload) {
        const messageId = String(payload.assistantMessageID || '');
        const ordinal = Number.isInteger(payload.ordinal) ? payload.ordinal : 0;
        const segmentKey = `${messageId}:${ordinal}`;

        if (type === 'session.execution.started') {
          emitStatus({ state: 'thinking' });
        } else if (type === 'session.reasoning.started') {
          emitStatus({ state: 'thinking' });
          onTimeline?.({
            id: `${messageId}:reasoning:${ordinal}`,
            kind: 'reasoning',
            status: 'streaming',
          });
        } else if (type === 'session.reasoning.delta' && typeof payload.delta === 'string') {
          onTimeline?.({
            id: `${messageId}:reasoning:${ordinal}`,
            kind: 'reasoning',
            append: payload.delta,
          });
        } else if (type === 'session.reasoning.ended') {
          const update = {
            id: `${messageId}:reasoning:${ordinal}`,
            kind: 'reasoning',
            status: 'done',
          };
          if (typeof payload.text === 'string' && payload.text) update.text = payload.text;
          onTimeline?.(update);
        } else if (type === 'session.text.started') {
          emitStatus({ state: 'streaming' });
          onTimeline?.({
            id: `${messageId}:text:${ordinal}`,
            kind: 'text',
            status: 'streaming',
          });
        } else if (type === 'session.text.delta' && typeof payload.delta === 'string') {
          textSeen.add(segmentKey);
          appendAccumulated(messageId, payload.delta);
          emitStatus({ state: 'streaming' });
          onTimeline?.({
            id: `${messageId}:text:${ordinal}`,
            kind: 'text',
            append: payload.delta,
          });
          onDelta?.(payload.delta);
        } else if (type === 'session.text.ended') {
          const full = typeof payload.text === 'string' ? payload.text : '';
          if (full && !textSeen.has(segmentKey)) {
            textSeen.add(segmentKey);
            appendAccumulated(messageId, full);
            onDelta?.(full);
          }
          const update = {
            id: `${messageId}:text:${ordinal}`,
            kind: 'text',
            status: 'done',
          };
          if (full) update.text = full;
          onTimeline?.(update);
        } else if (type === 'session.tool.input.started') {
          const callId = String(payload.id || '');
          if (!callId) return;
          const name = String(payload.name || toolNames.get(callId) || 'tool');
          toolNames.set(callId, name);
          emitStatus({ state: 'tool', name });
          onTimeline?.({ id: `tool:${callId}`, kind: 'tool', name, status: 'running' });
        } else if (type === 'session.tool.called') {
          const callId = String(payload.id || '');
          if (!callId) return;
          const name = toolNames.get(callId) || String(payload.name || 'tool');
          toolNames.set(callId, name);
          const { detail, input } = summarizeToolInput(name, payload.input);
          emitStatus({ state: 'tool', name, detail });
          onTimeline?.({
            id: `tool:${callId}`,
            kind: 'tool',
            name,
            status: 'running',
            detail,
            input,
          });
        } else if (type === 'session.tool.success') {
          const callId = String(payload.id || '');
          if (!callId) return;
          const update = { id: `tool:${callId}`, kind: 'tool', status: 'success' };
          const name = toolNames.get(callId);
          if (name) update.name = name;
          const output = extractToolOutput(payload.content);
          if (output) update.output = output;
          onTimeline?.(update);
          emitStatus({ state: 'thinking' });
        } else if (type === 'session.tool.failed') {
          const callId = String(payload.id || '');
          if (!callId) return;
          const update = { id: `tool:${callId}`, kind: 'tool', status: 'failed' };
          const name = toolNames.get(callId);
          if (name) update.name = name;
          const error = extractToolError(payload.error);
          if (error) update.error = error;
          onTimeline?.(update);
          emitStatus({ state: 'thinking' });
        } else if (type === 'permission.asked') {
          emitStatus({ state: 'waiting' });
        }
      },
    });

    await apiFetch(entry, `/api/session/${encodeURIComponent(sid)}/prompt`, {
      method: 'POST',
      body: { text: question },
      signal,
    });
    emitStatus({ state: 'thinking' });

    const waiting = waitFor(stream.done, { signal, timeout: REPLY_IDLE_TIMEOUT_MS });
    touchReply = waiting.touch;
    const outcome = await waiting.done;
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
    const interrupt = async () => {
      try {
        await apiFetch(entry, `/api/session/${encodeURIComponent(sid)}/interrupt`, { method: 'POST' });
      } catch {
        // Best-effort stop when the user presses Stop/Esc or the reply times out.
      }
    };
    if (error?.name === 'AbortError' || signal?.aborted) {
      await interrupt();
      throw abortError();
    }
    if (error?.name === 'TimeoutError') await interrupt();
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
