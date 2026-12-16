import { PackFile } from './pack.js';
import { GitError } from './errors.js';

/** Default HTTP timeout for one smart-HTTP exchange. */
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

/** Git protocol capabilities Orbit asks for when the server offers them. */
const WANTED_CAPABILITIES = [
  'multi_ack_detailed',
  'side-band-64k',
  'ofs-delta',
  'no-progress',
];

/**
 * True when a source looks like an HTTP(S) Git remote.
 * @param {string} source - Input source.
 * @returns {boolean}
 */
export function isRemoteSource(source) {
  return /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/i.test(source);
}

/**
 * Normalize the common GitHub spellings to a smart-HTTP URL.
 * @param {string} source - Repository URL or `owner/name`.
 * @returns {string}
 */
export function normalizeRemote(source) {
  let value = String(source ?? '').trim();
  if (/^git@github\.com:/i.test(value)) {
    value = `https://github.com/${value.replace(/^git@github\.com:/i, '')}`;
  } else if (/^github\.com\//i.test(value)) {
    value = `https://${value}`;
  } else if (/^[\w.-]+\/[\w.-]+$/.test(value)) {
    value = `https://github.com/${value}.git`;
  }
  return value.replace(/\/+$/, '');
}

/** ASCII pkt-line. */
function pktLine(payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const length = (data.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(length, 'ascii'), data]);
}

/**
 * Split a smart-HTTP body into pkt-lines.
 * @param {Buffer} buffer - Response body.
 * @returns {Array<{type: 'data'|'flush'|'delim'|'response-end', payload?: Buffer}>}
 */
export function parsePktLines(buffer) {
  const lines = [];
  let p = 0;
  while (p + 4 <= buffer.length) {
    const lengthText = buffer.subarray(p, p + 4).toString('ascii');
    if (!/^[0-9a-fA-F]{4}$/.test(lengthText)) break;
    const length = parseInt(lengthText, 16);
    p += 4;
    if (length === 0) {
      lines.push({ type: 'flush' });
      continue;
    }
    if (length === 1) {
      lines.push({ type: 'delim' });
      continue;
    }
    if (length === 2) {
      lines.push({ type: 'response-end' });
      continue;
    }
    const end = p + length - 4;
    if (end > buffer.length) break;
    lines.push({ type: 'data', payload: buffer.subarray(p, end) });
    p = end;
  }
  return lines;
}

/** Raise `AbortError` as a timeout error the indexer can retry. */
function timeoutError(timeoutMs) {
  const error = new GitError(`Git fetch timed out after ${timeoutMs}ms`, { code: 'TIMEOUT' });
  error.timedOut = true;
  return error;
}

/** Merge an AbortSignal with a timeout. */
function withTimeout(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError(timeoutMs)), timeoutMs);
  const onAbort = () => controller.abort(parentSignal?.reason ?? new Error('aborted'));
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onAbort);
    },
    timedOut: () => controller.signal.aborted && controller.signal.reason?.timedOut === true,
  };
}

/** Build authentication headers for GitHub-style token auth. */
function authHeaders(token) {
  if (!token) return {};
  // GitHub accepts `x-access-token` as the username for both classic and
  // fine-grained tokens. Other smart-HTTP servers ignore an unused Basic
  // header unless they require auth.
  return {
    authorization: `Basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`,
  };
}

/** Translate an HTTP failure into an error with the indexer's permanent markers. */
function httpError(status, url, detail) {
  let message;
  if (status === 401) message = `Authentication failed (HTTP 401) for ${url}`;
  else if (status === 403) message = `Access denied (HTTP 403) for ${url}`;
  else if (status === 404) message = `Repository not found (HTTP 404) for ${url}`;
  else message = detail || `Git server returned HTTP ${status} for ${url}`;
  return new GitError(message, { status, code: `HTTP_${status}`, url });
}

/**
 * Fetch refs and a pack from a smart-HTTP Git remote.
 *
 * Protocol v1 is used deliberately: its request is a handful of pkt-lines and
 * every GitHub-hosted repository speaks it. The pack is parsed entirely in
 * Node, including OFS_DELTA and REF_DELTA resolution.
 *
 * @param {string} source - Remote URL or `owner/name`.
 * @param {Object} [options] - Options.
 * @param {string} [options.token] - Access token for private repositories.
 * @param {string} [options.branch] - Branch to fetch (defaults to advertised HEAD).
 * @param {number} [options.depth] - Shallow depth; omit or 0 for full history.
 * @param {boolean} [options.allRefs] - Fetch every advertised branch and tag.
 * @param {number} [options.timeoutMs] - HTTP timeout.
 * @param {string} [options.hashAlgorithm] - Object hash algorithm.
 * @param {number} [options.maxCacheBytes] - Pack cache budget.
 * @param {AbortSignal} [options.signal] - External cancellation.
 * @returns {Promise<Object>} Refs, HEAD and indexed pack.
 */
