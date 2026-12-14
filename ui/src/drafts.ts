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
export type DraftPayload = { parts: DraftPart[]; images: DraftImage[] };
export type DraftStoreWriter = (
  key: string,
  value: DraftPayload | null,
) => Promise<void>;

export function isPasteBlock(part: DraftPart): part is PasteBlock {
  return (
    typeof part === "object" &&
    part !== null &&
    "kind" in part &&
    part.kind === "paste"
  );
}

export function isDraftPayloadNonEmpty(
  value: DraftPayload | null | undefined,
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

function scanInitialDraftKeys(): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  try {
    if (typeof localStorage === "undefined") return map;
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("pt:draft:")) continue;
      const sessionKey = k.slice("pt:draft:".length);
      if (sessionKey === "__draft_sessions__") continue;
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
): () => void {
  const state = stateFor(sessionKey);
  state.clearMounted = clearFn;
  return () => {
    if (state.clearMounted === clearFn) {
      state.clearMounted = undefined;
    }
  };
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
  setUnsentDraftFlag(sessionKey, false);
  persist("draft:" + sessionKey, { parts: [], images: [] });
  if (writeStore) {
    void writeStore(sessionKey, null).catch(() => {});
  }
  state.clearMounted?.();
  return true;
}
