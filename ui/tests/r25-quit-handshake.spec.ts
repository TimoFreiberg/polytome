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

test.describe("R25 quit handshake, edit freeze, draft flush, persistence errors, and host reconnect", () => {
  test("requestQuit sends immediate ack_quit_probe before draining slow writes", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    const eventsOrder: string[] = [];
    let releaseSlowPrefWrite: (() => void) | null = null;
    let confirmQuitProbeGen: number | undefined;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Alpha Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              preferences: { theme_id: "polytome-dark" },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Alpha Session"));
        }
        if (req.type === "save_preferences") {
          eventsOrder.push("save_preferences:start");
          releaseSlowPrefWrite = () => {
            eventsOrder.push("save_preferences:end");
            reply({ applied: true });
          };
          return;
        }
        if (req.type === "ack_quit_probe") {
          eventsOrder.push("ack_quit_probe");
          return reply({ acknowledged: true, probe_gen: 7 });
        }
        if (req.type === "confirm_quit") {
          confirmQuitProbeGen = req.probe_gen;
          eventsOrder.push("confirm_quit");
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Alpha Session."),
    ).toBeVisible();

    // Trigger a slow preference write via theme command so prefWriteTail is in flight.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // Send native requestQuit while the preference write is still pending.
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );

    // ack_quit_probe MUST arrive immediately, BEFORE the slow write finishes or confirm_quit is sent.
    await expect.poll(() => eventsOrder.includes("ack_quit_probe")).toBe(true);
    expect(eventsOrder).toEqual(["save_preferences:start", "ack_quit_probe"]);
    expect(eventsOrder.includes("confirm_quit")).toBe(false);

    // Release the slow write; confirm_quit must then run with the acknowledged probe_gen.
    releaseSlowPrefWrite!();
    await expect.poll(() => eventsOrder.includes("confirm_quit")).toBe(true);
    expect(eventsOrder).toEqual([
      "save_preferences:start",
      "ack_quit_probe",
      "save_preferences:end",
      "confirm_quit",
    ]);
    expect(confirmQuitProbeGen).toBe(7);
    expect(pageErrors).toEqual([]);
  });

  test("final quit confirmation blocks edits while confirm_quit is in flight and unblocks on failure", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let rejectConfirmQuit: (() => void) | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Freeze Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Freeze Session"));
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: 1 });
        }
        if (req.type === "confirm_quit") {
          rejectConfirmQuit = () => {
            ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: false,
                  error: {
                    code: "quit_blocked",
                    message: "Simulated quit failure",
                  },
                },
              }),
            );
          };
          return;
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Freeze Session."),
    ).toBeVisible();

    const composer = page.locator("[data-composer]").first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type("before");
    await expect(composer).toContainText("before");

    // Start quit confirmation; hold confirm_quit RPC open.
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    await expect.poll(() => rejectConfirmQuit !== null).toBe(true);
    await expect(page.locator("[data-quit-confirming-overlay]")).toBeVisible();
    await expect(page.locator(".shell")).toHaveAttribute(
      "data-confirming-quit",
      "true",
    );

    // While confirmingQuit is true, keydown and beforeinput MUST be blocked.
    const blocked = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>("[data-composer]");
      if (!el) return { keydownPrevented: false, beforeInputPrevented: false };
      const kd = new KeyboardEvent("keydown", {
        key: "x",
        cancelable: true,
        bubbles: true,
      });
      el.dispatchEvent(kd);
      const bi = new InputEvent("beforeinput", {
        data: "x",
        inputType: "insertText",
        cancelable: true,
        bubbles: true,
      });
      el.dispatchEvent(bi);
      return {
        keydownPrevented: kd.defaultPrevented,
        beforeInputPrevented: bi.defaultPrevented,
      };
    });
    expect(blocked.keydownPrevented).toBe(true);
    expect(blocked.beforeInputPrevented).toBe(true);
    await page.keyboard.type("should-not-appear");
    await expect(composer).toContainText("before");
    await expect(composer).not.toContainText("should-not-appear");

    // Fail confirm_quit -> overlay disappears and edits work again.
    rejectConfirmQuit!();
    await expect(
      page.locator("[data-quit-confirming-overlay]"),
    ).not.toBeVisible();
    await composer.click();
    await page.keyboard.type(" after");
    await expect(composer).toContainText("before after");
    expect(pageErrors).toEqual([]);
  });

  test("reconnectHost('ssh:beta') while configure([alpha]) is pending rejects instead of resurrecting beta", async ({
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
          if (cmd === "plugin:event|listen") return args.handler;
          if (cmd === "plugin:event|unlisten") return null;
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
                    preferences: {
                      ssh_hosts: [{ alias: "alpha" }, { alias: "beta" }],
                    },
                    prompt_drafts: {},
                  },
                },
              };
            }
            if (req.type === "configure_ssh_hosts") {
              const hosts = (req.hosts as Array<{ alias: string }>) ?? [];
              return await new Promise((resolve) => {
                deferredHostConfigs.push({
                  hosts,
                  resolve: (rows) => resolve({ ok: true, data: { hosts: rows } }),
                });
              });
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      const waitFor = async (pred: () => boolean) => {
        const deadline = Date.now() + 2000;
        while (!pred()) {
          if (Date.now() > deadline) throw new Error("Timed out waiting");
          await new Promise((r) => setTimeout(r, 10));
        }
      };

      try {
        const livePath = "/src/live.ts";
        const { live } = (await import(
          /* @vite-ignore */ livePath
        )) as typeof import("../src/live");
        const client = await live();

        // Start removing beta via configure([alpha]).
        const configureP = client.configure!([{ alias: "alpha" }]);
        await waitFor(() => deferredHostConfigs.length === 1);

        // Attempt to reconnect removed host ssh:beta while configure([alpha]) is pending.
        let reconnectErr = "";
        try {
          await client.reconnectHost!("ssh:beta");
        } catch (err) {
          reconnectErr = err instanceof Error ? err.message : String(err);
        }

        // No second configure_ssh_hosts call should have been queued for beta.
        const queuedCallsBeforeResolve = deferredHostConfigs.length;

        deferredHostConfigs[0]!.resolve([makeHostRow("alpha")]);
        await configureP;

        const finalPrefHosts = (client.preferences?.().ssh_hosts ?? []).map(
          (h) => h.alias,
        );
        const finalRuntimeHosts = client.hosts!().map((h) => h.host_id);
        return {
          reconnectErr,
          queuedCallsBeforeResolve,
          totalConfigureCalls: deferredHostConfigs.length,
          finalPrefHosts,
          finalRuntimeHosts,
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

    expect(result.reconnectErr).toContain("no longer configured");
    expect(result.queuedCallsBeforeResolve).toBe(1);
    expect(result.totalConfigureCalls).toBe(1);
    expect(result.finalPrefHosts).toEqual(["alpha"]);
    expect(result.finalRuntimeHosts).toEqual(["ssh:alpha"]);
    expect(pageErrors).toEqual([]);
  });

  test("debounced 160ms draft timers are flushed before confirm_quit drains storeWriteTails", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    const rpcTimeline: string[] = [];
    let releaseDraftWrite: (() => void) | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Draft Flush Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Draft Flush Session"));
        }
        if (req.type === "put_client_store_entry" && req.namespace === "prompt_drafts") {
          rpcTimeline.push(`draft:${req.key}`);
          releaseDraftWrite = () => {
            rpcTimeline.push(`draft_done:${req.key}`);
            reply({ applied: true });
          };
          return;
        }
        if (req.type === "ack_quit_probe") {
          rpcTimeline.push("ack_quit_probe");
          return reply({ acknowledged: true, probe_gen: 3 });
        }
        if (req.type === "confirm_quit") {
          rpcTimeline.push("confirm_quit");
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Draft Flush Session."),
    ).toBeVisible();

    const composer = page.locator("[data-composer]").first();
    await composer.click();
    // Type into composer and IMMEDIATELY trigger requestQuit (well within the 160ms debounce window).
    await page.keyboard.type("fresh draft");
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );

    // Draft write MUST be flushed synchronously before confirm_quit is sent.
    await expect.poll(() => releaseDraftWrite !== null).toBe(true);
    expect(rpcTimeline).toContain("draft:local:s1");
    expect(rpcTimeline).not.toContain("confirm_quit");

    // Once the flushed draft write completes, confirm_quit proceeds.
    releaseDraftWrite!();
    await expect.poll(() => rpcTimeline.includes("confirm_quit")).toBe(true);
    const draftDoneIdx = rpcTimeline.indexOf("draft_done:local:s1");
    const confirmIdx = rpcTimeline.indexOf("confirm_quit");
    expect(draftDoneIdx).toBeGreaterThanOrEqual(0);
    expect(confirmIdx).toBeGreaterThan(draftDoneIdx);
    expect(pageErrors).toEqual([]);
  });

  test("failed preference or store write is surfaced during quit drain and Discard & quit overrides", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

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
            sessions: [makeSessionSummary("s1", "Persist Fail Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              preferences: { theme_id: "polytome-dark" },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Persist Fail Session"));
        }
        if (req.type === "put_client_store_entry") {
          return ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "io_error", message: "Disk full" },
              },
            }),
          );
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: 9 });
        }
        if (req.type === "confirm_quit") {
          confirmQuitCalls += 1;
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Persist Fail Session."),
    ).toBeVisible();

    // Type a draft so put_client_store_entry fails with "Disk full".
    const composer = page.locator("[data-composer]").first();
    await composer.click();
    await page.keyboard.type("unsaved draft");

    // Request quit -> draft flush runs -> put_client_store_entry fails ->
    // quit MUST NOT silently confirm; instead surfaces error in quit modal.
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Disk full");
    expect(confirmQuitCalls).toBe(0);

    // Clicking "Discard & quit" clears persistence failures and completes confirm_quit.
    await page.locator("[data-quit-discard]").click();
    await expect.poll(() => confirmQuitCalls).toBe(1);
    expect(pageErrors).toEqual([]);
  });
});
