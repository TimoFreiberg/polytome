import { test, expect } from "@playwright/test";

function makeSessionSummary(overrides: Record<string, unknown> = {}) {
  return {
    session_key: "local:s1",
    session_id: "s1",
    host_id: "local",
    remote_host_label: null,
    title: "I3 test session",
    project_name: "polytoken-gui",
    project_path: "/tmp/polytoken-gui",
    lifecycle: "live",
    starred: false,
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
    ...overrides,
  };
}

function makeSessionView(sessionKey = "local:s1", cwd = "/tmp/polytoken-gui") {
  return {
    session_key: sessionKey,
    daemon_epoch: "ep-1",
    cursor: "1",
    header: {
      title: "I3 test session",
      title_is_manual: false,
      starred: false,
      project_cwd: cwd,
      cwd,
      active_facet: "default",
      active_model: "gpt-test",
      model_options: {},
      permission_monitor: "standard",
      notification_autodrain: false,
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [{ name: "default" }],
      models: [{ locator: "gpt-test" }],
      model_groups: [],
      skills: [],
      subagents: [],
      plugins: [],
      mcp_servers: [],
    },
    transcript: [],
    interrogatives: [],
    queued_inputs: [],
    fyi_updates: [],
    attached: {
      jobs: [],
      artifacts: [],
      surfaces: [],
      todos: [],
      active_plan: null,
    },
    has_older_history: false,
    oldest_history_token: null,
  };
}

function makeBootstrap(opts: {
  hosts?: unknown[];
  sessions?: unknown[];
  preferences?: Record<string, unknown>;
} = {}) {
  return {
    app_mode: "headless_dev",
    polytoken_binary_version: "0.10.4",
    hosts: opts.hosts ?? [
      {
        host_id: "local",
        label: "Local",
        is_local: true,
        connection_state: "connected",
      },
    ],
    sessions: opts.sessions ?? [makeSessionSummary()],
    archived_recent: [],
    themes: [],
    slash_commands: [],
    tui_actions: [],
    tools: [],
    client_store: {
      prompt_drafts: {},
      interview_drafts: {},
      view_strips: {},
      workbench_tabs: {},
      preferences: {
        keymap_overrides: {},
        ssh_hosts: [],
        ...(opts.preferences ?? {}),
      },
    },
  };
}

