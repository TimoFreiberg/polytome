import { expect, test, type Page } from "@playwright/test";

interface MockTerminalBridge {
  sendTerminalBytes: (sessionKey: string, text: string) => void;
  sendTerminalClosed: (sessionKey: string, reason?: string) => void;
  putStoreCalls: Array<{ namespace: string; key: string; value: unknown }>;
}

async function setupMockBridge(
  p: Page,
  sessions: Array<Record<string, unknown>>,
  opts?: {
    diskFull?: boolean;
    files?: Record<string, { content: string; sha256: string }>;
  },
): Promise<MockTerminalBridge> {
  const files: Record<string, { content: string; sha256: string }> = {
    ...(opts?.files ?? {}),
  };
  const putStoreCalls: Array<{ namespace: string; key: string; value: unknown }> = [];
  let termSeq = 0;
  let streamSeq = 0;
  const activeWs: Array<{ send: (data: string) => void }> = [];
  const streamBySession = new Map<
    string,
    { terminalId: string; streamName: string; streamId?: number }
  >();
  const pendingByStreamName = new Map<string, string>();

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs.push(ws);
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      if (parsed.stream_sub) {
        const { id, stream } = parsed.stream_sub as {
          id: number;
          stream: string;
        };
        const sessionKey = pendingByStreamName.get(stream);
        if (sessionKey) {
          const rec = streamBySession.get(sessionKey);
          if (rec) rec.streamId = id;
        }
        return;
      }

      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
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
        });
      }
      if (req.type === "fs_list") {
        return reply({ entries: [] });
      }
      if (req.type === "fs_read") {
        const rel = String(req.rel_path ?? "README.md");
        const entry = files[rel];
        return reply({
          rel_path: rel,
          path: rel,
          content: entry ? entry.content : `# ${rel}\n`,
          sha256: entry ? entry.sha256 : `sha-${rel}`,
          size: (entry ? entry.content : `# ${rel}\n`).length,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        });
      }
      if (req.type === "fs_write") {
        const rel = String(req.rel_path ?? "");
        if (opts?.diskFull) return ws.send(JSON.stringify({ id, res: { ok: false, error: { code: "io_error", message: "Disk full" } } }));
        const content = String(req.content ?? "");
        const nextSha = `sha-saved-${Date.now()}`;
        files[rel] = { content, sha256: nextSha };
        return reply({
          rel_path: rel,
          sha256: nextSha,
          size: content.length,
        });
      }
      if (req.type === "diff_summary") {
        return reply({ vcs: "git", files: [], truncated: false });
      }
      if (req.type === "put_store") {
        putStoreCalls.push({
          namespace: String(req.namespace ?? ""),
          key: String(req.key ?? ""),
          value: req.value,
        });
        return reply({ applied: true });
      }
      if (req.type === "terminal_list") {
        return reply({ terminals: [] });
      }
      if (req.type === "terminal_create") {
        const sessionKey = String(req.session_key ?? "");
        const terminalId = `term-${++termSeq}`;
        const streamName = `term-stream-${termSeq}`;
        streamBySession.set(sessionKey, { terminalId, streamName });
        pendingByStreamName.set(streamName, sessionKey);
        return reply({
          terminal_id: terminalId,
          stream_name: streamName,
          cwd: "/tmp/atlas",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        const terminalId = String(req.terminal_id ?? `term-${termSeq}`);
        const streamName = terminalId.replace(/^term-/, "term-stream-");
        return reply({
          terminal: {
            terminal_id: terminalId,
            stream_name: streamName,
            cwd: "/tmp/atlas",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        });
      }
      if (
        req.type === "terminal_resize" ||
        req.type === "terminal_write" ||
        req.type === "terminal_close"
      ) {
        return reply({ applied: true });
      }
      return reply();
    });
  });

  return {
    sendTerminalBytes(sessionKey: string, text: string) {
      const rec = streamBySession.get(sessionKey);
      if (!rec || rec.streamId === undefined) {
        throw new Error(`No subscribed terminal stream for ${sessionKey}`);
      }
      const data_base64 = Buffer.from(text, "utf8").toString("base64");
      const msg = JSON.stringify({
        stream_id: rec.streamId,
        frame: { kind: "bytes", seq: ++streamSeq, data_base64 },
      });
      for (const ws of activeWs) ws.send(msg);
    },
    sendTerminalClosed(sessionKey: string, reason = "exit:0") {
      const rec = streamBySession.get(sessionKey);
      if (!rec || rec.streamId === undefined) {
        throw new Error(`No subscribed terminal stream for ${sessionKey}`);
      }
      const msg = JSON.stringify({
        stream_id: rec.streamId,
        frame: { kind: "closed", reason },
      });
      for (const ws of activeWs) ws.send(msg);
    },
    putStoreCalls,
  };
}

