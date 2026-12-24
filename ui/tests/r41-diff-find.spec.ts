import { expect, test, type Page } from "@playwright/test";

const SESSION_KEY = "local:r41";

const SESSIONS = [
  {
    session_key: SESSION_KEY,
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r41",
    project_path: "/tmp/r41-demo",
    project_name: "r41-demo",
    title: "R41 Regression Test",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  },
];

function makeDiffDoc() {
  return {
    spec_label: "trunk()..@",
    resolved_from_commit: "aaa111",
    resolved_to_commit: "bbb222",
    commits: [],
    files: [
      {
        path: "src/r41_demo.ts",
        status: "modified",
        mode_changed: false,
        additions: 0,
        deletions: 2,
        hunks: [
          {
            header: "@@ -1,6 +1,4 @@",
            lines: [
              {
                kind: "context",
                old_line: 1,
                new_line: 1,
                text: "export function demo(x: number) {",
              },
              {
                kind: "del",
                old_line: 2,
                new_line: null,
                text: "  const removedOne = 1;",
              },
              {
                kind: "del",
                old_line: 3,
                new_line: null,
                text: "  const removedTwo = 2;",
              },
              {
                kind: "context",
                old_line: 4,
                new_line: 2,
                text: "  const keptA = x + 1;",
              },
              {
                kind: "context",
                old_line: 5,
                new_line: 3,
                text: "  const keptB = keptA * 2;",
              },
              {
                kind: "context",
                old_line: 6,
                new_line: 4,
                text: "  return keptB;",
              },
            ],
          },
        ],
      },
    ],
  };
}

async function setupMockBridge(p: Page) {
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
          client_epoch: 1,
          sessions: SESSIONS,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          header: {
            title: "R41 Regression Test",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/r41-demo",
            project_cwd: "/tmp/r41-demo",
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
      if (req.type === "list_vcs_workspaces") {
        return reply({ workspaces: [] });
      }
      if (req.type === "get_vcs_diff") {
        return reply(makeDiffDoc());
      }
      if (req.type === "fs_read") {
        const rel = String(req.rel_path ?? "src/r41_demo.ts");
        const content = rel.endsWith(".md")
          ? "# R41 Markdown\n\nSome markdown needle text here.\n"
          : "export function demo(x: number) {\n  const keptA = x + 1;\n  const keptB = keptA * 2;\n  return keptB;\n}\n";
        return reply({
          rel_path: rel,
          path: rel,
          content,
          sha256: "sha-r41",
          size: content.length,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        });
      }
      if (req.type === "terminal_list") {
        return reply({ terminals: [] });
      }
      if (req.type === "terminal_create") {
        return reply({
          terminal_id: "term-r41",
          cwd: "/tmp/r41-demo",
          cols: Number(req.cols ?? 80),
          rows: Number(req.rows ?? 24),
          stream_name: "terminal:term-r41",
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        return reply({
          terminal: {
            terminal_id: String(req.terminal_id ?? "term-r41"),
            cwd: "/tmp/r41-demo",
            cols: 80,
            rows: 24,
            stream_name: `terminal:${String(req.terminal_id ?? "term-r41")}`,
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
      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }
      return reply({ applied: true });
    });
  });
}

async function openDiffPane(p: Page) {
  await expect(p.locator("[data-composer]")).toBeVisible();
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  const diffPane = p.locator('[data-pane="jj"]');
  await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
    timeout: 15_000,
  });
  return diffPane;
}

