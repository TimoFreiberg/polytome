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
import { getPromptDraft, recordDraftEdit, type DraftPayload } from "./drafts";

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
      // Catalog is cached for exact (local, /work/proj-a), but no settings are pre-selected!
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

      // Draft content preserved; model kept; unsupported effort & facet cleared!
      expect(getPromptDraft(draftId)?.parts).toEqual(["Keep this draft text"]);
      const viewInB = client.view(draftId);
      expect(viewInB?.header.active_model).toBe("anthropic/claude-opus-4-6");
      expect(viewInB?.header.reasoning_effort).toBeNull();
      expect(viewInB?.header.active_facet).toBe("");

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
      expect(getPromptDraft(draftId)?.parts).toEqual(["Keep this draft text"]);
    } finally {
      client.dispose();
    }
  });
});
