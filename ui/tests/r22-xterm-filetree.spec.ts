import { expect, test } from "@playwright/test";

function makeSessionSummary(id: string, title: string, projectPath = "/repo/r22") {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_name: "r22",
    project_path: projectPath,
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

function makeView(sessionKey: string, title: string, projectPath = "/repo/r22") {
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
      project_cwd: projectPath,
      cwd: projectPath,
    },
    catalog: { models: [], facets: [], mcp_servers: [] },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: `Prompt for ${title}` },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 500 },
        final_answer_markdown: `Answer for ${title}.`,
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

test.describe("R22 regressions: XtermAdapter composing keypress guard and FileTree VCS status error", () => {
  test("XtermAdapter suppresses full keydown + keypress composing sequence and emits zero PTY bytes", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const writtenChunks: string[] = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("t22", "Terminal IME R22")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:t22", "Terminal IME R22"));
        }
        if (req.type === "terminal_list") {
          return reply({ terminals: [] });
        }
        if (req.type === "terminal_create") {
          return reply({
            terminal_id: "term-ime-r22",
            stream_name: "term-stream-ime-r22",
            cwd: "/repo/r22",
            cols: req.cols ?? 80,
            rows: req.rows ?? 24,
            alive: true,
          });
        }
        if (req.type === "terminal_attach") {
          return reply({
            terminal: {
              terminal_id: String(req.terminal_id ?? "term-ime-r22"),
              stream_name: "term-stream-ime-r22",
              cwd: "/repo/r22",
              cols: 80,
              rows: 24,
              alive: true,
            },
            scrollback_base64: "",
            scrollback_seq: 0,
          });
        }
        if (req.type === "terminal_write") {
          if (typeof req.data === "string") {
            writtenChunks.push(req.data);
          }
          return reply({ ok: true });
        }
        if (req.type === "terminal_resize" || req.type === "terminal_close") {
          return reply({ ok: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for Terminal IME R22.")).toBeVisible();

    await page.keyboard.press("Meta+KeyJ");
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running");

    const textarea = pane.locator(".xterm-helper-textarea");
    await expect(textarea).toBeAttached();

    // Dispatch full keydown + keypress sequences while composing (including printable chars
    // with charCode set, Enter/13, Backspace/8, ArrowLeft/37, ArrowRight/39, and keyCode 229).
    await textarea.evaluate((el) => {
      const sequences = [
        { key: "a", code: "KeyA", keyCode: 65, charCode: 97, isComposing: true },
        { key: "Enter", code: "Enter", keyCode: 13, charCode: 13, isComposing: true },
        { key: "Backspace", code: "Backspace", keyCode: 8, charCode: 8, isComposing: true },
        { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, charCode: 0, isComposing: true },
        { key: "ArrowRight", code: "ArrowRight", keyCode: 39, charCode: 0, isComposing: true },
        { key: "Process", code: "KeyA", keyCode: 229, charCode: 229, isComposing: false },
      ];
      for (const spec of sequences) {
        const kd = new KeyboardEvent("keydown", {
          key: spec.key,
          code: spec.code,
          isComposing: spec.isComposing,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(kd, "keyCode", { value: spec.keyCode });
        Object.defineProperty(kd, "which", { value: spec.keyCode });
        el.dispatchEvent(kd);

        const kp = new KeyboardEvent("keypress", {
          key: spec.key,
          code: spec.code,
          isComposing: spec.isComposing,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(kp, "keyCode", { value: spec.charCode || spec.keyCode });
        Object.defineProperty(kp, "charCode", { value: spec.charCode });
        Object.defineProperty(kp, "which", { value: spec.charCode || spec.keyCode });
        el.dispatchEvent(kp);
      }
    });

    await page.waitForTimeout(150);
    expect(writtenChunks).toEqual([]);

    // Sanity check: non-composing keydown + keypress emits PTY bytes normally,
    // including printable 'å' whose keypress keyCode/charCode is 229 (U+00E5).
    await textarea.evaluate((el) => {
      const printableSequences = [
        { key: "x", code: "KeyX", kdKeyCode: 88, kpKeyCode: 120, charCode: 120 },
        { key: "å", code: "BracketLeft", kdKeyCode: 219, kpKeyCode: 229, charCode: 229 },
      ];
      for (const spec of printableSequences) {
        const kd = new KeyboardEvent("keydown", {
          key: spec.key,
          code: spec.code,
          isComposing: false,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(kd, "keyCode", { value: spec.kdKeyCode });
        Object.defineProperty(kd, "which", { value: spec.kdKeyCode });
        el.dispatchEvent(kd);

        const kp = new KeyboardEvent("keypress", {
          key: spec.key,
          code: spec.code,
          isComposing: false,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(kp, "keyCode", { value: spec.kpKeyCode });
        Object.defineProperty(kp, "charCode", { value: spec.charCode });
        Object.defineProperty(kp, "which", { value: spec.kpKeyCode });
        el.dispatchEvent(kp);
      }
    });
    await expect.poll(() => writtenChunks.join("")).toContain("x");
    await expect.poll(() => writtenChunks.join("")).toContain("å");
  });

  test("FileTree invalidates stale cached badges, surfaces [data-ft-vcs-status-error] on get_vcs_status error, and clears on retry", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let vcsMode: "modified" | "fail" | "added" = "modified";
    let vcsCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              makeSessionSummary("ft22-a", "FileTree R22 A", "/repo/r22-a"),
              makeSessionSummary("ft22-b", "FileTree R22 B", "/repo/r22-b"),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          if (req.session_key === "local:ft22-b") {
            return reply(makeView("local:ft22-b", "FileTree R22 B", "/repo/r22-b"));
          }
          return reply(makeView("local:ft22-a", "FileTree R22 A", "/repo/r22-a"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-ft22", stream_name: "fs:watch:w-ft22" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ applied: true });
        }
        if (req.type === "get_vcs_status") {
          if (req.session_key === "local:ft22-b") {
            return reply({ files: [] });
          }
          vcsCalls += 1;
          if (vcsMode === "fail") {
            return fail("vcs_error", "git add -A failed: simulated error");
          }
          if (vcsMode === "added") {
            return reply({ files: [{ path: "src/app.ts", status: "added" }] });
          }
          return reply({ files: [{ path: "src/app.ts", status: "modified" }] });
        }
        if (req.type === "fs_list") {
          const rel = req.rel_path ?? "";
          if (rel === "") {
            return reply({
              entries: [{ name: "src", rel_path: "src", kind: "dir", size: 0 }],
            });
          }
          if (rel === "src") {
            return reply({
              entries: [{ name: "app.ts", rel_path: "src/app.ts", kind: "file", size: 12 }],
            });
          }
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for FileTree R22 A.")).toBeVisible();

    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await page.locator('[data-tree-path="src"]').click();

    // Initial load populates cache and renders Modified badge with no error banner.
    const appRow = page.locator('[data-tree-path="src/app.ts"]');
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);

    // Next refresh fails -> stale badge must be cleared AND error banner must appear.
    vcsMode = "fail";
    await page.locator('button[aria-label="Refresh files"]').click();

    const errorBanner = page.locator("[data-ft-vcs-status-error]");
    await expect(errorBanner).toBeVisible();
    await expect(errorBanner).toHaveAttribute("role", "status");
    await expect(errorBanner).toContainText("VCS status unavailable");
    await expect(errorBanner).toHaveAttribute("title", /simulated error/);
    await expect(appRow.locator("[data-ft-vcs-status]")).toHaveCount(0);

    // Switch to session B and back to session A while still failing:
    // stale cached "M" badge must NOT resurrect from vcsStatusCache.
    await page.getByText("FileTree R22 B").first().click();
    await expect(page.getByText("Answer for FileTree R22 B.")).toBeVisible();
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);

    await page.getByText("FileTree R22 A").first().click();
    await expect(page.getByText("Answer for FileTree R22 A.")).toBeVisible();
    await expect(errorBanner).toBeVisible();
    await expect(appRow.locator("[data-ft-vcs-status]")).toHaveCount(0);

    // Subsequent refresh succeeds -> error banner clears and fresh "A" badge renders.
    const callsBeforeRetry = vcsCalls;
    vcsMode = "added";
    await page.locator("[data-ft-vcs-status-retry]").click();

    await expect.poll(() => vcsCalls).toBeGreaterThan(callsBeforeRetry);
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);
    await expect(appRow.locator('[data-ft-vcs-status="A"]')).toHaveText("A");
  });

  test("FileTree ignores stale in-flight get_vcs_status response/error after switching targets", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    type PendingVcs = {
      sessionKey: string;
      reply: (data: unknown) => void;
      fail: (code: string, message: string) => void;
    };
    const pendingA: PendingVcs[] = [];
    const pendingB: PendingVcs[] = [];
    let holdSessionAVcs = false;
    let holdSessionBVcs = false;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              makeSessionSummary("ft24-a", "FileTree R24 A", "/repo/r24-a"),
              makeSessionSummary("ft24-b", "FileTree R24 B", "/repo/r24-b"),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          if (req.session_key === "local:ft24-b") {
            return reply(makeView("local:ft24-b", "FileTree R24 B", "/repo/r24-b"));
          }
          return reply(makeView("local:ft24-a", "FileTree R24 A", "/repo/r24-a"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-ft24", stream_name: "fs:watch:w-ft24" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ applied: true });
        }
        if (req.type === "get_vcs_status") {
          if (req.session_key === "local:ft24-a" && holdSessionAVcs) {
            pendingA.push({ sessionKey: req.session_key, reply, fail });
            return;
          }
          if (req.session_key === "local:ft24-b" && holdSessionBVcs) {
            pendingB.push({ sessionKey: req.session_key, reply, fail });
            return;
          }
          if (req.session_key === "local:ft24-b") {
            return reply({ files: [{ path: "src/app.ts", status: "modified" }] });
          }
          return reply({ files: [{ path: "src/app.ts", status: "deleted" }] });
        }
        if (req.type === "fs_list") {
          const rel = req.rel_path ?? "";
          if (rel === "") {
            return reply({
              entries: [{ name: "src", rel_path: "src", kind: "dir", size: 0 }],
            });
          }
          if (rel === "src") {
            return reply({
              entries: [{ name: "app.ts", rel_path: "src/app.ts", kind: "file", size: 12 }],
            });
          }
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for FileTree R24 A.")).toBeVisible();

    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await page.locator('[data-tree-path="src"]').click();
    const appRow = page.locator('[data-tree-path="src/app.ts"]');
    await expect(appRow.locator('[data-ft-vcs-status="D"]')).toHaveText("D");

    // Visit session B once so its right sidebar, directory expansion & cached Modified badge are established.
    await page.getByText("FileTree R24 B").first().click();
    await expect(page.getByText("Answer for FileTree R24 B.")).toBeVisible();
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await page.locator('[data-tree-path="src"]').click();
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");

    // Switch back to session A with get_vcs_status held in-flight, then switch to session B
    // (also holding B's queued refresh) before A's request settles.
    holdSessionAVcs = true;
    holdSessionBVcs = true;
    await page.getByText("FileTree R24 A").first().click();
    await expect(page.getByText("Answer for FileTree R24 A.")).toBeVisible();
    await expect.poll(() => pendingA.length).toBe(1);

    await page.getByText("FileTree R24 B").first().click();
    await expect(page.getByText("Answer for FileTree R24 B.")).toBeVisible();
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");

    // Reject session A's stale in-flight request while B's queued refresh is still pending:
    // session B's cached "M" badge must NOT be clobbered and no error banner may appear.
    pendingA.shift()!.fail("vcs_error", "stale session A error");
    await expect.poll(() => pendingB.length).toBe(1);
    await page.waitForTimeout(100);
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");
    pendingB.shift()!.reply({ files: [{ path: "src/app.ts", status: "modified" }] });
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");

    // Repeat with a stale in-flight success from session A (status: "deleted") while B's
    // queued refresh is still pending: session B must not be clobbered with A's "D" badge.
    await page.getByText("FileTree R24 A").first().click();
    await expect(page.getByText("Answer for FileTree R24 A.")).toBeVisible();
    await expect.poll(() => pendingA.length).toBe(1);

    await page.getByText("FileTree R24 B").first().click();
    await expect(page.getByText("Answer for FileTree R24 B.")).toBeVisible();
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");

    pendingA.shift()!.reply({ files: [{ path: "src/app.ts", status: "deleted" }] });
    await expect.poll(() => pendingB.length).toBe(1);
    await page.waitForTimeout(100);
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");
    pendingB.shift()!.reply({ files: [{ path: "src/app.ts", status: "modified" }] });
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");
  });

  test("FileTree ignores in-flight get_vcs_status settling after unmount without corrupting cache or launching follow-up refresh", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    type PendingVcs = {
      reply: (data: unknown) => void;
      fail: (code: string, message: string) => void;
    };
    const pendingVcs: PendingVcs[] = [];
    let holdVcs = false;
    let vcsCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("ft26", "FileTree R26", "/repo/r26")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:ft26", "FileTree R26", "/repo/r26"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-ft26", stream_name: "fs:watch:w-ft26" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ applied: true });
        }
        if (req.type === "get_vcs_status") {
          vcsCalls += 1;
          if (holdVcs) {
            pendingVcs.push({ reply, fail });
            return;
          }
          return reply({ files: [{ path: "src/app.ts", status: "modified" }] });
        }
        if (req.type === "fs_list") {
          const rel = req.rel_path ?? "";
          if (rel === "") {
            return reply({
              entries: [{ name: "src", rel_path: "src", kind: "dir", size: 0 }],
            });
          }
          if (rel === "src") {
            return reply({
              entries: [{ name: "app.ts", rel_path: "src/app.ts", kind: "file", size: 12 }],
            });
          }
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for FileTree R26.")).toBeVisible();

    // Mount FileTree and establish cached Modified badge for src/app.ts.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await page.locator('[data-tree-path="src"]').click();
    const appRow = page.locator('[data-tree-path="src/app.ts"]');
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");

    // Hold subsequent get_vcs_status calls, trigger one in-flight request, then trigger a
    // second refresh while in-flight so vcsPending becomes true in the mounted instance.
    holdVcs = true;
    await page.locator('button[aria-label="Refresh files"]').click();
    await expect.poll(() => pendingVcs.length).toBe(1);
    await page.locator('button[aria-label="Refresh files"]').click();
    const callsBeforeUnmount1 = vcsCalls;

    // Unmount FileTree before the in-flight request settles.
    await page.getByRole("button", { name: "Close Files" }).click();
    await expect(page.locator("[data-file-tree]")).toHaveCount(0);

    // Resolve the stale in-flight request with a different status ("deleted"):
    // disposed instance must neither launch a follow-up refresh nor overwrite vcsStatusCache.
    pendingVcs.shift()!.reply({ files: [{ path: "src/app.ts", status: "deleted" }] });
    await page.waitForTimeout(150);
    expect(vcsCalls).toBe(callsBeforeUnmount1);
    expect(pendingVcs.length).toBe(0);

    // Remount FileTree while its fresh get_vcs_status is still held pending:
    // cached "M" badge must remain intact (not corrupted to "D").
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await expect.poll(() => pendingVcs.length).toBe(1);
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);

    // Queue a pending refresh on this second mounted instance, then unmount it before its
    // in-flight request rejects.
    await page.locator('button[aria-label="Refresh files"]').click();
    const callsBeforeUnmount2 = vcsCalls;

    await page.getByRole("button", { name: "Close Files" }).click();
    await expect(page.locator("[data-file-tree]")).toHaveCount(0);

    // Reject the stale in-flight request from the disposed instance:
    // must neither launch a follow-up refresh nor evict vcsStatusCache.
    pendingVcs.shift()!.fail("vcs_error", "stale error after unmount");
    await page.waitForTimeout(150);
    expect(vcsCalls).toBe(callsBeforeUnmount2);
    expect(pendingVcs.length).toBe(0);

    // Remount FileTree while its fresh get_vcs_status is held pending:
    // cached "M" badge must still be present with no error banner.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await expect.poll(() => pendingVcs.length).toBe(1);
    await expect(appRow.locator('[data-ft-vcs-status="M"]')).toHaveText("M");
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);

    // Resolving the active mounted instance's request updates the badge cleanly.
    pendingVcs.shift()!.reply({ files: [{ path: "src/app.ts", status: "added" }] });
    await expect(appRow.locator('[data-ft-vcs-status="A"]')).toHaveText("A");
    await expect(page.locator("[data-ft-vcs-status-error]")).toHaveCount(0);
  });
});
