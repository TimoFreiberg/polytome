import { test, expect } from "@playwright/test";

function makeSession(
  sessionKey: string,
  title: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    session_key: sessionKey,
    session_id: sessionKey.split(":").pop() ?? sessionKey,
    host_id: sessionKey.startsWith("ssh:") ? "ssh:mini" : "local",
    remote_host_label: sessionKey.startsWith("ssh:") ? "mini" : null,
    title,
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function makeHost(hostId: string, label: string) {
  return {
    host_id: hostId,
    label,
    is_local: hostId === "local",
    ssh_target: hostId === "local" ? null : label,
    connection_state: "connected",
    last_error: null,
  };
}

test.describe("R19 live preferences & bootstrap init regressions", () => {
  test("overlapping savePrefs preserves last successful value when a later write fails, and pinnedProjects derives cleanly from preferences", async ({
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
                  client_store: {
                    prompt_drafts: {},
                    interview_drafts: {},
                    view_strips: {},
                    workbench_tabs: {},
                    preferences: {
                      theme_id: "dark",
                      font_size_px: 13,
                      pinned_projects: ["/repo/initial"],
                      keymap_overrides: {},
                      ssh_hosts: [],
                    },
                  },
                },
              };
            }
            if (req.type === "save_preferences") {
              const patch = (req.preferences ?? {}) as Record<string, unknown>;
              return new Promise((resolve) => {
                deferredPrefSaves.push({
                  patch,
                  resolve: () => resolve({ ok: true, data: { saved: true } }),
                  reject: (msg) =>
                    resolve({
                      ok: false,
                      error: { code: "io_error", message: msg },
                    }),
                });
              });
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      const waitForSaves = async (count: number) => {
        while (deferredPrefSaves.length < count) {
          await new Promise((r) => setTimeout(r, 5));
        }
      };

      try {
        const livePath = "/src/live.ts";
        const { live } = (await import(/* @vite-ignore */ livePath)) as typeof import("../src/live");
        const client = await live();

        // --- Case 1: Save A succeeds while Save B is pending; Save B later fails ---
        // Initial font_size_px is 13.
        const saveA = client.savePrefs({ font_size_px: 15 });
        await waitForSaves(1);
        const saveB = client.savePrefs({ font_size_px: 18 });
        await waitForSaves(2);
        const optimisticDuringAB = client.preferences?.().font_size_px;

        // Save A succeeds while B is still pending -> stays 18 optimistically, but committed becomes 15.
        deferredPrefSaves[0]!.resolve();
        await saveA;
        const afterASucceeded = client.preferences?.().font_size_px;

        // Save B fails -> must settle at A's persisted value (15), NOT pre-A value (13)!
        deferredPrefSaves[1]!.reject("write failed");
        let saveBError: string | null = null;
        try {
          await saveB;
        } catch (err) {
          saveBError = String(err);
        }
        const afterBFailed = client.preferences?.().font_size_px;

        // --- Case 2: 3 overlapping saves (v1, v2, v3): v3 fails while v2 still pending -> settles at v2, then v2 succeeds ---
        const save1 = client.savePrefs({ theme_id: "t1" });
        await waitForSaves(3);
        const save2 = client.savePrefs({ theme_id: "t2" });
        await waitForSaves(4);
        const save3 = client.savePrefs({ theme_id: "t3" });
        await waitForSaves(5);

        deferredPrefSaves[4]!.reject("t3 failed");
        await save3.catch(() => {});
        const themeAfter3FailedWhile2Pending = client.preferences?.().theme_id;

        deferredPrefSaves[2]!.reject("t1 failed");
        await save1.catch(() => {});
        const themeAfter1FailedWhile2Pending = client.preferences?.().theme_id;

        deferredPrefSaves[3]!.resolve();
        await save2;
        const themeAfter2Succeeded = client.preferences?.().theme_id;

        // --- Case 3: Overlapping setPinnedProjects — newer succeeds before older fails ---
        const pinA = client.setPinnedProjects!(["/repo/initial", "/repo/a"]);
        await waitForSaves(6);
        const pinB = client.setPinnedProjects!([
          "/repo/initial",
          "/repo/a",
          "/repo/b",
        ]);
        await waitForSaves(7);

        // Newer pinB succeeds first
        deferredPrefSaves[6]!.resolve();
        await pinB;

        // Older pinA fails second -> must NOT restore stale pins!
        deferredPrefSaves[5]!.reject("stale pinA error");
        let pinAError: string | null = null;
        try {
          await pinA;
        } catch (err) {
          pinAError = String(err);
        }
        const pinsAfterNewerSucceededOlderFailed = [
          ...client.pinnedProjects!(),
        ];
        const prefPinsAfterNewerSucceededOlderFailed = [
          ...(client.preferences?.().pinned_projects ?? []),
        ];

        // --- Case 4: Overlapping setPinnedProjects — older succeeds while newer pending, then newer fails ---
        const pinC = client.setPinnedProjects!(["/repo/c"]);
        await waitForSaves(8);
        const pinD = client.setPinnedProjects!(["/repo/c", "/repo/d"]);
        await waitForSaves(9);

        deferredPrefSaves[7]!.resolve();
        await pinC;
        deferredPrefSaves[8]!.reject("pinD failed");
        await pinD.catch(() => {});

        const pinsAfterCSucceededDFailed = [...client.pinnedProjects!()];
        const prefPinsAfterCSucceededDFailed = [
          ...(client.preferences?.().pinned_projects ?? []),
        ];

        return {
          optimisticDuringAB,
          afterASucceeded,
          saveBError,
          afterBFailed,
          themeAfter3FailedWhile2Pending,
          themeAfter1FailedWhile2Pending,
          themeAfter2Succeeded,
          pinAError,
          pinsAfterNewerSucceededOlderFailed,
          prefPinsAfterNewerSucceededOlderFailed,
          pinsAfterCSucceededDFailed,
          prefPinsAfterCSucceededDFailed,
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
    expect(result.optimisticDuringAB).toBe(18);
    expect(result.afterASucceeded).toBe(18);
    expect(result.saveBError).toContain("write failed");
    expect(result.afterBFailed).toBe(15);

    expect(result.themeAfter3FailedWhile2Pending).toBe("t2");
    expect(result.themeAfter1FailedWhile2Pending).toBe("t2");
    expect(result.themeAfter2Succeeded).toBe("t2");

    expect(result.pinAError).toContain("stale pinA error");
    expect(result.pinsAfterNewerSucceededOlderFailed).toEqual([
      "/repo/initial",
      "/repo/a",
      "/repo/b",
    ]);
    expect(result.prefPinsAfterNewerSucceededOlderFailed).toEqual([
      "/repo/initial",
      "/repo/a",
      "/repo/b",
    ]);

    expect(result.pinsAfterCSucceededDFailed).toEqual(["/repo/c"]);
    expect(result.prefPinsAfterCSucceededDFailed).toEqual(["/repo/c"]);
  });

  test("bridge_lagged during initial bootstrap does not throw TDZ ReferenceError and initial bootstrap does not overwrite newer recovery bootstrap", async ({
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

    const staleSession = makeSession("local:stale", "Stale Init Session");
    const freshSession = makeSession("local:fresh", "Fresh Recovery Session");
    const staleHost = makeHost("ssh:stale", "stale");
    const freshHost = makeHost("ssh:fresh", "fresh");

    const result = await page.evaluate(
      async ({ staleSession, freshSession, staleHost, freshHost }) => {
        const unhandledRejections: string[] = [];
        const onUnhandled = (ev: PromiseRejectionEvent) => {
          unhandledRejections.push(String(ev.reason));
        };
        window.addEventListener("unhandledrejection", onUnhandled);

        type ListenerFn = (ev: { payload: unknown }) => void;
        const listeners = new Map<number, ListenerFn>();
        let nextListenerId = 1;

        const deferredBoots: Array<{
          resolve: (data: unknown) => void;
        }> = [];

        const emitBridgeEvent = (payload: unknown) => {
          for (const fn of [...listeners.values()]) {
            fn({ payload });
          }
        };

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
                return new Promise((resolve) => {
                  deferredBoots.push({
                    resolve: (data) => resolve({ ok: true, data }),
                  });
                });
              }
              return { ok: true, data: { applied: true } };
            }
            return null;
          },
        };

        const waitForBoots = async (count: number) => {
          while (deferredBoots.length < count) {
            await new Promise((r) => setTimeout(r, 5));
          }
        };

        try {
          const livePath = "/src/live.ts";
          const { live } = (await import(/* @vite-ignore */ livePath)) as typeof import("../src/live");

          // --- Sub-scenario 1: Recovery bootstrap resolves BEFORE initial bootstrap ---
          const livePromise1 = live();
          await waitForBoots(1);

          // Emit bridge_lagged while initial get_bootstrap #1 is still in flight!
          // Before the fix, this threw a TDZ ReferenceError on `generation` and started
          // recovery bootstrap #2 whose results were later overwritten by stale #1.
          emitBridgeEvent({ type: "bridge_lagged" });
          await waitForBoots(2);

          // Resolve recovery bootstrap #2 FIRST with newer data.
          deferredBoots[1]!.resolve({
            sessions: [freshSession],
            archived_recent: [],
            slash_commands: [],
            hosts: [freshHost],
            config_watcher_status: {
              active: true,
              config_path: "/fresh/config.toml",
              error: null,
            },
          });
          // Let recovery bootstrap #2 settle microtasks.
          await new Promise((r) => setTimeout(r, 20));

          // Now resolve stale initial bootstrap #1 AFTER recovery bootstrap #2.
          deferredBoots[0]!.resolve({
            sessions: [staleSession],
            archived_recent: [],
            slash_commands: [],
            hosts: [staleHost],
            config_watcher_status: {
              active: false,
              config_path: "/stale/config.toml",
              error: "stale error",
            },
          });

          const client1 = await livePromise1;
          const sessions1 = client1.sessions().map((s) => s.id);
          const hosts1 = (client1.hosts?.() ?? []).map((h) => h.host_id);
          const watcher1 = client1.configWatcherStatus?.() ?? null;

          // --- Sub-scenario 2: Initial bootstrap resolves BEFORE recovery bootstrap ---
          const livePromise2 = live();
          await waitForBoots(3);
          emitBridgeEvent({ type: "bridge_lagged" });
          await waitForBoots(4);

          // Resolve initial bootstrap #3 FIRST.
          deferredBoots[2]!.resolve({
            sessions: [staleSession],
            archived_recent: [],
            slash_commands: [],
            hosts: [staleHost],
            config_watcher_status: {
              active: false,
              config_path: "/stale/config.toml",
              error: "stale error",
            },
          });
          const client2 = await livePromise2;

          // Resolve recovery bootstrap #4 SECOND -> must supersede initial bootstrap #3!
          deferredBoots[3]!.resolve({
            sessions: [freshSession],
            archived_recent: [],
            slash_commands: [],
            hosts: [freshHost],
            config_watcher_status: {
              active: true,
              config_path: "/fresh/config.toml",
              error: null,
            },
          });
          await new Promise((r) => setTimeout(r, 20));

          const sessions2 = client2.sessions().map((s) => s.id);
          const hosts2 = (client2.hosts?.() ?? []).map((h) => h.host_id);
          const watcher2 = client2.configWatcherStatus?.() ?? null;

          return {
            unhandledRejections,
            sessions1,
            hosts1,
            watcher1,
            sessions2,
            hosts2,
            watcher2,
          };
        } finally {
          window.removeEventListener("unhandledrejection", onUnhandled);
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
      },
      { staleSession, freshSession, staleHost, freshHost },
    );

    expect(pageErrors).toEqual([]);
    expect(result.unhandledRejections).toEqual([]);

    expect(result.sessions1).toEqual(["local:fresh"]);
    expect(result.hosts1).toEqual(["ssh:fresh"]);
    expect(result.watcher1).toEqual({
      active: true,
      config_path: "/fresh/config.toml",
      error: null,
    });

    expect(result.sessions2).toEqual(["local:fresh"]);
    expect(result.hosts2).toEqual(["ssh:fresh"]);
    expect(result.watcher2).toEqual({
      active: true,
      config_path: "/fresh/config.toml",
      error: null,
    });
  });
});
