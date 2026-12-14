import { createSignal } from "solid-js";
import { local, persist } from "./model";
import type { Reference } from "./point";

export type DraftImage = { media_type: string; data_base64: string };
export type PasteBlock = {
  kind: "paste";
  uid: string;
  text: string;
  lines: number;
};
export type DraftPart = string | Reference | PasteBlock;
export type DraftBasePayload = { parts: DraftPart[]; images: DraftImage[] };
export type DraftPayload = DraftBasePayload & {
  recall_stash?: DraftBasePayload | null;
};
export type DraftStoreWriter = (
  key: string,
  value: unknown | null,
) => Promise<void>;

export const QUEUED_PAYLOADS_STORE_PREFIX = "__queued__:";
const QUEUED_PAYLOADS_LOCAL_PREFIX = "queued-payloads:";

type StoredQueuedEntry = {
  payload: DraftBasePayload;
  seen_in_queue?: boolean;
  saved_at_ms: number;
};
type StoredQueuedMap = Record<string, StoredQueuedEntry>;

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

export function isPasteBlock(part: DraftPart): part is PasteBlock {
  return (
    typeof part === "object" &&
    part !== null &&
    "kind" in part &&
    part.kind === "paste"
  );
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
    isBaseDraftPayloadNonEmpty(value.recall_stash)
  );
}

function readQueuedMap(sessionKey: string): StoredQueuedMap {
  const raw = local<StoredQueuedMap | null>(
    QUEUED_PAYLOADS_LOCAL_PREFIX + sessionKey,
    null,
  );
  return raw && typeof raw === "object" ? { ...raw } : {};
}

function writeQueuedMap(
  sessionKey: string,
  map: StoredQueuedMap,
  writeStore?: DraftStoreWriter,
): void {
  const keys = Object.keys(map);
  if (keys.length === 0) {
    try {
      localStorage.removeItem("pt:" + QUEUED_PAYLOADS_LOCAL_PREFIX + sessionKey);
    } catch {
      // Ignore storage removal errors.
    }
    if (writeStore) {
      void writeStore(QUEUED_PAYLOADS_STORE_PREFIX + sessionKey, null).catch(
        () => {},
      );
    }
    return;
  }
  persist(QUEUED_PAYLOADS_LOCAL_PREFIX + sessionKey, map);
  if (writeStore) {
    void writeStore(QUEUED_PAYLOADS_STORE_PREFIX + sessionKey, map).catch(
      () => {},
    );
  }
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
  const entry = readQueuedMap(sessionKey)[queueItemId];
  return entry?.payload ? cloneDraftBasePayload(entry.payload) : null;
}

export function removeQueuedItemPayload(
  sessionKey: string,
  queueItemId: string,
  writeStore?: DraftStoreWriter,
): void {
  if (!queueItemId) return;
  const map = readQueuedMap(sessionKey);
  if (!(queueItemId in map)) return;
  delete map[queueItemId];
  writeQueuedMap(sessionKey, map, writeStore);
}

export function pruneQueuedItemPayloads(
  sessionKey: string,
  activeQueueIds: string[],
  writeStore?: DraftStoreWriter,
): void {
  const map = readQueuedMap(sessionKey);
  const keys = Object.keys(map);
  if (keys.length === 0) return;
  const activeSet = new Set(activeQueueIds);
  const now = Date.now();
  let changed = false;
  for (const id of keys) {
    const entry = map[id];
    if (activeSet.has(id)) {
      if (!entry.seen_in_queue) {
        map[id] = { ...entry, seen_in_queue: true };
        changed = true;
      }
    } else if (entry.seen_in_queue || now - (entry.saved_at_ms || 0) > 15_000) {
      delete map[id];
      changed = true;
    }
  }
  if (changed) {
    writeQueuedMap(sessionKey, map, writeStore);
  }
}

function scanInitialDraftKeys(): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  try {
    if (typeof localStorage === "undefined") return map;
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("pt:draft:")) continue;
      const sessionKey = k.slice("pt:draft:".length);
      if (
        sessionKey === "__draft_sessions__" ||
        sessionKey.startsWith(QUEUED_PAYLOADS_STORE_PREFIX)
      ) {
        continue;
      }
      const val = local<DraftPayload | null>("draft:" + sessionKey, null);
      if (isDraftPayloadNonEmpty(val)) {
        map[sessionKey] = true;
      }
    }
  } catch {
    // Ignore storage iteration errors.
  }
  return map;
}

const [unsentDraftMap, setUnsentDraftMap] = createSignal<
  Record<string, boolean>
>(scanInitialDraftKeys());

export function refreshUnsentDraftFlags(): void {
  setUnsentDraftMap(scanInitialDraftKeys());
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

interface SessionDraftState {
  revision: number;
  mirrorTimer?: number;
  submissions: Map<string, number>;
  clearMounted?: () => void;
  restoreMounted?: (value: DraftPayload) => void;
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

export function registerMountedDraftEditor(
  sessionKey: string,
  clearFn: () => void,
  restoreFn?: (value: DraftPayload) => void,
): () => void {
  const state = stateFor(sessionKey);
  state.clearMounted = clearFn;
  state.restoreMounted = restoreFn;
  return () => {
    if (state.clearMounted === clearFn) {
      state.clearMounted = undefined;
    }
    if (state.restoreMounted === restoreFn) {
      state.restoreMounted = undefined;
    }
  };
}

export function restoreDraftIfEmpty(
  sessionKey: string,
  fallback: DraftPayload,
  writeStore: DraftStoreWriter,
): boolean {
  const existing = local<DraftPayload | null>("draft:" + sessionKey, null);
  if (hasUnsentDraft(sessionKey) || isDraftPayloadNonEmpty(existing)) {
    return false;
  }
  recordDraftEdit(sessionKey, fallback, writeStore);
  stateFor(sessionKey).restoreMounted?.(fallback);
  return true;
}

export function recordDraftEdit(
  sessionKey: string,
  value: DraftPayload,
  writeStore: DraftStoreWriter,
): boolean {
  const state = stateFor(sessionKey);
  state.revision += 1;
  const nonEmpty = isDraftPayloadNonEmpty(value);
  setUnsentDraftFlag(sessionKey, nonEmpty);
  const ok = persist("draft:" + sessionKey, value);
  clearTimeout(state.mirrorTimer);
  state.mirrorTimer = window.setTimeout(() => {
    state.mirrorTimer = undefined;
    void writeStore(sessionKey, nonEmpty ? value : null).catch(() => {});
  }, 160);
  return ok;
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
  clearTimeout(state.mirrorTimer);
  state.mirrorTimer = undefined;
  const current = local<DraftPayload | null>("draft:" + sessionKey, null);
  if (current?.recall_stash && isBaseDraftPayloadNonEmpty(current.recall_stash)) {
    const promoted: DraftPayload = {
      ...cloneDraftBasePayload(current.recall_stash),
      recall_stash: null,
    };
    state.revision += 1;
    setUnsentDraftFlag(sessionKey, true);
    persist("draft:" + sessionKey, promoted);
    if (writeStore) {
      void writeStore(sessionKey, promoted).catch(() => {});
    }
    state.restoreMounted?.(promoted);
    return true;
  }
  setUnsentDraftFlag(sessionKey, false);
  persist("draft:" + sessionKey, { parts: [], images: [], recall_stash: null });
  if (writeStore) {
    void writeStore(sessionKey, null).catch(() => {});
  }
  state.clearMounted?.();
  return true;
}