test.describe("R41 ctx split highlight and window-level editor/terminal pane find", () => {
  test("context-only (ctx) selection retains its highlight on the right column when switching from unified to split view", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1680, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem("pt.diff.mode", "unified");
    });
    await setupMockBridge(page);
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    await page.locator("[data-right-sidebar-zoom]").click();
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");

    // Drag across two context lines whose old_line (4, 5) differs from new_line (2, 3).
    const ctxLine2 = diffPane.locator('.diff-line.ctx[data-diff-line="2"]');
    const ctxLine3 = diffPane.locator('.diff-line.ctx[data-diff-line="3"]');
    await expect(ctxLine2).toBeVisible();
    await expect(ctxLine3).toBeVisible();

    const box2 = await ctxLine2.locator(".ln-new").boundingBox();
    const box3 = await ctxLine3.locator(".ln-new").boundingBox();
    expect(box2).toBeTruthy();
    expect(box3).toBeTruthy();
    await page.mouse.move(box2!.x + box2!.width / 2, box2!.y + box2!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box3!.x + box3!.width / 2, box3!.y + box3!.height / 2, {
      steps: 5,
    });
    await page.mouse.up();

    const form = diffPane.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-diff-selection-lines", "2");
    await expect(ctxLine2).toHaveAttribute("data-diff-selected", "true");
    await expect(ctxLine3).toHaveAttribute("data-diff-selected", "true");

    // Switch to split view via Changes options menu.
    await diffPane.locator('button[title="Diff display and review options"]').click();
    await page.locator('[data-diff-mode-btn="split"]').click();
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");

    // Right column cells for new lines 2 and 3 must stay highlighted; left column cells must not.
    const rightLine2 = diffPane.locator(
      '.diff-split-cell.right[data-diff-side="new"][data-diff-line="2"]',
    );
    const rightLine3 = diffPane.locator(
      '.diff-split-cell.right[data-diff-side="new"][data-diff-line="3"]',
    );
    const rightLine4 = diffPane.locator(
      '.diff-split-cell.right[data-diff-side="new"][data-diff-line="4"]',
    );
    const leftLine4 = diffPane.locator(
      '.diff-split-cell.left[data-diff-side="old"][data-diff-line="4"]',
    );
    const leftLine5 = diffPane.locator(
      '.diff-split-cell.left[data-diff-side="old"][data-diff-line="5"]',
    );

    await expect(rightLine2).toHaveAttribute("data-diff-selected", "true");
    await expect(rightLine2).toHaveClass(/diff-line-selected/);
    await expect(rightLine3).toHaveAttribute("data-diff-selected", "true");
    await expect(rightLine3).toHaveClass(/diff-line-selected/);
    await expect(rightLine4).not.toHaveAttribute("data-diff-selected", "true");
    await expect(leftLine4).not.toHaveAttribute("data-diff-selected", "true");
    await expect(leftLine5).not.toHaveAttribute("data-diff-selected", "true");
    await expect(form).toBeVisible();

    // Switching back to unified view keeps both context rows highlighted.
    await page.locator('[data-diff-mode-btn="unified"]').click();
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await expect(diffPane.locator('.diff-line.ctx[data-diff-line="2"]')).toHaveAttribute(
      "data-diff-selected",
      "true",
    );
    await expect(diffPane.locator('.diff-line.ctx[data-diff-line="3"]')).toHaveAttribute(
      "data-diff-selected",
      "true",
    );

    expect(pageErrors).toEqual([]);
  });

  test("CodeEditor and TerminalPane receive explicit window/sibling pt-pane-find while keeping untargeted events local", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 870 });
    await setupMockBridge(page);
    await page.goto("/");

    await expect(page.locator("[data-composer]")).toBeVisible();
    await page.locator("[data-toggle-drawer]").click();
    const sidebar = page.locator("[data-right-sidebar]");
    const chatPane = page.locator('[data-pane="chat"]');

    // --- 1. CodeEditor ---
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: sessionKey,
            rel_path: "src/r41_demo.ts",
            pin: true,
          },
        }),
      );
    }, SESSION_KEY);

    const codePane = sidebar.locator('[data-pane="fs:src/r41_demo.ts"]');
    const cmContent = codePane.locator(".cm-content");
    await expect(cmContent).toBeVisible({ timeout: 15_000 });

    // Focus chat (sibling pane) and dispatch explicit { pane: "editor" } on window.
    await page.locator("[data-composer]").click();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "editor" },
        }),
      );
    });
    await expect(codePane.locator(".cm-search")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Close CodeMirror search panel.
    await page.keyboard.press("Escape");
    await expect(codePane.locator(".cm-search")).toHaveCount(0);

    // Dispatch explicit { paneId: "fs:src/r41_demo.ts" } from sibling chat pane (bubbling).
    await chatPane.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { paneId: "fs:src/r41_demo.ts" },
        }),
      );
    });
    await expect(codePane.locator(".cm-search")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(codePane.locator(".cm-search")).toHaveCount(0);

    // Untargeted pt-pane-find on window must NOT open CodeEditor search.
    await page.locator("[data-composer]").click();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: {},
        }),
      );
    });
    await expect(codePane.locator(".cm-search")).toHaveCount(0);
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Untargeted bubbling pt-pane-find from sibling chat pane must NOT open CodeEditor search.
    await chatPane.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(codePane.locator(".cm-search")).toHaveCount(0);
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Untargeted bubbling pt-pane-find originating inside CodeEditor MUST open CodeEditor search.
    await cmContent.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(codePane.locator(".cm-search")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(codePane.locator(".cm-search")).toHaveCount(0);

    // --- 2. TerminalPane ---
    await sidebar.locator("[data-rs-new-tab]").click();
    await sidebar.locator('[data-rs-action="terminal"]').click();
    const termPane = sidebar.locator("[data-terminal-pane]");
    await expect(termPane).toBeVisible({ timeout: 15_000 });

    // Focus chat and dispatch explicit { pane: "terminal" } on window.
    await page.locator("[data-composer]").click();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "terminal" },
        }),
      );
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);

    // Dispatch explicit { pane: "terminal" } from sibling chat pane (bubbling).
    await chatPane.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "terminal" },
        }),
      );
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);

    // Untargeted pt-pane-find on window must NOT open TerminalPane find.
    await page.locator("[data-composer]").click();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: {},
        }),
      );
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Untargeted bubbling pt-pane-find from sibling chat pane must NOT open TerminalPane find.
    await chatPane.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Untargeted bubbling pt-pane-find originating inside TerminalPane MUST open TerminalPane find.
    await termPane.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("direct non-bubbling pt-pane-find and dispatchPaneFindEvent sibling/untargeted routing", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 870 });
    await setupMockBridge(page);
    await page.goto("/");

    await expect(page.locator("[data-composer]")).toBeVisible();
    await page.locator("[data-toggle-drawer]").click();
    const sidebar = page.locator("[data-right-sidebar]");
    const chatPane = page.locator('[data-pane="chat"]');

    // --- 1. CodeEditor ---
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: sessionKey,
            rel_path: "src/r41_demo.ts",
            pin: true,
          },
        }),
      );
    }, SESSION_KEY);

    const codePane = sidebar.locator('[data-pane="fs:src/r41_demo.ts"]');
    await expect(codePane.locator(".cm-content")).toBeVisible({ timeout: 15_000 });

    // Direct non-bubbling CustomEvent("pt-pane-find") on codePane opens CodeEditor search.
    await page.locator("[data-composer]").click();
    await codePane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(codePane.locator(".cm-search")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(codePane.locator(".cm-search")).toHaveCount(0);

    // dispatchPaneFindEvent(chatPane, { paneId: "fs:src/r41_demo.ts" }) routes to CodeEditor without inferring pane/target from chatPane.
    const codeEvDetail = await chatPane.evaluate(async (el) => {
      const modPath = "/src/paneFind.ts";
      const { dispatchPaneFindEvent } = (await import(
        modPath
      )) as typeof import("../src/paneFind");
      const ev = dispatchPaneFindEvent(el, { paneId: "fs:src/r41_demo.ts" });
      return {
        pane: ev.detail.pane,
        paneId: ev.detail.paneId,
        targetIsUndefined: ev.detail.target === undefined,
      };
    });
    expect(codeEvDetail).toEqual({
      pane: undefined,
      paneId: "fs:src/r41_demo.ts",
      targetIsUndefined: true,
    });
    await expect(codePane.locator(".cm-search")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(codePane.locator(".cm-search")).toHaveCount(0);

    // Untargeted dispatchPaneFindEvent(chatPane) infers origin and stays local to chatPane.
    const chatEvDetail = await chatPane.evaluate(async (el) => {
      const modPath = "/src/paneFind.ts";
      const { dispatchPaneFindEvent } = (await import(
        modPath
      )) as typeof import("../src/paneFind");
      const ev = dispatchPaneFindEvent(el);
      return {
        paneIsOrigin: ev.detail.pane === el,
        targetIsOrigin: ev.detail.target === el,
      };
    });
    expect(chatEvDetail).toEqual({
      paneIsOrigin: true,
      targetIsOrigin: true,
    });
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await expect(codePane.locator(".cm-search")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // --- 2. TerminalPane ---
    await sidebar.locator("[data-rs-new-tab]").click();
    await sidebar.locator('[data-rs-action="terminal"]').click();
    const termPane = sidebar.locator("[data-terminal-pane]");
    await expect(termPane).toBeVisible({ timeout: 15_000 });

    // Direct non-bubbling CustomEvent("pt-pane-find") on termPane opens TerminalPane find.
    await page.locator("[data-composer]").click();
    await termPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);

    // dispatchPaneFindEvent(chatPane, { pane: "terminal" }) routes to TerminalPane without inferring target from chatPane.
    const termEvDetail = await chatPane.evaluate(async (el) => {
      const modPath = "/src/paneFind.ts";
      const { dispatchPaneFindEvent } = (await import(
        modPath
      )) as typeof import("../src/paneFind");
      const ev = dispatchPaneFindEvent(el, { pane: "terminal" });
      return {
        pane: ev.detail.pane,
        targetIsUndefined: ev.detail.target === undefined,
      };
    });
    expect(termEvDetail).toEqual({
      pane: "terminal",
      targetIsUndefined: true,
    });
    await expect(sidebar.locator("[data-terminal-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);

    // Untargeted dispatchPaneFindEvent(chatPane) stays local to chatPane even with TerminalPane open.
    await chatPane.evaluate(async (el) => {
      const modPath = "/src/paneFind.ts";
      const { dispatchPaneFindEvent } = (await import(
        modPath
      )) as typeof import("../src/paneFind");
      dispatchPaneFindEvent(el);
    });
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("direct paneEl pt-pane-find without explicit destination routes by ev.target pane origin over sibling focus, while window falls back to focus", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 870 });
    await setupMockBridge(page);
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const sidebar = page.locator("[data-right-sidebar]");
    const chatPane = page.locator('[data-pane="chat"]');

    // --- 1. DiffViewer <-> Transcript ---
    // Focus Transcript (sibling), dispatch direct CustomEvent("pt-pane-find") on diffPane -> opens only DiffViewer find.
    await page.locator("[data-composer]").click();
    await diffPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(diffPane.locator("[data-diff-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(diffPane.locator("[data-diff-find-bar]")).toHaveCount(0);

    // Focus DiffViewer (sibling), dispatch direct CustomEvent("pt-pane-find") on chatPane -> opens only Transcript find.
    await diffPane.locator("[data-diff-viewer]").click();
    await chatPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await expect(diffPane.locator("[data-diff-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Focus DiffViewer, dispatch window.dispatchEvent(new CustomEvent("pt-pane-find")) (no pane origin) -> focus fallback opens DiffViewer find.
    await diffPane.locator("[data-diff-viewer]").click();
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(diffPane.locator("[data-diff-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(diffPane.locator("[data-diff-find-bar]")).toHaveCount(0);

    // Focus Transcript, dispatch window.dispatchEvent(new CustomEvent("pt-pane-find")) (no pane origin) -> focus fallback opens Transcript find.
    await page.locator("[data-composer]").click();
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await expect(diffPane.locator("[data-diff-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // --- 2. MarkdownView <-> Transcript ---
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: sessionKey,
            rel_path: "README.md",
            pin: true,
          },
        }),
      );
    }, SESSION_KEY);
    const mdPane = sidebar.locator('[data-pane="fs:README.md"]');
    await expect(mdPane).toBeVisible({ timeout: 15_000 });
    const readBtn = sidebar.locator('[data-md-mode="read"]');
    if ((await readBtn.count()) > 0) {
      await readBtn.click();
    }
    const mdView = mdPane.locator("[data-markdown-view]");
    await expect(mdView).toBeVisible({ timeout: 15_000 });

    // Focus Transcript (sibling), dispatch direct CustomEvent("pt-pane-find") on mdPane -> opens only MarkdownView find.
    await page.locator("[data-composer]").click();
    await mdPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(mdPane.locator("[data-md-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(mdPane.locator("[data-md-find-bar]")).toHaveCount(0);

    // Focus MarkdownView (sibling), dispatch direct CustomEvent("pt-pane-find") on chatPane -> opens only Transcript find.
    await mdView.click();
    await chatPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await expect(mdPane.locator("[data-md-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    // Focus MarkdownView, dispatch window.dispatchEvent(new CustomEvent("pt-pane-find")) -> focus fallback opens MarkdownView find.
    await mdView.click();
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(mdPane.locator("[data-md-find-bar]")).toBeVisible();
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(mdPane.locator("[data-md-find-bar]")).toHaveCount(0);

    // --- 3. CodeEditor -> Transcript (reverse direction with focus in CodeEditor) ---
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: sessionKey,
            rel_path: "src/r41_demo.ts",
            pin: true,
          },
        }),
      );
    }, SESSION_KEY);
    const codePane = sidebar.locator('[data-pane="fs:src/r41_demo.ts"]');
    const cmContent = codePane.locator(".cm-content");
    await expect(cmContent).toBeVisible({ timeout: 15_000 });
    await cmContent.click();
    await chatPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    await expect(chatPane.locator("[data-find-bar]")).toBeVisible();
    await expect(codePane.locator(".cm-search")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(chatPane.locator("[data-find-bar]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
