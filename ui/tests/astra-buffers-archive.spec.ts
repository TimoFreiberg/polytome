import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

type MockFileState = { content: string; sha256: string };
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSessionSummary(id: string, title: string) {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_name: "demo",
    project_path: `/tmp/${id}`,
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

function makeSessionView(sessionKey: string, title: string, cwd: string) {
  return {
    session_key: sessionKey,
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
      cwd,
      project_cwd: cwd,
    },
    catalog: { models: [], facets: [], mcp_servers: [] },
    transcript: [],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  };
}

async function openFileInSession(page: Page, sessionKey: string, relPath: string) {
  await page.evaluate(
    ({ sk, rp }) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { session_key: sk, rel_path: rp, pin: true },
        }),
      );
    },
    { sk: sessionKey, rp: relPath },
  );
}

test.describe("Astra audit: documentBuffers, FileViewer, and archive fixes", () => {
  test("UI #1: saving after switching sessions updates recreated FileViewer and preserves expected_sha256", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Session One");
    const s2 = makeSessionSummary("s2", "Session Two");
    const files: Record<string, MockFileState> = {
      "notes.txt": { content: "v0-disk", sha256: "sha-0" },
    };
    const writes: Array<{
      rel_path: string;
      content: string;
      expected_sha256: string | null;
    }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      let watchSeq = 0;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1, s2],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          const isS1 = req.session_key === s1.session_key;
          return ok(
            makeSessionView(
              req.session_key,
              isS1 ? s1.title : s2.title,
              isS1 ? s1.project_path : s2.project_path,
            ),
          );
        }
        if (req.type === "fs_watch_start") {
          watchSeq += 1;
          return ok({ watch_id: `w-${watchSeq}`, stream_name: `watch:${watchSeq}` });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          const f = files[req.rel_path];
          if (!f) return fail("not_found", "missing");
          return ok({
            rel_path: req.rel_path,
            content: f.content,
            sha256: f.sha256,
            size: f.content.length,
            truncated: false,
          });
        }
        if (req.type === "fs_write") {
          writes.push({
            rel_path: req.rel_path,
            content: req.content,
            expected_sha256: req.expected_sha256 ?? null,
          });
          const nextSha = `sha-${writes.length}`;
          files[req.rel_path] = { content: req.content, sha256: nextSha };
          return ok({
            rel_path: req.rel_path,
            sha256: nextSha,
            size: req.content.length,
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();

    // Open notes.txt in Session One and dirty it.
    await openFileInSession(page, s1.session_key, "notes.txt");
    const viewer = page.locator('[data-file-path="notes.txt"]');
    await expect(viewer).toBeVisible();
    const editor = viewer.locator(".cm-content");
    await expect(editor).toContainText("v0-disk");

    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-edit1");
    await expect(editor).toContainText("v0-disk-edit1");

    // Switch to Session Two (disposing FileViewer #1), then switch back to Session One.
    await page.locator('aside.sidebar .session[data-session-id="local:s2"]').click();
    await expect(viewer).toHaveCount(0);
    await page.locator('aside.sidebar .session[data-session-id="local:s1"]').click();
    await expect(viewer).toBeVisible();
    await expect(viewer.locator(".cm-content")).toContainText("v0-disk-edit1");

    // Save in recreated FileViewer #2 -> displayed content MUST stay v0-disk-edit1 (not revert to v0-disk).
    await viewer.locator("[data-file-save]").click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({
      rel_path: "notes.txt",
      content: "v0-disk-edit1",
      expected_sha256: "sha-0",
    });
    await expect(viewer.locator(".cm-content")).toContainText("v0-disk-edit1");
    await expect(viewer.locator("[data-file-save]")).toBeDisabled();

    // Edit again and save -> next save MUST send expected_sha256: "sha-1".
    await viewer.locator(".cm-content").click();
    await page.keyboard.press("End");
    await page.keyboard.type("-edit2");
    await viewer.locator("[data-file-save]").click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1]).toEqual({
      rel_path: "notes.txt",
      content: "v0-disk-edit1-edit2",
      expected_sha256: "sha-1",
    });
    await expect(viewer.locator(".cm-content")).toContainText("v0-disk-edit1-edit2");
    expect(pageErrors).toEqual([]);
  });

  test("UI #2: deferred external reload preserves newer typing and keeps external-change banner visible", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Session Reload");
    const files: Record<string, MockFileState> = {
      "notes.txt": { content: "initial", sha256: "sha-0" },
    };
    let watchStreamId: number | null = null;
    let watchFrameSeq = 0;
    let activeWs: WebSocketRoute | null = null;
    let holdNextRead = false;
    let heldRead: Deferred<MockFileState> | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub) {
          if (msg.stream_sub.stream === "watch:notes") {
            watchStreamId = msg.stream_sub.id;
          }
          return;
        }
        if (msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return ok(makeSessionView(s1.session_key, s1.title, s1.project_path));
        }
        if (req.type === "fs_watch_start") {
          return ok({ watch_id: "w-notes", stream_name: "watch:notes" });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          if (holdNextRead) {
            holdNextRead = false;
            heldRead = createDeferred<MockFileState>();
            void heldRead.promise.then((f) =>
              ok({
                rel_path: req.rel_path,
                content: f.content,
                sha256: f.sha256,
                size: f.content.length,
                truncated: false,
              }),
            );
            return;
          }
          const f = files[req.rel_path];
          return ok({
            rel_path: req.rel_path,
            content: f.content,
            sha256: f.sha256,
            size: f.content.length,
            truncated: false,
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();
    await openFileInSession(page, s1.session_key, "notes.txt");

    const viewer = page.locator('[data-file-path="notes.txt"]');
    const editor = viewer.locator(".cm-content");
    await expect(editor).toContainText("initial");
    await expect.poll(() => watchStreamId).not.toBeNull();

    // Dirty the buffer locally.
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-local1");
    await expect(editor).toContainText("initial-local1");

    // Simulate external disk modification -> external change banner appears.
    files["notes.txt"] = { content: "external-v2", sha256: "sha-ext" };
    activeWs!.send(
      JSON.stringify({
        stream_id: watchStreamId,
        frame: {
          kind: "json",
          seq: ++watchFrameSeq,
          data: { kind: "changed", paths: ["notes.txt"] },
        },
      }),
    );
    const banner = viewer.locator("[data-external-change-banner]");
    await expect(banner).toBeVisible({ timeout: 5000 });

    // Start reload while deferring fs_read.
    holdNextRead = true;
    await viewer.locator("[data-external-reload]").click();
    await expect.poll(() => heldRead !== null).toBe(true);

    // User keeps typing while reload fs_read is in flight.
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-local2");
    await expect(editor).toContainText("initial-local1-local2");

    // Now resolve the deferred reload -> newer edits stay dirty and banner remains visible!
    heldRead!.resolve({ content: "external-v2", sha256: "sha-ext" });
    await page.waitForTimeout(150);

    await expect(editor).toContainText("initial-local1-local2");
    await expect(banner).toBeVisible();
    await expect(viewer.locator("[data-file-save]")).toBeEnabled();
    expect(pageErrors).toEqual([]);
  });

  test("UI #6: conflict readLatest non-not_found error surfaces retryable error without Deleted on disk", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Session Conflict");
    let readCount = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, http_status?: number) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, http_status } },
            }),
          );

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return ok(makeSessionView(s1.session_key, s1.title, s1.project_path));
        }
        if (req.type === "fs_watch_start") {
          return ok({ watch_id: "w-c", stream_name: "watch:c" });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          readCount += 1;
          if (readCount === 1) {
            return ok({
              rel_path: req.rel_path,
              content: "disk-v0",
              sha256: "sha-0",
              size: 7,
              truncated: false,
            });
          }
          return fail("permission_denied", "Permission denied reading file", 403);
        }
        if (req.type === "fs_write") {
          return fail("file_conflict", "Stale sha", 409);
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();
    await openFileInSession(page, s1.session_key, "notes.txt");

    const viewer = page.locator('[data-file-path="notes.txt"]');
    const editor = viewer.locator(".cm-content");
    await expect(editor).toContainText("disk-v0");

    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-dirty");

    await viewer.locator("[data-file-save]").click();

    await expect(viewer.locator("[data-save-error]")).toBeVisible();
    await expect(viewer.locator("[data-save-error]")).toContainText(
      "Permission denied reading file",
    );
    await expect(viewer.locator("[data-save-conflict-banner]")).toHaveCount(0);
    await expect(viewer.locator("[data-conflict-overwrite]")).toHaveCount(0);
    await expect(editor).toContainText("disk-v0-dirty");
    await expect(viewer.locator("[data-file-save]")).toBeEnabled();
    expect(pageErrors).toEqual([]);
  });

  test("UI #3: dirty file buffers survive rejected archive RPC, accepted: false, and restored stopping archive", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Session Archive");
    const s2 = makeSessionSummary("s2", "Session Other");
    let archiveMode: "reject" | "not_accepted" | "stopping_then_restore" | "stopped" =
      "reject";
    let activeWs: WebSocketRoute | null = null;
    let archiveCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1, s2],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          const isS1 = req.session_key === s1.session_key;
          return ok(
            makeSessionView(
              req.session_key,
              isS1 ? s1.title : s2.title,
              isS1 ? s1.project_path : s2.project_path,
            ),
          );
        }
        if (req.type === "fs_watch_start") {
          return ok({ watch_id: "w-a", stream_name: "watch:a" });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          return ok({
            rel_path: req.rel_path,
            content: "base-text",
            sha256: "sha-0",
            size: 9,
            truncated: false,
          });
        }
        if (req.type === "archive_session") {
          archiveCalls += 1;
          if (archiveMode === "reject") {
            return fail("io_error", "Archive RPC failed");
          }
          if (archiveMode === "not_accepted") {
            return ok({
              accepted: false,
              session: s1,
            });
          }
          if (archiveMode === "stopping_then_restore") {
            const archivedEntry = {
              session_key: s1.session_key,
              session_id: s1.session_id,
              title: s1.title,
              project_name: s1.project_name,
              undo_token: "tok-stopping",
              archived_at_ms: Date.now(),
              stop_outcome: "stopping",
            };
            return ok({
              accepted: true,
              archived: archivedEntry,
              archived_recent: [archivedEntry],
            });
          }
          const stoppedEntry = {
            session_key: s1.session_key,
            session_id: s1.session_id,
            title: s1.title,
            project_name: s1.project_name,
            undo_token: "tok-stopped",
            archived_at_ms: Date.now(),
            stop_outcome: "stopped",
          };
          return ok({
            accepted: true,
            archived: stoppedEntry,
            archived_recent: [stoppedEntry],
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();

    // Open and dirty notes.txt in Session Archive.
    await openFileInSession(page, s1.session_key, "notes.txt");
    const viewer = page.locator('[data-file-path="notes.txt"]');
    const editor = viewer.locator(".cm-content");
    await expect(editor).toContainText("base-text");
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-unsaved");
    await expect(editor).toContainText("base-text-unsaved");

    const triggerConfirmedArchive = async () => {
      const row = page.locator('aside.sidebar .session[data-session-id="local:s1"]');
      await row.hover();
      const archiveBtn = row.locator("button.archive");
      await archiveBtn.click();
      // Wait past 400ms double-confirm debounce.
      await page.waitForTimeout(450);
      await archiveBtn.click();
    };

    // 1) Rejected archive RPC -> session returns and dirty buffer survives.
    archiveMode = "reject";
    await triggerConfirmedArchive();
    await expect.poll(() => archiveCalls).toBe(1);
    await expect(
      page.locator('aside.sidebar .session[data-session-id="local:s1"]'),
    ).toBeVisible();
    await page.locator('aside.sidebar .session[data-session-id="local:s1"]').click();
    await expect(viewer.locator(".cm-content")).toContainText("base-text-unsaved");
    await expect(viewer.locator("[data-file-save]")).toBeEnabled();

    // 2) accepted: false -> session returns and dirty buffer survives.
    archiveMode = "not_accepted";
    await triggerConfirmedArchive();
    await expect.poll(() => archiveCalls).toBe(2);
    await expect(
      page.locator('aside.sidebar .session[data-session-id="local:s1"]'),
    ).toBeVisible();
    await page.locator('aside.sidebar .session[data-session-id="local:s1"]').click();
    await expect(viewer.locator(".cm-content")).toContainText("base-text-unsaved");
    await expect(viewer.locator("[data-file-save]")).toBeEnabled();

    // 3) stopping -> restored (stopping token disappears in sessions_updated) -> dirty buffer survives.
    archiveMode = "stopping_then_restore";
    await triggerConfirmedArchive();
    await expect.poll(() => archiveCalls).toBe(3);
    // Emit authoritative sessions_updated where s1 is restored and tok-stopping is gone.
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [s1, s2],
          archived_recent: [],
        },
      }),
    );
    await expect(
      page.locator('aside.sidebar .session[data-session-id="local:s1"]'),
    ).toBeVisible();
    await page.locator('aside.sidebar .session[data-session-id="local:s1"]').click();
    await expect(viewer.locator(".cm-content")).toContainText("base-text-unsaved");
    await expect(viewer.locator("[data-file-save]")).toBeEnabled();

    // 4) Authoritative stopped archive -> dirty buffer IS cleared.
    archiveMode = "stopped";
    await triggerConfirmedArchive();
    await expect.poll(() => archiveCalls).toBe(4);
    await expect(
      page.locator('aside.sidebar .session[data-session-id="local:s1"]'),
    ).toHaveCount(0);
    // If session later reappears, dirty buffer should have been cleared.
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [s1, s2],
          archived_recent: [],
        },
      }),
    );
    await page.locator('aside.sidebar .session[data-session-id="local:s1"]').click();
    await expect(viewer.locator(".cm-content")).toContainText("base-text");
    await expect(viewer.locator(".cm-content")).not.toContainText("-unsaved");
    expect(pageErrors).toEqual([]);
  });

  test("UI #7: FileViewer handles unexpected watch stream closed frames and Refresh re-establishes watch", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Session Watch");
    const files: Record<string, MockFileState> = {
      "notes.txt": { content: "before-close", sha256: "sha-0" },
    };
    const startedWatches: string[] = [];
    const stoppedWatches: string[] = [];
    const streamIds = new Map<string, number>();
    let activeWs: WebSocketRoute | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub) {
          streamIds.set(msg.stream_sub.stream, msg.stream_sub.id);
          return;
        }
        if (msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return ok(makeSessionView(s1.session_key, s1.title, s1.project_path));
        }
        if (req.type === "fs_watch_start") {
          const watchId = `w-${startedWatches.length + 1}`;
          startedWatches.push(watchId);
          return ok({ watch_id: watchId, stream_name: `watch:${watchId}` });
        }
        if (req.type === "fs_watch_stop") {
          stoppedWatches.push(req.watch_id);
          return ok({ stopped: true });
        }
        if (req.type === "fs_read") {
          const f = files[req.rel_path];
          return ok({
            rel_path: req.rel_path,
            content: f.content,
            sha256: f.sha256,
            size: f.content.length,
            truncated: false,
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();
    await openFileInSession(page, s1.session_key, "notes.txt");

    const viewer = page.locator('[data-file-path="notes.txt"]');
    await expect(viewer.locator(".cm-content")).toContainText("before-close");
    await expect.poll(() => streamIds.has("watch:w-1")).toBe(true);

    // Emit an unexpected closed frame on w-1.
    files["notes.txt"] = { content: "after-refresh", sha256: "sha-1" };
    activeWs!.send(
      JSON.stringify({
        stream_id: streamIds.get("watch:w-1"),
        frame: { kind: "closed", seq: 1, reason: "inotify limit reached" },
      }),
    );

    const notice = viewer.locator("[data-watch-paused-notice]");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Auto-refresh paused");
    await expect(notice).toContainText("inotify limit reached");
    await expect(notice).toHaveAttribute(
      "data-watch-pause-reason",
      "inotify limit reached",
    );
    await expect.poll(() => stoppedWatches).toContain("w-1");

    // Click Refresh -> re-establishes watch (w-2), resyncs content, and clears notice.
    await notice.locator("[data-watch-paused-refresh]").click();
    await expect(notice).toHaveCount(0);
    await expect.poll(() => startedWatches).toEqual(["w-1", "w-2"]);
    await expect(viewer.locator(".cm-content")).toContainText("after-refresh");
    expect(pageErrors).toEqual([]);
  });
});
