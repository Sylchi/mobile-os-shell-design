/**
 * Canonical schema for every personal-data collection in the `db` database.
 *
 * Storage rules:
 * - timestamps are BSON Date (or null), never formatted strings or epoch numbers
 * - counts/sizes are numbers, flags are booleans
 * - phone/email/address/url collections are arrays of strings
 * - service-specific fields live at the top level, never in a metadata bag
 * - duplicate scrape fields are not stored
 *
 * Both the ingest writers and the in-place migration use these constructors so
 * a value has exactly one stored representation.
 */

export function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value === 0) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const text = String(value).trim();
  if (!text) return null;
  const systemTime = /^SystemTime\s*\{\s*tv_sec:\s*(\d+)(?:,\s*tv_nsec:\s*(\d+))?\s*\}$/.exec(text);
  if (systemTime) {
    const ms = Number(systemTime[1]) * 1000 + Math.floor(Number(systemTime[2] || 0) / 1e6);
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (/^\d{10,13}$/.test(text)) {
    const numeric = Number(text);
    const date = new Date(text.length === 10 ? numeric * 1000 : numeric);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function toNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function toInteger(value, fallback = 0) {
  return Math.round(toNumber(value, fallback));
}

export function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

export function toText(value, max = 0) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
  return max > 0 ? text.slice(0, max) : text;
}

export function toTrimmed(value) {
  return toText(value).replace(/\s+/g, ' ');
}

/** Split a list value into unique non-empty strings. */
export function toStringArray(value, { separators = /[,;\n]+/ } = {}) {
  if (Array.isArray(value)) {
    return [...new Set(value.map(item => toText(item)).filter(Boolean))];
  }
  if (value === null || value === undefined) return [];
  return [...new Set(
    String(value)
      .split(separators)
      .map(item => item.trim())
      .filter(Boolean),
  )];
}

/** Addresses contain commas, so only split them on semicolons/newlines. */
export function toAddressArray(value) {
  return toStringArray(value, { separators: /;\s*|\n+/ });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

/**
 * Parse one "Name <mailbox@host>" or bare mailbox header value.
 * @returns {{name: string, email: string}}
 */
export function parseAddress(raw) {
  const text = toText(raw);
  if (!text) return { name: '', email: '' };
  const angle = text.match(/^(.*?)<\s*([^<>]+?)\s*>\s*$/);
  const mailbox = toText(angle ? angle[2] : text).replace(/^mailto:/i, '');
  const email = EMAIL_RE.test(mailbox) ? mailbox.toLowerCase() : '';
  let name = angle ? angle[1] : (email ? '' : text);
  name = toTrimmed(name).replace(/^"(.*)"$/s, '$1').replace(/\\"/g, '"').trim();
  return { name: name || email, email };
}

/** Split an RFC 5322 address list, respecting quotes and angle brackets. */
export function splitAddressList(raw) {
  const text = toText(raw);
  if (!text) return [];
  const parts = [];
  let current = '';
  let quoted = false;
  let depth = 0;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') depth += 1;
    else if (!quoted && ch === '>' && depth > 0) depth -= 1;
    if (!quoted && depth === 0 && (ch === ',' || ch === ';')) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map(part => part.trim()).filter(Boolean);
}

/** Lowercased mailbox addresses from a raw header value. */
export function emailList(raw) {
  return [...new Set(
    splitAddressList(raw)
      .map(part => parseAddress(part).email)
      .filter(Boolean),
  )];
}

/** A photo/video is renderable when a local file or remote preview exists. */
export function mediaRenderable(data = {}) {
  return Boolean(
    toText(data.localPath)
    || toText(data.fullUrl)
    || toText(data.thumbUrl),
  );
}

function parseMetadata(metadata) {
  if (!metadata) return {};
  if (typeof metadata === 'string') {
    try {
      const parsed = JSON.parse(metadata);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * Build the canonical `google_items` document for a service item.
 * Accepts both new top-level fields and legacy metadata-bag rows so the
 * migration and ingest writers share one conversion.
 */
export function normalizeGoogleItem(row = {}) {
  const meta = parseMetadata(row.metadata);
  const service = toText(row.service);
  const body = toText(firstDefined(row.body, row.content), 0);
  const base = {
    service,
    externalId: toText(firstDefined(row.externalId, row.external_id)),
    title: toText(row.title, 1000),
    createdAt: toDate(firstDefined(row.createdAt, row.created_at)),
    updatedAt: toDate(firstDefined(row.updatedAt, row.updated_at)),
    ingestedAt: toDate(firstDefined(row.ingestedAt, row.ingested_at)) ?? new Date(),
  };

  if (service === 'gmail') {
    const from = toText(firstDefined(row.from, meta.from));
    const to = toText(firstDefined(row.to, meta.to));
    const fromAddress = parseAddress(from);
    const labels = toStringArray(firstDefined(row.labels, meta.labels));
    const recipients = emailList(to);
    const participants = [...new Set([fromAddress.email, ...recipients].filter(Boolean))];
    const date = toDate(firstDefined(row.date, meta.date, row.createdAt, row.created_at));
    return {
      ...base,
      body,
      from,
      to,
      fromName: toText(firstDefined(row.fromName, fromAddress.name)),
      fromEmail: fromAddress.email,
      recipients,
      participants,
      date,
      labels,
      snippet: toText(firstDefined(row.snippet, meta.snippet)),
      unread: labels.includes('UNREAD'),
      inInbox: labels.includes('INBOX'),
      threadId: toText(firstDefined(row.threadId, meta.threadId)) || null,
    };
  }

  if (service === 'drive') {
    return {
      ...base,
      body,
      mimeType: toText(firstDefined(row.mimeType, meta.mimeType)),
      sizeBytes: toInteger(firstDefined(row.sizeBytes, meta.sizeBytes, meta.size)),
      parents: toStringArray(firstDefined(row.parents, meta.parents)),
      webViewLink: toText(firstDefined(row.webViewLink, meta.webViewLink)),
      // Content-addressed copy in the local blob store. Metadata-only rows
      // simply omit these fields until the Drive ingestor downloads them.
      contentHash: toText(firstDefined(row.contentHash, meta.contentHash), 128) || null,
      contentPath: toText(firstDefined(row.contentPath, meta.contentPath), 1000) || null,
      contentMime: toText(firstDefined(row.contentMime, meta.contentMime), 160) || null,
      contentBytes: toInteger(firstDefined(row.contentBytes, meta.contentBytes)),
      contentStoredAt: toDate(firstDefined(row.contentStoredAt, meta.contentStoredAt)),
      contentError: toText(firstDefined(row.contentError, meta.contentError), 500) || null,
    };
  }

  if (service === 'calendar') {
    const rawStart = firstDefined(row.start, meta.start);
    const allDay = row.allDay !== undefined
      ? toBoolean(row.allDay)
      : typeof rawStart === 'string' && rawStart.length <= 10 && !rawStart.includes('T');
    return {
      ...base,
      body,
      start: toDate(rawStart),
      end: toDate(firstDefined(row.end, meta.end)),
      allDay,
      calendar: toText(firstDefined(row.calendar, meta.calendar)),
      calendarId: toText(firstDefined(row.calendarId, meta.calendarId)),
      organizer: toText(firstDefined(row.organizer, meta.organizer)),
      status: toText(firstDefined(row.status, meta.status)),
      recurring: toBoolean(firstDefined(row.recurring, meta.recurring)),
      attendees: toInteger(firstDefined(row.attendees, meta.attendees)),
      htmlLink: toText(firstDefined(row.htmlLink, meta.htmlLink)),
    };
  }

  if (service === 'photos') {
    const type = toText(firstDefined(row.type, meta.type)) || 'photo';
    const localPath = toText(firstDefined(row.localPath, meta.localPath)) || null;
    const fullUrl = toText(firstDefined(row.fullUrl, meta.fullUrl, meta.full, row.full, row.thumb)) || null;
    const thumbUrl = toText(firstDefined(row.thumbUrl, meta.thumbUrl, meta.thumb, row.thumb, row.full)) || null;
    const capturedAt = toDate(firstDefined(row.capturedAt, meta.capturedAt, meta.createdAt, row.createdAt, row.created_at));
    const uploadedAt = toDate(firstDefined(row.uploadedAt, meta.uploadedAt));
    const photo = {
      ...base,
      createdAt: capturedAt ?? base.createdAt,
      type,
      mimeType: toText(firstDefined(row.mimeType, meta.mimeType)) || (type === 'video' ? 'video/mp4' : 'image/jpeg'),
      width: toInteger(firstDefined(row.width, meta.width)),
      height: toInteger(firstDefined(row.height, meta.height)),
      sizeBytes: toInteger(firstDefined(row.sizeBytes, meta.sizeBytes, meta.size)),
      durationSeconds: toNullableNumber(firstDefined(row.durationSeconds, meta.durationSeconds)),
      capturedAt,
      uploadedAt,
      localPath,
      localMime: toText(firstDefined(row.localMime, meta.localMime)) || null,
      localBytes: toNullableNumber(firstDefined(row.localBytes, meta.localBytes)),
      localKind: toText(firstDefined(row.localKind, meta.localKind)) || null,
      archivedAt: toDate(firstDefined(row.archivedAt, meta.archivedAt)),
      thumbUrl,
      fullUrl,
      favorite: toBoolean(firstDefined(row.favorite, meta.isFavorite)),
      locked: toBoolean(firstDefined(row.locked, meta.isLocked)),
      archived: toBoolean(firstDefined(row.archived, meta.isArchived)),
      edited: toBoolean(firstDefined(row.edited, meta.isEdited)),
      canonical: firstDefined(row.canonical, meta.isCanonical) === null
        ? null
        : toBoolean(firstDefined(row.canonical, meta.isCanonical, true)),
      originalQuality: toBoolean(firstDefined(row.originalQuality, meta.isOriginalQuality)),
      sha1: toText(firstDefined(row.sha1, meta.sha1)) || null,
      dedupKey: toText(firstDefined(row.dedupKey, meta.dedupKey)) || null,
      contentVersion: toNullableNumber(firstDefined(row.contentVersion, meta.contentVersion)),
      timezoneOffset: toNullableNumber(firstDefined(row.timezoneOffset, meta.timezoneOffset)),
      location: firstDefined(row.location, meta.location) ?? null,
      exif: firstDefined(row.exif, meta.exif) ?? null,
      label: toText(firstDefined(row.label, meta.label)) || null,
      album: toText(firstDefined(row.album, meta.album)) || null,
      takeoutPath: toText(firstDefined(row.takeoutPath, meta.takeoutPath)) || null,
      orientation: toText(firstDefined(row.orientation, meta.orientation)) || null,
      stackCount: toNullableNumber(firstDefined(row.stackCount, meta.stackCount)),
      scrapedAt: toDate(firstDefined(row.scrapedAt, meta.scrapedAt)),
      source: toText(firstDefined(row.source, meta.source)) || null,
      renderable: false,
    };
    photo.renderable = mediaRenderable(photo);
    return photo;
  }

  if (service === 'contacts') {
    return {
      ...base,
      phones: toStringArray(firstDefined(row.phones, meta.phones)),
      emails: toStringArray(firstDefined(row.emails, meta.emails)),
      addresses: toAddressArray(firstDefined(row.addresses, meta.addresses)),
      birthdays: toStringArray(firstDefined(row.birthdays, meta.birthdays)),
      urls: toStringArray(firstDefined(row.urls, meta.urls)),
      organizations: toStringArray(firstDefined(row.organizations, meta.organizations, row.orgs)),
      bio: toText(firstDefined(row.bio, row.biography, meta.bio)) || '',
      photoUrl: toText(firstDefined(row.photoUrl, meta.photoUrl)) || null,
    };
  }

  if (service === 'notes') {
    return {
      ...base,
      body,
      list: toText(firstDefined(row.list, meta.list)) || '',
      listId: toText(firstDefined(row.listId, meta.listId)) || '',
      status: toText(firstDefined(row.status, meta.status)) || '',
      due: toDate(firstDefined(row.due, meta.due)),
      completed: toDate(firstDefined(row.completed, meta.completed)),
      parent: toText(firstDefined(row.parent, meta.parent)) || null,
      links: Array.isArray(firstDefined(row.links, meta.links)) ? (firstDefined(row.links, meta.links)) : [],
    };
  }

  return { ...base, body };
}

/** Normalize one Messenger attachment; inline data URLs are handled by the migration/ingest. */
export function normalizeAttachment(att = {}) {
  const type = toText(att.type) || 'attachment';
  const cdn = toText(att.cdnUrl);
  const remote = toText(att.url);
  const localPath = toText(att.localPath) || null;
  return {
    type,
    url: /^https?:\/\//i.test(remote) ? remote : (/^https?:\/\//i.test(cdn) ? cdn : null),
    localPath,
    mimeType: toText(att.mimeType) || null,
    bytes: toNullableNumber(att.bytes),
    width: toNullableNumber(att.width),
    height: toNullableNumber(att.height),
    alt: toText(att.alt) || null,
    attachmentId: toText(att.attachmentId) || null,
  };
}

/** Build the canonical `facebook_messages` document. */
export function normalizeFacebookMessage(row = {}) {
  const sentAt = toDate(row.sentAt);
  const attachments = Array.isArray(row.attachments) ? row.attachments.map(normalizeAttachment) : [];
  const links = Array.isArray(row.links)
    ? row.links.map(link => ({
      href: toText(link?.href ?? link?.url),
      text: toText(link?.text) || null,
    })).filter(link => link.href)
    : [];
  return {
    threadKey: toText(row.threadKey),
    threadId: toText(row.threadId),
    kind: toText(row.kind),
    threadName: toText(row.threadName) || null,
    mid: toText(row.mid) || null,
    sender: toText(row.sender),
    outgoing: toBoolean(row.outgoing),
    system: toBoolean(row.system),
    sentAt,
    sentAtApprox: toBoolean(row.sentAtApprox),
    sentAtLabel: sentAt ? null : (toText(row.sentAtLabel ?? row.sentAtRaw) || null),
    text: toText(row.text, 20000),
    attachments,
    links,
    seq: toInteger(row.seq),
    collectedAt: toDate(row.collectedAt) ?? new Date(),
  };
}

/** Build the canonical `facebook_threads` document. */
export function normalizeFacebookThread(row = {}) {
  return {
    threadKey: toText(row.threadKey) || toText(row._id),
    threadId: toText(row.threadId),
    kind: toText(row.kind),
    url: toText(row.url),
    name: toText(row.name ?? row.threadName) || null,
    status: toText(row.status) || 'pending',
    aliasOf: toText(row.aliasOf) || null,
    truncated: toBoolean(row.truncated),
    empty: toBoolean(row.empty),
    messageCount: toInteger(row.messageCount ?? row.messagesDone),
    attempts: toInteger(row.attempts),
    error: row.error ?? null,
    elapsedMs: toNullableNumber(row.elapsedMs),
    oldestAt: toDate(row.oldestAt),
    newestAt: toDate(row.newestAt),
    scrapedAt: toDate(row.scrapedAt),
    createdAt: toDate(row.createdAt) ?? new Date(),
    updatedAt: toDate(row.updatedAt) ?? new Date(),
    lastAttemptAt: toDate(row.lastAttemptAt),
  };
}

/** Build the canonical `facebook_avatars` document. */
export function normalizeFacebookAvatar(row = {}) {
  return {
    name: toText(row.name) || toText(row._id),
    localPath: toText(row.localPath ?? row.avatarPath) || null,
    remoteUrl: toText(row.remoteUrl ?? row.avatarUrl) || null,
    profileUrl: toText(row.profileUrl) || null,
    threadKeys: toStringArray(row.threadKeys),
    createdAt: toDate(row.createdAt) ?? new Date(),
    updatedAt: toDate(row.updatedAt) ?? new Date(),
  };
}

/** Build a canonical secret document. */
export function normalizeSecret(row = {}) {
  return {
    domain: toText(row.domain) || '',
    type: toText(row.type) || 'note',
    username: toText(row.username) || '',
    value: row.value ?? '',
    meta: row.meta ?? null,
    createdAt: toDate(firstDefined(row.createdAt, row.created)) ?? new Date(),
    updatedAt: toDate(firstDefined(row.updatedAt, row.updated)) ?? new Date(),
  };
}

/** Build a canonical cookie document. */
export function normalizeCookie(row = {}) {
  return {
    domain: toText(row.domain),
    name: toText(row.name),
    value: row.value ?? '',
    expires: toDate(row.expires),
    secure: toBoolean(row.secure),
    httpOnly: toBoolean(row.httpOnly),
    lastAccess: toDate(row.lastAccess),
    createdAt: toDate(firstDefined(row.createdAt, row.created)) ?? new Date(),
    updatedAt: toDate(firstDefined(row.updatedAt, row.updated)) ?? new Date(),
  };
}

/** Build a canonical `wiki_articles` document. */
export function normalizeWikiArticle(row = {}) {
  return {
    namespace: toInteger(row.namespace),
    title: toText(row.title),
    revisionId: toInteger(row.revisionId ?? row.revision_id),
    updatedAt: toDate(row.updatedAt ?? row.timestamp),
    contributor: row.contributor ?? null,
    text: row.text ?? '',
    model: toText(row.model) || 'wikitext',
    format: toText(row.format) || 'text/x-wiki',
    ingestedAt: toDate(row.ingestedAt ?? row.ingested_at) ?? new Date(),
  };
}

/** Build a canonical local-outbox document. */
export function normalizeOutbox(row = {}) {
  return {
    threadId: toText(row.threadId),
    name: toText(row.name) || '',
    channel: toText(row.channel) || '',
    text: toText(row.text, 20000),
    at: toDate(row.at) ?? new Date(),
  };
}
