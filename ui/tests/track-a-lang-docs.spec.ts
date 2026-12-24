import { expect, test, type Page } from "@playwright/test";

const PROJECT_ROOT = "/tmp/track-a-repo";

const SAMPLE_TS = [
  "export const needleAlpha = 'first needle match';",
  "export function helperOne() { return 1; }",
  "export const needleBeta = 'second needle match';",
  "export function helperTwo() { return 2; }",
  "export const needleGamma = 'third needle match';",
  "export const finalLine = 42;",
].join("\n");

const SAMPLE_MD = [
  "# Release Guide",
  "",
  "First paragraph mentions Polytome and **polytome** in mixed case.",
  "",
  "Second paragraph repeats Polytome for match stepping.",
  "",
  "```xml",
  '<config version="1"><item enabled="true">demo</item></config>',
  "```",
  "",
  "```svg",
  '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
  "```",
  "",
  "```scss",
  "$accent: #ffaa00; .card { color: $accent; }",
  "```",
  "",
  "Final paragraph mentions polytome one last time.",
].join("\n");

const SAMPLE_XML = '<project version="2"><name>polytome</name></project>\n';
const SAMPLE_SVG = '<svg viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>\n';
const SAMPLE_SCSS = "$primary: #3366ff;\n.panel { color: $primary; }\n";

function makeSessionSummary() {
  return {
    session_key: "local:track-a",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-track-a",
    project_path: PROJECT_ROOT,
    project_name: "track-a-repo",
    title: "Track A Regression",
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
  };
}

async function setupMock(page: Page) {
  const files: Record<string, { content: string; sha256: string }> = {
    "src/deep/nested/editor-target.ts": { content: SAMPLE_TS, sha256: "sha-ts-1" },
    "docs/very-long-architecture-guide-filename.md": { content: SAMPLE_MD, sha256: "sha-md-1" },
    "config/app.xml": { content: SAMPLE_XML, sha256: "sha-xml-1" },
    "assets/icon.svg": { content: SAMPLE_SVG, sha256: "sha-svg-1" },
    "styles/theme.scss": { content: SAMPLE_SCSS, sha256: "sha-scss-1" },
  };
  const writes: Array<{ rel_path: string; content: string; expected_sha256?: string }> = [];
  const openInEditorCalls: Array<{ rel_path: string; line?: number }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      const { id, req } = parsed;
      if (!req) return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [makeSessionSummary()],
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
          session_key: "local:track-a",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "Track A Regression",
            title_is_manual: false,
            starred: false,
            cwd: PROJECT_ROOT,
            project_cwd: PROJECT_ROOT,
            active_facet: "execute",
            active_model: "gpt-5.4",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          transcript: [
            {
              kind: "turn",
              turn_id: "t-1",
              generation: 1,
              prompt_id: "p-1",
              user_prompt: { text: "Show XML, SVG, and SCSS snippets", images_count: 0, attachments: [] },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: [
                "Here are the snippets:",
                "",
                "```xml",
                '<root attr="val"><child/></root>',
                "```",
                "",
                "```svg",
                '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
                "```",
                "",
                "```scss",
                "$color: #09f; .btn { background: $color; }",
                "```",
              ].join("\n"),
              completion: { state: "completed_collapsed", duration_ms: 100 },
              started_at_ms: Date.now() - 1000,
              ended_at_ms: Date.now() - 900,
            },
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        });
      }
      if (req.type === "session_evidence") {
        return reply({ session_key: "local:track-a", entries: [] });
      }
      if (req.type === "put_client_store_entry") {
        return reply({ saved: true });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply({ vcs: "git", workspaces: [] });
      }
      if (req.type === "get_vcs_status") {
        return reply({
          files: [
            { path: "assets/icon.svg", status: "modified" },
            { path: "config/app.xml", status: "modified" },
            { path: "styles/theme.scss", status: "modified" },
          ],
        });
      }
      if (req.type === "get_vcs_diff") {
        return reply({
          spec_label: "@",
          files: [
            {
              path: "assets/icon.svg",
              status: "modified",
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,1 +1,1 @@",
                  old_start: 1,
                  old_lines: 1,
                  new_start: 1,
                  new_lines: 1,
                  lines: [
                    { kind: "del", old_line: 1, new_line: null, text: '<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>' },
                    { kind: "add", old_line: null, new_line: 1, text: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>' },
                  ],
                },
              ],
            },
            {
              path: "config/app.xml",
              status: "modified",
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,1 +1,1 @@",
                  old_start: 1,
                  old_lines: 1,
                  new_start: 1,
                  new_lines: 1,
                  lines: [
                    { kind: "del", old_line: 1, new_line: null, text: '<app mode="dev"/>' },
                    { kind: "add", old_line: null, new_line: 1, text: '<app mode="prod"/>' },
                  ],
                },
              ],
            },
            {
              path: "styles/theme.scss",
              status: "modified",
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,1 +1,1 @@",
                  old_start: 1,
                  old_lines: 1,
                  new_start: 1,
                  new_lines: 1,
                  lines: [
                    { kind: "del", old_line: 1, new_line: null, text: "$bg: #111;" },
                    { kind: "add", old_line: null, new_line: 1, text: "$bg: #222;" },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (req.type === "fs_read") {
        const entry = files[req.rel_path];
        if (!entry) return fail("not_found", `Missing ${req.rel_path}`);
        return reply({
          rel_path: req.rel_path,
          content: entry.content,
          size: entry.content.length,
          sha256: entry.sha256,
          encoding: "utf-8",
          truncated: false,
        });
      }
      if (req.type === "fs_write") {
        writes.push({
          rel_path: req.rel_path,
          content: req.content,
          expected_sha256: req.expected_sha256,
        });
        const nextSha = `sha-write-${writes.length}`;
        files[req.rel_path] = { content: req.content, sha256: nextSha };
        return reply({ rel_path: req.rel_path, size: req.content.length, sha256: nextSha });
      }
      if (req.type === "fs_watch_start") {
        return reply({ watch_id: `w-${id}`, stream_name: `watch-${id}` });
      }
      if (req.type === "fs_watch_stop") {
        return reply({ stopped: true });
      }
      if (req.type === "open_in_editor") {
        openInEditorCalls.push({ rel_path: req.rel_path, line: req.line });
        return reply({ opened: true });
      }
      if (req.type === "fs_list") {
        return reply({ rel_path: req.rel_path ?? "", entries: [] });
      }
      return reply({ ok: true });
    });
  });

  return { writes, openInEditorCalls };
}

