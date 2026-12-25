import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import type { BridgeEvent, SessionViewSnapshot } from "./bridge-contract";

const { disposeSessionTerminalMock, rpcCallMock, connectMock, reconcileSpy } =
  vi.hoisted(() => {
    const rpcCalls: Array<Record<string, unknown>> = [];
    const rpc = Object.assign(
      vi.fn(async (req: Record<string, unknown>): Promise<unknown> => {
        rpcCalls.push(req);
        if (req.type === "get_bootstrap") {
          return {
            client_epoch: 7,
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          };
        }
        if (req.type === "subscribe_session") {
          return makeSnapshot(String(req.session_key ?? "local:s1"));
        }
        return { ok: true };
      }),
      { dispose: vi.fn() },
    );
    return {
      disposeSessionTerminalMock: vi.fn(),
      rpcCallMock: rpc,
      connectMock: vi.fn(
        (
          _events?: unknown,
          _setTransportFailure?: unknown,
          _hooks?: unknown,
        ) => rpc,
      ),
      reconcileSpy: vi.fn(),
    };
  });

vi.mock("solid-js/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("solid-js/store")>();
  return {
    ...actual,
    reconcile: ((value: unknown, options?: { key?: string | null; merge?: boolean }) => {
      reconcileSpy(value, options);
      return actual.reconcile(value as never, options);
    }) as typeof actual.reconcile,
  };
});

vi.mock("./TerminalPane", () => ({
  disposeSessionTerminal: disposeSessionTerminalMock,
  pruneSessionTerminals: vi.fn(),
  reconcileTerminalsOnReconnect: vi.fn(),
}));

vi.mock("./transport", () => ({
  connect: connectMock,
  isTransportDisconnectError: () => false,
  isRpcError: (e: object) => "retryable" in e,
  reconnectBridgeNow: vi.fn(),
  setExternalOpener: vi.fn(),
}));

import { createSessionViewsStore, live } from "./live";
import { local, persist } from "./model";
import {
  acquireSessionQueueRecall,
  buildPointCommentDraftKey,
  getCommentDraft,
  getPendingDraftWritePromises,
  getPromptDraft,
  getQueuedItemPayload,
  getRecallProtectedQueueIds,
  getSessionDraftWriteFailure,
  getStoredDraftSessions,
  markRecallProtectionAmbiguous,
  protectRecallQueueItems,
  pruneQueuedItemPayloads,
  recordCommentDraftEdit,
  recordDraftEdit,
  registerMountedDraftEditor,
  resetDraftRegistryForTest,
  retryAllFailedDraftWrites,
  retrySessionDraftWrite,
  trayCommentDraftKey,
  saveQueuedItemPayload,
  type DraftPayload,
} from "./drafts";
import {
  discardAllDirtyBuffers,
  fileStateKey,
  flushPendingRecoveryWrites,
  getPendingRecoveryWritePromises,
  resetDocumentBuffersForTests,
  retryFailedRecoveryWrites,
  setFileBuffer,
} from "./documentBuffers";
import {
  addReference,
  getReferenceByUid,
  resetAllReferences,
} from "./references";
import { getPersistenceFailureDetails, isPersistenceQuitError } from "./quitCoordinator";

function makeSnapshot(
  sessionKey: string,
  headerOverrides: Partial<SessionViewSnapshot["header"]> = {},
): SessionViewSnapshot {
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: {
      title: `Session ${sessionKey}`,
      title_is_manual: false,
      starred: false,
      cwd: `/tmp/${sessionKey}`,
      project_cwd: `/tmp/${sessionKey}`,
      source_control: "git:main",
      active_facet: "execute",
      active_model: "model-a",
      reasoning_effort: "high",
      model_options: { temperature: 0.2 },
      permission_monitor: "standard",
      context_usage: {
        source: "provider",
        used_tokens: 1200,
        limit_tokens: 8000,
      },
      current_goal: { lifecycle: "active", text: "Ship feature X" },
      notification_autodrain: false,
      notification_autodrain_known: true,
      systemic_failure: {
        kind: "auth",
        message: "Token expired",
        detail: "Please re-authenticate",
      },
      reload_status: {
        phase: "needs_attention",
        label: "Reload failed",
        detail: "Invalid config",
        can_retry: true,
        failed: ["mcp"],
      },
      ...headerOverrides,
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [{ name: "execute", description: "Execute" }],
      models: [{ locator: "model-a", provider: "demo" }],
      model_groups: [],
      mcp_servers: [{ name: "fs", state: "connected", enabled: true }],
      plugins: [],
      skills: [],
      subagents: [],
    },
    fyi_updates: ["initial fyi"],
    queued_inputs: [{ id: "q1", preview: "first queued" }],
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

describe("createSessionViewsStore", () => {
  it("clears omitted optional header fields when session_header_updated arrives", () => {
    const store = createSessionViewsStore();
    const id = "local:s1";
    store.replace(id, makeSnapshot(id));

    expect(store.views[id]?.header.current_goal?.text).toBe("Ship feature X");
    expect(store.views[id]?.header.reasoning_effort).toBe("high");
    expect(store.views[id]?.header.reload_status?.phase).toBe("needs_attention");
    expect(store.views[id]?.header.systemic_failure).toEqual({
      kind: "auth",
      message: "Token expired",
      detail: "Please re-authenticate",
    });
    expect(store.views[id]?.header.context_usage?.used_tokens).toBe(1200);
    expect(store.views[id]?.header.source_control).toBe("git:main");

    // Backend sends a complete header with optional fields omitted (Rust skip_serializing_if = Option::is_none).
    const nextHeader: SessionViewSnapshot["header"] = {
      title: "Session local:s1 updated",
      title_is_manual: true,
      starred: false,
      cwd: "/tmp/local:s1",
      project_cwd: "/tmp/local:s1",
      active_facet: "execute",
      active_model: "model-a",
      model_options: {},
      permission_monitor: "standard",
      notification_autodrain: false,
      notification_autodrain_known: true,
    };

    store.applyEvent(id, {
      type: "session_header_updated",
      session_key: id,
      header: nextHeader,
    });

    expect(store.views[id]?.header.title).toBe("Session local:s1 updated");
    expect(store.views[id]?.header.current_goal).toBeUndefined();
    expect(store.views[id]?.header.reasoning_effort).toBeUndefined();
    expect(store.views[id]?.header.reload_status).toBeUndefined();
    expect(store.views[id]?.header.systemic_failure).toBeUndefined();
    expect(store.views[id]?.header.context_usage).toBeUndefined();
    expect(store.views[id]?.header.source_control).toBeUndefined();
    expect(store.views[id]?.header.model_options).toEqual({});
  });

  it("reconciles complete catalog and queue payloads without retaining stale entries", () => {
    const store = createSessionViewsStore();
    const id = "local:s1";
    store.replace(id, makeSnapshot(id));

    store.applyEvent(id, {
      type: "session_catalog_updated",
      session_key: id,
      catalog: {
        catalog_revision: "2",
        context_clear_disabled: false,
        facets: [],
        models: [],
        model_groups: [],
        mcp_servers: [],
        plugins: [],
        skills: [],
        subagents: [],
      },
    });
    expect(store.views[id]?.catalog.mcp_servers).toEqual([]);
    expect(store.views[id]?.catalog.models).toEqual([]);

    store.applyEvent(id, {
      type: "session_queue_updated",
      session_key: id,
      queued_inputs: [],
    });
    expect(store.views[id]?.queued_inputs).toEqual([]);
  });

  it("evicts removed sessions on prune and enforces LRU bound without evicting active session", () => {
    const [active, setActive] = createSignal("local:s1");
    const store = createSessionViewsStore({
      maxInactiveViews: 3,
      getActiveId: active,
    });

    // Populate s1 (active) + s2, s3, s4, s5 (4 inactive -> s2 should be evicted).
    for (const id of ["local:s1", "local:s2", "local:s3", "local:s4", "local:s5"]) {
      store.replace(id, makeSnapshot(id));
    }

    expect(store.views["local:s1"]).toBeDefined(); // active is never evicted
    expect(store.views["local:s2"]).toBeUndefined(); // oldest inactive evicted
    expect(store.views["local:s3"]).toBeDefined();
    expect(store.views["local:s4"]).toBeDefined();
    expect(store.views["local:s5"]).toBeDefined();

    // Touch s3 so s4 becomes the oldest inactive, then add s6 -> s4 evicted, s3 kept.
    store.touch("local:s3");
    store.replace("local:s6", makeSnapshot("local:s6"));
    expect(store.views["local:s3"]).toBeDefined();
    expect(store.views["local:s4"]).toBeUndefined();
    expect(store.views["local:s5"]).toBeDefined();
    expect(store.views["local:s6"]).toBeDefined();

    // Switch active to s6 and prune: only retained sessions + active survive.
    setActive("local:s6");
    store.prune(new Set(["local:s5"]));
    expect(store.views["local:s6"]).toBeDefined(); // active
    expect(store.views["local:s5"]).toBeDefined(); // retained
    expect(store.views["local:s1"]).toBeUndefined(); // removed
    expect(store.views["local:s3"]).toBeUndefined(); // removed
  });

  it("H4: reconciles queued_inputs by stable id rather than array position", () => {
    const store = createSessionViewsStore();
    const id = "local:s1";
    const snap = makeSnapshot(id);
    snap.queued_inputs = [
      { id: "q1", preview: "first queued" },
      { id: "q2", preview: "second queued" },
    ];
    store.replace(id, snap);

    reconcileSpy.mockClear();
    const nextQueue = [
      { id: "q2", preview: "second queued" },
      { id: "q3", preview: "third queued" },
    ];
    store.applyEvent(id, {
      type: "session_queue_updated",
      session_key: id,
      queued_inputs: nextQueue,
    });

    expect(store.views[id]!.queued_inputs).toEqual(nextQueue);
    expect(reconcileSpy).toHaveBeenCalledWith(nextQueue, {
      key: "id",
      merge: true,
    });

    reconcileSpy.mockClear();
    const deltaQueue = [{ id: "q3", preview: "third queued" }];
    store.applyEvent(id, {
      type: "session_turn_delta",
      session_key: id,
      turn: {
        kind: "turn",
        turn_id: "t1",
        prompt: { text: "hi", images: [] },
        entries: [],
        completion: { state: "in_progress" },
      } as unknown as Extract<
        import("./bridge-contract").BridgeEvent,
        { type: "session_turn_delta" }
      >["turn"],
      fyi_updates: [],
      queued_inputs: deltaQueue,
    });

    expect(store.views[id]!.queued_inputs).toEqual(deltaQueue);
    expect(reconcileSpy).toHaveBeenCalledWith(deltaQueue, {
      key: "id",
      merge: true,
    });
  });

  it("deduplicates compaction rename replay when the snapshot already contains the permanent ID", () => {
    const store = createSessionViewsStore();
    const id = "local:compaction-replay";
    const snap = makeSnapshot(id);
    snap.transcript = [
      {
        kind: "lifecycle_marker",
        id: "compaction-cmp-1",
        marker_type: "compaction",
        label: "Compacting context",
        compaction: {
          compaction_id: "cmp-1",
          started_at_ms: 1500,
          elapsed_ms: null,
          before_pct: 82,
          state: "running",
          reason: "manual",
        },
      },
    ];
    store.replace(id, snap);

    // Replay buffered append of the temporary ID-less queued marker.
    store.applyEvent(
      id,
      {
        type: "session_transcript_appended",
        session_key: id,
        items: [
          {
            kind: "lifecycle_marker",
            id: "queued-1000-0",
            marker_type: "compaction",
            label: "Compaction queued",
            compaction: {
              compaction_id: null,
              started_at_ms: null,
              elapsed_ms: null,
              before_pct: null,
              state: "queued",
            },
          },
        ],
      },
      true,
    );

    // Replay buffered promotion renaming queued-1000-0 -> compaction-cmp-1.
    store.applyEvent(
      id,
      {
        type: "session_compaction_updated",
        session_key: id,
        marker_id: "queued-1000-0",
        marker: {
          id: "compaction-cmp-1",
          marker_type: "compaction",
          label: "Compacting context",
          compaction: {
            compaction_id: "cmp-1",
            started_at_ms: 1200,
            elapsed_ms: null,
            before_pct: 79,
            state: "running",
            reason: "manual",
          },
        },
      },
      true,
    );

    expect(store.views[id]!.transcript).toHaveLength(1);
    expect(store.views[id]!.transcript[0]).toMatchObject({
      kind: "lifecycle_marker",
      id: "compaction-cmp-1",
      compaction: {
        compaction_id: "cmp-1",
        started_at_ms: 1500,
        before_pct: 82,
        state: "running",
      },
    });

    // Subsequent live completion mutates the single row cleanly (no stale running row left behind).
    store.applyEvent(id, {
      type: "session_compaction_updated",
      session_key: id,
      marker_id: "compaction-cmp-1",
      marker: {
        id: "compaction-cmp-1",
        marker_type: "compaction",
        label: "Context compacted",
        detail: { summary: "Compacted cleanly." },
        compaction: {
          compaction_id: "cmp-1",
          started_at_ms: 1500,
          elapsed_ms: 2100,
          before_pct: 82,
          state: "completed",
          preserved_files_count: 2,
          todos_count: 1,
          after_pct: 31,
        },
      },
    });

    expect(store.views[id]!.transcript).toHaveLength(1);
    expect(store.views[id]!.transcript[0]).toMatchObject({
      kind: "lifecycle_marker",
      id: "compaction-cmp-1",
      label: "Context compacted",
      detail: { summary: "Compacted cleanly." },
      compaction: { state: "completed", after_pct: 31 },
    });
  });

  it("keeps a newer completed snapshot row when replaying an older compaction promotion rename", () => {
    const store = createSessionViewsStore();
    const id = "local:compaction-replay-completed";
    const snap = makeSnapshot(id);
    snap.transcript = [
      {
        kind: "lifecycle_marker",
        id: "compaction-cmp-2",
        marker_type: "compaction",
        label: "Context compacted",
        detail: { summary: "Snapshot summary." },
        compaction: {
          compaction_id: "cmp-2",
          started_at_ms: 1500,
          elapsed_ms: 1800,
          before_pct: 85,
          state: "completed",
          preserved_files_count: 3,
          todos_count: 0,
          after_pct: 28,
        },
      },
    ];
    store.replace(id, snap);

    store.applyEvent(
      id,
      {
        type: "session_transcript_appended",
        session_key: id,
        items: [
          {
            kind: "lifecycle_marker",
            id: "queued-1000-0",
            marker_type: "compaction",
            label: "Compaction queued",
            compaction: {
              compaction_id: null,
              started_at_ms: null,
              elapsed_ms: null,
              before_pct: null,
              state: "queued",
            },
          },
        ],
      },
      true,
    );

    store.applyEvent(
      id,
      {
        type: "session_compaction_updated",
        session_key: id,
        marker_id: "queued-1000-0",
        marker: {
          id: "compaction-cmp-2",
          marker_type: "compaction",
          label: "Compacting context",
          compaction: {
            compaction_id: "cmp-2",
            started_at_ms: 1500,
            elapsed_ms: null,
            before_pct: 85,
            state: "running",
            reason: "manual",
          },
        },
      },
      true,
    );

    expect(store.views[id]!.transcript).toHaveLength(1);
    expect(store.views[id]!.transcript[0]).toMatchObject({
      kind: "lifecycle_marker",
      id: "compaction-cmp-2",
      label: "Context compacted",
      detail: { summary: "Snapshot summary." },
      compaction: { state: "completed", after_pct: 28 },
    });
  });

  it("deduplicates replayed anonymous queued compaction appends when one already exists", () => {
    const store = createSessionViewsStore();
    const id = "local:compaction-queued-replay";
    const snap = makeSnapshot(id);
    snap.transcript = [
      {
        kind: "lifecycle_marker",
        id: "queued-1000-0",
        marker_type: "compaction",
        label: "Compaction queued",
        compaction: {
          compaction_id: null,
          started_at_ms: null,
          elapsed_ms: null,
          before_pct: null,
          state: "queued",
        },
      },
    ];
    store.replace(id, snap);

    store.applyEvent(
      id,
      {
        type: "session_transcript_appended",
        session_key: id,
        items: [
          {
            kind: "lifecycle_marker",
            id: "queued-1005-0",
            marker_type: "compaction",
            label: "Compaction queued",
            compaction: {
              compaction_id: null,
              started_at_ms: null,
              elapsed_ms: null,
              before_pct: null,
              state: "queued",
            },
          },
        ],
      },
      true,
    );

    expect(store.views[id]!.transcript).toHaveLength(1);
    expect(store.views[id]!.transcript[0]).toMatchObject({
      kind: "lifecycle_marker",
      id: "queued-1000-0",
    });
  });

  it("merges hook warnings by ID during snapshot replay, retaining the highest count", () => {
    const store = createSessionViewsStore();
    const id = "local:hook-warning-replay";
    const markerId = "hook-warning-t1-guard-pre_model_turn-blocked";

    // Direction 1: snapshot has count 1, buffered replay event has count 2 -> updates to count 2.
    const snap1 = makeSnapshot(id);
    snap1.transcript = [
      {
        kind: "lifecycle_marker",
        id: markerId,
        marker_type: "system_notice",
        notice_kind: "hook_warning",
        rewind_target_id: "t1",
        label: "Hook 'guard' blocked (pre_model_turn)",
        detail: {
          kind: "hook_warning",
          hook_name: "guard",
          event_type: "pre_model_turn",
          outcome: "blocked",
          count: 1,
          pre_model_block: { reason: "first block" },
          additional_context: null,
        },
      },
    ];
    store.replace(id, snap1);

    store.applyEvent(
      id,
      {
        type: "session_transcript_appended",
        session_key: id,
        items: [
          {
            kind: "lifecycle_marker",
            id: markerId,
            marker_type: "system_notice",
            notice_kind: "hook_warning",
            rewind_target_id: "t1",
            label: "Hook 'guard' blocked (pre_model_turn) (2x)",
            detail: {
              kind: "hook_warning",
              hook_name: "guard",
              event_type: "pre_model_turn",
              outcome: "blocked",
              count: 2,
              pre_model_block: { reason: "second block" },
              additional_context: "extra",
            },
          },
        ],
      },
      true,
    );

    expect(store.views[id]!.transcript).toHaveLength(1);
    expect(store.views[id]!.transcript[0]).toMatchObject({
      kind: "lifecycle_marker",
      id: markerId,
      label: "Hook 'guard' blocked (pre_model_turn) (2x)",
      detail: {
        kind: "hook_warning",
        count: 2,
        pre_model_block: { reason: "second block" },
        additional_context: "extra",
      },
    });

    // Direction 2: snapshot has count 2, stale buffered replay event has count 1 -> stays at count 2.
    store.applyEvent(
      id,
      {
        type: "session_transcript_appended",
        session_key: id,
        items: [
          {
            kind: "lifecycle_marker",
            id: markerId,
            marker_type: "system_notice",
            notice_kind: "hook_warning",
            rewind_target_id: "t1",
            label: "Hook 'guard' blocked (pre_model_turn)",
            detail: {
              kind: "hook_warning",
              hook_name: "guard",
              event_type: "pre_model_turn",
              outcome: "blocked",
              count: 1,
              pre_model_block: { reason: "stale block" },
              additional_context: null,
            },
          },
        ],
      },
      true,
    );

    expect(store.views[id]!.transcript).toHaveLength(1);
    expect(store.views[id]!.transcript[0]).toMatchObject({
      kind: "lifecycle_marker",
      id: markerId,
      label: "Hook 'guard' blocked (pre_model_turn) (2x)",
      detail: {
        kind: "hook_warning",
        count: 2,
        pre_model_block: { reason: "second block" },
        additional_context: "extra",
      },
    });
  });
});

describe("live() local draft archive/restore (H1) and retarget (M6)", () => {
  beforeEach(() => {
    localStorage.clear();
    disposeSessionTerminalMock.mockClear();
    rpcCallMock.mockClear();
    connectMock.mockClear();
  });

  it.each([[undefined, 7, false], [8, 7, false], [8, 8, false], [8, 9, true]] as const)(
    "guards completed turn sidecars for snapshot %s and replay %s", (current, incoming, newer) => {
      const store = createSessionViewsStore();
      const id = "local:replay";
      const snap = makeSnapshot(id);
      const turn = { kind: "turn", turn_id: "t", completion: { state: "completed_collapsed" } } as const;
      snap.transcript = [turn as unknown as SessionViewSnapshot["transcript"][number]];
      const queue = current ? [{ id: "current", preview: "new", queue_revision: current }] : [];
      snap.queued_inputs = queue;
      store.replace(id, snap);
      const replay = [{ id: "incoming", preview: "old", queue_revision: incoming }];
      store.applyEvent(id, {
        type: "session_turn_delta", session_key: id,
        turn: { ...turn, completion: { state: "in_progress" } } as unknown as Extract<BridgeEvent, { type: "session_turn_delta" }>["turn"],
        queued_inputs: replay, fyi_updates: ["obsolete"],
      }, true);
      expect(store.views[id].queued_inputs).toEqual(newer ? replay : queue);
      expect(store.views[id].fyi_updates).toEqual(["initial fyi"]);
      expect(store.views[id].transcript[0]).toEqual(turn);
    },
  );

  it.each(["retry", "switch", "permanent"])("handles initial subscription failure (%s)", async (mode) => {
    vi.useFakeTimers();
    const client = await live();
    try {
      rpcCallMock.mockClear();
      rpcCallMock.mockRejectedValueOnce(Object.assign(Error("unavailable"), { retryable: mode !== "permanent" }));
      const unsub = client.subscribe("local:s1");
      await vi.advanceTimersByTimeAsync(199);
      expect(client.isSubscriptionReady("local:s1")).toBe(false);
      if (mode === "switch") {
        unsub();
        client.subscribe("local:s2");
      }
      await vi.advanceTimersByTimeAsync(1000);
      const ids = rpcCallMock.mock.calls.filter(([r]) => r.type === "subscribe_session").map(([r]) => r.session_key);
      expect(ids).toEqual(mode === "switch" ? ["local:s1", "local:s2"] :
        mode === "retry" ? ["local:s1", "local:s1"] : ["local:s1"]);
      expect(client.isSubscriptionReady("local:s1")).toBe(mode === "retry");
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("blocks quit between the withdrawal write and its response", async () => {
    const client = await live();
    const release = acquireSessionQueueRecall("local:s1")!;
    try {
      await expect(client.confirmQuit!({ flushTimeoutMs: 10 })).rejects.toMatchObject({ name: "PersistenceQuitError" });
      expect(rpcCallMock.mock.calls.some(([r]) => r.type === "confirm_quit")).toBe(false);
      const quit = client.confirmQuit!();
      release();
      await quit;
      expect(rpcCallMock.mock.calls.some(([r]) => r.type === "confirm_quit")).toBe(true);
    } finally {
      release();
      client.dispose();
    }
  });

  it("H1: archives a local new: draft and restores its exact payload, attachments, settings, and workbench state on Undo", async () => {
    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/demo-project",
        projectName: "demo-project",
      });
      client.setDraftControl(draftId, {
        title: "Investigate flaky build",
        model: "claude-sonnet",
        reasoning_effort: "high",
        facet: "plan",
      });
      const payload: DraftPayload = {
        parts: ["Please inspect the CI logs"],
        images: [{ media_type: "image/png", data_base64: "iVBORw0KGgo=" }],
      };
      recordDraftEdit(draftId, payload, async () => {});
      const workbenchState = {
        tabs: [
          { id: "chat", kind: "conversation", title: "Conversation", pinned: true },
          { id: "fs:README.md", kind: "file", title: "README.md", pinned: true },
        ],
        activeId: "fs:README.md",
      };
      persist("workbench:" + draftId, workbenchState);

      // Draft is live before archive.
      expect(client.summary(draftId)?.title).toBe("Investigate flaky build");

      // Archive the local draft.
      const outcome = await client.archive(draftId, false);
      expect(outcome).toBe("stopped");
      expect(client.summary(draftId)).toBeUndefined();
      expect(client.archived().some((s) => s.id === draftId)).toBe(true);
      expect(getPromptDraft(draftId)).toBeNull();

      rpcCallMock.mockClear();

      // Restore (Undo) the local draft — must not call backend undo_archive_session.
      await client.restore(draftId);
      expect(
        rpcCallMock.mock.calls.some(
          ([req]) => (req as { type?: string })?.type === "undo_archive_session",
        ),
      ).toBe(false);

      const restoredSummary = client.summary(draftId);
      const restoredView = client.view(draftId);
      expect(restoredSummary).toBeDefined();
      expect(restoredSummary?.title).toBe("Investigate flaky build");
      expect(restoredSummary?.project_name).toBe("demo-project");
      expect(restoredSummary?.project_path).toBe("/tmp/demo-project");
      expect(restoredView?.header.active_model).toBe("claude-sonnet");
      expect(restoredView?.header.reasoning_effort).toBe("high");
      expect(restoredView?.header.active_facet).toBe("plan");
      expect(client.archived().some((s) => s.id === draftId)).toBe(false);

      const restoredPayload = getPromptDraft(draftId);
      expect(restoredPayload?.parts).toEqual(["Please inspect the CI logs"]);
      expect(restoredPayload?.images).toEqual([
        { media_type: "image/png", data_base64: "iVBORw0KGgo=" },
      ]);
      expect(local<unknown>("workbench:" + draftId, null)).toEqual(
        workbenchState,
      );
    } finally {
      client.dispose();
    }
  });

  it("M6: retargetDraft retires the mounted terminal tab via closeTab: true", async () => {
    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj-a",
        projectName: "proj-a",
      });
      const ok = client.retargetDraft!(draftId, {
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj-b",
        projectName: "proj-b",
      });
      expect(ok).toBe(true);
      expect(disposeSessionTerminalMock).toHaveBeenCalledWith(
        draftId,
        expect.any(Function),
        expect.objectContaining({ closeTab: true }),
      );
    } finally {
      client.dispose();
    }
  });

  it("surfaces store_recovery_warnings from get_bootstrap", async () => {
    const warnings = [
      {
        affected_data: "client_store",
        message: "Client preferences were corrupted and reset to defaults.",
        quarantine_path: "/tmp/state/client-store.corrupt-123-abc.json",
      },
    ];
    rpcCallMock.mockImplementationOnce(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          store_recovery_warnings: warnings,
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      expect(client.storeRecoveryWarnings?.()).toEqual(warnings);
    } finally {
      client.dispose();
    }
  });

  it("tags subscribe_session and unsubscribe_session with matching monotonic (client_epoch, generation) pairs", async () => {
    const client = await live();
    try {
      rpcCallMock.mockClear();

      // First subscribe/unsubscribe pair -> (7, 1)
      const unsub1 = client.subscribe("local:s1");
      unsub1();

      // Second subscribe/unsubscribe pair -> (7, 2)
      const unsub2 = client.subscribe("local:s1");
      unsub2();

      // Overlapping subscribes: older cleanup must still send its own (7, 3), not (7, 4).
      const unsub3 = client.subscribe("local:s1");
      const unsub4 = client.subscribe("local:s1");
      unsub3();
      unsub4();

      const subAndUnsubCalls = rpcCallMock.mock.calls
        .map(([req]) => req as Record<string, unknown>)
        .filter(
          (req) =>
            req.type === "subscribe_session" ||
            req.type === "unsubscribe_session",
        );

      expect(subAndUnsubCalls).toEqual([
        {
          type: "subscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 1,
        },
        {
          type: "unsubscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 1,
        },
        {
          type: "subscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 2,
        },
        {
          type: "unsubscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 2,
        },
        {
          type: "subscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 3,
        },
        {
          type: "subscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 4,
        },
        {
          type: "unsubscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 3,
        },
        {
          type: "unsubscribe_session",
          session_key: "local:s1",
          client_epoch: 7,
          generation: 4,
        },
      ]);
    } finally {
      client.dispose();
    }
  });
});

