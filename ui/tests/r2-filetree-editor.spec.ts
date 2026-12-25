import { expect, test, type Page } from "@playwright/test";

const PROJECT_ROOT = "/tmp/r2-audit-repo";

const SAMPLE_TS = [
  'export const greeting = "hello world with a very long line that should wrap when word wrap is enabled in the CodeMirror 6 editor pane";',
  "export function add(a: number, b: number) {",
  "  return a + b;",
  "}",
  "export const answer = add(20, 22);",
].join("\n");

const SAMPLE_MD = [
  "# Release Notes",
  "",
  "See [the source](src/app.ts) for details.",
  "",
  "| Name | Status |",
  "| :--- | ---: |",
  "| [Alpha](../src/deep/nested/app.ts) | Ready |",
  "| Beta | Pending |",
  "",
  "```ts",
  "export const version = 2;",
  "```",
  "",
  "Trailing paragraph with a very long line that should only wrap when the word wrap toggle is explicitly enabled in the editor toolbar.",
].join("\n");

function makeSessionSummary() {
  return {
    session_key: "local:r2",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r2",
    project_path: PROJECT_ROOT,
    project_name: "r2-audit-repo",
    title: "R2 Audit Session",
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

async function setupMock(
  page: Page,
  opts?: {
    simulateDeletedConflict?: boolean;
  },
) {
  const files: Record<string, { content: string; sha256: string }> = {
    "src/deep/nested/app.ts": { content: SAMPLE_TS, sha256: "sha-ts-1" },
    "docs/guide.md": { content: SAMPLE_MD, sha256: "sha-md-1" },
    "package.json": { content: '{"name":"demo"}\n', sha256: "sha-json-1" },
    "Cargo.toml": { content: '[package]\nname = "demo"\n', sha256: "sha-toml-1" },
  };

  let failDeletedRead = false;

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
          session_key: "local:r2",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "R2 Audit Session",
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
              user_prompt: { text: "Audit files", images_count: 0, attachments: [] },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Ready to inspect files.",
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
        return reply({ session_key: "local:r2", entries: [] });
      }
      if (req.type === "put_client_store_entry") {
        return reply({ saved: true });
      }
      if (req.type === "fs_watch_start") {
        return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
      }
      if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
        return reply({ ok: true });
      }
      if (req.type === "get_vcs_status") {
        return reply({
          files: [
            { path: "src/deep/nested/app.ts", status: "modified" },
            { path: "package.json", status: "added" },
          ],
        });
      }
      if (req.type === "get_vcs_diff") {
        return reply({
          spec_label: "@",
          files: [
            {
              path: "src/deep/nested/app.ts",
              status: "modified",
              additions: 2,
              deletions: 1,
              hunks: [],
            },
            {
              path: "package.json",
              status: "added",
              additions: 1,
              deletions: 0,
              hunks: [],
            },
          ],
        });
      }
      if (req.type === "fs_list") {
        const rel = req.rel_path ?? "";
        if (rel === "") {
          return reply({
            entries: [
              { name: "src", rel_path: "src", kind: "dir" },
              { name: "docs", rel_path: "docs", kind: "dir" },
              { name: "package.json", rel_path: "package.json", kind: "file" },
              { name: "Cargo.toml", rel_path: "Cargo.toml", kind: "file" },
              { name: "logo.png", rel_path: "logo.png", kind: "file" },
            ],
          });
        }
        if (rel === "src") {
          return reply({
            entries: [{ name: "deep", rel_path: "src/deep", kind: "dir" }],
          });
        }
        if (rel === "src/deep") {
          return reply({
            entries: [{ name: "nested", rel_path: "src/deep/nested", kind: "dir" }],
          });
        }
        if (rel === "src/deep/nested") {
          return reply({
            entries: [
              { name: "app.ts", rel_path: "src/deep/nested/app.ts", kind: "file" },
            ],
          });
        }
        if (rel === "docs") {
          return reply({
            entries: [{ name: "guide.md", rel_path: "docs/guide.md", kind: "file" }],
          });
        }
        return reply({ entries: [] });
      }
      if (req.type === "fs_read") {
        if (opts?.simulateDeletedConflict && failDeletedRead) {
          return fail("not_found", "File not found");
        }
        const entry = files[req.rel_path];
        if (!entry) return fail("not_found", "File not found");
        return reply({
          rel_path: req.rel_path,
          content: entry.content,
          sha256: entry.sha256,
          size: entry.content.length,
          truncated: false,
        });
      }
      if (req.type === "fs_write") {
        if (opts?.simulateDeletedConflict) {
          failDeletedRead = true;
          return fail("file_conflict", "file_conflict: file deleted on disk");
        }
        const nextSha = `sha-saved-${Date.now()}`;
        files[req.rel_path] = { content: req.content, sha256: nextSha };
        return reply({
          rel_path: req.rel_path,
          sha256: nextSha,
          size: req.content.length,
        });
      }
      return reply();
    });
  });
}

