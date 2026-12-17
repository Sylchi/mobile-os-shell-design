/**
 * Pure timeline helpers for the omnibar assistant reply.
 *
 * `/api/assistant/stream` relays OpenCode's reasoning, tool and text events as
 * `timeline` SSE frames. Keeping the reducer here (free of DOM/Lit imports)
 * lets the omnibar render the live trace incrementally and lets tests cover
 * ordering, updates and persistence trimming in Node.
 */

const KINDS = new Set(['text', 'reasoning', 'tool']);
const STORAGE_ENTRIES = 60;
const LIMITS = {
  text: 8000,
  detail: 180,
  input: 2000,
  output: 4000,
  error: 1200,
  name: 80,
  id: 200,
};

const TOOL_META = {
  read: { label: 'Read file', icon: 'file-text' },
  read_file: { label: 'Read file', icon: 'file-text' },
  write: { label: 'Write file', icon: 'file-text' },
  write_file: { label: 'Write file', icon: 'file-text' },
  edit: { label: 'Edit file', icon: 'file-text' },
  edit_file: { label: 'Edit file', icon: 'file-text' },
  patch: { label: 'Edit file', icon: 'file-text' },
  apply_patch: { label: 'Edit file', icon: 'file-text' },
  bash: { label: 'Run command', icon: 'terminal' },
  shell: { label: 'Run command', icon: 'terminal' },
  terminal: { label: 'Run command', icon: 'terminal' },
  grep: { label: 'Search files', icon: 'search' },
  glob: { label: 'Find files', icon: 'search' },
  find: { label: 'Find files', icon: 'search' },
  list: { label: 'List files', icon: 'files' },
  ls: { label: 'List files', icon: 'files' },
  webfetch: { label: 'Fetch page', icon: 'globe' },
  web_fetch: { label: 'Fetch page', icon: 'globe' },
  websearch: { label: 'Web search', icon: 'globe' },
  web_search: { label: 'Web search', icon: 'globe' },
  task: { label: 'Subtask', icon: 'sparkles' },
  agent: { label: 'Subtask', icon: 'sparkles' },
  todowrite: { label: 'Update plan', icon: 'list' },
  todo_write: { label: 'Update plan', icon: 'list' },
  todoread: { label: 'Read plan', icon: 'list' },
  todo_read: { label: 'Read plan', icon: 'list' },
  question: { label: 'Ask question', icon: 'message-circle' },
  skill: { label: 'Load skill', icon: 'sparkles' },
};

/** Human label + sprite icon for an OpenCode tool name. */
export function toolPresentation(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return { label: 'Tool', icon: 'activity' };
  const normalized = raw.toLowerCase().replace(/[\s.-]+/g, '_');
  const compact = normalized.replace(/_/g, '');
  const meta = TOOL_META[normalized] || TOOL_META[compact];
  if (meta) return { ...meta };
  const pretty = normalized
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, char => char.toUpperCase());
  return { label: pretty || 'Tool', icon: 'activity' };
}

function sameEntry(left, right) {
  if (left === right) return true;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) if (left[key] !== right[key]) return false;
  return true;
}

/**
 * Apply one `timeline` SSE payload to an ordered entry list.
 * Returns the original array when nothing meaningful changed so Lit can skip
 * a render, and never mutates existing entries.
 */
/**
 * Collapse runs of consecutive tool entries into one group so a chain of tool
 * calls can hide its individual titles behind a single collapsible summary.
 * Non-tool entries keep their original order and identity.
 */
export function groupTimeline(entries) {
  const groups = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    if (run.length === 1) {
      const entry = run[0];
      groups.push({ type: 'entry', id: `entry:${entry.id ?? groups.length}`, entry });
    } else {
      groups.push({ type: 'tools', id: `tools:${run[0].id ?? groups.length}`, entries: run });
    }
    run = [];
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry && typeof entry === 'object' && entry.kind === 'tool') {
      run.push(entry);
      continue;
    }
    flush();
    if (entry && typeof entry === 'object') {
      groups.push({ type: 'entry', id: `entry:${entry.id ?? groups.length}`, entry });
    }
  }
  flush();
  return groups;
}

