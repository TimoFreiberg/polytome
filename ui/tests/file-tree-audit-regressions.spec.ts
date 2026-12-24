import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

type FsEntry = { name: string; rel_path: string; kind: "dir" | "file" | "symlink" };

const SESSION = {
  session_key: "local:ft-audit",
  session_id: "ft-audit",
  host_id: "local",
  title: "FileTree Audit Session",
  project_name: "ft-audit",
  project_path: "/repo/ft-audit",
  activity: {},
  archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  warm_cache: { state: "unknown_or_cold" },
  lifecycle: "live",
  last_active_at_ms: 1_700_000_000_000,
};

function makeView() {
  return {
    session_key: SESSION.session_key,
    daemon_epoch: "epoch-1",
    header: {
      title: SESSION.title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
      project_cwd: SESSION.project_path,
      cwd: SESSION.project_path,
    },
    catalog: { models: [], facets: [], mcp_servers: [] },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: "Inspect files" },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 120 },
        final_answer_markdown: "Ready.",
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

async function openFilesPane(page: Page) {
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="files"]').click();
  const filesPane = page.locator("[data-files-pane]");
  await expect(filesPane).toBeVisible();
  return filesPane;
}

test.describe("FileTree audit regressions (UI #7, #8, #11)", () => {
  test("UI #7: closed watch stream shows paused notice with reason, retires watch, and Refresh establishes replacement subscription", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let activeWs: WebSocketRoute | null = null;
    let watchSeq = 0;
    const watchStarts: Array<{ watchId: string; streamName: string; paths: string[] }> = [];
    const watchUpdates: Array<{ watchId: string; paths: string[] }> = [];
    const streamSubs = new Map<string, number>();
    const streamUnsubs: number[] = [];

    const fsEntries = new Map<string, FsEntry[]>([
      [
        "",
        [
          { name: "src", rel_path: "src", kind: "dir" },
          { name: "README.md", rel_path: "README.md", kind: "file" },
        ],
      ],
      ["src", [{ name: "index.ts", rel_path: "src/index.ts", kind: "file" }]],
    ]);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) {
          streamSubs.set(String(parsed.stream_sub.stream), Number(parsed.stream_sub.id));
          return;
        }
        if (parsed.stream_unsub) {
          streamUnsubs.push(Number(parsed.stream_unsub.id));
          return;
        }
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [SESSION],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") return reply(makeView());
        if (req.type === "get_vcs_status") return reply({ files: [] });
        if (req.type === "fs_list") {
          const rel = String(req.rel_path ?? "");
          return reply({ entries: fsEntries.get(rel) ?? [] });
        }
        if (req.type === "fs_watch_start") {
          const n = ++watchSeq;
          const watchId = `watch-${n}`;
          const streamName = `fs-watch-${n}`;
          watchStarts.push({ watchId, streamName, paths: Array.isArray(req.paths) ? req.paths : [] });
          return reply({ watch_id: watchId, stream_name: streamName });
        }
        if (req.type === "fs_watch_update") {
          watchUpdates.push({
            watchId: String(req.watch_id ?? ""),
            paths: Array.isArray(req.paths) ? req.paths : [],
          });
          return reply({ ok: true });
        }
        if (req.type === "fs_watch_stop") return reply({ ok: true });
        return reply();
      });
    });

    const filesPane = await openFilesPane(page);
    await expect(filesPane.locator('[data-tree-key="README.md"]')).toBeVisible();
    await expect.poll(() => streamSubs.has("fs-watch-1")).toBe(true);
    expect(watchStarts).toHaveLength(1);

    // Deliver an unexpected `closed` frame on the initial watch stream.
    const sub1Id = streamSubs.get("fs-watch-1")!;
    activeWs!.send(
      JSON.stringify({
        stream_id: sub1Id,
        frame: { kind: "closed", seq: 1, reason: "watcher backend terminated" },
      }),
    );

    const notice = filesPane.locator("[data-watch-paused-notice]");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Auto-refresh paused");
    await expect(notice).toHaveAttribute("data-watch-paused-reason", "watcher backend terminated");
    await expect(notice).toHaveAttribute("title", "watcher backend terminated");

    // Expanding a folder while paused must NOT issue fs_watch_update against the retired watch-1.
    const updatesBeforeExpand = watchUpdates.length;
    await filesPane.locator('[data-tree-key="src"]').click();
    await expect(filesPane.locator('[data-tree-key="src/index.ts"]')).toBeVisible();
    await page.waitForTimeout(100);
    expect(watchUpdates.slice(updatesBeforeExpand).filter((u) => u.watchId === "watch-1")).toEqual([]);

    // Update mock filesystem before clicking Refresh to verify resync.
    fsEntries.set("", [
      { name: "src", rel_path: "src", kind: "dir" },
      { name: "README.md", rel_path: "README.md", kind: "file" },
      { name: "resynced.ts", rel_path: "resynced.ts", kind: "file" },
    ]);

    await filesPane.locator("[data-watch-paused-refresh]").click();
    await expect(notice).toHaveCount(0);
    await expect.poll(() => watchStarts.length).toBe(2);
    await expect.poll(() => streamSubs.has("fs-watch-2")).toBe(true);
    await expect(filesPane.locator('[data-tree-key="resynced.ts"]')).toBeVisible();

    // Verify the replacement watch stream actively delivers filesystem updates.
    fsEntries.set("", [
      { name: "src", rel_path: "src", kind: "dir" },
      { name: "README.md", rel_path: "README.md", kind: "file" },
      { name: "resynced.ts", rel_path: "resynced.ts", kind: "file" },
      { name: "live-after-refresh.ts", rel_path: "live-after-refresh.ts", kind: "file" },
    ]);
    const sub2Id = streamSubs.get("fs-watch-2")!;
    activeWs!.send(
      JSON.stringify({
        stream_id: sub2Id,
        frame: {
          kind: "json",
          seq: 1,
          data: { kind: "created", paths: ["live-after-refresh.ts"] },
        },
      }),
    );
    await expect(filesPane.locator('[data-tree-key="live-after-refresh.ts"]')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("UI #8: out-of-order concurrent fetchDir refreshes preserve newer entries, expansion state, and loading indicator", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let activeWs: WebSocketRoute | null = null;
    const streamSubs = new Map<string, number>();
    let holdSrcLists = false;
    const pendingSrcReplies: Array<(entries: FsEntry[]) => void> = [];

    const staticEntries = new Map<string, FsEntry[]>([
      ["", [{ name: "src", rel_path: "src", kind: "dir" }]],
      [
        "src",
        [
          { name: "nested", rel_path: "src/nested", kind: "dir" },
          { name: "old.ts", rel_path: "src/old.ts", kind: "file" },
        ],
      ],
      ["src/nested", [{ name: "deep.ts", rel_path: "src/nested/deep.ts", kind: "file" }]],
    ]);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) {
          streamSubs.set(String(parsed.stream_sub.stream), Number(parsed.stream_sub.id));
          return;
        }
        if (parsed.stream_unsub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [SESSION],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") return reply(makeView());
        if (req.type === "get_vcs_status") return reply({ files: [] });
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "watch-1", stream_name: "fs-watch-1" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ ok: true });
        }
        if (req.type === "fs_list") {
          const rel = String(req.rel_path ?? "");
          if (rel === "src" && holdSrcLists) {
            pendingSrcReplies.push((entries) => reply({ entries }));
            return;
          }
          return reply({ entries: staticEntries.get(rel) ?? [] });
        }
        return reply();
      });
    });

    const filesPane = await openFilesPane(page);
    await expect.poll(() => streamSubs.has("fs-watch-1")).toBe(true);
    const subId = streamSubs.get("fs-watch-1")!;

    // Expand `src` and `src/nested`.
    await filesPane.locator('[data-tree-key="src"]').click();
    await expect(filesPane.locator('[data-tree-key="src/old.ts"]')).toBeVisible();
    await filesPane.locator('[data-tree-key="src/nested"]').click();
    await expect(filesPane.locator('[data-tree-key="src/nested/deep.ts"]')).toBeVisible();

    // Hold subsequent `fs_list("src")` responses and issue two concurrent refreshes of `src`.
    holdSrcLists = true;
    activeWs!.send(
      JSON.stringify({
        stream_id: subId,
        frame: { kind: "json", seq: 1, data: { kind: "changed", paths: ["src/req1.ts"] } },
      }),
    );
    activeWs!.send(
      JSON.stringify({
        stream_id: subId,
        frame: { kind: "json", seq: 2, data: { kind: "changed", paths: ["src/req2.ts"] } },
      }),
    );

    await expect.poll(() => pendingSrcReplies.length).toBe(2);
    const srcRow = filesPane.locator('[data-tree-key="src"]');
    await expect(srcRow.locator("[data-ft-loading-spinner]")).toBeVisible();

    // Resolve the NEWER request (req2) first.
    const [resolveReq1, resolveReq2] = pendingSrcReplies.splice(0, 2);
    resolveReq2([
      { name: "nested", rel_path: "src/nested", kind: "dir" },
      { name: "fresh.ts", rel_path: "src/fresh.ts", kind: "file" },
    ]);

    await expect(filesPane.locator('[data-tree-key="src/fresh.ts"]')).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/old.ts"]')).toHaveCount(0);
    await expect(filesPane.locator('[data-tree-key="src/nested"]')).toHaveAttribute("aria-expanded", "true");
    await expect(filesPane.locator('[data-tree-key="src/nested/deep.ts"]')).toBeVisible();
    await expect(srcRow.locator("[data-ft-loading-spinner]")).toHaveCount(0);

    // Now resolve the OLDER request (req1) with stale entries that omit `nested`.
    // It must be ignored: `fresh.ts` and `src/nested/deep.ts` must survive!
    resolveReq1([{ name: "stale.ts", rel_path: "src/stale.ts", kind: "file" }]);
    await page.waitForTimeout(100);

    await expect(filesPane.locator('[data-tree-key="src/fresh.ts"]')).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/stale.ts"]')).toHaveCount(0);
    await expect(filesPane.locator('[data-tree-key="src/nested"]')).toHaveAttribute("aria-expanded", "true");
    await expect(filesPane.locator('[data-tree-key="src/nested/deep.ts"]')).toBeVisible();

    // Also verify an older response finishing first does NOT clear the newer request's loading spinner.
    activeWs!.send(
      JSON.stringify({
        stream_id: subId,
        frame: { kind: "json", seq: 3, data: { kind: "changed", paths: ["src/req3.ts"] } },
      }),
    );
    activeWs!.send(
      JSON.stringify({
        stream_id: subId,
        frame: { kind: "json", seq: 4, data: { kind: "changed", paths: ["src/req4.ts"] } },
      }),
    );
    await expect.poll(() => pendingSrcReplies.length).toBe(2);
    const [resolveReq3, resolveReq4] = pendingSrcReplies.splice(0, 2);

    resolveReq3([{ name: "stale3.ts", rel_path: "src/stale3.ts", kind: "file" }]);
    await page.waitForTimeout(100);
    await expect(srcRow.locator("[data-ft-loading-spinner]")).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/stale3.ts"]')).toHaveCount(0);
    await expect(filesPane.locator('[data-tree-key="src/fresh.ts"]')).toBeVisible();

    resolveReq4([
      { name: "nested", rel_path: "src/nested", kind: "dir" },
      { name: "final.ts", rel_path: "src/final.ts", kind: "file" },
    ]);
    await expect(filesPane.locator('[data-tree-key="src/final.ts"]')).toBeVisible();
    await expect(srcRow.locator("[data-ft-loading-spinner]")).toHaveCount(0);
    await expect(filesPane.locator('[data-tree-key="src/nested/deep.ts"]')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("UI #11: directories named constructor, toString, and __proto__ start collapsed and expand without errors", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const fsEntries = new Map<string, FsEntry[]>([
      [
        "",
        [
          { name: "__proto__", rel_path: "__proto__", kind: "dir" },
          { name: "constructor", rel_path: "constructor", kind: "dir" },
          { name: "toString", rel_path: "toString", kind: "dir" },
          { name: "readme.md", rel_path: "readme.md", kind: "file" },
        ],
      ],
      ["constructor", [{ name: "init.ts", rel_path: "constructor/init.ts", kind: "file" }]],
      ["toString", [{ name: "format.ts", rel_path: "toString/format.ts", kind: "file" }]],
      ["__proto__", [{ name: "proto.ts", rel_path: "__proto__/proto.ts", kind: "file" }]],
    ]);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub || parsed.stream_unsub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [SESSION],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") return reply(makeView());
        if (req.type === "get_vcs_status") {
          return reply({ files: [{ path: "constructor/init.ts", status: "modified" }] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "watch-proto", stream_name: "fs-watch-proto" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ ok: true });
        }
        if (req.type === "fs_list") {
          const rel = String(req.rel_path ?? "");
          return reply({ entries: fsEntries.get(rel) ?? [] });
        }
        return reply();
      });
    });

    const filesPane = await openFilesPane(page);
    await expect(filesPane.locator('[data-tree-key="readme.md"]')).toBeVisible();

    const specialDirs = [
      { dir: "constructor", child: "constructor/init.ts" },
      { dir: "toString", child: "toString/format.ts" },
      { dir: "__proto__", child: "__proto__/proto.ts" },
    ];

    // Each special directory must start collapsed with no children rendered.
    for (const { dir, child } of specialDirs) {
      const row = filesPane.locator(`[data-tree-key="${dir}"]`);
      await expect(row).toBeVisible();
      await expect(row).toHaveAttribute("aria-expanded", "false");
      await expect(filesPane.locator(`[data-tree-key="${child}"]`)).toHaveCount(0);
    }

    // Expanding each special directory must render its child cleanly.
    for (const { dir, child } of specialDirs) {
      const row = filesPane.locator(`[data-tree-key="${dir}"]`);
      await row.click();
      await expect(row).toHaveAttribute("aria-expanded", "true");
      await expect(filesPane.locator(`[data-tree-key="${child}"]`)).toBeVisible();
    }

    // Collapsing each special directory must work cleanly too.
    for (const { dir, child } of specialDirs) {
      const row = filesPane.locator(`[data-tree-key="${dir}"]`);
      await row.click();
      await expect(row).toHaveAttribute("aria-expanded", "false");
      await expect(filesPane.locator(`[data-tree-key="${child}"]`)).toHaveCount(0);
    }

    expect(pageErrors).toEqual([]);
  });

  test("UI2 #5: stream subscription rejection after fs_watch_start stops watch, shows paused notice, and Refresh recovers", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.addInitScript((session) => {
      const callbacks = new Map<number, (payload: unknown) => void>();
      let nextCbId = 1;
      let nextSubId = 1;
      let watchSeq = 0;
      let subscribeAttempts = 0;
      const watchStarts: string[] = [];
      const watchStops: string[] = [];
      const activeChannels = new Map<string, (frame: unknown) => void>();
      const fsEntries = new Map<string, Array<{ name: string; rel_path: string; kind: string }>>([
        [
          "",
          [
            { name: "src", rel_path: "src", kind: "dir" },
            { name: "README.md", rel_path: "README.md", kind: "file" },
          ],
        ],
        ["src", [{ name: "index.ts", rel_path: "src/index.ts", kind: "file" }]],
      ]);

      const win = window as unknown as Record<string, unknown>;
      win.__ptFileTreeSubFailHarness = {
        getStats: () => ({
          subscribeAttempts,
          watchStarts: watchStarts.slice(),
          watchStops: watchStops.slice(),
        }),
        setRootEntries: (entries: Array<{ name: string; rel_path: string; kind: string }>) => {
          fsEntries.set("", entries);
        },
        emitFrame: (stream: string, frame: unknown) => {
          const cb = activeChannels.get(stream);
          if (!cb) throw new Error(`No active channel for ${stream}`);
          cb(frame);
        },
      };
      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: () => {},
      };
      win.__TAURI_INTERNALS__ = {
        transformCallback: (cb: (payload: unknown) => void) => {
          const id = nextCbId++;
          callbacks.set(id, cb);
          return id;
        },
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          if (cmd === "plugin:event|listen") return 1;
          if (cmd === "plugin:event|unlisten") return null;
          if (cmd === "pt_stream_subscribe") {
            subscribeAttempts += 1;
            if (subscribeAttempts === 1) {
              throw new Error("watch stream subscribe failed: IPC busy");
            }
            const stream = String(args?.stream ?? "");
            const channelArg = args?.onFrame as { id?: number } | undefined;
            const cbId = channelArg?.id;
            if (typeof cbId === "number") {
              const cb = callbacks.get(cbId);
              if (cb) {
                activeChannels.set(stream, (frame) => cb({ index: 0, message: frame }));
              }
            }
            return nextSubId++;
          }
          if (cmd === "pt_stream_unsubscribe") {
            return null;
          }
          if (cmd === "pt_rpc") {
            const req = (args?.req ?? {}) as Record<string, unknown>;
            let data: unknown = { applied: true };
            if (req.type === "get_bootstrap") {
              data = {
                sessions: [session],
                archived_recent: [],
                slash_commands: [],
                hosts: [],
              };
            } else if (req.type === "subscribe_session") {
              data = {
                session_key: session.session_key,
                daemon_epoch: "epoch-1",
                header: {
                  title: session.title,
                  active_model: "Model",
                  permission_monitor: "ask",
                  active_facet: "execute",
                  project_cwd: session.project_path,
                  cwd: session.project_path,
                },
                catalog: { models: [], facets: [], mcp_servers: [] },
                transcript: [],
                interrogatives: [],
                attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
                queued_inputs: [],
                fyi_updates: [],
              };
            } else if (req.type === "get_vcs_status") {
              data = { files: [] };
            } else if (req.type === "fs_list") {
              const rel = String(req.rel_path ?? "");
              data = { entries: fsEntries.get(rel) ?? [] };
            } else if (req.type === "fs_watch_start") {
              const n = ++watchSeq;
              const watchId = `watch-subfail-${n}`;
              watchStarts.push(watchId);
              data = { watch_id: watchId, stream_name: `fs-watch-subfail-${n}` };
            } else if (req.type === "fs_watch_stop") {
              watchStops.push(String(req.watch_id ?? ""));
              data = { ok: true };
            } else if (req.type === "fs_watch_update") {
              data = { ok: true };
            }
            return { ok: true, data };
          }
          return null;
        },
      };
    }, SESSION);

    const filesPane = await openFilesPane(page);
    await expect(filesPane.locator('[data-tree-key="README.md"]')).toBeVisible();

    const notice = filesPane.locator("[data-watch-paused-notice]");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Auto-refresh paused");
    await expect(notice).toHaveAttribute(
      "data-watch-paused-reason",
      "watch stream subscribe failed: IPC busy",
    );

    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __ptFileTreeSubFailHarness: {
                  getStats: () => {
                    subscribeAttempts: number;
                    watchStarts: string[];
                    watchStops: string[];
                  };
                };
              }
            ).__ptFileTreeSubFailHarness.getStats(),
        ),
      )
      .toEqual({
        subscribeAttempts: 1,
        watchStarts: ["watch-subfail-1"],
        watchStops: ["watch-subfail-1"],
      });

    // Click Refresh: establishes watch-subfail-2 cleanly and receives live events.
    await filesPane.locator("[data-watch-paused-refresh]").click();
    await expect(notice).toHaveCount(0);

    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __ptFileTreeSubFailHarness: {
                  getStats: () => {
                    subscribeAttempts: number;
                    watchStarts: string[];
                    watchStops: string[];
                  };
                };
              }
            ).__ptFileTreeSubFailHarness.getStats(),
        ),
      )
      .toEqual({
        subscribeAttempts: 2,
        watchStarts: ["watch-subfail-1", "watch-subfail-2"],
        watchStops: ["watch-subfail-1"],
      });

    await page.evaluate(() => {
      const h = (
        window as unknown as {
          __ptFileTreeSubFailHarness: {
            setRootEntries: (entries: Array<{ name: string; rel_path: string; kind: string }>) => void;
            emitFrame: (stream: string, frame: unknown) => void;
          };
        }
      ).__ptFileTreeSubFailHarness;
      h.setRootEntries([
        { name: "src", rel_path: "src", kind: "dir" },
        { name: "README.md", rel_path: "README.md", kind: "file" },
        { name: "recovered.ts", rel_path: "recovered.ts", kind: "file" },
      ]);
      h.emitFrame("fs-watch-subfail-2", {
        kind: "json",
        seq: 1,
        data: { kind: "created", paths: ["recovered.ts"] },
      });
    });

    await expect(filesPane.locator('[data-tree-key="recovered.ts"]')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #8: root watch event superseding in-flight loadRoot still restores expanded subdirs and clears rootError", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let activeWs: WebSocketRoute | null = null;
    const streamSubs = new Map<string, number>();
    let holdRootLists = false;
    let failNextRootList = false;
    const pendingRootReplies: Array<(entries: FsEntry[]) => void> = [];

    const fsEntries = new Map<string, FsEntry[]>([
      [
        "",
        [
          { name: "src", rel_path: "src", kind: "dir" },
          { name: "README.md", rel_path: "README.md", kind: "file" },
        ],
      ],
      [
        "src",
        [
          { name: "nested", rel_path: "src/nested", kind: "dir" },
          { name: "initial.ts", rel_path: "src/initial.ts", kind: "file" },
        ],
      ],
      ["src/nested", [{ name: "deep-initial.ts", rel_path: "src/nested/deep-initial.ts", kind: "file" }]],
    ]);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) {
          streamSubs.set(String(parsed.stream_sub.stream), Number(parsed.stream_sub.id));
          return;
        }
        if (parsed.stream_unsub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [SESSION],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") return reply(makeView());
        if (req.type === "get_vcs_status") return reply({ files: [] });
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "watch-root-race", stream_name: "fs-watch-root-race" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ ok: true });
        }
        if (req.type === "fs_list") {
          const rel = String(req.rel_path ?? "");
          if (rel === "" && failNextRootList) {
            failNextRootList = false;
            ws.send(
              JSON.stringify({
                id,
                res: { ok: false, error: { code: "io_error", message: "transient root read error" } },
              }),
            );
            return;
          }
          if (rel === "" && holdRootLists) {
            pendingRootReplies.push((entries) => reply({ entries }));
            return;
          }
          return reply({ entries: fsEntries.get(rel) ?? [] });
        }
        return reply();
      });
    });

    const filesPane = await openFilesPane(page);
    await expect.poll(() => streamSubs.has("fs-watch-root-race")).toBe(true);
    const subId = streamSubs.get("fs-watch-root-race")!;

    // Expand `src` and `src/nested`.
    await filesPane.locator('[data-tree-key="src"]').click();
    await expect(filesPane.locator('[data-tree-key="src/initial.ts"]')).toBeVisible();
    await filesPane.locator('[data-tree-key="src/nested"]').click();
    await expect(filesPane.locator('[data-tree-key="src/nested/deep-initial.ts"]')).toBeVisible();

    // Update subdirectory entries on the backend, then trigger loadRoot(true) via Refresh
    // while holding root fs_list responses so a root watch event can supersede it.
    fsEntries.set("src", [
      { name: "nested", rel_path: "src/nested", kind: "dir" },
      { name: "after-race.ts", rel_path: "src/after-race.ts", kind: "file" },
    ]);
    fsEntries.set("src/nested", [
      { name: "deep-after-race.ts", rel_path: "src/nested/deep-after-race.ts", kind: "file" },
    ]);

    holdRootLists = true;
    await filesPane.locator('button[aria-label="Refresh files"]').click();
    await expect.poll(() => pendingRootReplies.length).toBe(1);

    // Deliver a root-level watch event while loadRoot's fs_list("") is still in flight.
    activeWs!.send(
      JSON.stringify({
        stream_id: subId,
        frame: {
          kind: "json",
          seq: 1,
          data: { kind: "created", paths: ["root-watch-winner.ts"] },
        },
      }),
    );
    await expect.poll(() => pendingRootReplies.length).toBe(2);

    const [resolveLoadRoot, resolveWatchRoot] = pendingRootReplies.splice(0, 2);
    holdRootLists = false;

    // Resolve the newer watch root fetch first, then the stale loadRoot fetch.
    resolveWatchRoot([
      { name: "src", rel_path: "src", kind: "dir" },
      { name: "README.md", rel_path: "README.md", kind: "file" },
      { name: "root-watch-winner.ts", rel_path: "root-watch-winner.ts", kind: "file" },
    ]);
    resolveLoadRoot([
      { name: "src", rel_path: "src", kind: "dir" },
      { name: "README.md", rel_path: "README.md", kind: "file" },
    ]);

    // Winning root fetch must have reconciled expanded subdirectories too!
    await expect(filesPane.locator('[data-tree-key="root-watch-winner.ts"]')).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/after-race.ts"]')).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/nested/deep-after-race.ts"]')).toBeVisible();

    // Now verify rootError clears when a subsequent root watch fetch succeeds.
    failNextRootList = true;
    await filesPane.locator('button[aria-label="Refresh files"]').click();
    await expect(filesPane.locator("[data-fs-error]")).toBeVisible();
    await expect(filesPane.locator("[data-fs-error]")).toContainText("transient root read error");

    fsEntries.set("", [
      { name: "src", rel_path: "src", kind: "dir" },
      { name: "README.md", rel_path: "README.md", kind: "file" },
      { name: "recovered-from-root-err.ts", rel_path: "recovered-from-root-err.ts", kind: "file" },
    ]);
    activeWs!.send(
      JSON.stringify({
        stream_id: subId,
        frame: {
          kind: "json",
          seq: 2,
          data: { kind: "created", paths: ["recovered-from-root-err.ts"] },
        },
      }),
    );

    await expect(filesPane.locator("[data-fs-error]")).toHaveCount(0);
    await expect(filesPane.locator('[data-tree-key="recovered-from-root-err.ts"]')).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/after-race.ts"]')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("UI3 M5: reopening a collapsed directory revalidates via fs_list while keeping cached rows visible in flight", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let holdNextSrcList = false;
    let releaseSrcList: (() => void) | null = null;
    let srcListCalls = 0;

    const fsEntries = new Map<string, FsEntry[]>([
      [
        "",
        [
          { name: "src", rel_path: "src", kind: "dir" },
          { name: "README.md", rel_path: "README.md", kind: "file" },
        ],
      ],
      ["src", [{ name: "before-collapse.ts", rel_path: "src/before-collapse.ts", kind: "file" }]],
    ]);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub || parsed.stream_unsub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [SESSION],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") return reply(makeView());
        if (req.type === "get_vcs_status") return reply({ files: [] });
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "watch-m5", stream_name: "fs-watch-m5" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ ok: true });
        }
        if (req.type === "fs_list") {
          const rel = String(req.rel_path ?? "");
          if (rel === "src") {
            srcListCalls += 1;
            if (holdNextSrcList) {
              holdNextSrcList = false;
              releaseSrcList = () => reply({ entries: fsEntries.get("src") ?? [] });
              return;
            }
          }
          return reply({ entries: fsEntries.get(rel) ?? [] });
        }
        return reply();
      });
    });

    const filesPane = await openFilesPane(page);
    const srcRow = filesPane.locator('[data-tree-key="src"]');
    await expect(srcRow).toBeVisible();

    // Expand `src` initially.
    await srcRow.click();
    await expect(srcRow).toHaveAttribute("aria-expanded", "true");
    await expect(filesPane.locator('[data-tree-key="src/before-collapse.ts"]')).toBeVisible();
    expect(srcListCalls).toBe(1);

    // Collapse `src` (removes it from the watch set while keeping cached entries).
    await srcRow.click();
    await expect(srcRow).toHaveAttribute("aria-expanded", "false");
    await expect(filesPane.locator('[data-tree-key="src/before-collapse.ts"]')).toHaveCount(0);

    // Mutate backend contents for `src` while collapsed, and hold the revalidation fetch.
    fsEntries.set("src", [
      { name: "after-reopen.ts", rel_path: "src/after-reopen.ts", kind: "file" },
    ]);
    holdNextSrcList = true;

    // Reopen `src`: cached rows remain visible with zero flash while fs_list is in flight.
    await srcRow.click();
    await expect(srcRow).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => releaseSrcList !== null).toBe(true);
    await expect(filesPane.locator('[data-tree-key="src/before-collapse.ts"]')).toBeVisible();
    await expect(srcRow.locator("[data-ft-loading-spinner]")).toBeVisible();

    // Resolve revalidation fetch -> updated entries replace stale cache.
    releaseSrcList!();
    await expect(filesPane.locator('[data-tree-key="src/after-reopen.ts"]')).toBeVisible();
    await expect(filesPane.locator('[data-tree-key="src/before-collapse.ts"]')).toHaveCount(0);
    await expect(srcRow.locator("[data-ft-loading-spinner]")).toHaveCount(0);
    expect(srcListCalls).toBe(2);
    expect(pageErrors).toEqual([]);
  });

  test("UI3 L3: real directory named __workspaces__ behaves as an ordinary directory without colliding with Workspaces group", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const watchUpdates: string[][] = [];
    const fsEntries = new Map<string, FsEntry[]>([
      [
        "",
        [
          { name: "__workspaces__", rel_path: "__workspaces__", kind: "dir" },
          { name: ".workspaces", rel_path: ".workspaces", kind: "dir" },
          { name: "README.md", rel_path: "README.md", kind: "file" },
        ],
      ],
      [
        "__workspaces__",
        [{ name: "real-file.ts", rel_path: "__workspaces__/real-file.ts", kind: "file" }],
      ],
      [
        ".workspaces",
        [{ name: "ws-alpha", rel_path: ".workspaces/ws-alpha", kind: "dir" }],
      ],
    ]);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub || parsed.stream_unsub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [SESSION],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") return reply(makeView());
        if (req.type === "get_vcs_status") {
          return reply({ files: [{ path: "__workspaces__/real-file.ts", status: "modified" }] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "watch-l3", stream_name: "fs-watch-l3" });
        }
        if (req.type === "fs_watch_update") {
          watchUpdates.push(Array.isArray(req.paths) ? req.paths.map(String) : []);
          return reply({ ok: true });
        }
        if (req.type === "fs_watch_stop") return reply({ ok: true });
        if (req.type === "fs_list") {
          const rel = String(req.rel_path ?? "");
          return reply({ entries: fsEntries.get(rel) ?? [] });
        }
        return reply();
      });
    });

    const filesPane = await openFilesPane(page);

    const wsGroup = filesPane.locator('[data-workspaces-group="true"]');
    const realDir = filesPane.locator('[data-tree-key="__workspaces__"]');
    await expect(wsGroup).toBeVisible();
    await expect(realDir).toBeVisible();

    // Synthetic Workspaces group starts expanded; real `__workspaces__` dir starts collapsed.
    await expect(wsGroup).toHaveAttribute("aria-expanded", "true");
    await expect(filesPane.locator('[data-tree-key=".workspaces/ws-alpha"]')).toBeVisible();
    await expect(realDir).toHaveAttribute("aria-expanded", "false");
    await expect(realDir).toHaveAttribute("data-tree-kind", "dir");
    await expect(realDir).not.toHaveAttribute("data-workspaces-group", "true");
    await expect(filesPane.locator('[data-tree-key="__workspaces__/real-file.ts"]')).toHaveCount(0);

    // Expanding real `__workspaces__` shows its child and adds it to watched paths.
    await realDir.click();
    await expect(realDir).toHaveAttribute("aria-expanded", "true");
    await expect(filesPane.locator('[data-tree-key="__workspaces__/real-file.ts"]')).toBeVisible();
    await expect.poll(() => watchUpdates.some((paths) => paths.includes("__workspaces__"))).toBe(true);

    // Collapsing the synthetic Workspaces group must not collapse real `__workspaces__`.
    await wsGroup.click();
    await expect(wsGroup).toHaveAttribute("aria-expanded", "false");
    await expect(filesPane.locator('[data-tree-key=".workspaces/ws-alpha"]')).toHaveCount(0);
    await expect(realDir).toHaveAttribute("aria-expanded", "true");
    await expect(filesPane.locator('[data-tree-key="__workspaces__/real-file.ts"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
});
