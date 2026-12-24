import { createSignal, untrack } from "solid-js";
import {
  clearSessionReferences,
  getReferenceByUid,
  onReferencesRemoved,
  onReferenceEdit,
  resetAllReferences,
  syncSessionReferencesFromDraft,
  upsertSessionReference,
  type NewReferenceInput,
  type ReferenceItem,
} from "./references";
import type {
  ClientStoreSnapshot,
  PendingInterrogative,
} from "./bridge-contract";

export type DraftImage = { media_type: string; data_base64: string };
export type PasteBlock = {
  kind: "paste";
  uid: string;
  text: string;
  lines: number;
};
export type DraftPart = string | ReferenceItem | PasteBlock;
export type DraftBasePayload = { parts: DraftPart[]; images: DraftImage[] };
export type RejectedFirstPrompt = {
  payload: DraftBasePayload;
  error: string;
};
export type DraftPayload = DraftBasePayload & {
  recall_stash?: DraftBasePayload | null;
  failed_prompt?: RejectedFirstPrompt | null;
};

export type StoredDraftSession = {
  id: string;
  hostId: string;
  hostLabel: string;
  projectPath: string;
  projectName: string;
  title: string;
  explicitTitle?: string | null;
  explicitModel?: string;
  explicitEffort?: string;
  explicitFacet?: string;
};

export function normalizeStoredDraftSession(
  raw: unknown,
): StoredDraftSession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id) return null;
  const hostId = typeof obj.hostId === "string" ? obj.hostId : "local";
  const hostLabel = typeof obj.hostLabel === "string" ? obj.hostLabel : hostId;
  const projectPath =
    typeof obj.projectPath === "string" ? obj.projectPath : "";
  const projectName =
    typeof obj.projectName === "string" ? obj.projectName : "";
  const title =
    typeof obj.title === "string" && obj.title
      ? obj.title
      : "New conversation";
  const explicitTitle =
    typeof obj.explicitTitle === "string" && obj.explicitTitle.trim()
      ? obj.explicitTitle.trim()
      : null;
  // Only honor explicitly marked settings; unmarked legacy `model`, `facet`,
  // and `reasoningEffort` fields from pre-Slice-5 drafts are treated as unset.
  const explicitModel =
    typeof obj.explicitModel === "string" && obj.explicitModel.trim()
      ? obj.explicitModel.trim()
      : undefined;
  const explicitEffort =
    typeof obj.explicitEffort === "string" && obj.explicitEffort.trim()
      ? obj.explicitEffort.trim()
      : undefined;
  const explicitFacet =
    typeof obj.explicitFacet === "string" && obj.explicitFacet.trim()
      ? obj.explicitFacet.trim()
      : undefined;
  return {
    id: obj.id,
    hostId,
    hostLabel,
    projectPath,
    projectName,
    title,
    explicitTitle,
    ...(explicitModel ? { explicitModel } : {}),
    ...(explicitEffort ? { explicitEffort } : {}),
    ...(explicitFacet ? { explicitFacet } : {}),
  };
}

export type DraftNamespace =
  | "prompt_drafts"
  | "interview_drafts"
  | "comment_drafts";

export type DraftNamespaceWriter = (
  namespace: DraftNamespace,
  key: string,
  value: unknown | null,
) => Promise<void>;

export type DraftStoreWriter = (
  key: string,
  value: unknown | null,
) => Promise<void>;

export type DraftWriteFailure = {
  namespace: DraftNamespace;
  key: string;
  value: unknown | null;
  error: string;
  seq: number;
  opId?: number;
};

export const DRAFT_SESSIONS_STORE_KEY = "__draft_sessions__";
export const QUEUED_PAYLOADS_STORE_PREFIX = "__queued__:";
export const RECALL_RECOVERY_STORE_PREFIX = "__recall_recovery__:";

const LEGACY_DRAFT_PREFIX = "pt:draft:";
const LEGACY_DRAFT_SESSIONS_KEY = "pt:draft-sessions";
const LEGACY_QUEUED_PREFIX = "pt:queued-payloads:";
const LEGACY_INTERVIEW_PREFIX = "pt:interview:";
const LEGACY_REFERENCES_PREFIX = "pt:references:";

type StoredQueuedEntry = {
  payload: DraftBasePayload;
  seen_in_queue?: boolean;
  saved_at_ms: number;
};
type StoredQueuedMap = Record<string, StoredQueuedEntry>;

export function isPasteBlock(part: DraftPart): part is PasteBlock {
  return (
    typeof part === "object" &&
    part !== null &&
    "kind" in part &&
    part.kind === "paste"
  );
}

export function cloneDraftBasePayload(value: DraftBasePayload): DraftBasePayload {
  return {
    parts: (value.parts ?? []).map((pt) =>
      isPasteBlock(pt)
        ? { ...pt }
        : typeof pt === "string"
          ? pt
          : { ...pt },
    ),
    images: (value.images ?? []).map((img) => ({ ...img })),
  };
}

export function combineDraftPayloads(
  payloads: DraftBasePayload[],
): DraftBasePayload {
  const parts: DraftPart[] = [];
  const images: DraftImage[] = [];
  for (const payload of payloads) {
    const cloned = cloneDraftBasePayload(payload);
    if (cloned.parts.length > 0) {
      if (parts.length > 0) {
        parts.push("\n");
      }
      parts.push(...cloned.parts);
    }
    if (cloned.images.length > 0) {
      images.push(...cloned.images);
    }
  }
  return { parts, images };
}

export function cloneDraftPayload(
  value: DraftPayload | null | undefined,
): DraftPayload | null {
  if (!value) return null;
  return {
    ...cloneDraftBasePayload(value),
    recall_stash: value.recall_stash
      ? cloneDraftBasePayload(value.recall_stash)
      : null,
    failed_prompt: value.failed_prompt
      ? {
          payload: cloneDraftBasePayload(value.failed_prompt.payload),
          error: value.failed_prompt.error,
        }
      : null,
  };
}

function normalizeDraftBasePayload(raw: unknown): DraftBasePayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Partial<DraftBasePayload>;
  const parts = Array.isArray(obj.parts) ? obj.parts : [];
  const images = Array.isArray(obj.images)
    ? obj.images.filter(
        (img): img is DraftImage =>
          Boolean(img) &&
          typeof img === "object" &&
          typeof (img as DraftImage).media_type === "string" &&
          typeof (img as DraftImage).data_base64 === "string",
      )
    : [];
  return cloneDraftBasePayload({ parts, images });
}

function normalizeDraftPayload(raw: unknown): DraftPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const base = normalizeDraftBasePayload(raw);
  if (!base) return null;
  const obj = raw as Partial<DraftPayload>;
  const recall_stash = obj.recall_stash
    ? normalizeDraftBasePayload(obj.recall_stash)
    : null;
  let failed_prompt: RejectedFirstPrompt | null = null;
  if (
    obj.failed_prompt &&
    typeof obj.failed_prompt === "object" &&
    !Array.isArray(obj.failed_prompt)
  ) {
    const fpPayload = normalizeDraftBasePayload(obj.failed_prompt.payload);
    if (fpPayload) {
      failed_prompt = {
        payload: fpPayload,
        error:
          typeof obj.failed_prompt.error === "string"
            ? obj.failed_prompt.error
            : "Previous prompt failed",
      };
    }
  }
  return {
    ...base,
    recall_stash:
      recall_stash && isBaseDraftPayloadNonEmpty(recall_stash)
        ? recall_stash
        : null,
    failed_prompt:
      failed_prompt && isBaseDraftPayloadNonEmpty(failed_prompt.payload)
        ? failed_prompt
        : null,
  };
}

export function isBaseDraftPayloadNonEmpty(
  value: DraftBasePayload | null | undefined,
): boolean {
  if (!value) return false;
  if (Array.isArray(value.images) && value.images.length > 0) return true;
  if (!Array.isArray(value.parts)) return false;
  return value.parts.some((p) => {
    if (typeof p === "string") return p.trim().length > 0;
    if (isPasteBlock(p)) return p.text.length > 0;
    return true;
  });
}

export function isDraftPayloadNonEmpty(
  value: DraftPayload | null | undefined,
): boolean {
  if (!value) return false;
  return (
    isBaseDraftPayloadNonEmpty(value) ||
    isBaseDraftPayloadNonEmpty(value.recall_stash) ||
    isBaseDraftPayloadNonEmpty(value.failed_prompt?.payload)
  );
}

function extractDraftReferenceItems(draft: DraftPayload): ReferenceItem[] {
  const out: ReferenceItem[] = [];
  for (const part of draft.parts ?? []) {
    if (typeof part !== "string" && !isPasteBlock(part)) {
      out.push(part);
    }
  }
  return out;
}

function payloadEquals(a: DraftPayload, b: DraftPayload): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function basePayloadEquals(a: DraftBasePayload, b: DraftBasePayload): boolean {
  return (
    JSON.stringify({ parts: a.parts, images: a.images }) ===
    JSON.stringify({ parts: b.parts, images: b.images })
  );
}

function storedDraftSessionEquals(
  a: StoredDraftSession,
  b: StoredDraftSession,
): boolean {
  return (
    a.id === b.id &&
    a.hostId === b.hostId &&
    a.hostLabel === b.hostLabel &&
    a.projectPath === b.projectPath &&
    a.projectName === b.projectName &&
    a.title === b.title &&
    (a.explicitTitle ?? null) === (b.explicitTitle ?? null) &&
    (a.explicitModel ?? undefined) === (b.explicitModel ?? undefined) &&
    (a.explicitEffort ?? undefined) === (b.explicitEffort ?? undefined) &&
    (a.explicitFacet ?? undefined) === (b.explicitFacet ?? undefined)
  );
}

function appendIntoFailedPrompt(
  merged: DraftPayload,
  extra: DraftBasePayload,
  error?: string,
): void {
  if (!merged.failed_prompt) {
    merged.failed_prompt = {
      payload: cloneDraftBasePayload(extra),
      error: error || "Recovered differing browser draft",
    };
    return;
  }
  const combined = cloneDraftBasePayload(merged.failed_prompt.payload);
  if (extra.parts.length > 0) {
    if (combined.parts.length > 0) combined.parts.push("\n");
    combined.parts.push(...extra.parts);
  }
  if (extra.images.length > 0) {
    combined.images.push(...extra.images);
  }
  merged.failed_prompt = {
    payload: combined,
    error: merged.failed_prompt.error || error || "Recovered differing browser draft",
  };
}

function draftAlreadyContainsBase(
  draft: DraftPayload,
  candidate: DraftBasePayload,
): boolean {
  if (isBaseDraftPayloadNonEmpty(draft) && basePayloadEquals(draft, candidate)) {
    return true;
  }
  if (
    isBaseDraftPayloadNonEmpty(draft.recall_stash) &&
    basePayloadEquals(draft.recall_stash!, candidate)
  ) {
    return true;
  }
  if (
    draft.failed_prompt &&
    isBaseDraftPayloadNonEmpty(draft.failed_prompt.payload) &&
    basePayloadEquals(draft.failed_prompt.payload, candidate)
  ) {
    return true;
  }
  return false;
}

function mergeRecoveryPayloadIntoDraft(
  target: DraftPayload,
  candidate: DraftBasePayload,
  error?: string,
): void {
  if (!isBaseDraftPayloadNonEmpty(candidate)) return;
  if (draftAlreadyContainsBase(target, candidate)) return;
  const cloned = cloneDraftBasePayload(candidate);
  if (!isBaseDraftPayloadNonEmpty(target.recall_stash)) {
    target.recall_stash = cloned;
    return;
  }
  appendIntoFailedPrompt(target, cloned, error);
}

function mergePayloadIntoDraft(
  merged: DraftPayload,
  candidate: DraftBasePayload,
  error?: string,
): void {
  if (!isBaseDraftPayloadNonEmpty(candidate)) return;
  if (draftAlreadyContainsBase(merged, candidate)) return;
  if (!isBaseDraftPayloadNonEmpty(merged)) {
    const cloned = cloneDraftBasePayload(candidate);
    merged.parts = cloned.parts;
    merged.images = cloned.images;
    return;
  }
  mergeRecoveryPayloadIntoDraft(merged, candidate, error);
}

function mergeDifferingLegacyDraft(
  rustDraft: DraftPayload,
  legacyDraft: DraftPayload,
): DraftPayload {
  const merged = cloneDraftPayload(rustDraft)!;

  // Preserve preferred recovery slots first when the corresponding Rust slot is empty.
  if (
    isBaseDraftPayloadNonEmpty(legacyDraft.recall_stash) &&
    !draftAlreadyContainsBase(merged, legacyDraft.recall_stash!)
  ) {
    if (!isBaseDraftPayloadNonEmpty(merged.recall_stash)) {
      merged.recall_stash = cloneDraftBasePayload(legacyDraft.recall_stash!);
    } else {
      mergePayloadIntoDraft(merged, legacyDraft.recall_stash!);
    }
  }

  if (
    legacyDraft.failed_prompt &&
    isBaseDraftPayloadNonEmpty(legacyDraft.failed_prompt.payload) &&
    !draftAlreadyContainsBase(merged, legacyDraft.failed_prompt.payload)
  ) {
    if (!merged.failed_prompt) {
      merged.failed_prompt = {
        payload: cloneDraftBasePayload(legacyDraft.failed_prompt.payload),
        error: legacyDraft.failed_prompt.error || "Recovered differing browser draft",
      };
    } else {
      mergePayloadIntoDraft(
        merged,
        legacyDraft.failed_prompt.payload,
        legacyDraft.failed_prompt.error,
      );
    }
  }

  mergePayloadIntoDraft(merged, cloneDraftBasePayload(legacyDraft));
  return merged;
}

