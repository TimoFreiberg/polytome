import { mergeReadState, readFields } from "./unread";
import { batch, createMemo, createRoot, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type {
  BootstrapSnapshot,
  BridgeEvent,
  ClientStoreSnapshot,
  ConfigWatcherStatus,
  ProjectCandidateEntry,
  SessionViewSnapshot,
  SessionSummary,
  HostSummary,
  ArchivedSessionEntry,
  StorePersistenceWarning,
  StoreRecoveryWarning,
  TranscriptItem,
  UpdateStateSnapshot,
} from "./bridge-contract";
import type { ArchiveSessionResponse } from "./responses";
import { formatError } from "./formatError";
import {
  insertAttachmentRefs,
  migratePendingFileAttachments,
  releaseAttachmentSend,
  removePendingFileAttachmentsByIds,
  reserveAttachmentSend,
  setPendingFileAttachments,
  uploadPendingAttachments,
  type AttachmentSendReservation,
  type PendingFileAttachment,
} from "./fileAttachments";

export function shouldApplyUpdateState(
  current: UpdateStateSnapshot | null,
  next: UpdateStateSnapshot,
): boolean {
  if (!current) return true;
  const curRev = current.state_revision;
  const nextRev = next.state_revision;
  const hasCur =
    typeof curRev === "number" && Number.isFinite(curRev) && curRev > 0;
  const hasNext =
    typeof nextRev === "number" && Number.isFinite(nextRev) && nextRev > 0;
  if (hasCur && hasNext) {
    return nextRev > curRev;
  }
  if (hasCur && !hasNext) {
    return false;
  }
  return true;
}
import {
  PersistenceQuitError,
  type PersistenceFailureCategory,
  type PersistenceFailureItem,
} from "./quitCoordinator";
import {
  connect,
  isTransportDisconnectError,
  isRpcError,
  reconnectBridgeNow,
  setExternalOpener,
  type BridgeConnectionState,
  type Rpc,
} from "./transport";
import {
  disposeSessionTerminal,
  pruneSessionTerminals,
  reconcileTerminalsOnReconnect,
} from "./TerminalPane";
import {
  clearRecoveryWriteFailures,
  clearSessionFileBuffers,
  flushPendingRecoveryWrites,
  getPendingRecoveryDeletionPromises,
  getPendingRecoveryWritePromises,
  getRecoveryDeletionFailures,
  getRecoveryWriteFailures,
  hasPendingRecoveryMigrationFrom,
  hasSessionDirtyOrSavingBuffers,
  hydrateDirtyBuffers,
  migrateSessionBuffers,
  onRecoveryMigrationSettled,
  retryFailedRecoveryWrites,
  setRecoveryWriter,
  subscribeDirtySession,
} from "./documentBuffers";
import { applyKeyOverrides, keyOverrides, setKeySync } from "./keys";
import {
  awaitDraftPersistence,
  clearAllDraftWriteFailures,
  cloneDraftBasePayload,
  cloneDraftPayload,
  cloneRejectedFirstPrompt,
  deletePromptDraft,
  enqueueDraftStoreWrite,
  flushPendingDraftWrites,
  getAllDraftWriteFailures,
  getConfirmedDraftWriteSeq,
  getDraftRevision,
  getLatestDraftWriteSeq,
  getPendingDraftWritePromises,
  getPromptDraft,
  getRecallAmbiguityTick,
  getStoredDraftSessions,
  hasSessionCommentDrafts,
  hasUnsentDraft,
  hydrateDraftRegistry,
  isBaseDraftPayloadNonEmpty,
  isDraftPayloadNonEmpty,
  isPasteBlock,
  migrateSessionCommentDrafts,
  onCommentDraftSessionChange,
  onNextDraftWriteSuccess,
  reconcileAcceptedDraft,
  reconcileAmbiguousRecallQueueItems,
  reconcileLaunchedRecallStash,
  recordDraftEdit,
  recordRejectedFirstPrompt,
  retryAllFailedDraftWrites,
  saveStoredDraftSessions,
  type DraftBasePayload,
  type DraftImage,
  type DraftNamespace,
  type DraftPayload,
  type StoredDraftSession,
} from "./drafts";

export type DesktopNotificationEvent = {
  sessionKey: string;
  kind: "interview" | "failure" | "completed";
  title: string;
  subtitle?: string;
  body: string;
  tag: string;
  sound?: string;
  requireInteraction?: boolean;
};
import {
  hasMcpServerError,
  type ArchiveOutcome,
  type ArchiveSettledEvent,
  type Client,
  type ClientStoreNamespace,
  type DraftDestination,
  type LoadOlderHistoryStatus,
  type Pane,
  type Session,
  type SshHostInput,
  local,
  persist,
} from "./model";
type RuntimeDraftSession = StoredDraftSession & {
  launching?: boolean;
};
type ArchivedLocalDraft = {
  draft: StoredDraftSession;
  payload: DraftPayload | null;
  workbench: unknown | null;
  layout: unknown | null;
  archivedAtMs: number;
};
const MAX_ARCHIVED_LOCAL_DRAFTS = 50;

function cloneJsonValue<T>(value: T): T {
  if (value === null || value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}
let menuAccelBackendIncarnationId: string | null = null;
let menuAccelSyncEpoch = 0;
let menuAccelSyncGen = 0;
function adoptClientEpoch(
  epoch: number | undefined,
  incarnationId?: string | null,
) {
  const normalizedIncarnation =
    typeof incarnationId === "string" && incarnationId.trim().length > 0
      ? incarnationId.trim()
      : null;
  if (
    normalizedIncarnation !== null &&
    menuAccelBackendIncarnationId !== null &&
    normalizedIncarnation !== menuAccelBackendIncarnationId
  ) {
    menuAccelBackendIncarnationId = normalizedIncarnation;
    menuAccelSyncEpoch = typeof epoch === "number" ? epoch : 0;
    menuAccelSyncGen = 0;
    return;
  }
  if (normalizedIncarnation !== null) {
    menuAccelBackendIncarnationId = normalizedIncarnation;
  }
  if (typeof epoch === "number" && epoch > menuAccelSyncEpoch) {
    menuAccelSyncEpoch = epoch;
    menuAccelSyncGen = 0;
  }
}

function draftPayloadSnippet(draftId: string): string {
  const payload = getPromptDraft(draftId);
  if (!payload) return "New conversation";
  const text = payload.parts
    .map((p) =>
      typeof p === "string"
        ? p
        : isPasteBlock(p)
          ? p.text
          : "[" + p.title + "]",
    )
    .join("")
    .trim();
  const firstLine = text.split(/\r?\n/)[0]?.trim() || "";
  return firstLine
    ? firstLine.length > 44
      ? firstLine.slice(0, 43) + "…"
      : firstLine
    : "New conversation";
}

export interface Live extends Client {
  call: Rpc;
  boot: BootstrapSnapshot;
  view: (id: string) => SessionViewSnapshot | undefined;
  isSubscriptionReady: (id: string) => boolean;
  summary: (id: string) => SessionSummary | undefined;
  isDraft: (id: string) => boolean;
  launchDraft: (
    draftId: string,
    payload: {
      text: string;
      images: DraftImage[];
      files?: PendingFileAttachment[];
      client_draft_id: string;
    },
  ) => Promise<{
    session_key: string;
    client_draft_id: string;
    disposition: "accepted" | "queued";
  }>;
  setDraftControl: (
    draftId: string,
    patch: {
      model?: string | null;
      reasoning_effort?: string | null;
      facet?: string | null;
      title?: string | null;
    },
  ) => void;
  refresh: (id: string) => Promise<void>;
  loadOlderHistory: (id: string) => Promise<LoadOlderHistoryStatus>;
  olderHistoryLoading: (id: string) => boolean;
  olderHistoryError: (id: string) => string;
  subscribe: (id: string) => () => void;
  failure: () => string;
  bridgeState: () => BridgeConnectionState;
  reconnectNow: () => void;
  dispose: () => void;
  putStore: (
    namespace: ClientStoreNamespace,
    key: string,
    value: unknown | null,
  ) => Promise<void>;
  savePrefs: (
    preferences: Partial<ClientStoreSnapshot["preferences"]>,
  ) => Promise<void>;
  cancelPrefWrite: (
    field: keyof ClientStoreSnapshot["preferences"],
    writeId: number,
  ) => void;
}
function attachments(v?: SessionViewSnapshot): Pane[] {
  const out: Pane[] = [{ id: "files", kind: "file", title: "Files" }];
  if (!v) return out;
  const a = v.attached;
  if (a.active_plan)
    out.push({
      id: "plan",
      kind: "plan",
      title: "Plan",
      body: a.active_plan.content,
    });
  for (const j of a.jobs)
    out.push({
      id: "job:" + j.handle,
      kind: j.job_kind === "subagent" ? "agent" : "job",
      title: j.label || j.handle,
      status: j.status,
    });
  for (const f of a.artifacts)
    out.push({
      id: "file:" + f.artifact_key,
      kind: "artifact",
      title: f.title || f.path,
    });
  for (const f of a.surfaces)
    out.push({
      id: "surface:" + f.plugin + ":" + f.surface_id,
      kind: "surface",
      title: f.surface_id,
    });
  if (a.todos.length) out.push({ id: "todos", kind: "todos", title: "Todos" });
  out.push({ id: "jj", kind: "diff", title: "Diff" });
  out.push({ id: "terminal", kind: "terminal", title: "Terminal" });
  return out;
}
function row(x: SessionSummary, v?: SessionViewSnapshot): Session {
  const started = x.started_at ? Date.parse(x.started_at) : NaN;
  const startedAtMs = Number.isFinite(started) ? started : undefined;
  const turnInFlight = !!x.activity?.turn_in_flight;
  const hasActiveJobs =
    (x.activity?.active_job_count ?? 0) > 0 ||
    (x.activity?.active_service_count ?? 0) > 0;
  return {
    id: x.session_key,
    sessionId: x.session_id,
    title: x.title || x.session_id,
    project: x.project_name,
    projectPath: x.project_path,
    host: x.remote_host_label || x.host_id.replace(/^ssh:/, "") || "local",
    hostId: x.host_id,
    running: x.lifecycle === "live",
    disconnected: x.lifecycle === "disconnected",
    starred: !!x.starred,
    waiting: !!x.activity?.waiting_interrogative,
    risk: x.archive_risk?.at_risk_items,
    requiresArchiveConfirm: !!x.archive_risk?.requires_double_confirm,
    busy: turnInFlight || hasActiveJobs,
    turnInFlight,
    hasActiveJobs,
    ...readFields(x.activity),
    readPending: false,
    error:
      x.activity?.discreet_error ||
      (x.lifecycle === "error" ? "Session error" : undefined),
    warmUntil:
      x.warm_cache?.state === "warm" ? x.warm_cache.expires_at_ms : undefined,
    lastUserPromptAtMs: x.last_user_prompt_at_ms ?? undefined,
    startedAtMs,
    lastActiveAtMs:
      typeof x.last_active_at_ms === "number" &&
      Number.isFinite(x.last_active_at_ms)
        ? x.last_active_at_ms
        : startedAtMs,
    latestFyi: v
      ? v.fyi_updates?.at(-1)?.trim() || undefined
      : x.latest_fyi?.trim() || undefined,
    reloadStatus: v?.header.reload_status ?? null,
    mcpError: hasMcpServerError(v?.catalog.mcp_servers),
    harnessType: v?.header.harness_type ?? x.harness_type ?? null,
    attachments: attachments(v),
  };
}
function writeIfAbsent(storageKey: string, value: unknown) {
  try {
    if (localStorage.getItem(storageKey) === null)
      localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Storage may be unavailable; the live session still works.
  }
}
function hydrateClientStore(store: ClientStoreSnapshot | undefined) {
  if (!store) return;
  for (const [key, value] of Object.entries(store.view_strips ?? {}))
    writeIfAbsent("pt:layout:" + key, value);
  for (const [key, value] of Object.entries(store.workbench_tabs ?? {}))
    writeIfAbsent("pt:workbench:" + key, value);
  const preferences = store.preferences;
  if (preferences) {
    if (typeof preferences.font_size_px === "number")
      writeIfAbsent("pt:font-size-px", preferences.font_size_px);
    const overrides = preferences.keymap_overrides ?? {};
    if (
      Object.keys(overrides).length > 0 ||
      Object.keys(keyOverrides()).length === 0
    ) {
      applyKeyOverrides(overrides);
    }
  }
}
export const MAX_INACTIVE_SESSION_VIEWS = 20;

function isTerminalTurnState(state: string): boolean {
  return state !== "in_progress";
}

type LifecycleMarker = Extract<TranscriptItem, { kind: "lifecycle_marker" }>;

function compactionStateRank(
  compaction: LifecycleMarker["compaction"],
): number {
  switch (compaction?.state) {
    case "queued":
      return 0;
    case "running":
      return 1;
    case "retrying":
      return 2;
    case "completed":
    case "cancelled":
    case "discarded":
    case "failed":
      return 3;
    default:
      return -1;
  }
}

function isStaleCompactionUpdate(
  current: LifecycleMarker,
  incoming: Omit<LifecycleMarker, "kind">,
): boolean {
  const curRank = compactionStateRank(current.compaction);
  const nextRank = compactionStateRank(incoming.compaction);
  if (curRank > nextRank) return true;
  if (
    current.compaction?.state === "retrying" &&
    incoming.compaction?.state === "retrying" &&
    incoming.compaction.attempt < current.compaction.attempt
  ) {
    return true;
  }
  if (
    current.compaction?.state === "completed" &&
    current.detail &&
    !incoming.detail
  ) {
    return true;
  }
  return false;
}

function isNewerCompactionUpdate(
  current: LifecycleMarker,
  incoming: Omit<LifecycleMarker, "kind">,
): boolean {
  const curRank = compactionStateRank(current.compaction);
  const nextRank = compactionStateRank(incoming.compaction);
  if (nextRank > curRank) return true;
  if (nextRank < curRank) return false;
  if (
    current.compaction?.state === "retrying" &&
    incoming.compaction?.state === "retrying"
  ) {
    return incoming.compaction.attempt > current.compaction.attempt;
  }
  if (current.compaction?.state === "completed") {
    return !current.detail && !!incoming.detail;
  }
  return false;
}

function isAnonymousQueuedCompaction(item: TranscriptItem): boolean {
  return (
    item.kind === "lifecycle_marker" &&
    item.marker_type === "compaction" &&
    item.compaction?.state === "queued" &&
    item.compaction.compaction_id === null
  );
}

function hookWarningCount(item: TranscriptItem): number | null {
  if (item.kind !== "lifecycle_marker") return null;
  const detail = item.detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return null;
  }
  const rec = detail as Record<string, unknown>;
  const isHookWarning =
    item.notice_kind === "hook_warning" || rec.kind === "hook_warning";
  if (!isHookWarning) return null;
  return typeof rec.count === "number" && Number.isFinite(rec.count)
    ? rec.count
    : null;
}

function transcriptItemIdentity(item: TranscriptItem): string {
  if (item.kind === "turn") return "turn:" + item.turn_id;
  if (item.kind === "lifecycle_marker") return "marker:" + item.id;
  return "unknown:" + item.diagnostic.id;
}

export function createSessionViewsStore(opts?: {
  maxInactiveViews?: number;
  getActiveId?: () => string;
}) {
  const maxInactive = opts?.maxInactiveViews ?? MAX_INACTIVE_SESSION_VIEWS;
  const getActiveId = opts?.getActiveId ?? (() => "");
  const [views, set] = createStore<Record<string, SessionViewSnapshot>>({});
  const lru = new Set<string>();

  function touch(id: string) {
    if (!id || views[id] === undefined) return;
    lru.delete(id);
    lru.add(id);
  }

  function evict(id: string) {
    lru.delete(id);
    if (views[id] !== undefined) {
      set(id, undefined!);
    }
  }

  function enforceLru() {
    const activeId = getActiveId();
    let inactiveCount = 0;
    for (const k of lru) {
      if (k !== activeId && views[k] !== undefined) inactiveCount += 1;
    }
    if (inactiveCount <= maxInactive) return;
    for (const k of Array.from(lru)) {
      if (inactiveCount <= maxInactive) break;
      if (k === activeId) continue;
      evict(k);
      inactiveCount -= 1;
    }
  }

  function prune(retained: ReadonlySet<string>) {
    const activeId = getActiveId();
    for (const k of Object.keys(views)) {
      if (k === activeId || retained.has(k)) continue;
      evict(k);
    }
    for (const k of Array.from(lru)) {
      if (views[k] === undefined) lru.delete(k);
    }
    enforceLru();
  }

  const snapshotGen = new Map<string, number>();

  function generationOf(id: string): number {
    return snapshotGen.get(id) ?? 0;
  }

  function maxQueueRevision(
    queuedInputs: ReadonlyArray<{ queue_revision?: number | null }>,
  ): number | undefined {
    let max: number | undefined;
    for (const item of queuedInputs) {
      if (typeof item.queue_revision === "number") {
        max = max === undefined ? item.queue_revision : Math.max(max, item.queue_revision);
      }
    }
    return max;
  }

  function replace(
    id: string,
    snapshot: SessionViewSnapshot,
    opts?: { deferAmbiguousReconcile?: boolean; snapshotStartTick?: number },
  ) {
    snapshotGen.set(id, (snapshotGen.get(id) ?? 0) + 1);
    set(id, reconcile(snapshot, { key: null, merge: true }));
    if (!opts?.deferAmbiguousReconcile) {
      reconcileAmbiguousRecallQueueItems(
        id,
        snapshot.queued_inputs.map((q) => q.id),
        {
          snapshotStartTick: opts?.snapshotStartTick,
          queueRevision: maxQueueRevision(snapshot.queued_inputs),
        },
      );
    }
    touch(id);
    enforceLru();
  }

  function applyEvent(
    id: string,
    e: Extract<BridgeEvent, { session_key: string }>,
    isReplayAfterSnapshot = false,
    opts?: { deferAmbiguousReconcile?: boolean },
  ) {
    if (e.type === "session_snapshot_replaced") {
      replace(id, e.snapshot, {
        deferAmbiguousReconcile:
          isReplayAfterSnapshot || opts?.deferAmbiguousReconcile,
      });
      return;
    }
    if (!views[id]) return;
    touch(id);
    switch (e.type) {
      case "session_header_updated":
        set(id, "header", reconcile(e.header, { key: null, merge: true }));
        break;
      case "session_catalog_updated":
        set(id, "catalog", reconcile(e.catalog, { key: null, merge: true }));
        break;
      case "session_turn_delta": {
        const idx = views[id].transcript.findIndex(
          (t) => t.kind === "turn" && t.turn_id === e.turn.turn_id,
        );
        if (isReplayAfterSnapshot && idx >= 0) {
          const curItem = views[id].transcript[idx];
          if (
            curItem?.kind === "turn" &&
            isTerminalTurnState(curItem.completion.state) &&
            !isTerminalTurnState(e.turn.completion.state)
          ) {
            // The rejected turn's FYIs have no independent ordering. An
            // empty snapshot queue also has no revision to compare against.
            const current = maxQueueRevision(views[id].queued_inputs);
            const incoming = maxQueueRevision(e.queued_inputs);
            if (current !== undefined && incoming !== undefined && incoming > current) {
              set(
                id,
                "queued_inputs",
                reconcile(e.queued_inputs, { key: "id", merge: true }),
              );
            }
            break;
          }
        }
        batch(() => {
          set(
            id,
            "transcript",
            idx < 0 ? views[id].transcript.length : idx,
            reconcile(e.turn as TranscriptItem, { key: null, merge: true }),
          );
          set(
            id,
            "fyi_updates",
            reconcile(e.fyi_updates, { key: null, merge: true }),
          );
          set(
            id,
            "queued_inputs",
            reconcile(e.queued_inputs, { key: "id", merge: true }),
          );
        });
        break;
      }
      case "session_queue_updated":
        set(
          id,
          "queued_inputs",
          reconcile(e.queued_inputs, { key: "id", merge: true }),
        );
        break;
      case "session_compaction_updated": {
        const idx = views[id].transcript.findIndex(
          (item) => item.kind === "lifecycle_marker" && item.id === e.marker_id,
        );
        if (idx < 0) break;
        if (!e.marker) {
          set(id, "transcript", (t) => t.filter((_, i) => i !== idx));
          break;
        }
        const destIdx =
          e.marker.id !== e.marker_id
            ? views[id].transcript.findIndex(
                (item) =>
                  item.kind === "lifecycle_marker" && item.id === e.marker!.id,
              )
            : -1;
        if (destIdx >= 0 && destIdx !== idx) {
          const dest = views[id].transcript[destIdx];
          batch(() => {
            if (
              dest.kind === "lifecycle_marker" &&
              isNewerCompactionUpdate(dest, e.marker!)
            ) {
              set(
                id,
                "transcript",
                destIdx,
                reconcile({ kind: "lifecycle_marker" as const, ...e.marker! }),
              );
            }
            set(id, "transcript", (t) => t.filter((_, i) => i !== idx));
          });
          break;
        }
        const current = views[id].transcript[idx];
        if (
          isReplayAfterSnapshot &&
          current.kind === "lifecycle_marker" &&
          isStaleCompactionUpdate(current, e.marker)
        ) {
          break;
        }
        set(
          id,
          "transcript",
          idx,
          reconcile({ kind: "lifecycle_marker" as const, ...e.marker }),
        );
        break;
      }
      case "session_transcript_appended": {
        set(id, "transcript", (t) => {
          if (!isReplayAfterSnapshot) {
            let next = t;
            let copied = false;
            const appended: TranscriptItem[] = [];
            for (const item of e.items) {
              if (item.kind === "lifecycle_marker") {
                const existingIdx = next.findIndex(
                  (existing) =>
                    existing.kind === "lifecycle_marker" &&
                    existing.id === item.id,
                );
                if (existingIdx >= 0) {
                  if (!copied) {
                    next = [...next];
                    copied = true;
                  }
                  next[existingIdx] = item;
                  continue;
                }
              }
              appended.push(item);
            }
            if (appended.length === 0) return copied ? next : t;
            return [...next, ...appended];
          }
          let next = t;
          let copied = false;
          const seen = new Map<string, number>();
          for (let i = 0; i < t.length; i += 1) {
            seen.set(transcriptItemIdentity(t[i]), i);
          }
          let hasAnonymousQueued = t.some(isAnonymousQueuedCompaction);
          const fresh: TranscriptItem[] = [];
          for (const item of e.items) {
            const identity = transcriptItemIdentity(item);
            const existingIdx = seen.get(identity);
            if (existingIdx !== undefined) {
              const incomingCount = hookWarningCount(item);
              if (incomingCount !== null) {
                const existing =
                  existingIdx < next.length
                    ? next[existingIdx]
                    : fresh[existingIdx - next.length];
                const currentCount = hookWarningCount(existing);
                if (currentCount !== null && incomingCount > currentCount) {
                  if (existingIdx < next.length) {
                    if (!copied) {
                      next = [...next];
                      copied = true;
                    }
                    next[existingIdx] = item;
                  } else {
                    fresh[existingIdx - next.length] = item;
                  }
                }
              }
              continue;
            }
            if (isAnonymousQueuedCompaction(item)) {
              if (hasAnonymousQueued) continue;
              hasAnonymousQueued = true;
            }
            seen.set(identity, next.length + fresh.length);
            fresh.push(item);
          }
          if (fresh.length === 0) return copied ? next : t;
          return [...next, ...fresh];
        });
        break;
      }
      case "session_interrogatives_updated": {
        const prev = views[id].interrogatives;
        set(
          id,
          "interrogatives",
          e.interrogatives.map((item) => {
            const existing = prev.find((x) => x.id === item.id);
            if (
              existing &&
              existing.kind === item.kind &&
              (existing.question ?? null) === (item.question ?? null) &&
              (existing.prompt_id ?? null) === (item.prompt_id ?? null) &&
              (existing.subagent_handle ?? null) ===
                (item.subagent_handle ?? null) &&
              (existing.registered_at ?? null) ===
                (item.registered_at ?? null) &&
              JSON.stringify(existing.payload) === JSON.stringify(item.payload)
            ) {
              return existing;
            }
            return {
              ...item,
              payload: Array.isArray(item.payload)
                ? [...item.payload]
                : item.payload && typeof item.payload === "object"
                  ? { ...(item.payload as Record<string, unknown>) }
                  : item.payload,
            };
          }),
        );
        break;
      }
      case "session_attached_updated":
        set(id, "attached", reconcile(e.attached, { key: null, merge: true }));
        break;
      case "session_unknown_wire":
        set(id, "transcript", (t) => {
          const nextItem: TranscriptItem = {
            kind: "unknown_wire",
            diagnostic: e.diagnostic,
          };
          if (
            isReplayAfterSnapshot &&
            t.some(
              (x) =>
                x.kind === "unknown_wire" &&
                x.diagnostic.id === e.diagnostic.id,
            )
          ) {
            return t;
          }
          return [...t, nextItem];
        });
        break;
    }
  }

  return {
    views,
    set,
    replace,
    applyEvent,
    touch,
    evict,
    enforceLru,
    prune,
    generationOf,
  };
}

export function canonicalProjectPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return "";
  if (/^\/+$/.test(trimmed)) return "/";
  return trimmed.replace(/\/+$/, "");
}

