#!/usr/bin/env node
/**
 * Import local OpenCode v2 session records into MongoDB.
 *
 * The SQLite file (`~/.local/share/opencode/opencode.db`) is the agent's
 * source of truth. This copies sessions, messages and parts into three
 * collections (`opencode_sessions`, `opencode_messages`, `opencode_parts`)
 * with parsed JSON, timestamps, and flattened tool fields for aggregation.
 *
 * Usage:
 *   node scripts/import-opencode.mjs [--db PATH] [--mongo URI] [--mongo-db NAME]
 *                                    [--drop] [--dry-run]
 *
 * Safe to re-run: rows are upserted by their original ids.
 */
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { MongoClient } from 'mongodb';

const args = parseArgs(process.argv.slice(2));
const sqlitePath = resolve(
  args.db || process.env.OPENCODE_DB || `${homedir()}/.local/share/opencode/opencode.db`,
);
const mongoUri = args.mongo || process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const dbName = args['mongo-db'] || process.env.MONGODB_DB || 'db';
const dryRun = Boolean(args['dry-run']);
const drop = Boolean(args.drop);
const BATCH = 500;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith('--')) continue;
    const key = item.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

function dateFromMs(ms) {
  return Number.isFinite(Number(ms)) ? new Date(Number(ms)) : null;
}

function modelKey(model) {
  if (!model || typeof model !== 'object') return '';
  const provider = model.providerID || model.providerId || '';
  const id = model.id || model.modelID || model.modelId || '';
  if (!provider && !id) return '';
  return `${provider}/${id}`;
}

function normalizeSession(row) {
  const model = parseJson(row.model, null);
  return {
    _id: row.id,
    id: row.id,
    source: 'opencode',
    schema: 'v2',
    projectId: row.project_id,
    workspaceId: row.workspace_id || null,
    parentId: row.parent_id || null,
    forkSessionId: row.fork_session_id || null,
    forkBoundary: parseJson(row.fork_boundary, row.fork_boundary || null),
    slug: row.slug || '',
    directory: row.directory || '',
    path: row.path || null,
    title: row.title || '',
    version: row.version || '',
    shareUrl: row.share_url || null,
    summaryAdditions: row.summary_additions ?? null,
    summaryDeletions: row.summary_deletions ?? null,
    summaryFiles: row.summary_files ?? null,
    summaryDiffs: parseJson(row.summary_diffs, null),
    metadata: parseJson(row.metadata, null),
    cost: Number(row.cost || 0),
    tokens: {
      input: Number(row.tokens_input || 0),
      output: Number(row.tokens_output || 0),
      reasoning: Number(row.tokens_reasoning || 0),
      cacheRead: Number(row.tokens_cache_read || 0),
      cacheWrite: Number(row.tokens_cache_write || 0),
    },
    revert: parseJson(row.revert, null),
    permission: parseJson(row.permission, null),
    agent: row.agent || null,
    model,
    modelKey: modelKey(model),
    timeCreated: dateFromMs(row.time_created),
    timeCreatedMs: Number(row.time_created || 0),
    timeUpdated: dateFromMs(row.time_updated),
    timeUpdatedMs: Number(row.time_updated || 0),
    timeCompacting: dateFromMs(row.time_compacting),
    timeArchived: dateFromMs(row.time_archived),
    timeSuspended: dateFromMs(row.time_suspended),
    resumeAttempts: Number(row.resume_attempts || 0),
    timeIdle: dateFromMs(row.time_idle),
    timeViewed: dateFromMs(row.time_viewed),
    idleOutcome: row.idle_outcome || null,
    timeBusy: dateFromMs(row.time_busy),
  };
}

function normalizeMessage(row) {
  const data = parseJson(row.data, {});
  const model = data.model || null;
  return {
    _id: row.id,
    id: row.id,
    sessionId: row.session_id,
    type: row.type,
    role: data.role || row.type,
    seq: Number(row.seq || 0),
    timeCreated: dateFromMs(row.time_created),
    timeCreatedMs: Number(row.time_created || 0),
    timeUpdated: dateFromMs(row.time_updated),
    timeUpdatedMs: Number(row.time_updated || 0),
    text: typeof data.text === 'string' ? data.text : null,
    agent: data.agent || null,
    model,
    modelKey: modelKey(model),
    tokens: data.tokens || null,
    cost: Number(data.cost || 0),
    finish: data.finish || null,
    rawFinish: data.rawFinish || null,
    hasError: Boolean(data.error),
    error: data.error || null,
    data,
  };
}

