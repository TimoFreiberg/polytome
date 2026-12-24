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

async function startSandboxServer(nonce: string) {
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
    url: `http://127.0.0.1:${port}/sandbox/r20-ticket`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe("R20 regressions: sandbox closeTab, Xterm IME keyCodes, FileTree coalescing, Composer drop spacing", () => {
  test("SandboxFrame rejects closeTab while allowing safe navigation actions", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const nonce = "nonce-r20-sandbox";
    const sandbox = await startSandboxServer(nonce);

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
              sessions: [makeSessionSummary("s1", "Sandbox R20")],
              archived_recent: [],
              slash_commands: [],
              hosts: [],
            });
          }
          if (req.type === "subscribe_session") {
            return reply(
              makeView("local:s1", "Sandbox R20", [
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
          if (req.type === "session_evidence") {
            return reply({ entries: [] });
          }
          return reply();
        });
      });

      await page.goto("/?pt_token=test");
      await expect(page.getByText("Answer for Sandbox R20.")).toBeVisible();

      // Open artifact via Overview.
      await page.keyboard.press("Meta+Shift+KeyO");
      await page.getByText("Preview.html").first().click();
      const iframe = page.locator("iframe[data-artifact-frame]");
      await expect(iframe).toBeVisible();
      const frame = page.frameLocator("iframe[data-artifact-frame]");
      await expect(frame.locator("#inside-btn")).toBeVisible();

      // Focus inside iframe and attempt disallowed closeTab action -> must be rejected.
      await frame.locator("#inside-btn").click();
      const iframeHandle = await iframe.elementHandle();
      const contentFrame = await iframeHandle!.contentFrame();
      await contentFrame!.evaluate(() => {
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "closeTab" },
        );
      });
      await page.waitForTimeout(150);

      // Artifact tab & session must remain open and active (no closeTab executed).
      await expect(iframe).toBeVisible();
      await expect(page.getByText("Answer for Sandbox R20.")).toBeVisible();

      // Safe navigation action (commandPalette) still works when iframe is focused.
      await frame.locator("#inside-btn").click();
      await contentFrame!.evaluate(() => {
        (window as unknown as { __sendPort: (k: string, d?: Record<string, unknown>) => void }).__sendPort(
          "pt_sandbox_action",
          { action: "commandPalette" },
        );
      });
      await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
    } finally {
      await sandbox.close();
    }
  });

  test("XtermAdapter sends zero PTY bytes for composing keydowns with keyCodes 8, 13, 37, 39", async ({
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
            sessions: [makeSessionSummary("t20", "Terminal IME R20")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:t20", "Terminal IME R20"));
        }
        if (req.type === "terminal_list") {
          return reply({ terminals: [] });
        }
        if (req.type === "terminal_create") {
          return reply({
            terminal_id: "term-ime-r20",
            stream_name: "term-stream-ime-r20",
            cwd: "/repo/atlas",
            cols: req.cols ?? 80,
            rows: req.rows ?? 24,
            alive: true,
          });
        }
        if (req.type === "terminal_attach") {
          return reply({
            terminal: {
              terminal_id: String(req.terminal_id ?? "term-ime-r20"),
              stream_name: "term-stream-ime-r20",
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
    await expect(page.getByText("Answer for Terminal IME R20.")).toBeVisible();

    await page.keyboard.press("Meta+KeyJ");
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running");

    const textarea = pane.locator(".xterm-helper-textarea");
    await expect(textarea).toBeAttached();

    // Dispatch composing keydowns with real keyCodes 8 (Backspace), 13 (Enter), 37 (ArrowLeft), 39 (ArrowRight).
    const prevented = await textarea.evaluate((el) => {
      const results: boolean[] = [];
      for (const spec of [
        { key: "Backspace", code: "Backspace", keyCode: 8 },
        { key: "Enter", code: "Enter", keyCode: 13 },
        { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
        { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
      ]) {
        const ev = new KeyboardEvent("keydown", {
          key: spec.key,
          code: spec.code,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(ev, "keyCode", { value: spec.keyCode });
        Object.defineProperty(ev, "which", { value: spec.keyCode });
        el.dispatchEvent(ev);
        results.push(ev.defaultPrevented);
      }
      return results;
    });

    // Native IME must not be preventDefault'd, and ZERO bytes may be sent to PTY.
    expect(prevented).toEqual([false, false, false, false]);
    await page.waitForTimeout(150);
    expect(writtenChunks).toEqual([]);

    // Sanity check: non-composing Enter DOES send \r to PTY.
    await textarea.evaluate((el) => {
      const ev = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        isComposing: false,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev, "keyCode", { value: 13 });
      Object.defineProperty(ev, "which", { value: 13 });
      el.dispatchEvent(ev);
    });
    await expect.poll(() => writtenChunks.join("")).toContain("\r");
  });

  test("FileTree filter search is not starved by continuous FS watcher events and runs coalesced follow-up", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: WebSocketRoute | null = null;
    let watchStreamId: number | null = null;
    let searchCalls = 0;
    const pendingSearchReplies: Array<() => void> = [];
    let currentEntries = [{ path: "src/alpha-v1.ts", kind: "file" }];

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
            sessions: [makeSessionSummary("ft20", "Filter Coalesce")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:ft20", "Filter Coalesce"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-ft20", stream_name: "fs:watch:w-ft20" });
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
          const snapshot = [...currentEntries];
          pendingSearchReplies.push(() => reply({ entries: snapshot }));
          return;
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for Filter Coalesce.")).toBeVisible();

    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await expect.poll(() => watchStreamId).not.toBeNull();

    // Start filter query and wait for first RPC to be in-flight.
    const filterInput = page.locator("input[data-ft-filter]");
    await filterInput.fill("alpha");
    await expect.poll(() => searchCalls).toBe(1);

    // While RPC #1 is in-flight, fire a burst of continuous FS watcher events.
    currentEntries = [
      { path: "src/alpha-v1.ts", kind: "file" },
      { path: "src/alpha-v2.ts", kind: "file" },
    ];
    for (let seq = 1; seq <= 6; seq += 1) {
      activeWs!.send(
        JSON.stringify({
          stream_id: watchStreamId,
          frame: {
            kind: "json",
            seq,
            data: { kind: "changed", paths: [`src/churn-${seq}.ts`] },
          },
        }),
      );
      await page.waitForTimeout(30);
    }

    // RPC #1 must still be the only search sent so far (not aborted/restarted).
    expect(searchCalls).toBe(1);

    // Resolve RPC #1 -> results MUST render (not discarded!) and trigger ONE coalesced follow-up RPC #2.
    pendingSearchReplies.shift()!();
    await expect(page.locator('[data-tree-path="src/alpha-v1.ts"]')).toBeVisible();
    await expect.poll(() => searchCalls).toBe(2);

    // Resolve coalesced follow-up RPC #2 -> updated results appear, and no 3rd search runs.
    pendingSearchReplies.shift()!();
    await expect(page.locator('[data-tree-path="src/alpha-v2.ts"]')).toBeVisible();
    await page.waitForTimeout(250);
    expect(searchCalls).toBe(2);
  });

  test("Composer inserts leading space when dropping file after word in draft ending with whitespace", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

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
            sessions: [makeSessionSummary("c20", "Composer Spacing")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:c20", "Composer Spacing"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer for Composer Spacing.")).toBeVisible();

    const editor = page.locator('.compose [contenteditable="true"]');
    await editor.click();
    await page.keyboard.type("word ");

    // Place caret immediately after "word" (index 4), BEFORE the trailing space,
    // and dispatch a file URI drop event targeting that caret position.
    await editor.evaluate((el) => {
      const textNode = el.firstChild as Text;
      const r = document.createRange();
      r.setStart(textNode, 4);
      r.collapse(true);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event("selectionchange"));

      const rect = r.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.setData("text/uri-list", "file:///repo/atlas/src/app.ts");
      const ev = new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: rect.left,
        clientY: rect.top + rect.height / 2,
        dataTransfer: dt,
      });
      el.dispatchEvent(ev);
    });

    await expect(editor).toContainText("word @src/app.ts");
    const fullText = await editor.evaluate((el) => el.textContent ?? "");
    expect(fullText).toBe("word @src/app.ts ");
  });
});