function projectCatalogKey(hostId: string, projectPath: string): string {
  const canonical = canonicalProjectPath(projectPath);
  if (!hostId || !canonical) return "";
  return `${hostId}\0${canonical}`;
}

function modelMatchesLocator(
  m: SessionViewSnapshot["catalog"]["models"][number],
  locator: string,
): boolean {
  const cur = locator.trim();
  if (!cur) return false;
  return (
    m.locator === cur ||
    m.locator.split("/").at(-1) === cur ||
    m.locator.toLowerCase() === cur.toLowerCase() ||
    (!!m.family && m.family.toLowerCase() === cur.toLowerCase())
  );
}

function revalidateDraftEffort(
  explicitModel: string | undefined,
  explicitEffort: string | undefined,
  catalog: SessionViewSnapshot["catalog"] | undefined,
): string | undefined {
  if (!explicitEffort) return undefined;
  if (!catalog) return explicitEffort;
  if (explicitModel) {
    const matchedModel = catalog.models.find((m) =>
      modelMatchesLocator(m, explicitModel),
    );
    return matchedModel?.reasoning_efforts?.includes(explicitEffort)
      ? explicitEffort
      : undefined;
  }
  return catalog.models.some((m) =>
    m.reasoning_efforts?.includes(explicitEffort),
  )
    ? explicitEffort
    : undefined;
}

function revalidateDraftSettings(
  draft: Pick<
    StoredDraftSession,
    "explicitModel" | "explicitEffort" | "explicitFacet"
  >,
  catalog: SessionViewSnapshot["catalog"] | undefined,
): Pick<
  StoredDraftSession,
  "explicitModel" | "explicitEffort" | "explicitFacet"
> {
  if (!catalog) {
    return {
      explicitModel: draft.explicitModel,
      explicitEffort: draft.explicitEffort,
      explicitFacet: draft.explicitFacet,
    };
  }
  const matchedModel = draft.explicitModel
    ? catalog.models.find((m) => modelMatchesLocator(m, draft.explicitModel!))
    : undefined;
  const nextModel = matchedModel ? draft.explicitModel : undefined;
  const nextEffort = revalidateDraftEffort(
    draft.explicitModel,
    draft.explicitEffort,
    catalog,
  );
  const nextFacet =
    draft.explicitFacet &&
    catalog.facets.some((f) => f.name === draft.explicitFacet)
      ? draft.explicitFacet
      : undefined;
  return {
    explicitModel: nextModel,
    explicitEffort: nextEffort,
    explicitFacet: nextFacet,
  };
}

export async function requestDaemonReload(call: Rpc, id: string) {
  const response = await call({ type: "reload_daemon", session_key: id });
  // Confirmed partial failures are reported through header.reload_status.
  if (typeof response?.queued !== "boolean") {
    throw Error("Reload unconfirmed. Check the session before retrying.");
  }
}