function toolContentText(content) {
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map(part => {
      if (!part) return '';
      if (typeof part === 'string') return part;
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'file') return `[file] ${part.path || part.filename || part.url || ''}`.trim();
      return typeof part.text === 'string' ? part.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function normalizePart(row) {
  const data = parseJson(row.data, {});
  const part = {
    _id: `${row.message_id}:${row.ordinal}`,
    messageId: row.message_id,
    sessionId: row.session_id,
    ordinal: Number(row.ordinal || 0),
    type: row.type,
    callId: row.call_id || null,
    timeCreated: dateFromMs(row.time_created),
    timeCreatedMs: Number(row.time_created || 0),
    timeUpdated: dateFromMs(row.time_updated),
    timeUpdatedMs: Number(row.time_updated || 0),
    data,
  };
  if (row.type === 'tool') {
    const state = data.state && typeof data.state === 'object' ? data.state : {};
    const created = Number(data.time?.created || row.time_created || 0);
    const ran = Number(data.time?.ran || 0);
    const completed = Number(data.time?.completed || 0);
    const metadata = state.metadata && typeof state.metadata === 'object' ? state.metadata : {};
    const exit = Number.isFinite(Number(metadata.exit)) ? Number(metadata.exit) : null;
    const error = state.error || null;
    const errorText =
      error?.message || (typeof error === 'string' ? error : '') || String(data.error || '');
    part.tool = {
      callId: data.id || row.call_id || null,
      name: data.name || 'tool',
      status: state.status || 'unknown',
      executed: Boolean(data.executed),
      input: state.input ?? null,
      content: state.content ?? null,
      outputText: toolContentText(state.content),
      metadata,
      exitCode: exit,
      error,
      errorText,
      createdMs: created || null,
      ranMs: ran || null,
      completedMs: completed || null,
      durationMs: completed && created ? Math.max(0, completed - created) : null,
      runMs: completed && ran ? Math.max(0, completed - ran) : null,
    };
  } else if (typeof data.text === 'string') {
    part.text = data.text;
    part.textLength = data.text.length;
  }
  return part;
}

async function upsertBatches(collection, docs) {
  let count = 0;
  for (let i = 0; i < docs.length; i += BATCH) {
    const slice = docs.slice(i, i + BATCH);
    if (dryRun) {
      count += slice.length;
      continue;
    }
    const ops = slice.map(doc => ({
      replaceOne: {
        filter: { _id: doc._id },
        replacement: doc,
        upsert: true,
      },
    }));
    const result = await collection.bulkWrite(ops, { ordered: false });
    count += result.upsertedCount + result.modifiedCount + result.matchedCount;
  }
  return count;
}

async function main() {
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  let rawSessions;
  let rawMessages;
  let rawParts;
  try {
    rawSessions = sqlite.prepare('SELECT * FROM session_v2').all();
    rawMessages = sqlite.prepare('SELECT * FROM session_message').all();
    rawParts = sqlite.prepare('SELECT * FROM session_part').all();
  } finally {
    sqlite.close();
  }

  const sessions = rawSessions.map(normalizeSession);
  const messages = rawMessages.map(normalizeMessage);
  const parts = rawParts.map(normalizePart);

  const sessionStats = new Map();
  const statFor = id => {
    let stat = sessionStats.get(id);
    if (!stat) {
      stat = {
        messageCount: 0,
        userMessageCount: 0,
        assistantMessageCount: 0,
        partCount: 0,
        reasoningPartCount: 0,
        textPartCount: 0,
        toolCallCount: 0,
        toolErrorCount: 0,
        toolTotalMs: 0,
        toolInputChars: 0,
        toolOutputChars: 0,
      };
      sessionStats.set(id, stat);
    }
    return stat;
  };
  for (const message of messages) {
    const stat = statFor(message.sessionId);
    stat.messageCount += 1;
    if (message.type === 'user') stat.userMessageCount += 1;
    if (message.type === 'assistant') stat.assistantMessageCount += 1;
  }
  for (const part of parts) {
    const stat = statFor(part.sessionId);
    stat.partCount += 1;
    if (part.type === 'reasoning') stat.reasoningPartCount += 1;
    if (part.type === 'text') stat.textPartCount += 1;
    if (part.type === 'tool') {
      stat.toolCallCount += 1;
      if (part.tool?.status === 'error') stat.toolErrorCount += 1;
      if (part.tool?.durationMs) stat.toolTotalMs += part.tool.durationMs;
      stat.toolInputChars += JSON.stringify(part.tool?.input ?? '').length;
      stat.toolOutputChars += String(part.tool?.outputText || '').length;
    }
  }
  for (const session of sessions) {
    const stat = statFor(session._id);
    session.stats = stat;
    session.importedAt = new Date();
  }

  console.log(`sqlite: ${sqlitePath}`);
  console.log(
    `rows: ${sessions.length} sessions, ${messages.length} messages, ${parts.length} parts${
      dryRun ? ' (dry run)' : ''
    }`,
  );
  if (dryRun) return;

  const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  try {
    const db = client.db(dbName);
    const collections = {
      sessions: db.collection('opencode_sessions'),
      messages: db.collection('opencode_messages'),
      parts: db.collection('opencode_parts'),
    };
    if (drop) {
      await Promise.all(Object.values(collections).map(collection => collection.drop().catch(() => {})));
    }

    await upsertBatches(collections.sessions, sessions);
    await upsertBatches(collections.messages, messages);
    await upsertBatches(collections.parts, parts);

    await collections.sessions.createIndexes([
      { key: { directory: 1, timeUpdatedMs: -1 }, name: 'directory_updated' },
      { key: { modelKey: 1, timeUpdatedMs: -1 }, name: 'model_updated' },
      { key: { parentId: 1, timeUpdatedMs: -1 }, name: 'parent_updated' },
    ]);
    await collections.messages.createIndexes([
      { key: { sessionId: 1, seq: 1 }, name: 'session_seq', unique: true },
      { key: { sessionId: 1, type: 1, timeCreatedMs: 1 }, name: 'session_type_time' },
      { key: { timeCreatedMs: -1 }, name: 'time_created' },
      { key: { modelKey: 1, timeCreatedMs: -1 }, name: 'model_time' },
    ]);
    await collections.parts.createIndexes([
      { key: { sessionId: 1, messageId: 1, ordinal: 1 }, name: 'session_message_ordinal' },
      { key: { sessionId: 1, type: 1, timeCreatedMs: 1 }, name: 'session_type_time' },
      { key: { 'tool.name': 1, timeCreatedMs: -1 }, name: 'tool_name_time' },
      { key: { 'tool.callId': 1 }, name: 'tool_call', sparse: true },
      { key: { 'tool.status': 1 }, name: 'tool_status', sparse: true },
    ]);

    console.log(`imported into ${dbName}: opencode_sessions / opencode_messages / opencode_parts`);
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