async function openFileTab(
  p: Page,
  sessionKey: string,
  relPath: string,
  pin = true,
) {
  await p.evaluate(
    ({ sessionKey, relPath, pin }) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { session_key: sessionKey, rel_path: relPath, pin },
        }),
      );
    },
    { sessionKey, relPath, pin },
  );
}

test.describe("Workbench tab-close parity, Terminal IME, and ContextMenu focus", () => {
  test("bulk tab close + Shift+Cmd+T restores original visual order, and background terminal auto-close uses unified transition", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    const bridge = await setupMockBridge(p, [
      {
        session_key: "local:alpha",
        session_id: "alpha",
        host_id: "local",
        title: "Alpha session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
      {
        session_key: "local:beta",
        session_id: "beta",
        host_id: "local",
        title: "Beta session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Alpha session" }),
    ).toBeVisible();

    const sidebar = p.locator("[data-right-sidebar]");
    const ctxMenu = p.locator("[data-rs-tab-context-menu]");
    const tabOrder = () =>
      sidebar
        .locator("[data-tab-id]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-tab-id")));

    // Open A, B, C, D in visual order.
    await openFileTab(p, "local:alpha", "a.ts", true);
    await openFileTab(p, "local:alpha", "b.ts", true);
    await openFileTab(p, "local:alpha", "c.ts", true);
    await openFileTab(p, "local:alpha", "d.ts", true);
    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:d.ts",
    ]);

    // 1. Close Other Tabs keeping D -> Shift+Cmd+T 3x restores exact A B C D order.
    await sidebar.locator('[data-tab-id="fs:d.ts"]').click({ button: "right" });
    await ctxMenu.locator("[data-rs-tab-menu-close-others]").click();
    await expect.poll(tabOrder).toEqual(["fs:d.ts"]);

    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual(["fs:a.ts", "fs:d.ts"]);
    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual(["fs:a.ts", "fs:b.ts", "fs:d.ts"]);
    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:d.ts",
    ]);

    // 2. Close Tabs to the Right of A -> Shift+Cmd+T 3x restores exact A B C D order.
    await sidebar.locator('[data-tab-id="fs:a.ts"]').click({ button: "right" });
    await ctxMenu.locator("[data-rs-tab-menu-close-right]").click();
    await expect.poll(tabOrder).toEqual(["fs:a.ts"]);

    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual(["fs:a.ts", "fs:b.ts"]);
    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual(["fs:a.ts", "fs:b.ts", "fs:c.ts"]);
    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:d.ts",
    ]);

    // 3. Background terminal auto-close uses the unified close transition.
    // Open Terminal in local:alpha (appended at index 4), then switch to local:beta
    // so local:alpha's Workbench unmounts before the terminal exits.
    await p.keyboard.press("Meta+KeyJ");
    const termPane = p.locator("[data-terminal-pane]");
    await expect(termPane).toBeVisible();
    await expect(termPane).toHaveAttribute("data-terminal-status", "running");
    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:d.ts",
      "terminal",
    ]);

    // Switch to Beta so Alpha's Workbench unmounts.
    await p.locator(".session", { hasText: "Beta session" }).locator("button.fill").click();
    await expect(
      p.locator(".session", { hasText: "Beta session" }),
    ).toHaveClass(/chosen/);

    // Trigger clean terminal exit for Alpha while it is in the background.
    bridge.sendTerminalClosed("local:alpha", "exit:0");

    // Verify persisted state updated via unified transition: terminal removed,
    // fallback active tab set to fs:d.ts (idx - 1), and terminal recorded in closed_tabs.
    await expect
      .poll(async () =>
        p.evaluate(() => {
          const raw = localStorage.getItem("pt:workbench:local:alpha");
          return raw ? JSON.parse(raw) : null;
        }),
      )
      .toMatchObject({
        open: true,
        layout: "split",
        active_tab_id: "fs:d.ts",
        tabs: [
          { id: "fs:a.ts" },
          { id: "fs:b.ts" },
          { id: "fs:c.ts" },
          { id: "fs:d.ts" },
        ],
        closed_tabs: [{ id: "terminal", closed_index: 4 }],
      });

    // Switch back to Alpha and verify Shift+Cmd+T reopens terminal at index 4.
    await p.locator(".session", { hasText: "Alpha session" }).locator("button.fill").click();
    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:d.ts",
    ]);
    await p.keyboard.press("Shift+Meta+KeyT");
    await expect.poll(tabOrder).toEqual([
      "fs:a.ts",
      "fs:b.ts",
      "fs:c.ts",
      "fs:d.ts",
      "terminal",
    ]);
  });

  test("dirty-tab confirmation Escape clears pending bulk-close queue, and Terminal search ignores IME Enter/Escape", async ({
    page: p,
  }) => {
    const pageErrors: string[] = [];
    p.on("pageerror", (err) => {
      const msg = String(err);
      // Ignore pre-existing xterm-addon-webgl decoration color-mix parsing error in WebKit.
      if (msg.includes("css.toColor")) return;
      pageErrors.push(msg);
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    const bridge = await setupMockBridge(
      p,
      [
        {
          session_key: "local:ime-dirty",
          session_id: "ime-dirty",
          host_id: "local",
          title: "IME & Dirty session",
          project_name: "atlas",
          project_path: "/tmp/atlas",
          activity: {},
          archive_risk: { requires_double_confirm: false, at_risk_items: [] },
          warm_cache: { state: "unknown_or_cold" },
          lifecycle: "live",
        },
      ],
      {
        diskFull: true,
        files: {
          "keep.ts": { content: "export const keep = 1;\n", sha256: "sha-keep" },
          "dirty1.ts": { content: "export const d1 = 1;\n", sha256: "sha-d1" },
          "dirty2.ts": { content: "export const d2 = 2;\n", sha256: "sha-d2" },
        },
      },
    );

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "IME & Dirty session" }),
    ).toBeVisible();

    const sidebar = p.locator("[data-right-sidebar]");
    const dirtyPrompt = p.locator("[data-dirty-close-confirm]");
    const ctxMenu = p.locator("[data-rs-tab-context-menu]");
    const tabOrder = () =>
      sidebar
        .locator("[data-tab-id]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-tab-id")));

    const makeDirty = async (relPath: string) => {
      const viewer = p.locator(`[data-file-viewer][data-file-path="${relPath}"]`);
      await expect(viewer).toBeVisible();
      await viewer.locator(".cm-content").click();
      await p.keyboard.type("// edit\n");
      await expect(sidebar.locator(`[data-tab-id="fs:${relPath}"]`)).toHaveAttribute(
        "data-dirty",
        "true",
      );
    };

    await openFileTab(p, "local:ime-dirty", "keep.ts", true);
    await openFileTab(p, "local:ime-dirty", "dirty1.ts", true);
    await makeDirty("dirty1.ts");
    await openFileTab(p, "local:ime-dirty", "dirty2.ts", true);
    await makeDirty("dirty2.ts");

    // 1. Trigger bulk close (queues dirty1.ts then dirty2.ts), then press Escape.
    await sidebar.locator('[data-tab-id="fs:keep.ts"]').click({ button: "right" });
    await ctxMenu.locator("[data-rs-tab-menu-close-others]").click();
    await expect(dirtyPrompt).toBeVisible();
    await expect(dirtyPrompt).toContainText("dirty1.ts");

    await p.keyboard.press("Escape");
    await expect(dirtyPrompt).toHaveCount(0);
    await expect.poll(tabOrder).toEqual([
      "fs:keep.ts",
      "fs:dirty1.ts",
      "fs:dirty2.ts",
    ]);

    // Closing dirty1.ts individually and discarding must NOT re-prompt for dirty2.ts
    // (proving Escape cleared the pending bulk-close queue just like Cancel).
    await sidebar
      .locator('[data-tab-id="fs:dirty1.ts"] [data-tab-close]')
      .click();
    await expect(dirtyPrompt).toBeVisible();
    await expect(dirtyPrompt).toContainText("dirty1.ts");
    await dirtyPrompt.locator("[data-dirty-close-discard]").click();
    await expect(dirtyPrompt).toHaveCount(0);
    await expect.poll(tabOrder).toEqual(["fs:keep.ts", "fs:dirty2.ts"]);

    // 2. Terminal search Enter / Escape ignore IME composition events.
    await p.keyboard.press("Meta+KeyJ");
    const termPane = p.locator("[data-terminal-pane]");
    await expect(termPane).toBeVisible();
    await expect(termPane).toHaveAttribute("data-terminal-status", "running");

    bridge.sendTerminalBytes("local:ime-dirty", "needle one\r\nneedle two\r\nneedle three\r\n");
    await expect
      .poll(async () =>
        p.evaluate(() => {
          const el = document.querySelector("[data-terminal-viewport]") as
            | (HTMLElement & { __ptGetTerminalText?: () => string })
            | null;
          return el?.__ptGetTerminalText?.() ?? "";
        }),
      )
      .toContain("needle three");

    await p.locator("[data-terminal-find-btn]").click();
    const findInput = p.locator("[data-terminal-find-input]");
    await expect(findInput).toBeVisible();
    await findInput.fill("needle");
    const findCount = p.locator("[data-terminal-find-count]");
    await expect(findCount).toContainText("/ 3");
    // Advance once with real Enter to establish an active match index.
    await findInput.press("Enter");
    const beforeIme = await findCount.textContent();

    // IME Enter (isComposing: true and keyCode: 229) must NOT advance search match.
    await findInput.evaluate((el) => {
      const ev1 = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      el.dispatchEvent(ev1);
      const ev2 = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev2, "keyCode", { value: 229 });
      el.dispatchEvent(ev2);
    });
    await expect(findCount).toHaveText(beforeIme!);

    // IME Escape (isComposing: true and keyCode: 229) must NOT close find bar.
    await findInput.evaluate((el) => {
      const ev1 = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      el.dispatchEvent(ev1);
      const ev2 = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev2, "keyCode", { value: 229 });
      el.dispatchEvent(ev2);
    });
    await expect(findInput).toBeVisible();

    // Non-IME Enter advances match; non-IME Escape closes find bar.
    await findInput.press("Enter");
    await expect(findCount).not.toHaveText(beforeIme!);
    await findInput.press("Escape");
    await expect(findInput).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("ContextMenu restores focus on Escape, supports predictable Tab/Shift+Tab, and scrolls items into view", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:ctx",
        session_id: "ctx",
        host_id: "local",
        title: "Context menu session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Context menu session" }),
    ).toBeVisible();

    await openFileTab(p, "local:ctx", "one.ts", true);
    await openFileTab(p, "local:ctx", "two.ts", true);
    await openFileTab(p, "local:ctx", "three.ts", true);

    const sidebar = p.locator("[data-right-sidebar]");
    const tabOneBtn = sidebar.locator('[data-tab-id="fs:one.ts"] [role="tab"]');
    const ctxMenu = p.locator("[data-rs-tab-context-menu]");

    // 1. Escape restores focus to the invoking control.
    await tabOneBtn.click();
    await tabOneBtn.focus();
    await expect(tabOneBtn).toBeFocused();
    await sidebar.locator('[data-tab-id="fs:one.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator('[role="menuitem"]').first()).toBeFocused();

    await p.keyboard.press("Escape");
    await expect(ctxMenu).toHaveCount(0);
    await expect(tabOneBtn).toBeFocused();

    // 2. Tab closes menu and advances focus cleanly from the invoking control (not body).
    await sidebar.locator('[data-tab-id="fs:one.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator('[role="menuitem"]').first()).toBeFocused();

    await p.keyboard.press("Tab");
    await expect(ctxMenu).toHaveCount(0);
    const afterTab = await p.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return {
        tag: el?.tagName ?? null,
        isBody: el === document.body || el === document.documentElement,
        isTabOne: el?.closest('[data-tab-id="fs:one.ts"]')?.querySelector('[role="tab"]') === el,
        inTabOne: !!el?.closest('[data-tab-id="fs:one.ts"]'),
      };
    });
    expect(afterTab.isBody).toBe(false);
    expect(afterTab.isTabOne).toBe(false);
    // Next tabbable after tabOneBtn is tabOne's close button.
    expect(afterTab.inTabOne).toBe(true);

    // 3. Shift+Tab closes menu and moves focus to the preceding tabbable element (not body).
    await tabOneBtn.focus();
    await sidebar.locator('[data-tab-id="fs:one.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator('[role="menuitem"]').first()).toBeFocused();

    await p.keyboard.press("Shift+Tab");
    await expect(ctxMenu).toHaveCount(0);
    const afterShiftTab = await p.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      const tabOne = document.querySelector('[data-tab-id="fs:one.ts"] [role="tab"]');
      return {
        isBody: el === document.body || el === document.documentElement,
        precedesTabOne:
          !!el &&
          !!tabOne &&
          Boolean(tabOne.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING),
      };
    });
    expect(afterShiftTab.isBody).toBe(false);
    expect(afterShiftTab.precedesTabOne).toBe(true);

    // 4. Scrollable ContextMenu scrolls highlighted items into view on keyboard navigation.
    await sidebar.locator('[data-tab-id="fs:one.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator('[role="menuitem"]').first()).toBeFocused();

    // Constrain menu height so the 3 items overflow vertically.
    await ctxMenu.evaluate((el) => {
      (el as HTMLElement).style.maxHeight = "48px";
    });
    const scrollMetricsBefore = await ctxMenu.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
    }));
    expect(scrollMetricsBefore.scrollHeight).toBeGreaterThan(
      scrollMetricsBefore.clientHeight,
    );
    expect(scrollMetricsBefore.scrollTop).toBe(0);

    // Press End -> last menu item is focused and scrolled into view.
    await p.keyboard.press("End");
    const afterEnd = await ctxMenu.evaluate((el) => {
      const active = document.activeElement as HTMLElement | null;
      const menuRect = el.getBoundingClientRect();
      const itemRect = active?.getBoundingClientRect();
      return {
        scrollTop: el.scrollTop,
        inMenu: !!active && el.contains(active),
        visible:
          !!itemRect &&
          itemRect.top >= menuRect.top - 1 &&
          itemRect.bottom <= menuRect.bottom + 1,
      };
    });
    expect(afterEnd.inMenu).toBe(true);
    expect(afterEnd.scrollTop).toBeGreaterThan(0);
    expect(afterEnd.visible).toBe(true);

    // Press Home -> first menu item is focused and scrolled back to top.
    await p.keyboard.press("Home");
    const afterHome = await ctxMenu.evaluate((el) => {
      const active = document.activeElement as HTMLElement | null;
      const menuRect = el.getBoundingClientRect();
      const itemRect = active?.getBoundingClientRect();
      return {
        scrollTop: el.scrollTop,
        inMenu: !!active && el.contains(active),
        visible:
          !!itemRect &&
          itemRect.top >= menuRect.top - 1 &&
          itemRect.bottom <= menuRect.bottom + 1,
      };
    });
    expect(afterHome.inMenu).toBe(true);
    expect(afterHome.scrollTop).toBeLessThan(afterEnd.scrollTop);
    expect(afterHome.visible).toBe(true);
  });

  test("Workbench marks .wb-bar-head with deep drag region and includes live shortcut in Expand right sidebar tooltip", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:wb",
        session_id: "wb",
        host_id: "local",
        title: "Deep Drag Title",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Deep Drag Title" }),
    ).toBeVisible();

    const barHead = p.locator(".workbench-bar .wb-bar-head");
    await expect(barHead).toBeVisible();
    await expect(barHead).toHaveAttribute("data-tauri-drag-region", "deep");
    await expect(barHead.locator("span.truncate")).toHaveText("Deep Drag Title");

    // Interactive buttons in .wb-actions remain outside .wb-bar-head and clickable.
    const actionsInsideHead = await barHead.locator("button").count();
    expect(actionsInsideHead).toBe(0);

    const overviewBtn = p.locator("[data-overview-trigger]");
    await expect(overviewBtn).toBeVisible();
    await expect(overviewBtn).toHaveAttribute(
      "title",
      /^Session overview \(.+\)$/,
    );

    // Ensure right sidebar is collapsed so [data-toggle-drawer] is rendered in Workbench.
    const drawerBtn = p.locator("[data-toggle-drawer]");
    await expect(drawerBtn).toBeVisible();
    await expect(drawerBtn).toHaveAttribute(
      "aria-label",
      "Expand right sidebar",
    );
    await expect(drawerBtn).toHaveAttribute(
      "title",
      /^Expand right sidebar \(.+\)$/,
    );

    // Clicking interactive workbench bar buttons still works.
    await overviewBtn.click();
    await expect(overviewBtn).toHaveAttribute("aria-expanded", "true");
    await overviewBtn.click();
    await expect(overviewBtn).toHaveAttribute("aria-expanded", "false");

    await drawerBtn.click();
    await expect(p.locator("[data-right-sidebar]")).toBeVisible();
  });

  test("ContextMenu supports prefix-buffer typeahead navigation with 500ms reset and scroll-into-view", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    await setupMockBridge(p, [
      {
        session_key: "local:ctx-typeahead",
        session_id: "ctx-typeahead",
        host_id: "local",
        title: "Typeahead session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Typeahead session" }),
    ).toBeVisible();

    // Open two pinned tabs and one preview tab so right-clicking the preview tab
    // exposes "Keep Open", "Close", and "Close Other Tabs".
    await openFileTab(p, "local:ctx-typeahead", "one.ts", true);
    await openFileTab(p, "local:ctx-typeahead", "two.ts", true);
    await openFileTab(p, "local:ctx-typeahead", "three.ts", false);

    const sidebar = p.locator("[data-right-sidebar]");
    const ctxMenu = p.locator("[data-rs-tab-context-menu]");

    await sidebar.locator('[data-tab-id="fs:three.ts"]').click({ button: "right" });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator('[role="menuitem"]').first()).toBeFocused();
    await expect(ctxMenu.locator('[role="menuitem"]').first()).toContainText("Keep open");

    // 1. Typing "c" jumps to "Close".
    await p.keyboard.press("c");
    await expect(p.locator(':focus')).toContainText(/^Close$/);

    // 2. Typing "c" again within 500ms cycles to "Close other tabs".
    await p.keyboard.press("c");
    await expect(p.locator(':focus')).toContainText("Close other tabs");

    // 3. Modifier keys (Alt/Control/Meta) do NOT trigger typeahead.
    await p.keyboard.press("Alt+k");
    await expect(p.locator(':focus')).toContainText("Close other tabs");

    // 4. After >550ms reset, typing "k" jumps back to "Keep open".
    await p.waitForTimeout(560);
    await p.keyboard.press("k");
    await expect(p.locator(':focus')).toContainText("Keep open");

    // 5. Multi-character prefix ("close o") within 500ms jumps to "Close other tabs"
    // and scrolls it into view in a constrained scrollable menu.
    await ctxMenu.evaluate((el) => {
      (el as HTMLElement).style.maxHeight = "48px";
    });
    await p.waitForTimeout(560);
    for (const ch of ["c", "l", "o", "s", "e", " ", "o"]) {
      await p.keyboard.press(ch);
    }
    await expect(p.locator(':focus')).toContainText("Close other tabs");

    const scrolled = await ctxMenu.evaluate((el) => {
      const active = document.activeElement as HTMLElement | null;
      const menuRect = el.getBoundingClientRect();
      const itemRect = active?.getBoundingClientRect();
      return {
        scrollTop: el.scrollTop,
        inMenu: !!active && el.contains(active),
        visible:
          !!itemRect &&
          itemRect.top >= menuRect.top - 1 &&
          itemRect.bottom <= menuRect.bottom + 1,
      };
    });
    expect(scrolled.inMenu).toBe(true);
    expect(scrolled.scrollTop).toBeGreaterThan(0);
    expect(scrolled.visible).toBe(true);
  });

  test("TerminalPane hides toolbar Restart button while exited banner Restart button is shown", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    await p.setViewportSize({ width: 1340, height: 870 });
    const bridge = await setupMockBridge(p, [
      {
        session_key: "local:term-restart",
        session_id: "term-restart",
        host_id: "local",
        title: "Terminal restart session",
        project_name: "atlas",
        project_path: "/tmp/atlas",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
      },
    ]);

    await p.goto("/?pt_token=test");
    await expect(
      p.locator(".session", { hasText: "Terminal restart session" }),
    ).toBeVisible();

    await p.keyboard.press(process.platform === "darwin" ? "Meta+j" : "Control+j");
    const pane = p.locator("[data-terminal-pane]");
    await expect(pane).toHaveAttribute("data-terminal-status", "running", {
      timeout: 10_000,
    });
    await expect(pane.locator("[data-terminal-restart]")).toBeVisible();
    await expect(pane.locator("[data-terminal-exited-restart]")).toHaveCount(0);

    // When process exits, only the exit banner's Restart button is shown.
    bridge.sendTerminalClosed("local:term-restart", "exit:1");
    await expect(pane).toHaveAttribute("data-terminal-status", "exited");
    await expect(pane.locator("[data-terminal-exited-restart]")).toBeVisible();
    await expect(pane.locator("[data-terminal-restart]")).toHaveCount(0);

    // Restarting from the exit banner restores running state and toolbar Restart button.
    await pane.locator("[data-terminal-exited-restart]").click();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", {
      timeout: 10_000,
    });
    await expect(pane.locator("[data-terminal-exited-restart]")).toHaveCount(0);
    await expect(pane.locator("[data-terminal-restart]")).toBeVisible();
  });
});