// ============================================================================
// Canonical In-Memory Registry & Per-Key Serialized Durable Writer
// ============================================================================

const promptDrafts = new Map<string, DraftPayload>();
const queuedPayloads = new Map<string, StoredQueuedMap>();
const recallRecoveryPayloads = new Map<string, DraftBasePayload>();
const interviewDrafts = new Map<string, unknown>();
const commentDrafts = new Map<string, string>();
const commentPending = new Map<string, { timer?: number; flush?: () => void }>();
let storedDraftSessions: StoredDraftSession[] = [];

const [unsentDraftMap, setUnsentDraftMap] = createSignal<
  Record<string, boolean>
>({});
const [draftWriteFailureMap, setDraftWriteFailureMap] = createSignal<
  Record<string, DraftWriteFailure>
>({});
const EMPTY_PROTECTED_QUEUE_IDS: ReadonlySet<string> = new Set();
const [recallProtectedQueueMap, setRecallProtectedQueueMap] = createSignal<
  Record<string, ReadonlySet<string>>
>({});
type AmbiguousRecallClaim = {
  markedAtTick: number;
  queueRevision?: number;
  withdrawalTransactions?: Map<string, string>;
  writeStore?: DraftStoreWriter;
};

const recallProtectionClaims = new Map<string, Map<symbol, Set<string>>>();
const ambiguousRecallProtectionTokens = new Map<
  string,
  Map<symbol, AmbiguousRecallClaim>
>();
let recallAmbiguityTick = 0;
const activeQueueRecallSessions = new Map<string, Promise<void>>();
const [recallingQueueSessions, setRecallingQueueSessions] = createSignal<
  Record<string, boolean>
>({});

type PendingRecallCleanup = {
  sessionKey: string;
  queueItemIds: string[];
  ownerToken?: symbol;
  queuedCleanupDone: boolean;
  minDraftWriteSeq?: number;
  recoveryWriteOpId?: number;
  needsRecoveryRecordCleanup: boolean;
  withdrawalTransactions?: Map<string, string>;
  writeStore?: DraftStoreWriter;
};

const pendingRecallCleanups = new Set<PendingRecallCleanup>();

type PendingLegacyCleanup = {
  storageKey: string;
  minWriteSeq: number;
  rewriteValue?: unknown;
};

type PostWriteSuccessEntry = {
  cb: () => void;
  minWriteSeq: number;
};

let canonicalWriter: DraftNamespaceWriter | null = null;
let nextWriteSeq = 0;
let nextWriteOpId = 0;
const latestWriteSeq = new Map<string, number>();
const confirmedWriteSeq = new Map<string, number>();
const latestWriteOpId = new Map<string, number>();
const confirmedWriteOpId = new Map<string, number>();
const writeTails = new Map<string, Promise<void>>();
const inDurableDispatch = new Set<string>();
const pendingLegacyCleanupKeys = new Map<string, PendingLegacyCleanup[]>();
const postWriteSuccessCallbacks = new Map<string, Set<PostWriteSuccessEntry>>();

function writeQueueKey(namespace: DraftNamespace, key: string): string {
  return `${namespace}\0${key}`;
}

function clearFailureForQueueKey(queueKey: string): void {
  setDraftWriteFailureMap((cur) => {
    if (!(queueKey in cur)) return cur;
    const next = { ...cur };
    delete next[queueKey];
    return next;
  });
}

function registerPendingLegacyCleanup(
  namespace: DraftNamespace,
  key: string,
  legacyStorageKey: string,
  minWriteSeq: number,
  rewriteValue?: unknown,
): void {
  const queueKey = writeQueueKey(namespace, key);
  let list = pendingLegacyCleanupKeys.get(queueKey);
  if (!list) {
    list = [];
    pendingLegacyCleanupKeys.set(queueKey, list);
  }
  const existing = list.find((entry) => entry.storageKey === legacyStorageKey);
  if (existing) {
    existing.minWriteSeq = Math.max(existing.minWriteSeq, minWriteSeq);
    existing.rewriteValue = rewriteValue;
  } else {
    list.push({ storageKey: legacyStorageKey, minWriteSeq, rewriteValue });
  }
}

function flushPendingLegacyCleanup(
  queueKey: string,
  completedSeq: number,
): void {
  const list = pendingLegacyCleanupKeys.get(queueKey);
  if (!list) return;
  const remaining: PendingLegacyCleanup[] = [];
  for (const entry of list) {
    if (completedSeq >= entry.minWriteSeq) {
      if (entry.rewriteValue !== undefined) {
        safeWriteLocalStorageJson(entry.storageKey, entry.rewriteValue);
      } else {
        safeRemoveLocalStorageKey(entry.storageKey);
      }
    } else {
      remaining.push(entry);
    }
  }
  if (remaining.length === 0) {
    pendingLegacyCleanupKeys.delete(queueKey);
  } else {
    pendingLegacyCleanupKeys.set(queueKey, remaining);
  }
}

function flushPostWriteSuccessCallbacks(
  queueKey: string,
  completedSeq: number,
): void {
  const callbacks = postWriteSuccessCallbacks.get(queueKey);
  if (!callbacks) return;
  const ready: PostWriteSuccessEntry[] = [];
  for (const entry of callbacks) {
    if (completedSeq >= entry.minWriteSeq) {
      ready.push(entry);
    }
  }
  for (const entry of ready) {
    callbacks.delete(entry);
  }
  if (callbacks.size === 0) {
    postWriteSuccessCallbacks.delete(queueKey);
  }
  for (const entry of ready) {
    try {
      entry.cb();
    } catch {
      // Ignore callback errors.
    }
  }
}

export function onNextDraftWriteSuccess(
  namespace: DraftNamespace,
  key: string,
  cb: () => void,
  minWriteSeq = 0,
): () => void {
  const queueKey = writeQueueKey(namespace, key);
  let set = postWriteSuccessCallbacks.get(queueKey);
  if (!set) {
    set = new Set();
    postWriteSuccessCallbacks.set(queueKey, set);
  }
  const entry: PostWriteSuccessEntry = { cb, minWriteSeq };
  set.add(entry);
  return () => {
    const cur = postWriteSuccessCallbacks.get(queueKey);
    if (!cur) return;
    cur.delete(entry);
    if (cur.size === 0) postWriteSuccessCallbacks.delete(queueKey);
  };
}

function enqueueDurableWrite(
  namespace: DraftNamespace,
  key: string,
  value: unknown | null,
  writerOverride?: DraftStoreWriter,
  legacyCleanup?: string | { storageKey: string; rewriteValue?: unknown },
  opIdOverride?: number,
): Promise<void> {
  const writerFn: (() => Promise<void>) | null =
    namespace === "prompt_drafts" && writerOverride
      ? () => writerOverride(key, value)
      : canonicalWriter
        ? () => canonicalWriter!(namespace, key, value)
        : null;
  if (!writerFn) return Promise.resolve();

  const queueKey = writeQueueKey(namespace, key);
  const seq = ++nextWriteSeq;
  const opId = opIdOverride ?? ++nextWriteOpId;
  latestWriteSeq.set(queueKey, seq);
  latestWriteOpId.set(queueKey, opId);
  if (legacyCleanup) {
    if (typeof legacyCleanup === "string") {
      registerPendingLegacyCleanup(namespace, key, legacyCleanup, seq);
    } else {
      registerPendingLegacyCleanup(
        namespace,
        key,
        legacyCleanup.storageKey,
        seq,
        legacyCleanup.rewriteValue,
      );
    }
  }
  // Immediately invalidate any superseded failure for this key so a retry can never queue stale data after a newer write.
  clearFailureForQueueKey(queueKey);
  const prev = writeTails.get(queueKey);

  const dispatch = () => {
    inDurableDispatch.add(queueKey);
    let p: Promise<void>;
    try {
      p = writerFn();
    } catch (err) {
      p = Promise.reject(err);
    } finally {
      inDurableDispatch.delete(queueKey);
    }
    return p.then(
      () => {
        const prevConfirmed = confirmedWriteSeq.get(queueKey) ?? 0;
        if (seq > prevConfirmed) {
          confirmedWriteSeq.set(queueKey, seq);
        }
        confirmedWriteOpId.set(queueKey, opId);
        flushPendingLegacyCleanup(queueKey, seq);
        if (latestWriteSeq.get(queueKey) === seq) {
          clearFailureForQueueKey(queueKey);
        }
        flushPendingRecallCleanups(namespace, key, seq, opId, value);
        flushPostWriteSuccessCallbacks(queueKey, seq);
      },
      (err) => {
        const detail =
          err instanceof Error
            ? err.message
            : String(err ?? "Draft write failed");
        if (latestWriteSeq.get(queueKey) === seq) {
          setDraftWriteFailureMap((cur) => ({
            ...cur,
            [queueKey]: {
              namespace,
              key,
              value,
              error: detail,
              seq,
              opId,
            },
          }));
        }
        throw err;
      },
    );
  };

  const run = prev ? prev.then(dispatch, dispatch) : dispatch();
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  writeTails.set(queueKey, tail);
  void tail.finally(() => {
    if (writeTails.get(queueKey) === tail) {
      writeTails.delete(queueKey);
    }
  });
  return run;
}

export function enqueueDraftStoreWrite(
  namespace: DraftNamespace,
  key: string,
  value: unknown | null,
): Promise<void> {
  const queueKey = writeQueueKey(namespace, key);
  if (inDurableDispatch.has(queueKey)) {
    return canonicalWriter ? canonicalWriter(namespace, key, value) : Promise.resolve();
  }
  return enqueueDurableWrite(namespace, key, value);
}

export function setCanonicalDraftWriter(
  writer: DraftNamespaceWriter | null,
): void {
  canonicalWriter = writer;
}

export function getDraftWriteFailure(
  namespace: DraftNamespace,
  key: string,
): DraftWriteFailure | null {
  return draftWriteFailureMap()[writeQueueKey(namespace, key)] ?? null;
}

export function getSessionDraftWriteFailure(
  sessionKey: string,
): DraftWriteFailure | null {
  return getDraftWriteFailure("prompt_drafts", sessionKey);
}

export function getInterviewDraftWriteFailure(
  sessionKey: string,
  requestId: string,
): DraftWriteFailure | null {
  return getDraftWriteFailure(
    "interview_drafts",
    interviewDraftStoreKey(sessionKey, requestId),
  );
}

export function getAllDraftWriteFailures(): DraftWriteFailure[] {
  return Object.values(draftWriteFailureMap());
}

export function clearAllDraftWriteFailures(): void {
  setDraftWriteFailureMap({});
}

export async function retryDraftWrite(
  namespace: DraftNamespace,
  key: string,
  writerOverride?: DraftStoreWriter,
): Promise<boolean> {
  const queueKey = writeQueueKey(namespace, key);
  const failed = draftWriteFailureMap()[queueKey];
  if (!failed) return true;
  if (latestWriteSeq.get(queueKey) !== failed.seq) {
    clearFailureForQueueKey(queueKey);
    return true;
  }
  try {
    await enqueueDurableWrite(
      namespace,
      key,
      failed.value,
      writerOverride,
      undefined,
      failed.opId,
    );
    return true;
  } catch {
    return false;
  }
}

export function retrySessionDraftWrite(
  sessionKey: string,
  writerOverride?: DraftStoreWriter,
): Promise<boolean> {
  return retryDraftWrite("prompt_drafts", sessionKey, writerOverride);
}

export async function retryAllFailedDraftWrites(): Promise<void> {
  const failures = getAllDraftWriteFailures();
  await Promise.allSettled(
    failures.map((f) => {
      const queueKey = writeQueueKey(f.namespace, f.key);
      if (latestWriteSeq.get(queueKey) !== f.seq) {
        clearFailureForQueueKey(queueKey);
        return Promise.resolve();
      }
      return enqueueDurableWrite(
        f.namespace,
        f.key,
        f.value,
        undefined,
        undefined,
        f.opId,
      );
    }),
  );
}

export function getPendingDraftWritePromises(): Promise<void>[] {
  return [...writeTails.values(), ...activeQueueRecallSessions.values()];
}

export function hasPendingDraftWrites(): boolean {
  if (writeTails.size || activeQueueRecallSessions.size) return true;
  if (interviewPending.size > 0 || commentPending.size > 0) return true;
  for (const state of registry.values()) {
    if (state.mirrorTimer !== undefined || state.pendingMirrorFlush) {
      return true;
    }
  }
  return false;
}

export function hasDraftWriteFailures(): boolean {
  return Object.keys(draftWriteFailureMap()).length > 0;
}

export function getLatestDraftWriteSeq(
  namespace: DraftNamespace,
  key: string,
): number {
  return latestWriteSeq.get(writeQueueKey(namespace, key)) ?? 0;
}

export function getLatestDraftWriteOpId(
  namespace: DraftNamespace,
  key: string,
): number {
  return latestWriteOpId.get(writeQueueKey(namespace, key)) ?? 0;
}

export function getConfirmedDraftWriteSeq(
  namespace: DraftNamespace,
  key: string,
): number {
  return confirmedWriteSeq.get(writeQueueKey(namespace, key)) ?? 0;
}

