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

test.describe("R21 quit sync retry, confirmQuit rollback, and preference/SSH ordering", () => {
  test("failed dirty-count RPC retries with bounded backoff and preserves dirtySyncForce", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    const dirtyRpcAttempts: Array<{ count: number; ok: boolean; at: number }> = [];
    let dirty1FailuresRemaining = 2;
    let failNextForcedDirty1 = false;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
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
        if (req.type === "set_dirty_buffer_count") {
          if (req.count === 1 && dirty1FailuresRemaining > 0) {
            dirty1FailuresRemaining -= 1;
            dirtyRpcAttempts.push({ count: req.count, ok: false, at: Date.now() });
            return fail("transient dirty-count failure");
          }
          if (req.count === 1 && failNextForcedDirty1) {
            failNextForcedDirty1 = false;
            dirtyRpcAttempts.push({ count: req.count, ok: false, at: Date.now() });
            return fail("transient forced dirty-count failure");
          }
          dirtyRpcAttempts.push({ count: req.count, ok: true, at: Date.now() });
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for First Session."),
    ).toBeVisible();

    // Open notes.txt and make it dirty -> first 2 attempts fail, 3rd succeeds via backoff retry.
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

    await expect
      .poll(() =>
        dirtyRpcAttempts.filter((a) => a.count === 1 && a.ok).length,
      )
      .toBe(1);
    const firstPhaseDirty1 = dirtyRpcAttempts.filter((a) => a.count === 1);
    expect(firstPhaseDirty1.map((a) => a.ok)).toEqual([false, false, true]);
    // Verify bounded backoff delay between retries (~200ms then ~400ms).
    expect(firstPhaseDirty1[1]!.at - firstPhaseDirty1[0]!.at).toBeGreaterThanOrEqual(150);
    expect(firstPhaseDirty1[2]!.at - firstPhaseDirty1[1]!.at).toBeGreaterThanOrEqual(300);

    // Now ackedDirtyCount === 1. Trigger requestQuit (forced sync of count=1).
    // Fail the first forced attempt -> dirtySyncForce must be preserved and retried automatically!
    failNextForcedDirty1 = true;
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    await expect(page.locator("[data-quit-confirm-modal]")).toBeVisible();

    await expect
      .poll(() =>
        dirtyRpcAttempts.filter((a) => a.count === 1 && a.ok).length,
      )
      .toBe(2);
    const allDirty1 = dirtyRpcAttempts.filter((a) => a.count === 1);
    expect(allDirty1.map((a) => a.ok)).toEqual([false, false, true, false, true]);
  });

  test("rejected confirmQuit restores allowUnloadWithoutPrompt and surfaces an error notice", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    let confirmQuitCalls = 0;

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
        if (req.type === "fs_write") {
          return reply({
            rel_path: "notes.txt",
            sha256: "sha-saved",
            size: String(req.content ?? "").length,
          });
        }
        if (req.type === "confirm_quit") {
          confirmQuitCalls += 1;
          return ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "quit_error", message: "Native quit blocked" },
              },
            }),
          );
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for First Session."),
    ).toBeVisible();

    const checkBeforeUnloadGuarded = () =>
      page.evaluate(() => {
        const ev = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      });

    // 1. Clean requestQuit rejects -> surfaces visible error toast and restores beforeunload guard.
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    await expect.poll(() => confirmQuitCalls).toBe(1);
    const toast = page.locator('.toast[role="status"]');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not quit");
    await expect(toast).toContainText("Native quit blocked");

    // 2. Make a subsequent edit -> beforeunload MUST still be prevented!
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
    expect(await checkBeforeUnloadGuarded()).toBe(true);

    // 3. Trigger requestQuit -> "Save all & quit" -> confirm_quit rejects ->
    // subsequent edit must STILL be protected by beforeunload.
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    await expect(page.locator("[data-quit-confirm-modal]")).toBeVisible();
    await page.locator("[data-quit-save]").click();
    await expect.poll(() => confirmQuitCalls).toBe(2);
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not quit");

    await cmContent.click();
    await page.keyboard.type(" again");
    await expect(page.locator('[data-tab-id="fs:notes.txt"]')).toHaveAttribute(
      "data-dirty",
      "true",
    );
    expect(await checkBeforeUnloadGuarded()).toBe(true);
  });

  test("savePrefs serializes in FIFO order and configure/reconnectHost share ordered SSH host reconciliation", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => {
      pageErrors.push(String(err));
    });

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

      const deferredPrefSaves: Array<{
        patch: Record<string, unknown>;
        resolve: () => void;
        reject: (msg: string) => void;
      }> = [];
      const deferredHostConfigs: Array<{
        hosts: Array<{ alias: string }>;
        resolve: (hosts: Array<Record<string, unknown>>) => void;
        reject: (msg: string) => void;
      }> = [];
      let inFlightWriteRpcs = 0;
      let maxConcurrentWriteRpcs = 0;
      const dispatchOrder: string[] = [];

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
            if (req.type === "save_preferences") {
              inFlightWriteRpcs += 1;
              maxConcurrentWriteRpcs = Math.max(
                maxConcurrentWriteRpcs,
                inFlightWriteRpcs,
              );
              const patch = (req.preferences ?? {}) as Record<string, unknown>;
              dispatchOrder.push(`pref:${String(patch.theme_id ?? "")}`);
              return new Promise((resolve) => {
                deferredPrefSaves.push({
                  patch,
                  resolve: () => {
                    inFlightWriteRpcs -= 1;
                    resolve({ ok: true, data: { saved: true } });
                  },
                  reject: (msg) => {
                    inFlightWriteRpcs -= 1;
                    resolve({
                      ok: false,
                      error: { code: "io_error", message: msg },
                    });
                  },
                });
              });
            }
            if (req.type === "configure_ssh_hosts") {
              inFlightWriteRpcs += 1;
              maxConcurrentWriteRpcs = Math.max(
                maxConcurrentWriteRpcs,
                inFlightWriteRpcs,
              );
              const hosts = (req.hosts ?? []) as Array<{ alias: string }>;
              dispatchOrder.push(
                `ssh:${hosts.map((h) => h.alias).join(",")}`,
              );
              return new Promise((resolve) => {
                deferredHostConfigs.push({
                  hosts,
                  resolve: (hostRows) => {
                    inFlightWriteRpcs -= 1;
                    resolve({ ok: true, data: { hosts: hostRows } });
                  },
                  reject: (msg) => {
                    inFlightWriteRpcs -= 1;
                    resolve({
                      ok: false,
                      error: { code: "io_error", message: msg },
                    });
                  },
                });
              });
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      const waitFor = async (pred: () => boolean) => {
        while (!pred()) {
          await new Promise((r) => setTimeout(r, 5));
        }
      };

      try {
        const livePath = "/src/live.ts";
        const { live } = (await import(
          /* @vite-ignore */ livePath
        )) as typeof import("../src/live");
        const client = await live();

        // --- Part A: Overlapping savePrefs serialized strictly FIFO ---
        const s1 = client.savePrefs({ theme_id: "first" });
        const s2 = client.savePrefs({ theme_id: "second" });
        const s3 = client.savePrefs({ theme_id: "third" });

        await waitFor(() => deferredPrefSaves.length === 1);
        const queuedCountWhileS1InFlight = deferredPrefSaves.length;
        const optimisticTheme = client.preferences?.().theme_id;

        // Resolve s1 -> s2 dispatches next
        deferredPrefSaves[0]!.resolve();
        await s1;
        await waitFor(() => deferredPrefSaves.length === 2);

        // Fail s2 -> s3 still dispatches next
        deferredPrefSaves[1]!.reject("s2 failed");
        await s2.catch(() => {});
        await waitFor(() => deferredPrefSaves.length === 3);

        // Fail s3 -> rolls back to last committed value ("first")
        deferredPrefSaves[2]!.reject("s3 failed");
        await s3.catch(() => {});
        const themeAfterS2S3Failed = client.preferences?.().theme_id;

        // --- Part B: Overlapping reconnectHost + configure serialized & reconciled ---
        // Start reconnectHost("ssh:alpha") (sends [alpha, beta]) while user removes beta via configure([alpha]).
        const reconnectP = client.reconnectHost!("ssh:alpha");
        await waitFor(() => deferredHostConfigs.length === 1);

        const configureP = client.configure!([{ alias: "alpha" }]);
        // Optimistic preferences already reflect [alpha], and configure waits for reconnectHost in FIFO queue.
        const optimisticSshHosts = (
          client.preferences?.().ssh_hosts ?? []
        ).map((h) => h.alias);
        const hostConfigsWhileReconnectInFlight = deferredHostConfigs.length;

        // Resolve reconnectHost first (returns [alpha, beta]).
        deferredHostConfigs[0]!.resolve([
          makeHostRow("alpha"),
          makeHostRow("beta"),
        ]);
        await reconnectP;

        // Preferences must NOT revert to [alpha, beta] while configure([alpha]) is pending!
        const sshHostsAfterReconnectBeforeConfigure = (
          client.preferences?.().ssh_hosts ?? []
        ).map((h) => h.alias);

        // Now configure([alpha]) dispatches second and resolves with [alpha].
        await waitFor(() => deferredHostConfigs.length === 2);
        deferredHostConfigs[1]!.resolve([makeHostRow("alpha")]);
        await configureP;

        const finalPrefSshHosts = (
          client.preferences?.().ssh_hosts ?? []
        ).map((h) => h.alias);
        const finalRuntimeHosts = client.hosts!().map((h) => h.host_id);

        // --- Part C: reconnectHost for an unconfigured host rejects instead of adding it ---
        let gammaReconnectError = "";
        try {
          await client.reconnectHost!("ssh:gamma");
        } catch (err) {
          gammaReconnectError = err instanceof Error ? err.message : String(err);
        }
        const prefSshHostsAfterGammaReconnect = (
          client.preferences?.().ssh_hosts ?? []
        ).map((h) => h.alias);

        return {
          maxConcurrentWriteRpcs,
          dispatchOrder,
          queuedCountWhileS1InFlight,
          optimisticTheme,
          themeAfterS2S3Failed,
          optimisticSshHosts,
          hostConfigsWhileReconnectInFlight,
          sshHostsAfterReconnectBeforeConfigure,
          finalPrefSshHosts,
          finalRuntimeHosts,
          gammaReconnectError,
          prefSshHostsAfterGammaReconnect,
        };
      } finally {
        if (prevTauriInternals === undefined) {
          delete win.__TAURI_INTERNALS__;
        } else {
          win.__TAURI_INTERNALS__ = prevTauriInternals;
        }
        if (prevTauriEventInternals === undefined) {
          delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
        } else {
          win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevTauriEventInternals;
        }
      }
    });

    expect(pageErrors).toEqual([]);
    expect(result.maxConcurrentWriteRpcs).toBe(1);
    expect(result.dispatchOrder).toEqual([
      "pref:first",
      "pref:second",
      "pref:third",
      "ssh:alpha,beta",
      "ssh:alpha",
    ]);
    expect(result.queuedCountWhileS1InFlight).toBe(1);
    expect(result.optimisticTheme).toBe("third");
    expect(result.themeAfterS2S3Failed).toBe("first");
    expect(result.optimisticSshHosts).toEqual(["alpha"]);
    expect(result.hostConfigsWhileReconnectInFlight).toBe(1);
    expect(result.sshHostsAfterReconnectBeforeConfigure).toEqual(["alpha"]);
    expect(result.finalPrefSshHosts).toEqual(["alpha"]);
    expect(result.finalRuntimeHosts).toEqual(["ssh:alpha"]);
    expect(result.gammaReconnectError).toContain("no longer configured");
    expect(result.prefSshHostsAfterGammaReconnect).toEqual(["alpha"]);
  });
});
