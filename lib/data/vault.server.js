import { getDataDb } from '../mongo.server.js';
import { asText, decodeCursor, encodeCursor, iso, keysetAfter, searchRegExp } from './shared.server.js';

/** Secrets are listed without values; values are revealed one document at a time. */

function secretRow(row) {
  return {
    id: String(row._id),
    domain: asText(row.domain, 200) || 'unknown',
    type: asText(row.type, 80) || 'secret',
    username: asText(row.username, 200),
    updated: iso(row.updatedAt),
  };
}

const VAULT_SORTS = {
  recent: { field: 'updatedAt', dir: -1 },
  oldest: { field: 'updatedAt', dir: 1 },
  domain: { field: 'domain', dir: 1 },
  'domain-desc': { field: 'domain', dir: -1 },
};

const TOKEN_TYPES = ['token', 'oauth-tokens', 'oauth-client', 'service-account'];

function vaultKindFilter(kind) {
  if (kind === 'password') return { type: 'password' };
  if (kind === 'token') return { type: { $in: TOKEN_TYPES } };
  if (kind === 'cookies') return { type: 'cookies' };
  if (kind === 'other') return { type: { $nin: ['password', ...TOKEN_TYPES, 'cookies'] } };
  return null;
}

export async function listVaultPage({
  q = '',
  limit = 200,
  cursor = '',
  sort = 'recent',
  kind = '',
} = {}) {
  const db = await getDataDb();
  const mode = VAULT_SORTS[sort] ?? VAULT_SORTS.recent;
  const activeSort = VAULT_SORTS[sort] ? sort : 'recent';
  const rx = searchRegExp(q);
  const baseClauses = [];
  if (rx) {
    baseClauses.push({
      $or: [
        { _id: rx },
        { domain: rx },
        { type: rx },
        { username: rx },
      ],
    });
  }
  const kindFilter = vaultKindFilter(kind);
  if (kindFilter) baseClauses.push(kindFilter);
  const base = baseClauses.length ? { $and: baseClauses } : {};
  const clauses = [...baseClauses];
  const decoded = decodeCursor(cursor);
  const active = decoded?.s === activeSort ? decoded : null;
  if (active) {
    const value = mode.field === 'updatedAt' ? new Date(active.v) : active.v;
    const valid = mode.field !== 'updatedAt' || !Number.isNaN(value?.getTime?.());
    if (valid) clauses.push(keysetAfter(mode.field, mode.dir, value, String(active.id ?? '')));
  }
  const size = Math.max(1, Math.min(5000, Math.trunc(limit) || 200));
  const filter = clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0] : { $and: clauses };
  const [rows, total] = await Promise.all([
    db
      .collection('secrets')
      .find(filter, { projection: { value: 0 } })
      .sort({ [mode.field]: mode.dir, _id: mode.dir })
      .limit(size + 1)
      .toArray()
      .catch(() => []),
    db.collection('secrets').countDocuments(base).catch(() => 0),
  ]);
  const hasMore = rows.length > size;
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  return {
    secrets: page.map(secretRow),
    total,
    hasMore,
    nextCursor: hasMore && last
      ? encodeCursor({
        s: activeSort,
        v: mode.field === 'updatedAt' ? iso(last.updatedAt) ?? '' : last.domain ?? '',
        id: String(last._id),
      })
      : '',
  };
}

/** Backwards-compatible array helper. */
export async function listVault({ q = '', limit = 500 } = {}) {
  return (await listVaultPage({ q, limit })).secrets;
}

export async function revealSecret(id) {
  const db = await getDataDb();
  const row = await db.collection('secrets').findOne({ _id: id });
  if (!row) return null;
  return {
    id: String(row._id),
    domain: asText(row.domain, 200),
    type: asText(row.type, 80),
    username: asText(row.username, 200),
    value: asText(row.value, 100000),
    updated: iso(row.updatedAt),
  };
}
