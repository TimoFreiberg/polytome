import { persist } from "./model";
import type { Reference } from "./point";

export type DraftImage = { media_type: string; data_base64: string };
export type DraftPayload = { parts: (string | Reference)[]; images: DraftImage[] };
export type DraftStoreWriter = (
  key: string,
  value: DraftPayload | null,
) => Promise<void>;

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
  const ok = persist("draft:" + sessionKey, value);
  clearTimeout(state.mirrorTimer);
  state.mirrorTimer = window.setTimeout(() => {
    state.mirrorTimer = undefined;
    const empty =
      (!value.parts.length ||
        value.parts.every((p) => typeof p === "string" && p === "")) &&
      !value.images.length;
    void writeStore(sessionKey, empty ? null : value).catch(() => {});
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
  persist("draft:" + sessionKey, { parts: [], images: [] });
  if (writeStore) {
    void writeStore(sessionKey, null).catch(() => {});
  }
  state.clearMounted?.();
  return true;
}