async function openFile(page: Page, relPath: string) {
  await expect(page.locator('[data-turn="t-1"]')).toBeVisible();
  await page.evaluate((p) => {
    window.dispatchEvent(new CustomEvent("pt-open-file", { detail: { rel_path: p, pin: true } }));
  }, relPath);
}

test.describe("Track A: Unified Syntax Registry, Editor Shortcuts, Markdown Read Find, Responsive File Toolbar", () => {
  test("Unified syntax language registry highlights XML, SVG, and SCSS consistently across Transcript, Diff, and Editor", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await setupMock(page);
    await page.goto("/");

    // 1. Transcript fenced code blocks for xml, svg, scss are all Lezer-highlighted.
    for (const lang of ["xml", "svg", "scss"]) {
      const code = page.locator(`code.language-${lang}`).first();
      await expect(code).toBeVisible();
      await expect(code).toHaveAttribute("data-lezer-highlighted", "true");
      expect(await code.locator("span[class^='tok-']").count()).toBeGreaterThan(0);
    }

    // 2. DiffViewer highlights .xml, .svg, and .scss via the same unified registry.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();
    const diffPane = page.locator("[data-diff-viewer]");
    await expect(diffPane).toBeVisible();
    for (const path of ["assets/icon.svg", "config/app.xml", "styles/theme.scss"]) {
      const fileCard = diffPane.locator(`[data-diff-file="${path}"]`);
      await expect(fileCard).toBeVisible();
      await expect
        .poll(() => fileCard.locator("span[class*='tok-']").count())
        .toBeGreaterThan(0);
    }

    // 3. CodeEditor highlights .xml and .scss via the unified registry (.svg opens in ImageViewer).
    const editorChecks: Array<[string, string]> = [
      ["config/app.xml", "html"],
      ["styles/theme.scss", "css"],
    ];
    for (const [relPath, expectedLang] of editorChecks) {
      await openFile(page, relPath);
      const viewer = page.locator(`[data-file-viewer][data-file-path="${relPath}"]`);
      const cmHost = viewer.locator("[data-cm-editor]");
      await expect(cmHost).toHaveAttribute("data-cm-lang", expectedLang);
      await expect
        .poll(() => viewer.locator(".cm-line span[class]").count())
        .toBeGreaterThan(0);
    }

    expect(pageErrors).toEqual([]);
  });

  test("CodeEditor: Cmd+G / Shift+Cmd+G navigate Find Next/Prev, Ctrl+G opens Go to Line, and single Cmd+S saves once", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    const { writes } = await setupMock(page);
    await page.goto("/");

    await openFile(page, "src/deep/nested/editor-target.ts");
    const viewer = page.locator('[data-file-viewer][data-file-path="src/deep/nested/editor-target.ts"]');
    await expect(viewer.locator(".cm-content")).toBeVisible();

    // Open CodeMirror search with Cmd+F and search for "needle".
    await viewer.locator(".cm-content").click();
    await page.keyboard.press("Meta+f");
    const cmSearch = viewer.locator(".cm-search");
    await expect(cmSearch).toBeVisible();
    const searchInput = cmSearch.locator('input[name="search"]');
    await searchInput.fill("needle match");

    // Return focus to editor content, then press Cmd+G -> must NOT open Go-to-Line popover, must step Find Next.
    await viewer.locator(".cm-content").click();
    await page.keyboard.press("Meta+g");
    await expect(viewer.locator("[data-file-goto-popover]")).toHaveCount(0);
    await expect(viewer.locator(".cm-searchMatch-selected")).toBeVisible();

    const selectedLine1 = await viewer.evaluate(() => {
      const sel = document.querySelector('[data-file-path="src/deep/nested/editor-target.ts"] .cm-searchMatch-selected');
      return sel?.closest("[data-file-line]")?.getAttribute("data-file-line") ?? null;
    });
    await page.keyboard.press("Meta+g");
    const selectedLine2 = await viewer.evaluate(() => {
      const sel = document.querySelector('[data-file-path="src/deep/nested/editor-target.ts"] .cm-searchMatch-selected');
      return sel?.closest("[data-file-line]")?.getAttribute("data-file-line") ?? null;
    });
    expect(selectedLine1).toBeTruthy();
    expect(selectedLine2).toBeTruthy();
    expect(selectedLine2).not.toBe(selectedLine1);

    // Shift+Cmd+G steps back to previous match.
    await page.keyboard.press("Shift+Meta+g");
    const selectedLineBack = await viewer.evaluate(() => {
      const sel = document.querySelector('[data-file-path="src/deep/nested/editor-target.ts"] .cm-searchMatch-selected');
      return sel?.closest("[data-file-line]")?.getAttribute("data-file-line") ?? null;
    });
    expect(selectedLineBack).toBe(selectedLine1);

    // Close search panel, then press Ctrl+G -> opens Go-to-Line popover and jumps to line 5.
    await page.keyboard.press("Escape");
    await expect(cmSearch).toHaveCount(0);
    await page.keyboard.press("Control+g");
    const gotoPopover = viewer.locator("[data-file-goto-popover]");
    await expect(gotoPopover).toBeVisible();
    await viewer.locator("[data-file-goto-input]").fill("5");
    await viewer.locator("[data-file-goto-input]").press("Enter");
    await expect(gotoPopover).toHaveCount(0);
    await expect(viewer.locator('[data-file-line="5"]')).toHaveAttribute("data-file-line-active", "true");

    // Edit and press Cmd+S -> single save handler fires exactly ONE fs_write.
    await viewer.locator(".cm-line").first().click();
    await page.keyboard.type("// saved ");
    await expect(viewer).toHaveAttribute("data-dirty", "true");
    await page.keyboard.press("Meta+s");
    await expect.poll(() => writes.length).toBe(1);
    await expect(viewer).not.toHaveAttribute("data-dirty", "true");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.content).toContain("// saved ");

    expect(pageErrors).toEqual([]);
  });

  test("Markdown Read mode: pane-scoped Cmd+F find bar with counts, Enter/Cmd+G/Shift+Cmd+G, Aa case toggle, highlights, and Escape", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await setupMock(page);
    await page.goto("/");

    const mdPath = "docs/very-long-architecture-guide-filename.md";
    await openFile(page, mdPath);
    const viewer = page.locator(`[data-file-viewer][data-file-path="${mdPath}"]`);
    await expect(viewer).toBeVisible();

    // Switch to Read mode.
    await viewer.locator('[data-md-mode="read"]').click();
    const mdView = viewer.locator("[data-markdown-view]");
    await expect(mdView).toBeVisible();

    // Click inside Markdown Read view and press Cmd+F -> opens Markdown find bar (not Transcript find bar).
    await mdView.click({ position: { x: 24, y: 24 } });
    await page.keyboard.press("Meta+f");
    const mdFindBar = viewer.locator("[data-md-find-bar]");
    await expect(mdFindBar).toBeVisible();
    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toHaveCount(0);

    const findInput = mdFindBar.locator("[data-find-input]");
    await findInput.fill("polytome");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 4");

    // Verify CSS Custom Highlights are registered for matches.
    const highlightSizes = await page.evaluate(() => {
      const hl = (CSS as unknown as { highlights?: Map<string, { size: number }> }).highlights;
      return {
        all: hl?.get("pt-md-find")?.size ?? -1,
        current: hl?.get("pt-md-find-current")?.size ?? -1,
      };
    });
    if (highlightSizes.all !== -1) {
      expect(highlightSizes.all).toBe(4);
      expect(highlightSizes.current).toBe(1);
    }

    // Enter / Shift+Enter step matches.
    await findInput.press("Enter");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("2 / 4");
    await findInput.press("Shift+Enter");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 4");

    // Cmd+G / Shift+Cmd+G step matches.
    await page.keyboard.press("Meta+g");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("2 / 4");
    await page.keyboard.press("Shift+Meta+g");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 4");

    // Case sensitivity toggle ("polytome" lowercase matches only 2 of the 4 occurrences).
    await mdFindBar.locator("[data-find-case]").click();
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 2");

    // Escape dismisses find bar and clears highlights.
    await page.keyboard.press("Escape");
    await expect(mdFindBar).toHaveCount(0);

    // pt-pane-find custom event also opens Markdown Read find bar.
    await page.evaluate((path) => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          detail: { paneId: `fs:${path}`, sessionKey: "local:track-a" },
        }),
      );
    }, mdPath);
    await expect(mdFindBar).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(mdFindBar).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("File toolbar at 240px right-sidebar width has zero horizontal overflow and exposes secondary actions in overflow menu", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    const { openInEditorCalls } = await setupMock(page);
    await page.goto("/");

    const mdPath = "docs/very-long-architecture-guide-filename.md";
    await openFile(page, mdPath);
    const viewer = page.locator(`[data-file-viewer][data-file-path="${mdPath}"]`);
    await expect(viewer).toBeVisible();

    // Drag right sidebar resizer to its 240px minimum width.
    const resizer = page.locator("[data-workbench-resizer]");
    await expect(resizer).toBeVisible();
    const resizerBox = await resizer.boundingBox();
    expect(resizerBox).toBeTruthy();
    await page.mouse.move(
      resizerBox!.x + resizerBox!.width / 2,
      resizerBox!.y + resizerBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(1260, resizerBox!.y + resizerBox!.height / 2, { steps: 12 });
    await page.mouse.up();

    const sidebarBox = await page.locator("[data-right-sidebar]").boundingBox();
    expect(sidebarBox).toBeTruthy();
    expect(sidebarBox!.width).toBeGreaterThanOrEqual(238);
    expect(sidebarBox!.width).toBeLessThanOrEqual(246);

    const toolbar = viewer.locator(".file-bar.file-toolbar");
    await expect(toolbar).toBeVisible();
    await expect(toolbar.locator("[data-file-toolbar-overflow]")).toBeVisible();

    // Zero horizontal overflow at 240px width.
    const overflow = await toolbar.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

    // Filename, mode switch, save button, and overflow trigger all remain inside toolbar bounds.
    const toolbarBox = await toolbar.boundingBox();
    expect(toolbarBox).toBeTruthy();
    for (const sel of [
      "[data-file-crumb-name]",
      '[data-md-mode="read"]',
      '[data-md-mode="live"]',
      '[data-md-mode="source"]',
      "[data-file-save]",
      "[data-file-toolbar-overflow]",
    ]) {
      const el = toolbar.locator(sel);
      await expect(el).toBeVisible();
      const box = await el.boundingBox();
      expect(box, `control ${sel}`).toBeTruthy();
      expect(box!.x).toBeGreaterThanOrEqual(toolbarBox!.x - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(toolbarBox!.x + toolbarBox!.width + 1);
    }

    // Open the overflow menu and verify secondary actions work.
    await toolbar.locator("[data-file-toolbar-overflow]").click();
    const menu = page.locator("[data-file-toolbar-overflow-menu]");
    await expect(menu).toBeVisible();
    await expect(menu.locator("[data-file-word-wrap]")).toBeVisible();
    await expect(menu.locator("[data-file-goto-trigger]")).toContainText("⌃G");
    await expect(menu.locator("[data-copy-file-path]")).toBeVisible();
    await expect(menu.locator("[data-open-in-editor]")).toBeVisible();
    await expect(menu.locator("[data-file-refresh]")).toBeVisible();

    // Invoke Open in editor from overflow menu.
    await menu.locator("[data-open-in-editor]").click();
    await expect.poll(() => openInEditorCalls.length).toBe(1);
    expect(openInEditorCalls[0]?.rel_path).toBe(mdPath);

    // Invoke Go to line from overflow menu.
    await toolbar.locator("[data-file-toolbar-overflow]").click();
    await page.locator("[data-file-toolbar-overflow-menu] [data-file-goto-trigger]").click();
    await expect(viewer.locator("[data-file-goto-popover]")).toBeVisible();
    await page.keyboard.press("Escape");

    // Switch to Read mode at 240px: overflow menu exposes Find in document (⌘F).
    await toolbar.locator('[data-md-mode="read"]').click();
    await toolbar.locator("[data-file-toolbar-overflow]").click();
    await expect(page.locator("[data-file-toolbar-overflow-menu] [data-md-find-trigger]")).toBeVisible();
    await page.locator("[data-file-toolbar-overflow-menu] [data-md-find-trigger]").click();
    await expect(viewer.locator("[data-md-find-bar]")).toBeVisible();

    expect(pageErrors).toEqual([]);
  });
});
