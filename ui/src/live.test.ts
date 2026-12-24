import { describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import type { SessionViewSnapshot } from "./bridge-contract";

vi.mock("./TerminalPane", () => ({
  disposeSessionTerminal: vi.fn(),
  pruneSessionTerminals: vi.fn(),
  reconcileTerminalsOnReconnect: vi.fn(),
}));

import { createSessionViewsStore } from "./live";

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
});
