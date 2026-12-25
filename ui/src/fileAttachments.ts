import { createSignal } from "solid-js";
import type { Rpc } from "./transport";

/** Exact 25 MiB cap matching `pt-host::MAX_ATTACHMENT_UPLOAD_BYTES`. */
export const MAX_FILE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Default raw byte slice size per bridge upload chunk (256 KiB). */
export const DEFAULT_UPLOAD_CHUNK_BYTES = 256 * 1024;

export interface PendingFileAttachment {
  id: string;
  file: File;
  name: string;
  size: number;
  /** Session-relative path (`scratch/uploads/<unique-name>`) once uploaded. */
  uploadedRelPath?: string;
  /** Session key for which `uploadedRelPath` was uploaded (guards against reuse across sessions). */
  uploadedForSessionKey?: string;
}

const [pendingAttachmentsMap, setPendingAttachmentsMap] = createSignal<
  Map<string, PendingFileAttachment[]>
>(new Map());

const [inFlightUploadsMap, setInFlightUploadsMap] = createSignal<
  Map<string, number>
>(new Map());

const [attachmentSendInFlightMap, setAttachmentSendInFlightMap] = createSignal<
  Map<string, number>
>(new Map());

const [reservedAttachmentIdsMap, setReservedAttachmentIdsMap] = createSignal<
  Map<string, Set<string>>
>(new Map());

export interface AttachmentSendReservation {
  sessionKey: string;
  ids: string[];
  released: boolean;
}

export function isAttachmentUploadInFlight(sessionKey: string): boolean {
  return (inFlightUploadsMap().get(sessionKey) ?? 0) > 0;
}

export function isAttachmentSendInFlight(sessionKey: string): boolean {
  return (
    (attachmentSendInFlightMap().get(sessionKey) ?? 0) > 0 ||
    isAttachmentUploadInFlight(sessionKey)
  );
}

export function isAttachmentReserved(
  sessionKey: string,
  attachmentId: string,
): boolean {
  return reservedAttachmentIdsMap().get(sessionKey)?.has(attachmentId) ?? false;
}

/**
 * Reserve attachment IDs for an in-flight send on `sessionKey` (spanning draft
 * promotion, chunked upload, and prompt acknowledgement/failure). Any IDs
 * already reserved on `sessionKey` are skipped so concurrent submits cannot
 * upload or submit the same attachments twice.
 */
export function reserveAttachmentSend(
  sessionKey: string,
  attachments: PendingFileAttachment[],
): {
  reservation: AttachmentSendReservation;
  reserved: PendingFileAttachment[];
} {
  const currentlyReserved = reservedAttachmentIdsMap().get(sessionKey);
  const seen = new Set<string>();
  const reserved: PendingFileAttachment[] = [];
  for (const item of attachments) {
    if (seen.has(item.id)) continue;
    if (currentlyReserved?.has(item.id)) continue;
    seen.add(item.id);
    reserved.push(item);
  }
  if (reserved.length === 0) {
    return {
      reservation: { sessionKey, ids: [], released: true },
      reserved: [],
    };
  }
  const ids = reserved.map((item) => item.id);
  setReservedAttachmentIdsMap((prev) => {
    const next = new Map(prev);
    const nextSet = new Set(next.get(sessionKey) ?? []);
    for (const id of ids) {
      nextSet.add(id);
    }
    next.set(sessionKey, nextSet);
    return next;
  });
  setAttachmentSendInFlightMap((prev) => {
    const next = new Map(prev);
    next.set(sessionKey, (next.get(sessionKey) ?? 0) + 1);
    return next;
  });
  return {
    reservation: { sessionKey, ids, released: false },
    reserved,
  };
}

/**
 * Release a reservation created by `reserveAttachmentSend`. Safe to call
 * multiple times (idempotent).
 */
export function releaseAttachmentSend(
  reservation: AttachmentSendReservation | null | undefined,
): void {
  if (!reservation || reservation.released) return;
  reservation.released = true;
  const { sessionKey, ids } = reservation;
  setReservedAttachmentIdsMap((prev) => {
    const existing = prev.get(sessionKey);
    if (!existing) return prev;
    const nextSet = new Set(existing);
    for (const id of ids) {
      nextSet.delete(id);
    }
    const next = new Map(prev);
    if (nextSet.size === 0) next.delete(sessionKey);
    else next.set(sessionKey, nextSet);
    return next;
  });
  setAttachmentSendInFlightMap((prev) => {
    const count = prev.get(sessionKey) ?? 0;
    const next = new Map(prev);
    if (count <= 1) next.delete(sessionKey);
    else next.set(sessionKey, count - 1);
    return next;
  });
}