test.describe("Slice I3: External Open-In & Resilient WS Auto-Reconnect", () => {
  test("I3-#6: FileViewer, FileTree context menu, and oversized diff issue open_in_editor/open_in_terminal RPCs", async ({
    page: p,
  }) => {
    const rpcCalls: Array<Record<string, unknown>> = [];

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        rpcCalls.push(req);
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, raw?: unknown) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, raw } },
            }),
          );

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "fs_list") {
          return reply({
            rel_path: req.rel_path ?? "",
            entries:
              req.rel_path === ""
                ? [
                    {
                      name: "main.rs",
                      rel_path: "main.rs",
                      kind: "file",
                      size: 64,
                    },
                  ]
                : [],
          });
        }
        if (req.type === "fs_read") {
          return reply({
            rel_path: req.rel_path,
            content: "fn a() {}\nfn b() {}\nfn target_line() {}\nfn d() {}\n",
            sha256: "abc123",
            size: 48,
            truncated: false,
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
        }
        if (req.type === "get_vcs_diff") {
          return fail("diff_too_large", "Diff too large", {
            bytes: 12 * 1024 * 1024,
            limit_bytes: 5 * 1024 * 1024,
          });
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    // Open Files pane from strip/attachments
    await p.getByRole("button", { name: "Files", exact: true }).click();
    const row = p.locator('[data-tree-path="main.rs"]');
    await expect(row).toBeVisible();

    // FileTree context menu -> Open in terminal
    await row.click({ button: "right" });
    const ctxMenu = p.locator("[data-ft-context-menu]");
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator("[data-ft-open-in-editor]")).toBeVisible();
    await expect(ctxMenu.locator("[data-ft-copy-path]")).toBeVisible();
    await expect(ctxMenu.locator("[data-ft-reveal-finder]")).toBeVisible();
    await ctxMenu.locator("[data-ft-open-in-terminal]").click();
    await expect(ctxMenu).toBeHidden();

    await expect
      .poll(() =>
        rpcCalls.find((c) => c.type === "open_in_terminal"),
      )
      .toEqual({
        type: "open_in_terminal",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: "main.rs",
      });

    // Click file row to open FileViewer, open Go-to-Line popover via Control+g, jump to line 3, copy path, and Open in editor
    await row.click();
    await expect(p.locator('[data-file-viewer][data-file-path="main.rs"]')).toBeVisible();
    await p.keyboard.press("Control+g");
    await expect(p.locator("[data-file-goto-input]")).toBeVisible();
    await p.locator("[data-file-goto-input]").fill("3");
    await p.locator("[data-file-goto-input]").press("Enter");

    await p.locator("[data-copy-file-path]").click();
    await p.locator("[data-open-in-editor]").first().click();

    await expect
      .poll(() =>
        rpcCalls.find(
          (c) => c.type === "open_in_editor" && c.rel_path === "main.rs",
        ),
      )
      .toEqual({
        type: "open_in_editor",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: "main.rs",
        line: 3,
      });

    // Open Diff pane -> oversized diff state -> Open in editor + Copy path
    await p.evaluate(() => {
      const copied: string[] = [];
      (window as unknown as { __i3Copied?: string[] }).__i3Copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });
    await p.keyboard.press("Meta+Alt+KeyB");
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();
    const copyPathBtn = p.locator("[data-diff-copy-path]");
    await expect(copyPathBtn).toBeVisible();
    await expect(copyPathBtn).toBeEnabled();
    await copyPathBtn.click();
    await expect
      .poll(() =>
        p.evaluate(
          () => (window as unknown as { __i3Copied?: string[] }).__i3Copied ?? [],
        ),
      )
      .toContain("/tmp/polytoken-gui");

    await p.locator("[data-diff-open-in-editor]").click();

    await expect
      .poll(() =>
        rpcCalls.find(
          (c) => c.type === "open_in_editor" && c.rel_path === "",
        ),
      )
      .toEqual({
        type: "open_in_editor",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: "",
      });
  });

  test("I3-#6: SSH oversized diff disables Open in editor/terminal but keeps Copy path enabled", async ({
    page: p,
  }) => {
    await p.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __i3Copied?: string[] }).__i3Copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, raw?: unknown) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, raw } },
            }),
          );

        if (req.type === "get_bootstrap") {
          return reply(
            makeBootstrap({
              hosts: [
                {
                  host_id: "local",
                  label: "Local",
                  is_local: true,
                  connection_state: "connected",
                },
                {
                  host_id: "ssh:mac-mini",
                  label: "Mac Mini",
                  is_local: false,
                  ssh_target: "mac-mini",
                  connection_state: "connected",
                },
              ],
              sessions: [
                makeSessionSummary({
                  session_key: "ssh:mac-mini:r1",
                  session_id: "r1",
                  host_id: "ssh:mac-mini",
                  remote_host_label: "mac-mini",
                  project_path: "/remote/repo",
                }),
              ],
            }),
          );
        }
        if (req.type === "subscribe_session") {
          return reply(makeSessionView(req.session_key, "/remote/repo"));
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "get_vcs_diff") {
          return fail("diff_too_large", "Diff too large", {
            bytes: 12 * 1024 * 1024,
            limit_bytes: 5 * 1024 * 1024,
          });
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').click();
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();
    await expect(p.locator("[data-diff-open-in-editor]")).toBeDisabled();
    await expect(p.locator("[data-diff-open-in-terminal]")).toBeDisabled();
    const copyPathBtn = p.locator("[data-diff-copy-path]");
    await expect(copyPathBtn).toBeVisible();
    await expect(copyPathBtn).toBeEnabled();
    await copyPathBtn.click();
    await expect
      .poll(() =>
        p.evaluate(
          () => (window as unknown as { __i3Copied?: string[] }).__i3Copied ?? [],
        ),
      )
      .toContain("/remote/repo");
  });

  test("I3-#12: disposing or replacing bridge connection removes listeners, stops reconnect loops, and prevents duplicate subscribers", async ({
    page: p,
  }) => {
    let connCount = 0;
    const sockets: Array<{ close: () => void; send: (data: string) => void }> =
      [];
    const streamSubsByConn: Array<string[]> = [];

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      const idx = connCount++;
      sockets.push(ws);
      streamSubsByConn.push([]);

      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (msg.stream_sub) {
          streamSubsByConn[idx].push(msg.stream_sub.stream);
          return;
        }
        if (!msg.req) return;
        const { req, id } = msg;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();
    expect(connCount).toBe(1);

    // Subscribe on conn #1, then explicitly dispose conn #1 and dispatch online/visibilitychange events.
    await p.evaluate(() => {
      const api = (
        window as unknown as {
          __ptHeadlessStreamTest?: {
            subscribeStream: (
              stream: string,
              onFrame: (f: unknown) => void,
            ) => void;
            dispose: () => void;
          };
        }
      ).__ptHeadlessStreamTest!;
      api.subscribeStream("term:stale-sub", () => {});
      api.dispose();
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // Wait briefly to confirm no reconnect loop or listener-driven reconnect fired after dispose().
    await p.waitForTimeout(800);
    expect(connCount).toBe(1);

    // Now establish a replacement connection via connect(), subscribe once, drop it once, and verify
    // only the new subscriber is re-subscribed (zero stale/duplicate subscribers from conn #1).
    await p.evaluate(async () => {
      const api = (
        window as unknown as {
          __ptHeadlessStreamTest?: {
            connect: (
              receive: (e: unknown) => void,
              failure: (s: string) => void,
            ) => Promise<{ dispose: () => void }>;
            subscribeStream: (
              stream: string,
              onFrame: (f: unknown) => void,
            ) => void;
          };
        }
      ).__ptHeadlessStreamTest!;
      await api.connect(
        () => {},
        () => {},
      );
      api.subscribeStream("term:fresh-sub", () => {});
    });

    expect(connCount).toBe(2);
    expect(streamSubsByConn[1]).toEqual(["term:fresh-sub"]);

    // Drop conn #2 -> reconnects as conn #3 with ONLY "term:fresh-sub" (no duplicate, no "term:stale-sub").
    sockets[1].close();
    await expect.poll(() => connCount).toBe(3);
    await expect.poll(() => streamSubsByConn[2]).toEqual(["term:fresh-sub"]);
  });

  test("I3-#12: WS bridge drop shows inline banner, auto-reconnects, re-subscribes streams, and preserves draft without reload", async ({
    page: p,
  }) => {
    let connCount = 0;
    let firstWs: { close: () => void } | null = null;
    const secondConnReqs: string[] = [];
    const secondConnStreams: string[] = [];

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      connCount += 1;
      const myConn = connCount;
      if (myConn === 1) firstWs = ws;

      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (msg.stream_sub) {
          if (myConn >= 2) secondConnStreams.push(msg.stream_sub.stream);
          return;
        }
        if (!msg.req) return;
        const { req, id } = msg;
        if (myConn >= 2) secondConnReqs.push(req.type);
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    // Mark window to assert no full page reload occurs across WS drop/reconnect
    await p.evaluate(() => {
      (window as unknown as { __i3NoReloadMarker?: string }).__i3NoReloadMarker =
        "alive";
      (
        window as unknown as {
          __ptHeadlessStreamTest?: {
            subscribeStream: (stream: string, onFrame: (f: unknown) => void) => void;
          };
        }
      ).__ptHeadlessStreamTest?.subscribeStream("term:i3-test", () => {});
    });

    // Type a draft into the composer
    const composer = p.locator("[data-composer]");
    await composer.click();
    await p.keyboard.type("Keep this draft across reconnect");
    await expect(composer).toContainText("Keep this draft across reconnect");

    // Drop the initial WS connection from the server side
    expect(firstWs).not.toBeNull();
    firstWs!.close();

    // Inline connection banner should appear above composer
    const banner = p.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Connection lost · Reconnecting");

    // Automatic reconnect should establish conn #2, re-subscribe active stream, re-hydrate bootstrap + session, and clear banner
    await expect(banner).toBeHidden({ timeout: 5000 });
    expect(connCount).toBeGreaterThanOrEqual(2);
    expect(secondConnStreams).toContain("term:i3-test");
    expect(secondConnReqs).toContain("get_bootstrap");
    expect(secondConnReqs).toContain("subscribe_session");

    // Verify no page reload occurred and composer draft is preserved
    const marker = await p.evaluate(
      () =>
        (window as unknown as { __i3NoReloadMarker?: string }).__i3NoReloadMarker,
    );
    expect(marker).toBe("alive");
    await expect(composer).toContainText("Keep this draft across reconnect");
  });

  test("I3-#12: reconnecting SSH host renders inline composer banner with working Reconnect button", async ({
    page: p,
  }) => {
    let hostState: "reconnecting" | "connected" = "reconnecting";
    let bootstrapCalls = 0;

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          bootstrapCalls += 1;
          return reply(
            makeBootstrap({
              hosts: [
                {
                  host_id: "local",
                  label: "Local",
                  is_local: true,
                  connection_state: "connected",
                },
                {
                  host_id: "ssh:mac-mini",
                  label: "Mac Mini",
                  is_local: false,
                  ssh_target: "mac-mini",
                  connection_state: hostState,
                },
              ],
              sessions: [
                makeSessionSummary({
                  session_key: "ssh:mac-mini:r1",
                  session_id: "r1",
                  host_id: "ssh:mac-mini",
                  remote_host_label: "mac-mini",
                  project_path: "/remote/repo",
                }),
              ],
            }),
          );
        }
        if (req.type === "subscribe_session") {
          return reply(makeSessionView(req.session_key, "/remote/repo"));
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/");
    const banner = p.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Reconnecting to Mac Mini");

    const reconnectBtn = banner.locator("[data-connection-reconnect]");
    await expect(reconnectBtn).toBeVisible();

    // Flip mocked host state to connected and click Reconnect
    hostState = "connected";
    const before = bootstrapCalls;
    await reconnectBtn.click();

    await expect.poll(() => bootstrapCalls).toBeGreaterThan(before);
    await expect(banner).toBeHidden();
  });

  for (const vp of [
    { width: 1340, height: 870 },
    { width: 760, height: 520 },
  ]) {
    test(`I3-#6: FileTree context menu is fixed-position, near clicked row, and clamped to viewport (${vp.width}x${vp.height})`, async ({
      page: p,
    }) => {
      await p.setViewportSize(vp);

      await p.routeWebSocket("**/api/bridge*", (ws) => {
        ws.onMessage((m) => {
          const msg = JSON.parse(String(m));
          if (!msg.req) return;
          const { req, id } = msg;
          const reply = (data: unknown = { applied: true }) =>
            ws.send(JSON.stringify({ id, res: { ok: true, data } }));

          if (req.type === "get_bootstrap") return reply(makeBootstrap());
          if (req.type === "subscribe_session")
            return reply(makeSessionView(req.session_key));
          if (req.type === "session_evidence") return reply({ entries: [] });
          if (req.type === "fs_list") {
            return reply({
              rel_path: req.rel_path ?? "",
              entries:
                req.rel_path === ""
                  ? [
                      {
                        name: "main.rs",
                        rel_path: "main.rs",
                        kind: "file",
                        size: 64,
                      },
                    ]
                  : [],
            });
          }
          if (req.type === "fs_watch_start") {
            return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
          }
          return reply();
        });
      });

      await p.goto("/");
      await expect(p.locator("[data-composer]")).toBeVisible();

      await p.getByRole("button", { name: "Files", exact: true }).click();
      const row = p.locator('[data-tree-path="main.rs"]');
      await expect(row).toBeVisible();

      const rowBox = await row.boundingBox();
      expect(rowBox).not.toBeNull();

      await row.click({ button: "right" });
      const ctxMenu = p.locator("[data-ft-context-menu]");
      await expect(ctxMenu).toBeVisible();

      const position = await ctxMenu.evaluate(
        (el) => getComputedStyle(el).position,
      );
      expect(position).toBe("fixed");

      const menuBox = await ctxMenu.boundingBox();
      expect(menuBox).not.toBeNull();
      expect(Math.abs(menuBox!.y - rowBox!.y)).toBeLessThan(120);
      expect(menuBox!.x).toBeGreaterThanOrEqual(0);
      expect(menuBox!.y).toBeGreaterThanOrEqual(0);
      expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(vp.width);
      expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(vp.height);
    });

    test(`I3-#6: FileTree context menu stays unclipped at bottom edge with 24px font size (${vp.width}x${vp.height})`, async ({
      page: p,
    }) => {
      await p.setViewportSize(vp);

      const entries = Array.from({ length: 40 }, (_, i) => {
        const name = `file-${String(i + 1).padStart(2, "0")}.rs`;
        return { name, rel_path: name, kind: "file", size: 64 };
      });

      await p.routeWebSocket("**/api/bridge*", (ws) => {
        ws.onMessage((m) => {
          const msg = JSON.parse(String(m));
          if (!msg.req) return;
          const { req, id } = msg;
          const reply = (data: unknown = { applied: true }) =>
            ws.send(JSON.stringify({ id, res: { ok: true, data } }));

          if (req.type === "get_bootstrap") {
            return reply(makeBootstrap({ preferences: { font_size_px: 24 } }));
          }
          if (req.type === "subscribe_session")
            return reply(makeSessionView(req.session_key));
          if (req.type === "session_evidence") return reply({ entries: [] });
          if (req.type === "fs_list") {
            return reply({
              rel_path: req.rel_path ?? "",
              entries: req.rel_path === "" ? entries : [],
            });
          }
          if (req.type === "fs_watch_start") {
            return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
          }
          return reply();
        });
      });

      await p.goto("/");
      await expect(p.locator("[data-composer]")).toBeVisible();

      await p.getByRole("button", { name: "Files", exact: true }).click();
      const lastRow = p.locator('[data-tree-path="file-40.rs"]');
      await lastRow.scrollIntoViewIfNeeded();
      await expect(lastRow).toBeVisible();

      await lastRow.click({ button: "right" });
      const ctxMenu = p.locator("[data-ft-context-menu]");
      await expect(ctxMenu).toBeVisible();

      const menuBox = await ctxMenu.boundingBox();
      expect(menuBox).not.toBeNull();
      expect(menuBox!.x).toBeGreaterThanOrEqual(0);
      expect(menuBox!.y).toBeGreaterThanOrEqual(0);
      expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(vp.width);
      expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(vp.height);

      const items = ctxMenu.locator('[role="menuitem"]');
      const count = await items.count();
      expect(count).toBeGreaterThanOrEqual(4);
      for (let i = 0; i < count; i += 1) {
        const itemBox = await items.nth(i).boundingBox();
        expect(itemBox).not.toBeNull();
        expect(itemBox!.x).toBeGreaterThanOrEqual(0);
        expect(itemBox!.y).toBeGreaterThanOrEqual(0);
        expect(itemBox!.x + itemBox!.width).toBeLessThanOrEqual(vp.width);
        expect(itemBox!.y + itemBox!.height).toBeLessThanOrEqual(vp.height);
      }

      const revealBox = await ctxMenu
        .locator("[data-ft-reveal-finder]")
        .boundingBox();
      expect(revealBox).not.toBeNull();
      expect(revealBox!.y + revealBox!.height).toBeLessThanOrEqual(vp.height);
    });
  }

  test("I3-#6: oversized diff actions target selected named JJ workspace", async ({
    page: p,
  }) => {
    const rpcCalls: Array<Record<string, unknown>> = [];

    await p.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __i3Copied?: string[] }).__i3Copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        rpcCalls.push(req);
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, raw?: unknown) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, raw } },
            }),
          );

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "fs_list" && req.rel_path === ".workspaces") {
          return reply({
            rel_path: ".workspaces",
            entries: [
              {
                name: "feature-ws",
                rel_path: ".workspaces/feature-ws",
                kind: "dir",
                size: 0,
              },
            ],
          });
        }
        if (req.type === "get_vcs_diff") {
          return fail("diff_too_large", "Diff too large", {
            bytes: 12 * 1024 * 1024,
            limit_bytes: 5 * 1024 * 1024,
          });
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').click();
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();

    const wsSelect = p.locator("[data-diff-workspace]");
    await expect(wsSelect).toBeVisible();
    await wsSelect.selectOption("feature-ws");
    await expect(
      p.locator('[data-diff-viewer][data-diff-loaded-workspace="feature-ws"]'),
    ).toBeVisible();
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();

    await p.locator("[data-diff-copy-path]").click();
    await expect
      .poll(() =>
        p.evaluate(
          () => (window as unknown as { __i3Copied?: string[] }).__i3Copied ?? [],
        ),
      )
      .toContain("/tmp/polytoken-gui/.workspaces/feature-ws");

    await p.locator("[data-diff-open-in-editor]").click();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "open_in_editor"))
      .toEqual({
        type: "open_in_editor",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: ".workspaces/feature-ws",
      });

    await p.locator("[data-diff-open-in-terminal]").click();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "open_in_terminal"))
      .toEqual({
        type: "open_in_terminal",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: ".workspaces/feature-ws",
      });
  });

  test("I3-#6: FileTree surfaces actionable error when open_in_editor or open_in_terminal RPC is rejected", async ({
    page: p,
  }) => {
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, raw?: unknown) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, raw } },
            }),
          );

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "fs_list") {
          return reply({
            rel_path: req.rel_path ?? "",
            entries:
              req.rel_path === ""
                ? [
                    {
                      name: "main.rs",
                      rel_path: "main.rs",
                      kind: "file",
                      size: 64,
                    },
                  ]
                : [],
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
        }
        if (req.type === "open_in_editor") {
          return fail(
            "editor_not_found",
            "No supported editor found (set $EDITOR)",
          );
        }
        if (req.type === "open_in_terminal") {
          return fail(
            "terminal_unavailable",
            "Terminal application not available",
          );
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    await p.getByRole("button", { name: "Files", exact: true }).click();
    const row = p.locator('[data-tree-path="main.rs"]');
    await expect(row).toBeVisible();

    await row.click({ button: "right" });
    await p.locator("[data-ft-open-in-editor]").click();

    const errorBanner = p.locator("[data-ft-action-error]");
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText("Couldn't open in editor");
    await expect(errorBanner).toContainText(
      "No supported editor found (set $EDITOR)",
    );

    await row.click({ button: "right" });
    await p.locator("[data-ft-open-in-terminal]").click();

    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toContainText("Couldn't open in terminal");
    await expect(errorBanner).toContainText(
      "Terminal application not available",
    );

    await p.locator("[data-ft-action-error-dismiss]").click();
    await expect(errorBanner).toBeHidden();
  });

  test("I3-#12: Tauri connection dispose unsubscribes both resolved and pending stream subscriptions", async ({
    page: p,
  }) => {
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    const result = await p.evaluate(async () => {
      const api = (
        window as unknown as {
          __ptHeadlessStreamTest?: {
            connect: (
              receive: (e: unknown) => void,
              failure: (s: string) => void,
            ) => Promise<{ dispose: () => void }>;
            subscribeStream: (
              stream: string,
              onFrame: (f: unknown) => void,
            ) => { unsubscribe: () => void; ready?: Promise<void> };
          };
        }
      ).__ptHeadlessStreamTest!;

      const unsubscribedIds: number[] = [];
      let nextCbId = 1;
      let resolvePendingSub!: (id: number) => void;
      const pendingSubPromise = new Promise<number>((resolve) => {
        resolvePendingSub = resolve;
      });

      const win = window as unknown as Record<string, unknown>;
      const prevInternals = win.__TAURI_INTERNALS__;
      const prevEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;
      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: () => {},
      };
      win.__TAURI_INTERNALS__ = {
        transformCallback: () => nextCbId++,
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === "plugin:event|listen") return 1;
          if (cmd === "plugin:event|unlisten") return null;
          if (cmd === "pt_stream_subscribe") {
            if (args?.stream === "term:resolved") return 101;
            if (args?.stream === "term:pending") return await pendingSubPromise;
          }
          if (cmd === "pt_stream_unsubscribe") {
            unsubscribedIds.push(Number(args?.subscriptionId));
            return null;
          }
          return null;
        },
      };

      try {
        const conn = await api.connect(
          () => {},
          () => {},
        );
        const subResolved = api.subscribeStream("term:resolved", () => {});
        await subResolved.ready;
        const subPending = api.subscribeStream("term:pending", () => {});

        conn.dispose();
        resolvePendingSub(202);
        await subPending.ready;
        await new Promise((r) => setTimeout(r, 20));
        return unsubscribedIds;
      } finally {
        if (prevInternals === undefined) {
          delete win.__TAURI_INTERNALS__;
        } else {
          win.__TAURI_INTERNALS__ = prevInternals;
        }
        if (prevEventInternals === undefined) {
          delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
        } else {
          win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevEventInternals;
        }
      }
    });

    expect(result).toEqual([101, 202]);
  });

  test("I3-#12: disposing or replacing pending WS connect() before onopen rejects the first connect() promptly", async ({
    page: p,
  }) => {
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    const outcomes = await p.evaluate(async () => {
      const api = (
        window as unknown as {
          __ptHeadlessStreamTest?: {
            connect: (
              receive: (e: unknown) => void,
              failure: (s: string) => void,
            ) => Promise<{ dispose: () => void }>;
            disposeBridge: () => void;
          };
        }
      ).__ptHeadlessStreamTest!;

      const NativeWebSocket = window.WebSocket;
      let created = 0;

      class ControlledWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = ControlledWebSocket.CONNECTING;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(_url: string | URL) {
          created += 1;
          // Sockets 1 and 2 stay CONNECTING indefinitely; socket 3 opens promptly.
          if (created === 3) {
            setTimeout(() => {
              if (this.readyState === ControlledWebSocket.CONNECTING) {
                this.readyState = ControlledWebSocket.OPEN;
                this.onopen?.();
              }
            }, 10);
          }
        }
        send(_data: string) {}
        close() {
          this.readyState = ControlledWebSocket.CLOSED;
        }
      }

      (window as unknown as { WebSocket: unknown }).WebSocket =
        ControlledWebSocket;

      try {
        // Case 1: explicit disposeBridge() while initial connect() is still CONNECTING
        const firstAttempt = api.connect(
          () => {},
          () => {},
        );
        api.disposeBridge();
        const firstError = await firstAttempt.then(
          () => null,
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        );

        // Case 2: replacing a pending connect() with a second connect() rejects the superseded one promptly
        const replacedAttempt = api.connect(
          () => {},
          () => {},
        );
        const replacementAttempt = api.connect(
          () => {},
          () => {},
        );
        const replacedError = await replacedAttempt.then(
          () => null,
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        );
        const replacementConn = await replacementAttempt;
        replacementConn.dispose();

        return { firstError, replacedError };
      } finally {
        window.WebSocket = NativeWebSocket;
      }
    });

    expect(outcomes.firstError).toContain("Bridge connection disposed");
    expect(outcomes.replacedError).toContain("Bridge connection disposed");
  });

  test("I3-#6: switching from filtered root diff to named JJ workspace clears filter and targets workspace", async ({
    page: p,
  }) => {
    const rpcCalls: Array<Record<string, unknown>> = [];

    await p.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __i3Copied?: string[] }).__i3Copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        rpcCalls.push(req);
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, raw?: unknown) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, raw } },
            }),
          );

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") {
          return reply({
            entries: [
              {
                kind: "edit",
                abs_path: "/tmp/polytoken-gui/src/main.rs",
                call_id: "c1",
              },
            ],
          });
        }
        if (req.type === "fs_list" && req.rel_path === ".workspaces") {
          return reply({
            rel_path: ".workspaces",
            entries: [
              {
                name: "feature-ws",
                rel_path: ".workspaces/feature-ws",
                kind: "dir",
                size: 0,
              },
            ],
          });
        }
        if (req.type === "get_vcs_diff") {
          return fail("diff_too_large", "Diff too large", {
            bytes: 12 * 1024 * 1024,
            limit_bytes: 5 * 1024 * 1024,
          });
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    // Open filtered root diff (filtered to src/main.rs) via Session overview -> Diff
    await p.locator("[data-overview-trigger]").click();
    await expect(p.locator("[data-overview-popover]")).toBeVisible();
    await p.locator("[data-overview-open-diff]").click();

    await expect(p.locator("[data-diff-filter-banner]")).toBeVisible();
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();

    // Switch to named workspace feature-ws -> filter must clear so actions target feature-ws
    const wsSelect = p.locator("[data-diff-workspace]");
    await expect(wsSelect).toBeVisible();
    await wsSelect.selectOption("feature-ws");
    await expect(
      p.locator('[data-diff-viewer][data-diff-loaded-workspace="feature-ws"]'),
    ).toBeVisible();
    await expect(p.locator("[data-diff-filter-banner]")).toBeHidden();
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();

    await p.locator("[data-diff-copy-path]").click();
    await expect
      .poll(() =>
        p.evaluate(
          () => (window as unknown as { __i3Copied?: string[] }).__i3Copied ?? [],
        ),
      )
      .toEqual(["/tmp/polytoken-gui/.workspaces/feature-ws"]);

    await p.locator("[data-diff-open-in-editor]").click();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "open_in_editor"))
      .toEqual({
        type: "open_in_editor",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: ".workspaces/feature-ws",
      });

    await p.locator("[data-diff-open-in-terminal]").click();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "open_in_terminal"))
      .toEqual({
        type: "open_in_terminal",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: ".workspaces/feature-ws",
      });
  });

  test("I3-#6: scrolling overflowing FileTree context menu keeps menu open and bottom action reachable", async ({
    page: p,
  }) => {
    const rpcCalls: Array<Record<string, unknown>> = [];
    await p.setViewportSize({ width: 760, height: 140 });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        rpcCalls.push(req);
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply(makeBootstrap({ preferences: { font_size_px: 24 } }));
        }
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "fs_list") {
          return reply({
            rel_path: req.rel_path ?? "",
            entries:
              req.rel_path === ""
                ? [
                    {
                      name: "main.rs",
                      rel_path: "main.rs",
                      kind: "file",
                      size: 64,
                    },
                  ]
                : [],
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();

    await p.getByRole("button", { name: "Files", exact: true }).click();
    const row = p.locator('[data-tree-path="main.rs"]');
    await expect(row).toBeVisible();

    await row.click({ button: "right" });
    const ctxMenu = p.locator("[data-ft-context-menu]");
    await expect(ctxMenu).toBeVisible();

    const overflow = await ctxMenu.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(overflow.scrollHeight).toBeGreaterThan(overflow.clientHeight);

    // Scroll inside the menu itself and verify the capture-phase listener does NOT dismiss it.
    await ctxMenu.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(ctxMenu).toBeVisible();

    const revealBtn = ctxMenu.locator("[data-ft-reveal-finder]");
    await expect(revealBtn).toBeVisible();
    await revealBtn.click();
    await expect(ctxMenu).toBeHidden();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "reveal_in_finder"))
      .toEqual({
        type: "reveal_in_finder",
        path: "/tmp/polytoken-gui/main.rs",
      });
  });

  test("I3-#6: delayed workspace switch disables oversized-diff actions until loaded", async ({
    page: p,
  }) => {
    const rpcCalls: Array<Record<string, unknown>> = [];
    let releaseWorkspaceDiff: (() => void) | null = null;

    await p.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __i3Copied?: string[] }).__i3Copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const msg = JSON.parse(String(m));
        if (!msg.req) return;
        const { req, id } = msg;
        rpcCalls.push(req);
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, raw?: unknown) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, raw } },
            }),
          );

        if (req.type === "get_bootstrap") return reply(makeBootstrap());
        if (req.type === "subscribe_session")
          return reply(makeSessionView(req.session_key));
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "fs_list" && req.rel_path === ".workspaces") {
          return reply({
            rel_path: ".workspaces",
            entries: [
              {
                name: "feature-ws",
                rel_path: ".workspaces/feature-ws",
                kind: "dir",
                size: 0,
              },
            ],
          });
        }
        if (req.type === "get_vcs_diff") {
          const sendTooLarge = () =>
            fail("diff_too_large", "Diff too large", {
              bytes: 12 * 1024 * 1024,
              limit_bytes: 5 * 1024 * 1024,
            });
          if (req.workspace === "feature-ws") {
            releaseWorkspaceDiff = sendTooLarge;
            return;
          }
          return sendTooLarge();
        }
        return reply();
      });
    });

    await p.goto("/");
    await expect(p.locator("[data-composer]")).toBeVisible();
    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').click();
    await expect(p.locator("[data-diff-too-large]")).toBeVisible();

    const editorBtn = p.locator("[data-diff-open-in-editor]");
    const terminalBtn = p.locator("[data-diff-open-in-terminal]");
    const copyBtn = p.locator("[data-diff-copy-path]");
    await expect(editorBtn).toBeEnabled();
    await expect(terminalBtn).toBeEnabled();
    await expect(copyBtn).toBeEnabled();

    // Switch to feature-ws while its get_vcs_diff response is withheld -> all 3 actions must be disabled.
    const wsSelect = p.locator("[data-diff-workspace]");
    await expect(wsSelect).toBeVisible();
    await wsSelect.selectOption("feature-ws");
    await expect
      .poll(() => releaseWorkspaceDiff !== null)
      .toBe(true);
    await expect(p.locator('[data-diff-viewer][data-diff-loading="true"]')).toBeVisible();
    await expect(p.locator("[data-diff-too-large]")).toContainText("Loading diff…");
    await expect(p.locator("[data-diff-too-large]")).not.toContainText("MiB");
    await expect(editorBtn).toBeDisabled();
    await expect(terminalBtn).toBeDisabled();
    await expect(copyBtn).toBeDisabled();

    // Verify Compare button stays within .diff-rev-form / error-card right alignment at 1340x870.
    await p.setViewportSize({ width: 1340, height: 870 });
    const toolbarAlign = await p.evaluate(() => {
      const form = document.querySelector(".diff-rev-form")?.getBoundingClientRect();
      const card = document.querySelector("[data-diff-too-large]")?.getBoundingClientRect();
      const btn = document
        .querySelector(".diff-custom-group button")
        ?.getBoundingClientRect();
      return form && card && btn
        ? {
            btnRight: btn.right,
            formRight: form.right,
            cardRight: card.right,
          }
        : null;
    });
    expect(toolbarAlign).not.toBeNull();
    expect(toolbarAlign!.btnRight).toBeLessThanOrEqual(toolbarAlign!.formRight + 1);
    expect(toolbarAlign!.btnRight).toBeLessThanOrEqual(toolbarAlign!.cardRight + 1);

    // Even forced clicks while stale must not emit RPCs or write clipboard.
    await editorBtn.click({ force: true });
    await terminalBtn.click({ force: true });
    await copyBtn.click({ force: true });
    await p.waitForTimeout(80);
    expect(
      rpcCalls.filter(
        (c) => c.type === "open_in_editor" || c.type === "open_in_terminal",
      ),
    ).toEqual([]);
    expect(
      await p.evaluate(
        () => (window as unknown as { __i3Copied?: string[] }).__i3Copied ?? [],
      ),
    ).toEqual([]);

    // Release delayed response -> actions re-enable and target .workspaces/feature-ws.
    releaseWorkspaceDiff!();
    await expect(
      p.locator('[data-diff-viewer][data-diff-loaded-workspace="feature-ws"]'),
    ).toBeVisible();
    await expect(editorBtn).toBeEnabled();
    await expect(terminalBtn).toBeEnabled();
    await expect(copyBtn).toBeEnabled();

    await copyBtn.click();
    await expect
      .poll(() =>
        p.evaluate(
          () => (window as unknown as { __i3Copied?: string[] }).__i3Copied ?? [],
        ),
      )
      .toEqual(["/tmp/polytoken-gui/.workspaces/feature-ws"]);

    await editorBtn.click();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "open_in_editor"))
      .toEqual({
        type: "open_in_editor",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: ".workspaces/feature-ws",
      });

    await terminalBtn.click();
    await expect
      .poll(() => rpcCalls.find((c) => c.type === "open_in_terminal"))
      .toEqual({
        type: "open_in_terminal",
        host_id: "local",
        root: "/tmp/polytoken-gui",
        rel_path: ".workspaces/feature-ws",
      });
  });
});
