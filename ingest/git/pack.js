import { sha256Hex } from '../../lib/quickjs.manifest.js';
function gitPackHash(alg){ let d=new Uint8Array(0); return { update(v){ const b=typeof v==='string'?new TextEncoder().encode(v):(v instanceof Uint8Array?v:new Uint8Array(v)); const n=new Uint8Array(d.length+b.length); n.set(d); n.set(b,d.length); d=n; return this; }, digest(enc){ const h=sha256Hex(d); if(enc==='buffer') { const out=new Uint8Array(h.length/2); for(let i=0;i<out.length;i++) out[i]=parseInt(h.slice(i*2,i*2+2),16); return out; } return enc==='hex'?h:h; } }; }
import { inflate } from '../../lib/quickjs.manifest.js';
function createInflate(){ throw new Error('stream inflate not available; use inflate()'); }
import { GitError, MissingDeltaBaseError } from './errors.js';
import { objectHash, TYPE_NAMES } from './objects.js';

/** Default ceiling for each in-memory cache (raw delta data and final objects). */
const DEFAULT_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Small LRU cache measured in bytes. Large objects are deliberately not cached
 * so a single multi-megabyte blob cannot evict everything else.
 */
class ByteCache {
  /** @param {number} maxBytes */
  constructor(maxBytes) {
    this.maxBytes = Math.max(0, maxBytes);
    this.bytes = 0;
    this.map = new Map();
  }

  /** @param {number|string} key */
  get(key) {
    if (!this.map.has(key)) return null;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  /** @param {number|string} key @param {Buffer} value */
  set(key, value) {
    if (!value || value.length > this.maxBytes || this.maxBytes === 0) return;
    const previous = this.map.get(key);
    if (previous) {
      this.bytes -= previous.length;
      this.map.delete(key);
    }
    this.map.set(key, value);
    this.bytes += value.length;
    while (this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.map.get(oldest);
      this.map.delete(oldest);
      this.bytes -= evicted.length;
    }
  }
}

/**
 * Read a pack object header: type in bits 4-6, size in the low four bits and
 * then seven bits per continuation byte.
 * @param {Buffer} buffer - Pack buffer.
 * @param {number} offset - Object header start.
 * @returns {{type: number, size: number, length: number}}
 */
export function readObjectHeader(buffer, offset) {
  const start = offset;
  let byte = buffer[offset++];
  if (byte === undefined) throw new GitError('Truncated pack object header');
  const type = (byte >> 4) & 7;
  let size = byte & 0x0f;
  let shift = 4;
  while (byte & 0x80) {
    byte = buffer[offset++];
    if (byte === undefined) throw new GitError('Truncated pack object size');
    size += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (shift > 63) throw new GitError('Pack object size is too large');
  }
  return { type, size, length: offset - start };
}

/**
 * Read the negative offset stored on an OFS_DELTA object.
 * @param {Buffer} buffer - Pack buffer.
 * @param {number} offset - First offset byte.
 * @returns {{value: number, length: number}}
 */
export function readOffsetDelta(buffer, offset) {
  const start = offset;
  let byte = buffer[offset++];
  if (byte === undefined) throw new GitError('Truncated OFS_DELTA base offset');
  let value = byte & 0x7f;
  while (byte & 0x80) {
    byte = buffer[offset++];
    if (byte === undefined) throw new GitError('Truncated OFS_DELTA base offset');
    value = ((value + 1) * 128) + (byte & 0x7f);
  }
  return { value, length: offset - start };
}

/**
 * Read the source and target sizes from a Git delta instruction stream.
 * @param {Buffer} delta - Delta payload.
 * @returns {{sourceSize: number, targetSize: number, length: number}}
 */
export function parseDeltaHeader(delta) {
  let p = 0;
  const readSize = () => {
    let value = 0;
    let shift = 0;
    while (true) {
      const byte = delta[p++];
      if (byte === undefined) throw new GitError('Truncated delta header');
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) return value;
      if (shift > 63) throw new GitError('Delta size is too large');
    }
  };
  const sourceSize = readSize();
  const targetSize = readSize();
  return { sourceSize, targetSize, length: p };
}

