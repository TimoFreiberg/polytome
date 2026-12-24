import { expect, test, type Page } from "@playwright/test";

interface MockBridge {
  menuSyncCalls: Array<Record<string, string>>;
}

async function setupMockBridge(
  p: Page,
  sessions: Array<Record<string, unknown>>,
  opts?: {
    files?: Record<string, { content: string; sha256: string }>;
  },
): Promise<MockBridge> {
  const files: Record<string, { content: string; sha256: string }> = {
    ...(opts?.files ?? {}),
  };
  const menuSyncCalls: Array<Record<string, string>> = [];
  let termSeq = 0;

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      if (parsed.stream_sub) return;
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
      if (req.type === "sync_menu_accelerators") {
        menuSyncCalls.push({ ...(req.accelerators ?? {}) });
        return reply({ applied: true });
      }
      if (req.type === "fs_list") {
        return reply({
          entries: Object.keys(files).map((rel_path) => ({
            rel_path,
            name: rel_path.split("/").pop() ?? rel_path,
            kind: "file",
            size: files[rel_path]!.content.length,
          })),
        });
      }
      if (req.type === "fs_read") {
        const rel = String(req.rel_path ?? "README.md");
        const entry = files[rel];
        const content = entry?.content ?? `// ${rel}\nexport const v = 1;\n`;
        return reply({
          rel_path: rel,
          path: rel,
          content,
          sha256: entry?.sha256 ?? "sha-default",
          size: content.length,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply({ workspaces: [] });
      }
      if (req.type === "get_vcs_diff") {
        return reply({
          spec_label: "@",
          resolved_from_commit: "aaa111",
          resolved_to_commit: "bbb222",
          files: [
            {
              path: "src/app.ts",
              status: "modified",
              mode_changed: false,
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  header: "@@ -1,1 +1,2 @@",
                  lines: [
                    { kind: "context", old_line: 1, new_line: 1, text: "const x = 1;" },
                    { kind: "add", old_line: null, new_line: 2, text: "const diffNeedle = 2;" },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (req.type === "terminal_list") {
        return reply({ terminals: [] });
      }
      if (req.type === "terminal_create") {
        termSeq += 1;
        return reply({
          terminal_id: `term-${termSeq}`,
          stream_name: `term-stream-${termSeq}`,
          cwd: "/tmp/repo-a",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        const tid = String(req.terminal_id ?? `term-${termSeq}`);
        return reply({
          terminal: {
            terminal_id: tid,
            stream_name: tid.replace(/^term-/, "term-stream-"),
            cwd: "/tmp/repo-a",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        });
      }
      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }
      return reply({ applied: true });
    });
  });

  return { menuSyncCalls };
}

async function openFileTab(
  p: Page,
  sessionKey: string,
  relPath: string,
  pin: boolean,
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

const SESSIONS = [
  {
    session_key: "local:sess-1",
    session_id: "sess-1",
    host_id: "local",
    title: "Session One",
    project_name: "repo-a",
    project_path: "/tmp/repo-a",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  },
  {
    session_key: "local:sess-2",
    session_id: "sess-2",
    host_id: "local",
    title: "Session Two",
    project_name: "repo-a",
    project_path: "/tmp/repo-a",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
  },
];

test.describe("Track E: RightSidebar launcher, keys alignment, find routing, and menu accelerator sync", () => {
  test("right-sidebar + button and Cmd+T open launcher when tabs are open, and web-UI labels use sentence case", async ({
    page: p,
  }) => {
    await setupMockBridge(p, SESSIONS, {
      files: {
        "a.ts": { content: "export const a = 1;\n", sha256: "sha-a" },
        "b.ts": { content: "export const b = 2;\n", sha256: "sha-b" },
      },
    });
    await p.goto("/?pt_token=test");
    await expect(p.locator(".session", { hasText: "Session One" })).toBeVisible();

    // Open two tabs (one pinned, one preview) so the right sidebar is populated.
    await openFileTab(p, "local:sess-1", "a.ts", true);
    await openFileTab(p, "local:sess-1", "b.ts", false);

    const sidebar = p.locator("[data-right-sidebar]");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.locator("[data-rs-empty]")).toHaveCount(0);

    // Verify sentence-case context menu labels on the preview tab.
    await sidebar.locator('[data-tab-id="fs:b.ts"]').click({ button: "right" });
    const ctxMenu = p.locator("[data-rs-tab-context-menu]");
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.locator("[data-rs-tab-menu-keep-open]")).toHaveText("Keep open");
    await expect(ctxMenu.locator("[data-rs-tab-menu-close-others]")).toHaveText(
      "Close other tabs",
    );
    await expect(ctxMenu.locator("[data-rs-tab-menu-close-right]")).toHaveText(
      "Close tabs to the right",
    );
    await p.keyboard.press("Escape");
    await expect(ctxMenu).toHaveCount(0);

    // Click the + launcher button even while tabs are open.
    const newTabBtn = sidebar.locator("[data-rs-new-tab]");
    await expect(newTabBtn).toBeVisible();
    await expect(newTabBtn).toHaveAttribute("aria-label", "New tab");
    const tooltip = await newTabBtn.getAttribute("title");
    expect(tooltip).toMatch(/^New tab \(.+T\)$/);

    await newTabBtn.click();
    const rsEmpty = sidebar.locator("[data-rs-empty]");
    await expect(rsEmpty).toBeVisible();
    await expect(rsEmpty.locator('[data-rs-action="files"]')).toHaveText("Open file");
    await expect(rsEmpty.locator(".rs-bg-tasks-title")).toHaveText("Background tasks");

    // Pressing Escape on empty launcher search returns to the active tab.
    await expect(rsEmpty.locator("[data-rs-empty-search]")).toBeFocused();
    await p.keyboard.press("Escape");
    await expect(sidebar.locator("[data-rs-empty]")).toHaveCount(0);
    await expect(sidebar.locator('[data-tab-id="fs:b.ts"]')).toHaveClass(/active/);

    // Cmd+T opens the launcher cleanly even when tabs are open.
    await p.keyboard.press("Meta+t");
    await expect(sidebar.locator("[data-rs-empty]")).toBeVisible();

    // Clicking a tab dismisses the launcher and shows that tab.
    await sidebar.locator('[data-tab-id="fs:a.ts"] .rs-tab-btn').click();
    await expect(sidebar.locator("[data-rs-empty]")).toHaveCount(0);
    await expect(sidebar.locator('[data-tab-id="fs:a.ts"]')).toHaveClass(/active/);
  });

  test("Shift+Cmd+[ / ] switches tabs, Alt+Cmd+[ / ] switches sessions, and Cmd+F routes to focused pane", async ({
    page: p,
  }) => {
    await setupMockBridge(p, SESSIONS, {
      files: {
        "notes.md": {
          content: "# Notes\n\nSome markdown needle text here.\n",
          sha256: "sha-md",
        },
        "code.ts": {
          content: "export const codeNeedle = 42;\n",
          sha256: "sha-code",
        },
      },
    });
    await p.goto("/?pt_token=test");
    await expect(p.locator(".session", { hasText: "Session One" })).toBeVisible();

    await openFileTab(p, "local:sess-1", "notes.md", true);
    await openFileTab(p, "local:sess-1", "code.ts", true);

    const sidebar = p.locator("[data-right-sidebar]");
    await expect(sidebar.locator('[data-tab-id="fs:code.ts"]')).toHaveClass(/active/);

    // Shift+Cmd+[ switches to previous tab (notes.md); Shift+Cmd+] switches back (code.ts).
    await p.keyboard.press("Meta+Shift+BracketLeft");
    await expect(sidebar.locator('[data-tab-id="fs:notes.md"]')).toHaveClass(/active/);
    await p.keyboard.press("Meta+Shift+BracketRight");
    await expect(sidebar.locator('[data-tab-id="fs:code.ts"]')).toHaveClass(/active/);

    // 1. Cmd+F with focus in Transcript opens transcript find bar.
    await p.locator('[data-pane="chat"]').click();
    await p.keyboard.press("Meta+f");
    await expect(p.locator('[data-pane="chat"] [data-find-input]')).toBeVisible();
    await p.keyboard.press("Escape");

    // 2. Cmd+F with focus in Markdown Read view opens markdown find bar.
    await sidebar.locator('[data-tab-id="fs:notes.md"] .rs-tab-btn').click();
    await sidebar.locator('[data-md-mode="read"]').click();
    const mdView = sidebar.locator("[data-markdown-view]");
    await expect(mdView).toBeVisible();
    await mdView.click();
    await p.keyboard.press("Meta+f");
    const mdFindBar = sidebar.locator("[data-md-find-bar]");
    await expect(mdFindBar).toBeVisible();
    const mdFindInput = mdFindBar.locator("[data-find-input]");
    await mdFindInput.fill("needle");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 1");
    await p.keyboard.press("Escape");
    await expect(mdFindBar).toHaveCount(0);

    // 3. Cmd+F with focus in CodeEditor opens CodeMirror search panel.
    await sidebar.locator('[data-tab-id="fs:code.ts"] .rs-tab-btn').click();
    const codePane = sidebar.locator('[data-pane="fs:code.ts"]');
    const cmContent = codePane.locator(".cm-content");
    await expect(cmContent).toBeVisible();
    await cmContent.click();
    await p.keyboard.press("Meta+f");
    await expect(codePane.locator(".cm-search")).toBeVisible();
    await p.keyboard.press("Escape");

    // 4. Cmd+F with focus in DiffViewer opens diff content find bar.
    await sidebar.locator("[data-rs-new-tab]").click();
    await sidebar.locator('[data-rs-action="review"]').click();
    const diffPane = sidebar.locator('[data-pane="jj"]');
    await expect(diffPane).toBeVisible();
    await diffPane.click();
    await p.keyboard.press("Meta+f");
    await expect(diffPane.locator("[data-diff-find-bar]")).toBeVisible();
    await p.keyboard.press("Escape");

    // 5. Cmd+F with focus in Terminal opens terminal find bar.
    await sidebar.locator("[data-rs-new-tab]").click();
    await sidebar.locator('[data-rs-action="terminal"]').click();
    const termPane = sidebar.locator('[data-pane="terminal"]');
    await expect(termPane).toBeVisible();
    await termPane.click();
    await p.keyboard.press("Meta+f");
    await expect(termPane.locator("[data-terminal-find-input]")).toBeVisible();
    await p.keyboard.press("Escape");

    // 6. Alt+Cmd+] switches to Session Two, Alt+Cmd+[ switches back to Session One.
    await p.locator('[data-pane="chat"]').click();
    await p.keyboard.press("Meta+Alt+BracketRight");
    await expect(p.locator(".session.chosen")).toContainText("Session Two");
    await p.keyboard.press("Meta+Alt+BracketLeft");
    await expect(p.locator(".session.chosen")).toContainText("Session One");
  });

  test("sync_menu_accelerators sends live bindings on boot, clears while recording a shortcut, and restores after", async ({
    page: p,
  }) => {
    const bridge = await setupMockBridge(p, SESSIONS);
    await p.goto("/?pt_token=test");
    await expect(p.locator(".session", { hasText: "Session One" })).toBeVisible();

    // Initial boot sync includes live bindings (including newTab, find, prevPane, prevSession).
    await expect.poll(() => bridge.menuSyncCalls.length).toBeGreaterThan(0);
    const initial = bridge.menuSyncCalls[bridge.menuSyncCalls.length - 1]!;
    expect(initial.find).toMatch(/^(Meta|Ctrl)\+KeyF$/);
    expect(initial.newTab).toMatch(/^(Meta|Ctrl)\+KeyT$/);
    expect(initial.prevPane).toMatch(/^(Meta|Ctrl)\+Shift\+BracketLeft$/);
    expect(initial.nextPane).toMatch(/^(Meta|Ctrl)\+Shift\+BracketRight$/);
    expect(initial.prevSession).toMatch(/^(Meta|Ctrl)\+Alt\+BracketLeft$/);
    expect(initial.nextSession).toMatch(/^(Meta|Ctrl)\+Alt\+BracketRight$/);
    expect(initial.prevPrompt).toBe("");
    expect(initial.nextPrompt).toBe("");

    // Open Settings -> Shortcuts and click a shortcut row to enter recording mode.
    await p.keyboard.press("Meta+Slash");
    const findRow = p.locator('[data-command-id="find"]');
    await expect(findRow).toBeVisible();
    const countBeforeRecord = bridge.menuSyncCalls.length;
    await findRow.click();
    await expect(findRow).toHaveAttribute("data-recording", "true");

    // Recording mode must send an empty accelerator map so AppKit cannot hijack key capture.
    await expect.poll(() => bridge.menuSyncCalls.length).toBeGreaterThan(countBeforeRecord);
    const duringRecord = bridge.menuSyncCalls[bridge.menuSyncCalls.length - 1]!;
    expect(Object.keys(duringRecord)).toHaveLength(0);

    // Cancelling recording with Escape restores the live accelerators.
    const countBeforeCancel = bridge.menuSyncCalls.length;
    await p.keyboard.press("Escape");
    await expect(findRow).not.toHaveAttribute("data-recording", "true");
    await expect.poll(() => bridge.menuSyncCalls.length).toBeGreaterThan(countBeforeCancel);
    const afterRecord = bridge.menuSyncCalls[bridge.menuSyncCalls.length - 1]!;
    expect(afterRecord.find).toMatch(/^(Meta|Ctrl)\+KeyF$/);
  });
});
