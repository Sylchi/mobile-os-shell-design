import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "fs";
import { basename, extname, join, relative } from "path";
import { GoogleDB } from "./google-db.js";
import { GoogleAuth } from "./google-oauth.js";
import { toDate } from "../lib/schema.js";

const PICKER_API = "https://photospicker.googleapis.com/v1";

/**
 * Google removed the `photoslibrary.readonly` scope on 2025-03-31, so the
 * Library API can no longer read a user's whole photo library. The only
 * supported way to ingest existing photos is the Photos Picker API: the user
 * selects items in Google Photos (max 2000 per session) and the app reads the
 * selection for the lifetime of the session.
 */
export const PHOTOS_PICKER_SCOPE =
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";

/**
 * State of a Photos Picker session.
 * @typedef {Object} PickingSession
 * @property {string} id - Picker session id.
 * @property {string} pickerUri - URL the user opens to pick.
 * @property {string} [expireTime] - Session expiry.
 * @property {boolean} [mediaItemsSet] - True when the user finished picking.
 * @property {Object} [pollingConfig] - Polling configuration.
 */

/**
 * A media item the user selected in the Picker.
 * @typedef {Object} PickedMediaItem
 * @property {string} id - Picker media item id.
 * @property {string} [createTime] - Created at ISO string.
 * @property {string} [type] - "PHOTO", "VIDEO" or "TYPE_UNSPECIFIED".
 * @property {Object} [mediaFile] - Media file details.
 */

/**
 * Parse a protobuf duration such as "3.5s" into milliseconds.
 * @param {string|undefined} value - Duration string.
 * @param {number} fallbackMs - Fallback when unparsable.
 * @returns {number} Milliseconds.
 */
function parseDuration(value, fallbackMs) {
  if (!value) return fallbackMs;
  const match = /^([\d.]+)s$/.exec(value.trim());
  if (!match) return fallbackMs;
  return Math.round(parseFloat(match[1]) * 1000);
}

/**
 * Google Photos ingestor: Picker sessions plus Takeout import.
 */
export class PhotosIngestor {
  /** @private */
  auth;

  /** @private */
  db;

  /**
   * @param {GoogleDB} db - SQLite store.
   * @param {GoogleAuth} auth - Google auth client.
   */
  constructor(db, auth) {
    this.db = db;
    this.auth = auth;
  }