/**
 * Apply a Git delta instruction stream to its base object.
 * @param {Buffer} base - Base object payload.
 * @param {Buffer} delta - Delta payload.
 * @returns {Buffer} Reconstructed object.
 */
export function applyDelta(base, delta) {
  const header = parseDeltaHeader(delta);
  if (header.sourceSize !== base.length) {
    throw new GitError(
      `Delta base size mismatch: expected ${header.sourceSize}, received ${base.length}`,
    );
  }
  const out = Buffer.allocUnsafe(header.targetSize);
  let p = header.length;
  let o = 0;
  while (p < delta.length) {
    const command = delta[p++];
    if (command & 0x80) {
      let copyOffset = 0;
      let copySize = 0;
      if (command & 0x01) copyOffset += delta[p++] ?? 0;
      if (command & 0x02) copyOffset += (delta[p++] ?? 0) * 0x100;
      if (command & 0x04) copyOffset += (delta[p++] ?? 0) * 0x10000;
      if (command & 0x08) copyOffset += (delta[p++] ?? 0) * 0x1000000;
      if (command & 0x10) copySize += delta[p++] ?? 0;
      if (command & 0x20) copySize += (delta[p++] ?? 0) * 0x100;
      if (command & 0x40) copySize += (delta[p++] ?? 0) * 0x10000;
      if (copySize === 0) copySize = 0x10000;
      if (copyOffset + copySize > base.length) {
        throw new GitError('Delta copy exceeds base object');
      }
      base.copy(out, o, copyOffset, copyOffset + copySize);
      o += copySize;
    } else if (command > 0) {
      if (p + command > delta.length) throw new GitError('Truncated delta insert');
      delta.copy(out, o, p, p + command);
      o += command;
      p += command;
    } else {
      throw new GitError('Invalid zero delta opcode');
    }
  }
  if (o !== header.targetSize) {
    throw new GitError(`Delta produced ${o} bytes, expected ${header.targetSize}`);
  }
  return out;
}

/**
 * Inflate one zlib stream from a pack buffer.
 *
 * Node does not expose the compressed length through `inflateSync`, but a
 * streaming Inflate reports the number of input bytes it consumed. Passing the
 * rest of the pack is safe: zlib stops at the stream end and ignores trailing
 * bytes, while `bytesWritten` remains the exact compressed length.
 *
 * @param {Buffer} buffer - Pack buffer.
 * @param {number} offset - Start of the zlib stream.
 * @returns {Promise<{data: Buffer, consumed: number}>}
 */
export function inflateAt(buffer, offset) {
  return new Promise((resolve, reject) => {
    const inflate = createInflate();
    const chunks = [];
    inflate.on('data', (chunk) => chunks.push(chunk));
    inflate.on('error', (error) => reject(new GitError(`Invalid zlib stream at ${offset}: ${error.message}`, { cause: error })));
    inflate.on('end', () => {
      resolve({ data: Buffer.concat(chunks), consumed: inflate.bytesWritten });
    });
    inflate.end(buffer.subarray(offset));
  });
}

/**
 * One pack file, indexed by object offset and by object id.
 *
 * The pack is kept in memory. Objects are resolved once to build the SHA map,
 * then inflated again on demand when a caller asks for the contents. Caches
 * are bounded; large blobs are recomputed instead of retained.
 */