describe("Slice 5 (#9): explicit new-conversation settings and scoped project catalogs", () => {
  beforeEach(() => {
    localStorage.clear();
    disposeSessionTerminalMock.mockClear();
    rpcCallMock.mockClear();
    connectMock.mockClear();
  });

  function makeSessionSummary(
    sessionKey: string,
    hostId: string,
    projectPath: string,
    projectName: string,
  ) {
    return {
      session_key: sessionKey,
      host_id: hostId,
      remote_host_label: hostId === "local" ? null : hostId.replace(/^ssh:/, ""),
      session_id: sessionKey.split(":").at(-1) ?? sessionKey,
      project_path: projectPath,
      project_name: projectName,
      title: `Session ${sessionKey}`,
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        unread_completion: false,
        discreet_error: null,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    };
  }

  it("omits model, facet, and reasoning_effort at launch when no explicit choices were made, even when same-project catalog is cached", async () => {
    const projASession = makeSessionSummary(
      "local:s-a",
      "local",
      "/work/proj-a",
      "proj-a",
    );
    const projASnap = makeSnapshot("local:s-a", {
      cwd: "/work/proj-a",
      project_cwd: "/work/proj-a",
      active_model: "anthropic/claude-opus-4-6",
      active_facet: "plan",
      reasoning_effort: "high",
    });
    projASnap.catalog = {
      ...projASnap.catalog,
      models: [
        {
          locator: "anthropic/claude-opus-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      facets: [
        { name: "execute", description: "Execute" },
        { name: "plan", description: "Plan" },
      ],
    };

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [projASession],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return projASnap;
      }
      if (req.type === "create_session") {
        return {
          session: makeSessionSummary(
            "local:created-1",
            String(req.host_id),
            String(req.project_path),
            "proj-a",
          ),
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      // Load local:/work/proj-a's snapshot so its catalog is cached.
      const unsub = client.subscribe("local:s-a");
      await vi.waitFor(() => {
        expect(client.view("local:s-a")).toBeDefined();
      });
      unsub();

      // Create a draft in the same project (with trailing slash to test canonicalization).
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/proj-a/",
        projectName: "proj-a",
      });

      const dv = client.view(draftId);
      // Catalog is cached for exact (local, /work/proj-a), while untouched draftView keeps
      // model/facet/effort unset (inheriting project settings) instead of guessing from a sibling session.
      expect(dv?.catalog.models.map((m) => m.locator)).toEqual([
        "anthropic/claude-opus-4-6",
      ]);
      expect(dv?.header.active_model).toBe("");
      expect(dv?.header.active_facet).toBe("");
      expect(dv?.header.reasoning_effort).toBeNull();

      rpcCallMock.mockClear();
      await client.launchDraft(draftId, {
        text: "Hello project default",
        images: [],
        client_draft_id: "cd-1",
      });

      const createReq = rpcCallMock.mock.calls
        .map(([r]) => r as Record<string, unknown>)
        .find((r) => r.type === "create_session");
      expect(createReq).toEqual({
        type: "create_session",
        host_id: "local",
        project_path: "/work/proj-a/",
      });
      expect("model" in createReq!).toBe(false);
      expect("facet" in createReq!).toBe(false);
      expect("reasoning_effort" in createReq!).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("treats unmarked model/facet/reasoningEffort on existing persisted drafts as unset and omits them at launch", async () => {
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {
              "new:legacy-1": {
                parts: ["Persisted draft prompt"],
                images: [],
              },
              __draft_sessions__: [
                {
                  id: "new:legacy-1",
                  hostId: "local",
                  hostLabel: "local",
                  projectPath: "/work/legacy",
                  projectName: "legacy",
                  title: "Persisted draft prompt",
                  model: "anthropic/claude-opus-4-6",
                  facet: "plan",
                  reasoningEffort: "high",
                  explicitEffort: false,
                },
              ],
            },
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: makeSessionSummary(
            "local:created-legacy",
            String(req.host_id),
            String(req.project_path),
            "legacy",
          ),
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const dv = client.view("new:legacy-1");
      expect(dv).toBeDefined();
      expect(dv?.header.active_model).toBe("");
      expect(dv?.header.active_facet).toBe("");
      expect(dv?.header.reasoning_effort).toBeNull();

      rpcCallMock.mockClear();
      await client.launchDraft("new:legacy-1", {
        text: "Persisted draft prompt",
        images: [],
        client_draft_id: "cd-legacy",
      });

      const createReq = rpcCallMock.mock.calls
        .map(([r]) => r as Record<string, unknown>)
        .find((r) => r.type === "create_session");
      expect(createReq).toEqual({
        type: "create_session",
        host_id: "local",
        project_path: "/work/legacy",
      });
      expect("model" in createReq!).toBe(false);
      expect("facet" in createReq!).toBe(false);
      expect("reasoning_effort" in createReq!).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("never seeds catalog or settings from a different project, same basename at different path, or different host", async () => {
    const otherSession = makeSessionSummary(
      "local:s-alpha",
      "local",
      "/work/a/app",
      "app",
    );
    const otherSnap = makeSnapshot("local:s-alpha", {
      cwd: "/work/a/app",
      project_cwd: "/work/a/app",
      active_model: "anthropic/claude-opus-4-6",
      active_facet: "plan",
      reasoning_effort: "high",
    });
    otherSnap.catalog = {
      ...otherSnap.catalog,
      models: [{ locator: "anthropic/claude-opus-4-6", provider: "anthropic" }],
      facets: [{ name: "plan", description: "Plan" }],
    };

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [otherSession],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return otherSnap;
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsub = client.subscribe("local:s-alpha");
      await vi.waitFor(() => {
        expect(client.view("local:s-alpha")).toBeDefined();
      });
      unsub();

      // Different project path with the SAME projectName ("app") on local
      const sameBasenameDraft = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/b/app",
        projectName: "app",
      });
      const sameBasenameView = client.view(sameBasenameDraft);
      expect(sameBasenameView?.catalog.models).toEqual([]);
      expect(sameBasenameView?.catalog.facets).toEqual([]);
      expect(sameBasenameView?.header.active_model).toBe("");
      expect(sameBasenameView?.header.active_facet).toBe("");
      expect(sameBasenameView?.header.reasoning_effort).toBeNull();

      // Same project path on a DIFFERENT host ("ssh:prod")
      const otherHostDraft = client.createDraft!({
        hostId: "ssh:prod",
        hostLabel: "prod",
        projectPath: "/work/a/app",
        projectName: "app",
      });
      const otherHostView = client.view(otherHostDraft);
      expect(otherHostView?.catalog.models).toEqual([]);
      expect(otherHostView?.catalog.facets).toEqual([]);
      expect(otherHostView?.header.active_model).toBe("");
      expect(otherHostView?.header.active_facet).toBe("");
      expect(otherHostView?.header.reasoning_effort).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("retargetDraft preserves draft content and revalidates explicit model/facet/effort against the new destination catalog", async () => {
    const sessA = makeSessionSummary("local:s-a", "local", "/work/a", "a");
    const sessB = makeSessionSummary("local:s-b", "local", "/work/b", "b");
    const snapA = makeSnapshot("local:s-a", {
      cwd: "/work/a",
      project_cwd: "/work/a",
    });
    snapA.catalog = {
      ...snapA.catalog,
      models: [
        {
          locator: "anthropic/claude-opus-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "a-only-model",
          provider: "custom",
          reasoning_efforts: ["high"],
        },
      ],
      facets: [
        { name: "execute", description: "Execute" },
        { name: "plan", description: "Plan" },
        { name: "review", description: "Review" },
      ],
    };
    const snapB = makeSnapshot("local:s-b", {
      cwd: "/work/b",
      project_cwd: "/work/b",
    });
    snapB.catalog = {
      ...snapB.catalog,
      models: [
        {
          locator: "anthropic/claude-opus-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium"],
        },
      ],
      facets: [
        { name: "execute", description: "Execute" },
        { name: "plan", description: "Plan" },
      ],
    };

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [sessA, sessB],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return req.session_key === "local:s-b" ? snapB : snapA;
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsubA = client.subscribe("local:s-a");
      await vi.waitFor(() => expect(client.view("local:s-a")).toBeDefined());
      unsubA();

      const unsubB = client.subscribe("local:s-b");
      await vi.waitFor(() => expect(client.view("local:s-b")).toBeDefined());
      unsubB();

      // 1. Draft in /work/a with model supported in /work/b, but unsupported effort ("high") and facet ("review").
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/a",
        projectName: "a",
      });
      recordDraftEdit(
        draftId,
        { parts: ["Keep this draft text"], images: [] },
        async () => {},
      );
      client.setDraftControl(draftId, {
        model: "anthropic/claude-opus-4-6",
        reasoning_effort: "high",
        facet: "review",
      });

      expect(
        client.retargetDraft!(draftId, {
          hostId: "local",
          hostLabel: "local",
          projectPath: "/work/b",
          projectName: "b",
        }),
      ).toBe(true);

      // Draft content preserved; model kept; unsupported effort & facet cleared (inheriting project B settings).
      expect(getPromptDraft(draftId)?.parts).toEqual(["Keep this draft text"]);
      const viewInB = client.view(draftId);
      expect(viewInB?.header.active_model).toBe("anthropic/claude-opus-4-6");
      expect(viewInB?.header.reasoning_effort).toBeNull();
      expect(viewInB?.header.active_facet).toBe("");
      const persistedInB = getStoredDraftSessions().find((d) => d.id === draftId);
      expect(persistedInB?.explicitFacet).toBeUndefined();
      expect(persistedInB?.explicitEffort).toBeUndefined();

      // 2. Choose an effort ("medium") and facet ("plan") supported in /work/b, then retarget to unknown /work/c.
      client.setDraftControl(draftId, {
        model: "anthropic/claude-opus-4-6",
        reasoning_effort: "medium",
        facet: "plan",
      });
      expect(
        client.retargetDraft!(draftId, {
          hostId: "ssh:remote",
          hostLabel: "remote",
          projectPath: "/work/c",
          projectName: "c",
        }),
      ).toBe(true);

      // Unknown destination catalog preserves explicit choices and does NOT seed another project's catalog.
      const viewInC = client.view(draftId);
      expect(viewInC?.catalog.models).toEqual([]);
      expect(viewInC?.header.active_model).toBe("anthropic/claude-opus-4-6");
      expect(viewInC?.header.reasoning_effort).toBe("medium");
      expect(viewInC?.header.active_facet).toBe("plan");

      // 3. Choose an A-only model and retarget from /work/a -> /work/b -> clears unsupported model and its effort, keeps supported facet.
      client.retargetDraft!(draftId, {
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/a",
        projectName: "a",
      });
      client.setDraftControl(draftId, {
        model: "a-only-model",
        reasoning_effort: "high",
        facet: "plan",
      });
      client.retargetDraft!(draftId, {
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/b",
        projectName: "b",
      });
      const viewInBAgain = client.view(draftId);
      expect(viewInBAgain?.header.active_model).toBe("");
      expect(viewInBAgain?.header.reasoning_effort).toBeNull();
      expect(viewInBAgain?.header.active_facet).toBe("plan");
      expect(
        getStoredDraftSessions().find((d) => d.id === draftId)?.explicitModel,
      ).toBeUndefined();
      expect(getPromptDraft(draftId)?.parts).toEqual(["Keep this draft text"]);
    } finally {
      client.dispose();
    }
  });

  it("draftView does not guess defaults from sibling sessions or catalog order, resolves model default_reasoning reactively, and sends explicit selections on launch", async () => {
    const sessA = makeSessionSummary("local:s-async", "local", "/work/async", "async");
    const snapA = makeSnapshot("local:s-async", {
      cwd: "/work/async",
      project_cwd: "/work/async",
      active_model: "openai/gpt-5.4",
      active_facet: "plan",
      reasoning_effort: "high",
    });
    snapA.catalog = {
      ...snapA.catalog,
      facets: [
        { name: "execute", description: "Execute changes" },
        { name: "plan", description: "Plan only" },
      ],
      models: [
        {
          locator: "anthropic/claude-sonnet-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium", "high"],
          default_reasoning: "medium",
        },
        {
          locator: "openai/gpt-5.4",
          provider: "openai",
          reasoning_efforts: ["low", "medium", "high"],
          default_reasoning: "high",
        },
      ],
    };

    const createCalls: Array<Record<string, unknown>> = [];
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [sessA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return snapA;
      }
      if (req.type === "create_session") {
        createCalls.push(req);
        return {
          session: makeSessionSummary(
            `local:created-${createCalls.length}`,
            "local",
            "/work/async",
            "async",
          ),
        };
      }
      if (req.type === "send_prompt") {
        return { client_draft_id: req.client_draft_id, disposition: "accepted" };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      // Create draft BEFORE any session in /work/async has loaded its catalog.
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/async",
        projectName: "async",
      });
      expect(client.view(draftId)?.header.active_facet).toBe("");
      expect(client.view(draftId)?.header.active_model).toBe("");
      expect(client.view(draftId)?.header.reasoning_effort).toBeNull();

      // Load sibling session switched to plan / openai/gpt-5.4 / high.
      // Untouched draft must NOT copy sibling's active settings OR catalog[0] entries.
      const unsub = client.subscribe("local:s-async");
      await vi.waitFor(() => {
        expect(client.view(draftId)?.catalog.facets.map((f) => f.name)).toEqual([
          "execute",
          "plan",
        ]);
      });
      expect(client.view(draftId)?.header.active_facet).toBe("");
      expect(client.view(draftId)?.header.active_model).toBe("");
      expect(client.view(draftId)?.header.reasoning_effort).toBeNull();

      // Selecting a model explicitly resolves that model's default_reasoning from the catalog.
      client.setDraftControl(draftId, { model: "anthropic/claude-sonnet-4-6" });
      expect(client.view(draftId)?.header.active_model).toBe(
        "anthropic/claude-sonnet-4-6",
      );
      expect(client.view(draftId)?.header.reasoning_effort).toBe("medium");

      // Explicitly selecting "plan" (matching sibling) sends both facet & model on launch.
      client.setDraftControl(draftId, { facet: "plan" });
      expect(client.view(draftId)?.header.active_facet).toBe("plan");
      await client.launchDraft!(draftId, {
        text: "Run in plan",
        images: [],
        client_draft_id: "draft-explicit-1",
      });
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]).toMatchObject({
        type: "create_session",
        host_id: "local",
        project_path: "/work/async",
        facet: "plan",
        model: "anthropic/claude-sonnet-4-6",
      });

      // A fresh untouched draft in the same project omits facet/model/reasoning_effort on launch.
      const untouchedId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/async",
        projectName: "async",
      });
      await client.launchDraft!(untouchedId, {
        text: "Inherit defaults",
        images: [],
        client_draft_id: "draft-untouched-1",
      });
      expect(createCalls).toHaveLength(2);
      expect("facet" in createCalls[1]).toBe(false);
      expect("model" in createCalls[1]).toBe(false);
      expect("reasoning_effort" in createCalls[1]).toBe(false);
      unsub();
    } finally {
      client.dispose();
    }
  });

  it("stopped snapshots with empty catalogs do not overwrite cached project catalogs or clear valid draft settings on retarget", async () => {
    const liveA = makeSessionSummary("local:s-a-live", "local", "/work/a", "a");
    const stoppedA = {
      ...makeSessionSummary("local:s-a-stopped", "local", "/work/a", "a"),
      lifecycle: "stopped" as const,
    };
    const stoppedOnly = {
      ...makeSessionSummary(
        "local:s-stopped-only",
        "local",
        "/work/stopped-only",
        "stopped-only",
      ),
      lifecycle: "stopped" as const,
    };
    const snapLiveA = makeSnapshot("local:s-a-live", {
      cwd: "/work/a",
      project_cwd: "/work/a",
    });
    snapLiveA.catalog = {
      ...snapLiveA.catalog,
      models: [
        {
          locator: "anthropic/claude-opus-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      facets: [{ name: "plan", description: "Plan" }],
    };
    const snapStoppedA = makeSnapshot("local:s-a-stopped", {
      cwd: "/work/a",
      project_cwd: "/work/a",
    });
    snapStoppedA.daemon_epoch = "stopped";
    snapStoppedA.catalog = {
      ...snapStoppedA.catalog,
      models: [],
      facets: [],
    };
    const snapStoppedOnly = makeSnapshot("local:s-stopped-only", {
      cwd: "/work/stopped-only",
      project_cwd: "/work/stopped-only",
    });
    snapStoppedOnly.daemon_epoch = "stopped";
    snapStoppedOnly.catalog = {
      ...snapStoppedOnly.catalog,
      models: [],
      facets: [],
    };

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [liveA, stoppedA, stoppedOnly],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        if (req.session_key === "local:s-a-live") return snapLiveA;
        if (req.session_key === "local:s-a-stopped") return snapStoppedA;
        if (req.session_key === "local:s-stopped-only") return snapStoppedOnly;
      }
      return { ok: true };
    });

    const client = await live();
    try {
      // Cache valid catalog for /work/a from the live session.
      const unsubLiveA = client.subscribe("local:s-a-live");
      await vi.waitFor(() =>
        expect(client.view("local:s-a-live")).toBeDefined(),
      );
      unsubLiveA();

      // Open a stopped same-project session whose synthetic snapshot has an empty catalog.
      const unsubStoppedA = client.subscribe("local:s-a-stopped");
      await vi.waitFor(() =>
        expect(client.view("local:s-a-stopped")).toBeDefined(),
      );
      unsubStoppedA();

      // Open a stopped session in a project with no live catalog at all (tests fallback lookup).
      const unsubStoppedOnly = client.subscribe("local:s-stopped-only");
      await vi.waitFor(() =>
        expect(client.view("local:s-stopped-only")).toBeDefined(),
      );
      unsubStoppedOnly();

      // Create a draft in another project with valid explicit settings and retarget to /work/a.
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/other",
        projectName: "other",
      });
      client.setDraftControl(draftId, {
        model: "anthropic/claude-opus-4-6",
        reasoning_effort: "high",
        facet: "plan",
      });

      expect(
        client.retargetDraft!(draftId, {
          hostId: "local",
          hostLabel: "local",
          projectPath: "/work/a",
          projectName: "a",
        }),
      ).toBe(true);

      // Cached /work/a catalog must remain intact and preserve all valid explicit settings.
      const viewInA = client.view(draftId);
      expect(viewInA?.catalog.models.map((m) => m.locator)).toEqual([
        "anthropic/claude-opus-4-6",
      ]);
      expect(viewInA?.header.active_model).toBe("anthropic/claude-opus-4-6");
      expect(viewInA?.header.reasoning_effort).toBe("high");
      expect(viewInA?.header.active_facet).toBe("plan");

      // Retargeting to a project whose only known view is a stopped snapshot must NOT treat its
      // empty catalog as authoritative and clear explicit settings.
      expect(
        client.retargetDraft!(draftId, {
          hostId: "local",
          hostLabel: "local",
          projectPath: "/work/stopped-only",
          projectName: "stopped-only",
        }),
      ).toBe(true);

      const viewInStoppedOnly = client.view(draftId);
      expect(viewInStoppedOnly?.header.active_model).toBe(
        "anthropic/claude-opus-4-6",
      );
      expect(viewInStoppedOnly?.header.reasoning_effort).toBe("high");
      expect(viewInStoppedOnly?.header.active_facet).toBe("plan");
    } finally {
      client.dispose();
    }
  });

  it("setDraftControl clears incompatible explicit reasoning effort on model change and preserves compatible effort", async () => {
    const sessA = makeSessionSummary("local:s-a", "local", "/work/a", "a");
    const snapA = makeSnapshot("local:s-a", {
      cwd: "/work/a",
      project_cwd: "/work/a",
    });
    snapA.catalog = {
      ...snapA.catalog,
      models: [
        {
          locator: "anthropic/claude-opus-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "openai/o3",
          provider: "openai",
          reasoning_efforts: ["medium", "high"],
        },
        {
          locator: "anthropic/claude-sonnet-4-6",
          provider: "anthropic",
          reasoning_efforts: ["low", "medium"],
        },
        {
          locator: "openai/gpt-4o-mini",
          provider: "openai",
        },
      ],
    };

    const createSessionCalls: Array<Record<string, unknown>> = [];
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [sessA],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return snapA;
      }
      if (req.type === "create_session") {
        createSessionCalls.push(req);
        return {
          session: makeSessionSummary("local:s-launched", "local", "/work/a", "a"),
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsub = client.subscribe("local:s-a");
      await vi.waitFor(() => expect(client.view("local:s-a")).toBeDefined());
      unsub();

      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/a",
        projectName: "a",
      });
      recordDraftEdit(
        draftId,
        { parts: ["hello"], images: [] },
        async () => {},
      );
      client.setDraftControl(draftId, {
        model: "anthropic/claude-opus-4-6",
        reasoning_effort: "high",
      });
      expect(client.view(draftId)?.header.active_model).toBe(
        "anthropic/claude-opus-4-6",
      );
      expect(client.view(draftId)?.header.reasoning_effort).toBe("high");

      // Changing to a model that also supports "high" (e.g. via /model openai/o3) preserves it.
      client.setDraftControl(draftId, { model: "openai/o3" });
      expect(client.view(draftId)?.header.active_model).toBe("openai/o3");
      expect(client.view(draftId)?.header.reasoning_effort).toBe("high");

      // Changing to a model that does not support "high" clears explicitEffort before persistence and launch.
      client.setDraftControl(draftId, { model: "anthropic/claude-sonnet-4-6" });
      expect(client.view(draftId)?.header.active_model).toBe(
        "anthropic/claude-sonnet-4-6",
      );
      expect(client.view(draftId)?.header.reasoning_effort).toBeNull();

      // Verify persisted draft state also cleared explicitEffort.
      const persistedSonnet = getStoredDraftSessions().find(
        (d) => d.id === draftId,
      );
      expect(persistedSonnet?.explicitModel).toBe(
        "anthropic/claude-sonnet-4-6",
      );
      expect(persistedSonnet?.explicitEffort).toBeUndefined();

      // Set a compatible effort ("medium"), then switch to a model with no reasoning_efforts -> clears it.
      client.setDraftControl(draftId, { reasoning_effort: "medium" });
      expect(client.view(draftId)?.header.reasoning_effort).toBe("medium");

      client.setDraftControl(draftId, { model: "openai/gpt-4o-mini" });
      expect(client.view(draftId)?.header.active_model).toBe(
        "openai/gpt-4o-mini",
      );
      expect(client.view(draftId)?.header.reasoning_effort).toBeNull();

      // Launching the draft must not send the cleared incompatible reasoning_effort.
      await client.launchDraft!(draftId, {
        text: "hello",
        images: [],
        client_draft_id: "draft-effort-1",
      });
      expect(createSessionCalls).toHaveLength(1);
      expect(createSessionCalls[0].model).toBe("openai/gpt-4o-mini");
      expect(createSessionCalls[0].reasoning_effort).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  it("Fix 1 & 2: stale subscription cleanup preserves newer active selection and stale refresh skips replay without leaking owners", async () => {
    const sent: Array<Record<string, unknown>> = [];
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      sent.push(req);
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-A",
          client_epoch: 5,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const cleanupA = client.subscribe("local:sess-a");
      await Promise.resolve();
      await Promise.resolve();
      expect(client.isSubscriptionReady("local:sess-a")).toBe(true);

      // Switch to sess-b BEFORE cleaning up sess-a.
      const cleanupB = client.subscribe("local:sess-b");
      await Promise.resolve();
      await Promise.resolve();
      expect(client.isSubscriptionReady("local:sess-b")).toBe(true);

      // Stale cleanup for sess-a MUST NOT drop sess-b readiness or active selection,
      // while still sending unsubscribe_session for sess-a's original owner.
      cleanupA();
      await Promise.resolve();
      expect(client.isSubscriptionReady("local:sess-b")).toBe(true);

      const unsubA = sent.find(
        (r) => r.type === "unsubscribe_session" && r.session_key === "local:sess-a",
      );
      expect(unsubA).toEqual({
        type: "unsubscribe_session",
        session_key: "local:sess-a",
        client_epoch: 5,
        generation: 1,
      });

      // Fix 2: Calling refresh() on the abandoned sess-a MUST skip replay completely (no orphan subscribe_session).
      const beforeCount = sent.filter(
        (r) => r.type === "subscribe_session" && r.session_key === "local:sess-a",
      ).length;
      await client.refresh("local:sess-a");
      const afterCount = sent.filter(
        (r) => r.type === "subscribe_session" && r.session_key === "local:sess-a",
      ).length;
      expect(afterCount).toBe(beforeCount);
      expect(client.isSubscriptionReady("local:sess-b")).toBe(true);

      cleanupB();
      await Promise.resolve();
    } finally {
      client.dispose();
    }
  });

  it("Fix 3 & 4: reconnect awaits fresh bootstrap ownership, resets epoch on backend_incarnation_id change, and allocates a distinct monotonic owner", async () => {
    let hooksRef: { onReconnected?: () => void } | undefined;
    connectMock.mockImplementationOnce((_ev, _fail, hooks) => {
      hooksRef = hooks as { onReconnected?: () => void };
      return rpcCallMock;
    });

    const callOrder: string[] = [];
    let bootstrapCount = 0;
    let releaseReconnectBoot!: () => void;
    const reconnectBootGate = new Promise<void>((r) => {
      releaseReconnectBoot = r;
    });
    const sent: Array<Record<string, unknown>> = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      sent.push(req);
      if (req.type === "get_bootstrap") {
        bootstrapCount += 1;
        if (bootstrapCount === 1) {
          callOrder.push("boot-1");
          return {
            backend_incarnation_id: "inc-old",
            client_epoch: 9,
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          };
        }
        if (bootstrapCount === 2) {
          callOrder.push("boot-2-start");
          await reconnectBootGate;
          callOrder.push("boot-2-done");
          // Backend restarted: new incarnation with lower client_epoch (1 < 9)!
          return {
            backend_incarnation_id: "inc-new",
            client_epoch: 1,
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          };
        }
        // Third bootstrap: same incarnation and same epoch (1) on another reconnect.
        callOrder.push("boot-3");
        return {
          backend_incarnation_id: "inc-new",
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        callOrder.push(
          `sub:${req.client_epoch}:${req.generation}`,
        );
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const cleanup = client.subscribe("local:recon-1");
      await Promise.resolve();
      await Promise.resolve();
      expect(callOrder).toEqual(["boot-1", "sub:9:1"]);

      // Trigger reconnect: subscribe_session MUST wait for boot-2 to finish!
      hooksRef?.onReconnected?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(callOrder).toEqual(["boot-1", "sub:9:1", "boot-2-start"]);

      // Release boot-2 (new incarnation, lower epoch 1).
      releaseReconnectBoot();
      await new Promise((r) => setTimeout(r, 10));
      expect(callOrder).toEqual([
        "boot-1",
        "sub:9:1",
        "boot-2-start",
        "boot-2-done",
        "sub:1:1",
      ]);

      // Trigger another reconnect where incarnation & client_epoch stay 1:
      // MUST still allocate a distinct monotonic generation (1:2, not 1:1)!
      hooksRef?.onReconnected?.();
      await new Promise((r) => setTimeout(r, 10));
      expect(callOrder).toEqual([
        "boot-1",
        "sub:9:1",
        "boot-2-start",
        "boot-2-done",
        "sub:1:1",
        "boot-3",
        "sub:1:2",
      ]);

      cleanup();
      await Promise.resolve();
    } finally {
      client.dispose();
    }
  });

  it("Fix 5 (quit consolidation): confirmQuit retries failed draft writes once via drafts.ts and blocks quit while draft failures remain", async () => {
    resetDraftRegistryForTest();
    let failDraftWrites = true;
    let draftPutCalls = 0;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-q",
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "put_client_store_entry" && req.namespace === "prompt_drafts") {
        draftPutCalls += 1;
        if (failDraftWrites) {
          throw new Error("disk offline");
        }
      }
      return { ok: true };
    });

    const client = await live();
    try {
      recordDraftEdit(
        "local:quit-draft",
        { parts: ["unsaved draft"], images: [] },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(draftPutCalls).toBe(1);
      expect(getSessionDraftWriteFailure("local:quit-draft")?.error).toBe(
        "disk offline",
      );

      // Quit with retryFailedWrites while still failing -> retries ONCE (not twice!) and throws PersistenceQuitError.
      await expect(
        client.confirmQuit!({ retryFailedWrites: true }),
      ).rejects.toMatchObject({ name: "PersistenceQuitError" });
      expect(draftPutCalls).toBe(2);

      // Now disk recovers -> quit with retryFailedWrites retries ONCE and succeeds!
      failDraftWrites = false;
      await client.confirmQuit!({ retryFailedWrites: true });
      expect(draftPutCalls).toBe(3);
      expect(getSessionDraftWriteFailure("local:quit-draft")).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("Fix 6: launchDraft preserves newer edits made on realKey during send_prompt and reconciles recall_stash through the mounted editor", async () => {
    resetDraftRegistryForTest();
    let releaseSendPrompt!: () => void;
    const sendPromptGate = new Promise<void>((r) => {
      releaseSendPrompt = r;
    });

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-6",
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:real-fix6",
            host_id: "local",
            remote_host_label: null,
            session_id: "real-fix6",
            project_path: "/work/fix6",
            project_name: "fix6",
            title: "Fix6",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
        };
      }
      if (req.type === "send_prompt") {
        await sendPromptGate;
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    const restoreCalls: Array<{
      value: DraftPayload;
      opts?: { notice?: string; preserveDom?: boolean };
    }> = [];
    let unregEditor: (() => void) | undefined;

    client.onDraftPromoted!((_draftId, realKey) => {
      unregEditor = registerMountedDraftEditor(
        realKey,
        () => {},
        (value, opts) => {
          restoreCalls.push({ value, opts });
        },
        () => getPromptDraft(realKey),
      );
      // Simulate operator typing a newer draft on realKey while send_prompt is awaiting ack.
      recordDraftEdit(
        realKey,
        { parts: ["Typed during send_prompt"], images: [] },
        undefined,
        { immediate: true },
      );
    });

    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/fix6",
        projectName: "fix6",
      });
      recordDraftEdit(
        draftId,
        {
          parts: ["First prompt"],
          images: [],
          recall_stash: { parts: ["Original stashed draft"], images: [] },
          failed_prompt: null,
        },
        undefined,
        { immediate: true },
      );

      const launchPromise = client.launchDraft(draftId, {
        text: "First prompt",
        images: [],
        client_draft_id: "cid-fix6",
      });

      await new Promise((r) => setTimeout(r, 10));
      releaseSendPrompt();
      await launchPromise;

      const finalDraft = getPromptDraft("local:real-fix6");
      expect(finalDraft?.parts).toEqual(["Typed during send_prompt"]);
      expect(finalDraft?.recall_stash?.parts).toEqual(["Original stashed draft"]);
      expect(restoreCalls).toHaveLength(1);
      expect(restoreCalls[0]?.opts?.preserveDom).toBe(true);
      expect(restoreCalls[0]?.value.parts).toEqual(["Typed during send_prompt"]);
      expect(restoreCalls[0]?.value.recall_stash?.parts).toEqual([
        "Original stashed draft",
      ]);
    } finally {
      unregEditor?.();
      client.dispose();
    }
  });

  it("Fix 7: launchDraft retains source draft when destination persistence fails and deletes source only after retry succeeds", async () => {
    resetDraftRegistryForTest();
    let failRealKeyWrite = true;
    const persistedPromptDrafts = new Map<string, unknown>();

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-7",
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:real-fix7",
            host_id: "local",
            remote_host_label: null,
            session_id: "real-fix7",
            project_path: "/work/fix7",
            project_name: "fix7",
            title: "Fix7",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
          config_error: "invalid model",
        };
      }
      if (req.type === "put_client_store_entry" && req.namespace === "prompt_drafts") {
        const key = String(req.key);
        if (key === "local:real-fix7" && failRealKeyWrite) {
          throw new Error("dest write failed");
        }
        if (req.value === null) {
          persistedPromptDrafts.delete(key);
        } else {
          persistedPromptDrafts.set(key, req.value);
        }
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/fix7",
        projectName: "fix7",
      });
      recordDraftEdit(
        draftId,
        { parts: ["Important unsent first prompt"], images: [] },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(persistedPromptDrafts.has(draftId)).toBe(true);

      // launchDraft hits config_error and fails to persist onto local:real-fix7.
      await expect(
        client.launchDraft(draftId, {
          text: "Important unsent first prompt",
          images: [],
          client_draft_id: "cid-fix7",
        }),
      ).rejects.toThrow("initial settings failed");

      // Source draft MUST remain intact in durable storage & storedDraftSessions!
      expect(persistedPromptDrafts.has(draftId)).toBe(true);
      expect(getPromptDraft(draftId)?.parts).toEqual([
        "Important unsent first prompt",
      ]);
      expect(getStoredDraftSessions().some((d) => d.id === draftId)).toBe(true);
      expect(getSessionDraftWriteFailure("local:real-fix7")?.error).toBe(
        "dest write failed",
      );

      // Once destination write recovers and retries, source draft is cleaned up!
      failRealKeyWrite = false;
      expect(await retrySessionDraftWrite("local:real-fix7")).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(persistedPromptDrafts.has("local:real-fix7")).toBe(true);
      expect(persistedPromptDrafts.has(draftId)).toBe(false);
      expect(getStoredDraftSessions().some((d) => d.id === draftId)).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("R53 Fix 1: gates subscribe, refresh, and obsolete unsubscribe_session during and after reconnect bootstrap", async () => {
    let hooksRef: { onReconnected?: () => void } | undefined;
    connectMock.mockImplementationOnce((_ev, _fail, hooks) => {
      hooksRef = hooks as { onReconnected?: () => void };
      return rpcCallMock;
    });

    const sent: Array<Record<string, unknown>> = [];
    let bootstrapCount = 0;
    let releaseReconnectBootstrap!: () => void;
    const reconnectBootstrapGate = new Promise<void>((resolve) => {
      releaseReconnectBootstrap = resolve;
    });

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      sent.push(req);
      if (req.type === "get_bootstrap") {
        bootstrapCount += 1;
        if (bootstrapCount === 1) {
          return {
            backend_incarnation_id: "inc-old",
            client_epoch: 9,
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          };
        }
        await reconnectBootstrapGate;
        return {
          backend_incarnation_id: "inc-new",
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const cleanupOld = client.subscribe("local:s1");
      await Promise.resolve();
      await Promise.resolve();
      expect(client.isSubscriptionReady("local:s1")).toBe(true);

      sent.length = 0;

      // Trigger reconnect: get_bootstrap for inc-new is now pending.
      hooksRef?.onReconnected?.();
      await Promise.resolve();

      // While reconnect bootstrap is pending:
      // 1. refresh() must wait for fresh bootstrap and NOT send old (9, *)
      const refreshPromise = client.refresh("local:s1");
      // 2. direct subscribe() must wait for fresh bootstrap and NOT send old (9, *)
      const cleanupNew = client.subscribe("local:s2");
      // 3. obsolete cleanup from previous connection/incarnation must be suppressed
      cleanupOld();
      await Promise.resolve();
      await Promise.resolve();

      const sentWhilePending = sent.filter(
        (r) =>
          r.type === "subscribe_session" || r.type === "unsubscribe_session",
      );
      expect(sentWhilePending).toEqual([]);

      // Release reconnect bootstrap with new incarnation (client_epoch: 1).
      releaseReconnectBootstrap();
      await refreshPromise;
      await new Promise((r) => setTimeout(r, 15));

      const afterBootstrap = sent.filter(
        (r) =>
          r.type === "subscribe_session" || r.type === "unsubscribe_session",
      );
      expect(afterBootstrap.length).toBeGreaterThan(0);
      for (const req of afterBootstrap) {
        expect(req.client_epoch).toBe(1);
      }
      expect(
        afterBootstrap.some(
          (r) => r.type === "subscribe_session" && r.session_key === "local:s2",
        ),
      ).toBe(true);
      expect(
        afterBootstrap.some(
          (r) =>
            r.type === "unsubscribe_session" && r.session_key === "local:s1",
        ),
      ).toBe(false);

      // Cleaning up the new subscription on the current incarnation sends unsubscribe with client_epoch: 1.
      cleanupNew();
      await Promise.resolve();
      expect(
        sent.some(
          (r) =>
            r.type === "unsubscribe_session" &&
            r.session_key === "local:s2" &&
            r.client_epoch === 1,
        ),
      ).toBe(true);
    } finally {
      client.dispose();
    }
  });

  it("R53 Fix 4: launchDraft migrates failed_prompt alongside recall_stash and awaits destination persistence before deleting source", async () => {
    resetDraftRegistryForTest();
    let failRealKeyWrite = true;
    const persistedPromptDrafts = new Map<string, unknown>();

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-r53-4",
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:real-r53-4",
            host_id: "local",
            remote_host_label: null,
            session_id: "real-r53-4",
            project_path: "/work/r53-4",
            project_name: "r53-4",
            title: "R53-4",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
          config_error: null,
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "prompt_drafts"
      ) {
        const key = String(req.key);
        if (key === "local:real-r53-4" && failRealKeyWrite) {
          throw new Error("dest write failed");
        }
        if (req.value === null) {
          persistedPromptDrafts.delete(key);
        } else {
          persistedPromptDrafts.set(key, req.value);
        }
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r53-4",
        projectName: "r53-4",
      });
      recordDraftEdit(
        draftId,
        {
          parts: ["Prompt to send"],
          images: [],
          recall_stash: null,
          failed_prompt: {
            payload: { parts: ["Earlier failed prompt"], images: [] },
            error: "Earlier failure",
          },
        },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(persistedPromptDrafts.has(draftId)).toBe(true);

      await client.launchDraft(draftId, {
        text: "Prompt to send",
        images: [],
        client_draft_id: "cid-r53-4",
      });

      // failed_prompt MUST be migrated onto local:real-r53-4!
      const destDraft = getPromptDraft("local:real-r53-4");
      expect(destDraft?.failed_prompt).toEqual({
        payload: { parts: ["Earlier failed prompt"], images: [] },
        error: "Earlier failure",
      });

      // Because destination write failed, source draft MUST remain intact until retry succeeds!
      expect(persistedPromptDrafts.has(draftId)).toBe(true);
      expect(getStoredDraftSessions().some((d) => d.id === draftId)).toBe(true);

      // Once destination write recovers and retries, source draft is cleaned up.
      failRealKeyWrite = false;
      expect(await retrySessionDraftWrite("local:real-r53-4")).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(persistedPromptDrafts.has("local:real-r53-4")).toBe(true);
      expect(persistedPromptDrafts.has(draftId)).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("R53 Fix 6: stale lazy-draft subscription cleanup does not deselect or prune a newer subscription for the same draft", async () => {
    resetDraftRegistryForTest();
    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r53-6",
        projectName: "r53-6",
      });

      const unsub1 = client.subscribe(draftId);
      const unsub2 = client.subscribe(draftId);

      // Stale cleanup for the first subscription MUST NOT prune or deselect the newer subscription.
      unsub1();
      expect(client.view(draftId)).toBeDefined();
      expect(client.summary(draftId)?.session_key).toBe(draftId);

      // Current subscription cleanup DOES prune the empty draft.
      unsub2();
      expect(client.view(draftId)).toBeUndefined();
      expect(client.summary(draftId)).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  it("R55: non-turn error domains (history/jobs/resync) do not fire turn-failure notifications or suppress completion notifications", async () => {
    let onEvent: ((ev: Record<string, unknown>) => void) | undefined;
    connectMock.mockImplementationOnce((events?: unknown) => {
      onEvent = events as ((ev: Record<string, unknown>) => void) | undefined;
      return rpcCallMock;
    });

    const makeSession = (
      activityOverrides: Record<string, unknown> = {},
    ) => ({
      session_key: "local:notif-1",
      host_id: "local",
      remote_host_label: null,
      session_id: "notif-1",
      project_path: "/work/notif",
      project_name: "notif",
      title: "Notif Session",
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        unread_completion: false,
        unread_error: false,
        discreet_error: null,
        ...activityOverrides,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    });

    rpcCallMock.mockImplementationOnce(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 7,
          sessions: [makeSession({ turn_in_flight: true })],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: { notifications_turn_mode: "always" },
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const emitted: Array<{ kind: string; subtitle?: string; body: string }> =
      [];
    const win = window as Window & {
      __PT_NOTIFICATION_SINK__?: (item: {
        kind: string;
        subtitle?: string;
        body: string;
      }) => void;
    };
    const prevSink = win.__PT_NOTIFICATION_SINK__;
    win.__PT_NOTIFICATION_SINK__ = (item) => {
      emitted.push({
        kind: item.kind,
        subtitle: item.subtitle,
        body: item.body,
      });
    };

    const client = await live();
    try {
      expect(onEvent).toBeTypeOf("function");

      // Non-turn errors (history, jobs, resync) appear in discreet_error while turn completes:
      // must NOT emit a turn-failure notification and must NOT suppress the completion notification!
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession({
            turn_in_flight: false,
            last_completed_turn_id: "turn-1",
            unread_completion: true,
            unread_error: true,
            discreet_error: "jobs fetch failed: timeout",
            error_domains: {
              history: "history tail fetch failed: timeout",
              jobs: "jobs fetch failed: timeout",
              resync: "resync failed",
            },
          }),
        ],
        archived_recent: [],
      });

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        kind: "completed",
        subtitle: "Completed",
      });

      // A genuine terminal turn error in error_domains.turn DOES emit a turn-failure notification.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession({
            turn_in_flight: true,
            unread_completion: false,
            unread_error: false,
            discreet_error: "jobs fetch failed: timeout",
            error_domains: {
              jobs: "jobs fetch failed: timeout",
            },
          }),
        ],
        archived_recent: [],
      });
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession({
            turn_in_flight: false,
            unread_completion: false,
            unread_error: true,
            discreet_error: "Turn failed",
            error_domains: {
              turn: "Turn failed",
              jobs: "jobs fetch failed: timeout",
            },
          }),
        ],
        archived_recent: [],
      });

      expect(emitted).toHaveLength(2);
      expect(emitted[1]).toMatchObject({
        kind: "failure",
        subtitle: "Turn failed",
        body: "Turn failed",
      });
    } finally {
      win.__PT_NOTIFICATION_SINK__ = prevSink;
      client.dispose();
    }
  });

  it("R58: non-terminal ModelError while turn_in_flight does not emit or suppress subsequent terminal failure notification", async () => {
    let onEvent: ((ev: Record<string, unknown>) => void) | undefined;
    connectMock.mockImplementationOnce((events?: unknown) => {
      onEvent = events as ((ev: Record<string, unknown>) => void) | undefined;
      return rpcCallMock;
    });

    const makeSession = (
      sessionKey: string,
      activityOverrides: Record<string, unknown> = {},
    ) => ({
      session_key: sessionKey,
      host_id: "local",
      remote_host_label: null,
      session_id: sessionKey.split(":").at(-1) ?? sessionKey,
      project_path: "/work/notif",
      project_name: "notif",
      title: `Session ${sessionKey}`,
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        unread_completion: false,
        unread_error: false,
        discreet_error: null,
        ...activityOverrides,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    });

    rpcCallMock.mockImplementationOnce(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 7,
          sessions: [
            makeSession("local:notif-live", { turn_in_flight: true }),
            makeSession("local:notif-seeded", {
              turn_in_flight: true,
              discreet_error: "Rate limit retrying",
              error_domains: { turn: "Rate limit retrying" },
            }),
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: { notifications_turn_mode: "always" },
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const emitted: Array<{
      sessionKey: string;
      kind: string;
      subtitle?: string;
      body: string;
    }> = [];
    const win = window as Window & {
      __PT_NOTIFICATION_SINK__?: (item: {
        sessionKey: string;
        kind: string;
        subtitle?: string;
        body: string;
      }) => void;
    };
    const prevSink = win.__PT_NOTIFICATION_SINK__;
    win.__PT_NOTIFICATION_SINK__ = (item) => {
      emitted.push({
        sessionKey: item.sessionKey,
        kind: item.kind,
        subtitle: item.subtitle,
        body: item.body,
      });
    };

    const client = await live();
    try {
      expect(onEvent).toBeTypeOf("function");

      // 1. Non-terminal ModelError while turn_in_flight is true must NOT emit a failure notification.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:notif-live", {
            turn_in_flight: true,
            discreet_error: "Model overloaded, retrying",
            error_domains: { turn: "Model overloaded, retrying" },
          }),
          makeSession("local:notif-seeded", {
            turn_in_flight: true,
            discreet_error: "Rate limit retrying",
            error_domains: { turn: "Rate limit retrying" },
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toHaveLength(0);

      // 2. When the turn finishes in failure (turn_in_flight: false), the notification fires
      // even when the terminal error message matches the earlier non-terminal error, and also
      // for a session that was initially seeded mid-turn with a non-terminal error.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:notif-live", {
            turn_in_flight: false,
            unread_error: true,
            discreet_error: "Model overloaded, retrying",
            error_domains: { turn: "Model overloaded, retrying" },
          }),
          makeSession("local:notif-seeded", {
            turn_in_flight: false,
            unread_error: true,
            discreet_error: "Rate limit retrying",
            error_domains: { turn: "Rate limit retrying" },
          }),
        ],
        archived_recent: [],
      });

      expect(emitted).toEqual([
        {
          sessionKey: "local:notif-live",
          kind: "failure",
          subtitle: "Turn failed",
          body: "Model overloaded, retrying",
        },
        {
          sessionKey: "local:notif-seeded",
          kind: "failure",
          subtitle: "Turn failed",
          body: "Rate limit retrying",
        },
      ]);

      // 3. Repeated updates with the same terminal failure do not emit duplicate notifications.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:notif-live", {
            turn_in_flight: false,
            unread_error: true,
            discreet_error: "Model overloaded, retrying",
            error_domains: { turn: "Model overloaded, retrying" },
          }),
          makeSession("local:notif-seeded", {
            turn_in_flight: false,
            unread_error: true,
            discreet_error: "Rate limit retrying",
            error_domains: { turn: "Rate limit retrying" },
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toHaveLength(2);
    } finally {
      win.__PT_NOTIFICATION_SINK__ = prevSink;
      client.dispose();
    }
  });

  it("R56 Fix 1: coalesces concurrent subscribe, refresh, and reconnect recovery into one subscribe_session RPC", async () => {
    let hooks: { onReconnected?: () => void } | undefined;
    connectMock.mockImplementationOnce(
      (_events?: unknown, _setFail?: unknown, h?: unknown) => {
        hooks = h as { onReconnected?: () => void };
        return rpcCallMock;
      },
    );

    let resolveReconnectBoot: ((v: unknown) => void) | undefined;
    let bootCount = 0;
    const subscribeCalls: Array<Record<string, unknown>> = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        bootCount += 1;
        if (bootCount === 1) {
          return {
            client_epoch: 1,
            backend_incarnation_id: "inc-1",
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          };
        }
        return await new Promise((resolve) => {
          resolveReconnectBoot = resolve;
        });
      }
      if (req.type === "subscribe_session") {
        subscribeCalls.push(req);
        return makeSnapshot(String(req.session_key));
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsub1 = client.subscribe("local:s1");
      await new Promise((r) => setTimeout(r, 0));
      expect(subscribeCalls).toHaveLength(1);
      subscribeCalls.length = 0;

      // Trigger reconnect recovery (bootstrap pending).
      hooks?.onReconnected?.();
      await new Promise((r) => setTimeout(r, 0));

      // Switch to local:s2 and also trigger refresh while reconnect bootstrap is pending.
      unsub1();
      const unsub2 = client.subscribe("local:s2");
      const refreshPromise = client.refresh("local:s2");
      await new Promise((r) => setTimeout(r, 0));

      expect(subscribeCalls).toHaveLength(0);

      // Resolve reconnect bootstrap: subscribe, refresh, and runLagRecoveryLoop all wake up
      // for the same (subHandle, recoveryEpoch) and must coalesce into ONE subscribe_session.
      resolveReconnectBoot?.({
        client_epoch: 2,
        backend_incarnation_id: "inc-1",
        sessions: [],
        archived_recent: [],
        slash_commands: [],
        hosts: [],
        themes: [],
        client_store: {
          preferences: {},
          prompt_drafts: {},
          interview_drafts: {},
          view_strips: {},
          workbench_tabs: {},
        },
      });
      await refreshPromise;
      await new Promise((r) => setTimeout(r, 10));

      expect(subscribeCalls).toHaveLength(1);
      expect(subscribeCalls[0]).toMatchObject({
        type: "subscribe_session",
        session_key: "local:s2",
        client_epoch: 2,
      });
      expect(client.isSubscriptionReady("local:s2")).toBe(true);
      unsub2();
    } finally {
      client.dispose();
    }
  });

  it("R56 Fix 2: defers unsubscribe_session across reconnect bootstrap when incarnation is unchanged and suppresses on new incarnation", async () => {
    let hooks: { onReconnected?: () => void } | undefined;
    connectMock.mockImplementationOnce(
      (_events?: unknown, _setFail?: unknown, h?: unknown) => {
        hooks = h as { onReconnected?: () => void };
        return rpcCallMock;
      },
    );

    let resolveNextBoot: ((v: unknown) => void) | undefined;
    let bootCount = 0;
    const unsubCalls: Array<Record<string, unknown>> = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        bootCount += 1;
        if (bootCount === 1) {
          return {
            client_epoch: 1,
            backend_incarnation_id: "inc-1",
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          };
        }
        return await new Promise((resolve) => {
          resolveNextBoot = resolve;
        });
      }
      if (req.type === "subscribe_session") {
        return makeSnapshot(String(req.session_key));
      }
      if (req.type === "unsubscribe_session") {
        unsubCalls.push(req);
        return { ok: true };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      // 1. Subscribe on inc-1, epoch 1.
      const unsub1 = client.subscribe("local:s1");
      await new Promise((r) => setTimeout(r, 0));

      // Reconnect starts; switch away while bootstrap is pending.
      hooks?.onReconnected?.();
      await new Promise((r) => setTimeout(r, 0));
      unsub1();

      // Must defer unsubscribe while reconnect bootstrap is pending.
      expect(unsubCalls).toHaveLength(0);

      // Bootstrap resolves with SAME backend_incarnation_id ("inc-1") and ADVANCED client_epoch (2).
      resolveNextBoot?.({
        client_epoch: 2,
        backend_incarnation_id: "inc-1",
        sessions: [],
        archived_recent: [],
        slash_commands: [],
        hosts: [],
        themes: [],
        client_store: {
          preferences: {},
          prompt_drafts: {},
          interview_drafts: {},
          view_strips: {},
          workbench_tabs: {},
        },
      });
      await new Promise((r) => setTimeout(r, 10));

      // Deferred unsubscribe MUST fire with original owner { client_epoch: 1, generation: 1 }.
      expect(unsubCalls).toHaveLength(1);
      expect(unsubCalls[0]).toMatchObject({
        type: "unsubscribe_session",
        session_key: "local:s1",
        client_epoch: 1,
        generation: 1,
      });

      // 2. Subscribe on inc-1, epoch 2; reconnect to a NEW backend_incarnation_id ("inc-2").
      const unsub2 = client.subscribe("local:s2");
      await new Promise((r) => setTimeout(r, 0));
      hooks?.onReconnected?.();
      await new Promise((r) => setTimeout(r, 0));
      unsub2();
      expect(unsubCalls).toHaveLength(1);

      resolveNextBoot?.({
        client_epoch: 1,
        backend_incarnation_id: "inc-2",
        sessions: [],
        archived_recent: [],
        slash_commands: [],
        hosts: [],
        themes: [],
        client_store: {
          preferences: {},
          prompt_drafts: {},
          interview_drafts: {},
          view_strips: {},
          workbench_tabs: {},
        },
      });
      await new Promise((r) => setTimeout(r, 10));

      // New backend incarnation restarted -> MUST suppress unsubscribe for old incarnation.
      expect(unsubCalls).toHaveLength(1);
    } finally {
      client.dispose();
    }
  });

  it("R56 Fix 3: migration retains source draft when destination write fails even if a newer debounced edit clears recorded failure", async () => {
    resetDraftRegistryForTest();
    const persistedPromptDrafts = new Map<string, unknown>();
    let failFirstRealWrite = true;
    let resolveFirstRealWrite: (() => void) | undefined;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 7,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:real-r56-3",
            host_id: "local",
            remote_host_label: null,
            session_id: "real-r56-3",
            project_path: "/work/r56-3",
            project_name: "r56-3",
            title: "R56-3",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
          config_error: null,
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "prompt_drafts"
      ) {
        const key = String(req.key);
        if (key === "local:real-r56-3" && failFirstRealWrite) {
          failFirstRealWrite = false;
          await new Promise<void>((resolve) => {
            resolveFirstRealWrite = resolve;
          });
          throw new Error("dest write failed");
        }
        if (req.value === null) {
          persistedPromptDrafts.delete(key);
        } else {
          persistedPromptDrafts.set(key, req.value);
        }
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r56-3",
        projectName: "r56-3",
      });
      recordDraftEdit(
        draftId,
        {
          parts: ["First prompt"],
          images: [],
          recall_stash: { parts: ["Stashed text"], images: [] },
          failed_prompt: null,
        },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(persistedPromptDrafts.has(draftId)).toBe(true);

      const launchPromise = client.launchDraft(draftId, {
        text: "First prompt",
        images: [],
        client_draft_id: "cid-r56-3",
      });

      // Wait until the first real-key write is in flight.
      await new Promise((r) => setTimeout(r, 10));
      expect(resolveFirstRealWrite).toBeTypeOf("function");

      // Record a newer debounced edit (clears failure map) and fail the in-flight migration write.
      recordDraftEdit("local:real-r56-3", {
        parts: ["Newer edit while failing"],
        images: [],
        recall_stash: { parts: ["Stashed text"], images: [] },
      });
      resolveFirstRealWrite!();
      await launchPromise;

      // Failure map was cleared by the newer edit, AND no write has confirmed yet:
      // source draft MUST NOT be deleted yet!
      expect(persistedPromptDrafts.has("local:real-r56-3")).toBe(false);
      expect(persistedPromptDrafts.has(draftId)).toBe(true);
      expect(getStoredDraftSessions().some((d) => d.id === draftId)).toBe(true);

      // Once the superseding edit flushes and succeeds, source draft IS cleaned up.
      recordDraftEdit(
        "local:real-r56-3",
        {
          parts: ["Newer edit confirmed"],
          images: [],
          recall_stash: { parts: ["Stashed text"], images: [] },
        },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(persistedPromptDrafts.has("local:real-r56-3")).toBe(true);
      expect(persistedPromptDrafts.has(draftId)).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("R59 Fix 1: launchDraft retains source in pendingMigrationSources before removing visible row so concurrent draft-session saves do not drop it before finalization", async () => {
    let resolveSendPrompt: (() => void) | undefined;
    let lastPersistedSessions: Array<{ id: string }> = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 10,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: "local:real-r59-1",
            host_id: "local",
            remote_host_label: null,
            session_id: "real-r59-1",
            project_path: "/work/r59-1",
            project_name: "r59-1",
            title: "R59-1",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
          config_error: null,
        };
      }
      if (req.type === "send_prompt") {
        await new Promise<void>((resolve) => {
          resolveSendPrompt = resolve;
        });
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "prompt_drafts" &&
        req.key === "__draft_sessions__"
      ) {
        lastPersistedSessions = Array.isArray(req.value)
          ? (req.value as Array<{ id: string }>)
          : [];
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const draftA = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r59-1",
        projectName: "r59-1",
      });
      const draftB = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r59-1b",
        projectName: "r59-1b",
      });
      recordDraftEdit(
        draftA,
        { parts: ["First prompt A"], images: [] },
        undefined,
        { immediate: true },
      );
      recordDraftEdit(
        draftB,
        { parts: ["Draft B"], images: [] },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));

      const launchPromise = client.launchDraft(draftA, {
        text: "First prompt A",
        images: [],
        client_draft_id: "cid-r59-1",
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(resolveSendPrompt).toBeTypeOf("function");

      // Visible row for draftA is already removed while send_prompt is in flight.
      expect(client.sessions().some((s) => s.id === draftA)).toBe(false);

      // Another draft-session save occurs during send_prompt: draftA must still be
      // retained in persisted draft_sessions until finalization succeeds!
      client.setDraftControl!(draftB, { title: "Updated B" });
      await new Promise((r) => setTimeout(r, 10));
      expect(getStoredDraftSessions().some((d) => d.id === draftA)).toBe(true);
      expect(lastPersistedSessions.some((d) => d.id === draftA)).toBe(true);

      // Complete send_prompt -> finalization succeeds (no dest persistence required)
      // and releases draftA from pendingMigrationSources and persisted draft_sessions.
      resolveSendPrompt!();
      await launchPromise;
      await new Promise((r) => setTimeout(r, 10));

      expect(getStoredDraftSessions().some((d) => d.id === draftA)).toBe(false);
      expect(lastPersistedSessions.some((d) => d.id === draftA)).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("R59 Fix 2: post-resume refresh does not coalesce into an in-flight pre-resume subscribe_session and discards stale pre-resume snapshot", async () => {
    const subResolvers: Array<(snap: unknown) => void> = [];
    const subRequests: Array<Record<string, unknown>> = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 11,
          backend_incarnation_id: "inc-r59",
          sessions: [
            {
              session_key: "local:s-resumed",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-resumed",
              project_path: "/work/resumed",
              project_name: "resumed",
              title: "Resumed",
              starred: false,
              lifecycle: "stopped",
              activity: {
                turn_in_flight: false,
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
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        subRequests.push(req);
        return await new Promise((resolve) => {
          subResolvers.push(resolve);
        });
      }
      if (req.type === "resume_session") {
        return {
          session: {
            session_key: "local:s-resumed",
            host_id: "local",
            remote_host_label: null,
            session_id: "s-resumed",
            project_path: "/work/resumed",
            project_name: "resumed",
            title: "Resumed",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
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
          },
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsub = client.subscribe("local:s-resumed");
      await new Promise((r) => setTimeout(r, 0));
      expect(subRequests).toHaveLength(1);
      expect(subResolvers).toHaveLength(1);

      // Resume succeeds while the pre-resume subscribe_session is still in flight.
      await client.resume!("local", "s-resumed");

      // Post-resume refresh must NOT coalesce into the pre-resume subscribe_session.
      const refreshPromise = client.refresh("local:s-resumed");
      await new Promise((r) => setTimeout(r, 0));
      expect(subRequests).toHaveLength(2);
      expect(subResolvers).toHaveLength(2);

      // Resolving the stale pre-resume subscribe_session must NOT apply its stopped
      // snapshot or mark the subscription ready.
      subResolvers[0]!({
        ...makeSnapshot("local:s-resumed"),
        cursor: "stopped-1",
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(client.isSubscriptionReady("local:s-resumed")).toBe(false);
      expect(client.view("local:s-resumed")?.cursor).not.toBe("stopped-1");

      // Resolving the post-resume subscribe_session applies the live snapshot and marks ready.
      subResolvers[1]!({
        ...makeSnapshot("local:s-resumed"),
        cursor: "live-2",
      });
      await refreshPromise;
      expect(client.isSubscriptionReady("local:s-resumed")).toBe(true);
      expect(client.view("local:s-resumed")?.cursor).toBe("live-2");

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("R60 Fix: persistDraftSessions retains migration sources holding only recall_stash or failed_prompt until destination persistence succeeds", async () => {
    let failDestWrites = true;
    let lastPersistedSessions: Array<{ id: string }> = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 12,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        const suffix =
          req.project_path === "/work/r60-recall" ? "r60-recall" : "r60-failed";
        return {
          session: {
            session_key: `local:real-${suffix}`,
            host_id: "local",
            remote_host_label: null,
            session_id: `real-${suffix}`,
            project_path: req.project_path,
            project_name: suffix,
            title: suffix,
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              waiting_interrogative: null,
              unread_completion: false,
              discreet_error: null,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
          config_error: null,
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "prompt_drafts" &&
        (req.key === "local:real-r60-recall" ||
          req.key === "local:real-r60-failed")
      ) {
        if (failDestWrites) {
          throw new Error("disk full");
        }
        return { ok: true };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "prompt_drafts" &&
        req.key === "__draft_sessions__"
      ) {
        lastPersistedSessions = Array.isArray(req.value)
          ? (req.value as Array<{ id: string }>)
          : [];
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const recallDraft = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r60-recall",
        projectName: "r60-recall",
      });
      const failedDraft = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r60-failed",
        projectName: "r60-failed",
      });

      // Neither draft has primary parts/images or explicitTitle; only recovery fields.
      recordDraftEdit(
        recallDraft,
        {
          parts: [],
          images: [],
          recall_stash: { parts: ["Recovered stashed draft"], images: [] },
          failed_prompt: null,
        },
        undefined,
        { immediate: true },
      );
      recordDraftEdit(
        failedDraft,
        {
          parts: [],
          images: [],
          recall_stash: null,
          failed_prompt: {
            payload: { parts: ["Recovered failed prompt"], images: [] },
            error: "Previous prompt failed",
          },
        },
        undefined,
        { immediate: true },
      );
      await new Promise((r) => setTimeout(r, 10));

      // Launch both drafts while destination persistence fails: both sources must stay
      // in persisted draft_sessions because they hold recovery content.
      await client.launchDraft(recallDraft, {
        text: "First prompt",
        images: [],
        client_draft_id: "cid-r60-recall",
      });
      await client.launchDraft(failedDraft, {
        text: "First prompt",
        images: [],
        client_draft_id: "cid-r60-failed",
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(getStoredDraftSessions().some((d) => d.id === recallDraft)).toBe(
        true,
      );
      expect(getStoredDraftSessions().some((d) => d.id === failedDraft)).toBe(
        true,
      );
      expect(lastPersistedSessions.some((d) => d.id === recallDraft)).toBe(
        true,
      );
      expect(lastPersistedSessions.some((d) => d.id === failedDraft)).toBe(
        true,
      );

      // Once destination persistence succeeds on retry, both retained sources are cleaned up.
      failDestWrites = false;
      expect(await retrySessionDraftWrite("local:real-r60-recall")).toBe(true);
      expect(await retrySessionDraftWrite("local:real-r60-failed")).toBe(true);
      await new Promise((r) => setTimeout(r, 10));

      expect(getStoredDraftSessions().some((d) => d.id === recallDraft)).toBe(
        false,
      );
      expect(getStoredDraftSessions().some((d) => d.id === failedDraft)).toBe(
        false,
      );
      expect(lastPersistedSessions.some((d) => d.id === recallDraft)).toBe(
        false,
      );
      expect(lastPersistedSessions.some((d) => d.id === failedDraft)).toBe(
        false,
      );
    } finally {
      client.dispose();
    }
  });

  it("R60 Fix: startup draft filtering preserves stored draft sessions holding only recall_stash or failed_prompt", async () => {
    const recallDraftId = "new:r60-startup-recall";
    const failedDraftId = "new:r60-startup-failed";
    const emptyDraftId = "new:r60-startup-empty";

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 13,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {
              __draft_sessions__: [
                {
                  id: recallDraftId,
                  hostId: "local",
                  hostLabel: "local",
                  projectPath: "/work/r60-s1",
                  projectName: "r60-s1",
                  title: "New conversation",
                },
                {
                  id: failedDraftId,
                  hostId: "local",
                  hostLabel: "local",
                  projectPath: "/work/r60-s2",
                  projectName: "r60-s2",
                  title: "New conversation",
                },
                {
                  id: emptyDraftId,
                  hostId: "local",
                  hostLabel: "local",
                  projectPath: "/work/r60-s3",
                  projectName: "r60-s3",
                  title: "New conversation",
                },
              ],
              [recallDraftId]: {
                parts: [],
                images: [],
                recall_stash: { parts: ["Stashed on startup"], images: [] },
                failed_prompt: null,
              },
              [failedDraftId]: {
                parts: [],
                images: [],
                recall_stash: null,
                failed_prompt: {
                  payload: { parts: ["Failed on startup"], images: [] },
                  error: "Launch failed",
                },
              },
              [emptyDraftId]: {
                parts: [],
                images: [],
                recall_stash: null,
                failed_prompt: null,
              },
            },
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const ids = client.sessions().map((s) => s.id);
      expect(ids).toContain(recallDraftId);
      expect(ids).toContain(failedDraftId);
      expect(ids).not.toContain(emptyDraftId);
    } finally {
      client.dispose();
    }
  });

  it("R61 Fix: subscribe→unsubscribe retains recall_stash-only and failed_prompt-only drafts while pruning truly empty drafts", async () => {
    resetDraftRegistryForTest();
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 14,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const recallDraft = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r61-recall",
        projectName: "r61-recall",
      });
      const failedDraft = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r61-failed",
        projectName: "r61-failed",
      });
      const emptyDraft = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/work/r61-empty",
        projectName: "r61-empty",
      });

      recordDraftEdit(
        recallDraft,
        {
          parts: [],
          images: [],
          recall_stash: { parts: ["Stashed recall prompt"], images: [] },
          failed_prompt: null,
        },
        undefined,
        { immediate: true },
      );
      recordDraftEdit(
        failedDraft,
        {
          parts: [],
          images: [],
          recall_stash: null,
          failed_prompt: {
            payload: { parts: ["Failed recovery prompt"], images: [] },
            error: "Send failed",
          },
        },
        undefined,
        { immediate: true },
      );

      // Direct subscribe -> unsubscribe on recall_stash-only draft
      const unsubRecall = client.subscribe(recallDraft);
      unsubRecall();

      expect(client.summary(recallDraft)?.session_key).toBe(recallDraft);
      expect(client.view(recallDraft)).toBeDefined();
      expect(getStoredDraftSessions().some((d) => d.id === recallDraft)).toBe(
        true,
      );
      expect(getPromptDraft(recallDraft)?.recall_stash).toEqual({
        parts: ["Stashed recall prompt"],
        images: [],
      });

      // Switch away (subscribe to another draft before cleaning up previous sub)
      // on failed_prompt-only draft to exercise the non-current cleanup branch too.
      const unsubFailed = client.subscribe(failedDraft);
      const unsubEmpty = client.subscribe(emptyDraft);
      unsubFailed();

      expect(client.summary(failedDraft)?.session_key).toBe(failedDraft);
      expect(client.view(failedDraft)).toBeDefined();
      expect(getStoredDraftSessions().some((d) => d.id === failedDraft)).toBe(
        true,
      );
      expect(getPromptDraft(failedDraft)?.failed_prompt).toEqual({
        payload: { parts: ["Failed recovery prompt"], images: [] },
        error: "Send failed",
      });

      // Truly empty draft is still pruned on unsubscribe
      unsubEmpty();

      expect(client.summary(emptyDraft)).toBeUndefined();
      expect(client.view(emptyDraft)).toBeUndefined();
      expect(getStoredDraftSessions().some((d) => d.id === emptyDraft)).toBe(
        false,
      );
      expect(getPromptDraft(emptyDraft)).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("Slice 6: loadOlderHistory prepends older turns, returns status, and invalidates stale cursors on snapshot replace", async () => {
    let emitEvent: ((ev: Record<string, unknown>) => void) | undefined;
    connectMock.mockImplementationOnce((ev) => {
      emitEvent = ev as (ev: Record<string, unknown>) => void;
      return rpcCallMock;
    });

    const sessionId = "local:sess-older-6";
    const turnItem = (id: string, text: string) => ({
      kind: "turn" as const,
      turn_id: id,
      user_prompt: { text, attachments: [] },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: `ans ${text}`,
      completion: { state: "completed_collapsed" as const },
    });

    let resolveSecondOlder!: (v: unknown) => void;
    let olderCallCount = 0;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-6",
          client_epoch: 1,
          sessions: [
            {
              session_key: sessionId,
              host_id: "local",
              session_id: "sess-older-6",
              project_path: "/tmp/p",
              project_name: "p",
              title: "Long session",
              starred: false,
              lifecycle: "live",
              activity: {
                turn_in_flight: false,
                active_job_count: 0,
                active_service_count: 0,
                unread_completion: false,
                unread_error: false,
              },
              warm_cache: { status: "unknown_or_cold" },
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        return {
          ...makeSnapshot(sessionId),
          has_older_history: true,
          oldest_history_token: "w:1:4",
          transcript: [turnItem("t5", "p5"), turnItem("t6", "p6")],
        };
      }
      if (req.type === "load_older_history") {
        olderCallCount += 1;
        if (olderCallCount === 1) {
          return {
            session_key: sessionId,
            prepended_items: [turnItem("t3", "p3"), turnItem("t4", "p4")],
            has_older_history: true,
            oldest_history_token: "w:1:2",
          };
        }
        return await new Promise((resolve) => {
          resolveSecondOlder = resolve;
        });
      }
      return {};
    });

    const client = await live();
    try {
      const unsub = client.subscribe(sessionId);
      await Promise.resolve();
      await Promise.resolve();

      // 1. First loadOlderHistory prepends turns 3 & 4 and updates token.
      const status1 = await client.loadOlderHistory(sessionId);
      expect(status1).toBe("loaded");
      expect(
        client
          .view(sessionId)
          ?.transcript.map((i) => (i.kind === "turn" ? i.turn_id : i.kind)),
      ).toEqual(["t3", "t4", "t5", "t6"]);
      expect(client.view(sessionId)?.oldest_history_token).toBe("w:1:2");

      // 2. Start a second loadOlderHistory, then simulate a rewind/resync snapshot replacement mid-flight.
      const inFlight = client.loadOlderHistory(sessionId);
      await Promise.resolve();
      emitEvent?.({
        type: "session_snapshot_replaced",
        session_key: sessionId,
        reason: "rewind",
        snapshot: {
          ...makeSnapshot(sessionId),
          has_older_history: false,
          oldest_history_token: null,
          transcript: [turnItem("t1-rewound", "rewound")],
        },
      });
      resolveSecondOlder({
        session_key: sessionId,
        prepended_items: [turnItem("t1", "p1"), turnItem("t2", "p2")],
        has_older_history: false,
        oldest_history_token: null,
      });

      const status2 = await inFlight;
      expect(status2).toBe("stale");
      // The rewound snapshot must NOT be clobbered by the stale response.
      expect(
        client
          .view(sessionId)
          ?.transcript.map((i) => (i.kind === "turn" ? i.turn_id : i.kind)),
      ).toEqual(["t1-rewound"]);

      // 3. With has_older_history === false, loadOlderHistory returns "exhausted".
      expect(await client.loadOlderHistory(sessionId)).toBe("exhausted");

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("awaits the authoritative snapshot refresh on stale_history_cursor and retries cleanly with the replacement cursor", async () => {
    connectMock.mockImplementationOnce(() => rpcCallMock);

    const sessionId = "local:sess-stale-cursor";
    const turnItem = (id: string, text: string, turn_index?: number) => ({
      kind: "turn" as const,
      turn_id: id,
      turn_index,
      user_prompt: { text, attachments: [] },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: `ans ${text}`,
      completion: { state: "completed_collapsed" as const },
    });
    let subscribeCalls = 0;
    const seenBeforeTokens: string[] = [];

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-stale-cursor",
          client_epoch: 1,
          sessions: [
            {
              session_key: sessionId,
              host_id: "local",
              session_id: "sess-stale-cursor",
              project_path: "/tmp/proj",
              project_name: "proj",
              title: "Stale cursor session",
              starred: false,
              lifecycle: "live",
              activity: {
                turn_in_flight: false,
                active_job_count: 0,
                active_service_count: 0,
                unread_completion: false,
                unread_error: false,
              },
              warm_cache: { status: "unknown_or_cold" },
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          return {
            ...makeSnapshot(sessionId),
            has_older_history: true,
            oldest_history_token: "w:1:4",
            transcript: [turnItem("t5", "p5", 4), turnItem("t6", "p6", 5)],
          };
        }
        return {
          ...makeSnapshot(sessionId),
          has_older_history: true,
          oldest_history_token: "w:2:2",
          transcript: [turnItem("t6", "p6", 5), turnItem("t7", "p7", 6)],
        };
      }
      if (req.type === "load_older_history") {
        const beforeToken = String(req.before_token ?? "");
        seenBeforeTokens.push(beforeToken);
        if (beforeToken === "w:1:4") {
          throw Object.assign(new Error("stale_history_cursor"), {
            code: "stale_history_cursor",
          });
        }
        if (beforeToken === "w:2:2") {
          return {
            prepended_items: [turnItem("t4", "p4", 3), turnItem("t5", "p5", 4)],
            has_older_history: false,
            oldest_history_token: null,
          };
        }
      }
      return {};
    });

    const client = await live();
    try {
      const unsub = client.subscribe(sessionId);
      await Promise.resolve();
      await Promise.resolve();
      expect(subscribeCalls).toBe(1);
      expect(client.view(sessionId)?.oldest_history_token).toBe("w:1:4");

      // Refresh must complete BEFORE loadOlderHistory resolves so callers (like search jump)
      // immediately observe the replacement cursor and can retry without terminating.
      const status = await client.loadOlderHistory(sessionId);
      expect(status).toBe("stale");
      expect(subscribeCalls).toBe(2);
      expect(client.view(sessionId)?.oldest_history_token).toBe("w:2:2");
      expect(
        client
          .view(sessionId)
          ?.transcript.map((i) => (i.kind === "turn" ? i.turn_id : i.kind)),
      ).toEqual(["t6", "t7"]);

      // Retrying immediately uses the replacement cursor and prepends older history.
      const retryStatus = await client.loadOlderHistory(sessionId);
      expect(retryStatus).toBe("loaded");
      expect(seenBeforeTokens).toEqual(["w:1:4", "w:2:2"]);
      expect(client.view(sessionId)?.has_older_history).toBe(false);
      expect(client.view(sessionId)?.oldest_history_token).toBeNull();
      expect(
        client
          .view(sessionId)
          ?.transcript.map((i) => (i.kind === "turn" ? i.turn_id : i.kind)),
      ).toEqual(["t4", "t5", "t6", "t7"]);

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("returns error when snapshot refresh fails during stale_history_cursor recovery", async () => {
    connectMock.mockImplementationOnce(() => rpcCallMock);

    const sessionId = "local:sess-stale-refresh-fail";
    let subscribeCalls = 0;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-stale-fail",
          client_epoch: 1,
          sessions: [
            {
              session_key: sessionId,
              host_id: "local",
              session_id: "sess-stale-refresh-fail",
              project_path: "/tmp/proj",
              project_name: "proj",
              title: "Stale cursor fail",
              starred: false,
              lifecycle: "live",
              activity: {
                turn_in_flight: false,
                active_job_count: 0,
                active_service_count: 0,
                unread_completion: false,
                unread_error: false,
              },
              warm_cache: { status: "unknown_or_cold" },
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        subscribeCalls += 1;
        if (subscribeCalls === 1) {
          return {
            ...makeSnapshot(sessionId),
            has_older_history: true,
            oldest_history_token: "w:1:4",
            transcript: [],
          };
        }
        throw new Error("subscribe_refresh_failed");
      }
      if (req.type === "load_older_history") {
        throw Object.assign(new Error("stale_history_cursor"), {
          code: "stale_history_cursor",
        });
      }
      return {};
    });

    const client = await live();
    try {
      const unsub = client.subscribe(sessionId);
      await Promise.resolve();
      await Promise.resolve();
      expect(subscribeCalls).toBe(1);

      const status = await client.loadOlderHistory(sessionId);
      expect(status).toBe("error");
      expect(subscribeCalls).toBe(2);

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("reconciles ambiguous recall protection against post-replay queue and ignores stale in-flight snapshots", async () => {
    resetDraftRegistryForTest();
    const sessionId = "local:sess-amb-replay";
    let pushEvent!: (ev: BridgeEvent) => void;
    connectMock.mockImplementationOnce((onEvent: unknown) => {
      pushEvent = onEvent as (ev: BridgeEvent) => void;
      return rpcCallMock;
    });

    let resolveSubscribe!: (snap: SessionViewSnapshot) => void;
    let subscribeCalls = 0;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-amb-replay",
          client_epoch: 1,
          sessions: [
            {
              session_key: sessionId,
              host_id: "local",
              session_id: "sess-amb-replay",
              project_path: "/tmp/proj",
              project_name: "proj",
              title: "Ambiguous replay session",
              starred: false,
              lifecycle: "live",
              activity: {
                turn_in_flight: false,
                active_job_count: 0,
                active_service_count: 0,
                unread_completion: false,
                unread_error: false,
              },
              warm_cache: { status: "unknown_or_cold" },
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "subscribe_session") {
        subscribeCalls += 1;
        return new Promise<SessionViewSnapshot>((resolve) => {
          resolveSubscribe = resolve;
        });
      }
      return {};
    });

    const client = await live();
    try {
      const q1Payload = { parts: ["Queued Q1"], images: [] };
      const q2Payload = { parts: ["Queued Q2"], images: [] };
      saveQueuedItemPayload(sessionId, "q1", q1Payload);
      saveQueuedItemPayload(sessionId, "q2", q2Payload);
      pruneQueuedItemPayloads(sessionId, ["q1", "q2"]);

      // Start subscribe_session BEFORE dequeue becomes ambiguous.
      const unsub = client.subscribe(sessionId);
      await Promise.resolve();
      expect(subscribeCalls).toBe(1);

      // While subscribe_session is in flight, both q1 and q2 become ambiguously protected at rev 5.
      const tok1 = protectRecallQueueItems(sessionId, ["q1"]);
      markRecallProtectionAmbiguous(sessionId, tok1, { queueRevision: 5 });
      const tok2 = protectRecallQueueItems(sessionId, ["q2"]);
      markRecallProtectionAmbiguous(sessionId, tok2, { queueRevision: 5 });

      // Buffered QueueItemRemoved arrives removing q1 (leaving q2 in the stale snapshot).
      pushEvent({
        type: "session_queue_updated",
        session_key: sessionId,
        queued_inputs: [{ id: "q2", preview: "Queued Q2", queue_revision: 5 }],
      });

      // Stale pre-dequeue snapshot resolves still containing BOTH q1 and q2 at rev 5.
      resolveSubscribe({
        ...makeSnapshot(sessionId),
        queued_inputs: [
          { id: "q1", preview: "Queued Q1", queue_revision: 5 },
          { id: "q2", preview: "Queued Q2", queue_revision: 5 },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();

      // 1) q1 was removed by buffered replay -> must remain protected!
      // 2) q2 was present in the stale pre-ambiguity snapshot at rev 5 -> must ALSO remain protected!
      expect(getRecallProtectedQueueIds(sessionId).has("q1")).toBe(true);
      expect(getRecallProtectedQueueIds(sessionId).has("q2")).toBe(true);

      // Reactive pruning against the post-replay queue must NOT delete q1 or q2.
      pruneQueuedItemPayloads(sessionId, []);
      expect(getQueuedItemPayload(sessionId, "q1")).toEqual(q1Payload);
      expect(getQueuedItemPayload(sessionId, "q2")).toEqual(q2Payload);

      // A subsequent FRESH subscribe_session (refresh) started AFTER ambiguity confirming q2 is still queued
      // releases q2 while keeping absent q1 protected.
      const refreshPromise = client.refresh(sessionId);
      await Promise.resolve();
      expect(subscribeCalls).toBe(2);
      resolveSubscribe({
        ...makeSnapshot(sessionId),
        queued_inputs: [{ id: "q2", preview: "Queued Q2", queue_revision: 5 }],
      });
      await refreshPromise;

      expect(getRecallProtectedQueueIds(sessionId).has("q1")).toBe(true);
      expect(getRecallProtectedQueueIds(sessionId).has("q2")).toBe(false);

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("persists and restores untitled draft sessions that hold only dirty buffers or comment drafts", async () => {
    resetDocumentBuffersForTests();
    const persistedStore: {
      prompt_drafts: Record<string, unknown>;
      dirty_buffers: Record<string, unknown>;
      comment_drafts: Record<string, unknown>;
    } = {
      prompt_drafts: {},
      dirty_buffers: {},
      comment_drafts: {},
    };

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: { ...persistedStore.prompt_drafts },
            interview_drafts: {},
            comment_drafts: { ...persistedStore.comment_drafts },
            dirty_buffers: { ...persistedStore.dirty_buffers },
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "put_client_store_entry") {
        const ns = String(req.namespace);
        const key = String(req.key);
        const target =
          ns === "prompt_drafts"
            ? persistedStore.prompt_drafts
            : ns === "dirty_buffers"
              ? persistedStore.dirty_buffers
              : ns === "comment_drafts"
                ? persistedStore.comment_drafts
                : null;
        if (target) {
          if (req.value === null || req.value === undefined) delete target[key];
          else target[key] = req.value;
        }
        return { ok: true };
      }
      return { ok: true };
    });

    const client1 = await live();
    let draftWithFile = "";
    let draftWithComment = "";
    try {
      draftWithFile = client1.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj",
        projectName: "proj",
      });
      draftWithComment = client1.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj",
        projectName: "proj",
      });

      // Neither is persisted while completely empty.
      expect(getStoredDraftSessions()).toHaveLength(0);

      // First recoverable edit (dirty file buffer) immediately persists the draft session descriptor.
      setFileBuffer(fileStateKey(draftWithFile, "fs:notes.md"), {
        content: "edited in untitled draft",
        baseSha256: "sha-0",
        diskContent: "orig",
        dirty: true,
        relPath: "notes.md",
      });
      expect(getStoredDraftSessions().some((d) => d.id === draftWithFile)).toBe(
        true,
      );

      // First recoverable comment draft immediately persists the second draft session descriptor.
      const commentKey = `diff:${JSON.stringify([draftWithComment, "", "a.ts", "@", "new", 1, 1])}`;
      recordCommentDraftEdit(commentKey, "inline review note", {
        immediate: true,
      });
      expect(
        getStoredDraftSessions().some((d) => d.id === draftWithComment),
      ).toBe(true);

      // Pruning empty drafts retains both because they have dirty buffers / comment drafts.
      client1.pruneEmptyDraft!(draftWithFile);
      client1.pruneEmptyDraft!(draftWithComment);
      expect(client1.summary(draftWithFile)).toBeDefined();
      expect(client1.summary(draftWithComment)).toBeDefined();

      flushPendingRecoveryWrites();
      await Promise.all(getPendingRecoveryWritePromises());
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      client1.dispose();
    }

    // Simulate full restart: reset in-memory state and re-bootstrap from persistedStore.
    resetDocumentBuffersForTests();
    resetDraftRegistryForTest();
    const client2 = await live();
    try {
      expect(client2.summary(draftWithFile)?.session_key).toBe(draftWithFile);
      expect(client2.summary(draftWithComment)?.session_key).toBe(
        draftWithComment,
      );
      expect(client2.sessions().some((s) => s.id === draftWithFile)).toBe(true);
      expect(client2.sessions().some((s) => s.id === draftWithComment)).toBe(
        true,
      );
    } finally {
      client2.dispose();
      resetDocumentBuffersForTests();
    }
  });

  it("promotes comment-only drafts and keeps failed copies recoverable until retry", async () => {
    const real = "local:comments";
    const diff = (id: string) =>
      "diff:" + JSON.stringify([id, "", "a.ts", "@", "new", 1, 1]);
    const point = (id: string) =>
      buildPointCommentDraftKey(id, {
        source: "transcript",
        pane: "chat",
        title: "Turn",
        text: "selection",
        note: "",
      });
    const tray = (id: string) => trayCommentDraftKey(id, "ref");
    const comments: Record<string, unknown> = {};
    let fail = true;
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: { preferences: {}, comment_drafts: { ...comments } },
        };
      }
      if (req.type === "create_session") {
        return { session: makeSessionSummary(real, "local", "/tmp/proj", "proj") };
      }
      if (req.type === "send_prompt") {
        return { client_draft_id: req.client_draft_id, disposition: "accepted" };
      }
      if (req.type === "put_client_store_entry" && req.namespace === "comment_drafts") {
        const key = String(req.key);
        if (fail && key === point(real)) throw Error("disk full");
        if (req.value === null) delete comments[key];
        else comments[key] = req.value;
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const id = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj",
        projectName: "proj",
      });
      recordCommentDraftEdit(diff(id), "diff", { immediate: true });
      recordCommentDraftEdit(point(id), "old", { immediate: true });
      recordCommentDraftEdit(point(id), "latest");
      recordCommentDraftEdit(tray(id), "tray");
      await client.launchDraft(id, {
        client_draft_id: "cd-comments",
        text: "hello",
        images: [],
      });
      await Promise.all(getPendingDraftWritePromises());
      expect(getCommentDraft(diff(real))).toBe("diff");
      expect(getCommentDraft(point(real))).toBe("latest");
      expect(getCommentDraft(tray(real))).toBe("tray");
      expect(comments[diff(id)]).toBeUndefined();
      expect(comments[point(id)]).toEqual({ text: "latest" });
      expect(getStoredDraftSessions().some((d) => d.id === id)).toBe(true);

      fail = false;
      await retryAllFailedDraftWrites();
      await Promise.all(getPendingDraftWritePromises());
      expect(getStoredDraftSessions().some((d) => d.id === id)).toBe(false);
      expect(comments).toEqual({
        [diff(real)]: { text: "diff" },
        [point(real)]: { text: "latest" },
        [tray(real)]: { text: "tray" },
      });
    } finally {
      client.dispose();
    }
    const restarted = await live();
    try {
      expect(getCommentDraft(diff(real))).toBe("diff");
      expect(getCommentDraft(point(real))).toBe("latest");
      expect(getCommentDraft(tray(real))).toBe("tray");
    } finally {
      restarted.dispose();
    }
  });

  it("retains draft session descriptor during launchDraft until migrated dirty-buffer recovery write succeeds", async () => {
    resetDocumentBuffersForTests();
    let failDestRecovery = true;
    const realKey = "local:promoted-buf-1";

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            comment_drafts: {},
            dirty_buffers: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: {
            session_key: realKey,
            host_id: "local",
            session_id: "promoted-buf-1",
            project_path: "/tmp/proj",
            project_name: "proj",
            title: "Promoted",
            starred: false,
            lifecycle: "live",
            activity: {
              turn_in_flight: false,
              active_job_count: 0,
              active_service_count: 0,
              unread_completion: false,
              unread_error: false,
            },
            warm_cache: { state: "unknown_or_cold" },
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          },
        };
      }
      if (req.type === "send_prompt") {
        return {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "dirty_buffers" &&
        String(req.key).startsWith(`${realKey}\0`) &&
        req.value !== null &&
        failDestRecovery
      ) {
        throw new Error("dest recovery disk full");
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj",
        projectName: "proj",
      });
      setFileBuffer(fileStateKey(draftId, "fs:main.ts"), {
        content: "unsaved edit",
        baseSha256: "sha-0",
        diskContent: "orig",
        dirty: true,
        relPath: "main.ts",
      });
      flushPendingRecoveryWrites();
      await Promise.all(getPendingRecoveryWritePromises());

      await client.launchDraft(draftId, {
        client_draft_id: "cd-1",
        text: "hello",
        images: [],
      });
      await Promise.all(getPendingRecoveryWritePromises());

      // Destination recovery write failed: draftId must remain in storedDraftSessions!
      expect(getStoredDraftSessions().some((d) => d.id === draftId)).toBe(true);

      // Once destination recovery write succeeds on retry, draftId is dropped cleanly.
      failDestRecovery = false;
      await Promise.all(retryFailedRecoveryWrites());
      await Promise.all(getPendingRecoveryWritePromises());
      expect(getStoredDraftSessions().some((d) => d.id === draftId)).toBe(false);
    } finally {
      client.dispose();
      resetDocumentBuffersForTests();
    }
  });

  it("confirmQuit drains recovery deletions even with ignorePersistenceFailures and throws on deletion failure", async () => {
    resetDocumentBuffersForTests();
    let failDelete = true;
    let confirmQuitCalls = 0;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            comment_drafts: {},
            dirty_buffers: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "dirty_buffers" &&
        (req.value === null || req.value === undefined)
      ) {
        if (failDelete) throw new Error("delete denied");
        return { ok: true };
      }
      if (req.type === "confirm_quit") {
        confirmQuitCalls += 1;
        return { applied: true };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      setFileBuffer(fileStateKey("local:s1", "fs:x.txt"), {
        content: "edited",
        baseSha256: "sha-0",
        diskContent: "orig",
        dirty: true,
        relPath: "x.txt",
      });
      flushPendingRecoveryWrites();
      await Promise.all(getPendingRecoveryWritePromises());

      discardAllDirtyBuffers();
      await expect(
        client.confirmQuit!({ ignorePersistenceFailures: true }),
      ).rejects.toThrow("delete denied");
      expect(confirmQuitCalls).toBe(0);

      failDelete = false;
      discardAllDirtyBuffers();
      await client.confirmQuit!({ ignorePersistenceFailures: true });
      expect(confirmQuitCalls).toBe(1);
    } finally {
      client.dispose();
      resetDocumentBuffersForTests();
    }
  });

  it("defers ambiguity reconciliation for buffered session_snapshot_replaced events and requires freshness for unsolicited snapshots", async () => {
    let pushEvent!: (e: BridgeEvent) => void;
    connectMock.mockImplementationOnce((onEvent) => {
      pushEvent = onEvent as (e: BridgeEvent) => void;
      return rpcCallMock;
    });

    const sessionId = "local:sess-buffered-snapshot-ambig";
    let resolveSubscribe!: (v: unknown) => void;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          backend_incarnation_id: "inc-buffered-snap",
          client_epoch: 1,
          sessions: [
            {
              session_key: sessionId,
              host_id: "local",
              session_id: "sess-buffered-snapshot-ambig",
              project_path: "/tmp/proj",
              project_name: "proj",
              title: "Buffered snapshot ambig",
              starred: false,
              lifecycle: "live",
              activity: {
                state: "running",
                phase: "thinking",
                pending_interrogative_count: 0,
                unread: false,
              },
              updated_at: "2026-01-01T00:00:00Z",
              created_at: "2026-01-01T00:00:00Z",
            },
          ],
          hosts: [],
          archived_recent: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
          config_watcher_status: { active: true, config_path: null, error: null },
        };
      }
      if (req.type === "subscribe_session") {
        return await new Promise((resolve) => {
          resolveSubscribe = resolve;
        });
      }
      return {};
    });

    const client = await live();
    try {
      const q1Payload = { parts: ["Queued Q1"], images: [] };
      saveQueuedItemPayload(sessionId, "q1", q1Payload);
      pruneQueuedItemPayloads(sessionId, ["q1"]);

      // Start subscribe_session so an in-flight snapshot buffer is active.
      const unsub = client.subscribe(sessionId);
      await Promise.resolve();

      // Mark q1 ambiguously protected at rev 5 while subscribe_session is in flight.
      const tok = protectRecallQueueItems(sessionId, ["q1"]);
      markRecallProtectionAmbiguous(sessionId, tok, { queueRevision: 5 });

      // Incoming session_snapshot_replaced during in-flight refresh (even with a
      // higher revision) must defer ambiguity reconciliation until post-replay.
      pushEvent({
        type: "session_snapshot_replaced",
        session_key: sessionId,
        reason: "resync",
        snapshot: {
          ...makeSnapshot(sessionId),
          queued_inputs: [{ id: "q1", preview: "Queued Q1", queue_revision: 6 }],
        },
      });
      expect(getRecallProtectedQueueIds(sessionId).has("q1")).toBe(true);

      // A subsequent queue removal arrives into the buffer; pruning must NOT delete q1.
      pushEvent({
        type: "session_queue_updated",
        session_key: sessionId,
        queued_inputs: [],
      });
      pruneQueuedItemPayloads(sessionId, []);
      expect(getQueuedItemPayload(sessionId, "q1")).toEqual(q1Payload);

      // Resolving the in-flight refresh replays the buffer -> final queue is empty,
      // so q1 remains protected and cached.
      resolveSubscribe({
        ...makeSnapshot(sessionId),
        queued_inputs: [{ id: "q1", preview: "Queued Q1", queue_revision: 5 }],
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(getRecallProtectedQueueIds(sessionId).has("q1")).toBe(true);
      pruneQueuedItemPayloads(sessionId, []);
      expect(getQueuedItemPayload(sessionId, "q1")).toEqual(q1Payload);

      // With NO refresh in flight, an unsolicited session_snapshot_replaced at the
      // same revision (5 === 5) must NOT release ambiguous protection.
      pushEvent({
        type: "session_snapshot_replaced",
        session_key: sessionId,
        reason: "resync",
        snapshot: {
          ...makeSnapshot(sessionId),
          queued_inputs: [{ id: "q1", preview: "Queued Q1", queue_revision: 5 }],
        },
      });
      expect(getRecallProtectedQueueIds(sessionId).has("q1")).toBe(true);

      // An unsolicited session_snapshot_replaced with strictly advancing revision
      // (6 > 5) DOES have freshness evidence and releases protection.
      pushEvent({
        type: "session_snapshot_replaced",
        session_key: sessionId,
        reason: "resync",
        snapshot: {
          ...makeSnapshot(sessionId),
          queued_inputs: [{ id: "q1", preview: "Queued Q1", queue_revision: 6 }],
        },
      });
      expect(getRecallProtectedQueueIds(sessionId).has("q1")).toBe(false);

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("R75 #1: launchDraft preserves a durable destination reference for promoted tray comments across cleanup and restart", async () => {
    resetAllReferences();
    const real = "local:promoted-tray-ref";
    const refUid = "ref-tray-promoted-1";
    const promptDraftsStore: Record<string, unknown> = {};
    const commentDraftsStore: Record<string, unknown> = {};

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: { ...promptDraftsStore },
            comment_drafts: { ...commentDraftsStore },
          },
        };
      }
      if (req.type === "create_session") {
        return {
          session: makeSessionSummary(real, "local", "/tmp/proj", "proj"),
        };
      }
      if (req.type === "send_prompt") {
        return { client_draft_id: req.client_draft_id, disposition: "accepted" };
      }
      if (req.type === "put_client_store_entry") {
        const key = String(req.key);
        const bucket =
          req.namespace === "prompt_drafts"
            ? promptDraftsStore
            : req.namespace === "comment_drafts"
              ? commentDraftsStore
              : null;
        if (bucket) {
          if (req.value === null) delete bucket[key];
          else bucket[key] = req.value;
        }
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const draftId = client.createDraft!({
        hostId: "local",
        hostLabel: "local",
        projectPath: "/tmp/proj",
        projectName: "proj",
      });
      addReference(draftId, {
        uid: refUid,
        source: "file",
        title: "src/index.ts",
        text: "export const a = 1;",
        note: "initial note",
        pane: "file:src/index.ts",
      });
      recordCommentDraftEdit(trayCommentDraftKey(draftId, refUid), "edited tray comment", {
        immediate: true,
      });
      await Promise.all(getPendingDraftWritePromises());

      // Accepted first prompt without post-submit edits.
      await client.launchDraft(draftId, {
        client_draft_id: "cd-tray-ref",
        text: "hello",
        images: [],
      });
      await vi.waitFor(() => {
        expect(getReferenceByUid(draftId, refUid)).toBeUndefined();
      });
      await Promise.all(getPendingDraftWritePromises());

      // Source is cleaned up, destination keeps both the reference and the tray comment draft.
      expect(getReferenceByUid(draftId, refUid)).toBeUndefined();
      expect(getReferenceByUid(real, refUid)).toMatchObject({
        uid: refUid,
        sessionKey: real,
        title: "src/index.ts",
      });
      expect(getCommentDraft(trayCommentDraftKey(real, refUid))).toBe(
        "edited tray comment",
      );
      expect(getCommentDraft(trayCommentDraftKey(draftId, refUid))).toBe("");
    } finally {
      client.dispose();
    }

    // Across restart, both the reference and tray comment draft hydrate on the destination session.
    resetAllReferences();
    resetDraftRegistryForTest();
    const restarted = await live();
    try {
      expect(getReferenceByUid(real, refUid)).toMatchObject({
        uid: refUid,
        sessionKey: real,
        title: "src/index.ts",
      });
      expect(getCommentDraft(trayCommentDraftKey(real, refUid))).toBe(
        "edited tray comment",
      );
    } finally {
      restarted.dispose();
    }
  });

  it("Astra UI M1: confirmQuit throws structured PersistenceQuitError with exact failed categories", async () => {
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: { preferences: {} },
        };
      }
      if (req.type === "save_preferences") {
        throw Error("prefs disk full");
      }
      return { ok: true };
    });

    const client = await live();
    try {
      await client.savePrefs({ theme_id: "dark" }).catch(() => {});
      let caught: unknown;
      try {
        await client.confirmQuit!();
      } catch (e) {
        caught = e;
      }
      expect(isPersistenceQuitError(caught)).toBe(true);
      const details = getPersistenceFailureDetails(caught);
      expect(details).toEqual({
        timedOut: false,
        categories: ["preferences"],
        items: [
          {
            category: "preferences",
            key: "theme_id",
            error: "prefs disk full",
          },
        ],
      });
      expect((caught as Error).message).toContain("settings");
      expect((caught as Error).message).not.toContain("editor recovery");
    } finally {
      client.dispose();
    }
  });

  it("Astra UI M3: loadOlderHistory errors stay per-session and do not trigger global bridge outage failure", async () => {
    const s1 = "local:hist-err-1";
    let failHistory = true;
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [makeSessionSummary(s1, "local", "/tmp/proj", "proj")],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: { preferences: {} },
        };
      }
      if (req.type === "subscribe_session") {
        return {
          ...makeSnapshot(s1),
          has_older_history: true,
          oldest_history_token: "tok-1",
        };
      }
      if (req.type === "load_older_history") {
        if (failHistory) throw Error("archive backend timeout");
        return {
          prepended_items: [],
          has_older_history: false,
          oldest_history_token: null,
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsub = client.subscribe(s1);
      await Promise.resolve();
      await Promise.resolve();

      const status1 = await client.loadOlderHistory(s1);
      expect(status1).toBe("error");
      expect(client.failure()).toBe("");
      expect(client.olderHistoryError(s1)).toContain("archive backend timeout");
      expect(client.olderHistoryError("local:other")).toBe("");

      failHistory = false;
      const status2 = await client.loadOlderHistory(s1);
      expect(status2).toBe("exhausted");
      expect(client.olderHistoryError(s1)).toBe("");
      expect(client.failure()).toBe("");

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("R79 #2: confirmQuit timeout combines hanging writes with already-settled editor recovery failures", async () => {
    let releasePrefs: (() => void) | undefined;
    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: { preferences: {} },
        };
      }
      if (req.type === "save_preferences") {
        await new Promise<void>((resolve) => {
          releasePrefs = resolve;
        });
        return { ok: true };
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "dirty_buffers"
      ) {
        throw Error("recovery storage full");
      }
      return { ok: true };
    });

    const client = await live();
    try {
      // Trigger a fast-failing editor recovery write and a hanging prefs write.
      setFileBuffer(fileStateKey("local:s1", "file:src/app.ts"), {
        content: "unsaved edits",
        baseSha256: "sha-1",
        diskContent: "orig",
        dirty: true,
        relPath: "src/app.ts",
      });
      flushPendingRecoveryWrites();
      await Promise.allSettled(getPendingRecoveryWritePromises());

      const pendingPref = client.savePrefs({ theme_id: "dark" });

      let caught: unknown;
      try {
        await client.confirmQuit!({ flushTimeoutMs: 25 });
      } catch (e) {
        caught = e;
      }
      expect(isPersistenceQuitError(caught)).toBe(true);
      const details = getPersistenceFailureDetails(caught);
      expect(details?.timedOut).toBe(true);
      expect(details?.categories).toContain("preferences");
      expect(details?.categories).toContain("editorRecovery");
      expect(
        details?.items.some(
          (item) =>
            item.category === "editorRecovery" &&
            item.error.includes("recovery storage full"),
        ),
      ).toBe(true);

      // Even if Discard & quit tries to ignore non-recovery failures,
      // ignoreEditorRecoveryFailures: false must still block quit and report editorRecovery.
      let caughtSecond: unknown;
      try {
        await client.confirmQuit!({
          flushTimeoutMs: 25,
          ignorePersistenceFailures: true,
          ignoreEditorRecoveryFailures: false,
        });
      } catch (e) {
        caughtSecond = e;
      }
      expect(isPersistenceQuitError(caughtSecond)).toBe(true);
      expect(getPersistenceFailureDetails(caughtSecond)?.categories).toContain(
        "editorRecovery",
      );

      releasePrefs?.();
      await pendingPref.catch(() => {});
    } finally {
      resetDocumentBuffersForTests();
      client.dispose();
    }
  });

  it("Audit #13: olderHistoryLoading tracks per-session in-flight state reactively across success and error", async () => {
    const s1 = "local:hist-loading-1";
    const s2 = "local:hist-loading-2";
    let resolveLoad: ((val: unknown) => void) | undefined;
    let rejectLoad: ((err: unknown) => void) | undefined;
    let failNext = false;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [
            makeSessionSummary(s1, "local", "/tmp/proj", "proj"),
            makeSessionSummary(s2, "local", "/tmp/proj2", "proj2"),
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: { preferences: {} },
        };
      }
      if (req.type === "subscribe_session") {
        return {
          ...makeSnapshot(String(req.session_key)),
          has_older_history: true,
          oldest_history_token: "tok-1",
        };
      }
      if (req.type === "load_older_history") {
        return await new Promise((resolve, reject) => {
          resolveLoad = resolve;
          rejectLoad = reject;
          if (failNext) {
            // controlled by test
          }
        });
      }
      return { ok: true };
    });

    const client = await live();
    try {
      const unsub = client.subscribe(s1);
      await Promise.resolve();
      await Promise.resolve();

      expect(client.olderHistoryLoading(s1)).toBe(false);
      expect(client.olderHistoryLoading(s2)).toBe(false);

      const firstLoad = client.loadOlderHistory(s1);
      expect(client.olderHistoryLoading(s1)).toBe(true);
      expect(client.olderHistoryLoading(s2)).toBe(false);

      resolveLoad?.({
        prepended_items: [],
        has_older_history: true,
        oldest_history_token: "tok-2",
      });
      await firstLoad;
      expect(client.olderHistoryLoading(s1)).toBe(false);

      failNext = true;
      const failedLoad = client.loadOlderHistory(s1);
      expect(client.olderHistoryLoading(s1)).toBe(true);
      rejectLoad?.(new Error("backend busy"));
      expect(await failedLoad).toBe("error");
      expect(client.olderHistoryLoading(s1)).toBe(false);
      expect(client.olderHistoryError(s1)).toContain("backend busy");

      unsub();
    } finally {
      client.dispose();
    }
  });

  it("R50 #1: completion notifications follow last_completed_turn_id independently of unread badge", async () => {
    let onEvent: ((ev: Record<string, unknown>) => void) | undefined;
    connectMock.mockImplementationOnce((events?: unknown) => {
      onEvent = events as ((ev: Record<string, unknown>) => void) | undefined;
      return rpcCallMock;
    });

    const makeSession = (
      sessionKey: string,
      activityOverrides: Record<string, unknown> = {},
    ) => ({
      session_key: sessionKey,
      host_id: "local",
      remote_host_label: null,
      session_id: sessionKey.replace(/^local:/, ""),
      project_path: "/work/notif",
      project_name: "notif",
      title: sessionKey,
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        read_state: "read",
        read_revision: 0,
        unread_completion: false,
        unread_error: false,
        discreet_error: null,
        ...activityOverrides,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    });

    rpcCallMock.mockImplementationOnce(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 7,
          sessions: [
            makeSession("local:s1", {
              read_state: "completion",
              read_revision: 1,
              last_completed_turn_id: "turn-0",
              unread_completion: true,
            }),
            makeSession("local:s2", {
              turn_in_flight: true,
              read_state: "manual",
              read_revision: 1,
              unread_completion: true,
            }),
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: { notifications_turn_mode: "always" },
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const emitted: Array<{
      sessionKey: string;
      kind: string;
      subtitle?: string;
    }> = [];
    const win = window as Window & {
      __PT_NOTIFICATION_SINK__?: (item: {
        sessionKey: string;
        kind: string;
        subtitle?: string;
      }) => void;
    };
    const prevSink = win.__PT_NOTIFICATION_SINK__;
    win.__PT_NOTIFICATION_SINK__ = (item) => {
      emitted.push({
        sessionKey: item.sessionKey,
        kind: item.kind,
        subtitle: item.subtitle,
      });
    };

    const client = await live();
    try {
      expect(onEvent).toBeTypeOf("function");
      // Initial seed must NOT fire notifications.
      expect(emitted).toHaveLength(0);

      // (a) Unread completion (turn-1) -> fires once.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:s1", {
            turn_in_flight: false,
            read_state: "completion",
            read_revision: 2,
            last_completed_turn_id: "turn-1",
            unread_completion: true,
          }),
          makeSession("local:s2", {
            turn_in_flight: true,
            read_state: "manual",
            read_revision: 1,
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toEqual([
        { sessionKey: "local:s1", kind: "completed", subtitle: "Completed" },
      ]);

      // Start a new turn externally while turn-1 is still unread, then cancel it.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:s1", {
            turn_in_flight: true,
            read_state: "completion",
            read_revision: 2,
            last_completed_turn_id: "turn-1",
            unread_completion: true,
          }),
          makeSession("local:s2", {
            turn_in_flight: true,
            read_state: "manual",
            read_revision: 1,
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:s1", {
            turn_in_flight: false,
            read_state: "completion",
            read_revision: 2,
            last_completed_turn_id: "turn-1",
            unread_completion: true,
          }),
          makeSession("local:s2", {
            turn_in_flight: true,
            read_state: "manual",
            read_revision: 1,
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });
      // Cancelled turn preserves old badge and last_completed_turn_id ("turn-1"), so NO new notification.
      expect(emitted).toHaveLength(1);

      // (b) Manually-marked-unread running session (s2) completes turn-2 -> DOES fire completion notification.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("local:s1", {
            turn_in_flight: false,
            read_state: "completion",
            read_revision: 2,
            last_completed_turn_id: "turn-1",
            unread_completion: true,
          }),
          makeSession("local:s2", {
            turn_in_flight: false,
            read_state: "manual",
            read_revision: 2,
            last_completed_turn_id: "turn-2",
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toEqual([
        { sessionKey: "local:s1", kind: "completed", subtitle: "Completed" },
        { sessionKey: "local:s2", kind: "completed", subtitle: "Completed" },
      ]);
    } finally {
      win.__PT_NOTIFICATION_SINK__ = prevSink;
      client.dispose();
    }
  });

  it("R50 #3: queued setUnread clear uses max of captured click revision and preceding write revision", async () => {
    let onEvent: ((ev: Record<string, unknown>) => void) | undefined;
    connectMock.mockImplementationOnce((events?: unknown) => {
      onEvent = events as ((ev: Record<string, unknown>) => void) | undefined;
      return rpcCallMock;
    });

    const makeSession = (activityOverrides: Record<string, unknown> = {}) => ({
      session_key: "local:s1",
      host_id: "local",
      remote_host_label: null,
      session_id: "s1",
      project_path: "/work/unread",
      project_name: "unread",
      title: "Unread Session",
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        read_state: "read",
        read_revision: 4,
        unread_completion: false,
        unread_error: false,
        discreet_error: null,
        ...activityOverrides,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    });

    const setUnreadRequests: Array<{
      unread: boolean;
      expected_revision?: number;
    }> = [];
    let resolveMarkUnread:
      | ((val: { applied: boolean; unread: boolean; revision: number }) => void)
      | undefined;

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [makeSession({ read_revision: 4, read_state: "read" })],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      if (req.type === "set_session_unread") {
        setUnreadRequests.push({
          unread: Boolean(req.unread),
          expected_revision: req.expected_revision as number | undefined,
        });
        if (req.unread) {
          return await new Promise((resolve) => {
            resolveMarkUnread = resolve;
          });
        }
        return {
          applied: req.expected_revision === 6,
          unread: false,
          revision: 7,
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      // 1. Mark unread starts (commits revision 5 on Core, but RPC response hasn't returned yet).
      const markUnreadPromise = client.setUnread!("local:s1", true);
      await Promise.resolve();

      // 2. Before Mark unread RPC returns, a completion pushes manual revision 6 to the UI.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession({
            read_state: "manual",
            read_revision: 6,
            last_completed_turn_id: "turn-6",
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });

      // 3. Operator clicks Mark read while UI shows revision 6.
      const markReadPromise = client.setUnread!("local:s1", false);

      // 4. Even if another snapshot at revision 7 arrives while awaiting the first write,
      //    the queued clear must use click-time revision 6 (not sample 7 after awaiting).
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession({
            read_state: "manual",
            read_revision: 7,
            last_completed_turn_id: "turn-7",
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });

      // 5. First RPC now resolves with revision 5.
      resolveMarkUnread!({ applied: true, unread: true, revision: 5 });
      await Promise.all([markUnreadPromise, markReadPromise]);

      expect(setUnreadRequests).toEqual([
        { unread: true, expected_revision: undefined },
        { unread: false, expected_revision: 6 },
      ]);
    } finally {
      client.dispose();
    }
  });

  it("R51 #1: late-discovered session seeds lastCompletedTurnId without firing completion notification, then notifies on new completion", async () => {
    let onEvent: ((ev: Record<string, unknown>) => void) | undefined;
    connectMock.mockImplementationOnce((events?: unknown) => {
      onEvent = events as ((ev: Record<string, unknown>) => void) | undefined;
      return rpcCallMock;
    });

    const makeSession = (
      sessionKey: string,
      activityOverrides: Record<string, unknown> = {},
    ) => ({
      session_key: sessionKey,
      host_id: "ssh:remote-box",
      remote_host_label: "remote-box",
      session_id: sessionKey.split(":").at(-1) ?? sessionKey,
      project_path: "/work/remote",
      project_name: "remote",
      title: sessionKey,
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        read_state: "read",
        read_revision: 1,
        unread_completion: false,
        unread_error: false,
        discreet_error: null,
        ...activityOverrides,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    });

    rpcCallMock.mockImplementationOnce(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 7,
          // Remote host is offline at bootstrap, so ssh:remote-box:s1 is absent initially.
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            preferences: { notifications_turn_mode: "always" },
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const emitted: Array<{
      sessionKey: string;
      kind: string;
      subtitle?: string;
    }> = [];
    const win = window as Window & {
      __PT_NOTIFICATION_SINK__?: (item: {
        sessionKey: string;
        kind: string;
        subtitle?: string;
      }) => void;
    };
    const prevSink = win.__PT_NOTIFICATION_SINK__;
    win.__PT_NOTIFICATION_SINK__ = (item) => {
      emitted.push({
        sessionKey: item.sessionKey,
        kind: item.kind,
        subtitle: item.subtitle,
      });
    };

    const client = await live();
    try {
      expect(onEvent).toBeTypeOf("function");
      expect(emitted).toHaveLength(0);

      // 1. Offline SSH host reconnects: session appears for the first time with an already-read
      //    persisted last_completed_turn_id ("turn-old"). Must seed without firing a notification.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("ssh:remote-box:s1", {
            read_state: "read",
            read_revision: 3,
            last_completed_turn_id: "turn-old",
            unread_completion: false,
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toHaveLength(0);

      // 2. Repeated fleet update with the same last_completed_turn_id still does not notify.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("ssh:remote-box:s1", {
            read_state: "read",
            read_revision: 3,
            last_completed_turn_id: "turn-old",
            unread_completion: false,
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toHaveLength(0);

      // 3. A genuinely new completion ("turn-new") on that same session DOES fire a notification.
      onEvent!({
        type: "sessions_updated",
        sessions: [
          makeSession("ssh:remote-box:s1", {
            read_state: "completion",
            read_revision: 4,
            last_completed_turn_id: "turn-new",
            unread_completion: true,
          }),
        ],
        archived_recent: [],
      });
      expect(emitted).toEqual([
        {
          sessionKey: "ssh:remote-box:s1",
          kind: "completed",
          subtitle: "Completed",
        },
      ]);

      // 4. Store persistence warnings update and clear via store_persistence_warning BridgeEvent.
      expect(client.storePersistenceWarnings?.()).toEqual([]);
      onEvent!({
        type: "store_persistence_warning",
        affected_data: "session_read_state",
        message: "disk full",
      });
      expect(client.storePersistenceWarnings?.()).toEqual([
        { affected_data: "session_read_state", message: "disk full" },
      ]);
      onEvent!({
        type: "store_persistence_warning",
        affected_data: "session_read_state",
        message: null,
      });
      expect(client.storePersistenceWarnings?.()).toEqual([]);
    } finally {
      win.__PT_NOTIFICATION_SINK__ = prevSink;
      client.dispose();
    }
  });

  it("clears stale storePersistenceWarnings when a healthy bootstrap refresh omits store_persistence_warnings", async () => {
    let onEvent: ((e: BridgeEvent) => void) | undefined;
    let hooksRef: { onReconnected?: () => void } | undefined;
    connectMock.mockImplementationOnce((events, _setFail, hooks) => {
      onEvent = events as (e: BridgeEvent) => void;
      hooksRef = hooks as { onReconnected?: () => void };
      return rpcCallMock;
    });

    rpcCallMock.mockImplementation(async (req: Record<string, unknown>) => {
      if (req.type === "get_bootstrap") {
        return {
          client_epoch: 1,
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          // Intentionally omit store_persistence_warnings (Rust skip_serializing_if = Vec::is_empty).
          client_store: {
            preferences: {},
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
          },
        };
      }
      return { ok: true };
    });

    const client = await live();
    try {
      expect(client.storePersistenceWarnings?.()).toEqual([]);

      // Simulate a persistence warning event, followed by a missed clear event during disconnect.
      onEvent!({
        type: "store_persistence_warning",
        affected_data: "client_store",
        message: "disk full",
      });
      expect(client.storePersistenceWarnings?.()).toEqual([
        { affected_data: "client_store", message: "disk full" },
      ]);

      // Trigger reconnect bootstrap refresh whose healthy response omits store_persistence_warnings.
      hooksRef?.onReconnected?.();
      await vi.waitFor(() => {
        expect(client.storePersistenceWarnings?.()).toEqual([]);
      });
    } finally {
      client.dispose();
    }
  });
});
