import { createSignal } from "solid-js";
import { local, persist } from "./model";
import type { ReferenceItem } from "./references";
import type { PendingInterrogative } from "./bridge-contract";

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
    isBaseDraftPayloadNonEmpty(value.recall_stash) ||
    isBaseDraftPayloadNonEmpty(value.failed_prompt?.payload)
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

function readCurrentDraft(sessionKey: string): DraftPayload | null {
  const state = registry.get(sessionKey);
  if (state?.readMounted) {
    const live = state.readMounted();
    if (live) return live;
  }
  return local<DraftPayload | null>("draft:" + sessionKey, null);
}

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
      local<DraftPayload>("draft:" + sessionKey, {
        parts: [],
        images: [],
      });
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
  writeStore: DraftStoreWriter,
): void {
  const existing = readCurrentDraft(sessionKey);
  const hasExisting =
    hasUnsentDraft(sessionKey) || isDraftPayloadNonEmpty(existing);
  const clonedFallback = cloneDraftBasePayload(fallbackBase);
  const state = stateFor(sessionKey);
  if (!hasExisting) {
    const next: DraftPayload = {
      ...clonedFallback,
      recall_stash: null,
      failed_prompt: null,
    };
    recordDraftEdit(sessionKey, next, writeStore);
    void writeStore(sessionKey, next).catch(() => {});
    if (state.restoreMounted) {
      state.restoreMounted(next, { notice: errorMsg });
    } else {
      state.pendingNotice = errorMsg;
    }
    return;
  }
  const next: DraftPayload = {
    parts: existing?.parts ? cloneDraftBasePayload(existing).parts : [],
    images: existing?.images ? cloneDraftBasePayload(existing).images : [],
    recall_stash: existing?.recall_stash
      ? cloneDraftBasePayload(existing.recall_stash)
      : null,
    failed_prompt: {
      payload: clonedFallback,
      error: errorMsg,
    },
  };
  recordDraftEdit(sessionKey, next, writeStore);
  void writeStore(sessionKey, next).catch(() => {});
  if (state.restoreMounted) {
    state.restoreMounted(next, {
      notice: errorMsg,
      preserveDom: true,
    });
  } else {
    state.pendingNotice = errorMsg;
  }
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
  writeStore: DraftStoreWriter,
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
    // User typed during a second recall while a stash already existed; keep their typed text instead of dropping it.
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
  recordDraftEdit(sessionKey, next, writeStore);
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
  writeStore: DraftStoreWriter,
  opts?: { editorToken?: symbol },
): boolean {
  const state = stateFor(sessionKey);
  if (
    opts?.editorToken !== undefined &&
    state.activeEditorToken !== opts.editorToken
  ) {
    return false;
  }
  state.revision += 1;
  const nonEmpty = isDraftPayloadNonEmpty(value);
  setUnsentDraftFlag(sessionKey, nonEmpty);
  const ok = persist("draft:" + sessionKey, value);
  clearTimeout(state.mirrorTimer);
  const flush = () => {
    state.mirrorTimer = undefined;
    state.pendingMirrorFlush = undefined;
    void writeStore(sessionKey, nonEmpty ? value : null).catch(() => {});
  };
  state.pendingMirrorFlush = flush;
  state.mirrorTimer = window.setTimeout(flush, 160);
  return ok;
}

export function flushPendingDraftWrites(): number {
  let flushed = 0;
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
  return flushed;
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
  clearTimeout(state.mirrorTimer);
  state.mirrorTimer = undefined;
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
    setUnsentDraftFlag(sessionKey, true);
    persist("draft:" + sessionKey, promoted);
    if (writeStore) {
      void writeStore(sessionKey, promoted).catch(() => {});
    }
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
    setUnsentDraftFlag(sessionKey, true);
    persist("draft:" + sessionKey, kept);
    if (writeStore) {
      void writeStore(sessionKey, kept).catch(() => {});
    }
    state.restoreMounted?.(kept);
    return true;
  }
  setUnsentDraftFlag(sessionKey, false);
  persist("draft:" + sessionKey, {
    parts: [],
    images: [],
    recall_stash: null,
    failed_prompt: null,
  });
  if (writeStore) {
    void writeStore(sessionKey, null).catch(() => {});
  }
  state.clearMounted?.();
  return true;
}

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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function interviewDraftStoreKey(
  sessionKey: string,
  requestId: string,
): string {
  return JSON.stringify([sessionKey, requestId]);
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