export class PackFile {
  /**
   * @param {Buffer} buffer - Complete pack bytes.
   * @param {Object} [options] - Options.
   * @param {string} [options.hashAlgorithm] - `sha1` or `sha256`.
   * @param {number} [options.maxCacheBytes] - Per-cache byte ceiling.
   */
  constructor(buffer, { hashAlgorithm = 'sha1', maxCacheBytes = DEFAULT_CACHE_BYTES } = {}) {
    this.buffer = buffer;
    this.hashAlgorithm = hashAlgorithm;
    this.entries = [];
    this.entriesByOffset = new Map();
    this.entriesBySha = new Map();
    this.rawCache = new ByteCache(maxCacheBytes);
    this.dataCache = new ByteCache(maxCacheBytes);
  }

  /**
   * Parse and index a pack.
   * @param {Buffer} buffer - Complete pack bytes.
   * @param {Object} [options] - See constructor.
   * @returns {Promise<PackFile>}
   */
  static async open(buffer, options) {
    const pack = new PackFile(buffer, options);
    await pack.index();
    return pack;
  }

  /** Parse headers, verify the trailer, and resolve every object id. */
  async index() {
    const buffer = this.buffer;
    if (buffer.length < 32 || buffer.subarray(0, 4).toString('latin1') !== 'PACK') {
      throw new GitError('Response is not a Git pack file');
    }
    const version = buffer.readUInt32BE(4);
    if (version !== 2 && version !== 3) {
      throw new GitError(`Unsupported pack version ${version}`);
    }
    const count = buffer.readUInt32BE(8);
    let offset = 12;

    for (let i = 0; i < count; i++) {
      const start = offset;
      const header = readObjectHeader(buffer, offset);
      offset += header.length;

      let baseOffset = null;
      let baseSha = null;
      if (header.type === 6) {
        const delta = readOffsetDelta(buffer, offset);
        offset += delta.length;
        baseOffset = start - delta.value;
        if (baseOffset < 12 || baseOffset >= start) {
          throw new GitError(`Invalid OFS_DELTA base offset at ${start}`);
        }
      } else if (header.type === 7) {
        if (offset + 20 > buffer.length) throw new GitError('Truncated REF_DELTA base id');
        baseSha = buffer.subarray(offset, offset + 20).toString('hex');
        offset += 20;
      } else if (!TYPE_NAMES[header.type]) {
        throw new GitError(`Unknown pack object type ${header.type}`);
      }

      const compressedStart = offset;
      const inflated = await inflateAt(buffer, offset);
      offset += inflated.consumed;
      if (offset > buffer.length - 20) throw new GitError('Pack object runs past the trailer');

      const entry = {
        offset: start,
        typeCode: header.type,
        size: header.size,
        compressedStart,
        compressedLength: inflated.consumed,
        baseOffset,
        baseSha,
        type: null,
        sha: null,
      };
      if (header.type === 6 || header.type === 7) {
        entry.size = parseDeltaHeader(inflated.data).targetSize;
      }
      this.entries.push(entry);
      this.entriesByOffset.set(start, entry);
      this.rawCache.set(start, inflated.data);
    }

    if (offset + 20 !== buffer.length) {
      throw new GitError(`Pack trailer is at ${offset + 20}, expected ${buffer.length}`);
    }
    const expected = buffer.subarray(offset, offset + 20).toString('hex');
    const actual = gitPackHash(this.hashAlgorithm)
      .update(buffer.subarray(0, offset))
      .digest('hex');
    if (expected !== actual) {
      throw new GitError('Pack checksum does not match');
    }

    // Resolve in pack order. REF_DELTA bases are normally earlier in the pack;
    // retrying the leftovers also covers packs whose bases are stored later.
    let pending = this.entries.slice();
    while (pending.length > 0) {
      const deferred = [];
      for (const entry of pending) {
        try {
          await this.resolveEntry(entry);
        } catch (error) {
          if (error instanceof MissingDeltaBaseError) deferred.push(entry);
          else throw error;
        }
      }
      if (deferred.length === pending.length) {
        throw deferred[0]?.baseSha
          ? new GitError(`Pack is thin: missing delta base ${deferred[0].baseSha}`)
          : new GitError('Pack contains an unresolved delta');
      }
      pending = deferred;
    }
  }