  /**
   * Fetch wrapper that turns non-2xx responses into Error instances.
   * @param {string} url - Request URL.
   * @param {RequestInit} [options] - Fetch options.
   * @returns {Promise<Object>} Parsed JSON response.
   */
  async apiFetch(url, options = {}) {
    const token = await this.auth.getAccessToken();
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...((options && options.headers) || {}),
      },
    });

    if (!res.ok) {
      let detail = res.statusText;
      try {
        const body = await res.json();
        detail = (body && body.error && body.error.message) || detail;
      } catch {
        // Response had no JSON body; keep the status text.
      }
      throw new Error(`${res.status}: ${detail}`);
    }

    return res.json();
  }

  /**
   * Create a picking session. The user must open `pickerUri` in a browser and
   * select the photos/videos to import (2000 items max per session).
   * @param {number} [maxItemCount=2000] - Maximum items per session.
   * @returns {Promise<PickingSession>} Picker session.
   */
  async createSession(maxItemCount = 2000) {
    return this.apiFetch(`${PICKER_API}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        pickingConfig: { maxItemCount: String(maxItemCount) },
      }),
    });
  }

  /**
   * Fetch a picker session state.
   * @param {string} id - Picker session id.
   * @returns {Promise<PickingSession>} Session state.
   */
  async getSession(id) {
    return this.apiFetch(`${PICKER_API}/sessions/${encodeURIComponent(id)}`, {
      method: "GET",
    });
  }

  /**
   * Poll until the user finishes picking, the session expires, or the
   * recommended polling timeout elapses.
   * @param {string} id - Picker session id.
   * @returns {Promise<boolean>} True when media items are ready.
   */
  async waitForSelection(id) {
    let session = await this.getSession(id);
    const pollMs = parseDuration(session.pollingConfig?.pollInterval, 3000);
    const timeoutMs = parseDuration(session.pollingConfig?.timeoutIn, 30 * 60 * 1000);

    const deadline = Date.now() + timeoutMs;
    let announced = false;

    while (!session.mediaItemsSet) {
      if (Date.now() >= deadline) {
        console.log("  Timed out waiting for photo selection");
        return false;
      }

      if (!announced) {
        console.log(`  Waiting for selection (polling every ${pollMs / 1000}s)...`);
        announced = true;
      }

      await new Promise((resolve) => setTimeout(resolve, pollMs));
      session = await this.getSession(id);
    }

    console.log("  Selection received");
    return true;
  }

  /**
   * Store all media items picked in a session.
   * @param {string} sessionId - Picker session id.
   * @param {Object} [options] - Options.
   * @param {string} [options.downloadDir] - Directory to download originals into.
   * @returns {Promise<number>} Number of items ingested.
   */
  async ingestSession(sessionId, options = {}) {
    const downloadDir = options.downloadDir;
    let count = 0;
    let pageToken;

    if (downloadDir) {
      mkdirSync(downloadDir, { recursive: true });
    }

    do {
      const params = new URLSearchParams({ sessionId, pageSize: "100" });
      if (pageToken) params.set("pageToken", pageToken);

      const response = await this.apiFetch(
        `${PICKER_API}/mediaItems?${params.toString()}`,
        { method: "GET" }
      );

      const items = response.mediaItems || [];
      console.log(`  Fetched ${items.length} picked items (total: ${count})`);

      for (const item of items) {
        try {
          const file = item.mediaFile || {};
          const meta = file.mediaFileMetadata || {};
          const isVideo = item.type === "VIDEO";

          let localPath = null;
          if (downloadDir && file.baseUrl) {
            localPath = await this.downloadMedia(item, downloadDir);
          }

          const details = [];
          if (meta.width && meta.height) {
            details.push(`${meta.width}x${meta.height}`);
          }
          if (meta.cameraMake || meta.cameraModel) {
            details.push(`Camera: ${[meta.cameraMake, meta.cameraModel].filter(Boolean).join(" ")}`);
          }
          const photo = meta.photoMetadata;
          if (photo) {
            if (photo.focalLength) details.push(`Focal length: ${photo.focalLength}mm`);
            if (photo.apertureFNumber) details.push(`Aperture: f/${photo.apertureFNumber}`);
            if (photo.isoEquivalent) details.push(`ISO: ${photo.isoEquivalent}`);
          }

          await this.db.upsertItem({
            service: "photos",
            externalId: item.id,
            title: file.filename || item.id,
            type: isVideo ? "video" : "photo",
            mimeType: file.mimeType,
            width: meta.width,
            height: meta.height,
            capturedAt: toDate(item.createTime),
            localPath,
            localMime: file.mimeType,
            exif: {
              make: meta.cameraMake || null,
              model: meta.cameraModel || null,
              aperture: meta.photoMetadata?.apertureFNumber || null,
              focalLength: meta.photoMetadata?.focalLength || null,
              iso: meta.photoMetadata?.isoEquivalent || null,
            },
            label: details.join(" · ") || null,
            createdAt: toDate(item.createTime),
            updatedAt: toDate(item.createTime),
          });

          count++;
        } catch (error) {
          console.error(`  Failed photo ${item.id}: ${error.message}`);
        }
      }

      pageToken = response.nextPageToken;
    } while (pageToken);

    console.log(`  ✓ Ingested ${count} photos/videos`);
    return count;
  }

  /**
   * Download the original bytes for a picked item.
   * @param {PickedMediaItem} item - Picked media item.
   * @param {string} dir - Download directory.
   * @returns {Promise<string|null>} Local path or null.
   */
  async downloadMedia(item, dir) {
    const file = item.mediaFile;
    if (!file?.baseUrl) return null;

    const filename = (file.filename || item.id).replace(/[/\\]/g, "_");
    const path = join(dir, filename);

    if (existsSync(path)) return path;

    const suffix = item.type === "VIDEO" ? "=dv" : "=d";
    const res = await fetch(file.baseUrl + suffix);
    if (!res.ok) {
      throw new Error(`download failed: ${res.status} ${res.statusText}`);
    }

    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
    return path;
  }

  /**
   * The unattended sync loop cannot use Photos: reading a user's existing
   * library requires an interactive Picker session. Logged once per cycle so
   * the failure stays visible without repeating the old 403 noise.
   * @returns {Promise<number>} Always zero.
   */
  async ingest() {
    console.log(
      "Google Photos: full-library sync is not available (Google removed the photoslibrary.readonly scope on 2025-03-31)"
    );
    console.log(
      "  Use: ../bin/msr index.js google-photos [--download=<dir>] to import a selection via the Photos Picker"
    );
    return 0;
  }
}

/**
 * Media file extensions worth ingesting from a Takeout export.
 * @type {Set<string>}
 */
const MEDIA_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff",
  ".heic", ".heif", ".avif", ".dng", ".cr2", ".cr3", ".nef", ".arw",
  ".raf", ".orf", ".rw2", ".mp4", ".mov", ".m4v", ".3gp", ".avi", ".mkv",
  ".webm", ".mpg", ".mpeg",
]);

/**
 * Video-only media extensions.
 * @type {Set<string>}
 */
const VIDEO_EXTENSIONS = new Set([
  ".mp4", ".mov", ".m4v", ".3gp", ".avi", ".mkv", ".webm", ".mpg", ".mpeg",
]);

/**
 * MIME type by file extension.
 * @type {Object<string, string>}
 */
const MIME_BY_EXTENSION = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".heic": "image/heic",
  ".heif": "image/heif", ".avif": "image/avif", ".dng": "image/x-adobe-dng",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".m4v": "video/x-m4v",
  ".3gp": "video/3gpp", ".avi": "video/x-msvideo", ".mkv": "video/x-matroska",
  ".webm": "video/webm", ".mpg": "video/mpeg", ".mpeg": "video/mpeg",
};

/**
 * Statistics returned by the Takeout import.
 * @typedef {Object} TakeoutImportStats
 * @property {number} scanned - Media files scanned.
 * @property {number} imported - Media files imported.
 * @property {number} failed - Media files that failed.
 * @property {number} bytes - Bytes imported.
 */

/** Recursively yield every file below a directory. */
function* walkFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

/**
 * Read a Google Takeout sidecar next to a media file.
 * @param {string} path - Media file path.
 * @returns {Object|null} Parsed sidecar or null.
   */
function readTakeoutSidecar(path) {
  for (const candidate of [`${path}.json`, `${path}.supplemental-metadata.json`]) {
    if (!existsSync(candidate)) continue;
    try {
      return JSON.parse(readFileSync(candidate, "utf-8"));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Import a Google Takeout export from disk. This is the only practical way to
 * ingest a complete photo library, since the Pickers API caps a session at
 * 2000 items and the Library read scopes no longer exist.
 *
 * Files already stored in Google Photos are not copied; only their metadata
 * and local path are indexed. Point `dir` at the extracted Takeout folder
 * (the one containing "Google Photos").
 *
 * @param {GoogleDB} db - SQLite store.
 * @param {string} dir - Takeout directory.
 * @param {Object} [options] - Options.
 * @param {(stats: TakeoutImportStats) => void} [options.onProgress] - Progress callback.
 * @returns {TakeoutImportStats} Import statistics.
   */
export async function importTakeoutDirectory(db, dir, options = {}) {
  const stats = { scanned: 0, imported: 0, failed: 0, bytes: 0 };

  for (const path of walkFiles(dir)) {
    const ext = extname(path).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext)) continue;

    stats.scanned++;
    if (options.onProgress && stats.scanned % 1000 === 0) {
      options.onProgress(stats);
    }

    try {
      const info = statSync(path);
      const rel = relative(dir, path);
      const sidecar = readTakeoutSidecar(path);
      const takenSeconds = Number(sidecar?.photoTakenTime?.timestamp);
      const takenAt = Number.isFinite(takenSeconds) && takenSeconds > 0
        ? new Date(takenSeconds * 1000)
        : info.mtime;

      const isVideo = VIDEO_EXTENSIONS.has(ext);
      const description =
        typeof sidecar?.description === "string" ? sidecar.description : "";
      const geo = sidecar?.geoData;

      const content = [
        description,
        geo?.latitude && geo?.longitude
          ? `Location: ${geo.latitude}, ${geo.longitude}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      await db.upsertItem({
        service: "photos",
        externalId: `takeout:${createHash("sha1").update(rel).digest("hex")}`,
        title: sidecar?.title || basename(path),
        source: "takeout",
        type: isVideo ? "video" : "photo",
        mimeType: MIME_BY_EXTENSION[ext] || "application/octet-stream",
        sizeBytes: info.size,
        capturedAt: takenAt,
        localPath: path,
        localMime: MIME_BY_EXTENSION[ext] || "application/octet-stream",
        localBytes: info.size,
        localKind: "original",
        takeoutPath: rel,
        album: sidecar?.albumTitle ?? null,
        label: content || null,
        createdAt: takenAt,
        updatedAt: takenAt,
      });

      stats.imported++;
      stats.bytes += info.size;
    } catch (error) {
      stats.failed++;
      console.error(`  Failed ${path}: ${error.message}`);
    }
  }

  return stats;
}