export async function fetchRemote(source, options = {}) {
  const url = normalizeRemote(source);
  const token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? null;
  const timeoutMs = options.timeoutMs ?? Number(process.env.GIT_HTTP_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const baseHeaders = {
    'user-agent': 'orbit-git/0.1',
    ...authHeaders(token),
  };

  // ── Advertisement ──────────────────────────────────────────────────────
  const infoUrl = `${url}/info/refs?service=git-upload-pack`;
  const refsExchange = withTimeout(timeoutMs, options.signal);
  let refsResponse;
  let refsBuffer;
  try {
    refsResponse = await fetch(infoUrl, {
      headers: {
        ...baseHeaders,
        accept: 'application/x-git-upload-pack-advertisement',
      },
      signal: refsExchange.signal,
      redirect: 'follow',
    });
    if (!refsResponse.ok) {
      const detail = await refsResponse.text().catch(() => '');
      throw httpError(refsResponse.status, url, detail.trim().slice(0, 300));
    }
    refsBuffer = Buffer.from(await refsResponse.arrayBuffer());
  } catch (error) {
    if (refsExchange.timedOut()) throw timeoutError(timeoutMs);
    if (error instanceof GitError) throw error;
    throw new GitError(`Could not reach Git remote ${url}: ${error.message}`, {
      code: 'NETWORK',
      url,
      cause: error,
    });
  } finally {
    refsExchange.done();
  }
  const refs = new Map();
  const symrefs = new Map();
  const capabilities = new Set();

  for (const packet of parsePktLines(refsBuffer)) {
    if (packet.type !== 'data' || !packet.payload) continue;
    let text = packet.payload.toString('utf8').replace(/\r?\n$/, '');
    if (text.startsWith('# service=')) continue;
    const nul = text.indexOf('\0');
    let refPart = text;
    if (nul >= 0) {
      const caps = text.slice(nul + 1);
      text = text.slice(0, nul);
      refPart = text;
      for (const cap of caps.split(' ')) {
        if (!cap) continue;
        capabilities.add(cap);
        if (cap.startsWith('symref=')) {
          const [name, target] = cap.slice('symref='.length).split(':');
          if (name && target) symrefs.set(name, target);
        }
      }
    }
    const match = refPart.match(/^([0-9a-fA-F]{40,64})\s+(.+)$/);
    if (!match) continue;
    refs.set(match[2], match[1].toLowerCase());
  }

  if (capabilities.has('object-format=sha256')) {
    throw new GitError('SHA-256 Git repositories are not supported by this client', {
      code: 'UNSUPPORTED_HASH',
      url,
    });
  }

  let headRef = symrefs.get('HEAD')
    ?? [...refs.keys()].find((name) => name.startsWith('refs/heads/'))
    ?? null;
  let head = refs.get('HEAD') ?? (headRef ? refs.get(headRef) : null) ?? null;
  const hashAlgorithm = options.hashAlgorithm ?? 'sha1';

  let wants;
  let branchRef = null;
  if (options.allRefs) {
    wants = [];
    const seen = new Set();
    for (const [name, sha] of refs) {
      if (name.endsWith('^{}')) continue;
      if (!name.startsWith('refs/heads/') && !name.startsWith('refs/tags/')) continue;
      if (seen.has(sha)) continue;
      seen.add(sha);
      wants.push(sha);
    }
  } else if (options.branch) {
    const branch = String(options.branch).replace(/^refs\/heads\//, '');
    branchRef = `refs/heads/${branch}`;
    const sha = refs.get(branchRef) ?? refs.get(options.branch);
    if (!sha) {
      throw new GitError(`Branch "${options.branch}" not found in ${url}`, {
        code: 'BRANCH_NOT_FOUND',
        url,
      });
    }
    wants = [sha];
    head = sha;
    headRef = branchRef;
  } else {
    wants = head ? [head] : [];
  }

  // Only return refs whose objects are actually in this fetch. The
  // advertisement can include pull-request refs that were not wanted.
  const selectedRefs = new Map();
  if (headRef && head) selectedRefs.set(headRef, head);
  if (head) selectedRefs.set('HEAD', head);
  if (options.allRefs) {
    for (const [name, sha] of refs) {
      if (name.endsWith('^{}') || name === 'HEAD') continue;
      if (name.startsWith('refs/heads/') || name.startsWith('refs/tags/')) {
        selectedRefs.set(name, sha);
      }
    }
  } else if (branchRef) {
    selectedRefs.set(branchRef, head);
  }

  if (wants.length === 0) {
    return {
      url,
      refs: selectedRefs,
      symrefs,
      headRef,
      head,
      capabilities,
      hashAlgorithm,
      pack: null,
    };
  }

  // ── Fetch request ──────────────────────────────────────────────────────
  const requestedCaps = WANTED_CAPABILITIES.filter((cap) => capabilities.has(cap));
  if (capabilities.has('agent')) requestedCaps.push('agent=orbit-git/0.1');
  const lines = [];
  wants.forEach((sha, index) => {
    const caps = index === 0 && requestedCaps.length ? ` ${requestedCaps.join(' ')}` : '';
    lines.push(pktLine(`want ${sha}${caps}\n`));
  });
  if (options.depth && Number(options.depth) > 0) {
    lines.push(pktLine(`deepen ${Math.trunc(options.depth)}\n`));
  }
  lines.push(Buffer.from('0000', 'ascii'));
  lines.push(pktLine('done\n'));
  const requestBody = Buffer.concat(lines);

  const fetchExchange = withTimeout(timeoutMs, options.signal);
  let packResponse;
  let responseBuffer;
  try {
    packResponse = await fetch(`${url}/git-upload-pack`, {
      method: 'POST',
      headers: {
        ...baseHeaders,
        accept: 'application/x-git-upload-pack-result',
        'content-type': 'application/x-git-upload-pack-request',
      },
      body: requestBody,
      signal: fetchExchange.signal,
      redirect: 'follow',
    });
    if (!packResponse.ok) {
      const detail = await packResponse.text().catch(() => '');
      throw httpError(packResponse.status, url, detail.trim().slice(0, 300));
    }
    responseBuffer = Buffer.from(await packResponse.arrayBuffer());
  } catch (error) {
    if (fetchExchange.timedOut()) throw timeoutError(timeoutMs);
    if (error instanceof GitError) throw error;
    throw new GitError(`Git fetch failed for ${url}: ${error.message}`, {
      code: 'NETWORK',
      url,
      cause: error,
    });
  } finally {
    fetchExchange.done();
  }
  const packChunks = [];
  let progress = '';
  for (const packet of parsePktLines(responseBuffer)) {
    if (packet.type !== 'data' || !packet.payload || packet.payload.length === 0) continue;
    const band = packet.payload[0];
    if (band === 1) {
      if (packet.payload.length > 1) packChunks.push(packet.payload.subarray(1));
    } else if (band === 2) {
      progress = (progress + packet.payload.subarray(1).toString('utf8')).slice(-2000);
    } else if (band === 3) {
      throw new GitError(
        packet.payload.subarray(1).toString('utf8').trim() || `Git server error for ${url}`,
        { code: 'SERVER_ERROR', url },
      );
    } else {
      const text = packet.payload.toString('utf8');
      if (text.startsWith('PACK')) {
        packChunks.push(packet.payload);
      } else if (text.startsWith('ERR ')) {
        throw new GitError(text.slice(4).trim(), { code: 'SERVER_ERROR', url });
      }
      // ACK/NAK/shallow lines are informational for this request shape.
    }
  }

  if (packChunks.length === 0) {
    const packIndex = responseBuffer.indexOf('PACK');
    if (packIndex >= 0) {
      packChunks.push(responseBuffer.subarray(packIndex));
    } else {
      const hint = progress.trim() || 'no pack data returned';
      throw new GitError(`Git fetch returned no pack for ${url}: ${hint}`, {
        code: 'EMPTY_PACK',
        url,
      });
    }
  }

  const packBuffer = Buffer.concat(packChunks);
  const pack = await PackFile.open(packBuffer, {
    hashAlgorithm,
    maxCacheBytes: options.maxCacheBytes,
  });

  return {
    url,
    refs: selectedRefs,
    symrefs,
    headRef,
    head,
    capabilities,
    hashAlgorithm,
    pack,
  };
}