function beginAttachmentUpload(sessionKey: string): void {
  setInFlightUploadsMap((prev) => {
    const next = new Map(prev);
    next.set(sessionKey, (next.get(sessionKey) ?? 0) + 1);
    return next;
  });
}

function endAttachmentUpload(sessionKey: string): void {
  setInFlightUploadsMap((prev) => {
    const count = prev.get(sessionKey) ?? 0;
    const next = new Map(prev);
    if (count <= 1) next.delete(sessionKey);
    else next.set(sessionKey, count - 1);
    return next;
  });
}

export function getPendingFileAttachments(
  sessionKey: string,
): PendingFileAttachment[] {
  return pendingAttachmentsMap().get(sessionKey) ?? [];
}

export function setPendingFileAttachments(
  sessionKey: string,
  attachments: PendingFileAttachment[],
): void {
  setPendingAttachmentsMap((prev) => {
    const next = new Map(prev);
    if (attachments.length === 0) {
      next.delete(sessionKey);
    } else {
      next.set(sessionKey, attachments);
    }
    return next;
  });
}

export function addPendingFileAttachments(
  sessionKey: string,
  files: File[],
): { added: PendingFileAttachment[]; errors: string[] } {
  const { valid, errors } = validateFileAttachments(files);
  if (valid.length === 0) {
    return { added: [], errors };
  }
  const added: PendingFileAttachment[] = valid.map((file) => ({
    id: crypto.randomUUID(),
    file,
    name: file.name || "attachment",
    size: file.size,
  }));
  setPendingAttachmentsMap((prev) => {
    const next = new Map(prev);
    const existing = next.get(sessionKey) ?? [];
    next.set(sessionKey, [...existing, ...added]);
    return next;
  });
  return { added, errors };
}

export function removePendingFileAttachment(
  sessionKey: string,
  attachmentId: string,
): void {
  removePendingFileAttachmentsByIds(sessionKey, [attachmentId]);
}

export function removePendingFileAttachmentsByIds(
  sessionKey: string,
  attachmentIds: Iterable<string>,
): void {
  const idSet = new Set(attachmentIds);
  if (idSet.size === 0) return;
  setPendingAttachmentsMap((prev) => {
    const existing = prev.get(sessionKey);
    if (!existing || existing.length === 0) return prev;
    const nextList = existing.filter((item) => !idSet.has(item.id));
    if (nextList.length === existing.length) return prev;
    const next = new Map(prev);
    if (nextList.length === 0) {
      next.delete(sessionKey);
    } else {
      next.set(sessionKey, nextList);
    }
    return next;
  });
}

function markPendingFileAttachmentUploaded(
  sessionKey: string,
  attachmentId: string,
  uploadedRelPath: string,
): boolean {
  let found = false;
  setPendingAttachmentsMap((prev) => {
    const existing = prev.get(sessionKey);
    if (!existing) return prev;
    const idx = existing.findIndex((item) => item.id === attachmentId);
    if (idx === -1) return prev;
    found = true;
    const nextList = existing.slice();
    nextList[idx] = {
      ...existing[idx],
      uploadedRelPath,
      uploadedForSessionKey: sessionKey,
    };
    const next = new Map(prev);
    next.set(sessionKey, nextList);
    return next;
  });
  return found;
}

export function clearPendingFileAttachments(sessionKey: string): void {
  setPendingFileAttachments(sessionKey, []);
}

export function migratePendingFileAttachments(
  fromSessionKey: string,
  toSessionKey: string,
): PendingFileAttachment[] {
  const existing = getPendingFileAttachments(fromSessionKey);
  if (existing.length === 0) {
    return getPendingFileAttachments(toSessionKey);
  }
  const dest = getPendingFileAttachments(toSessionKey);
  const merged = [...dest, ...existing];
  setPendingAttachmentsMap((prev) => {
    const next = new Map(prev);
    next.delete(fromSessionKey);
    next.set(toSessionKey, merged);
    return next;
  });
  return merged;
}

export function resetAllPendingFileAttachments(): void {
  setPendingAttachmentsMap(new Map());
  setInFlightUploadsMap(new Map());
  setAttachmentSendInFlightMap(new Map());
  setReservedAttachmentIdsMap(new Map());
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function validateFileAttachments(files: File[]): {
  valid: File[];
  errors: string[];
} {
  const valid: File[] = [];
  const errors: string[] = [];
  for (const file of files) {
    const label = file.name?.trim() || "unnamed file";
    if (file.size > MAX_FILE_ATTACHMENT_BYTES) {
      errors.push(
        `File ${label} is too large (${formatFileSize(file.size)}). Maximum attachment size is 25 MB.`,
      );
      continue;
    }
    valid.push(file);
  }
  return { valid, errors };
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  // Process in 32 KiB slices to avoid call-stack overflow from Function.apply.
  const sliceLen = 32 * 1024;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += sliceLen) {
    const end = Math.min(offset + sliceLen, bytes.length);
    let chunk = "";
    for (let i = offset; i < end; i++) {
      chunk += String.fromCharCode(bytes[i]);
    }
    binary += chunk;
  }
  return btoa(binary);
}

