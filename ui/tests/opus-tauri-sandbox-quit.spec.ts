import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type WebSocketRoute } from "@playwright/test";

function makeSessionSummary(
  id: string,
  title: string,
  overrides: Record<string, unknown> = {},
) {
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
    ...overrides,
  };
}

function makeView(
  sessionKey: string,
  title: string,
  artifacts: Array<Record<string, unknown>> = [],
) {
  return {
    session_key: sessionKey,
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
    },
    catalog: {
      models: [
        { id: "alpha", label: "Alpha Model" },
        { id: "beta", label: "Beta Model" },
        { id: "gamma", label: "Gamma Model" },
        { id: "gemini", label: "Gemini Model" },
      ],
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
        final_answer_markdown: `Selectable transcript answer for ${title}.`,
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

async function startSandboxFixtureServer(nonce: string) {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Artifact</title></head>
<body>
  <button id="inside-btn" type="button">Focus me inside iframe</button>
  <input id="inside-input" type="text" value="hello" />
  <script>
  (function(){
    var nonce = ${JSON.stringify(nonce)};
    var channel = new MessageChannel();
    var port = channel.port1;
    var send = function(kind, data){
      try { port.postMessage(Object.assign({ kind: kind, frame_nonce: nonce }, data || {})); } catch(e) {}
    };
    parent.postMessage({ kind: "pt_sandbox_ready", frame_nonce: nonce }, "*", [channel.port2]);
    var primaryOnlyActions = {
      KeyK: "commandPalette",
      KeyW: "closeTab",
      KeyL: "focusComposer",
      KeyP: "projectPicker",
      KeyB: "toggleSidebar",
      Backslash: "toggleSidebar",
      Comma: "openAppearance",
      Slash: "shortcuts",
      BracketLeft: "back",
      BracketRight: "forward",
      Equal: "zoomIn",
      Minus: "zoomOut",
      Digit0: "zoomReset"
    };
    var primaryShiftActions = {
      KeyO: "toggleOverview",
      KeyB: "toggleDrawer",
      KeyE: "openFiles",
      BracketLeft: "prevSession",
      BracketRight: "nextSession"
    };
    var primaryAltActions = { KeyB: "openReview" };
    function sandboxActionFor(e){
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) return "escape";
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === "Tab") return e.shiftKey ? "prevPane" : "nextPane";
      var primary = (e.metaKey ? 1 : 0) + (e.ctrlKey ? 1 : 0) === 1;
      if (!primary) return null;
      if (!e.altKey && !e.shiftKey) return primaryOnlyActions[e.code] || null;
      if (!e.altKey && e.shiftKey) return primaryShiftActions[e.code] || null;
      if (e.altKey && !e.shiftKey) return primaryAltActions[e.code] || null;
      return null;
    }
    window.addEventListener("keydown", function(e){
      if (!e.isTrusted || e.repeat || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      var action = sandboxActionFor(e);
      if (!action) return;
      if (action !== "escape") e.preventDefault();
      send("pt_sandbox_action", { action: action });
    });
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
    url: `http://127.0.0.1:${port}/sandbox/test-ticket`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe("Opus Tauri / Sandbox / RightSidebar / Select / Keys parity", () => {
  test("sandbox iframe forwards allowlisted shortcuts & Escape, and clicking iframe closes Select on window blur", async ({
    page,
  }) => {
    const nonce = "nonce-sandbox-shortcuts-1";
    const sandbox = await startSandboxFixtureServer(nonce);

    try {
      await page.routeWebSocket("**/api/bridge*", (ws) => {
        ws.onMessage((raw) => {
          const { id, req } = JSON.parse(String(raw));
          if (!req || typeof req.type !== "string") return;
          const reply = (data: unknown = { applied: true }) =>
            ws.send(JSON.stringify({ id, res: { ok: true, data } }));

          if (req.type === "get_bootstrap") {
            return reply({
              sessions: [makeSessionSummary("s1", "Sandbox Session")],
              archived_recent: [],
              slash_commands: [],
              hosts: [],
            });
          }
          if (req.type === "subscribe_session") {
            return reply(
              makeView("local:s1", "Sandbox Session", [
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
      await expect(
        page.getByText("Selectable transcript answer for Sandbox Session."),
      ).toBeVisible();

      // Open Settings -> Notifications tab to test Select typeahead + window blur close.
      await page.keyboard.press("Meta+Comma");
      await page.getByRole("tab", { name: "Notifications" }).click();
      const soundSelect = page
        .locator('[role="dialog"] button[role="combobox"]')
        .first();
      await expect(soundSelect).toBeVisible();
      await soundSelect.click();
      const selectMenu = page.locator("[data-pt-select-menu]");
      await expect(selectMenu).toBeVisible();

      // Typeahead navigation inside Select: jump to an option by typing its prefix,
      // then verify the 500ms buffer reset lets a fresh prefix jump elsewhere.
      const options = await selectMenu.locator('[role="option"]').allTextContents();
      const targetIdx = options.findIndex((txt, i) => i > 0 && /^[A-Za-z]/.test(txt.trim()));
      if (targetIdx >= 0) {
        const prefix = options[targetIdx].trim().slice(0, 2);
        await page.keyboard.type(prefix);
        const focusedOpt = selectMenu.locator('[role="option"][data-kbd-focus="true"]');
        await expect(focusedOpt).toBeVisible();
        const focusedText = (await focusedOpt.textContent())?.trim().toLowerCase() ?? "";
        expect(focusedText.startsWith(prefix.toLowerCase())).toBe(true);

        const secondIdx = options.findIndex(
          (txt, i) =>
            i !== targetIdx &&
            /^[A-Za-z]/.test(txt.trim()) &&
            txt.trim()[0].toLowerCase() !== prefix[0].toLowerCase(),
        );
        if (secondIdx >= 0) {
          await page.waitForTimeout(550);
          const secondPrefix = options[secondIdx].trim().slice(0, 2);
          await page.keyboard.type(secondPrefix);
          const secondFocused = (
            await selectMenu.locator('[role="option"][data-kbd-focus="true"]').textContent()
          )?.trim().toLowerCase() ?? "";
          expect(secondFocused.startsWith(secondPrefix.toLowerCase())).toBe(true);
        }
      }

      // Window blur (e.g. clicking into an iframe) immediately closes the open Select menu.
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await expect(selectMenu).toBeHidden();

      // Close Appearance modal.
      await page.keyboard.press("Escape");
      await expect(page.locator('[role="dialog"]')).toHaveCount(0);

      // Open the HTML artifact directly by triggering the artifact opener via Overview or pane button.
      await page.keyboard.press("Meta+Shift+KeyO");
      const artifactCard = page.getByText("Preview.html").first();
      await expect(artifactCard).toBeVisible();
      await artifactCard.click();

      const iframe = page.locator("iframe[data-artifact-frame]");
      await expect(iframe).toBeVisible();
      const frame = page.frameLocator("iframe[data-artifact-frame]");
      await expect(frame.locator("#inside-btn")).toBeVisible();

      // Maximize right sidebar to full layout, then focus inside iframe and press Escape -> exits full layout!
      await page.locator("[data-right-sidebar-zoom]").click();
      await expect(page.locator("[data-workbench]")).toHaveAttribute(
        "data-workbench-layout",
        "full",
      );

      await frame.locator("#inside-btn").click();
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-workbench]")).toHaveAttribute(
        "data-workbench-layout",
        "split",
      );

      // Focus inside iframe again and press Meta+K -> opens Command Palette!
      await frame.locator("#inside-btn").click();
      await page.keyboard.press("Meta+KeyK");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      await expect(palette).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0);
    } finally {
      await sandbox.close();
    }
  });

  test("dirty alertdialog focuses Save & close and restores focus on Cancel, quit guard prompts, mouse nav & contextmenu work", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    const dirtyCounts: number[] = [];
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
            sessions: [
              makeSessionSummary("s1", "First Session"),
              makeSessionSummary("s2", "Second Session"),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          const title =
            req.session_key === "local:s2" ? "Second Session" : "First Session";
          return reply(makeView(req.session_key, title));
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
          dirtyCounts.push(req.count);
          return reply({ applied: true });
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
      page.getByText("Selectable transcript answer for First Session."),
    ).toBeVisible();

    // 1. Mouse Back / Forward buttons (button 3 / button 4).
    await page.locator('.sidebar .session.row[data-session-id="local:s2"]').click();
    await expect(
      page.getByText("Selectable transcript answer for Second Session."),
    ).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new MouseEvent("mousedown", { button: 3, bubbles: true, cancelable: true }),
      );
    });
    await expect(
      page.getByText("Selectable transcript answer for First Session."),
    ).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new MouseEvent("mousedown", { button: 4, bubbles: true, cancelable: true }),
      );
    });
    await expect(
      page.getByText("Selectable transcript answer for Second Session."),
    ).toBeVisible();

    // 2. WebKit contextmenu suppression outside editable fields & non-empty selections.
    const nonEditablePrevented = await page.evaluate(() => {
      const target = document.querySelector(".workbench-bar")!;
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(nonEditablePrevented).toBe(true);

    const editablePrevented = await page.evaluate(() => {
      const target = document.querySelector('.compose [contenteditable="true"]')!;
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(editablePrevented).toBe(false);

    const selectionPrevented = await page.evaluate(() => {
      const p = document.querySelector(".prose p")!;
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      p.dispatchEvent(ev);
      sel.removeAllRanges();
      return ev.defaultPrevented;
    });
    expect(selectionPrevented).toBe(false);

    // Custom app context menu on session row still works.
    await page
      .locator('.sidebar .session.row[data-session-id="local:s1"]')
      .click({ button: "right" });
    await expect(page.locator("[data-session-context-menu]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-session-context-menu]")).toHaveCount(0);

    // 3. Open notes.txt, verify .rs-tabbar & .rs-tabs drag region + double-click behavior.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator('[data-tree-key="notes.txt"]')).toBeVisible();
    await page.locator('[data-tree-key="notes.txt"]').dblclick();
    const cmContent = page.locator(".cm-content").first();
    await expect(cmContent).toBeVisible();

    await expect(page.locator(".rs-tabbar")).toHaveAttribute(
      "data-tauri-drag-region",
      "",
    );
    await expect(page.locator(".rs-tabs")).toHaveAttribute(
      "data-tauri-drag-region",
      "",
    );

    // Double-clicking empty .rs-tabbar must NOT toggle pane zoom (reserved for window zoom).
    await page.waitForTimeout(650);
    const tabbarBox = await page.locator(".rs-tabbar").boundingBox();
    expect(tabbarBox).not.toBeNull();
    await page.mouse.dblclick(tabbarBox!.x + tabbarBox!.width - 110, tabbarBox!.y + tabbarBox!.height / 2);
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "split",
    );

    // Double-clicking a pinned tab toggles pane zoom.
    await page.locator('[data-tab-id="fs:notes.txt"] .rs-tab-btn').dblclick();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );
    await page.locator('[data-tab-id="fs:notes.txt"] .rs-tab-btn').dblclick();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "split",
    );

    // 4. Make notes.txt dirty and test RightSidebar alertdialog focus + restore.
    await cmContent.click();
    await page.keyboard.type(" edited");
    await expect(page.locator('[data-tab-id="fs:notes.txt"]')).toHaveAttribute(
      "data-dirty",
      "true",
    );
    await expect.poll(() => dirtyCounts.at(-1)).toBe(1);

    // Press Meta+W to trigger unsaved-changes alertdialog.
    await page.keyboard.press("Meta+KeyW");
    const dirtyDialog = page.locator("[data-dirty-close-confirm]");
    await expect(dirtyDialog).toBeVisible();

    // Focus must move to "Save & close" so typing does not edit the file underneath.
    await expect(page.locator("[data-dirty-close-save]")).toBeFocused();
    const textBeforeTyping = await cmContent.textContent();
    await page.keyboard.type("xyz");
    expect(await cmContent.textContent()).toBe(textBeforeTyping);

    // Clicking Cancel closes alertdialog and restores focus to .cm-content.
    await page.locator("[data-dirty-close-cancel]").click();
    await expect(dirtyDialog).toBeHidden();
    await expect(cmContent).toBeFocused();

    // 5. Quit guard: beforeunload prevents unload, and requestQuit opens confirmation modal.
    const unloadPrevented = await page.evaluate(() => {
      const ev = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(unloadPrevented).toBe(true);

    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    const quitModal = page.locator("[data-quit-confirm-modal]");
    await expect(quitModal).toBeVisible();
    await expect(quitModal).toContainText("notes.txt");
    await expect(page.locator("[data-quit-save]")).toBeFocused();

    // Clicking Discard & quit clears dirty buffers and calls confirm_quit RPC.
    await page.locator("[data-quit-discard]").click();
    await expect(quitModal).toBeHidden();
    await expect.poll(() => confirmQuitCalls).toBe(1);
  });
});