async function openFilesTree(page: Page) {
  await page.locator("[data-toggle-drawer]").click();
  const filesAction = page.locator('[data-rs-action="files"]');
  await expect(filesAction).toBeVisible();
  await filesAction.click();
  await expect(page.locator("[data-file-tree]")).toBeVisible();
}

test.describe("Round-2 audit: FileTree, FileViewer/CodeEditor, MarkdownView & Live Preview", () => {
  test("FileTree: per-extension icons, VCS badges, filter with Esc, Collapse All, and split Copy relative/absolute path", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __r2Copied?: string[] }).__r2Copied = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await page.goto("/");
    await openFilesTree(page);

    // Per-extension file icons
    await expect(
      page.locator('[data-tree-path="package.json"] [data-file-icon="json"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-tree-path="Cargo.toml"] [data-file-icon="config"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-tree-path="logo.png"] [data-file-icon="image"]'),
    ).toBeVisible();

    // VCS status badge on modified/added file + dir dot on src
    await expect(
      page.locator('[data-tree-path="package.json"] [data-ft-vcs-status="A"]'),
    ).toHaveText("A");
    await expect(
      page.locator('[data-tree-path="src"] [data-ft-vcs-dir-dot="true"]'),
    ).toBeVisible();

    // Expand src -> deep -> nested -> app.ts
    await page.locator('[data-tree-path="src"]').click();
    await page.locator('[data-tree-path="src/deep"]').click();
    await page.locator('[data-tree-path="src/deep/nested"]').click();
    await expect(
      page.locator('[data-tree-path="src/deep/nested/app.ts"] [data-file-icon="code"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-tree-path="src/deep/nested/app.ts"] [data-ft-vcs-status="M"]'),
    ).toHaveText("M");

    // Inline filter + Esc to clear
    const filterInput = page.locator("[data-ft-filter]");
    await filterInput.fill("app.ts");
    await expect(page.locator('[data-tree-path="src/deep/nested/app.ts"]')).toBeVisible();
    await expect(page.locator('[data-tree-path="Cargo.toml"]')).toHaveCount(0);
    await filterInput.press("Escape");
    await expect(filterInput).toHaveValue("");
    await expect(page.locator('[data-tree-path="Cargo.toml"]')).toBeVisible();

    // Split context menu: Copy relative path & Copy absolute path
    const appRow = page.locator('[data-tree-path="src/deep/nested/app.ts"]');
    await appRow.click({ button: "right" });
    const ctxMenu = page.locator("[data-ft-context-menu]");
    await expect(ctxMenu.locator("[data-ft-copy-rel-path]")).toHaveText("Copy relative path");
    await expect(ctxMenu.locator("[data-ft-copy-abs-path]")).toHaveText("Copy absolute path");
    await ctxMenu.locator("[data-ft-copy-rel-path]").click();
    await expect(ctxMenu).toBeHidden();

    await appRow.click({ button: "right" });
    await page.locator("[data-ft-copy-abs-path]").click();

    const copied = await page.evaluate(
      () => (window as unknown as { __r2Copied?: string[] }).__r2Copied ?? [],
    );
    expect(copied).toEqual([
      "src/deep/nested/app.ts",
      `${PROJECT_ROOT}/src/deep/nested/app.ts`,
    ]);

    // Collapse All button collapses expanded folders
    await page.locator("[data-ft-collapse-all]").click();
    await expect(page.locator('[data-tree-path="src/deep"]')).toHaveCount(0);
    await expect(page.locator('[data-tree-path="src"]')).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  test("FileTree: copy relative/absolute path failure surfaces clipboard notice", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error("Clipboard blocked")),
        },
      });
      document.execCommand = () => false;
    });

    await page.goto("/");
    await openFilesTree(page);

    const notice = page.locator("[data-clipboard-notice]");
    const row = page.locator('[data-tree-path="package.json"]');
    await expect(row).toBeVisible();

    await row.click({ button: "right" });
    await page.locator("[data-ft-copy-rel-path]").click();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute("role", "status");
    await expect(notice).toHaveAttribute("aria-live", "polite");
    await expect(notice).toHaveText("Couldn't copy to clipboard");

    await notice.evaluate((el) => el.remove());

    await row.click({ button: "right" });
    await page.locator("[data-ft-copy-abs-path]").click();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText("Couldn't copy to clipboard");
  });

  test("FileViewer & CodeEditor: breadcrumbs, word-wrap toggle, and Deleted on disk banner", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page, { simulateDeletedConflict: true });
    await page.goto("/");
    await openFilesTree(page);
    await page.locator('[data-tree-path="src"]').click();
    await page.locator('[data-tree-path="src/deep"]').click();
    await page.locator('[data-tree-path="src/deep/nested"]').click();
    await page.locator('[data-tree-path="src/deep/nested/app.ts"]').click();

    const viewer = page.locator('[data-file-viewer][data-file-path="src/deep/nested/app.ts"]');
    await expect(viewer).toBeVisible();

    // Clickable path breadcrumbs with non-truncating filename
    await expect(viewer.locator('[data-file-crumb-dir="src"]')).toHaveText("src");
    const deepCrumb = viewer.locator('[data-file-crumb-dir="src/deep"]');
    await expect(deepCrumb).toHaveText("deep");
    await expect(deepCrumb).toHaveAttribute("aria-label", "Reveal src/deep in file tree");
    // Empty title="" blocks native browser title inheritance from enclosing nav[title]
    await expect(deepCrumb).toHaveAttribute("title", "");
    await expect(viewer.locator("[data-file-breadcrumbs]")).toHaveAttribute(
      "title",
      "src/deep/nested/app.ts",
    );
    await expect(viewer.locator('[data-file-crumb-dir="src/deep/nested"]')).toHaveText("nested");
    await expect(viewer.locator("[data-file-crumb-name]")).toHaveText("app.ts");

    // Hovering a directory breadcrumb shows no custom tooltip popup and keeps native title blocked
    await deepCrumb.hover();
    await page.waitForTimeout(450);
    await expect(page.locator(".pt-tooltip, [data-pt-tooltip]")).toHaveCount(0);
    await expect(deepCrumb).toHaveAttribute("title", "");

    // Word wrap toggle in overflow menu reconfigures CM6 lineWrapping
    const overflowBtn = viewer.locator("[data-file-toolbar-overflow]");
    const overflowMenu = page.locator("[data-file-toolbar-overflow-menu]");
    await overflowBtn.click();
    const wrapItem = overflowMenu.locator("[data-file-word-wrap]");
    await expect(wrapItem).toHaveAttribute("aria-checked", "false");
    await expect(viewer.locator(".cm-content")).not.toHaveClass(/cm-lineWrapping/);
    await wrapItem.click();
    await expect(viewer.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
    await overflowBtn.click();
    await expect(overflowMenu.locator("[data-file-word-wrap]")).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");

    // Edit + Save triggers Deleted on disk conflict banner with zero literal "·" separators
    await viewer.locator(".cm-content").click();
    await page.keyboard.type("// edit\n");
    await page.keyboard.press("Meta+s");

    const conflictBanner = viewer.locator("[data-save-conflict-banner]");
    await expect(conflictBanner).toBeVisible();
    await expect(conflictBanner).toContainText("Deleted on disk");
    await expect(conflictBanner).not.toContainText("·");

    // Clicking a directory breadcrumb opens/reveals it in FileTree
    await viewer.locator('[data-file-crumb-dir="src/deep"]').click();
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    await expect(page.locator('[data-tree-path="src/deep"]')).toHaveAttribute(
      "data-selected",
      "true",
    );
  });

  test("MarkdownView & Live Preview: shared code-block header, neutral mode button, GFM Table widget, and link cursor/tooltip", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");
    await openFilesTree(page);
    await page.locator('[data-tree-path="docs"]').click();
    await page.locator('[data-tree-path="docs/guide.md"]').click();

    const viewer = page.locator('[data-file-viewer][data-file-path="docs/guide.md"]');
    await expect(viewer).toBeVisible();

    // Live Preview mode active by default
    const liveBtn = viewer.locator('[data-md-mode="live"]');
    await expect(liveBtn).toHaveAttribute("aria-pressed", "true");

    // Word wrap compartment is the sole source of wrapping in Live Preview mode (Markdown defaults to wrapped)
    const mdOverflowBtn = viewer.locator("[data-file-toolbar-overflow]");
    const mdOverflowMenu = page.locator("[data-file-toolbar-overflow-menu]");
    await expect(viewer.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);
    await mdOverflowBtn.click();
    await expect(mdOverflowMenu.locator("[data-file-word-wrap]")).toHaveAttribute("aria-checked", "true");
    await mdOverflowMenu.locator("[data-file-word-wrap]").click();
    await expect(viewer.locator(".cm-content")).not.toHaveClass(/cm-lineWrapping/);
    await mdOverflowBtn.click();
    await expect(mdOverflowMenu.locator("[data-file-word-wrap]")).toHaveAttribute("aria-checked", "false");
    await mdOverflowMenu.locator("[data-file-word-wrap]").click();
    await expect(viewer.locator(".cm-content")).toHaveClass(/cm-lineWrapping/);

    // Live Preview GFM Table widget renders a real <table> when cursor is outside
    const tableWidget = viewer.locator("[data-md-live-table]");
    await expect(tableWidget).toBeVisible();
    await expect(tableWidget.locator("table thead th")).toHaveText(["Name", "Status"]);
    await expect(tableWidget.locator("table tbody tr")).toHaveCount(2);

    // Table links strip native href and route keyboard Enter activation through the app handler
    const tableLink = tableWidget.locator("[data-md-live-href]").first();
    await expect(tableLink).toBeVisible();
    await expect(tableLink).not.toHaveAttribute("href");
    await expect(tableLink).toHaveAttribute("role", "link");
    // Pin guide.md first so opening the link target doesn't replace the preview tab
    await page.locator('[data-right-sidebar] [data-tab-id="fs:docs/guide.md"]').dblclick();
    await tableLink.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.locator('[data-file-viewer][data-file-path="src/deep/nested/app.ts"]'),
    ).toBeVisible();

    // Switch back to guide.md tab to verify clicking the table drops it to raw Markdown
    await page.locator('[data-right-sidebar] [data-tab-id="fs:docs/guide.md"]').click();
    await expect(viewer).toBeVisible();
    await expect(tableWidget).toBeVisible();

    // Clicking the table widget drops it to raw Markdown
    await tableWidget.locator("tbody tr").last().click();
    await expect(tableWidget).toHaveCount(0);
    await expect(viewer.locator(".cm-content")).toContainText("| Alpha | Ready |");

    // Moving cursor away re-renders the table widget
    await viewer.locator('.cm-line[data-file-line="1"]').click();
    await expect(tableWidget).toBeVisible();

    // Live Preview link tooltip accurately reflects modifier-click and cursor is text by default
    const liveLink = viewer.locator("[data-md-live-href]").first();
    await expect(liveLink).toBeVisible();
    const linkTitle = await liveLink.getAttribute("title");
    expect(linkTitle).toMatch(/(?:⌘-click|Ctrl-click) to open/);
    const defaultCursor = await liveLink.evaluate((el) => getComputedStyle(el).cursor);
    expect(defaultCursor).toBe("text");

    // Switch to Read mode: verify 15px font size and shared fenced code-block header + Lezer syntax
    await viewer.locator('[data-md-mode="read"]').click();
    const mdInner = viewer.locator(".md-view-inner");
    await expect(mdInner).toBeVisible();
    const fontSize = await mdInner.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontSize).toBeCloseTo(15, 0.5);

    const codeBlock = mdInner.locator(".code-block");
    await expect(codeBlock).toBeVisible();
    await expect(codeBlock.locator("[data-code-lang]")).toHaveText("ts");
    await expect(codeBlock.locator("[data-wrap-code]")).toBeVisible();
    await expect(codeBlock.locator("[data-copy-code]")).toBeVisible();
    await expect(codeBlock.locator('code[data-lezer-highlighted="true"]')).toBeVisible();
  });
});