export async function awaitDraftPersistence(
  sessionKey: string,
  minWriteSeq?: number,
): Promise<boolean> {
  const state = registry.get(sessionKey);
  if (state) {
    if (state.mirrorTimer !== undefined) {
      clearTimeout(state.mirrorTimer);
      state.mirrorTimer = undefined;
    }
    if (state.pendingMirrorFlush) {
      const flush = state.pendingMirrorFlush;
      state.pendingMirrorFlush = undefined;
      flush();
    }
  }
  const queueKey = writeQueueKey("prompt_drafts", sessionKey);
  const targetSeq = minWriteSeq ?? (latestWriteSeq.get(queueKey) ?? 0);
  while (true) {
    if ((confirmedWriteSeq.get(queueKey) ?? 0) >= targetSeq) {
      return true;
    }
    const tail = writeTails.get(queueKey);
    if (!tail) {
      return (confirmedWriteSeq.get(queueKey) ?? 0) >= targetSeq;
    }
    await tail;
    if ((confirmedWriteSeq.get(queueKey) ?? 0) >= targetSeq) {
      return true;
    }
    const nextTail = writeTails.get(queueKey);
    if (!nextTail || nextTail === tail) {
      return false;
    }
  }
}

function recomputeUnsentDraftFlags(): void {
  const map: Record<string, boolean> = {};
  for (const [sessionKey, payload] of promptDrafts.entries()) {
    if (isDraftPayloadNonEmpty(payload)) {
      map[sessionKey] = true;
    }
  }
  setUnsentDraftMap(map);
}

export function refreshUnsentDraftFlags(): void {
  recomputeUnsentDraftFlags();
}

export function setUnsentDraftFlag(sessionKey: string, hasDraft: boolean): void {
  setUnsentDraftMap((prev) => {
    if (!!prev[sessionKey] === hasDraft) return prev;
    const next = { ...prev };
    if (hasDraft) next[sessionKey] = true;
    else delete next[sessionKey];
    return next;
  });
}

export function hasUnsentDraft(sessionKey: string): boolean {
  return !!unsentDraftMap()[sessionKey];
}

// ============================================================================
// Draft Sessions & Queued Payloads (Canonical In-Memory + Rust Durable)
// ============================================================================

export function getStoredDraftSessions(): StoredDraftSession[] {
  return storedDraftSessions.map((d) => ({ ...d }));
}

export function saveStoredDraftSessions(
  list: StoredDraftSession[],
  writeStore?: DraftStoreWriter,
): void {
  storedDraftSessions = list
    .map((d) => normalizeStoredDraftSession(d))
    .filter((d): d is StoredDraftSession => d !== null);
  void enqueueDurableWrite(
    "prompt_drafts",
    DRAFT_SESSIONS_STORE_KEY,
    storedDraftSessions,
    writeStore,
  ).catch(() => {});
}

function readQueuedMap(sessionKey: string): StoredQueuedMap {
  const existing = queuedPayloads.get(sessionKey);
  if (!existing) return {};
  const out: StoredQueuedMap = {};
  for (const [id, entry] of Object.entries(existing)) {
    out[id] = {
      ...entry,
      payload: cloneDraftBasePayload(entry.payload),
    };
  }
  return out;
}

function writeQueuedMap(
  sessionKey: string,
  map: StoredQueuedMap,
  writeStore?: DraftStoreWriter,
): void {
  const keys = Object.keys(map);
  if (keys.length === 0) {
    queuedPayloads.delete(sessionKey);
    void enqueueDurableWrite(
      "prompt_drafts",
      QUEUED_PAYLOADS_STORE_PREFIX + sessionKey,
      null,
      writeStore,
    ).catch(() => {});
    return;
  }
  queuedPayloads.set(sessionKey, map);
  void enqueueDurableWrite(
    "prompt_drafts",
    QUEUED_PAYLOADS_STORE_PREFIX + sessionKey,
    map,
    writeStore,
  ).catch(() => {});
}

export function saveQueuedItemPayload(
  sessionKey: string,
  queueItemId: string,
  payload: DraftBasePayload,
  writeStore?: DraftStoreWriter,
): void {
  if (!queueItemId) return;
  const map = readQueuedMap(sessionKey);
  map[queueItemId] = {
    payload: cloneDraftBasePayload(payload),
    seen_in_queue: false,
    saved_at_ms: Date.now(),
  };
  writeQueuedMap(sessionKey, map, writeStore);
}

export function getQueuedItemPayload(
  sessionKey: string,
  queueItemId: string,
): DraftBasePayload | null {
  if (!queueItemId) return null;
  const entry = queuedPayloads.get(sessionKey)?.[queueItemId];
  return entry?.payload ? cloneDraftBasePayload(entry.payload) : null;
}

export function removeQueuedItemPayload(
  sessionKey: string,
  queueItemId: string,
  writeStore?: DraftStoreWriter,
): void {
  if (!queueItemId) return;
  const ambMap = ambiguousRecallProtectionTokens.get(sessionKey);
  if (ambMap && ambMap.size > 0) {
    for (const [token, claim] of Array.from(ambMap.entries())) {
      const txId = claim.withdrawalTransactions?.get(queueItemId);
      if (txId !== undefined) {
        claim.withdrawalTransactions?.delete(queueItemId);
        clearQueueWithdrawal(
          sessionKey,
          queueItemId,
          writeStore ?? claim.writeStore,
          txId,
        );
      }
      unprotectRecallQueueItems(sessionKey, [queueItemId], token);
    }
  }
  if (!getRecallProtectedQueueIds(sessionKey).has(queueItemId)) {
    const active = activeQueueWithdrawals.get(
      withdrawalKey(sessionKey, queueItemId),
    );
    if (active) {
      clearQueueWithdrawal(
        sessionKey,
        queueItemId,
        writeStore ?? active.writeStore,
        active.txId,
      );
    }
  }
  const map = readQueuedMap(sessionKey);
  if (!(queueItemId in map)) return;
  delete map[queueItemId];
  writeQueuedMap(sessionKey, map, writeStore);
}

const WITHDRAWAL_PREFIX = "__queue_withdrawal__:";

type ActiveQueueWithdrawal = {
  txId: string;
  writeStore?: DraftStoreWriter;
};

let nextQueueWithdrawalTxSeq = 0;
const activeQueueWithdrawals = new Map<string, ActiveQueueWithdrawal>();

function withdrawalKey(session: string, target: string) {
  return WITHDRAWAL_PREFIX + JSON.stringify([session, target]);
}

export async function prepareQueueWithdrawal(
  session: string,
  target: string,
  items: ReadonlyArray<{ id: string; preview: string; image_count?: number }>,
  writeStore: DraftStoreWriter,
): Promise<string> {
  const txId = `qw:${++nextQueueWithdrawalTxSeq}`;
  const key = withdrawalKey(session, target);
  activeQueueWithdrawals.set(key, { txId, writeStore });
  const transaction = {
    transaction_id: txId,
    session,
    target,
    original: cloneDraftPayload(readCurrentDraft(session)),
    items: items.map((item) => ({
      ...item,
      payload: getQueuedItemPayload(session, item.id),
    })),
  };
  try {
    await enqueueDurableWrite("prompt_drafts", key, transaction, writeStore);
    return txId;
  } catch (error) {
    // No RPC was dispatched. Supersede the failed intent so retry cannot revive it.
    clearQueueWithdrawal(session, target, writeStore, txId);
    throw error;
  }
}

export function clearQueueWithdrawal(
  session: string,
  target: string,
  writer?: DraftStoreWriter,
  expectedTransactionId?: string,
) {
  const key = withdrawalKey(session, target);
  const current = activeQueueWithdrawals.get(key);
  if (expectedTransactionId !== undefined) {
    if (!current || current.txId !== expectedTransactionId) {
      return;
    }
  }
  const effectiveWriter = writer ?? current?.writeStore;
  if (current) {
    activeQueueWithdrawals.delete(key);
  }
  void enqueueDurableWrite("prompt_drafts", key, null, effectiveWriter).catch(() => {});
}

export function saveRecallRecoveryPayload(
  sessionKey: string,
  payload: DraftBasePayload,
  writeStore?: DraftStoreWriter,
): Promise<void> {
  const cloned = cloneDraftBasePayload(payload);
  if (!isBaseDraftPayloadNonEmpty(cloned)) {
    return clearRecallRecoveryPayload(sessionKey, writeStore);
  }
  recallRecoveryPayloads.set(sessionKey, cloned);
  return enqueueDurableWrite(
    "prompt_drafts",
    RECALL_RECOVERY_STORE_PREFIX + sessionKey,
    cloned,
    writeStore,
  );
}

export function getRecallRecoveryPayload(
  sessionKey: string,
): DraftBasePayload | null {
  const existing = recallRecoveryPayloads.get(sessionKey);
  return existing ? cloneDraftBasePayload(existing) : null;
}

export function clearRecallRecoveryPayload(
  sessionKey: string,
  writeStore?: DraftStoreWriter,
): Promise<void> {
  recallRecoveryPayloads.delete(sessionKey);
  return enqueueDurableWrite(
    "prompt_drafts",
    RECALL_RECOVERY_STORE_PREFIX + sessionKey,
    null,
    writeStore,
  );
}

function syncRecallProtectedQueueSignal(sessionKey: string): void {
  const claims = recallProtectionClaims.get(sessionKey);
  const union = new Set<string>();
  if (claims) {
    for (const ids of claims.values()) {
      for (const id of ids) {
        union.add(id);
      }
    }
  }
  setRecallProtectedQueueMap((cur) => {
    const prev = cur[sessionKey];
    if (union.size === 0) {
      if (!prev) return cur;
      const copy = { ...cur };
      delete copy[sessionKey];
      return copy;
    }
    if (
      prev &&
      prev.size === union.size &&
      Array.from(union).every((id) => prev.has(id))
    ) {
      return cur;
    }
    return { ...cur, [sessionKey]: union };
  });
}

export function isSessionRecallingQueue(sessionKey: string): boolean {
  return !!recallingQueueSessions()[sessionKey];
}

export function acquireSessionQueueRecall(
  sessionKey: string,
): (() => void) | null {
  if (activeQueueRecallSessions.has(sessionKey)) {
    return null;
  }
  let resolve!: () => void;
  const token = new Promise<void>((done) => { resolve = done; });
  activeQueueRecallSessions.set(sessionKey, token);
  setRecallingQueueSessions((cur) =>
    cur[sessionKey] ? cur : { ...cur, [sessionKey]: true },
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    resolve();
    if (activeQueueRecallSessions.get(sessionKey) !== token) return;
    activeQueueRecallSessions.delete(sessionKey);
    setRecallingQueueSessions((cur) => {
      if (!cur[sessionKey]) return cur;
      const next = { ...cur };
      delete next[sessionKey];
      return next;
    });
  };
}

export function getRecallProtectedQueueIds(
  sessionKey: string,
): ReadonlySet<string> {
  return recallProtectedQueueMap()[sessionKey] ?? EMPTY_PROTECTED_QUEUE_IDS;
}

