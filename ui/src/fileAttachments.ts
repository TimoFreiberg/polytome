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
  const existing = getPendingFileAttachments(sessionKey);
  const added: PendingFileAttachment[] = valid.map((file) => ({
    id: crypto.randomUUID(),
    file,
    name: file.name || "attachment",
    size: file.size,
  }));
  setPendingFileAttachments(sessionKey, [...existing, ...added]);
  return { added, errors };
}

export function removePendingFileAttachment(
  sessionKey: string,
  attachmentId: string,
): void {
  const existing = getPendingFileAttachments(sessionKey);
  const next = existing.filter((item) => item.id !== attachmentId);
  setPendingFileAttachments(sessionKey, next);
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
  const updated = attachments.map((item) => ({ ...item }));

  for (let i = 0; i < updated.length; i++) {
    const item = updated[i];
    if (
      item.uploadedRelPath &&
      item.uploadedForSessionKey === sessionKey
    ) {
      relPaths.push(item.uploadedRelPath);
      continue;
    }
    const res = await uploadFileAttachment(call, sessionKey, item.file);
    updated[i] = {
      ...item,
      uploadedRelPath: res.rel_path,
      uploadedForSessionKey: sessionKey,
    };
    setPendingFileAttachments(sessionKey, updated);
    relPaths.push(res.rel_path);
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
