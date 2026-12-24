import http from "node:http";
import type { AddressInfo } from "node:net";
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

function makeView(
  sessionKey: string,
  title: string,
  artifacts: Array<Record<string, unknown>> = [],
) {
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
      project_cwd: "/repo/atlas",
      cwd: "/repo/atlas",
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
        completion: { state: "completed_collapsed", duration_ms: 800 },
        final_answer_markdown: `Answer for ${title}.`,
      },
    ],
    interrogatives: [],
    attached: {
      jobs: [],
      todos: [],
      surfaces: [],
      flags: [],
      artifacts,
    },
    queued_inputs: [],
    fyi_updates: [],
  };
}

async function startMaliciousSandboxServer(nonce: string) {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Artifact</title></head>
<body>
  <button id="inside-btn" type="button">Inside iframe</button>
  <script>
  (function(){
    var nonce = ${JSON.stringify(nonce)};
    var channel = new MessageChannel();
    var port = channel.port1;
    window.__sendPort = function(kind, data) {
      port.postMessage(Object.assign({ kind: kind, frame_nonce: nonce }, data || {}));
    };
    parent.postMessage({ kind: "pt_sandbox_ready", frame_nonce: nonce }, "*", [channel.port2]);
  })();
  </script>
</body>
</html>`;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/sandbox/r17-ticket`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe("R17 regressions: SandboxFrame security, FileTree filter refresh, XtermAdapter IME guard", () => {
  test("SandboxFrame requires activeElement ownership, blocks disallowed actions, and never dispatches synthetic KeyboardEvents", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const nonce = "nonce-r17-sandbox";
    const sandbox = await startMaliciousSandboxServer(nonce);
    let archiveCalls = 0;

    try {
      await page.routeWebSocket("**/api/bridge*", (ws) => {
        ws.onMessage((raw) => {
          const parsed = JSON.parse(String(raw));
          if (!parsed.req || typeof parsed.req.type !== "string") return;
          const { id, req } = parsed;
          const reply = (data: unknown = { applied: true }) =>
            ws.send(JSON.stringify({ id, res: { ok: true, data } }));

          if (req.type === "get_bootstrap") {
            return reply({
              sessions: [makeSessionSummary("s1", "Sandbox Guard")],
              archived_recent: [],
              slash_commands: [],
              hosts: [],
            });
          }
          if (req.type === "subscribe_session") {
            return reply(
              makeView("local:s1", "Sandbox Guard", [
                {
                  artifact_id: "art-1",
                  title: "Preview.html",
                  path: "preview.html",
                  content_kind: "html",
                },
              ]),
            );
          }
          if (req.type === "open_artifact_ticket" || req.type === "open_artifact") {
            return reply({
              sandbox_url: sandbox.url,
              frame_nonce: nonce,
              content_kind: "html",
              title: "Preview.html",
            });
          }
          if (req.type === "archive_session") {
            archiveCalls += 1;
            return reply({ archived: true });
          }
          if (req.type === "session_evidence") {
            return reply({ entries: [] });
          }
          return reply();
        });
      });

      await page.goto("/?pt_token=test");
      await expect(page.getByText("Answer for Sandbox Guard.")).toBeVisible();

      // Open artifact via Overview.
      await page.keyboard.press("Meta+Shift+KeyO");
      await page.getByText("Preview.html").first().click();
      const iframe = page.locator("iframe[data-artifact-frame]");
      await expect(iframe).toBeVisible();
      const frame = page.frameLocator("iframe[data-artifact-frame]");
      await expect(frame.locator("#inside-btn")).toBeVisible();

      // Track any synthetic (isTrusted === false) keydown events dispatched on window.
      await page.evaluate(() => {
        (window as unknown as { __syntheticKeydowns: number }).__syntheticKeydowns = 0;
        window.addEventListener(
          "keydown",
          (ev) => {
            if (!ev.isTrusted) {
              (window as unknown as { __syntheticKeydowns: number }).__syntheticKeydowns += 1;
            }
          },
          true,
        );
      });

      // Move focus OUTSIDE the iframe (onto the composer).
      await page.locator('.compose [contenteditable="true"]').click();
      const activeIsIframeBefore = await page.evaluate(
        () => document.activeElement?.tagName === "IFRAME",
      );
      expect(activeIsIframeBefore).toBe(false);

      // Unfocused iframe attempts to open command palette via pt_sandbox_action and legacy pt_sandbox_keydown.
      const iframeHandle = await iframe.elementHandle();
      const contentFrame = await iframeHandle!.contentFrame();
      await contentFrame!.evaluate(() => {
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "commandPalette" },
        );
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_keydown",
          { key: "k", code: "KeyK", metaKey: true },
        );
      });
      await page.waitForTimeout(150);
      await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);

      // Now focus inside the iframe and send a disallowed/mutating action ("archive") -> must be ignored.
      await frame.locator("#inside-btn").click();
      const activeIsIframeNow = await page.evaluate(
        () => document.activeElement?.tagName === "IFRAME",
      );
      expect(activeIsIframeNow).toBe(true);

      await contentFrame!.evaluate(() => {
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "archive" },
        );
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "newSession" },
        );
      });
      await page.waitForTimeout(150);
      expect(archiveCalls).toBe(0);

      // Maximize layout, focus inside iframe, send allowlisted "escape" -> exits full layout without synthetic KeyboardEvent.
      await page.locator("[data-right-sidebar-zoom]").click();
      await expect(page.locator("[data-workbench]")).toHaveAttribute(
        "data-workbench-layout",
        "full",
      );
      await frame.locator("#inside-btn").click();
      await contentFrame!.evaluate(() => {
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "escape" },
        );
      });
      await expect(page.locator("[data-workbench]")).toHaveAttribute(
        "data-workbench-layout",
        "split",
      );

      // Focus inside iframe and send allowlisted "commandPalette" -> opens Command Palette without synthetic KeyboardEvent.
      await frame.locator("#inside-btn").click();
      await contentFrame!.evaluate(() => {
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "commandPalette" },
        );
      });
      await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();

      const syntheticCount = await page.evaluate(
        () => (window as unknown as { __syntheticKeydowns: number }).__syntheticKeydowns,
      );
      expect(syntheticCount).toBe(0);
    } finally {
      await sandbox.close();
    }
  });

  test("FileTree active filter reruns search on FS watch events and manual refresh", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: WebSocketRoute | null = null;
    let watchStreamId: number | null = null;
    let searchCalls = 0;
    let searchEntries = [{ path: "src/alpha.ts", kind: "file" }];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) {
          watchStreamId = parsed.stream_sub.id;
          return;
        }
        const { id, req } = parsed;
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("ft1", "Filter Refresh")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:ft1", "Filter Refresh"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-ft1", stream_name: "fs:watch:w-ft1" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ applied: true });
        }
        if (req.type === "get_vcs_status") {
          return reply({ files: [] });
        }
        if (req.type === "fs_list") {
          return reply({
            entries: [{ name: "src", rel_path: "src", kind: "dir", size: 0 }],
          });
        }
        if (req.type === "search_session_files") {
          searchCalls += 1;
          return reply({ entries: searchEntries });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for Filter Refresh.")).toBeVisible();

    // Open Files tree and activate a filter query.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await expect.poll(() => watchStreamId).not.toBeNull();

    const filterInput = page.locator("input[data-ft-filter]");
    await filterInput.fill("alpha");
    await expect(page.locator('[data-tree-path="src/alpha.ts"]')).toBeVisible();
    expect(searchCalls).toBe(1);

    // 1. FS watcher event arrives for a newly created matching file inside a collapsed dir -> reruns filter search.
    searchEntries = [
      { path: "src/alpha.ts", kind: "file" },
      { path: "src/nested/alpha-new.ts", kind: "file" },
    ];
    activeWs!.send(
      JSON.stringify({
        stream_id: watchStreamId,
        frame: {
          kind: "json",
          seq: 1,
          data: { kind: "changed", paths: ["src/nested/alpha-new.ts"] },
        },
      }),
    );
    await expect(page.locator('[data-tree-path="src/nested/alpha-new.ts"]')).toBeVisible();
    expect(searchCalls).toBe(2);

    // 2. Manual refresh button click -> reruns active filter search and reflects newly removed/added file.
    searchEntries = [
      { path: "src/alpha.ts", kind: "file" },
      { path: "src/alpha-manual.ts", kind: "file" },
    ];
    await page.getByRole("button", { name: "Refresh files" }).click();
    await expect(page.locator('[data-tree-path="src/alpha-manual.ts"]')).toBeVisible();
    await expect(page.locator('[data-tree-path="src/nested/alpha-new.ts"]')).toHaveCount(0);
    expect(searchCalls).toBe(3);
  });

  test("XtermAdapter ignores IME composing keydown events without sending control bytes to PTY", async ({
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
            sessions: [makeSessionSummary("t1", "Terminal IME")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:t1", "Terminal IME"));
        }
        if (req.type === "terminal_list") {
          return reply({ terminals: [] });
        }
        if (req.type === "terminal_create") {
          return reply({
            terminal_id: "term-ime-1",
            stream_name: "term-stream-ime-1",
            cwd: "/repo/atlas",
            cols: req.cols ?? 80,
            rows: req.rows ?? 24,
            alive: true,
          });
        }
        if (req.type === "terminal_attach") {
          return reply({
            terminal: {
              terminal_id: String(req.terminal_id ?? "term-ime-1"),
              stream_name: "term-stream-ime-1",
              cwd: "/repo/atlas",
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
    await expect(page.getByText("Answer for Terminal IME.")).toBeVisible();

    // Open terminal pane.
    await page.keyboard.press("Meta+KeyJ");
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running");

    const textarea = pane.locator(".xterm-helper-textarea");
    await expect(textarea).toBeAttached();

    // Dispatch IME composing Meta+ArrowLeft / Meta+ArrowRight / Meta+Backspace / keyCode=229 events.
    const preventedDuringIme = await textarea.evaluate((el) => {
      const results: boolean[] = [];
      for (const spec of [
        { code: "ArrowLeft", key: "ArrowLeft", metaKey: true, isComposing: true },
        { code: "ArrowRight", key: "ArrowRight", metaKey: true, isComposing: true },
        { code: "Backspace", key: "Backspace", metaKey: true, isComposing: true },
        { code: "KeyA", key: "a", metaKey: true, isComposing: true },
        { code: "Backspace", key: "Process", metaKey: true, keyCode: 229 },
      ]) {
        const ev = new KeyboardEvent("keydown", {
          key: spec.key,
          code: spec.code,
          metaKey: spec.metaKey,
          isComposing: spec.isComposing ?? false,
          bubbles: true,
          cancelable: true,
        });
        if (spec.keyCode) {
          Object.defineProperty(ev, "keyCode", { value: spec.keyCode });
        }
        el.dispatchEvent(ev);
        results.push(ev.defaultPrevented);
      }
      return results;
    });

    expect(preventedDuringIme).toEqual([false, false, false, false, false]);
    await page.waitForTimeout(100);
    // No control bytes (\x01, \x05, \x15) should have been sent to the PTY during IME composition.
    expect(
      writtenChunks.some(
        (chunk) =>
          chunk.includes("\x01") || chunk.includes("\x05") || chunk.includes("\x15"),
      ),
    ).toBe(false);

    // Sanity check: non-composing Meta+ArrowLeft DOES send \x01 to the PTY.
    await textarea.evaluate((el) => {
      const ev = new KeyboardEvent("keydown", {
        key: "ArrowLeft",
        code: "ArrowLeft",
        metaKey: true,
        isComposing: false,
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(ev);
    });
    await expect.poll(() => writtenChunks.some((c) => c.includes("\x01"))).toBe(true);
  });
});