export function protectRecallQueueItems(
  sessionKey: string,
  queueItemIds: Iterable<string>,
  ownerToken?: symbol,
): symbol {
  const token = ownerToken ?? Symbol("recall-protection");
  const toAdd = Array.from(queueItemIds).filter(Boolean);
  if (toAdd.length === 0) return token;
  let claims = recallProtectionClaims.get(sessionKey);
  if (!claims) {
    claims = new Map();
    recallProtectionClaims.set(sessionKey, claims);
  }
  let set = claims.get(token);
  if (!set) {
    set = new Set();
    claims.set(token, set);
  }
  let changed = false;
  for (const id of toAdd) {
    if (!set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (changed) {
    syncRecallProtectedQueueSignal(sessionKey);
  }
  return token;
}

export function unprotectRecallQueueItems(
  sessionKey: string,
  queueItemIds?: Iterable<string>,
  ownerToken?: symbol,
): void {
  const claims = recallProtectionClaims.get(sessionKey);
  if (!claims || claims.size === 0) return;
  const targetIds =
    queueItemIds !== undefined
      ? Array.from(queueItemIds).filter(Boolean)
      : null;
  if (targetIds !== null && targetIds.length === 0) return;

  let changed = false;
  const removeFromToken = (token: symbol) => {
    const set = claims.get(token);
    if (!set) return;
    if (targetIds === null) {
      if (set.size > 0) changed = true;
      claims.delete(token);
      ambiguousRecallProtectionTokens.get(sessionKey)?.delete(token);
    } else {
      for (const id of targetIds) {
        if (set.delete(id)) changed = true;
      }
      if (set.size === 0) {
        claims.delete(token);
        ambiguousRecallProtectionTokens.get(sessionKey)?.delete(token);
      }
    }
  };

  if (ownerToken !== undefined) {
    removeFromToken(ownerToken);
  } else {
    for (const token of Array.from(claims.keys())) {
      removeFromToken(token);
    }
  }

  if (claims.size === 0) {
    recallProtectionClaims.delete(sessionKey);
  }
  const ambSet = ambiguousRecallProtectionTokens.get(sessionKey);
  if (ambSet && ambSet.size === 0) {
    ambiguousRecallProtectionTokens.delete(sessionKey);
  }
  if (changed) {
    syncRecallProtectedQueueSignal(sessionKey);
  }
}

export function getRecallAmbiguityTick(): number {
  return recallAmbiguityTick;
}

function normalizeWithdrawalTransactions(
  sessionKey: string,
  itemIds: Iterable<string>,
  provided?: Record<string, string> | ReadonlyMap<string, string>,
): { txMap?: Map<string, string>; inferredWriter?: DraftStoreWriter } {
  const txMap = new Map<string, string>();
  let inferredWriter: DraftStoreWriter | undefined;
  if (provided instanceof Map) {
    for (const [qid, txId] of provided.entries()) {
      if (qid && txId) txMap.set(qid, txId);
    }
  } else if (provided) {
    for (const [qid, txId] of Object.entries(provided)) {
      if (qid && txId) txMap.set(qid, txId);
    }
  } else {
    for (const qid of itemIds) {
      const active = activeQueueWithdrawals.get(withdrawalKey(sessionKey, qid));
      if (active) {
        txMap.set(qid, active.txId);
        if (!inferredWriter && active.writeStore) {
          inferredWriter = active.writeStore;
        }
      }
    }
  }
  return {
    txMap: txMap.size > 0 ? txMap : undefined,
    inferredWriter,
  };
}

export function markRecallProtectionAmbiguous(
  sessionKey: string,
  ownerToken: symbol,
  opts?: {
    queueRevision?: number | null;
    withdrawalTransactions?: Record<string, string> | ReadonlyMap<string, string>;
    writeStore?: DraftStoreWriter;
  },
): void {
  const claims = recallProtectionClaims.get(sessionKey);
  const protectedIds = claims?.get(ownerToken);
  if (!protectedIds) return;
  let ambMap = ambiguousRecallProtectionTokens.get(sessionKey);
  if (!ambMap) {
    ambMap = new Map();
    ambiguousRecallProtectionTokens.set(sessionKey, ambMap);
  }
  const markedAtTick = ++recallAmbiguityTick;
  const { txMap, inferredWriter } = normalizeWithdrawalTransactions(
    sessionKey,
    protectedIds,
    opts?.withdrawalTransactions,
  );
  ambMap.set(ownerToken, {
    markedAtTick,
    queueRevision:
      typeof opts?.queueRevision === "number" ? opts.queueRevision : undefined,
    withdrawalTransactions: txMap,
    writeStore: opts?.writeStore ?? inferredWriter,
  });
}

export function reconcileAmbiguousRecallQueueItems(
  sessionKey: string,
  activeQueueIds: Iterable<string>,
  opts?: { snapshotStartTick?: number; queueRevision?: number | null },
): void {
  const ambMap = ambiguousRecallProtectionTokens.get(sessionKey);
  if (!ambMap || ambMap.size === 0) return;
  const active = Array.from(activeQueueIds).filter(Boolean);
  if (active.length === 0) return;
  const activeSet = new Set(active);
  const snapRev =
    typeof opts?.queueRevision === "number" ? opts.queueRevision : undefined;
  for (const [token, claim] of Array.from(ambMap.entries())) {
    const claimRev = claim.queueRevision;
    if (
      snapRev !== undefined &&
      claimRev !== undefined &&
      snapRev < claimRev
    ) {
      continue;
    }
    const hasFreshSnapshotStart =
      opts?.snapshotStartTick !== undefined &&
      opts.snapshotStartTick >= claim.markedAtTick;
    const hasStrictlyNewerRevision =
      snapRev !== undefined &&
      claimRev !== undefined &&
      snapRev > claimRev;
    if (!hasFreshSnapshotStart && !hasStrictlyNewerRevision) {
      continue;
    }
    const claimedIds = recallProtectionClaims.get(sessionKey)?.get(token);
    const confirmedIds = claimedIds
      ? Array.from(claimedIds).filter((qid) => activeSet.has(qid))
      : [];
    unprotectRecallQueueItems(sessionKey, active, token);
    if (claim.withdrawalTransactions && confirmedIds.length > 0) {
      for (const qid of confirmedIds) {
        const txId = claim.withdrawalTransactions.get(qid);
        if (txId !== undefined) {
          claim.withdrawalTransactions.delete(qid);
          clearQueueWithdrawal(sessionKey, qid, claim.writeStore, txId);
        }
      }
    }
  }
}

function cleanupPendingRecallQueuedPayloads(entry: PendingRecallCleanup): void {
  if (entry.queuedCleanupDone) return;
  entry.queuedCleanupDone = true;
  for (const qid of entry.queueItemIds) {
    clearQueueWithdrawal(
      entry.sessionKey,
      qid,
      entry.writeStore,
      entry.withdrawalTransactions?.get(qid),
    );
    removeQueuedItemPayload(entry.sessionKey, qid, entry.writeStore);
  }
  if (entry.ownerToken && entry.queueItemIds.length > 0) {
    unprotectRecallQueueItems(
      entry.sessionKey,
      entry.queueItemIds,
      entry.ownerToken,
    );
  }
}

function cleanupPendingRecallRecoveryRecord(entry: PendingRecallCleanup): void {
  if (!entry.needsRecoveryRecordCleanup) return;
  entry.needsRecoveryRecordCleanup = false;
  if (!recallRecoveryPayloads.has(entry.sessionKey)) return;
  const recoveryQueueKey = writeQueueKey(
    "prompt_drafts",
    RECALL_RECOVERY_STORE_PREFIX + entry.sessionKey,
  );
  if (
    entry.recoveryWriteOpId !== undefined &&
    latestWriteOpId.get(recoveryQueueKey) !== entry.recoveryWriteOpId
  ) {
    return;
  }
  void clearRecallRecoveryPayload(entry.sessionKey, entry.writeStore).catch(
    () => {},
  );
}

function flushPendingRecallCleanups(
  namespace: DraftNamespace,
  key: string,
  completedSeq: number,
  completedOpId: number,
  writtenValue: unknown | null,
): void {
  if (namespace !== "prompt_drafts" || pendingRecallCleanups.size === 0) return;
  const isRecoveryKey = key.startsWith(RECALL_RECOVERY_STORE_PREFIX);
  const sessionKey = isRecoveryKey
    ? key.slice(RECALL_RECOVERY_STORE_PREFIX.length)
    : key;
  for (const entry of Array.from(pendingRecallCleanups)) {
    if (entry.sessionKey !== sessionKey) continue;
    if (
      !isRecoveryKey &&
      entry.minDraftWriteSeq !== undefined &&
      completedSeq >= entry.minDraftWriteSeq
    ) {
      cleanupPendingRecallQueuedPayloads(entry);
      cleanupPendingRecallRecoveryRecord(entry);
      pendingRecallCleanups.delete(entry);
    } else if (
      isRecoveryKey &&
      writtenValue !== null &&
      entry.recoveryWriteOpId !== undefined &&
      completedOpId === entry.recoveryWriteOpId
    ) {
      cleanupPendingRecallQueuedPayloads(entry);
      if (
        !entry.needsRecoveryRecordCleanup ||
        entry.minDraftWriteSeq === undefined
      ) {
        pendingRecallCleanups.delete(entry);
      }
    }
  }
}

export function registerPendingRecallCleanup(
  sessionKey: string,
  queueItemIds: Iterable<string>,
  opts: {
    ownerToken?: symbol;
    minDraftWriteSeq?: number;
    recoveryWriteOpId?: number;
    withdrawalTransactions?: Record<string, string> | ReadonlyMap<string, string>;
    writeStore?: DraftStoreWriter;
  },
): () => void {
  const ids = Array.from(queueItemIds).filter(Boolean);
  const needsRecoveryRecordCleanup =
    opts.minDraftWriteSeq !== undefined &&
    (opts.recoveryWriteOpId !== undefined ||
      recallRecoveryPayloads.has(sessionKey));
  if (ids.length === 0 && !needsRecoveryRecordCleanup) return () => {};

  const draftQueueKey = writeQueueKey("prompt_drafts", sessionKey);
  const recoveryQueueKey = writeQueueKey(
    "prompt_drafts",
    RECALL_RECOVERY_STORE_PREFIX + sessionKey,
  );
  const { txMap } = normalizeWithdrawalTransactions(
    sessionKey,
    ids,
    opts.withdrawalTransactions,
  );

  const entry: PendingRecallCleanup = {
    sessionKey,
    queueItemIds: ids,
    ownerToken: opts.ownerToken,
    queuedCleanupDone: ids.length === 0,
    minDraftWriteSeq: opts.minDraftWriteSeq,
    recoveryWriteOpId: opts.recoveryWriteOpId,
    needsRecoveryRecordCleanup,
    withdrawalTransactions: txMap,
    writeStore: opts.writeStore,
  };

  if (
    opts.minDraftWriteSeq !== undefined &&
    (confirmedWriteSeq.get(draftQueueKey) ?? 0) >= opts.minDraftWriteSeq
  ) {
    cleanupPendingRecallQueuedPayloads(entry);
    cleanupPendingRecallRecoveryRecord(entry);
    return () => {};
  }
  if (
    opts.recoveryWriteOpId !== undefined &&
    recallRecoveryPayloads.has(sessionKey) &&
    confirmedWriteOpId.get(recoveryQueueKey) === opts.recoveryWriteOpId
  ) {
    cleanupPendingRecallQueuedPayloads(entry);
    if (!entry.needsRecoveryRecordCleanup) {
      return () => {};
    }
  }

  pendingRecallCleanups.add(entry);
  return () => {
    pendingRecallCleanups.delete(entry);
  };
}

export function pruneQueuedItemPayloads(
  sessionKey: string,
  activeQueueIds: string[],
  writeStore?: DraftStoreWriter,
  protectedQueueIds?: Iterable<string>,
): void {
  const map = readQueuedMap(sessionKey);
  const keys = Object.keys(map);
  if (keys.length === 0) return;
  const activeSet = new Set(activeQueueIds);
  const sessionProtected = getRecallProtectedQueueIds(sessionKey);
  const extraProtected = protectedQueueIds
    ? new Set(protectedQueueIds)
    : undefined;
  const now = Date.now();
  let changed = false;
  for (const id of keys) {
    const entry = map[id];
    if (activeSet.has(id)) {
      if (!entry.seen_in_queue) {
        map[id] = { ...entry, seen_in_queue: true };
        changed = true;
      }
    } else if (
      !sessionProtected.has(id) &&
      !extraProtected?.has(id) &&
      (entry.seen_in_queue || now - (entry.saved_at_ms || 0) > 15_000)
    ) {
      const activeWithdrawal = activeQueueWithdrawals.get(
        withdrawalKey(sessionKey, id),
      );
      if (activeWithdrawal) {
        clearQueueWithdrawal(
          sessionKey,
          id,
          writeStore ?? activeWithdrawal.writeStore,
          activeWithdrawal.txId,
        );
      }
      delete map[id];
      changed = true;
    }
  }
  if (changed) {
    writeQueuedMap(sessionKey, map, writeStore);
  }
}

// ============================================================================
// Prompt Drafts & Mounted Editor Coordination
// ============================================================================

interface SessionDraftState {
  revision: number;
  mirrorTimer?: number;
  pendingMirrorFlush?: () => void;
  submissions: Map<string, number>;
  pendingNotice?: string;
  activeEditorToken?: symbol;
  clearMounted?: () => void;
  restoreMounted?: (
    value: DraftPayload,
    opts?: { notice?: string; preserveDom?: boolean },
  ) => void;
  readMounted?: () => DraftPayload | null;
}

const registry = new Map<string, SessionDraftState>();

function stateFor(sessionKey: string): SessionDraftState {
  let state = registry.get(sessionKey);
  if (!state) {
    state = {
      revision: 0,
      submissions: new Map(),
    };
    registry.set(sessionKey, state);
  }
  return state;
}

export function getPromptDraft(sessionKey: string): DraftPayload | null {
  return cloneDraftPayload(promptDrafts.get(sessionKey));
}

function readCurrentDraft(sessionKey: string): DraftPayload | null {
  const state = registry.get(sessionKey);
  if (state?.readMounted) {
    const live = state.readMounted();
    if (live) return live;
  }
  return getPromptDraft(sessionKey);
}

export function deletePromptDraft(
  sessionKey: string,
  writeStore?: DraftStoreWriter,
): void {
  const state = registry.get(sessionKey);
  if (state) {
    if (state.mirrorTimer !== undefined) {
      clearTimeout(state.mirrorTimer);
      state.mirrorTimer = undefined;
    }
    state.pendingMirrorFlush = undefined;
  }
  promptDrafts.delete(sessionKey);
  setUnsentDraftFlag(sessionKey, false);
  clearSessionReferences(sessionKey);
  void enqueueDurableWrite("prompt_drafts", sessionKey, null, writeStore).catch(
    () => {},
  );
}

export function isMountedDraftEditorActive(
  sessionKey: string,
  editorToken: symbol,
): boolean {
  return registry.get(sessionKey)?.activeEditorToken === editorToken;
}

export function registerMountedDraftEditor(
  sessionKey: string,
  clearFn: () => void,
  restoreFn?: (
    value: DraftPayload,
    opts?: { notice?: string; preserveDom?: boolean },
  ) => void,
  readFn?: () => DraftPayload | null,
  editorToken?: symbol,
): () => void {
  const state = stateFor(sessionKey);
  state.activeEditorToken = editorToken;
  state.clearMounted = clearFn;
  state.restoreMounted = restoreFn;
  state.readMounted = readFn;
  if (state.pendingNotice && restoreFn) {
    const notice = state.pendingNotice;
    state.pendingNotice = undefined;
    const current =
      readFn?.() ??
      getPromptDraft(sessionKey) ?? {
        parts: [],
        images: [],
      };
    restoreFn(current, { notice, preserveDom: true });
  }
  return () => {
    if (editorToken !== undefined && state.activeEditorToken === editorToken) {
      state.activeEditorToken = undefined;
    }
    if (state.clearMounted === clearFn) {
      state.clearMounted = undefined;
    }
    if (state.restoreMounted === restoreFn) {
      state.restoreMounted = undefined;
    }
    if (state.readMounted === readFn) {
      state.readMounted = undefined;
    }
  };
}

export function recordRejectedFirstPrompt(
  sessionKey: string,
  fallbackBase: DraftBasePayload,
  errorMsg: string,
  writeStore?: DraftStoreWriter,
  preservedRecallStash?: DraftBasePayload | null,
  preservedFailedPrompt?: RejectedFirstPrompt | null,
): void {
  const existing = readCurrentDraft(sessionKey);
  const hasExisting =
    hasUnsentDraft(sessionKey) || isDraftPayloadNonEmpty(existing);
  const clonedFallback = cloneDraftBasePayload(fallbackBase);
  const state = stateFor(sessionKey);
  const fallbackStash =
    preservedRecallStash && isBaseDraftPayloadNonEmpty(preservedRecallStash)
      ? cloneDraftBasePayload(preservedRecallStash)
      : null;
  const fallbackFailed: RejectedFirstPrompt | null =
    preservedFailedPrompt &&
    isBaseDraftPayloadNonEmpty(preservedFailedPrompt.payload)
      ? {
          payload: cloneDraftBasePayload(preservedFailedPrompt.payload),
          error: preservedFailedPrompt.error,
        }
      : null;

  if (!hasExisting) {
    const next: DraftPayload = {
      ...clonedFallback,
      recall_stash: fallbackStash,
      failed_prompt: fallbackFailed,
    };
    recordDraftEdit(sessionKey, next, writeStore, { immediate: true });
    if (state.restoreMounted) {
      state.restoreMounted(next, { notice: errorMsg });
    } else {
      state.pendingNotice = errorMsg;
    }
    return;
  }
  const existingStash = isBaseDraftPayloadNonEmpty(existing?.recall_stash)
    ? cloneDraftBasePayload(existing!.recall_stash!)
    : null;
  const existingFailed: RejectedFirstPrompt | null =
    existing?.failed_prompt &&
    isBaseDraftPayloadNonEmpty(existing.failed_prompt.payload)
      ? {
          payload: cloneDraftBasePayload(existing.failed_prompt.payload),
          error: existing.failed_prompt.error,
        }
      : null;
  const next: DraftPayload = {
    parts: existing?.parts ? cloneDraftBasePayload(existing).parts : [],
    images: existing?.images ? cloneDraftBasePayload(existing).images : [],
    recall_stash: existingStash ?? fallbackStash,
    failed_prompt: {
      payload: clonedFallback,
      error: errorMsg,
    },
  };
  if (
    existingStash &&
    fallbackStash &&
    !basePayloadEquals(existingStash, fallbackStash)
  ) {
    mergeRecoveryPayloadIntoDraft(next, fallbackStash);
  }
  if (existingFailed) {
    mergeRecoveryPayloadIntoDraft(
      next,
      existingFailed.payload,
      existingFailed.error,
    );
  }
  if (
    fallbackFailed &&
    (!existingFailed ||
      !basePayloadEquals(existingFailed.payload, fallbackFailed.payload))
  ) {
    mergeRecoveryPayloadIntoDraft(
      next,
      fallbackFailed.payload,
      fallbackFailed.error,
    );
  }
  recordDraftEdit(sessionKey, next, writeStore, { immediate: true });
  if (state.restoreMounted) {
    state.restoreMounted(next, {
      notice: errorMsg,
      preserveDom: true,
    });
  } else {
    state.pendingNotice = errorMsg;
  }
}

// ============================================================================
// #8 Lossless Recalled Prompt Helpers
// ============================================================================

export function beginPromptRecall(
  current: DraftPayload,
  recalledText: string,
): { accepted: boolean; next: DraftPayload; createdStash: boolean } {
  const hasCurrent = isBaseDraftPayloadNonEmpty(current);
  const existingStash = isBaseDraftPayloadNonEmpty(current.recall_stash)
    ? cloneDraftBasePayload(current.recall_stash!)
    : null;
  // Rule: if a recall_stash already exists and the composer is nonempty,
  // ↑ / reverse-search accept MUST NOT start recall — leave the restore bar to resolve it.
  if (existingStash && hasCurrent) {
    return {
      accepted: false,
      next: cloneDraftPayload(current)!,
      createdStash: false,
    };
  }
  const nextStash =
    existingStash ?? (hasCurrent ? cloneDraftBasePayload(current) : null);
  const createdStash = !existingStash && hasCurrent;
  const failedPrompt = current.failed_prompt
    ? {
        payload: cloneDraftBasePayload(current.failed_prompt.payload),
        error: current.failed_prompt.error,
      }
    : null;
  return {
    accepted: true,
    createdStash,
    next: {
      parts: [recalledText],
      images: [],
      recall_stash: nextStash,
      failed_prompt: failedPrompt,
    },
  };
}

export function finishPromptRecallPastNewest(
  current: DraftPayload,
  createdStashThisWalk: boolean,
): DraftPayload {
  const failedPrompt = current.failed_prompt
    ? {
        payload: cloneDraftBasePayload(current.failed_prompt.payload),
        error: current.failed_prompt.error,
      }
    : null;
  if (createdStashThisWalk && current.recall_stash) {
    return {
      ...cloneDraftBasePayload(current.recall_stash),
      recall_stash: null,
      failed_prompt: failedPrompt,
    };
  }
  return {
    parts: [],
    images: [],
    recall_stash: current.recall_stash
      ? cloneDraftBasePayload(current.recall_stash)
      : null,
    failed_prompt: failedPrompt,
  };
}

export function swapStashedRecallDraft(
  current: DraftPayload,
): DraftPayload | null {
  if (!current.recall_stash) return null;
  const target = cloneDraftBasePayload(current.recall_stash);
  const nextStash = isBaseDraftPayloadNonEmpty(current)
    ? cloneDraftBasePayload(current)
    : null;
  const failedPrompt = current.failed_prompt
    ? {
        payload: cloneDraftBasePayload(current.failed_prompt.payload),
        error: current.failed_prompt.error,
      }
    : null;
  return {
    ...target,
    recall_stash: nextStash,
    failed_prompt: failedPrompt,
  };
}

export function restoreRejectedFirstPromptPayload(
  current: DraftPayload,
): DraftPayload | null {
  if (!current.failed_prompt) return null;
  const target = cloneDraftBasePayload(current.failed_prompt.payload);
  const currentStash = current.recall_stash
    ? cloneDraftBasePayload(current.recall_stash)
    : null;
  const hasCurrent = isBaseDraftPayloadNonEmpty(current);
  let nextStash: DraftBasePayload | null = currentStash;
  let nextFailed: RejectedFirstPrompt | null = null;
  if (hasCurrent && !currentStash) {
    nextStash = cloneDraftBasePayload(current);
  } else if (hasCurrent && currentStash) {
    nextFailed = {
      payload: cloneDraftBasePayload(current),
      error: "Previous draft saved while restoring rejected prompt",
    };
  }
  return {
    ...target,
    recall_stash: nextStash,
    failed_prompt: nextFailed,
  };
}

export function restoreRecoveredPrompt(
  sessionKey: string,
  restored: DraftBasePayload,
  writeStore?: DraftStoreWriter,
  notice?: string,
): void {
  const restoredCopy = cloneDraftBasePayload(restored);
  const existing = readCurrentDraft(sessionKey);
  const currentStash = existing?.recall_stash
    ? cloneDraftBasePayload(existing.recall_stash)
    : null;
  let nextStash: DraftBasePayload | null = currentStash;
  if (!nextStash && isBaseDraftPayloadNonEmpty(existing)) {
    nextStash = cloneDraftBasePayload(existing!);
  } else if (nextStash && isBaseDraftPayloadNonEmpty(existing)) {
    const extra = cloneDraftBasePayload(existing!);
    if (extra.parts.length) {
      if (restoredCopy.parts.length) restoredCopy.parts.push("\n");
      restoredCopy.parts.push(...extra.parts);
    }
    if (extra.images.length) {
      restoredCopy.images.push(...extra.images);
    }
  }
  const next: DraftPayload = {
    ...restoredCopy,
    recall_stash: nextStash,
    ...(existing?.failed_prompt
      ? {
          failed_prompt: {
            payload: cloneDraftBasePayload(existing.failed_prompt.payload),
            error: existing.failed_prompt.error,
          },
        }
      : {}),
  };
  recordDraftEdit(sessionKey, next, writeStore, { immediate: true });
  const state = stateFor(sessionKey);
  if (state.restoreMounted) {
    state.restoreMounted(next, notice ? { notice } : undefined);
  } else if (notice) {
    state.pendingNotice = notice;
  }
}

export function recordDraftEdit(
  sessionKey: string,
  value: DraftPayload,
  writeStore?: DraftStoreWriter,
  opts?: { editorToken?: symbol; immediate?: boolean },
): boolean {
  const state = stateFor(sessionKey);
  if (
    opts?.editorToken !== undefined &&
    state.activeEditorToken !== opts.editorToken
  ) {
    return false;
  }
  state.revision += 1;
  clearFailureForQueueKey(writeQueueKey("prompt_drafts", sessionKey));
  const cloned = cloneDraftPayload(value)!;
  const nonEmpty = isDraftPayloadNonEmpty(cloned);
  if (nonEmpty) {
    promptDrafts.set(sessionKey, cloned);
  } else {
    promptDrafts.delete(sessionKey);
  }
  setUnsentDraftFlag(sessionKey, nonEmpty);

  if (state.mirrorTimer !== undefined) {
    clearTimeout(state.mirrorTimer);
    state.mirrorTimer = undefined;
  }
  const flush = () => {
    state.mirrorTimer = undefined;
    state.pendingMirrorFlush = undefined;
    void enqueueDurableWrite(
      "prompt_drafts",
      sessionKey,
      nonEmpty ? cloned : null,
      writeStore,
    ).catch(() => {});
  };
  if (opts?.immediate) {
    flush();
  } else {
    state.pendingMirrorFlush = flush;
    state.mirrorTimer = window.setTimeout(flush, 160);
  }
  return true;
}

export function reconcileLaunchedRecallStash(
  sessionKey: string,
  stash: DraftBasePayload | null,
  editedDuringSend: boolean,
  writeStore?: DraftStoreWriter,
  failedPrompt?: RejectedFirstPrompt | null,
): void {
  const state = stateFor(sessionKey);
  const clonedStash =
    stash && isBaseDraftPayloadNonEmpty(stash)
      ? cloneDraftBasePayload(stash)
      : null;
  const clonedFailed: RejectedFirstPrompt | null =
    failedPrompt && isBaseDraftPayloadNonEmpty(failedPrompt.payload)
      ? {
          payload: cloneDraftBasePayload(failedPrompt.payload),
          error: failedPrompt.error,
        }
      : null;
  if (!clonedStash && !clonedFailed) return;

  if (!editedDuringSend) {
    if (clonedStash) {
      const promoted: DraftPayload = {
        ...clonedStash,
        recall_stash: null,
        failed_prompt: clonedFailed,
      };
      recordDraftEdit(sessionKey, promoted, writeStore, { immediate: true });
      state.restoreMounted?.(promoted);
      return;
    }
    const kept: DraftPayload = {
      parts: [],
      images: [],
      recall_stash: null,
      failed_prompt: clonedFailed,
    };
    recordDraftEdit(sessionKey, kept, writeStore, { immediate: true });
    state.restoreMounted?.(kept, { preserveDom: true });
    return;
  }

  const existing = readCurrentDraft(sessionKey) ?? {
    parts: [],
    images: [],
    recall_stash: null,
    failed_prompt: null,
  };
  const next: DraftPayload = cloneDraftPayload(existing)!;
  if (clonedStash) {
    mergeRecoveryPayloadIntoDraft(next, clonedStash);
  }
  if (clonedFailed) {
    if (!next.failed_prompt) {
      if (!draftAlreadyContainsBase(next, clonedFailed.payload)) {
        next.failed_prompt = clonedFailed;
      }
    } else {
      mergeRecoveryPayloadIntoDraft(
        next,
        clonedFailed.payload,
        clonedFailed.error,
      );
    }
  }
  recordDraftEdit(sessionKey, next, writeStore, { immediate: true });
  state.restoreMounted?.(next, { preserveDom: true });
}

export function getDraftRevision(sessionKey: string): number {
  return stateFor(sessionKey).revision;
}

export function recordDraftSubmission(
  sessionKey: string,
  clientDraftId: string,
): number {
  const state = stateFor(sessionKey);
  state.submissions.set(clientDraftId, state.revision);
  return state.revision;
}

export function cancelDraftSubmission(
  sessionKey: string,
  clientDraftId: string,
): void {
  const state = stateFor(sessionKey);
  state.submissions.delete(clientDraftId);
}

export function reconcileAcceptedDraft(
  sessionKey: string,
  clientDraftId: string,
  writeStore?: DraftStoreWriter,
): boolean {
  const state = stateFor(sessionKey);
  const submittedRevision = state.submissions.get(clientDraftId);
  if (submittedRevision === undefined) return false;
  state.submissions.delete(clientDraftId);
  if (state.revision !== submittedRevision) {
    return false;
  }
  if (state.mirrorTimer !== undefined) {
    clearTimeout(state.mirrorTimer);
    state.mirrorTimer = undefined;
  }
  state.pendingMirrorFlush = undefined;
  const current = readCurrentDraft(sessionKey);
  const preservedFailed = current?.failed_prompt
    ? {
        payload: cloneDraftBasePayload(current.failed_prompt.payload),
        error: current.failed_prompt.error,
      }
    : null;
  if (current?.recall_stash && isBaseDraftPayloadNonEmpty(current.recall_stash)) {
    const promoted: DraftPayload = {
      ...cloneDraftBasePayload(current.recall_stash),
      recall_stash: null,
      failed_prompt: preservedFailed,
    };
    state.revision += 1;
    promptDrafts.set(sessionKey, promoted);
    setUnsentDraftFlag(sessionKey, true);
    void enqueueDurableWrite(
      "prompt_drafts",
      sessionKey,
      promoted,
      writeStore,
    ).catch(() => {});
    state.restoreMounted?.(promoted);
    return true;
  }
  if (preservedFailed) {
    const kept: DraftPayload = {
      parts: [],
      images: [],
      recall_stash: null,
      failed_prompt: preservedFailed,
    };
    state.revision += 1;
    promptDrafts.set(sessionKey, kept);
    setUnsentDraftFlag(sessionKey, true);
    void enqueueDurableWrite(
      "prompt_drafts",
      sessionKey,
      kept,
      writeStore,
    ).catch(() => {});
    state.restoreMounted?.(kept);
    return true;
  }
  promptDrafts.delete(sessionKey);
  setUnsentDraftFlag(sessionKey, false);
  void enqueueDurableWrite("prompt_drafts", sessionKey, null, writeStore).catch(
    () => {},
  );
  state.clearMounted?.();
  return true;
}

// ============================================================================
// Interview Drafts (Canonical In-Memory + Rust Durable)
// ============================================================================

export type InterviewQuestionMeta = {
  id: string;
  mode: "single_select" | "multi_select" | "text";
  options?: { id: string }[];
  allow_free_text?: boolean;
};

export type InterviewAnswer = {
  question_id: string;
  selected_option_ids: string[];
  free_text: string | null;
};

export type InterviewDraft = {
  fingerprint: string;
  index: number;
  answers: InterviewAnswer[];
  feedback: string;
};

interface InterviewPendingState {
  timer?: number;
  flush?: () => void;
}

const interviewPending = new Map<string, InterviewPendingState>();

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function interviewDraftStoreKey(
  sessionKey: string,
  requestId: string,
): string {
  return JSON.stringify([sessionKey, requestId]);
}

function normalizeInterviewKey(rawKey: string): string | null {
  if (rawKey.startsWith("[")) return rawKey;
  const split = rawKey.lastIndexOf(":");
  if (split > 0) {
    return interviewDraftStoreKey(
      rawKey.slice(0, split),
      rawKey.slice(split + 1),
    );
  }
  return null;
}

export function interviewRequestFingerprint(
  request: PendingInterrogative,
): string {
  const payload = (request.payload ?? {}) as {
    questions?: InterviewQuestionMeta[];
    clarification_options?: { label: string; key?: string; id?: string }[];
    plan_text?: string;
    title?: string;
    question?: string;
    proposed_summary?: string;
    text?: string;
  };
  const questions = Array.isArray(payload.questions)
    ? payload.questions.map((q) => ({
        id: q.id,
        mode: q.mode,
        allow_free_text: Boolean(q.allow_free_text),
        options: (q.options ?? []).map((o) => o.id),
      }))
    : [];
  const clarificationOptions = Array.isArray(payload.clarification_options)
    ? payload.clarification_options.map((o) => o.id ?? o.key ?? o.label)
    : [];
  const prompt =
    questions.length > 0
      ? ""
      : payload.plan_text ||
        payload.proposed_summary ||
        payload.question ||
        request.question ||
        payload.text ||
        "";
  return JSON.stringify({
    kind: request.kind,
    questions,
    clarification_options: clarificationOptions,
    prompt,
  });
}

export function createEmptyInterviewDraft(
  request: PendingInterrogative,
): InterviewDraft {
  const payload = (request.payload ?? {}) as {
    questions?: InterviewQuestionMeta[];
  };
  const list = Array.isArray(payload.questions) ? payload.questions : [];
  return {
    fingerprint: interviewRequestFingerprint(request),
    index: 0,
    answers: list.map<InterviewAnswer>((q) => ({
      question_id: q.id,
      selected_option_ids: [],
      free_text: null,
    })),
    feedback: "",
  };
}

export function restoreInterviewDraft(
  raw: unknown,
  request: PendingInterrogative,
): InterviewDraft {
  const empty = createEmptyInterviewDraft(request);
  if (!isPlainObject(raw)) return empty;
  const fingerprint = empty.fingerprint;
  if (raw.fingerprint !== fingerprint) return empty;

  const payload = (request.payload ?? {}) as {
    questions?: InterviewQuestionMeta[];
  };
  const list = Array.isArray(payload.questions) ? payload.questions : [];

  const rawIndex = raw.index;
  const index =
    typeof rawIndex === "number" &&
    Number.isInteger(rawIndex) &&
    rawIndex >= 0 &&
    rawIndex <= list.length
      ? rawIndex
      : 0;

  const rawAnswers = Array.isArray(raw.answers) ? raw.answers : [];
  if (list.length > 0 && rawAnswers.length !== list.length) {
    return empty;
  }
  const answers: InterviewAnswer[] = [];
  for (let idx = 0; idx < list.length; idx += 1) {
    const q = list[idx];
    const candidate = rawAnswers[idx];
    if (!isPlainObject(candidate) || candidate.question_id !== q.id) {
      return empty;
    }
    const validOptionIds = new Set((q.options ?? []).map((o) => o.id));
    const rawSelected = Array.isArray(candidate.selected_option_ids)
      ? candidate.selected_option_ids
      : [];
    const filteredSelected: string[] = [];
    for (const optId of rawSelected) {
      if (
        typeof optId === "string" &&
        validOptionIds.has(optId) &&
        !filteredSelected.includes(optId)
      ) {
        filteredSelected.push(optId);
      }
    }
    const selected_option_ids =
      q.mode === "text"
        ? []
        : q.mode === "single_select"
          ? filteredSelected.slice(0, 1)
          : filteredSelected;
    const allowsFreeText = q.mode === "text" || Boolean(q.allow_free_text);
    const free_text =
      allowsFreeText && typeof candidate.free_text === "string"
        ? candidate.free_text
        : null;
    answers.push({
      question_id: q.id,
      selected_option_ids,
      free_text,
    });
  }

  const feedback = typeof raw.feedback === "string" ? raw.feedback : "";

  return {
    fingerprint,
    index,
    answers,
    feedback,
  };
}

export function getInterviewDraft(
  sessionKey: string,
  request: PendingInterrogative,
): InterviewDraft {
  const storeKey = interviewDraftStoreKey(sessionKey, request.id);
  const raw = interviewDrafts.get(storeKey) ?? null;
  return restoreInterviewDraft(raw, request);
}

export function recordInterviewDraftEdit(
  sessionKey: string,
  requestId: string,
  value: InterviewDraft,
  opts?: { immediate?: boolean },
): void {
  const storeKey = interviewDraftStoreKey(sessionKey, requestId);
  const snapshot: InterviewDraft = {
    fingerprint: value.fingerprint,
    index: value.index,
    answers: value.answers.map((a) => ({
      question_id: a.question_id,
      selected_option_ids: [...a.selected_option_ids],
      free_text: a.free_text,
    })),
    feedback: value.feedback,
  };
  interviewDrafts.set(storeKey, snapshot);
  clearFailureForQueueKey(writeQueueKey("interview_drafts", storeKey));

  const pending = interviewPending.get(storeKey) ?? {};
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
  const flush = () => {
    pending.timer = undefined;
    pending.flush = undefined;
    interviewPending.delete(storeKey);
    void enqueueDurableWrite("interview_drafts", storeKey, snapshot).catch(
      () => {},
    );
  };
  if (opts?.immediate) {
    flush();
  } else {
    pending.flush = flush;
    pending.timer = window.setTimeout(flush, 180);
    interviewPending.set(storeKey, pending);
  }
}

export function clearInterviewDraft(
  sessionKey: string,
  requestId: string,
): void {
  const storeKey = interviewDraftStoreKey(sessionKey, requestId);
  const pending = interviewPending.get(storeKey);
  if (pending?.timer !== undefined) {
    clearTimeout(pending.timer);
  }
  interviewPending.delete(storeKey);
  interviewDrafts.delete(storeKey);
  void enqueueDurableWrite("interview_drafts", storeKey, null).catch(() => {});
}

// ============================================================================
// Point-and-Refer / Diff Comment Drafts (Canonical In-Memory + Rust Durable)
// ============================================================================

const commentDraftSessionListeners = new Set<(sessionKey: string) => void>();

export function onCommentDraftSessionChange(
  listener: (sessionKey: string) => void,
): () => void {
  commentDraftSessionListeners.add(listener);
  return () => {
    commentDraftSessionListeners.delete(listener);
  };
}

export function trayCommentDraftKey(sessionKey: string, uid: string): string {
  return `tray:${sessionKey}:${uid}`;
}

function fingerprintSelectionText(text: string | undefined): string {
  const normalized = text ?? "";
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${normalized.length}:${(hash >>> 0).toString(16)}`;
}

export function buildPointCommentDraftKey(
  sessionKey: string,
  r: NewReferenceInput,
): string {
  const base: Array<string | number | null> = [
    sessionKey,
    r.source,
    r.pane,
    r.anchor ?? "",
    r.title,
    fingerprintSelectionText(r.text),
  ];
  if (r.source === "terminal") {
    base.push(
      r.terminal.terminalId ?? "",
      r.terminal.cwd ?? "",
      r.terminal.label ?? "",
    );
  } else if (r.source === "diff") {
    base.push(
      r.diff.workspace ?? "",
      r.diff.revLabel ?? "",
      r.diff.filePath ?? "",
      r.diff.side,
      r.diff.startLine ?? null,
      r.diff.endLine ?? null,
    );
  } else {
    base.push(
      r.turn ?? "",
      r.subpath ? r.subpath.join(".") : "",
      r.selector ?? "",
      r.inActivity ? 1 : 0,
    );
  }
  return "point:" + JSON.stringify(base);
}

export function extractCommentDraftSessionKey(key: string): string | null {
  if (key.startsWith("diff:") || key.startsWith("point:")) {
    const jsonPart = key.slice(key.indexOf(":") + 1);
    try {
      const parsed = JSON.parse(jsonPart);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) {
        return parsed[0];
      }
    } catch {
      return null;
    }
    return null;
  }
  if (key.startsWith("tray:")) {
    const rest = key.slice("tray:".length);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon > 0) {
      return rest.slice(0, lastColon);
    }
  }
  return null;
}

export function hasSessionCommentDrafts(sessionKey: string): boolean {
  if (!sessionKey) return false;
  for (const [key, val] of commentDrafts.entries()) {
    if (val && extractCommentDraftSessionKey(key) === sessionKey) {
      return true;
    }
  }
  return false;
}

export function getCommentDraft(key: string): string {
  return commentDrafts.get(key) ?? "";
}

export function recordCommentDraftEdit(
  key: string,
  value: string,
  opts?: { immediate?: boolean },
): void {
  if (!key) return;
  if (value === "") {
    clearCommentDraft(key);
    return;
  }
  pendingCommentClears.delete(key);
  commentDrafts.set(key, value);
  clearFailureForQueueKey(writeQueueKey("comment_drafts", key));
  const sessionKey = extractCommentDraftSessionKey(key);
  if (sessionKey) {
    for (const listener of commentDraftSessionListeners) {
      listener(sessionKey);
    }
  }

  const pending = commentPending.get(key) ?? {};
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
  const flush = () => {
    pending.timer = undefined;
    pending.flush = undefined;
    commentPending.delete(key);
    void enqueueDurableWrite("comment_drafts", key, { text: value }).catch(
      () => {},
    );
  };
  if (opts?.immediate) {
    flush();
  } else {
    pending.flush = flush;
    pending.timer = window.setTimeout(flush, 200);
    commentPending.set(key, pending);
  }
}

// Point and tray clear before committing a reference, diff clears after.
// Pair both orders within the synchronous UI action, including during interviews.
const referenceWrites = new Map<string, number>();
onReferenceEdit((session, uid, item) => untrack(() => {
  const draft = readCurrentDraft(session) ?? { parts: [], images: [] };
  const index = draft.parts.findIndex(
    (part) => typeof part !== "string" && !isPasteBlock(part) && part.uid === uid,
  );
  if (index >= 0) draft.parts.splice(index, 1, ...(item ? [item] : []));
  else if (item) draft.parts.push(item);
  recordDraftEdit(session, draft, undefined, { immediate: true });
  const seq = getLatestDraftWriteSeq("prompt_drafts", session);
  referenceWrites.set(session, seq);
  queueMicrotask(() => {
    if (referenceWrites.get(session) === seq) referenceWrites.delete(session);
  });
}));

const pendingCommentClears = new Map<string, symbol>();
export function clearCommentDraft(key: string): void {
  const session = extractCommentDraftSessionKey(key);
  if (!session || !canonicalWriter || !commentDrafts.has(key)) {
    deleteCommentDraft(key);
    return;
  }
  const token = Symbol();
  pendingCommentClears.set(key, token);
  const prior = referenceWrites.get(session);
  queueMicrotask(() => {
    if (pendingCommentClears.get(key) !== token) return;
    const seq = referenceWrites.get(session) ?? prior;
    const finish = () => {
      if (pendingCommentClears.get(key) === token) deleteCommentDraft(key);
    };
    if (!seq || getConfirmedDraftWriteSeq("prompt_drafts", session) >= seq) {
      finish();
      return;
    }
    const pending = commentPending.get(key);
    if (pending?.timer !== undefined) clearTimeout(pending.timer);
    pending?.flush?.();
    onNextDraftWriteSuccess("prompt_drafts", session, finish, seq);
  });
}

function deleteCommentDraft(key: string): void {
  pendingCommentClears.delete(key);
  if (!key) return;
  const pending = commentPending.get(key);
  if (pending?.timer !== undefined) {
    clearTimeout(pending.timer);
  }
  commentPending.delete(key);
  const hadDraft = commentDrafts.delete(key);
  if (hadDraft || pending) {
    void enqueueDurableWrite("comment_drafts", key, null).catch(() => {});
  }
}

function waitForDraftWrite(
  namespace: DraftNamespace,
  key: string,
  seq: number,
): Promise<void> {
  if (
    !canonicalWriter ||
    !seq ||
    getConfirmedDraftWriteSeq(namespace, key) >= seq
  ) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    onNextDraftWriteSuccess(namespace, key, resolve, seq);
  });
}

function findSourceReferenceForTray(
  source: string,
  uid: string,
): ReferenceItem | undefined {
  const fromStore = getReferenceByUid(source, uid);
  if (fromStore) return fromStore;
  const sourceDraft = readCurrentDraft(source) ?? getPromptDraft(source);
  if (!sourceDraft) return undefined;
  for (const part of sourceDraft.parts) {
    if (typeof part !== "string" && !isPasteBlock(part) && part.uid === uid) {
      return part;
    }
  }
  return undefined;
}

// A failed copy stays pending until a retry or a superseding edit succeeds.
export async function migrateSessionCommentDrafts(
  source: string,
  destination: string,
): Promise<void> {
  if (!source || !destination || source === destination) return;
  const copies: Promise<void>[] = [];
  for (const [key, text] of commentDrafts) {
    if (extractCommentDraftSessionKey(key) !== source) continue;
    let target: string;
    let migratedRefSeq: number | undefined;
    if (key.startsWith("tray:")) {
      const uid = key.slice(key.lastIndexOf(":") + 1);
      target = trayCommentDraftKey(destination, uid);
      if (uid && !getReferenceByUid(destination, uid)) {
        const sourceRef = findSourceReferenceForTray(source, uid);
        if (sourceRef) {
          upsertSessionReference(destination, sourceRef);
          migratedRefSeq = getLatestDraftWriteSeq("prompt_drafts", destination);
        }
      }
    } else {
      const prefix = key.slice(0, key.indexOf(":") + 1);
      const parts = JSON.parse(key.slice(prefix.length));
      parts[0] = destination;
      target = prefix + JSON.stringify(parts);
    }

    // Keep the latest debounced text recoverable under the old descriptor.
    const pending = commentPending.get(key);
    if (pending?.timer !== undefined) clearTimeout(pending.timer);
    pending?.flush?.();
    recordCommentDraftEdit(target, text, { immediate: true });
    if (!canonicalWriter) {
      clearCommentDraft(key);
      continue;
    }
    const seq = getLatestDraftWriteSeq("comment_drafts", target);
    const waits: Promise<void>[] = [
      waitForDraftWrite("comment_drafts", target, seq),
    ];
    if (migratedRefSeq !== undefined) {
      waits.push(waitForDraftWrite("prompt_drafts", destination, migratedRefSeq));
    }
    copies.push(
      Promise.all(waits).then(() => {
        clearCommentDraft(key);
      }),
    );
  }
  await Promise.all(copies);
}

function clearSessionTrayCommentDrafts(sessionKey: string): void {
  if (!sessionKey) return;
  const prefix = `tray:${sessionKey}:`;
  const keysToClear = new Set<string>();
  for (const key of commentDrafts.keys()) {
    if (key.startsWith(prefix)) keysToClear.add(key);
  }
  for (const key of commentPending.keys()) {
    if (key.startsWith(prefix)) keysToClear.add(key);
  }
  for (const key of keysToClear) {
    deleteCommentDraft(key);
  }
}

onReferencesRemoved((sessionKey, uids) => {
  if (uids === null) {
    clearSessionTrayCommentDrafts(sessionKey);
    return;
  }
  for (const uid of uids) {
    deleteCommentDraft(trayCommentDraftKey(sessionKey, uid));
  }
});

export function flushPendingDraftWrites(): number {
  // Recalls dispatch immediately. Their completion promises also cover gaps between writes.
  let flushed = activeQueueRecallSessions.size;
  for (const state of registry.values()) {
    if (state.mirrorTimer !== undefined) {
      clearTimeout(state.mirrorTimer);
      state.mirrorTimer = undefined;
    }
    if (state.pendingMirrorFlush) {
      const flush = state.pendingMirrorFlush;
      state.pendingMirrorFlush = undefined;
      flush();
      flushed += 1;
    }
  }
  for (const [key, pending] of Array.from(interviewPending.entries())) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    if (pending.flush) {
      const flush = pending.flush;
      pending.flush = undefined;
      interviewPending.delete(key);
      flush();
      flushed += 1;
    }
  }
  for (const [key, pending] of Array.from(commentPending.entries())) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    if (pending.flush) {
      const flush = pending.flush;
      pending.flush = undefined;
      commentPending.delete(key);
      flush();
      flushed += 1;
    }
  }
  return flushed;
}

// ============================================================================
// Bootstrap Hydration & One-Time Legacy localStorage Import
// ============================================================================

function safeRemoveLocalStorageKey(key: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage removal errors.
  }
}

function safeWriteLocalStorageJson(key: string, value: unknown): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // Ignore storage write errors.
  }
}

function safeReadLocalStorageJson(key: string): unknown | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    const raw = localStorage.getItem(key);
    if (raw === null) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function listLegacyLocalStorageKeys(): string[] {
  const keys: string[] = [];
  try {
    if (typeof localStorage === "undefined") return keys;
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (
        k.startsWith(LEGACY_DRAFT_PREFIX) ||
        k === LEGACY_DRAFT_SESSIONS_KEY ||
        k.startsWith(LEGACY_QUEUED_PREFIX) ||
        k.startsWith(LEGACY_INTERVIEW_PREFIX) ||
        k.startsWith(LEGACY_REFERENCES_PREFIX)
      ) {
        keys.push(k);
      }
    }
  } catch {
    // Ignore storage iteration errors.
  }
  return keys;
}

function mergeLegacyInterviewDraft(
  rustObj: Record<string, unknown>,
  legacyObj: Record<string, unknown>,
): { merged: Record<string, unknown>; lossless: boolean; changed: boolean } {
  if (rustObj.fingerprint !== legacyObj.fingerprint) {
    return { merged: rustObj, lossless: false, changed: false };
  }

  let lossless = true;
  let changed = false;
  const merged: Record<string, unknown> = { ...rustObj };

  const rustFeedback =
    typeof rustObj.feedback === "string" ? rustObj.feedback : "";
  const legacyFeedback =
    typeof legacyObj.feedback === "string" ? legacyObj.feedback : "";
  if (legacyFeedback.trim() && legacyFeedback !== rustFeedback) {
    if (!rustFeedback.trim()) {
      merged.feedback = legacyFeedback;
      changed = true;
    } else {
      lossless = false;
    }
  }

  const rustAnswersRaw = Array.isArray(rustObj.answers) ? rustObj.answers : [];
  const legacyAnswersRaw = Array.isArray(legacyObj.answers)
    ? legacyObj.answers
    : [];

  if (legacyAnswersRaw.length > 0) {
    const mergedAnswers = rustAnswersRaw.map((a) =>
      isPlainObject(a)
        ? {
            ...a,
            selected_option_ids: Array.isArray(a.selected_option_ids)
              ? [...a.selected_option_ids]
              : [],
          }
        : a,
    );
    const byId = new Map<string, Record<string, unknown>>();
    for (const a of mergedAnswers) {
      if (isPlainObject(a) && typeof a.question_id === "string") {
        byId.set(a.question_id, a);
      }
    }

    for (const rawLegacyAns of legacyAnswersRaw) {
      if (
        !isPlainObject(rawLegacyAns) ||
        typeof rawLegacyAns.question_id !== "string"
      ) {
        lossless = false;
        continue;
      }
      const legacySelected = Array.isArray(rawLegacyAns.selected_option_ids)
        ? rawLegacyAns.selected_option_ids.filter(
            (x): x is string => typeof x === "string",
          )
        : [];
      const legacyFreeText =
        typeof rawLegacyAns.free_text === "string"
          ? rawLegacyAns.free_text
          : null;
      const legacyHasContent =
        legacySelected.length > 0 ||
        Boolean(legacyFreeText && legacyFreeText.trim().length > 0);
      if (!legacyHasContent) continue;

      const target = byId.get(rawLegacyAns.question_id);
      if (!target) {
        lossless = false;
        continue;
      }

      const rustSelected = Array.isArray(target.selected_option_ids)
        ? target.selected_option_ids.filter(
            (x): x is string => typeof x === "string",
          )
        : [];
      const rustFreeText =
        typeof target.free_text === "string" ? target.free_text : null;

      if (
        legacySelected.length > 0 &&
        JSON.stringify(rustSelected) !== JSON.stringify(legacySelected)
      ) {
        if (rustSelected.length === 0) {
          target.selected_option_ids = [...legacySelected];
          changed = true;
        } else {
          lossless = false;
        }
      }

      if (
        legacyFreeText &&
        legacyFreeText.trim().length > 0 &&
        legacyFreeText !== rustFreeText
      ) {
        if (!rustFreeText || !rustFreeText.trim()) {
          target.free_text = legacyFreeText;
          changed = true;
        } else {
          lossless = false;
        }
      }
    }

    if (changed) {
      merged.answers = mergedAnswers;
    }
  }

  return { merged, lossless, changed };
}

export function hydrateDraftRegistry(
  store: ClientStoreSnapshot | undefined,
  writer: DraftNamespaceWriter,
): Promise<void>[] {
  // Clear prior state & pending timers before hydrating from authoritative Rust snapshot.
  for (const state of registry.values()) {
    if (state.mirrorTimer !== undefined) {
      clearTimeout(state.mirrorTimer);
      state.mirrorTimer = undefined;
    }
    state.pendingMirrorFlush = undefined;
  }
  for (const pending of interviewPending.values()) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
  }
  interviewPending.clear();
  for (const pending of commentPending.values()) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
  }
  commentPending.clear();
  promptDrafts.clear();
  queuedPayloads.clear();
  recallRecoveryPayloads.clear();
  interviewDrafts.clear();
  pendingCommentClears.clear();
  referenceWrites.clear();
  commentDrafts.clear();
  storedDraftSessions = [];
  confirmedWriteSeq.clear();
  pendingLegacyCleanupKeys.clear();
  postWriteSuccessCallbacks.clear();
  setDraftWriteFailureMap({});
  canonicalWriter = writer;

  const withdrawals = new Map<string, Record<string, unknown>>();
  const pendingRecallRecoveries = new Map<string, DraftBasePayload>();

  // 1. Hydrate from authoritative Rust ClientStoreSnapshot.
  if (store) {
    for (const [key, value] of Object.entries(store.prompt_drafts ?? {})) {
      if (key === DRAFT_SESSIONS_STORE_KEY) {
        if (Array.isArray(value)) {
          storedDraftSessions = value
            .map((d) => normalizeStoredDraftSession(d))
            .filter((d): d is StoredDraftSession => d !== null);
        }
        continue;
      }
      if (key.startsWith(QUEUED_PAYLOADS_STORE_PREFIX)) {
        const sessionKey = key.slice(QUEUED_PAYLOADS_STORE_PREFIX.length);
        if (isPlainObject(value)) {
          queuedPayloads.set(sessionKey, { ...(value as StoredQueuedMap) });
        }
        continue;
      }
      if (key.startsWith(WITHDRAWAL_PREFIX)) {
        if (isPlainObject(value)) withdrawals.set(key, value);
        continue;
      }
      if (key.startsWith(RECALL_RECOVERY_STORE_PREFIX)) {
        const sessionKey = key.slice(RECALL_RECOVERY_STORE_PREFIX.length);
        const normalizedRecovery = normalizeDraftBasePayload(value);
        if (
          sessionKey &&
          normalizedRecovery &&
          isBaseDraftPayloadNonEmpty(normalizedRecovery)
        ) {
          pendingRecallRecoveries.set(sessionKey, normalizedRecovery);
        }
        continue;
      }
      const normalized = normalizeDraftPayload(value);
      if (normalized && isDraftPayloadNonEmpty(normalized)) {
        promptDrafts.set(key, normalized);
        const refs = extractDraftReferenceItems(normalized);
        if (refs.length > 0) {
          syncSessionReferencesFromDraft(key, refs);
        }
      }
    }

    for (const [rawKey, value] of Object.entries(
      store.interview_drafts ?? {},
    )) {
      const normalizedKey = normalizeInterviewKey(rawKey);
      if (normalizedKey && isPlainObject(value)) {
        interviewDrafts.set(normalizedKey, value);
      }
    }

    for (const [key, value] of Object.entries(store.comment_drafts ?? {})) {
      if (!key) continue;
      if (typeof value === "string" && value) {
        commentDrafts.set(key, value);
      } else if (
        isPlainObject(value) &&
        typeof value.text === "string" &&
        value.text
      ) {
        commentDrafts.set(key, value.text);
      }
    }
  }

  // 1b. Reconcile any interrupted multi-item queue recall recovery payloads
  //     after all session drafts have been hydrated. Clear each recovery entry
  //     only after the restored draft write succeeds.
  const importPromises: Promise<void>[] = [];
  for (const [sessionKey, recovered] of pendingRecallRecoveries.entries()) {
    // Every new recall installs a fresh clone, even for identical content.
    const generation = cloneDraftBasePayload(recovered);
    recallRecoveryPayloads.set(sessionKey, generation);
    const clearIfCurrent = () => {
      if (recallRecoveryPayloads.get(sessionKey) === generation) {
        return clearRecallRecoveryPayload(sessionKey);
      }
    };
    const existing = promptDrafts.get(sessionKey);
    if (!existing || !isDraftPayloadNonEmpty(existing)) {
      const restored: DraftPayload = {
        ...cloneDraftBasePayload(recovered),
        recall_stash: null,
        failed_prompt: null,
      };
      promptDrafts.set(sessionKey, restored);
      const refs = extractDraftReferenceItems(restored);
      if (refs.length > 0) {
        syncSessionReferencesFromDraft(sessionKey, refs);
      }
      const p = enqueueDurableWrite("prompt_drafts", sessionKey, restored)
        .then(clearIfCurrent)
        .catch(() => {});
      importPromises.push(p);
    } else if (draftAlreadyContainsBase(existing, recovered)) {
      const p = clearRecallRecoveryPayload(sessionKey).catch(() => {});
      importPromises.push(p);
    } else {
      const merged = cloneDraftPayload(existing)!;
      mergePayloadIntoDraft(
        merged,
        recovered,
        "Recovered interrupted queue recall",
      );
      promptDrafts.set(sessionKey, merged);
      const refs = extractDraftReferenceItems(merged);
      if (refs.length > 0) {
        syncSessionReferencesFromDraft(sessionKey, refs);
      }
      const p = enqueueDurableWrite("prompt_drafts", sessionKey, merged)
        .then(clearIfCurrent)
        .catch(() => {});
      importPromises.push(p);
    }
  }

  // Only the target could have left the queue. Keep uncertain content behind
  // an explicit restore action, separate from confirmed incremental recovery.
  for (const [key, transaction] of withdrawals) {
    const { session, target, items } = transaction;
    if (typeof session !== "string" || typeof target !== "string" || !Array.isArray(items)) continue;
    const item = items.find((entry) => entry?.id === target);
    if (!item) continue;
    const original = normalizeDraftPayload(transaction.original);
    const current = promptDrafts.get(session);
    const draft = current && original
      ? mergeDifferingLegacyDraft(current, original)
      : cloneDraftPayload(current ?? original) ?? { parts: [], images: [] };
    const cached = normalizeDraftBasePayload(item.payload);
    const uncertain = cached ?? { parts: [item.preview || "Queued attachment unavailable"], images: [] };
    if (!draftAlreadyContainsBase(draft, uncertain)) {
      appendIntoFailedPrompt(draft, uncertain, cached
        ? "Withdrawal unconfirmed. Check the queue before sending."
        : "Withdrawal unconfirmed. Only a preview was saved. Check the queue.");
    }
    promptDrafts.set(session, draft);
    syncSessionReferencesFromDraft(session, extractDraftReferenceItems(draft));
    importPromises.push(enqueueDurableWrite("prompt_drafts", session, draft)
      .then(() => enqueueDurableWrite("prompt_drafts", key, null))
      .catch(() => {}));
  }

  // 2. One-time import of any legacy browser-only localStorage drafts.
  //    Delete legacy localStorage keys ONLY after the Rust write succeeds.
  const legacyKeys = listLegacyLocalStorageKeys();

  for (const rawKey of legacyKeys) {
    if (rawKey.startsWith(LEGACY_DRAFT_PREFIX)) {
      const sessionKey = rawKey.slice(LEGACY_DRAFT_PREFIX.length);
      if (
        !sessionKey ||
        sessionKey === DRAFT_SESSIONS_STORE_KEY ||
        sessionKey.startsWith(QUEUED_PAYLOADS_STORE_PREFIX) ||
        sessionKey.startsWith(RECALL_RECOVERY_STORE_PREFIX)
      ) {
        safeRemoveLocalStorageKey(rawKey);
        continue;
      }
      const parsed = safeReadLocalStorageJson(rawKey);
      const legacyDraft = normalizeDraftPayload(parsed);
      if (!legacyDraft || !isDraftPayloadNonEmpty(legacyDraft)) {
        safeRemoveLocalStorageKey(rawKey);
        continue;
      }
      const existingRust = promptDrafts.get(sessionKey);
      if (!existingRust || !isDraftPayloadNonEmpty(existingRust)) {
        promptDrafts.set(sessionKey, legacyDraft);
        const refs = extractDraftReferenceItems(legacyDraft);
        if (refs.length > 0) {
          syncSessionReferencesFromDraft(sessionKey, refs);
        }
        const p = enqueueDurableWrite(
          "prompt_drafts",
          sessionKey,
          legacyDraft,
          undefined,
          rawKey,
        ).catch(() => {
          // Keep legacy localStorage key intact until a retry or superseding save succeeds.
        });
        importPromises.push(p);
      } else if (payloadEquals(existingRust, legacyDraft)) {
        safeRemoveLocalStorageKey(rawKey);
      } else {
        const merged = mergeDifferingLegacyDraft(existingRust, legacyDraft);
        promptDrafts.set(sessionKey, merged);
        const refs = extractDraftReferenceItems(merged);
        if (refs.length > 0) {
          syncSessionReferencesFromDraft(sessionKey, refs);
        }
        const p = enqueueDurableWrite(
          "prompt_drafts",
          sessionKey,
          merged,
          undefined,
          rawKey,
        ).catch(() => {
          // Keep legacy localStorage key intact until a retry or superseding save succeeds.
        });
        importPromises.push(p);
      }
      continue;
    }

    if (rawKey === LEGACY_DRAFT_SESSIONS_KEY) {
      const parsed = safeReadLocalStorageJson(rawKey);
      const legacyList = Array.isArray(parsed)
        ? parsed
            .map((d) => normalizeStoredDraftSession(d))
            .filter((d): d is StoredDraftSession => d !== null)
        : [];
      if (legacyList.length === 0) {
        safeRemoveLocalStorageKey(rawKey);
        continue;
      }
      const byId = new Map(storedDraftSessions.map((d) => [d.id, d]));
      let added = false;
      const conflictingEntries: StoredDraftSession[] = [];
      for (const item of legacyList) {
        const existing = byId.get(item.id);
        if (!existing) {
          const copy = { ...item };
          storedDraftSessions.push(copy);
          byId.set(item.id, copy);
          added = true;
        } else if (!storedDraftSessionEquals(existing, item)) {
          conflictingEntries.push({ ...item });
        }
      }
      if (!added) {
        if (conflictingEntries.length === 0) {
          safeRemoveLocalStorageKey(rawKey);
        } else if (conflictingEntries.length < legacyList.length) {
          safeWriteLocalStorageJson(rawKey, conflictingEntries);
        }
      } else {
        const snapshot = storedDraftSessions.map((d) => ({ ...d }));
        const p = enqueueDurableWrite(
          "prompt_drafts",
          DRAFT_SESSIONS_STORE_KEY,
          snapshot,
          undefined,
          conflictingEntries.length > 0
            ? { storageKey: rawKey, rewriteValue: conflictingEntries }
            : rawKey,
        ).catch(() => {});
        importPromises.push(p);
      }
      continue;
    }

    if (rawKey.startsWith(LEGACY_QUEUED_PREFIX)) {
      const sessionKey = rawKey.slice(LEGACY_QUEUED_PREFIX.length);
      const parsed = safeReadLocalStorageJson(rawKey);
      if (!sessionKey || !isPlainObject(parsed)) {
        safeRemoveLocalStorageKey(rawKey);
        continue;
      }
      const existing = readQueuedMap(sessionKey);
      let added = false;
      const conflictingEntries: StoredQueuedMap = {};
      let validLegacyCount = 0;
      let conflictCount = 0;
      for (const [itemId, entry] of Object.entries(
        parsed as StoredQueuedMap,
      )) {
        if (!entry || !isPlainObject(entry)) continue;
        const normPayload = normalizeDraftBasePayload(entry.payload);
        if (!normPayload) continue;
        validLegacyCount += 1;
        const existingEntry = existing[itemId];
        if (!existingEntry) {
          existing[itemId] = {
            payload: normPayload,
            seen_in_queue: Boolean(entry.seen_in_queue),
            saved_at_ms:
              typeof entry.saved_at_ms === "number"
                ? entry.saved_at_ms
                : Date.now(),
          };
          added = true;
        } else if (!basePayloadEquals(existingEntry.payload, normPayload)) {
          conflictingEntries[itemId] = {
            payload: normPayload,
            seen_in_queue: Boolean(entry.seen_in_queue),
            saved_at_ms:
              typeof entry.saved_at_ms === "number"
                ? entry.saved_at_ms
                : Date.now(),
          };
          conflictCount += 1;
        }
      }
      if (!added) {
        if (conflictCount === 0) {
          safeRemoveLocalStorageKey(rawKey);
        } else if (
          conflictCount < validLegacyCount ||
          conflictCount < Object.keys(parsed).length
        ) {
          safeWriteLocalStorageJson(rawKey, conflictingEntries);
        }
      } else {
        queuedPayloads.set(sessionKey, existing);
        const queuedStoreKey = QUEUED_PAYLOADS_STORE_PREFIX + sessionKey;
        const p = enqueueDurableWrite(
          "prompt_drafts",
          queuedStoreKey,
          existing,
          undefined,
          conflictCount > 0
            ? { storageKey: rawKey, rewriteValue: conflictingEntries }
            : rawKey,
        ).catch(() => {});
        importPromises.push(p);
      }
      continue;
    }

    if (rawKey.startsWith(LEGACY_INTERVIEW_PREFIX)) {
      const suffix = rawKey.slice(LEGACY_INTERVIEW_PREFIX.length);
      const normalizedKey = normalizeInterviewKey(suffix);
      const parsed = safeReadLocalStorageJson(rawKey);
      if (!normalizedKey || !isPlainObject(parsed)) {
        safeRemoveLocalStorageKey(rawKey);
        continue;
      }
      const existing = interviewDrafts.get(normalizedKey);
      if (!existing) {
        interviewDrafts.set(normalizedKey, parsed);
        const p = enqueueDurableWrite(
          "interview_drafts",
          normalizedKey,
          parsed,
          undefined,
          rawKey,
        ).catch(() => {});
        importPromises.push(p);
      } else if (JSON.stringify(existing) === JSON.stringify(parsed)) {
        safeRemoveLocalStorageKey(rawKey);
      } else {
        const rustObj = existing as Record<string, unknown>;
        const { merged, lossless, changed } = mergeLegacyInterviewDraft(
          rustObj,
          parsed,
        );
        if (lossless) {
          if (changed) {
            interviewDrafts.set(normalizedKey, merged);
            const p = enqueueDurableWrite(
              "interview_drafts",
              normalizedKey,
              merged,
              undefined,
              rawKey,
            ).catch(() => {});
            importPromises.push(p);
          } else {
            safeRemoveLocalStorageKey(rawKey);
          }
        } else {
          // Conflict cannot be losslessly merged (differing answers, feedback, or fingerprint);
          // retain the legacy localStorage key intact so nothing is dropped.
          if (changed) {
            interviewDrafts.set(normalizedKey, merged);
            const p = enqueueDurableWrite(
              "interview_drafts",
              normalizedKey,
              merged,
            ).catch(() => {});
            importPromises.push(p);
          }
        }
      }
      continue;
    }

    if (rawKey.startsWith(LEGACY_REFERENCES_PREFIX)) {
      const sessionKey = rawKey.slice(LEGACY_REFERENCES_PREFIX.length);
      const parsed = safeReadLocalStorageJson(rawKey);
      if (!sessionKey || !Array.isArray(parsed) || parsed.length === 0) {
        safeRemoveLocalStorageKey(rawKey);
        continue;
      }
      const existingDraft =
        promptDrafts.get(sessionKey) ??
        ({ parts: [], images: [], recall_stash: null, failed_prompt: null } as DraftPayload);
      const existingUids = new Set(
        extractDraftReferenceItems(existingDraft).map((r) => r.uid),
      );
      const missingRefs = parsed.filter(
        (r): r is ReferenceItem =>
          isPlainObject(r) &&
          typeof r.uid === "string" &&
          r.uid.length > 0 &&
          typeof r.title === "string" &&
          !existingUids.has(r.uid),
      );
      if (missingRefs.length === 0) {
        safeRemoveLocalStorageKey(rawKey);
      } else {
        const nextDraft = cloneDraftPayload(existingDraft)!;
        nextDraft.parts.push(...missingRefs);
        promptDrafts.set(sessionKey, nextDraft);
        syncSessionReferencesFromDraft(sessionKey, extractDraftReferenceItems(nextDraft));
        const p = enqueueDurableWrite(
          "prompt_drafts",
          sessionKey,
          nextDraft,
          undefined,
          rawKey,
        ).catch(() => {});
        importPromises.push(p);
      }
    }
  }

  recomputeUnsentDraftFlags();
  return importPromises;
}

export function resetDraftRegistryForTest(): void {
  for (const state of registry.values()) {
    if (state.mirrorTimer !== undefined) {
      clearTimeout(state.mirrorTimer);
    }
  }
  registry.clear();
  for (const pending of interviewPending.values()) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
  }
  interviewPending.clear();
  for (const pending of commentPending.values()) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
  }
  commentPending.clear();
  promptDrafts.clear();
  queuedPayloads.clear();
  recallRecoveryPayloads.clear();
  interviewDrafts.clear();
  pendingCommentClears.clear();
  referenceWrites.clear();
  commentDrafts.clear();
  storedDraftSessions = [];
  latestWriteSeq.clear();
  confirmedWriteSeq.clear();
  latestWriteOpId.clear();
  confirmedWriteOpId.clear();
  writeTails.clear();
  inDurableDispatch.clear();
  pendingLegacyCleanupKeys.clear();
  postWriteSuccessCallbacks.clear();
  recallProtectionClaims.clear();
  ambiguousRecallProtectionTokens.clear();
  recallAmbiguityTick = 0;
  activeQueueWithdrawals.clear();
  nextQueueWithdrawalTxSeq = 0;
  activeQueueRecallSessions.clear();
  pendingRecallCleanups.clear();
  nextWriteSeq = 0;
  nextWriteOpId = 0;
  canonicalWriter = null;
  setUnsentDraftMap({});
  setDraftWriteFailureMap({});
  setRecallProtectedQueueMap({});
  setRecallingQueueSessions({});
  resetAllReferences();
}
