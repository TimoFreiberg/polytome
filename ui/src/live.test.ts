import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import type { SessionViewSnapshot } from "./bridge-contract";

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
      connectMock: vi.fn(() => rpc),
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
  reconnectBridgeNow: vi.fn(),
  setExternalOpener: vi.fn(),
}));

import { createSessionViewsStore, live } from "./live";
import { local, persist } from "./model";
import { recordDraftEdit, type DraftPayload } from "./drafts";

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
});

describe("live() local draft archive/restore (H1) and retarget (M6)", () => {
  beforeEach(() => {
    localStorage.clear();
    disposeSessionTerminalMock.mockClear();
    rpcCallMock.mockClear();
    connectMock.mockClear();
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
      expect(local<DraftPayload | null>("draft:" + draftId, null)).toBeNull();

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

      const restoredPayload = local<DraftPayload | null>("draft:" + draftId, null);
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
