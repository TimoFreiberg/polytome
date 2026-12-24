import { test, expect, type WebSocketRoute } from "@playwright/test";

function makeSessionSummary(id: string, title: string) {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

function makeView(sessionKey: string, title: string) {
  return {
    session_key: sessionKey,
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
    },
    catalog: {
      models: [{ id: "alpha", label: "Alpha Model" }],
      facets: [],
      mcp_servers: [],
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: `Prompt for ${title}` },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 800 },
        final_answer_markdown: `Transcript answer for ${title}.`,
      },
    ],
    interrogatives: [],
    attached: {
      jobs: [],
      todos: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    queued_inputs: [],
    fyi_updates: [],
  };
}

test.describe("R23 quit confirmation, dirty-sync reconciliation, and live FIFO ordering", () => {
  test("reconnectHost while configure([alpha]) is pending does not resurrect removed beta", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");

    const result = await page.evaluate(async () => {
      type ListenerFn = (ev: { payload: unknown }) => void;
      const listeners = new Map<number, ListenerFn>();
      let nextListenerId = 1;

      const deferredHostConfigs: Array<{
        hosts: Array<{ alias: string }>;
        resolve: (hosts: Array<Record<string, unknown>>) => void;
      }> = [];

      const makeHostRow = (alias: string) => ({
        host_id: `ssh:${alias}`,
        label: alias,
        is_local: false,
        ssh_target: alias,
        connection_state: "connected",
        last_error: null,
      });

      const win = window as unknown as Record<string, unknown>;
      const prevTauriInternals = win.__TAURI_INTERNALS__;
      const prevTauriEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;

      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: (_event: string, id: number) => {
          listeners.delete(id);
        },
      };
      win.__TAURI_INTERNALS__ = {
        transformCallback: (cb: ListenerFn) => {
          const id = nextListenerId++;
          listeners.set(id, cb);
          return id;
        },
        unregisterCallback: (id: number) => {
          listeners.delete(id);
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          if (cmd === "plugin:event|listen") return args.handler as number;
          if (cmd === "plugin:event|unlisten") {
            listeners.delete(args.eventId as number);
            return null;
          }
          if (cmd === "pt_rpc") {
            const req = args.req as Record<string, unknown>;
            if (req.type === "get_bootstrap") {
              return {
                ok: true,
                data: {
                  sessions: [],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [makeHostRow("alpha"), makeHostRow("beta")],
                  client_store: {
                    prompt_drafts: {},
                    interview_drafts: {},
                    view_strips: {},
                    workbench_tabs: {},
                    preferences: {
                      theme_id: "initial",
                      font_size_px: 13,
                      pinned_projects: [],
                      keymap_overrides: {},
                      ssh_hosts: [{ alias: "alpha" }, { alias: "beta" }],
                    },
                  },
                },
              };
            }
            if (req.type === "configure_ssh_hosts") {
              const hosts = (req.hosts ?? []) as Array<{ alias: string }>;
              return new Promise((resolve) => {
                deferredHostConfigs.push({
                  hosts,
                  resolve: (hostRows) =>
                    resolve({ ok: true, data: { hosts: hostRows } }),
                });
              });
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      const waitFor = async (pred: () => boolean) => {
        while (!pred()) await new Promise((r) => setTimeout(r, 5));
      };

      try {
        const livePath = "/src/live.ts";
        const { live } = (await import(
          /* @vite-ignore */ livePath
        )) as typeof import("../src/live");
        const client = await live();

        // Start removing beta via configure([alpha]); rows.hosts still has [alpha, beta].
        const configureP = client.configure!([{ alias: "alpha" }]);
        await waitFor(() => deferredHostConfigs.length === 1);
        const runtimeHostsWhilePending = client.hosts!().map((h) => h.host_id);

        // While configure([alpha]) is pending, reconnectHost("ssh:alpha") must derive
        // from authoritative preferences().ssh_hosts ([alpha]), NOT stale rows.hosts.
        const reconnectP = client.reconnectHost!("ssh:alpha");

        // Resolve configure([alpha]).
        deferredHostConfigs[0]!.resolve([makeHostRow("alpha")]);
        await configureP;

        // Second configure_ssh_hosts (from reconnectHost) dispatches next.
        await waitFor(() => deferredHostConfigs.length === 2);
        const secondPayloadAliases = deferredHostConfigs[1]!.hosts.map(
          (h) => h.alias,
        );
        deferredHostConfigs[1]!.resolve([makeHostRow("alpha")]);
        await reconnectP;

        const finalPrefAliases = (
          client.preferences?.().ssh_hosts ?? []
        ).map((h) => h.alias);
        const finalRuntimeHosts = client.hosts!().map((h) => h.host_id);

        client.dispose();
        return {
          runtimeHostsWhilePending,
          firstPayloadAliases: deferredHostConfigs[0]!.hosts.map((h) => h.alias),
          secondPayloadAliases,
          finalPrefAliases,
          finalRuntimeHosts,
        };
      } finally {
        if (prevTauriInternals === undefined) delete win.__TAURI_INTERNALS__;
        else win.__TAURI_INTERNALS__ = prevTauriInternals;
        if (prevTauriEventInternals === undefined)
          delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
        else win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevTauriEventInternals;
      }
    });

    expect(pageErrors).toEqual([]);
    expect(result.runtimeHostsWhilePending).toEqual(["ssh:alpha", "ssh:beta"]);
    expect(result.firstPayloadAliases).toEqual(["alpha"]);
    expect(result.secondPayloadAliases).toEqual(["alpha"]);
    expect(result.finalPrefAliases).toEqual(["alpha"]);
    expect(result.finalRuntimeHosts).toEqual(["ssh:alpha"]);
  });

  test("confirmQuit drains pending prefWriteTail and store writes before dispatching confirm_quit", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");

    const result = await page.evaluate(async () => {
      type ListenerFn = (ev: { payload: unknown }) => void;
      const listeners = new Map<number, ListenerFn>();
      let nextListenerId = 1;

      const dispatchOrder: string[] = [];
      let resolveSsh: (() => void) | null = null;
      let resolvePref: (() => void) | null = null;
      let resolveStore: (() => void) | null = null;
      let resolveHangPref: (() => void) | null = null;
      let confirmQuitCount = 0;

      const win = window as unknown as Record<string, unknown>;
      const prevTauriInternals = win.__TAURI_INTERNALS__;
      const prevTauriEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;

      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: (_event: string, id: number) => {
          listeners.delete(id);
        },
      };
      win.__TAURI_INTERNALS__ = {
        transformCallback: (cb: ListenerFn) => {
          const id = nextListenerId++;
          listeners.set(id, cb);
          return id;
        },
        unregisterCallback: (id: number) => {
          listeners.delete(id);
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          if (cmd === "plugin:event|listen") return args.handler as number;
          if (cmd === "plugin:event|unlisten") {
            listeners.delete(args.eventId as number);
            return null;
          }
          if (cmd === "pt_rpc") {
            const req = args.req as Record<string, unknown>;
            if (req.type === "get_bootstrap") {
              return {
                ok: true,
                data: {
                  sessions: [],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [],
                },
              };
            }
            if (req.type === "configure_ssh_hosts") {
              dispatchOrder.push("configure_ssh_hosts");
              return new Promise((resolve) => {
                resolveSsh = () => resolve({ ok: true, data: { hosts: [] } });
              });
            }
            if (req.type === "save_preferences") {
              const patch = (req.preferences ?? {}) as Record<string, unknown>;
              const theme = String(patch.theme_id ?? "");
              dispatchOrder.push(`save_preferences:${theme}`);
              return new Promise((resolve) => {
                if (theme === "hang") {
                  resolveHangPref = () =>
                    resolve({ ok: true, data: { saved: true } });
                } else {
                  resolvePref = () =>
                    resolve({ ok: true, data: { saved: true } });
                }
              });
            }
            if (req.type === "put_client_store_entry") {
              dispatchOrder.push(
                `put_store:${String(req.namespace)}:${String(req.key)}`,
              );
              return new Promise((resolve) => {
                resolveStore = () =>
                  resolve({ ok: true, data: { saved: true } });
              });
            }
            if (req.type === "confirm_quit") {
              confirmQuitCount += 1;
              dispatchOrder.push("confirm_quit");
              return { ok: true, data: { applied: true } };
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      const waitFor = async (pred: () => boolean) => {
        while (!pred()) await new Promise((r) => setTimeout(r, 5));
      };

      try {
        const livePath = "/src/live.ts";
        const { live } = (await import(
          /* @vite-ignore */ livePath
        )) as typeof import("../src/live");
        const client = await live();

        const sshP = client.configure!([{ alias: "alpha" }]);
        const prefP = client.savePrefs({ theme_id: "sunset" });
        const storeP = client.putStore("workbench_tabs", "s1", { v: 1 });
        await waitFor(() => resolveSsh !== null && resolveStore !== null);

        // Start confirmQuit while SSH config, queued pref write, and store write are pending.
        const quitP = client.confirmQuit!();
        await new Promise((r) => setTimeout(r, 25));
        const confirmCountWhileSshPending = confirmQuitCount;

        resolveSsh!();
        await sshP;
        await waitFor(() => resolvePref !== null);
        await new Promise((r) => setTimeout(r, 25));
        const confirmCountWhilePrefPending = confirmQuitCount;

        resolvePref!();
        await prefP;
        await new Promise((r) => setTimeout(r, 25));
        const confirmCountWhileStorePending = confirmQuitCount;

        resolveStore!();
        await storeP;
        await quitP;

        // Also verify bounded timeout rejects cleanly without sending confirm_quit.
        const hangP = client.savePrefs({ theme_id: "hang" });
        await waitFor(() => resolveHangPref !== null);
        let timeoutError = "";
        try {
          await client.confirmQuit!({ flushTimeoutMs: 50 });
        } catch (err) {
          timeoutError = err instanceof Error ? err.message : String(err);
        }
        const confirmCountAfterTimeout = confirmQuitCount;
        resolveHangPref!();
        await hangP;

        client.dispose();
        return {
          dispatchOrder,
          confirmCountWhileSshPending,
          confirmCountWhilePrefPending,
          confirmCountWhileStorePending,
          confirmQuitCount,
          timeoutError,
          confirmCountAfterTimeout,
        };
      } finally {
        if (prevTauriInternals === undefined) delete win.__TAURI_INTERNALS__;
        else win.__TAURI_INTERNALS__ = prevTauriInternals;
        if (prevTauriEventInternals === undefined)
          delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
        else win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevTauriEventInternals;
      }
    });

    expect(pageErrors).toEqual([]);
    expect(result.confirmCountWhileSshPending).toBe(0);
    expect(result.confirmCountWhilePrefPending).toBe(0);
    expect(result.confirmCountWhileStorePending).toBe(0);
    expect(result.confirmQuitCount).toBe(1);
    expect(result.confirmCountAfterTimeout).toBe(1);
    expect(result.timeoutError).toContain("Timed out");
    expect(result.dispatchOrder).toEqual([
      "configure_ssh_hosts",
      "put_store:workbench_tabs:s1",
      "save_preferences:sunset",
      "confirm_quit",
      "save_preferences:hang",
    ]);
  });

  test("concurrent putStore and writeDraftStore writes to the same (namespace, key) serialize in FIFO order", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");

    const result = await page.evaluate(async () => {
      type ListenerFn = (ev: { payload: unknown }) => void;
      const listeners = new Map<number, ListenerFn>();
      let nextListenerId = 1;

      const deferredByKey = new Map<
        string,
        Array<{
          value: unknown;
          resolve: () => void;
          reject: (msg: string) => void;
        }>
      >();
      const inFlightByKey = new Map<string, number>();
      const maxConcurrentByKey = new Map<string, number>();
      const orderByKey = new Map<string, unknown[]>();

      const win = window as unknown as Record<string, unknown>;
      const prevTauriInternals = win.__TAURI_INTERNALS__;
      const prevTauriEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;

      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: (_event: string, id: number) => {
          listeners.delete(id);
        },
      };
      win.__TAURI_INTERNALS__ = {
        transformCallback: (cb: ListenerFn) => {
          const id = nextListenerId++;
          listeners.set(id, cb);
          return id;
        },
        unregisterCallback: (id: number) => {
          listeners.delete(id);
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          if (cmd === "plugin:event|listen") return args.handler as number;
          if (cmd === "plugin:event|unlisten") {
            listeners.delete(args.eventId as number);
            return null;
          }
          if (cmd === "pt_rpc") {
            const req = args.req as Record<string, unknown>;
            if (req.type === "get_bootstrap") {
              return {
                ok: true,
                data: {
                  sessions: [],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [],
                },
              };
            }
            if (req.type === "put_client_store_entry") {
              const k = `${String(req.namespace)}:${String(req.key)}`;
              const active = (inFlightByKey.get(k) ?? 0) + 1;
              inFlightByKey.set(k, active);
              maxConcurrentByKey.set(
                k,
                Math.max(maxConcurrentByKey.get(k) ?? 0, active),
              );
              const order = orderByKey.get(k) ?? [];
              order.push(req.value);
              orderByKey.set(k, order);
              return new Promise((resolve) => {
                const list = deferredByKey.get(k) ?? [];
                list.push({
                  value: req.value,
                  resolve: () => {
                    inFlightByKey.set(k, (inFlightByKey.get(k) ?? 1) - 1);
                    resolve({ ok: true, data: { saved: true } });
                  },
                  reject: (msg) => {
                    inFlightByKey.set(k, (inFlightByKey.get(k) ?? 1) - 1);
                    resolve({
                      ok: false,
                      error: { code: "io_error", message: msg },
                    });
                  },
                });
                deferredByKey.set(k, list);
              });
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      const waitFor = async (pred: () => boolean) => {
        while (!pred()) await new Promise((r) => setTimeout(r, 5));
      };

      try {
        const livePath = "/src/live.ts";
        const draftsPath = "/src/drafts.ts";
        const { live } = (await import(
          /* @vite-ignore */ livePath
        )) as typeof import("../src/live");
        const { recordDraftEdit, recordDraftSubmission } = (await import(
          /* @vite-ignore */ draftsPath
        )) as typeof import("../src/drafts");
        const client = await live();

        // Prepare a submitted draft so prompt_acknowledged invokes writeDraftStore("local:s1", null).
        recordDraftEdit(
          "local:s1",
          {
            parts: ["draft text"],
            images: [],
          },
          async () => {},
        );
        recordDraftSubmission("local:s1", "draft-1");

        // Enqueue putStore("prompt_drafts", "local:s1", v1), then trigger writeDraftStore via
        // prompt_acknowledged, then enqueue putStore("prompt_drafts", "local:s1", v2).
        const p1 = client.putStore("prompt_drafts", "local:s1", { seq: 1 });
        await waitFor(
          () => (deferredByKey.get("prompt_drafts:local:s1")?.length ?? 0) === 1,
        );

        // Concurrently write a different key -> must NOT be blocked by local:s1!
        const otherP = client.putStore("workbench_tabs", "other", { seq: 99 });
        await waitFor(
          () => (deferredByKey.get("workbench_tabs:other")?.length ?? 0) === 1,
        );
        const otherDispatchedWhileS1Held =
          (deferredByKey.get("workbench_tabs:other")?.length ?? 0) === 1;
        deferredByKey.get("workbench_tabs:other")![0]!.resolve();
        await otherP;

        // Trigger writeDraftStore("local:s1", null) via prompt_acknowledged event.
        for (const fn of listeners.values()) {
          fn({
            payload: {
              type: "prompt_acknowledged",
              session_key: "local:s1",
              client_draft_id: "draft-1",
              disposition: "accepted",
            },
          });
        }
        // Enqueue a third write to the same key.
        const p3 = client.putStore("prompt_drafts", "local:s1", { seq: 3 });

        await new Promise((r) => setTimeout(r, 20));
        const dispatchedWhileP1Held =
          deferredByKey.get("prompt_drafts:local:s1")?.length ?? 0;

        // Reject p1 -> writeDraftStore (null) must still dispatch second!
        deferredByKey.get("prompt_drafts:local:s1")![0]!.reject("p1 failed");
        await p1.catch(() => {});
        await waitFor(
          () => (deferredByKey.get("prompt_drafts:local:s1")?.length ?? 0) === 2,
        );
        const dispatchedWhileWriteDraftHeld =
          deferredByKey.get("prompt_drafts:local:s1")?.length ?? 0;

        // Resolve writeDraftStore -> p3 must dispatch third!
        deferredByKey.get("prompt_drafts:local:s1")![1]!.resolve();
        await waitFor(
          () => (deferredByKey.get("prompt_drafts:local:s1")?.length ?? 0) === 3,
        );
        deferredByKey.get("prompt_drafts:local:s1")![2]!.resolve();
        await p3;

        client.dispose();
        return {
          otherDispatchedWhileS1Held,
          dispatchedWhileP1Held,
          dispatchedWhileWriteDraftHeld,
          maxConcurrentS1: maxConcurrentByKey.get("prompt_drafts:local:s1") ?? 0,
          orderS1: orderByKey.get("prompt_drafts:local:s1") ?? [],
        };
      } finally {
        if (prevTauriInternals === undefined) delete win.__TAURI_INTERNALS__;
        else win.__TAURI_INTERNALS__ = prevTauriInternals;
        if (prevTauriEventInternals === undefined)
          delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
        else win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevTauriEventInternals;
      }
    });

    expect(pageErrors).toEqual([]);
    expect(result.otherDispatchedWhileS1Held).toBe(true);
    expect(result.dispatchedWhileP1Held).toBe(1);
    expect(result.dispatchedWhileWriteDraftHeld).toBe(2);
    expect(result.maxConcurrentS1).toBe(1);
    expect(result.orderS1).toEqual([{ seq: 1 }, null, { seq: 3 }]);
  });

  test("rejected ordinary dirty-count update followed by returning to previous count still reconciles with Rust", async ({
    page,
  }) => {
    const dirtyCalls: Array<{ count: number; ok: boolean }> = [];
    let holdFirstDirty1: (() => void) | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (message: string) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "io_error", message } },
            }),
          );

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "First Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "First Session"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_list") {
          return reply({
            entries: [
              {
                name: "notes.txt",
                rel_path: "notes.txt",
                kind: "file",
                size: 12,
                mtime_ms: 1,
              },
            ],
          });
        }
        if (req.type === "fs_read") {
          return reply({
            rel_path: "notes.txt",
            content: "initial text",
            sha256: "sha-initial",
            size: 12,
            truncated: false,
            binary: false,
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1" });
        }
        if (req.type === "fs_write") {
          return reply({
            rel_path: "notes.txt",
            sha256: "sha-saved",
            size: String(req.content ?? "").length,
          });
        }
        if (req.type === "set_dirty_buffer_count") {
          if (req.count === 1 && !holdFirstDirty1) {
            // Simulate an ordinary update that reached Rust (so Rust has 1),
            // but its response is delayed and then lost/rejected.
            holdFirstDirty1 = () => {
              dirtyCalls.push({ count: 1, ok: false });
              fail("lost response after Rust applied count=1");
            };
            return;
          }
          dirtyCalls.push({ count: req.count, ok: true });
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for First Session."),
    ).toBeVisible();

    // Wait for initial count=0 sync to be acked.
    await expect
      .poll(() => dirtyCalls.filter((c) => c.count === 0 && c.ok).length)
      .toBeGreaterThanOrEqual(1);
    const initialZeroCount = dirtyCalls.filter(
      (c) => c.count === 0 && c.ok,
    ).length;

    // Open notes.txt and edit it -> ordinary set_dirty_buffer_count(1) is sent and held.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator('[data-tree-key="notes.txt"]')).toBeVisible();
    await page.locator('[data-tree-key="notes.txt"]').dblclick();
    const cmContent = page.locator(".cm-content").first();
    await expect(cmContent).toBeVisible();
    await cmContent.click();
    await page.keyboard.type(" edited");
    await expect(page.locator('[data-tab-id="fs:notes.txt"]')).toHaveAttribute(
      "data-dirty",
      "true",
    );
    await expect.poll(() => holdFirstDirty1 !== null).toBe(true);

    // Save file while count=1 RPC is still in flight -> desiredDirtyCount returns to 0!
    await page.keyboard.press("Meta+KeyS");
    await expect(page.locator('[data-tab-id="fs:notes.txt"]')).not.toHaveAttribute(
      "data-dirty",
      "true",
    );

    // Now reject the held count=1 RPC (simulating lost response).
    // ackedDirtyCount must be invalidated so Shell still reconciles count=0 with Rust!
    holdFirstDirty1!();

    await expect
      .poll(() => dirtyCalls.filter((c) => c.count === 0 && c.ok).length)
      .toBeGreaterThan(initialZeroCount);
  });

  test("delayed confirmQuit does not allow bypassing unload protection if an edit occurs", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    let resolveConfirmQuit: (() => void) | null = null;
    const dirtyCalls: number[] = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "First Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "First Session"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_list") {
          return reply({
            entries: [
              {
                name: "notes.txt",
                rel_path: "notes.txt",
                kind: "file",
                size: 12,
                mtime_ms: 1,
              },
            ],
          });
        }
        if (req.type === "fs_read") {
          return reply({
            rel_path: "notes.txt",
            content: "initial text",
            sha256: "sha-initial",
            size: 12,
            truncated: false,
            binary: false,
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1" });
        }
        if (req.type === "set_dirty_buffer_count") {
          dirtyCalls.push(req.count);
          return reply({ applied: true });
        }
        if (req.type === "confirm_quit") {
          resolveConfirmQuit = () => reply({ applied: true });
          return;
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for First Session."),
    ).toBeVisible();

    // Open notes.txt cleanly before requesting quit.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator('[data-tree-key="notes.txt"]')).toBeVisible();
    await page.locator('[data-tree-key="notes.txt"]').dblclick();
    const cmContent = page.locator(".cm-content").first();
    await expect(cmContent).toBeVisible();

    const checkBeforeUnloadGuarded = () =>
      page.evaluate(() => {
        const ev = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      });

    // Trigger clean requestQuit -> confirm_quit is dispatched and held in flight.
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    await expect.poll(() => resolveConfirmQuit !== null).toBe(true);

    // While confirmQuit is still in flight, user edits notes.txt.
    await cmContent.click();
    await page.keyboard.type(" unsaved");
    await expect(page.locator('[data-tab-id="fs:notes.txt"]')).toHaveAttribute(
      "data-dirty",
      "true",
    );

    // Unload protection MUST NOT be bypassed while confirmQuit is in flight!
    expect(await checkBeforeUnloadGuarded()).toBe(true);

    // Even after the delayed confirm_quit resolves, dirty state must keep unload
    // protection active, re-sync dirty count, and open the unsaved-changes modal.
    resolveConfirmQuit!();
    await expect(page.locator("[data-quit-confirm-modal]")).toBeVisible();
    expect(await checkBeforeUnloadGuarded()).toBe(true);
    await expect
      .poll(() => dirtyCalls.filter((c) => c === 1).length)
      .toBeGreaterThanOrEqual(1);
  });
});