  /**
   * Inflate an entry's raw payload (delta instructions for delta objects).
   * @param {Object} entry - Pack entry.
   * @returns {Promise<Buffer>}
   */
  async rawData(entry) {
    const cached = this.rawCache.get(entry.offset);
    if (cached) return cached;
    const inflated = await inflateAt(this.buffer, entry.compressedStart);
    this.rawCache.set(entry.offset, inflated.data);
    return inflated.data;
  }

  /**
   * Resolve type, size and object id for an entry.
   * @param {Object} entry - Pack entry.
   * @returns {Promise<Object>} The resolved entry.
   */
  async resolveEntry(entry) {
    if (entry.sha) return entry;
    if (entry.typeCode <= 4) {
      const data = await this.rawData(entry);
      entry.type = TYPE_NAMES[entry.typeCode];
      entry.size = data.length;
      entry.sha = objectHash(entry.type, data, this.hashAlgorithm);
      this.dataCache.set(entry.offset, data);
      this.entriesBySha.set(entry.sha, entry);
      return entry;
    }

    const base = entry.typeCode === 6
      ? this.entriesByOffset.get(entry.baseOffset)
      : this.entriesBySha.get(entry.baseSha);
    if (!base) {
      throw new MissingDeltaBaseError(
        entry.typeCode === 6
          ? `Missing OFS_DELTA base at ${entry.baseOffset}`
          : `Missing REF_DELTA base ${entry.baseSha}`,
      );
    }
    const baseEntry = await this.resolveEntry(base);
    const baseData = await this.entryData(baseEntry);
    const delta = await this.rawData(entry);
    const data = applyDelta(baseData, delta);
    entry.type = baseEntry.type;
    entry.size = data.length;
    entry.sha = objectHash(entry.type, data, this.hashAlgorithm);
    this.dataCache.set(entry.offset, data);
    this.entriesBySha.set(entry.sha, entry);
    return entry;
  }

  /**
   * Read the final payload for an entry, reconstructing deltas when needed.
   * @param {Object} entry - Pack entry.
   * @returns {Promise<Buffer>}
   */
  async entryData(entry) {
    const cached = this.dataCache.get(entry.offset);
    if (cached) return cached;
    let data;
    if (entry.typeCode <= 4) {
      data = await this.rawData(entry);
    } else {
      const base = entry.typeCode === 6
        ? this.entriesByOffset.get(entry.baseOffset)
        : this.entriesBySha.get(entry.baseSha);
      if (!base) {
        throw new MissingDeltaBaseError(`Missing delta base for ${entry.sha ?? entry.offset}`);
      }
      const baseData = await this.entryData(base);
      const delta = await this.rawData(entry);
      data = applyDelta(baseData, delta);
    }
    this.dataCache.set(entry.offset, data);
    return data;
  }

  /** @param {string} sha - Object id. */
  has(sha) {
    return this.entriesBySha.has(sha);
  }

  /**
   * Metadata for one object, without inflating it.
   * @param {string} sha - Object id.
   * @returns {{sha: string, type: string, size: number}|null}
   */
  info(sha) {
    const entry = this.entriesBySha.get(sha);
    return entry ? { sha: entry.sha, type: entry.type, size: entry.size } : null;
  }

  /**
   * Read one object by id.
   * @param {string} sha - Object id.
   * @returns {Promise<{sha: string, type: string, size: number, data: Buffer}|null>}
   */
  async read(sha) {
    const entry = this.entriesBySha.get(sha);
    if (!entry) return null;
    const data = await this.entryData(entry);
    return { sha: entry.sha, type: entry.type, size: data.length, data };
  }

  /**
   * Every object in the pack.
   * @returns {Array<{sha: string, type: string, size: number}>}
   */
  list() {
    return this.entries.map((entry) => ({ sha: entry.sha, type: entry.type, size: entry.size }));
  }
}