/**
 * Upload a single browser `File` to a session's `scratch/uploads/` directory
 * via chunked bridge RPCs (`attachment_upload_start` → `attachment_upload_chunk`
 * → `attachment_upload_finish`), aborting cleanly on any failure.
 */
export async function uploadFileAttachment(
  call: Rpc,
  sessionKey: string,
  file: File,
): Promise<{ rel_path: string; bytes_written: number; sha256: string }> {
  const filename = file.name?.trim() || "attachment";
  if (file.size > MAX_FILE_ATTACHMENT_BYTES) {
    throw new Error(
      `File ${filename} is too large (${formatFileSize(file.size)}). Maximum attachment size is 25 MB.`,
    );
  }

  const start = await call({
    type: "attachment_upload_start",
    session_key: sessionKey,
    filename,
    expected_bytes: file.size,
  });

  const chunkBytes = Math.max(
    1,
    Math.min(start.chunk_bytes || DEFAULT_UPLOAD_CHUNK_BYTES, 1024 * 1024),
  );

  try {
    let offset = 0;
    while (offset < file.size) {
      const end = Math.min(offset + chunkBytes, file.size);
      const buf = await file.slice(offset, end).arrayBuffer();
      const bytes = new Uint8Array(buf);
      await call({
        type: "attachment_upload_chunk",
        upload_id: start.upload_id,
        data_base64: encodeBytesToBase64(bytes),
      });
      offset = end;
    }
    return await call({
      type: "attachment_upload_finish",
      upload_id: start.upload_id,
    });
  } catch (err) {
    await call({
      type: "attachment_upload_abort",
      upload_id: start.upload_id,
    }).catch(() => {});
    throw err;
  }
}

/**
 * Upload all pending file attachments for `sessionKey`, skipping any attachment
 * that was already uploaded for this exact `sessionKey` on an earlier attempt.
 *
 * Updates the per-session store as each file succeeds so partial progress is
 * preserved if a later file fails and the user retries.
 */
export async function uploadPendingAttachments(
  call: Rpc,
  sessionKey: string,
  attachments: PendingFileAttachment[],
): Promise<string[]> {
  if (attachments.length === 0) return [];
  const relPaths: string[] = [];
  const trackedInStore = new Set(
    getPendingFileAttachments(sessionKey).map((item) => item.id),
  );

  beginAttachmentUpload(sessionKey);
  try {
    for (const item of attachments) {
      let effective = item;
      if (trackedInStore.has(item.id)) {
        const liveItem = getPendingFileAttachments(sessionKey).find(
          (entry) => entry.id === item.id,
        );
        if (!liveItem) {
          // Attachment was removed before its upload started; never upload or submit it.
          continue;
        }
        effective = liveItem;
      }
      if (
        effective.uploadedRelPath &&
        effective.uploadedForSessionKey === sessionKey
      ) {
        relPaths.push(effective.uploadedRelPath);
        continue;
      }
      const res = await uploadFileAttachment(call, sessionKey, effective.file);
      if (trackedInStore.has(item.id)) {
        const stillPresent = markPendingFileAttachmentUploaded(
          sessionKey,
          item.id,
          res.rel_path,
        );
        if (!stillPresent) {
          // Attachment was removed while uploading; do not resurrect or submit it.
          continue;
        }
      }
      relPaths.push(res.rel_path);
    }
  } finally {
    endAttachmentUpload(sessionKey);
  }

  return relPaths;
}

/**
 * Append `@<rel_path>` references for uploaded attachments to prompt text,
 * avoiding duplicate tokens if a reference is already present.
 */
export function insertAttachmentRefs(
  text: string,
  relPaths: string[],
): string {
  if (relPaths.length === 0) return text;
  const trimmed = text.trim();
  const existingTokens = new Set(trimmed ? trimmed.split(/\s+/) : []);
  const toAppend: string[] = [];
  for (const relPath of relPaths) {
    const token = "@" + relPath;
    if (!existingTokens.has(token)) {
      existingTokens.add(token);
      toAppend.push(token);
    }
  }
  if (toAppend.length === 0) return text;
  if (!trimmed) return toAppend.join(" ");
  return `${trimmed}\n${toAppend.join(" ")}`;
}