/** Label, distinct tool names and status for a collapsed tool group header. */
export function toolGroupSummary(entries) {
  const tools = Array.isArray(entries)
    ? entries.filter(entry => entry && typeof entry === 'object')
    : [];
  const labels = [];
  for (const entry of tools) {
    const { label } = toolPresentation(entry.name);
    if (!labels.includes(label)) labels.push(label);
  }
  const running = [...tools].reverse().find(entry => entry.status === 'running') ?? null;
  let status = 'success';
  if (running) status = 'running';
  else if (tools.some(entry => entry.status === 'failed')) status = 'failed';
  else if (tools.some(entry => entry.status === 'stopped')) status = 'stopped';
  return {
    count: tools.length,
    labels,
    status,
    detail: running ? String(running.detail ?? '') : '',
  };
}

export function applyTimelineEvent(timeline, event) {
  const current = Array.isArray(timeline) ? timeline : [];
  if (!event || typeof event !== 'object') return current;
  const id = typeof event.id === 'string' ? event.id.trim() : '';
  if (!id) return current;

  const index = current.findIndex(entry => entry?.id === id);
  const existing = index >= 0 ? current[index] : null;
  const kind = existing?.kind || (KINDS.has(event.kind) ? event.kind : '');
  if (!kind) return current;

  const next = existing
    ? { ...existing }
    : {
        id,
        kind,
        status: kind === 'tool' ? 'running' : 'streaming',
        text: kind === 'tool' ? undefined : '',
      };

  if (typeof event.name === 'string' && event.name) next.name = event.name;
  if (typeof event.detail === 'string') next.detail = event.detail;
  if (typeof event.input === 'string') next.input = event.input;
  if (typeof event.output === 'string') next.output = event.output;
  if (typeof event.error === 'string') next.error = event.error;
  if (typeof event.status === 'string' && event.status) next.status = event.status;

  if (typeof event.text === 'string') {
    if (kind === 'tool') next.text = undefined;
    else next.text = event.text;
  } else if (typeof event.append === 'string' && event.append) {
    if (kind === 'tool') next.text = undefined;
    else next.text = `${next.text || ''}${event.append}`;
  }

  if (existing && sameEntry(existing, next)) return current;
  const copy = current.slice();
  if (index >= 0) copy[index] = next;
  else copy.push(next);
  return copy;
}

function clip(value, limit) {
  const text = String(value ?? '');
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

/** Trim a timeline for localStorage without dropping its order. */
export function trimTimeline(timeline) {
  const rows = [];
  for (const entry of Array.isArray(timeline) ? timeline : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof entry.id === 'string' ? clip(entry.id, LIMITS.id) : '';
    const kind = KINDS.has(entry.kind) ? entry.kind : '';
    if (!id || !kind) continue;
    const row = { id, kind };
    if (typeof entry.status === 'string' && entry.status) row.status = entry.status;
    if (kind === 'tool') {
      if (typeof entry.name === 'string' && entry.name) row.name = clip(entry.name, LIMITS.name);
      if (typeof entry.detail === 'string' && entry.detail) row.detail = clip(entry.detail, LIMITS.detail);
      if (typeof entry.input === 'string' && entry.input) row.input = clip(entry.input, LIMITS.input);
      if (typeof entry.output === 'string' && entry.output) row.output = clip(entry.output, LIMITS.output);
      if (typeof entry.error === 'string' && entry.error) row.error = clip(entry.error, LIMITS.error);
    } else if (typeof entry.text === 'string' && entry.text) {
      row.text = clip(entry.text, LIMITS.text);
    }
    rows.push(row);
  }
  return rows.length > STORAGE_ENTRIES ? rows.slice(-STORAGE_ENTRIES) : rows;
}

/**
 * Settle in-flight entries when a reply stops, fails or is restored from
 * storage so a reopened thread does not keep a spinner running forever.
 */
export function settleTimeline(timeline, mode = 'done') {
  const current = Array.isArray(timeline) ? timeline : [];
  let changed = false;
  const next = current.map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    if ((entry.kind === 'reasoning' || entry.kind === 'text') && entry.status === 'streaming') {
      changed = true;
      return { ...entry, status: 'done' };
    }
    if (entry.kind === 'tool' && entry.status === 'running') {
      changed = true;
      const settled = { ...entry, status: 'stopped' };
      if (mode === 'stopped') settled.error = entry.error || 'Stopped before this step finished.';
      else if (mode === 'restored') settled.error = entry.error || 'Interrupted when the page reloaded.';
      return settled;
    }
    return entry;
  });
  return changed ? next : current;
}

/** Restore a persisted timeline through the same clip + settle rules. */
export function restoreTimeline(value) {
  return settleTimeline(trimTimeline(value), 'restored');
}