export async function live(): Promise<Live> {
  const [transportFailure, setTransportFailure] = createSignal("");
  const [recoveryFailure, setRecoveryFailure] = createSignal("");
  const [bootstrapFailure, setBootstrapFailure] = createSignal("");
  const [historyPagingErrors, setHistoryPagingErrors] = createStore<
    Record<string, { cursor: string; message: string } | undefined>
  >({});
  const [historyPagingLoadingCount, setHistoryPagingLoadingCount] = createStore<
    Record<string, number>
  >({});
  function clearHistoryPagingError(sessionKey: string) {
    if (historyPagingErrors[sessionKey] !== undefined) {
      setHistoryPagingErrors(sessionKey, undefined);
    }
  }
  function clearAllHistoryPagingErrors() {
    for (const key of Object.keys(historyPagingErrors)) {
      if (historyPagingErrors[key] !== undefined) {
        setHistoryPagingErrors(key, undefined);
      }
    }
  }
  const [readySubscription, setReadySubscription] = createSignal<{
    id: string;
    gen: number;
    epoch: number;
  } | null>(null);
  let recoveryEpoch = 0;
  let generation = 0;
  let backendIncarnationId: string | null = null;
  let connectionSeq = 0;
  let subClientEpoch = 0;
  let subOwnerGen = 0;
  type SubscriptionOwner = { client_epoch: number; generation: number };
  type InFlightSubscription = {
    epoch: number;
    owner: SubscriptionOwner;
    shouldApplyFns: Set<() => boolean>;
    promise: Promise<void>;
  };
  type ActiveSubscriptionHandle = {
    id: string;
    rev: number;
    owner: SubscriptionOwner | null;
    incarnationId: string | null;
    connectionSeq: number;
    inFlight: InFlightSubscription | null;
    lastCompletedEpoch: number | null;
  };
  type PendingUnsubscribe = {
    id: string;
    owner: SubscriptionOwner;
    incarnationId: string | null;
    isCurrent: boolean;
    cleanupGen: number | undefined;
  };
  let currentSub: ActiveSubscriptionHandle | null = null;
  const pendingUnsubscribes: PendingUnsubscribe[] = [];
  function dispatchUnsubscribe(entry: PendingUnsubscribe) {
    if (disposed || !rpcRef) return;
    if (entry.incarnationId !== backendIncarnationId) return;
    void rpcRef({
      type: "unsubscribe_session",
      session_key: entry.id,
      client_epoch: entry.owner.client_epoch,
      generation: entry.owner.generation,
    }).catch((e) => {
      if (
        entry.isCurrent &&
        entry.cleanupGen === generation &&
        active() === ""
      ) {
        setRecoveryFailure(formatError(e));
      }
    });
  }
  function flushPendingUnsubscribes() {
    if (
      disposed ||
      isReconnectBootstrapPending() ||
      pendingUnsubscribes.length === 0
    ) {
      return;
    }
    const drained = pendingUnsubscribes.splice(0, pendingUnsubscribes.length);
    for (const entry of drained) {
      dispatchUnsubscribe(entry);
    }
  }
  function adoptInstanceClientEpoch(
    epoch: number | undefined,
    incarnationId?: string | null,
  ) {
    adoptClientEpoch(epoch, incarnationId);
    const normalizedIncarnation =
      typeof incarnationId === "string" && incarnationId.trim().length > 0
        ? incarnationId.trim()
        : null;
    if (
      normalizedIncarnation !== null &&
      backendIncarnationId !== null &&
      normalizedIncarnation !== backendIncarnationId
    ) {
      backendIncarnationId = normalizedIncarnation;
      subClientEpoch = typeof epoch === "number" ? epoch : 0;
      subOwnerGen = 0;
      return;
    }
    if (normalizedIncarnation !== null) {
      backendIncarnationId = normalizedIncarnation;
    }
    if (typeof epoch === "number" && epoch > subClientEpoch) {
      subClientEpoch = epoch;
      subOwnerGen = 0;
    }
  }
  function nextSubscriptionOwner(): SubscriptionOwner {
    subOwnerGen += 1;
    return { client_epoch: subClientEpoch, generation: subOwnerGen };
  }
  function ownerForReplay(
    targetId: string,
    targetGen: number,
    explicitOwner?: SubscriptionOwner | null,
  ): SubscriptionOwner | null {
    if (
      !currentSub ||
      currentSub.id !== targetId ||
      currentSub.rev !== targetGen
    ) {
      return null;
    }
    if (
      explicitOwner &&
      currentSub.owner === explicitOwner &&
      currentSub.owner.client_epoch === subClientEpoch &&
      currentSub.incarnationId === backendIncarnationId &&
      currentSub.connectionSeq === connectionSeq
    ) {
      return explicitOwner;
    }
    if (
      !currentSub.owner ||
      currentSub.owner.client_epoch !== subClientEpoch ||
      currentSub.incarnationId !== backendIncarnationId ||
      currentSub.connectionSeq !== connectionSeq
    ) {
      currentSub.owner = nextSubscriptionOwner();
      currentSub.incarnationId = backendIncarnationId;
      currentSub.connectionSeq = connectionSeq;
    }
    return currentSub.owner;
  }
  function invalidateReadiness(): number {
    recoveryEpoch += 1;
    setReadySubscription(null);
    return recoveryEpoch;
  }
  const failure = () =>
    recoveryFailure() ||
    bootstrapFailure() ||
    transportFailure();
  const [active, select] = createSignal("");
  const olderHistoryInFlight = new Map<
    string,
    Promise<LoadOlderHistoryStatus>
  >();
  const viewStore = createSessionViewsStore({
    maxInactiveViews: MAX_INACTIVE_SESSION_VIEWS,
    getActiveId: active,
  });
  const { views, set, replace, applyEvent: applySessionEvent } = viewStore;
  const [rows, update] = createStore<{
    sessions: SessionSummary[];
    archive: ArchivedSessionEntry[];
    hosts: HostSummary[];
  }>({ sessions: [], archive: [], hosts: [] });
  const [projectCatalogs, setProjectCatalogs] = createStore<
    Record<string, SessionViewSnapshot["catalog"]>
  >({});

  function resolveSessionHostAndPath(
    sessionKey: string,
    snapshot?: SessionViewSnapshot,
  ): { hostId: string; projectPath: string } | null {
    if (!sessionKey || sessionKey.startsWith("new:")) return null;
    const summary = rows.sessions.find((s) => s.session_key === sessionKey);
    const hostId =
      summary?.host_id ||
      (sessionKey.startsWith("local:")
        ? "local"
        : sessionKey.startsWith("ssh:")
          ? sessionKey.split(":").slice(0, 2).join(":")
          : "");
    const projectPath =
      summary?.project_path ||
      snapshot?.header.project_cwd ||
      snapshot?.header.cwd ||
      "";
    const canonical = canonicalProjectPath(projectPath);
    if (!hostId || !canonical) return null;
    return { hostId, projectPath: canonical };
  }

  function isStoppedSnapshot(
    snapshot: SessionViewSnapshot | undefined,
  ): boolean {
    if (!snapshot) return false;
    return (
      snapshot.daemon_epoch === "stopped" ||
      (snapshot.header as { lifecycle?: string } | undefined)?.lifecycle ===
        "stopped"
    );
  }

  function cacheProjectCatalog(
    sessionKey: string,
    catalog: SessionViewSnapshot["catalog"] | undefined,
    snapshot?: SessionViewSnapshot,
  ) {
    if (!catalog) return;
    if (isStoppedSnapshot(snapshot)) return;
    if (
      !snapshot &&
      rows.sessions.find((s) => s.session_key === sessionKey)?.lifecycle ===
        "stopped"
    ) {
      return;
    }
    const target = resolveSessionHostAndPath(sessionKey, snapshot);
    if (!target) return;
    const key = projectCatalogKey(target.hostId, target.projectPath);
    if (!key) return;
    setProjectCatalogs(
      key,
      reconcile(cloneJsonValue(catalog), { key: null, merge: true }),
    );
  }

  function findProjectCatalog(
    hostId: string,
    projectPath: string,
  ): SessionViewSnapshot["catalog"] | undefined {
    const key = projectCatalogKey(hostId, projectPath);
    if (!key) return undefined;
    const cached = projectCatalogs[key];
    if (cached) return cached;
    const canonical = canonicalProjectPath(projectPath);
    const matching = rows.sessions.find(
      (s) =>
        s.host_id === hostId &&
        canonicalProjectPath(s.project_path) === canonical &&
        s.lifecycle !== "stopped" &&
        !!views[s.session_key]?.catalog &&
        !isStoppedSnapshot(views[s.session_key]),
    );
    return matching ? views[matching.session_key]?.catalog : undefined;
  }
  // Sessions whose archive RPC is still in flight: fleet updates must not resurrect
  // them as rows while the backend is shutting the daemon down, unless the backend
  // already restored the row with a new shutdown failure. The baseline captures what
  // was already on the target row/archive before this operation so stale replays of
  // unrelated errors or prior archive entries are not mistaken for a new failure.
  type ObservedTokenState =
    | { state: "stopping"; entry: ArchivedSessionEntry }
    | { state: "stopped"; entry: ArchivedSessionEntry }
    | { state: "disappeared"; restoredSession?: SessionSummary };
  type PendingArchive = {
    opId: number;
    failedDetail?: string;
    restoredSession?: SessionSummary;
    priorShutdownKey: string;
    priorArchiveTokens: Set<string>;
    observedTokens: Map<string, ObservedTokenState>;
  };
  type StoppingArchive = { undoToken: string };
  const pendingArchives = new Map<string, PendingArchive>();
  const stoppingArchives = new Map<string, StoppingArchive>();
  let nextArchiveOpId = 1;
  let archiveSettledCb: ((event: ArchiveSettledEvent) => void) | undefined;

  const shutdownUnconfirmedItem = (s: SessionSummary): string | undefined =>
    s.archive_risk?.at_risk_items?.find((item) =>
      item.toLowerCase().includes("shutdown unconfirmed"),
    );

  const hasShutdownUnconfirmedRisk = (s: SessionSummary): boolean =>
    shutdownUnconfirmedItem(s) !== undefined;

  const shutdownFailureSignature = (s: SessionSummary): string => {
    const item = shutdownUnconfirmedItem(s) ?? "";
    const error = s.activity?.discreet_error ?? "";
    if (!item && !error) return "";
    return item + "\u0000" + error;
  };

  const shutdownFailureDetail = (s: SessionSummary): string => {
    if (s.activity?.discreet_error) return s.activity.discreet_error;
    return (
      shutdownUnconfirmedItem(s) ?? "Session shutdown could not be verified."
    );
  };

  const reconcileFleetUpdate = (
    rawSessions: SessionSummary[],
    rawArchive: ArchivedSessionEntry[],
  ) => {
    const archive = rawArchive ?? [];
    const previousRows = new Map(
      rows.sessions.map((s) => [s.session_key, s]),
    );
    const incomingSessions = (rawSessions ?? []).map((s) => {
      const prior = previousRows.get(s.session_key);
      const activity = mergeReadState(s.activity, prior?.activity);
      if (activity !== s.activity) s = { ...s, activity };
      const previous = prior?.last_user_prompt_at_ms;
      return previous != null && previous > (s.last_user_prompt_at_ms ?? -1)
        ? { ...s, last_user_prompt_at_ms: previous }
        : s;
    });
    const rawById = new Map(
      incomingSessions.map((s) => [s.session_key, s]),
    );
    const archiveByToken = new Map(
      archive.map((x) => [x.undo_token, x]),
    );
    const archiveBySession = new Map<string, ArchivedSessionEntry[]>();
    for (const x of archive) {
      const list = archiveBySession.get(x.session_key);
      if (list) list.push(x);
      else archiveBySession.set(x.session_key, [x]);
    }

    // Track per-token lifecycle transitions observed while an archive RPC is in flight.
    // Once a new token is observed for this session, any subsequent disappearance supersedes
    // its earlier stopping/stopped state (including repeated identical failure details or
    // re-admission by another client).
    for (const [id, pending] of pendingArchives) {
      for (const [tok] of [...pending.observedTokens.entries()]) {
        const arc = archiveByToken.get(tok);
        if (arc?.stop_outcome === "stopped") {
          pending.observedTokens.set(tok, { state: "stopped", entry: arc });
        } else if (arc?.stop_outcome === "stopping") {
          pending.observedTokens.set(tok, { state: "stopping", entry: arc });
        } else {
          pending.observedTokens.set(tok, {
            state: "disappeared",
            restoredSession: rawById.get(id),
          });
        }
      }
      for (const arc of archiveBySession.get(id) ?? []) {
        if (
          pending.priorArchiveTokens.has(arc.undo_token) ||
          pending.observedTokens.has(arc.undo_token)
        )
          continue;
        if (arc.stop_outcome === "stopped") {
          pending.observedTokens.set(arc.undo_token, {
            state: "stopped",
            entry: arc,
          });
        } else if (arc.stop_outcome === "stopping") {
          pending.observedTokens.set(arc.undo_token, {
            state: "stopping",
            entry: arc,
          });
        }
      }
    }

    const settled: ArchiveSettledEvent[] = [];
    const stillStopping = new Set<string>();
    for (const [id, stopping] of [...stoppingArchives.entries()]) {
      const entry = archiveByToken.get(stopping.undoToken);
      if (entry?.stop_outcome === "stopped") {
        stoppingArchives.delete(id);
        settled.push({ id, status: "stopped", undoToken: stopping.undoToken });
        continue;
      }
      if (entry) {
        stillStopping.add(id);
        continue;
      }
      // The backend superseded/removed our stopping token: stop filtering the row.
      stoppingArchives.delete(id);
      const restored = rawById.get(id);
      if (restored && hasShutdownUnconfirmedRisk(restored)) {
        settled.push({
          id,
          status: "failed",
          detail: shutdownFailureDetail(restored),
        });
      } else {
        settled.push({ id, status: "restored" });
      }
    }

    const sessions: SessionSummary[] = [];
    for (const s of incomingSessions) {
      const pending = pendingArchives.get(s.session_key);
      if (pending) {
        let hasActiveObserved = false;
        let hasDisappearedObserved = false;
        for (const obs of pending.observedTokens.values()) {
          if (obs.state === "stopping" || obs.state === "stopped")
            hasActiveObserved = true;
          else if (obs.state === "disappeared") hasDisappearedObserved = true;
        }
        if (hasDisappearedObserved && !hasActiveObserved) {
          // An observed new token for this session disappeared: authoritative state
          // supersedes the in-flight RPC regardless of whether the failure text matches.
          sessions.push(s);
        } else if (
          !hasActiveObserved &&
          !hasDisappearedObserved &&
          hasShutdownUnconfirmedRisk(s)
        ) {
          const key = shutdownFailureSignature(s);
          if (
            pending.priorShutdownKey === "" ||
            key !== pending.priorShutdownKey
          ) {
            pending.failedDetail = shutdownFailureDetail(s);
            pending.restoredSession = s;
            sessions.push(s);
          }
        }
        continue;
      }
      if (stillStopping.has(s.session_key)) continue;
      sessions.push(s);
    }

    return { sessions, archive, settled };
  };
  const notifyArchiveSettled = (settled: ArchiveSettledEvent[]) => {
    for (const event of settled) {
      if (event.status === "stopped") {
        clearSessionFileBuffers(event.id);
        viewStore.evict(event.id);
      }
      archiveSettledCb?.(event);
    }
  };
  let rpcRef: Rpc | undefined;
  let readDraftIds = (): string[] => [];
  const pruneStaleSessionTerminals = () => {
    const retained = new Set<string>();
    const retainedViews = new Set<string>();
    for (const s of rows.sessions) {
      retained.add(s.session_key);
      retainedViews.add(s.session_key);
    }
    for (const a of rows.archive) retained.add(a.session_key);
    for (const id of readDraftIds()) retained.add(id);
    for (const id of pendingArchives.keys()) {
      retained.add(id);
      retainedViews.add(id);
    }
    for (const id of stoppingArchives.keys()) {
      retained.add(id);
      retainedViews.add(id);
    }
    pruneSessionTerminals(retained, rpcRef);
    viewStore.prune(retainedViews);
  };
  const [preferences, setPreferencesSignal] = createSignal<
    ClientStoreSnapshot["preferences"]
  >({
    keymap_overrides: {},
    ssh_hosts: [],
  });
  let notificationFocusCb: ((sessionId: string) => void) | undefined;
  let menuActionCb: ((action: string, probeGen?: number) => void) | undefined;
  const MAX_NOTIFIED_TAGS = 1000;
  const notifiedTags = new Set<string>();
  const prevSessionActivity = new Map<
    string,
    {
      inFlight: boolean;
      waitingId: string;
      error: string;
      lastCompletedTurnId: string;
      completionSeq: number;
      failureNotified: boolean;
      failureSeq: number;
    }
  >();

  function rememberNotifiedTag(tag: string): boolean {
    if (notifiedTags.has(tag)) {
      // Refresh recency in insertion-ordered Set (bounded LRU).
      notifiedTags.delete(tag);
      notifiedTags.add(tag);
      return false;
    }
    if (notifiedTags.size >= MAX_NOTIFIED_TAGS) {
      const oldest = notifiedTags.values().next().value;
      if (oldest !== undefined) notifiedTags.delete(oldest);
    }
    notifiedTags.add(tag);
    return true;
  }

  function showBrowserNotification(
    ev: DesktopNotificationEvent,
    click: () => void,
  ) {
    try {
      if (typeof Notification === "undefined") return;
      const fire = () => {
        try {
          const browserTitle = ev.subtitle
            ? `${ev.title} · ${ev.subtitle}`
            : ev.title;
          const n = new Notification(browserTitle, {
            body: ev.body,
            tag: ev.tag,
            requireInteraction: ev.requireInteraction,
            silent: ev.sound === "none",
          });
          n.onclick = () => {
            click();
            n.close();
          };
        } catch {
          // Ignore platform notification constructor errors.
        }
      };
      if (Notification.permission === "granted") {
        fire();
      } else if (Notification.permission === "default") {
        void Notification.requestPermission()
          .then((perm) => {
            if (perm === "granted") fire();
          })
          .catch(() => {});
      }
    } catch {
      // Denied or unsupported Notification API handled silently.
    }
  }

  function emitDesktopNotification(ev: DesktopNotificationEvent) {
    if (!rememberNotifiedTag(ev.tag)) return;
    const sound = ev.sound ?? preferences().notifications_sound ?? "default";
    const fullEv: DesktopNotificationEvent = { ...ev, sound };
    const click = () => {
      try {
        window.focus();
      } catch {
        // Ignore window focus restrictions.
      }
      notificationFocusCb?.(fullEv.sessionKey);
    };
    const customSink = (
      window as Window & {
        __PT_NOTIFICATION_SINK__?: (
          item: DesktopNotificationEvent & { click: () => void },
        ) => void;
      }
    ).__PT_NOTIFICATION_SINK__;
    if (typeof customSink === "function") {
      try {
        customSink({ ...fullEv, click });
      } catch {
        // Ignore test sink errors.
      }
      return;
    }
    if (rpcRef) {
      void rpcRef({
        type: "show_desktop_notification",
        title: fullEv.title,
        ...(fullEv.subtitle ? { subtitle: fullEv.subtitle } : {}),
        body: fullEv.body,
        session_key: fullEv.sessionKey,
        sound,
        require_interaction: !!fullEv.requireInteraction,
      })
        .then((res) => {
          if (!res?.delivered_native) {
            showBrowserNotification(fullEv, click);
          }
        })
        .catch(() => {
          showBrowserNotification(fullEv, click);
        });
      return;
    }
    showBrowserNotification(fullEv, click);
  }

  function observeSessionNotifications(
    sessions: SessionSummary[],
    isInitialSeed: boolean,
  ) {
    const windowFocused =
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus();
    const activeKey = active();
    const prefs = preferences();
    const turnMode = prefs.notifications_turn_mode ?? "unfocused";
    const permissionsEnabled = prefs.notifications_permissions_enabled ?? true;
    const questionsEnabled = prefs.notifications_questions_enabled ?? true;

    for (const s of sessions) {
      const key = s.session_key;
      const inFlight = !!s.activity?.turn_in_flight;
      const waiting = s.activity?.waiting_interrogative ?? null;
      const waitingId = waiting?.id || "";
      // Base turn-failure desktop notifications and completion suppression strictly on the
      // terminal turn error domain, not aggregate `discreet_error` (which includes non-turn
      // history/jobs/resync/systemic diagnostics).
      const turnError = s.activity?.error_domains?.turn || "";
      const completedTurnId = s.activity?.last_completed_turn_id || "";
      const prev = prevSessionActivity.get(key);
      let completionSeq = prev?.completionSeq ?? 0;
      let failureSeq = prev?.failureSeq ?? 0;
      const prevCompletedTurnId = prev?.lastCompletedTurnId ?? "";
      const lastCompletedTurnId = completedTurnId || prevCompletedTurnId;

      let failureNotified =
        prev?.failureNotified ?? (isInitialSeed && !inFlight && !!turnError);
      if (!turnError || inFlight) {
        failureNotified = false;
      }

      const sessionActiveAndVisible = windowFocused && key === activeKey;

      if (!isInitialSeed) {
        const label = s.title || s.project_name || s.session_id;
        if (waitingId && waitingId !== (prev?.waitingId || "")) {
          const isPermission = waiting?.kind === "permission";
          const allowedByPref = isPermission
            ? permissionsEnabled
            : questionsEnabled;
          if (allowedByPref && !sessionActiveAndVisible) {
            emitDesktopNotification({
              sessionKey: key,
              kind: "interview",
              title: label,
              subtitle: "Input needed",
              body:
                waiting?.summary ||
                waiting?.kind.replaceAll("_", " ") ||
                "Session is waiting for input",
              tag: `${key}:interview:${waitingId}`,
              requireInteraction: true,
            });
          }
        } else if (
          !inFlight &&
          turnError &&
          !failureNotified &&
          (turnError !== (prev?.error || "") || !!prev?.inFlight)
        ) {
          failureNotified = true;
          failureSeq += 1;
          const allowedTurn =
            turnMode === "always"
              ? !sessionActiveAndVisible
              : turnMode === "unfocused"
                ? !windowFocused
                : false;
          if (allowedTurn) {
            emitDesktopNotification({
              sessionKey: key,
              kind: "failure",
              title: label,
              subtitle: "Turn failed",
              body: turnError,
              tag: `${key}:failure:${failureSeq}:${turnError}`,
            });
          }
        } else if (
          prev &&
          !inFlight &&
          !waitingId &&
          !turnError &&
          completedTurnId &&
          completedTurnId !== prevCompletedTurnId
        ) {
          completionSeq += 1;
          const allowedTurn =
            turnMode === "always"
              ? !sessionActiveAndVisible
              : turnMode === "unfocused"
                ? !windowFocused
                : false;
          if (allowedTurn) {
            emitDesktopNotification({
              sessionKey: key,
              kind: "completed",
              title: label,
              subtitle: "Completed",
              body: s.project_name
                ? `Finished in ${s.project_name}`
                : "Turn finished",
              tag: `${key}:completed:${completionSeq}`,
            });
          }
        }
      }

      prevSessionActivity.set(key, {
        inFlight,
        waitingId,
        error: turnError,
        lastCompletedTurnId,
        completionSeq,
        failureNotified,
        failureSeq,
      });
    }
  }
  type FailedStoreWrite = {
    namespace: ClientStoreNamespace;
    key: string;
    value: unknown | null;
    error: string;
    seq: number;
  };
  let nextStoreWriteSeq = 0;
  const latestStoreWriteSeq = new Map<string, number>();
  const storeWriteTails = new Map<string, Promise<void>>();
  const storeWriteFailures = new Map<string, FailedStoreWrite>();
  const isDraftStoreNamespace = (
    ns: ClientStoreNamespace,
  ): ns is DraftNamespace =>
    ns === "prompt_drafts" ||
    ns === "interview_drafts" ||
    ns === "comment_drafts";
  const rawPutStoreEntry = (
    namespace: ClientStoreNamespace,
    key: string,
    value: unknown | null,
  ): Promise<void> => {
    if (!rpcRef) return Promise.resolve();
    return rpcRef({
      type: "put_client_store_entry",
      namespace,
      key,
      value,
    }).then(() => undefined);
  };
  const enqueueStoreWrite = (
    namespace: ClientStoreNamespace,
    key: string,
    value: unknown | null,
  ): Promise<void> => {
    if (!rpcRef) return Promise.resolve();
    if (isDraftStoreNamespace(namespace)) {
      return enqueueDraftStoreWrite(namespace, key, value);
    }
    const callFn = rpcRef;
    const queueKey = `${namespace}\0${key}`;
    const seq = ++nextStoreWriteSeq;
    latestStoreWriteSeq.set(queueKey, seq);
    storeWriteFailures.delete(queueKey);
    const prev = storeWriteTails.get(queueKey) ?? Promise.resolve();
    const dispatch = () =>
      callFn({
        type: "put_client_store_entry",
        namespace,
        key,
        value,
      }).then(
        () => {
          if (latestStoreWriteSeq.get(queueKey) === seq) {
            storeWriteFailures.delete(queueKey);
          }
        },
        (err) => {
          const detail = formatError(err, "Store write failed");
          if (latestStoreWriteSeq.get(queueKey) === seq) {
            storeWriteFailures.set(queueKey, {
              namespace,
              key,
              value,
              error: detail,
              seq,
            });
          }
          throw err;
        },
      );
    const run = prev.then(dispatch, dispatch);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    storeWriteTails.set(queueKey, tail);
    void tail.finally(() => {
      if (storeWriteTails.get(queueKey) === tail) {
        storeWriteTails.delete(queueKey);
      }
    });
    return run;
  };
  const writeDraftStore = (key: string, value: unknown | null) =>
    rawPutStoreEntry("prompt_drafts", key, value);
  let fleetEventEpoch = 0;
  const [configWatcherStatus, setConfigWatcherStatus] =
    createSignal<ConfigWatcherStatus | null>(null);
  const [storeRecoveryWarnings, setStoreRecoveryWarnings] = createSignal<
    StoreRecoveryWarning[]
  >([]);
  const [storePersistenceWarnings, setStorePersistenceWarnings] = createSignal<
    StorePersistenceWarning[]
  >([]);
  const [updateState, setUpdateState] =
    createSignal<UpdateStateSnapshot | null>(null);
  let inFlightUpdateStateFetch: Promise<UpdateStateSnapshot> | null = null;
  let inFlightUpdateStateAuthoritative = false;
  function applyUpdateState(
    snap: UpdateStateSnapshot | null | undefined,
    authoritative = false,
  ): void {
    if (disposed || !snap || typeof snap.status !== "string") return;
    setUpdateState((prev) =>
      authoritative || shouldApplyUpdateState(prev, snap) ? snap : prev,
    );
  }
  function fetchUpdateState(
    authoritative = false,
  ): Promise<UpdateStateSnapshot> {
    if (authoritative) inFlightUpdateStateAuthoritative = true;
    if (inFlightUpdateStateFetch) return inFlightUpdateStateFetch;
    if (!rpcRef) {
      inFlightUpdateStateAuthoritative = false;
      return Promise.reject(new Error("Not connected to bridge."));
    }
    const shared = rpcRef({ type: "get_update_state" })
      .then((snap) => {
        applyUpdateState(snap, inFlightUpdateStateAuthoritative);
        return snap;
      })
      .finally(() => {
        if (inFlightUpdateStateFetch === shared) {
          inFlightUpdateStateFetch = null;
          inFlightUpdateStateAuthoritative = false;
        }
      });
    inFlightUpdateStateFetch = shared;
    return shared;
  }
  let hostsEventEpoch = 0;
  let configWatcherEventEpoch = 0;
  const inFlightSnapshotBuffers = new Map<
    string,
    Set<BridgeEvent[]>
  >();

  async function subscribeWithEventReplay(
    targetId: string,
    shouldApply: () => boolean,
    targetGen: number,
    explicitOwner?: SubscriptionOwner | null,
  ): Promise<void> {
    if (disposed || !rpcRef || !targetId || targetId.startsWith("new:")) return;
    const waitedForBootstrap = isReconnectBootstrapPending();
    if (waitedForBootstrap) {
      const ready = await awaitFreshReconnectBootstrap();
      if (!ready || disposed || !shouldApply()) return;
    }
    const subHandle = currentSub;
    if (
      !subHandle ||
      subHandle.id !== targetId ||
      subHandle.rev !== targetGen
    ) {
      return;
    }
    const owner = ownerForReplay(targetId, targetGen, explicitOwner);
    if (!owner) return;
    const startEpoch = recoveryEpoch;
    const existingInFlight = subHandle.inFlight;
    if (
      existingInFlight &&
      existingInFlight.epoch === startEpoch &&
      existingInFlight.owner.client_epoch === owner.client_epoch &&
      existingInFlight.owner.generation === owner.generation
    ) {
      existingInFlight.shouldApplyFns.add(shouldApply);
      return existingInFlight.promise;
    }
    if (waitedForBootstrap && subHandle.lastCompletedEpoch === startEpoch) {
      return;
    }
    const shouldApplyFns = new Set<() => boolean>([shouldApply]);
    const buffer: BridgeEvent[] = [];
    let setForId = inFlightSnapshotBuffers.get(targetId);
    if (!setForId) {
      setForId = new Set();
      inFlightSnapshotBuffers.set(targetId, setForId);
    }
    setForId.add(buffer);
    const snapshotStartTick = getRecallAmbiguityTick();
    let run!: Promise<void>;
    run = (async () => {
      try {
        const snap = await rpcRef!({
          type: "subscribe_session",
          session_key: targetId,
          client_epoch: owner.client_epoch,
          generation: owner.generation,
        });
        if (
          disposed ||
          startEpoch !== recoveryEpoch ||
          snap?.session_key !== targetId ||
          !Array.from(shouldApplyFns).some((fn) => fn())
        ) {
          return;
        }
        batch(() => {
          replace(targetId, snap, { deferAmbiguousReconcile: true });
          cacheProjectCatalog(targetId, snap.catalog, snap);
          for (const ev of buffer) {
            if ("session_key" in ev && ev.session_key === targetId) {
              applySessionEvent(targetId, ev, true);
              if (ev.type === "session_snapshot_replaced") {
                cacheProjectCatalog(targetId, ev.snapshot.catalog, ev.snapshot);
              } else if (ev.type === "session_catalog_updated") {
                cacheProjectCatalog(targetId, ev.catalog, views[targetId]);
              }
            }
          }
          const finalQueued = views[targetId]?.queued_inputs ?? [];
          let finalQueueRevision: number | undefined;
          for (const q of finalQueued) {
            if (typeof q.queue_revision === "number") {
              finalQueueRevision =
                finalQueueRevision === undefined
                  ? q.queue_revision
                  : Math.max(finalQueueRevision, q.queue_revision);
            }
          }
          reconcileAmbiguousRecallQueueItems(
            targetId,
            finalQueued.map((q) => q.id),
            {
              snapshotStartTick,
              queueRevision: finalQueueRevision,
            },
          );
          setReadySubscription({
            id: targetId,
            gen: targetGen,
            epoch: startEpoch,
          });
        });
        subHandle.lastCompletedEpoch = startEpoch;
        if (!lagRecoveryInFlight && lagRetryTimer === undefined) {
          setRecoveryFailure("");
        }
        clearHistoryPagingError(targetId);
      } finally {
        if (subHandle.inFlight?.promise === run) {
          subHandle.inFlight = null;
        }
        setForId!.delete(buffer);
        if (setForId!.size === 0) {
          inFlightSnapshotBuffers.delete(targetId);
        }
      }
    })();
    subHandle.inFlight = {
      epoch: startEpoch,
      owner,
      shouldApplyFns,
      promise: run,
    };
    return run;
  }

  let disposed = false;

  let bootstrapNeededEpoch = 0;
  let bootstrapSyncedEpoch = 0;
  let bootstrapRefreshInFlight = false;
  let bootstrapRefreshPromise: Promise<void> | null = null;
  let bootstrapRetryTimer: number | undefined;
  let bootstrapRetryDelayMs = 200;
  let pendingBootstrapBeforeRecoveryEpoch = 0;

  function isReconnectBootstrapPending(): boolean {
    return bootstrapSyncedEpoch < pendingBootstrapBeforeRecoveryEpoch;
  }

  async function awaitFreshReconnectBootstrap(): Promise<boolean> {
    if (!isReconnectBootstrapPending()) return true;
    if (bootstrapRefreshPromise) {
      await bootstrapRefreshPromise;
    } else if (bootstrapSyncedEpoch < bootstrapNeededEpoch) {
      await startBootstrapRefreshLoop();
    }
    return !disposed && !isReconnectBootstrapPending();
  }

  function scheduleBootstrapRetry(message: string) {
    if (disposed) return;
    setBootstrapFailure(message);
    const delay = bootstrapRetryDelayMs;
    bootstrapRetryDelayMs = Math.min(4000, bootstrapRetryDelayMs * 2);
    clearTimeout(bootstrapRetryTimer);
    bootstrapRetryTimer = window.setTimeout(() => {
      bootstrapRetryTimer = undefined;
      if (
        !disposed &&
        bootstrapSyncedEpoch < bootstrapNeededEpoch &&
        !bootstrapRefreshInFlight
      ) {
        void startBootstrapRefreshLoop();
      }
    }, delay);
  }

  function startBootstrapRefreshLoop(): Promise<void> {
    if (bootstrapRefreshPromise) return bootstrapRefreshPromise;
    const p = runBootstrapRefreshLoop().finally(() => {
      if (bootstrapRefreshPromise === p) {
        bootstrapRefreshPromise = null;
      }
    });
    bootstrapRefreshPromise = p;
    return p;
  }

  function requestBootstrapRefresh(): number {
    if (disposed) return bootstrapNeededEpoch;
    bootstrapNeededEpoch += 1;
    clearTimeout(bootstrapRetryTimer);
    bootstrapRetryTimer = undefined;
    void startBootstrapRefreshLoop();
    return bootstrapNeededEpoch;
  }

  async function runBootstrapRefreshLoop() {
    if (disposed || !rpcRef) return;
    bootstrapRefreshInFlight = true;
    try {
      while (!disposed && bootstrapSyncedEpoch < bootstrapNeededEpoch) {
        const targetEpoch = bootstrapNeededEpoch;
        const fleetStart = fleetEventEpoch;
        const hostsStart = hostsEventEpoch;
        const configWatcherStart = configWatcherEventEpoch;
        try {
          const res = await rpcRef({ type: "get_bootstrap" });
          if (disposed) {
            break;
          }
          adoptInstanceClientEpoch(res.client_epoch, res.backend_incarnation_id);
          if (targetEpoch < bootstrapNeededEpoch) {
            continue;
          }
          let settled: ArchiveSettledEvent[] = [];
          batch(() => {
            if (fleetEventEpoch === fleetStart) {
              fleetEventEpoch += 1;
              const fleet = reconcileFleetUpdate(
                res.sessions ?? [],
                res.archived_recent ?? [],
              );
              settled = fleet.settled;
              observeSessionNotifications(fleet.sessions, false);
              update(
                "sessions",
                reconcile(fleet.sessions, { key: "session_key" }),
              );
              update("archive", fleet.archive);
            }
            if (hostsEventEpoch === hostsStart) {
              hostsEventEpoch += 1;
              update("hosts", reconcile(res.hosts ?? [], { key: "host_id" }));
            }
            if (configWatcherEventEpoch === configWatcherStart) {
              configWatcherEventEpoch += 1;
              setConfigWatcherStatus(res.config_watcher_status ?? null);
            }
            if (Array.isArray(res.store_recovery_warnings)) {
              setStoreRecoveryWarnings(res.store_recovery_warnings);
            }
            setStorePersistenceWarnings(res.store_persistence_warnings ?? []);
          });
          notifyArchiveSettled(settled);
          pruneStaleSessionTerminals();
          bootstrapSyncedEpoch = Math.max(bootstrapSyncedEpoch, targetEpoch);
          if (
            bootstrapSyncedEpoch >= bootstrapNeededEpoch &&
            bootstrapRetryTimer === undefined
          ) {
            bootstrapRetryDelayMs = 200;
            setBootstrapFailure("");
          }
          if (!isReconnectBootstrapPending()) {
            flushPendingUnsubscribes();
          }
          if (
            pendingBootstrapBeforeRecoveryEpoch > 0 &&
            bootstrapSyncedEpoch >= pendingBootstrapBeforeRecoveryEpoch &&
            lagRetryTimer !== undefined
          ) {
            triggerSessionRecovery();
          }
        } catch (err) {
          if (disposed) {
            break;
          }
          if (targetEpoch < bootstrapNeededEpoch) {
            continue;
          }
          scheduleBootstrapRetry(
            "Bridge lagged; retrying sync… " + formatError(err),
          );
          break;
        }
      }
    } finally {
      bootstrapRefreshInFlight = false;
    }
  }

  let lagRecoveryInFlight = false;
  let lagRerunRequestedEpoch = 0;
  let lagRetryTimer: number | undefined;
  let lagRetryDelayMs = 200;

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(lagRetryTimer);
    lagRetryTimer = undefined;
    clearTimeout(bootstrapRetryTimer);
    bootstrapRetryTimer = undefined;
    inFlightSnapshotBuffers.clear();
    pendingUnsubscribes.length = 0;
  }

  function hasPendingLagRerun(): boolean {
    return (
      lagRerunRequestedEpoch > 0 && lagRerunRequestedEpoch >= recoveryEpoch
    );
  }

  function scheduleRecoveryRetry(
    message: string,
    scheduledEpoch = recoveryEpoch,
    scheduledGeneration?: number,
  ) {
    if (disposed || scheduledEpoch !== recoveryEpoch) return;
    setRecoveryFailure(message);
    const delay = lagRetryDelayMs;
    lagRetryDelayMs = Math.min(4000, lagRetryDelayMs * 2);
    clearTimeout(lagRetryTimer);
    lagRetryTimer = window.setTimeout(() => {
      lagRetryTimer = undefined;
      if (disposed || scheduledEpoch !== recoveryEpoch) {
        return;
      }
      if (scheduledGeneration !== undefined && scheduledGeneration !== generation) {
        lagRetryDelayMs = 200;
        if (readySubscription()) setRecoveryFailure("");
        return;
      }
      triggerSessionRecovery();
    }, delay);
  }

  function triggerSessionRecovery() {
    if (disposed) return;
    clearTimeout(lagRetryTimer);
    lagRetryTimer = undefined;
    const reqEpoch = invalidateReadiness();
    if (lagRecoveryInFlight) {
      lagRerunRequestedEpoch = reqEpoch;
      return;
    }
    void runLagRecoveryLoop();
  }

  function triggerLagRecovery() {
    if (disposed) return;
    requestBootstrapRefresh();
    triggerSessionRecovery();
  }

  function triggerReconnectRecovery() {
    if (disposed) return;
    connectionSeq += 1;
    const bootTarget = requestBootstrapRefresh();
    pendingBootstrapBeforeRecoveryEpoch = Math.max(
      pendingBootstrapBeforeRecoveryEpoch,
      bootTarget,
    );
    triggerSessionRecovery();
  }

  async function runLagRecoveryLoop() {
    if (disposed || !rpcRef) return;
    lagRecoveryInFlight = true;
    try {
      do {
        if (disposed) break;
        lagRerunRequestedEpoch = 0;
        let iterEpoch = invalidateReadiness();

        if (bootstrapSyncedEpoch < pendingBootstrapBeforeRecoveryEpoch) {
          if (bootstrapRefreshPromise) {
            await bootstrapRefreshPromise;
          } else if (bootstrapSyncedEpoch < bootstrapNeededEpoch) {
            await startBootstrapRefreshLoop();
          }
          if (disposed) break;
          if (hasPendingLagRerun()) {
            continue;
          }
          if (bootstrapSyncedEpoch < pendingBootstrapBeforeRecoveryEpoch) {
            if (iterEpoch === recoveryEpoch) {
              scheduleRecoveryRetry(
                "Waiting for fresh session ownership after reconnect…",
                iterEpoch,
              );
            }
            break;
          }
        }

        const target = active();
        const targetGen = generation;

        try {
          void fetchUpdateState(true).catch(() => {});
          if (target && !target.startsWith("new:")) {
            await subscribeWithEventReplay(
              target,
              () =>
                active() === target &&
                generation === targetGen &&
                !hasPendingLagRerun(),
              targetGen,
            );
          }
          if (disposed) break;
          if (
            !hasPendingLagRerun() &&
            iterEpoch === recoveryEpoch &&
            active() !== target &&
            active() &&
            !active().startsWith("new:")
          ) {
            // Session switched mid-recovery: verify the newly active session also has an up-to-date snapshot.
            const switched = active();
            const switchedGen = generation;
            iterEpoch = invalidateReadiness();
            await subscribeWithEventReplay(
              switched,
              () =>
                active() === switched &&
                generation === switchedGen &&
                !hasPendingLagRerun(),
              switchedGen,
            );
          }
          if (disposed) break;
          if (
            !hasPendingLagRerun() &&
            iterEpoch === recoveryEpoch &&
            lagRetryTimer === undefined
          ) {
            lagRetryDelayMs = 200;
            setRecoveryFailure("");
            clearAllHistoryPagingErrors();
          }
        } catch (err) {
          if (disposed) {
            break;
          }
          if (hasPendingLagRerun()) {
            continue;
          }
          if (iterEpoch === recoveryEpoch) {
            scheduleRecoveryRetry(
              "Bridge lagged; retrying sync… " + formatError(err),
              iterEpoch,
            );
          }
          break;
        }
      } while (!disposed && hasPendingLagRerun());
    } finally {
      lagRerunRequestedEpoch = 0;
      lagRecoveryInFlight = false;
    }
  }

  const events = (e: BridgeEvent) => {
    if (disposed) return;
    if (e.type === "bridge_lagged") {
      triggerLagRecovery();
      return;
    }
    if (e.type === "hosts_updated") {
      hostsEventEpoch += 1;
      update("hosts", reconcile(e.hosts ?? [], { key: "host_id" }));
      return;
    }
    if (e.type === "config_watcher_status") {
      configWatcherEventEpoch += 1;
      setConfigWatcherStatus({
        active: e.active,
        config_path: e.config_path ?? null,
        error: e.error ?? null,
      });
      return;
    }
    if (e.type === "store_persistence_warning") {
      const affected = e.affected_data;
      const message = e.message?.trim() || "";
      setStorePersistenceWarnings((prev) => {
        const rest = prev.filter((w) => w.affected_data !== affected);
        return message
          ? [...rest, { affected_data: affected, message }]
          : rest;
      });
      return;
    }
    if (e.type === "update_state_changed") {
      applyUpdateState(e.state);
      return;
    }
    if (e.type === "sessions_updated") {
      fleetEventEpoch += 1;
      const fleet = reconcileFleetUpdate(
        e.sessions ?? [],
        e.archived_recent ?? [],
      );
      observeSessionNotifications(fleet.sessions, false);
      update("sessions", reconcile(fleet.sessions, { key: "session_key" }));
      update("archive", fleet.archive);
      notifyArchiveSettled(fleet.settled);
      pruneStaleSessionTerminals();
      return;
    }
    if (e.type === "notification_activated") {
      try {
        window.focus();
      } catch {
        // Ignore window focus restrictions.
      }
      notificationFocusCb?.(e.session_key);
      return;
    }
    if (e.type === "menu_action") {
      menuActionCb?.(e.action, e.probe_gen);
      return;
    }
    if (e.type === "prompt_acknowledged") {
      if (e.disposition === "accepted" || e.disposition === "queued")
        reconcileAcceptedDraft(
          e.session_key,
          e.client_draft_id,
          writeDraftStore,
        );
      return;
    }
    if (!("session_key" in e)) return;
    const buffers = inFlightSnapshotBuffers.get(e.session_key);
    const hasInFlightRefresh = Boolean(buffers && buffers.size > 0);
    if (buffers) {
      for (const buf of buffers) buf.push(e);
    }
    if (active() !== e.session_key) return;
    applySessionEvent(e.session_key, e, false, {
      deferAmbiguousReconcile: hasInFlightRefresh,
    });
    if (e.type === "session_snapshot_replaced") {
      cacheProjectCatalog(e.session_key, e.snapshot.catalog, e.snapshot);
    } else if (e.type === "session_catalog_updated") {
      cacheProjectCatalog(e.session_key, e.catalog, views[e.session_key]);
    }
  };
  const [bridgeState, setBridgeState] =
    createSignal<BridgeConnectionState>("connected");
  const call = await connect(events, setTransportFailure, {
    onConnectionState: (state) => {
      if (state !== "connected") {
        invalidateReadiness();
      }
      setBridgeState(state);
    },
    onReconnected: () => {
      if (disposed) return;
      void triggerReconnectRecovery();
      void reconcileTerminalsOnReconnect(call);
    },
    onDisposed: dispose,
  });
  const [pendingPrompts, setPendingPrompts] = createStore<
    Record<string, number | undefined>
  >({});
  const callWithPromptTime: Rpc = (request) => {
    if (request.type !== "send_prompt") return call(request);
    const id = request.session_key;
    const sentAt = Date.now();
    setPendingPrompts(id, sentAt);
    return call(request)
      .then((response) => {
        update(
          "sessions",
          (s) => s.session_key === id,
          "last_user_prompt_at_ms",
          (ms) => Math.max(ms ?? 0, sentAt),
        );
        return response;
      })
      .finally(() => {
        if (pendingPrompts[id] === sentAt) setPendingPrompts(id, undefined);
      });
  };
  type Prefs = ClientStoreSnapshot["preferences"];
  type PrefKey = keyof Prefs;
  type CommittedPrefEntry = {
    version: number;
    existed: boolean;
    value: unknown;
  };
  type PendingPrefWrite = {
    version: number;
    value: unknown;
    writeId?: number;
  };
  type FailedPrefWrite =
    | {
        kind: "pref";
        key: PrefKey;
        value: ClientStoreSnapshot["preferences"][PrefKey];
        error: string;
        version: number;
      }
    | {
        kind: "ssh_hosts";
        hosts: SshHostInput[];
        error: string;
        version: number;
        writeId?: number;
      };
  const committedPrefs = new Map<PrefKey, CommittedPrefEntry>();
  const pendingPrefWrites = new Map<PrefKey, PendingPrefWrite[]>();
  const prefWriteFailures = new Map<PrefKey, FailedPrefWrite>();
  const cancelledPrefWriteIds = new Map<PrefKey, Set<number>>();
  function isPrefWriteCancelled(
    field: PrefKey,
    writeId: number | undefined,
  ): boolean {
    return (
      writeId !== undefined &&
      Boolean(cancelledPrefWriteIds.get(field)?.has(writeId))
    );
  }
  let nextPrefVersion = 0;
  let prefWriteTail: Promise<void> = Promise.resolve();
  function enqueuePrefWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = prefWriteTail.then(task, task);
    prefWriteTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  function recordCommittedPrefs(snapshot: Prefs) {
    committedPrefs.clear();
    pendingPrefWrites.clear();
    for (const k of Object.keys(snapshot) as PrefKey[]) {
      committedPrefs.set(k, {
        version: 0,
        existed: true,
        value: snapshot[k],
      });
    }
  }
  function syncPrefFields(keys: PrefKey[]) {
    setPreferencesSignal((cur) => {
      let changed = false;
      const next: Record<string, unknown> = { ...cur };
      for (const k of keys) {
        const committed = committedPrefs.get(k);
        const committedVersion = committed?.version ?? 0;
        const pending = pendingPrefWrites.get(k);
        let winner: { existed: boolean; value: unknown };
        if (
          pending &&
          pending.length > 0 &&
          pending[pending.length - 1]!.version > committedVersion
        ) {
          winner = {
            existed: true,
            value: pending[pending.length - 1]!.value,
          };
        } else if (committed) {
          winner = { existed: committed.existed, value: committed.value };
        } else {
          winner = { existed: false, value: undefined };
        }
        const curExisted = Object.prototype.hasOwnProperty.call(next, k);
        if (winner.existed) {
          if (!curExisted || !Object.is(next[k], winner.value)) {
            next[k] = winner.value;
            changed = true;
          }
        } else if (curExisted) {
          delete next[k];
          changed = true;
        }
      }
      return changed ? (next as Prefs) : cur;
    });
  }
  async function configureSshHosts(
    hosts: SshHostInput[],
    opts?: { writeId?: number },
  ) {
    const writeId = opts?.writeId;
    if (isPrefWriteCancelled("ssh_hosts", writeId)) {
      return;
    }
    const v = ++nextPrefVersion;
    if (!committedPrefs.has("ssh_hosts")) {
      const cur = preferences();
      committedPrefs.set("ssh_hosts", {
        version: 0,
        existed: Object.prototype.hasOwnProperty.call(cur, "ssh_hosts"),
        value: cur.ssh_hosts,
      });
    }
    let list = pendingPrefWrites.get("ssh_hosts");
    if (!list) {
      list = [];
      pendingPrefWrites.set("ssh_hosts", list);
    }
    list.push({ version: v, value: hosts, writeId });
    syncPrefFields(["ssh_hosts"]);
    const removePending = () => {
      const pending = pendingPrefWrites.get("ssh_hosts");
      if (!pending) return;
      const idx = pending.findIndex((entry) => entry.version === v);
      if (idx >= 0) pending.splice(idx, 1);
      if (pending.length === 0) pendingPrefWrites.delete("ssh_hosts");
    };
    try {
      const res = await enqueuePrefWrite(async () => {
        if (isPrefWriteCancelled("ssh_hosts", writeId)) {
          removePending();
          syncPrefFields(["ssh_hosts"]);
          return null;
        }
        return await call({ type: "configure_ssh_hosts", hosts });
      });
      if (res === null) {
        removePending();
        syncPrefFields(["ssh_hosts"]);
        return;
      }
      prefWriteFailures.delete("ssh_hosts");
      removePending();
      const committed = committedPrefs.get("ssh_hosts");
      if (!committed || v >= committed.version) {
        committedPrefs.set("ssh_hosts", {
          version: v,
          existed: true,
          value: hosts,
        });
        hostsEventEpoch += 1;
        update("hosts", reconcile(res.hosts ?? [], { key: "host_id" }));
      }
      syncPrefFields(["ssh_hosts"]);
      return res;
    } catch (err) {
      const detail = formatError(err, "Preference write failed");
      if (isPrefWriteCancelled("ssh_hosts", writeId)) {
        const existing = prefWriteFailures.get("ssh_hosts");
        if (existing?.kind === "ssh_hosts" && existing.writeId === writeId) {
          prefWriteFailures.delete("ssh_hosts");
        }
      } else {
        prefWriteFailures.set("ssh_hosts", {
          kind: "ssh_hosts",
          hosts,
          error: detail,
          version: v,
          writeId,
        });
      }
      removePending();
      syncPrefFields(["ssh_hosts"]);
      throw err;
    }
  }
  function reconnectNow() {
    invalidateReadiness();
    if (bridgeState() !== "connected") {
      reconnectBridgeNow();
      return;
    }
    void triggerLagRecovery();
  }
  async function installSshHelper(hostId: string) {
    const res = await call({ type: "install_ssh_helper", host_id: hostId });
    const idx = rows.hosts.findIndex((h) => h.host_id === res.host_id);
    if (idx >= 0) {
      update("hosts", idx, "helper_status", res.helper_status);
    }
  }
  async function recheckSshHelper(hostId: string) {
    const res = await call({ type: "recheck_ssh_helper", host_id: hostId });
    const idx = rows.hosts.findIndex((h) => h.host_id === res.host_id);
    if (idx >= 0) {
      update("hosts", idx, "helper_status", res.helper_status);
    }
  }

  async function reconnectHost(hostId: string) {
    if (bridgeState() !== "connected") {
      reconnectBridgeNow();
      return;
    }
    if (!hostId || hostId === "local") {
      void triggerLagRecovery();
      return;
    }
    const targetAlias = hostId.replace(/^ssh:/, "");
    const prefHosts = preferences().ssh_hosts;
    const configs = new Map<string, SshHostInput>();
    for (const cfg of prefHosts ?? []) {
      configs.set(cfg.alias, cfg);
    }
    if (!targetAlias) {
      throw new Error(`Host "${hostId}" is no longer configured.`);
    }
    if (Array.isArray(prefHosts)) {
      if (!configs.has(targetAlias)) {
        throw new Error(`Host "${targetAlias}" is no longer configured.`);
      }
    } else {
      const knownRuntimeHost = rows.hosts.some(
        (h) =>
          !h.is_local &&
          (h.host_id === hostId ||
            h.ssh_target === targetAlias ||
            h.label === targetAlias),
      );
      if (!knownRuntimeHost) {
        throw new Error(`Host "${targetAlias}" is no longer configured.`);
      }
      configs.set(targetAlias, { alias: targetAlias });
    }
    const list = [...configs.values()];
    if (list.length === 0) {
      void triggerLagRecovery();
      return;
    }
    await configureSshHosts(list);
    const cur = active();
    if (cur && !cur.startsWith("new:") && cur.startsWith(hostId + ":")) {
      const curGen = generation;
      const curEpoch = invalidateReadiness();
      try {
        await subscribeWithEventReplay(
          cur,
          () => cur === active() && curGen === generation,
          curGen,
        );
        if (
          cur === active() &&
          curGen === generation &&
          curEpoch === recoveryEpoch
        ) {
          clearTimeout(lagRetryTimer);
          lagRetryTimer = undefined;
          lagRetryDelayMs = 200;
          setRecoveryFailure("");
          clearHistoryPagingError(cur);
        }
      } catch (err) {
        if (
          cur === active() &&
          curGen === generation &&
          curEpoch === recoveryEpoch
        ) {
          scheduleRecoveryRetry(
            "Session sync failed after host reconnect; retrying… " + formatError(err),
            curEpoch,
          );
        }
      }
    }
  }
  rpcRef = call;
  if (disposed) {
    throw new Error("Live client disposed during initialization");
  }
  const bootSyncedStart = bootstrapSyncedEpoch;
  const bootFleetStart = fleetEventEpoch;
  const bootHostsStart = hostsEventEpoch;
  const bootConfigWatcherStart = configWatcherEventEpoch;
  const boot = await call({ type: "get_bootstrap" });
  if (disposed) {
    throw new Error("Live client disposed during bootstrap");
  }
  adoptInstanceClientEpoch(boot.client_epoch, boot.backend_incarnation_id);
  setExternalOpener(async (url) => {
    await call({ type: "open_external_url", url });
  });
  if (boot.client_store?.preferences) {
    setPreferencesSignal(boot.client_store.preferences);
    recordCommittedPrefs(boot.client_store.preferences);
  } else {
    recordCommittedPrefs(preferences());
  }
  batch(() => {
    if (
      bootstrapSyncedEpoch === bootSyncedStart &&
      fleetEventEpoch === bootFleetStart
    ) {
      const bootFleet = reconcileFleetUpdate(
        boot.sessions ?? [],
        boot.archived_recent ?? [],
      );
      observeSessionNotifications(bootFleet.sessions, true);
      update("sessions", bootFleet.sessions);
      update("archive", bootFleet.archive);
    }
    if (
      bootstrapSyncedEpoch === bootSyncedStart &&
      hostsEventEpoch === bootHostsStart
    ) {
      update("hosts", reconcile(boot.hosts ?? [], { key: "host_id" }));
    }
    if (
      bootstrapSyncedEpoch === bootSyncedStart &&
      configWatcherEventEpoch === bootConfigWatcherStart
    ) {
      setConfigWatcherStatus(boot.config_watcher_status ?? null);
    }
    setStoreRecoveryWarnings(boot.store_recovery_warnings ?? []);
    setStorePersistenceWarnings(boot.store_persistence_warnings ?? []);
  });
  hydrateClientStore(boot.client_store);
  hydrateDraftRegistry(boot.client_store, (namespace, key, value) =>
    rawPutStoreEntry(namespace, key, value),
  );
  setRecoveryWriter((key, snapshot) =>
    rawPutStoreEntry("dirty_buffers", key, snapshot),
  );
  hydrateDirtyBuffers(boot.client_store?.dirty_buffers);
  void fetchUpdateState(false).catch(() => {});
  const putStore: Live["putStore"] = (namespace, key, value) =>
    enqueueStoreWrite(namespace, key, value);
  const savePrefs: Live["savePrefs"] = async (patch) => {
    const keys = Object.keys(patch) as PrefKey[];
    const versions = new Map<PrefKey, number>();
    for (const k of keys) {
      const v = ++nextPrefVersion;
      versions.set(k, v);
      if (!committedPrefs.has(k)) {
        const cur = preferences();
        committedPrefs.set(k, {
          version: 0,
          existed: Object.prototype.hasOwnProperty.call(cur, k),
          value: cur[k],
        });
      }
      let list = pendingPrefWrites.get(k);
      if (!list) {
        list = [];
        pendingPrefWrites.set(k, list);
      }
      list.push({ version: v, value: patch[k] });
    }
    syncPrefFields(keys);
    const removePending = () => {
      for (const k of keys) {
        const v = versions.get(k)!;
        const list = pendingPrefWrites.get(k);
        if (!list) continue;
        const idx = list.findIndex((entry) => entry.version === v);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) pendingPrefWrites.delete(k);
      }
    };
    try {
      await enqueuePrefWrite(() =>
        call({ type: "save_preferences", preferences: patch }),
      );
      for (const k of keys) {
        prefWriteFailures.delete(k);
      }
      removePending();
      for (const k of keys) {
        const v = versions.get(k)!;
        const committed = committedPrefs.get(k);
        if (!committed || v > committed.version) {
          committedPrefs.set(k, {
            version: v,
            existed: true,
            value: patch[k],
          });
        }
      }
      syncPrefFields(keys);
    } catch (err) {
      const detail = formatError(err, "Preference write failed");
      for (const k of keys) {
        prefWriteFailures.set(k, {
          kind: "pref",
          key: k,
          value: patch[k],
          error: detail,
          version: versions.get(k)!,
        });
      }
      removePending();
      syncPrefFields(keys);
      throw err;
    }
  };
  setKeySync((overrides) => {
    void savePrefs({ keymap_overrides: overrides }).catch(() => {});
  });
  const pinnedProjects = () => preferences().pinned_projects ?? [];
  let promotedCb: ((draftId: string, realId: string) => void) | undefined;
  const isDraftSessionRetainable = (
    d: Pick<RuntimeDraftSession, "id" | "explicitTitle">,
  ) =>
    isDraftPayloadNonEmpty(getPromptDraft(d.id)) ||
    !!d.explicitTitle ||
    hasSessionDirtyOrSavingBuffers(d.id) ||
    hasSessionCommentDrafts(d.id) ||
    hasPendingRecoveryMigrationFrom(d.id);
  const initialDrafts = getStoredDraftSessions().filter(
    (d) =>
      d &&
      typeof d.id === "string" &&
      d.id.startsWith("new:") &&
      isDraftSessionRetainable(d),
  );
  const [drafts, setDrafts] = createSignal<RuntimeDraftSession[]>(initialDrafts);
  const [archivedDrafts, setArchivedDrafts] = createSignal<
    ArchivedLocalDraft[]
  >([]);
  readDraftIds = () => drafts().map((d) => d.id);
  const pendingMigrationSources = new Map<string, RuntimeDraftSession>();
  function persistDraftSessions(list: RuntimeDraftSession[] = drafts()) {
    const combined = [...list];
    const seenIds = new Set(combined.map((d) => d.id));
    for (const retained of pendingMigrationSources.values()) {
      if (!seenIds.has(retained.id)) {
        combined.push(retained);
        seenIds.add(retained.id);
      }
    }
    const clean: StoredDraftSession[] = combined
      .filter((d) => isDraftSessionRetainable(d))
      .map((d) => ({
        id: d.id,
        createdAtMs: d.createdAtMs,
        hostId: d.hostId,
        hostLabel: d.hostLabel,
        projectPath: d.projectPath,
        projectName: d.projectName,
        title:
          d.explicitTitle || draftPayloadSnippet(d.id) || "New conversation",
        explicitTitle: d.explicitTitle ?? null,
        ...(d.explicitModel ? { explicitModel: d.explicitModel } : {}),
        ...(d.explicitEffort ? { explicitEffort: d.explicitEffort } : {}),
        ...(d.explicitFacet ? { explicitFacet: d.explicitFacet } : {}),
      }));
    saveStoredDraftSessions(clean, writeDraftStore);
  }
  function ensureDraftSessionPersisted(sessionKey: string) {
    if (!sessionKey.startsWith("new:")) return;
    if (!drafts().some((d) => d.id === sessionKey)) return;
    if (getStoredDraftSessions().some((d) => d.id === sessionKey)) return;
    persistDraftSessions(drafts());
  }
  const unsubDirtySession = subscribeDirtySession(ensureDraftSessionPersisted);
  const unsubCommentDraftSession = onCommentDraftSessionChange(
    ensureDraftSessionPersisted,
  );
  async function finalizeDraftMigrationSource(
    draftId: string,
    realKey: string,
    sourceEntry: RuntimeDraftSession,
    commentsPersisted: Promise<void>,
    requiresDestPersistence: boolean,
    migrationWriteSeq?: number,
  ) {
    const finishWhenRecoverySettled = async () => {
      await commentsPersisted;
      if (hasPendingRecoveryMigrationFrom(draftId)) {
        pendingMigrationSources.set(realKey, {
          ...sourceEntry,
          launching: false,
        });
        persistDraftSessions(drafts());
        onRecoveryMigrationSettled(draftId, () => {
          if (pendingMigrationSources.get(realKey)?.id === draftId) {
            pendingMigrationSources.delete(realKey);
            removeDraftStorage(draftId);
            persistDraftSessions(drafts());
          }
        });
        return;
      }
      if (pendingMigrationSources.get(realKey)?.id === draftId) {
        pendingMigrationSources.delete(realKey);
      }
      removeDraftStorage(draftId);
      persistDraftSessions(drafts());
    };
    if (!requiresDestPersistence) {
      void finishWhenRecoverySettled();
      return;
    }
    const targetSeq =
      migrationWriteSeq ?? getLatestDraftWriteSeq("prompt_drafts", realKey);
    const persisted = await awaitDraftPersistence(realKey, targetSeq);
    if (
      persisted &&
      getConfirmedDraftWriteSeq("prompt_drafts", realKey) >= targetSeq
    ) {
      void finishWhenRecoverySettled();
      return;
    }
    // Destination write failed or has not yet been confirmed: retain source draft intact in durable storage & storedDraftSessions
    // until a subsequent retry or superseding save on realKey succeeds.
    pendingMigrationSources.set(realKey, { ...sourceEntry, launching: false });
    persistDraftSessions(drafts());
    onNextDraftWriteSuccess(
      "prompt_drafts",
      realKey,
      () => {
        if (pendingMigrationSources.get(realKey)?.id === draftId) {
          void finishWhenRecoverySettled();
        }
      },
      targetSeq,
    );
  }
  function removeDraftStorage(draftId: string) {
    deletePromptDraft(draftId, writeDraftStore);
  }
  function draftSummary(d: RuntimeDraftSession): SessionSummary {
    return {
      session_key: d.id,
      host_id: d.hostId,
      remote_host_label: d.hostId === "local" ? null : d.hostLabel,
      session_id: d.id,
      project_path: d.projectPath,
      project_name: d.projectName,
      title: d.explicitTitle || d.title || "New conversation",
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: !!d.launching,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        unread_completion: false,
        discreet_error: null,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: {
        requires_double_confirm: false,
        at_risk_items: [],
      },
    };
  }
  function draftView(d: RuntimeDraftSession): SessionViewSnapshot {
    const cachedCatalog = findProjectCatalog(d.hostId, d.projectPath);
    const resolvedFacet = d.explicitFacet || "";
    const resolvedModel = d.explicitModel || "";
    const matchedModel = resolvedModel
      ? cachedCatalog?.models.find((m) => modelMatchesLocator(m, resolvedModel))
      : undefined;
    const resolvedEffort = d.explicitEffort
      ? d.explicitEffort
      : d.explicitModel
        ? (matchedModel?.default_reasoning ?? null)
        : null;
    return {
      session_key: d.id,
      daemon_epoch: "draft",
      cursor: "0",
      has_older_history: false,
      oldest_history_token: null,
      header: {
        title: d.explicitTitle || d.title || "New conversation",
        title_is_manual: false,
        starred: false,
        cwd: d.projectPath,
        project_cwd: d.projectPath,
        source_control: null,
        active_facet: resolvedFacet,
        active_model: resolvedModel,
        reasoning_effort: resolvedEffort,
        model_options: {},
        permission_monitor: "standard",
        context_usage: null,
        current_goal: null,
        notification_autodrain: false,
        notification_autodrain_known: true,
        systemic_failure: null,
      },
      catalog: cachedCatalog ?? {
        catalog_revision: "0",
        context_clear_disabled: false,
        facets: [],
        models: [],
        model_groups: [],
        mcp_servers: [],
        plugins: [],
        skills: [],
        subagents: [],
      },
      fyi_updates: [],
      queued_inputs: [],
      interrogatives: [],
      transcript: [],
      attached: {
        active_plan: null,
        todos: [],
        jobs: [],
        artifacts: [],
        surfaces: [],
        flags: [],
      },
    };
  }
  function draftSessionRow(d: RuntimeDraftSession): Session {
    const hasDraft =
      hasUnsentDraft(d.id) && isDraftPayloadNonEmpty(getPromptDraft(d.id));
    return {
      id: d.id,
      sessionId: "",
      title:
        d.explicitTitle ||
        (hasDraft ? draftPayloadSnippet(d.id) : d.title || "New conversation"),
      project: d.projectName,
      projectPath: d.projectPath,
      host: d.hostLabel || (d.hostId === "local" ? "local" : d.hostId.replace(/^ssh:/, "")),
      hostId: d.hostId,
      isDraft: true,
      createdAtMs: d.createdAtMs,
      launching: !!d.launching,
      running: !!d.launching,
      busy: !!d.launching,
      turnInFlight: !!d.launching,
      attachments: [
        { id: "files", kind: "file", title: "Files" },
        ...(d.projectPath
          ? [{ id: "terminal", kind: "terminal" as const, title: "Terminal" }]
          : []),
      ],
    };
  }
  // Optimism is a temporary view, never written over a confirmed fleet row.
  const [pendingReads, setPendingRead] = createStore<Record<string, boolean | undefined>>({});
  const readWrites = new Map<string, Promise<number | undefined>>();
  const stable = new Map<string, Session>();
  function session(x: SessionSummary) {
    if (!stable.has(x.session_key)) {
      const id = x.session_key;
      const current = () =>
        rows.sessions.find((y) => y.session_key === id) ?? x;
      const record = row(x);
      for (const key of Object.keys(record) as (keyof Session)[])
        Object.defineProperty(record, key, {
          get: () => {
            if (key === "readPending") return pendingReads[id] !== undefined;
            if (key === "unread" || key === "manualUnread" || key === "unreadError") {
              const pending = pendingReads[id];
              if (pending !== undefined) return key === "unreadError" ? false : pending;
            }
            if (key === "lastUserPromptAtMs") {
              const pending = pendingPrompts[id];
              const confirmed = current().last_user_prompt_at_ms;
              return pending === undefined
                ? confirmed ?? undefined
                : Math.max(pending, confirmed ?? 0);
            }
            if (key === "attachments") return attachments(views[id]);
            if (key === "reloadStatus") return views[id]?.header.reload_status ?? null;
            if (key === "mcpError") return hasMcpServerError(views[id]?.catalog.mcp_servers);
            if (key === "harnessType")
              return views[id]?.header.harness_type ?? current().harness_type ?? null;
            return row(
              current(),
              key === "latestFyi" && active() === id ? views[id] : undefined,
            )[key];
          },
        });
      stable.set(id, record);
    }
    return stable.get(x.session_key)!;
  }
  const memoSessions = createRoot(() =>
    createMemo(() => {
      const present = new Set(rows.sessions.map((s) => s.session_key));
      for (const k of stable.keys()) {
        if (!present.has(k)) stable.delete(k);
      }
      return [
        ...rows.sessions.map(session),
        ...drafts().map(draftSessionRow),
      ];
    }),
  );
  function pruneEmptyDraft(draftId: string) {
    const cur = drafts().find((d) => d.id === draftId);
    if (!cur || cur.launching) return;
    const nonEmpty = isDraftPayloadNonEmpty(getPromptDraft(draftId));
    const hasDocBuffers = hasSessionDirtyOrSavingBuffers(draftId);
    const hasComments = hasSessionCommentDrafts(draftId);
    if (!nonEmpty && !cur.explicitTitle && !hasDocBuffers && !hasComments) {
      const next = drafts().filter((d) => d.id !== draftId);
      setDrafts(next);
      disposeSessionTerminal(draftId, call);
      clearSessionFileBuffers(draftId);
      removeDraftStorage(draftId);
      persistDraftSessions(next);
    } else if (nonEmpty) {
      const snippet = draftPayloadSnippet(draftId);
      const next = drafts().map((d) =>
        d.id === draftId ? { ...d, title: d.explicitTitle || snippet } : d,
      );
      setDrafts(next);
      persistDraftSessions(next);
    } else {
      persistDraftSessions(drafts());
    }
  }
  const PERSISTENCE_CATEGORY_LABEL: Record<PersistenceFailureCategory, string> = {
    editorRecovery: "editor recovery state",
    editorRecoveryDeletion: "discarded editor recovery state",
    promptDrafts: "prompt drafts",
    commentDrafts: "comment drafts",
    interviewDrafts: "interview drafts",
    preferences: "settings",
    store: "workspace state",
  };
  function formatPersistenceCategories(
    categories: PersistenceFailureCategory[],
  ): string {
    const labels = categories.map((c) => PERSISTENCE_CATEGORY_LABEL[c]);
    if (labels.length === 0) return "pending changes";
    if (labels.length === 1) return labels[0]!;
    if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
    return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
  }
  function collectRecordedPersistenceFailures(
    categorySet: Set<PersistenceFailureCategory>,
    items: PersistenceFailureItem[],
  ): void {
    const draftFailures = getAllDraftWriteFailures();
    const recoveryFailures = getRecoveryWriteFailures();
    for (const [k, f] of prefWriteFailures) {
      categorySet.add("preferences");
      items.push({ category: "preferences", key: k, error: f.error });
    }
    for (const f of storeWriteFailures.values()) {
      categorySet.add("store");
      items.push({ category: "store", key: f.key, error: f.error });
    }
    for (const f of draftFailures) {
      const cat: PersistenceFailureCategory =
        f.namespace === "comment_drafts"
          ? "commentDrafts"
          : f.namespace === "interview_drafts"
            ? "interviewDrafts"
            : "promptDrafts";
      categorySet.add(cat);
      items.push({ category: cat, key: f.key, error: f.error });
    }
    for (const f of recoveryFailures) {
      const cat: PersistenceFailureCategory =
        f.snapshot === null ? "editorRecoveryDeletion" : "editorRecovery";
      categorySet.add(cat);
      items.push({
        category: cat,
        key: f.snapshot?.relPath || f.key,
        error: f.error,
      });
    }
  }
  function buildTimeoutPersistenceError(): PersistenceQuitError {
    const categorySet = new Set<PersistenceFailureCategory>();
    const items: PersistenceFailureItem[] = [];
    if (pendingPrefWrites.size > 0) {
      categorySet.add("preferences");
      for (const k of pendingPrefWrites.keys()) {
        items.push({ category: "preferences", key: k, error: "Timed out" });
      }
    }
    if (storeWriteTails.size > 0) {
      categorySet.add("store");
      for (const k of storeWriteTails.keys()) {
        items.push({ category: "store", key: k, error: "Timed out" });
      }
    }
    if (getPendingDraftWritePromises().length > 0) {
      categorySet.add("promptDrafts");
      items.push({ category: "promptDrafts", error: "Timed out" });
    }
    if (getPendingRecoveryWritePromises().length > 0) {
      categorySet.add("editorRecovery");
      items.push({ category: "editorRecovery", error: "Timed out" });
    }
    if (getPendingRecoveryDeletionPromises().length > 0) {
      categorySet.add("editorRecoveryDeletion");
      items.push({ category: "editorRecoveryDeletion", error: "Timed out" });
    }
    // Combine outstanding operations with any already-settled failures so a
    // hanging write in one category (e.g. settings) never conceals a settled
    // editor recovery failure.
    collectRecordedPersistenceFailures(categorySet, items);
    const categories = Array.from(categorySet);
    const summary = formatPersistenceCategories(categories);
    return new PersistenceQuitError(
      `Timed out waiting for pending ${summary} to finish.`,
      { timedOut: true, categories, items },
    );
  }
  async function drainEditorRecoveryWrites(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      flushPendingRecoveryWrites();
      const pending = getPendingRecoveryWritePromises();
      if (pending.length === 0) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const categorySet = new Set<PersistenceFailureCategory>(["editorRecovery"]);
        const items: PersistenceFailureItem[] = [
          { category: "editorRecovery", error: "Timed out" },
        ];
        for (const f of getRecoveryWriteFailures()) {
          const cat: PersistenceFailureCategory =
            f.snapshot === null ? "editorRecoveryDeletion" : "editorRecovery";
          categorySet.add(cat);
          items.push({
            category: cat,
            key: f.snapshot?.relPath || f.key,
            error: f.error,
          });
        }
        const categories = Array.from(categorySet);
        throw new PersistenceQuitError(
          `Timed out waiting for pending ${formatPersistenceCategories(categories)} to finish.`,
          { timedOut: true, categories, items },
        );
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
      });
      const settled = await Promise.race([
        Promise.all(pending).then(() => "drained" as const),
        timeoutPromise,
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (settled === "timeout") {
        const categorySet = new Set<PersistenceFailureCategory>(["editorRecovery"]);
        const items: PersistenceFailureItem[] = [
          { category: "editorRecovery", error: "Timed out" },
        ];
        for (const f of getRecoveryWriteFailures()) {
          const cat: PersistenceFailureCategory =
            f.snapshot === null ? "editorRecoveryDeletion" : "editorRecovery";
          categorySet.add(cat);
          items.push({
            category: cat,
            key: f.snapshot?.relPath || f.key,
            error: f.error,
          });
        }
        const categories = Array.from(categorySet);
        throw new PersistenceQuitError(
          `Timed out waiting for pending ${formatPersistenceCategories(categories)} to finish.`,
          { timedOut: true, categories, items },
        );
      }
      flushPendingRecoveryWrites();
      const nextPending = getPendingRecoveryWritePromises();
      if (
        nextPending.length === 0 ||
        (nextPending.length === pending.length &&
          nextPending.every((p, idx) => p === pending[idx]))
      ) {
        break;
      }
    }
    const recoveryFailures = getRecoveryWriteFailures();
    if (recoveryFailures.length > 0) {
      const categorySet = new Set<PersistenceFailureCategory>();
      const items: PersistenceFailureItem[] = [];
      for (const f of recoveryFailures) {
        const cat: PersistenceFailureCategory =
          f.snapshot === null ? "editorRecoveryDeletion" : "editorRecovery";
        categorySet.add(cat);
        items.push({
          category: cat,
          key: f.snapshot?.relPath || f.key,
          error: f.error,
        });
      }
      const categories = Array.from(categorySet);
      const first = items[0]?.error ?? "Persistence failed";
      const extra = items.length > 1 ? ` (+${items.length - 1} more)` : "";
      throw new PersistenceQuitError(
        `Failed to save ${formatPersistenceCategories(categories)} before quitting: ${first}${extra}`,
        { timedOut: false, categories, items },
      );
    }
  }
  async function drainAllPendingPersistence(
    timeoutMs: number,
    retryFailedWrites: boolean,
  ): Promise<void> {
    flushPendingDraftWrites();
    flushPendingRecoveryWrites();
    if (retryFailedWrites) {
      const prefPatch: Record<string, unknown> = {};
      let hasPrefPatch = false;
      let sshHostsRetry: { hosts: SshHostInput[]; writeId?: number } | null =
        null;
      for (const [k, failed] of prefWriteFailures) {
        if (pendingPrefWrites.has(k)) continue;
        if (failed.kind === "ssh_hosts") {
          sshHostsRetry = { hosts: failed.hosts, writeId: failed.writeId };
        } else {
          prefPatch[k] = failed.value;
          hasPrefPatch = true;
        }
      }
      if (hasPrefPatch) {
        void savePrefs(
          prefPatch as Partial<ClientStoreSnapshot["preferences"]>,
        ).catch(() => {});
      }
      if (sshHostsRetry !== null) {
        void configureSshHosts(sshHostsRetry.hosts, {
          writeId: sshHostsRetry.writeId,
        }).catch(() => {});
      }
      for (const [queueKey, failed] of storeWriteFailures) {
        if (latestStoreWriteSeq.get(queueKey) !== failed.seq) continue;
        void enqueueStoreWrite(
          failed.namespace,
          failed.key,
          failed.value,
        ).catch(() => {});
      }
      void retryAllFailedDraftWrites();
      void retryFailedRecoveryWrites();
    }
    const deadline = Date.now() + timeoutMs;
    while (true) {
      flushPendingDraftWrites();
      flushPendingRecoveryWrites();
      const pending: Promise<void>[] = [
        prefWriteTail,
        ...storeWriteTails.values(),
        ...getPendingDraftWritePromises(),
        ...getPendingRecoveryWritePromises(),
      ];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw buildTimeoutPersistenceError();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), remaining);
      });
      const settled = await Promise.race([
        Promise.all(pending).then(() => "drained" as const),
        timeoutPromise,
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (settled === "timeout") {
        throw buildTimeoutPersistenceError();
      }
      flushPendingDraftWrites();
      flushPendingRecoveryWrites();
      const nextPending: Promise<void>[] = [
        prefWriteTail,
        ...storeWriteTails.values(),
        ...getPendingDraftWritePromises(),
        ...getPendingRecoveryWritePromises(),
      ];
      if (
        nextPending.length === pending.length &&
        nextPending.every((p, idx) => p === pending[idx])
      ) {
        break;
      }
    }
    const categorySet = new Set<PersistenceFailureCategory>();
    const items: PersistenceFailureItem[] = [];
    collectRecordedPersistenceFailures(categorySet, items);
    if (items.length > 0) {
      const categories = Array.from(categorySet);
      const first = items[0]?.error ?? "Persistence failed";
      const extra = items.length > 1 ? ` (+${items.length - 1} more)` : "";
      const summary = formatPersistenceCategories(categories);
      throw new PersistenceQuitError(
        `Failed to save ${summary} before quitting: ${first}${extra}`,
        { timedOut: false, categories, items },
      );
    }
  }
  return {
    boot,
    call: callWithPromptTime,
    failure,
    bridgeState,
    reconnectNow,
    reconnectHost,
    installSshHelper,
    recheckSshHelper,
    dispose: () => {
      unsubDirtySession();
      unsubCommentDraftSession();
      dispose();
      call.dispose();
    },
    putStore,
    savePrefs,
    preferences,
    isDraft: (id) => id.startsWith("new:"),
    onDraftPromoted: (cb) => {
      promotedCb = cb;
    },
    onNotificationFocus: (cb) => {
      notificationFocusCb = cb;
    },
    onMenuAction: (cb) => {
      menuActionCb = cb;
    },
    onArchiveSettled: (cb) => {
      archiveSettledCb = cb;
    },
    rename: async (sessionKey, title) => {
      const cleaned = title.trim();
      if (!cleaned) throw Error("Title must not be empty.");
      if (sessionKey.startsWith("new:")) {
        const next = drafts().map((d) =>
          d.id === sessionKey
            ? { ...d, title: cleaned, explicitTitle: cleaned }
            : d,
        );
        setDrafts(next);
        persistDraftSessions(next);
        return;
      }
      await call({ type: "set_title", session_key: sessionKey, title: cleaned });
      update(
        "sessions",
        (s) => s.session_key === sessionKey,
        "title",
        cleaned,
      );
      if (views[sessionKey]) {
        set(sessionKey, "header", "title", cleaned);
      }
    },
    checkLocalPath: async (path) => {
      const res = await call({ type: "check_local_path", path });
      return !!(res.exists && res.is_dir);
    },
    revealInFinder: async (path) => {
      await call({ type: "reveal_in_finder", path });
    },
    createDraft(dest) {
      const id = "new:" + crypto.randomUUID();
      const entry: RuntimeDraftSession = {
        createdAtMs: Date.now(),
        id,
        hostId: dest.hostId,
        hostLabel:
          dest.hostLabel ||
          (dest.hostId === "local" ? "local" : dest.hostId.replace(/^ssh:/, "")),
        projectPath: dest.projectPath,
        projectName:
          dest.projectName ||
          dest.projectPath.split("/").filter(Boolean).at(-1) ||
          dest.projectPath,
        title: "New conversation",
        explicitTitle: null,
        launching: false,
      };
      setDrafts((prev) => [...prev, entry]);
      return id;
    },
    retargetDraft(draftId, dest) {
      const cur = drafts().find((d) => d.id === draftId);
      if (!cur || cur.launching) return false;
      const sameDest =
        cur.hostId === dest.hostId &&
        canonicalProjectPath(cur.projectPath) ===
          canonicalProjectPath(dest.projectPath);
      if (sameDest) return true;
      if (hasSessionDirtyOrSavingBuffers(draftId)) return false;
      clearSessionFileBuffers(draftId);
      disposeSessionTerminal(draftId, call, {
        closeTab: true,
        client: { putStore },
      });
      const destCatalog = findProjectCatalog(dest.hostId, dest.projectPath);
      const validated = revalidateDraftSettings(cur, destCatalog);
      const next = drafts().map((d) =>
        d.id === draftId
          ? {
              ...d,
              hostId: dest.hostId,
              hostLabel:
                dest.hostLabel ||
                (dest.hostId === "local"
                  ? "local"
                  : dest.hostId.replace(/^ssh:/, "")),
              projectPath: dest.projectPath,
              projectName:
                dest.projectName ||
                dest.projectPath.split("/").filter(Boolean).at(-1) ||
                dest.projectPath,
              explicitModel: validated.explicitModel,
              explicitEffort: validated.explicitEffort,
              explicitFacet: validated.explicitFacet,
            }
          : d,
      );
      setDrafts(next);
      persistDraftSessions(next);
      return true;
    },
    pruneEmptyDraft,
    setDraftControl(draftId, patch) {
      const next = drafts().map((d) => {
        if (d.id !== draftId) return d;
        const cleanedExplicitTitle =
          patch.title !== undefined
            ? (patch.title ?? "").trim() || null
            : undefined;
        const cleanedModel =
          patch.model !== undefined
            ? (patch.model ?? "").trim() || undefined
            : d.explicitModel;
        const cleanedFacet =
          patch.facet !== undefined
            ? (patch.facet ?? "").trim() || undefined
            : d.explicitFacet;
        let cleanedEffort =
          patch.reasoning_effort !== undefined
            ? (patch.reasoning_effort ?? "").trim() || undefined
            : d.explicitEffort;
        if (patch.model !== undefined && !cleanedModel) {
          cleanedEffort = undefined;
        } else if (cleanedEffort) {
          const catalog = findProjectCatalog(d.hostId, d.projectPath);
          if (catalog) {
            cleanedEffort = revalidateDraftEffort(
              cleanedModel,
              cleanedEffort,
              catalog,
            );
          } else if (
            patch.model !== undefined &&
            patch.reasoning_effort === undefined &&
            cleanedModel !== d.explicitModel
          ) {
            cleanedEffort = undefined;
          }
        }
        return {
          ...d,
          explicitModel: cleanedModel,
          explicitEffort: cleanedEffort,
          explicitFacet: cleanedFacet,
          ...(cleanedExplicitTitle !== undefined
            ? {
                explicitTitle: cleanedExplicitTitle,
                title: cleanedExplicitTitle || "New conversation",
              }
            : {}),
        };
      });
      setDrafts(next);
      persistDraftSessions(next);
    },
    async launchDraft(draftId, payload) {
      const cur = drafts().find((d) => d.id === draftId);
      if (!cur) throw Error("Draft conversation no longer exists.");
      if (cur.launching) throw Error("Session is already starting.");
      // Lock destination & explicit settings at the moment of send so rapid picker changes never send to a mismatched host.
      const lockedHostId = cur.hostId;
      const lockedPath = cur.projectPath;
      const lockedModel = cur.explicitModel?.trim() || undefined;
      const lockedEffort = cur.explicitEffort?.trim() || undefined;
      const lockedFacet = cur.explicitFacet?.trim() || undefined;
      const lockedTitle = cur.explicitTitle?.trim() || undefined;
      setDrafts((prev) =>
        prev.map((d) => (d.id === draftId ? { ...d, launching: true } : d)),
      );
      const preCreateRev = getDraftRevision(draftId);
      const storedFirstDraft = getPromptDraft(draftId);
      const preservedRecallStash =
        storedFirstDraft?.recall_stash &&
        isBaseDraftPayloadNonEmpty(storedFirstDraft.recall_stash)
          ? cloneDraftBasePayload(storedFirstDraft.recall_stash)
          : null;
      const preservedFailedPrompt =
        storedFirstDraft?.failed_prompt &&
        isBaseDraftPayloadNonEmpty(storedFirstDraft.failed_prompt.payload)
          ? cloneRejectedFirstPrompt(storedFirstDraft.failed_prompt)
          : null;
      const intactFirstPayload: DraftBasePayload = isBaseDraftPayloadNonEmpty(
        storedFirstDraft,
      )
        ? cloneDraftBasePayload(storedFirstDraft!)
        : {
            parts: payload.text ? [payload.text] : [],
            images: payload.images,
          };
      let realKey = "";
      let configError: string | null = null;
      try {
        const created = await call({
          type: "create_session",
          host_id: lockedHostId,
          project_path: lockedPath,
          ...(lockedModel ? { model: lockedModel } : {}),
          ...(lockedEffort ? { reasoning_effort: lockedEffort } : {}),
          ...(lockedFacet ? { facet: lockedFacet } : {}),
          ...(lockedTitle ? { title: lockedTitle } : {}),
        });
        realKey = created.session.session_key;
        configError = created.config_error ?? null;
        if (!rows.sessions.some((x) => x.session_key === realKey)) {
          update("sessions", (xs) => [...xs, created.session]);
        }
      } catch (e) {
        setDrafts((prev) =>
          prev.map((d) => (d.id === draftId ? { ...d, launching: false } : d)),
        );
        throw e;
      }

      // If the operator edited the draft (text or attachments) while create_session was pending, migrate that newer draft onto realKey before promoting!
      let migratedPostEdit = false;
      let migrationWriteSeq: number | undefined;
      if (getDraftRevision(draftId) !== preCreateRev) {
        const postSubmitDraft = getPromptDraft(draftId);
        if (isDraftPayloadNonEmpty(postSubmitDraft)) {
          recordDraftEdit(realKey, postSubmitDraft!, writeDraftStore, {
            immediate: true,
          });
          migrationWriteSeq = getLatestDraftWriteSeq("prompt_drafts", realKey);
          migratedPostEdit = true;
        }
      }

      // Capture realKey's draft revision BEFORE mounting/promoting its editor and awaiting send_prompt,
      // so any edit made on realKey during promotion or while send_prompt awaits ack is preserved.
      const preSendRealRev = getDraftRevision(realKey);

      // Remove the lazy draft row from live drafts() and notify Shell (only transitions active view if still viewing draftId!).
      // Register the retained source BEFORE removing the visible row so any concurrent draft-session save
      // while send_prompt or destination persistence is in flight cannot drop the source before crash.
      const sourceEntry = drafts().find((d) => d.id === draftId) ?? cur;
      pendingMigrationSources.set(realKey, { ...sourceEntry, launching: false });
      const commentsPersisted = migrateSessionCommentDrafts(draftId, realKey);
      migrateSessionBuffers(draftId, realKey);
      const migratedFiles = migratePendingFileAttachments(draftId, realKey);
      const filesToUpload =
        payload.files && payload.files.length > 0
          ? payload.files
          : migratedFiles;
      if (filesToUpload.length > 0) {
        setPendingFileAttachments(realKey, filesToUpload);
      }
      // Reserve submitted attachment IDs on realKey BEFORE promotedCb mounts the
      // new Composer so Send and attachment mutations remain blocked across the
      // remount all the way through prompt acknowledgement or failure.
      let attachmentReservation: AttachmentSendReservation | null = null;
      let reservedFiles: PendingFileAttachment[] = [];
      if (filesToUpload.length > 0 && !configError) {
        const res = reserveAttachmentSend(realKey, filesToUpload);
        attachmentReservation = res.reservation;
        reservedFiles = res.reserved;
      }
      setDrafts((prev) => prev.filter((d) => d.id !== draftId));
      disposeSessionTerminal(draftId, call);
      promotedCb?.(draftId, realKey);

      let ack!: {
        client_draft_id: string;
        disposition: "accepted" | "queued";
      };
      try {
        if (configError) {
          const msg =
            "Session started, but initial settings failed before sending: " +
            configError;
          recordRejectedFirstPrompt(
            realKey,
            intactFirstPayload,
            msg,
            writeDraftStore,
            preservedRecallStash,
            preservedFailedPrompt,
          );
          const rejectedSeq = getLatestDraftWriteSeq("prompt_drafts", realKey);
          await finalizeDraftMigrationSource(
            draftId,
            realKey,
            sourceEntry,
            commentsPersisted,
            true,
            rejectedSeq,
          );
          throw Error(msg);
        }

        let finalPromptText = payload.text;
        if (reservedFiles.length > 0) {
          try {
            const uploadedRelPaths = await uploadPendingAttachments(
              call,
              realKey,
              reservedFiles,
            );
            finalPromptText = insertAttachmentRefs(
              payload.text,
              uploadedRelPaths,
            );
          } catch (e) {
            const msg = "Attachment upload failed: " + formatError(e);
            recordRejectedFirstPrompt(
              realKey,
              intactFirstPayload,
              msg,
              writeDraftStore,
              preservedRecallStash,
              preservedFailedPrompt,
              false,
            );
            const rejectedSeq = getLatestDraftWriteSeq("prompt_drafts", realKey);
            await finalizeDraftMigrationSource(
              draftId,
              realKey,
              sourceEntry,
              commentsPersisted,
              true,
              rejectedSeq,
            );
            throw e;
          }
        }

        let unconfirmedAck = false;
        try {
          const res = await callWithPromptTime({
            type: "send_prompt",
            session_key: realKey,
            client_draft_id: payload.client_draft_id,
            text: finalPromptText,
            images: payload.images,
          });
          if (
            res.client_draft_id !== payload.client_draft_id ||
            !["accepted", "queued"].includes(res.disposition)
          ) {
            unconfirmedAck = true;
            throw Error("Unconfirmed prompt. Check the session before retrying.");
          }
          ack = res;
          if (reservedFiles.length > 0) {
            removePendingFileAttachmentsByIds(
              realKey,
              reservedFiles.map((f) => f.id),
            );
          }
        } catch (e) {
          const uncertain = unconfirmedAck || isTransportDisconnectError(e);
          // Preserve intact first payload (directly if empty, or alongside newer draft if user already started typing).
          const msg = uncertain
            ? "First prompt delivery was not confirmed. Check the session before retrying."
            : "First prompt was not sent: " + formatError(e);
          recordRejectedFirstPrompt(
            realKey,
            intactFirstPayload,
            msg,
            writeDraftStore,
            preservedRecallStash,
            preservedFailedPrompt,
            uncertain,
          );
          const rejectedSeq = getLatestDraftWriteSeq("prompt_drafts", realKey);
          await finalizeDraftMigrationSource(
            draftId,
            realKey,
            sourceEntry,
            commentsPersisted,
            true,
            rejectedSeq,
          );
          throw e;
        }
      } finally {
        releaseAttachmentSend(attachmentReservation);
      }

      // Prompt is authoritatively accepted/queued — reconcile recovery slots onto realKey
      // without overwriting edits made on realKey while send_prompt awaited ack.
      const editedDuringSend = getDraftRevision(realKey) !== preSendRealRev;
      if (!migratedPostEdit && (preservedRecallStash || preservedFailedPrompt)) {
        reconcileLaunchedRecallStash(
          realKey,
          preservedRecallStash,
          editedDuringSend,
          writeDraftStore,
          preservedFailedPrompt,
        );
        migrationWriteSeq = getLatestDraftWriteSeq("prompt_drafts", realKey);
      }
      await finalizeDraftMigrationSource(
        draftId,
        realKey,
        sourceEntry,
        commentsPersisted,
        migratedPostEdit ||
          Boolean(preservedRecallStash) ||
          Boolean(preservedFailedPrompt),
        migrationWriteSeq,
      );
      if (active() === realKey) {
        const curGen = generation;
        try {
          await subscribeWithEventReplay(
            realKey,
            () => active() === realKey && generation === curGen,
            curGen,
          );
        } catch (subErr) {
          if (active() === realKey && generation === curGen) {
            setRecoveryFailure(formatError(subErr));
          }
        }
      }
      return {
        session_key: realKey,
        client_draft_id: ack.client_draft_id,
        disposition: ack.disposition,
      };
    },
    projects: async () => {
      const res = await call({ type: "list_projects" });
      return {
        projects: (res.projects ?? []) as ProjectCandidateEntry[],
        roots: res.roots ?? ["~/src"],
      };
    },
    pickFolder: async () => {
      const res = await call({ type: "pick_project_folder" });
      return res.path ?? null;
    },
    saveProjectRoots: async (roots) => {
      await savePrefs({ project_roots: roots });
    },
    pinnedSessionOrder: () => preferences().pinned_session_order ?? [],
    setPinnedSessionOrder: async (ids) => {
      await savePrefs({ pinned_session_order: ids });
    },
    pinnedProjects: () => pinnedProjects(),
    setPinnedProjects: async (projects) => {
      await savePrefs({ pinned_projects: projects });
    },
    toggleStar: async (id) => {
      if (id.startsWith("new:")) return false;
      const res = await call({ type: "toggle_star", session_key: id });
      const starred = !!res.starred;
      update(
        "sessions",
        (s) => s.session_key === id,
        "starred",
        starred,
      );
      if (views[id]) {
        set(id, "header", "starred", starred);
      }
      return starred;
    },
    setUnread: async (id, unread) => {
      if (id.startsWith("new:")) return;
      const current = () => rows.sessions.find((s) => s.session_key === id)?.activity;
      const previous = readWrites.get(id);
      const expected = current()?.read_revision;
      const write = async () => {
        // A queued clear can acknowledge our preceding write, but never a
        // later completion that arrived while waiting for that write.
        const preceding = await previous?.catch(() => undefined);
        const expectedRevision =
          expected !== undefined && preceding !== undefined
            ? Math.max(expected, preceding)
            : (preceding ?? expected);
        const result = await call({
          type: "set_session_unread",
          session_key: id,
          unread,
          expected_revision: unread ? undefined : expectedRevision,
        });
        if (!result.applied) return; // A newer outcome won the race.
        const revision = result.revision;
        if (revision !== undefined && (current()?.read_revision ?? 0) >= revision)
          return revision;
        update("sessions", (s) => s.session_key === id, "activity", {
          read_revision: revision,
          read_state: unread ? "manual" : "read",
          unread_completion: unread,
          unread_error: false,
        });
        return revision;
      };
      const task = write();
      readWrites.set(id, task);
      setPendingRead(id, unread);
      try {
        await task;
      } finally {
        if (readWrites.get(id) === task) {
          readWrites.delete(id);
          setPendingRead(id, undefined);
        }
      }
    },
    clearSessionNotifications: async (id) => {
      if (id.startsWith("new:")) return;
      await call({ type: "clear_session_notifications", session_key: id });
    },
    previewNotificationSound: async (sound) => {
      await call({ type: "preview_notification_sound", sound });
    },
    setDirtyBufferCount: async (count) => {
      await call({ type: "set_dirty_buffer_count", count });
    },
    ackQuitProbe: async (probeGen) => {
      return await call({
        type: "ack_quit_probe",
        ...(probeGen !== undefined ? { probe_gen: probeGen } : {}),
      });
    },
    drainPersistenceForExit: async (opts) => {
      const timeoutMs = opts?.flushTimeoutMs ?? 5000;
      await drainAllPendingPersistence(timeoutMs, Boolean(opts?.retryFailedWrites));
    },
    updateState,
    getUpdateState: () => fetchUpdateState(true),
    checkForUpdate: async () => {
      const snap = await call({ type: "check_for_update" });
      applyUpdateState(snap);
      return snap;
    },
    installUpdate: async () => {
      const snap = await call({ type: "install_update" });
      applyUpdateState(snap);
      return snap;
    },
    commitUpdateInstall: async () => {
      const snap = await call({ type: "commit_update_install" });
      applyUpdateState(snap);
      return snap;
    },
    abortUpdateInstall: async (reason?: string) => {
      const snap = await call({
        type: "abort_update_install",
        ...(reason ? { reason } : {}),
      });
      applyUpdateState(snap);
      return snap;
    },
    confirmQuit: async (opts) => {
      const ignorePersistence = Boolean(opts?.ignorePersistenceFailures);
      const ignoreEditorRecovery =
        opts?.ignoreEditorRecoveryFailures ?? ignorePersistence;
      const timeoutMs = opts?.flushTimeoutMs ?? 5000;
      if (!ignorePersistence) {
        await drainAllPendingPersistence(timeoutMs, Boolean(opts?.retryFailedWrites));
      } else {
        if (!ignoreEditorRecovery) {
          await drainEditorRecoveryWrites(timeoutMs);
        }
        // Even when bypassing prior persistence failures (e.g. Discard & quit),
        // drain newly scheduled recovery deletions so discarded edits cannot
        // resurrect on the next launch.
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const pendingDeletions = getPendingRecoveryDeletionPromises();
          if (pendingDeletions.length === 0) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new PersistenceQuitError(
              "Timed out waiting for discarded editor recovery snapshots to be deleted before quitting.",
              {
                timedOut: true,
                categories: ["editorRecoveryDeletion"],
                items: [
                  {
                    category: "editorRecoveryDeletion",
                    error: "Timed out deleting discarded editor recovery snapshots",
                  },
                ],
              },
            );
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeoutPromise = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), remaining);
          });
          const settled = await Promise.race([
            Promise.all(pendingDeletions).then(() => "drained" as const),
            timeoutPromise,
          ]);
          if (timer !== undefined) clearTimeout(timer);
          if (settled === "timeout") {
            throw new PersistenceQuitError(
              "Timed out waiting for discarded editor recovery snapshots to be deleted before quitting.",
              {
                timedOut: true,
                categories: ["editorRecoveryDeletion"],
                items: [
                  {
                    category: "editorRecoveryDeletion",
                    error: "Timed out deleting discarded editor recovery snapshots",
                  },
                ],
              },
            );
          }
          const nextPending = getPendingRecoveryDeletionPromises();
          if (
            nextPending.length === 0 ||
            (nextPending.length === pendingDeletions.length &&
              nextPending.every((p, idx) => p === pendingDeletions[idx]))
          ) {
            break;
          }
        }
        const deletionFailures = getRecoveryDeletionFailures();
        if (deletionFailures.length > 0) {
          const first =
            deletionFailures[0]?.error ?? "Failed to delete recovery snapshot";
          const extra =
            deletionFailures.length > 1
              ? ` (+${deletionFailures.length - 1} more)`
              : "";
          throw new PersistenceQuitError(
            `Failed to clear discarded editor recovery state before quitting: ${first}${extra}`,
            {
              timedOut: false,
              categories: ["editorRecoveryDeletion"],
              items: deletionFailures.map((f) => ({
                category: "editorRecoveryDeletion" as const,
                key: f.key,
                error: f.error,
              })),
            },
          );
        }
      }
      if (opts?.shouldAbort?.()) {
        return;
      }
      opts?.onPersistenceDrained?.();
      await call({
        type: "confirm_quit",
        ...(opts?.probeGen !== undefined ? { probe_gen: opts.probeGen } : {}),
      });
      if (ignorePersistence) {
        prefWriteFailures.clear();
        storeWriteFailures.clear();
        clearAllDraftWriteFailures();
        if (ignoreEditorRecovery) {
          clearRecoveryWriteFailures();
        }
      }
    },
    hideWindow: async () => {
      await call({ type: "hide_window" });
    },
    syncMenuAccelerators: async (accelerators) => {
      const epoch = menuAccelSyncEpoch;
      const generation = ++menuAccelSyncGen;
      await call({
        type: "sync_menu_accelerators",
        accelerators,
        ...(epoch > 0 ? { epoch } : {}),
        generation,
      });
    },
    view: (id) => {
      if (id.startsWith("new:")) {
        const d = drafts().find((x) => x.id === id);
        return d ? draftView(d) : undefined;
      }
      return views[id];
    },
    isSubscriptionReady: (id) => {
      if (!id || id.startsWith("new:")) return false;
      if (bridgeState() !== "connected") return false;
      const ready = readySubscription();
      return (
        ready !== null &&
        ready.id === id &&
        ready.gen === generation &&
        ready.epoch === recoveryEpoch &&
        active() === id &&
        !!views[id]
      );
    },
    summary: (id) => {
      if (id.startsWith("new:")) {
        const d = drafts().find((x) => x.id === id);
        return d ? draftSummary(d) : undefined;
      }
      return rows.sessions.find((x) => x.session_key === id);
    },
    async refresh(id) {
      if (id.startsWith("new:")) return;
      if (!currentSub || currentSub.id !== id) return;
      const targetSub = currentSub;
      const curGen = targetSub.rev;
      await subscribeWithEventReplay(
        id,
        () =>
          currentSub === targetSub &&
          currentSub.id === id &&
          currentSub.rev === curGen &&
          id === active() &&
          curGen === generation,
        curGen,
      );
    },
    olderHistoryLoading: (id) => (historyPagingLoadingCount[id] ?? 0) > 0,
    olderHistoryError: (id) => {
      const err = historyPagingErrors[id];
      if (!err) return "";
      const curToken = views[id]?.oldest_history_token ?? "";
      if (!views[id]?.has_older_history || (err.cursor && err.cursor !== curToken)) {
        return "";
      }
      return err.message;
    },
    async loadOlderHistory(id): Promise<LoadOlderHistoryStatus> {
      if (id.startsWith("new:")) return "exhausted";
      const v = views[id];
      const before_token = v?.oldest_history_token;
      if (!v?.has_older_history || !before_token) return "exhausted";
      const beforeGen = viewStore.generationOf(id);
      const flightKey = `${id}\0${beforeGen}\0${before_token}`;
      const existing = olderHistoryInFlight.get(flightKey);
      if (existing) return existing;
      clearHistoryPagingError(id);
      setHistoryPagingLoadingCount(id, (n) => (n ?? 0) + 1);
      const promise = (async (): Promise<LoadOlderHistoryStatus> => {
        try {
          const res = await call({
            type: "load_older_history",
            session_key: id,
            before_token,
          });
          if (
            viewStore.generationOf(id) !== beforeGen ||
            views[id]?.oldest_history_token !== before_token
          ) {
            return "stale";
          }
          batch(() => {
            if (res.prepended_items.length > 0) {
              set(id, "transcript", (t) => [...res.prepended_items, ...t]);
            }
            set(id, "has_older_history", res.has_older_history);
            set(id, "oldest_history_token", res.oldest_history_token);
          });
          clearHistoryPagingError(id);
          return res.prepended_items.length > 0 ? "loaded" : "exhausted";
        } catch (e) {
          const code =
            typeof e === "object" && e !== null && "code" in e
              ? String((e as { code?: unknown }).code ?? "")
              : "";
          const rawMsg = String(e);
          const msg = formatError(e);
          const isStaleCursor =
            code === "stale_history_cursor" ||
            rawMsg.includes("stale_history_cursor");
          const viewMoved =
            viewStore.generationOf(id) !== beforeGen ||
            views[id]?.oldest_history_token !== before_token;
          if (isStaleCursor || viewMoved) {
            if (isStaleCursor && !viewMoved && currentSub && currentSub.id === id) {
              const targetSub = currentSub;
              const curGen = targetSub.rev;
              try {
                await subscribeWithEventReplay(
                  id,
                  () =>
                    currentSub === targetSub &&
                    currentSub.id === id &&
                    currentSub.rev === curGen &&
                    id === active() &&
                    curGen === generation,
                  curGen,
                );
              } catch (refreshErr) {
                const refreshMsg = formatError(refreshErr);
                if (
                  bridgeState() !== "connected" ||
                  isTransportDisconnectError(refreshErr)
                ) {
                  setRecoveryFailure(refreshMsg);
                } else {
                  setHistoryPagingErrors(id, {
                    cursor: before_token,
                    message: refreshMsg,
                  });
                }
                return "error";
              }
            }
            return "stale";
          }
          if (bridgeState() !== "connected" || isTransportDisconnectError(e)) {
            setRecoveryFailure(msg);
          } else {
            setHistoryPagingErrors(id, {
              cursor: before_token,
              message: msg,
            });
          }
          return "error";
        } finally {
          olderHistoryInFlight.delete(flightKey);
          setHistoryPagingLoadingCount(id, (n) => Math.max(0, (n ?? 1) - 1));
        }
      })();
      olderHistoryInFlight.set(flightKey, promise);
      return promise;
    },
    subscribe(id) {
      if (id.startsWith("new:")) {
        const rev = ++generation;
        const subHandle: ActiveSubscriptionHandle = {
          id,
          rev,
          owner: null,
          incarnationId: null,
          connectionSeq,
          inFlight: null,
          lastCompletedEpoch: null,
        };
        currentSub = subHandle;
        setReadySubscription(null);
        select(id);
        return () => {
          const isCurrent = currentSub === subHandle;
          if (isCurrent) {
            ++generation;
            currentSub = null;
            select("");
            setReadySubscription(null);
            pruneEmptyDraft(id);
          } else if (active() !== id) {
            pruneEmptyDraft(id);
          }
        };
      }
      const rev = ++generation;
      const subEpoch = recoveryEpoch;
      const pendingBootstrap = isReconnectBootstrapPending();
      const subHandle: ActiveSubscriptionHandle = {
        id,
        rev,
        owner: pendingBootstrap ? null : nextSubscriptionOwner(),
        incarnationId: pendingBootstrap ? null : backendIncarnationId,
        connectionSeq,
        inFlight: null,
        lastCompletedEpoch: null,
      };
      currentSub = subHandle;
      setReadySubscription(null);
      select(id);
      viewStore.touch(id);
      viewStore.enforceLru();
      void subscribeWithEventReplay(
        id,
        () => currentSub === subHandle && rev === generation && active() === id,
        rev,
        subHandle.owner,
      ).catch((e) => {
        if (
          currentSub === subHandle &&
          rev === generation &&
          (pendingBootstrap || subEpoch === recoveryEpoch)
        ) {
          if (!isRpcError(e) || e.retryable || isTransportDisconnectError(e)) {
            scheduleRecoveryRetry("Session sync failed. Retrying… " + formatError(e), recoveryEpoch, rev);
          } else {
            setRecoveryFailure(formatError(e));
          }
        }
      });
      return () => {
        const isCurrent = currentSub === subHandle;
        let cleanupGen: number | undefined;
        if (isCurrent) {
          cleanupGen = ++generation;
          currentSub = null;
          setReadySubscription(null);
          select("");
        }
        const ownerToRelease = subHandle.owner;
        if (!ownerToRelease) {
          return;
        }
        const entry: PendingUnsubscribe = {
          id,
          owner: ownerToRelease,
          incarnationId: subHandle.incarnationId,
          isCurrent,
          cleanupGen,
        };
        if (isReconnectBootstrapPending()) {
          pendingUnsubscribes.push(entry);
          return;
        }
        dispatchUnsubscribe(entry);
      };
    },
    sessions: () => memoSessions(),
    reloadDaemon: async (id) => {
      if (!id || id.startsWith("new:")) return;
      try {
        await requestDaemonReload(call, id);
      } catch (error) {
        setRecoveryFailure("Reload unconfirmed. " + formatError(error));
      }
    },
    archived: () => [
      ...archivedDrafts().map((entry): Session => {
        const d = entry.draft;
        return {
          id: d.id,
          host:
            d.hostLabel ||
            (d.hostId === "local" ? "local" : d.hostId.replace(/^ssh:/, "")),
          hostId: d.hostId,
          project: d.projectName,
          projectPath: d.projectPath,
          title: d.explicitTitle || d.title || "New conversation",
          isDraft: true,
          running: false,
          attachments: [],
        };
      }),
      ...rows.archive.map((x) => ({
        id: x.session_key,
        host: x.host_id,
        project: x.project_name,
        title: x.title,
        running: false,
        attachments: [],
      })),
    ],
    hosts: () => rows.hosts,
    configWatcherStatus,
    storeRecoveryWarnings,
    storePersistenceWarnings,
    themes: () => boot.themes ?? [],
    configuredTheme: () => {
      const v = (boot.configured_theme_variant || "auto").toLowerCase();
      return {
        id: boot.configured_theme_id || "default",
        variant:
          v === "dark" || v === "light" || v === "auto" ? v : "auto",
      };
    },
    history: async (query) => {
      const res = await call({
        type: "list_historical_sessions",
        query: query.trim() || undefined,
        limit: 50,
      });
      return res.entries ?? [];
    },
    fsCatalog: async (session, maxEntries) => {
      const isDraft = session.isDraft || session.id.startsWith("new:");
      if (isDraft) {
        const hostId = session.hostId || "local";
        const projectRoot = session.projectPath || "";
        if (!projectRoot) return { entries: [], truncated: false };
        const res = await call({
          type: "fs_catalog",
          host_id: hostId,
          project_root: projectRoot,
          ...(maxEntries ? { max_entries: maxEntries } : {}),
        });
        return {
          entries: Array.isArray(res?.entries) ? res.entries : [],
          truncated: !!res?.truncated,
        };
      }
      const res = await call({
        type: "fs_catalog",
        session_key: session.id,
        ...(maxEntries ? { max_entries: maxEntries } : {}),
      });
      return {
        entries: Array.isArray(res?.entries) ? res.entries : [],
        truncated: !!res?.truncated,
      };
    },
    searchConversations: async (query, limit, requestStream) => {
      const res = await call({
        type: "search_conversations",
        query,
        ...(limit ? { limit } : {}),
        ...(requestStream ? { request_stream: requestStream } : {}),
      });
      return {
        hits: Array.isArray(res?.hits) ? res.hits : [],
        warnings: Array.isArray(res?.warnings) ? res.warnings : [],
      };
    },
    resume: async (host_id, session_id) => {
      const res = await call({ type: "resume_session", host_id, session_id });
      const summary = res.session;
      if (summary) {
        const idx = rows.sessions.findIndex(
          (x) => x.session_key === summary.session_key,
        );
        if (idx === -1) {
          update("sessions", (xs) => [...xs, summary]);
        } else {
          update("sessions", idx, { ...summary, activity: mergeReadState(summary.activity, rows.sessions[idx].activity) });
        }
        if (currentSub?.id === summary.session_key) {
          invalidateReadiness();
        }
      }
      return summary.session_key;
    },
    configure: async (hosts: SshHostInput[], opts?: { writeId?: number }) => {
      await configureSshHosts(hosts, opts);
    },
    cancelPrefWrite: (field, writeId) => {
      let cancelled = cancelledPrefWriteIds.get(field);
      if (!cancelled) {
        cancelled = new Set<number>();
        cancelledPrefWriteIds.set(field, cancelled);
      }
      cancelled.add(writeId);
      const pending = pendingPrefWrites.get(field);
      if (pending) {
        let removed = false;
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          if (pending[i]!.writeId === writeId) {
            pending.splice(i, 1);
            removed = true;
          }
        }
        if (pending.length === 0) pendingPrefWrites.delete(field);
        if (removed) syncPrefFields([field]);
      }
      const failed = prefWriteFailures.get(field);
      if (failed?.kind === "ssh_hosts" && failed.writeId === writeId) {
        prefWriteFailures.delete(field);
      }
    },
    archive: async (id, confirmed): Promise<ArchiveOutcome> => {
      if (id.startsWith("new:")) {
        const draft = drafts().find((d) => d.id === id);
        if (draft && draft.launching) throw Error("Session is still starting.");
        if (draft) {
          const payload = cloneDraftPayload(getPromptDraft(id));
          const workbench = cloneJsonValue(
            local<unknown | null>("workbench:" + id, null),
          );
          const layout = cloneJsonValue(
            local<unknown | null>("layout:" + id, null),
          );
          const displayTitle =
            draft.explicitTitle ||
            draftPayloadSnippet(draft.id) ||
            draft.title ||
            "New conversation";
          const snapshot: ArchivedLocalDraft = {
            draft: {
              id: draft.id,
              createdAtMs: draft.createdAtMs,
              hostId: draft.hostId,
              hostLabel: draft.hostLabel,
              projectPath: draft.projectPath,
              projectName: draft.projectName,
              title: displayTitle,
              explicitTitle: draft.explicitTitle ?? null,
              ...(draft.explicitModel
                ? { explicitModel: draft.explicitModel }
                : {}),
              ...(draft.explicitEffort
                ? { explicitEffort: draft.explicitEffort }
                : {}),
              ...(draft.explicitFacet
                ? { explicitFacet: draft.explicitFacet }
                : {}),
            },
            payload,
            workbench,
            layout,
            archivedAtMs: Date.now(),
          };
          setArchivedDrafts((prev) =>
            [snapshot, ...prev.filter((a) => a.draft.id !== id)].slice(
              0,
              MAX_ARCHIVED_LOCAL_DRAFTS,
            ),
          );
        }
        const next = drafts().filter((d) => d.id !== id);
        setDrafts(next);
        disposeSessionTerminal(id, call, { closeTab: true, client: { putStore } });
        removeDraftStorage(id);
        persistDraftSessions(next);
        clearSessionFileBuffers(id);
        return "stopped";
      }
      // Drop the row before the RPC so archived sessions leave the sidebar immediately,
      // even when the daemon takes a while to shut down. Keep the op pending so in-flight
      // fleet updates cannot resurrect the row before the RPC settles.
      const opId = nextArchiveOpId++;
      const removedIndex = rows.sessions.findIndex((x) => x.session_key === id);
      const removed = removedIndex >= 0 ? rows.sessions[removedIndex] : undefined;
      pendingArchives.set(id, {
        opId,
        priorShutdownKey: removed ? shutdownFailureSignature(removed) : "",
        priorArchiveTokens: new Set(
          rows.archive
            .filter((x) => x.session_key === id)
            .map((x) => x.undo_token),
        ),
        observedTokens: new Map(),
      });
      if (removedIndex >= 0)
        update("sessions", (sessions) =>
          sessions.filter((x) => x.session_key !== id),
        );
      const restore = (fallback?: SessionSummary) => {
        const pending = pendingArchives.get(id);
        const summary = fallback ?? pending?.restoredSession ?? removed;
        if (pending && pending.opId === opId) pendingArchives.delete(id);
        if (!summary) return;
        update("sessions", (sessions) => {
          if (sessions.some((x) => x.session_key === id)) return sessions;
          const at =
            removedIndex >= 0
              ? Math.min(removedIndex, sessions.length)
              : sessions.length;
          return [...sessions.slice(0, at), summary, ...sessions.slice(at)];
        });
      };
      const throwArchiveFailure = (pending: PendingArchive): never => {
        pendingArchives.delete(id);
        if (
          pending.restoredSession &&
          !rows.sessions.some((x) => x.session_key === id)
        )
          update("sessions", (sessions) => [
            ...sessions,
            pending.restoredSession!,
          ]);
        throw Error(
          pending.failedDetail ?? "Session shutdown could not be verified.",
        );
      };
      let entry: ArchiveSessionResponse;
      try {
        entry = await call({
          type: "archive_session",
          session_key: id,
          confirmed_active_work: confirmed,
        });
      } catch (err) {
        const pending = pendingArchives.get(id);
        if (pending?.opId === opId && pending.failedDetail)
          throwArchiveFailure(pending);
        restore();
        throw err;
      }
      const pending = pendingArchives.get(id);
      if (!entry.accepted) {
        restore(entry.session);
        throw Error("Session became active. Retry to confirm.");
      }
      const token = entry.archived.undo_token;
      const obs =
        pending?.opId === opId ? pending.observedTokens.get(token) : undefined;
      if (obs) {
        pendingArchives.delete(id);
        if (obs.state === "disappeared") {
          // Authoritative state superseded this exact token before its RPC reply landed.
          if (
            obs.restoredSession &&
            !rows.sessions.some((x) => x.session_key === id)
          )
            update("sessions", (sessions) => [
              ...sessions,
              obs.restoredSession!,
            ]);
          if (
            obs.restoredSession &&
            hasShutdownUnconfirmedRisk(obs.restoredSession)
          )
            throw Error(shutdownFailureDetail(obs.restoredSession));
          return "restored";
        }
        if (obs.state === "stopped") {
          // Exact token already settled to `stopped` before this delayed reply landed.
          update("sessions", (sessions) =>
            sessions.filter((x) => x.session_key !== id),
          );
          update("archive", (archive) =>
            archive.some((x) => x.undo_token === obs.entry.undo_token)
              ? archive
              : [...archive.filter((x) => x.session_key !== id), obs.entry],
          );
          pruneStaleSessionTerminals();
          clearSessionFileBuffers(id);
          viewStore.evict(id);
          return "stopped";
        }
        // obs.state === "stopping": fall through to register this exact token in stoppingArchives.
      } else if (pending?.opId === opId && pending.failedDetail) {
        // An uncorrelated new shutdown failure arrived before the archive reply.
        throwArchiveFailure(pending);
      }
      if (pendingArchives.get(id)?.opId === opId) pendingArchives.delete(id);
      // Keep concurrent archives from resurrecting each other's rows: remove only this
      // session and let `sessions_updated` reconcile the authoritative list.
      update("sessions", (sessions) =>
        sessions.filter((x) => x.session_key !== id),
      );
      // Preserve archive entries for other still-pending or stopping archives that a
      // stale response may not include yet.
      const incoming = entry.archived_recent;
      const incomingKeys = new Set(incoming.map((x) => x.session_key));
      const preserveKeys = new Set([
        ...pendingArchives.keys(),
        ...stoppingArchives.keys(),
      ]);
      const keptPending = rows.archive.filter(
        (x) =>
          preserveKeys.has(x.session_key) &&
          !incomingKeys.has(x.session_key),
      );
      update("archive", [...keptPending, ...incoming]);
      pruneStaleSessionTerminals();
      if (entry.archived.stop_outcome === "stopping") {
        stoppingArchives.set(id, {
          undoToken: entry.archived.undo_token,
        });
        return "stopping";
      }
      if (entry.archived.stop_outcome === "stopped") {
        clearSessionFileBuffers(id);
        viewStore.evict(id);
        return "stopped";
      }
      throw Error(entry.archived.stop_detail || entry.archived.stop_outcome);
    },
    restore: async (id) => {
      if (id.startsWith("new:")) {
        const entry = archivedDrafts().find((a) => a.draft.id === id);
        if (!entry) throw Error("Session no longer available");
        setArchivedDrafts((prev) => prev.filter((a) => a.draft.id !== id));
        if (entry.payload && isDraftPayloadNonEmpty(entry.payload)) {
          recordDraftEdit(
            id,
            cloneDraftPayload(entry.payload)!,
            writeDraftStore,
          );
        }
        if (entry.workbench !== null && entry.workbench !== undefined) {
          const wb = cloneJsonValue(entry.workbench);
          persist("workbench:" + id, wb);
          void putStore("workbench_tabs", id, wb).catch(() => {});
        }
        if (entry.layout !== null && entry.layout !== undefined) {
          const layout = cloneJsonValue(entry.layout);
          persist("layout:" + id, layout);
          void putStore("view_strips", id, layout).catch(() => {});
        }
        const restoredDraft: RuntimeDraftSession = {
          ...entry.draft,
          launching: false,
        };
        const next = drafts().some((d) => d.id === id)
          ? drafts()
          : [...drafts(), restoredDraft];
        setDrafts(next);
        persistDraftSessions(next);
        return;
      }
      const x = rows.archive.find((a) => a.session_key === id);
      if (!x) throw Error("Session no longer available");
      const r = await call({
        type: "undo_archive_session",
        undo_token: x.undo_token,
      });
      const stopping = stoppingArchives.get(id);
      if (stopping && stopping.undoToken === x.undo_token)
        stoppingArchives.delete(id);
      update({
        sessions: r.sessions.filter((s) => !pendingArchives.has(s.session_key)),
        archive: r.archived_recent,
      });
      pruneStaleSessionTerminals();
    },
    start: async (path, host) => {
      const result = await call({
        type: "create_session",
        project_path: path,
        host_id: host && host !== "local" ? "ssh:" + host : "local",
      });
      if (
        !rows.sessions.some((x) => x.session_key === result.session.session_key)
      )
        update("sessions", (xs) => [...xs, result.session]);
      return result.session.session_key;
    },
  };
}
