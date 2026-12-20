import type { ReadAttachmentResponse } from "./responses";
import { normalizeSafeImageMime, type SafeImageMimeType } from "./imageAttachments";

export type ReadAttachmentFn = (
  artifactId: string,
  offset?: number,
) => Promise<ReadAttachmentResponse>;

export const MAX_ATTACHMENT_CHUNKS = 64;
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_ATTACHMENT_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB ASCII data URLs

const BASE64_CHARS_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function createAbortError(): Error {
  const err = new Error("Attachment load aborted");
  err.name = "AbortError";
  return err;
}

function estimateBase64DecodedBytes(b64: string): number {
  if (b64.length === 0) return 0;
  if (b64.endsWith("==")) return (b64.length / 4) * 3 - 2;
  if (b64.endsWith("=")) return (b64.length / 4) * 3 - 1;
  return Math.floor((b64.length * 3) / 4);
}

function decodeStrictBase64(b64: unknown, maxBytes: number): Uint8Array {
  if (typeof b64 !== "string") {
    throw new Error("Malformed image attachment data");
  }
  if (b64.length === 0) {
    return new Uint8Array(0);
  }
  const hasPadding = b64.includes("=");
  if (
    b64.length % 4 === 1 ||
    (hasPadding && b64.length % 4 !== 0) ||
    !BASE64_CHARS_RE.test(b64)
  ) {
    throw new Error("Malformed base64 image attachment data");
  }
  const estimated = estimateBase64DecodedBytes(b64);
  if (estimated > maxBytes) {
    throw new Error("Image attachment exceeds 32 MiB limit");
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function isSafeNonNegativeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function asciiByteLength(url: string): number {
  return url.length;
}

export interface AttachmentCacheOptions {
  maxCacheBytes?: number;
  maxChunks?: number;
  maxAttachmentBytes?: number;
}

interface CacheEntry {
  url: string;
  bytes: number;
}

interface InFlightEntry {
  promise: Promise<string>;
  subscribers: number;
  controller: AbortController;
}

export class AttachmentLruCache {
  readonly maxCacheBytes: number;
  readonly maxChunks: number;
  readonly maxAttachmentBytes: number;

  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private usedBytes = 0;

  constructor(opts: AttachmentCacheOptions = {}) {
    this.maxCacheBytes = opts.maxCacheBytes ?? DEFAULT_ATTACHMENT_CACHE_BYTES;
    this.maxChunks = opts.maxChunks ?? MAX_ATTACHMENT_CHUNKS;
    this.maxAttachmentBytes = opts.maxAttachmentBytes ?? MAX_ATTACHMENT_BYTES;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytesUsed(): number {
    return this.usedBytes;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  keys(): string[] {
    return Array.from(this.entries.keys());
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh recency on hit (move to most-recently-used end).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.url;
  }

  set(key: string, url: string): boolean {
    const bytes = asciiByteLength(url);
    const existing = this.entries.get(key);
    if (existing) {
      this.usedBytes -= existing.bytes;
      this.entries.delete(key);
    }
    if (bytes > this.maxCacheBytes) {
      return false;
    }
    while (this.usedBytes + bytes > this.maxCacheBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.usedBytes -= oldest.bytes;
    }
    this.entries.set(key, { url, bytes });
    this.usedBytes += bytes;
    return true;
  }

  delete(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this.usedBytes -= existing.bytes;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.usedBytes = 0;
  }

  private async readAndValidate(
    artifactId: string,
    declaredMediaType: string,
    readAttachment: ReadAttachmentFn,
    signal: AbortSignal,
  ): Promise<string> {
    const checkAborted = () => {
      if (signal.aborted) throw createAbortError();
    };

    const chunks: Uint8Array[] = [];
    let firstChunkBase64 = "";
    let expectedOffset = 0;
    let totalLen = 0;
    let chunkCount = 0;
    let declaredTotal: number | null | undefined = undefined;
    let mime: SafeImageMimeType | null = null;

    while (true) {
      checkAborted();
      const chunk = await readAttachment(artifactId, expectedOffset);
      checkAborted();

      if (!chunk || typeof chunk !== "object") {
        throw new Error("Malformed image attachment response");
      }
      if (chunk.artifact_id != null && chunk.artifact_id !== artifactId) {
        throw new Error("Mismatched attachment ID");
      }
      if (!isSafeNonNegativeInt(chunk.offset)) {
        throw new Error("Invalid attachment chunk offset");
      }
      if (chunk.offset < expectedOffset) {
        throw new Error("Overlapping attachment chunk offset");
      }
      if (chunk.offset > expectedOffset) {
        throw new Error("Gap in attachment chunk offset");
      }

      // Validate media_type on first chunk and consistency on subsequent chunks.
      const chunkRawMime =
        typeof chunk.media_type === "string" ? chunk.media_type.trim() : "";
      if (chunkCount === 0) {
        if (chunkRawMime) {
          mime = normalizeSafeImageMime(chunkRawMime);
          if (!mime) {
            throw new Error("Unsupported image type");
          }
        } else {
          mime = normalizeSafeImageMime(declaredMediaType);
          if (!mime) {
            throw new Error("Unsupported image type");
          }
        }
      } else if (chunkRawMime) {
        const nextMime = normalizeSafeImageMime(chunkRawMime);
        if (!nextMime || nextMime !== mime) {
          throw new Error("Inconsistent attachment media type");
        }
      }

      // Validate declared total_bytes consistency and bounds before decoding/appending.
      const hasTotal = chunk.total_bytes != null;
      if (declaredTotal === undefined) {
        if (hasTotal) {
          if (!isSafeNonNegativeInt(chunk.total_bytes)) {
            throw new Error("Invalid attachment total size");
          }
          if (chunk.total_bytes === 0) {
            throw new Error("Empty image attachment");
          }
          if (chunk.total_bytes > this.maxAttachmentBytes) {
            throw new Error("Image attachment exceeds 32 MiB limit");
          }
          declaredTotal = chunk.total_bytes;
        } else {
          declaredTotal = null;
        }
      } else if (declaredTotal === null) {
        if (hasTotal) {
          throw new Error("Inconsistent attachment total size");
        }
      } else {
        if (!hasTotal || chunk.total_bytes !== declaredTotal) {
          throw new Error("Inconsistent attachment total size");
        }
      }

      // Decode and enforce byte budget BEFORE appending.
      const remainingBudget = this.maxAttachmentBytes - totalLen;
      const bytes = decodeStrictBase64(chunk.data_base64, remainingBudget);

      if (declaredTotal !== null) {
        if (bytes.length === 0) {
          throw new Error("Premature EOF in image attachment");
        }
        if (chunkCount >= this.maxChunks) {
          throw new Error("Image attachment exceeds maximum chunk count");
        }
        if (totalLen + bytes.length > this.maxAttachmentBytes) {
          throw new Error("Image attachment exceeds 32 MiB limit");
        }
        if (totalLen + bytes.length > declaredTotal) {
          throw new Error("Image attachment exceeds declared total size");
        }
        if (chunkCount === 0) firstChunkBase64 = chunk.data_base64;
        chunks.push(bytes);
        totalLen += bytes.length;
        expectedOffset += bytes.length;
        chunkCount += 1;

        if (expectedOffset === declaredTotal) {
          break;
        }
        if (chunkCount >= this.maxChunks) {
          throw new Error("Image attachment exceeds maximum chunk count");
        }
      } else {
        // Absent total_bytes: wire completion signal is an empty chunk at offset === expectedOffset.
        if (bytes.length === 0) {
          if (chunkCount === 0) {
            throw new Error("Empty image attachment");
          }
          break;
        }
        if (chunkCount >= this.maxChunks) {
          throw new Error("Image attachment exceeds maximum chunk count");
        }
        if (totalLen + bytes.length > this.maxAttachmentBytes) {
          throw new Error("Image attachment exceeds 32 MiB limit");
        }
        if (chunkCount === 0) firstChunkBase64 = chunk.data_base64;
        chunks.push(bytes);
        totalLen += bytes.length;
        expectedOffset += bytes.length;
        chunkCount += 1;
      }
    }

    if (!mime || totalLen === 0) {
      throw new Error("Empty image attachment");
    }
    if (declaredTotal !== null && expectedOffset !== declaredTotal) {
      throw new Error("Truncated image attachment");
    }

    let finalBase64: string;
    if (chunks.length === 1) {
      finalBase64 = firstChunkBase64;
    } else {
      const combined = new Uint8Array(totalLen);
      let pos = 0;
      for (const c of chunks) {
        combined.set(c, pos);
        pos += c.length;
      }
      finalBase64 = bytesToBase64(combined);
    }

    return `data:${mime};base64,${finalBase64}`;
  }

  fetch(
    cacheKey: string,
    artifactId: string,
    declaredMediaType: string,
    readAttachment: ReadAttachmentFn,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const cached = this.get(cacheKey);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    let entry = this.inFlight.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightEntry = {
        promise: Promise.resolve(""),
        subscribers: 0,
        controller,
      };
      created.promise = this.readAndValidate(
        artifactId,
        declaredMediaType,
        readAttachment,
        controller.signal,
      )
        .then((dataUrl) => {
          if (!controller.signal.aborted) {
            this.set(cacheKey, dataUrl);
          }
          return dataUrl;
        })
        .finally(() => {
          if (this.inFlight.get(cacheKey) === created) {
            this.inFlight.delete(cacheKey);
          }
        });
      // Prevent unhandled rejection when all subscribers abort before settlement.
      created.promise.catch(() => {});
      this.inFlight.set(cacheKey, created);
      entry = created;
    }

    entry.subscribers += 1;

    if (!signal) {
      return entry.promise;
    }

    const activeEntry = entry;
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
        if (activeEntry.subscribers === 0) {
          activeEntry.controller.abort();
          if (this.inFlight.get(cacheKey) === activeEntry) {
            this.inFlight.delete(cacheKey);
          }
        }
        reject(createAbortError());
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      activeEntry.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
}

export const attachmentCache = new AttachmentLruCache();
