import { expect, test, type Page } from "@playwright/test";

const SESSION_KEY = "local:r36";

const SESSIONS = [
  {
    session_key: SESSION_KEY,
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r36",
    project_path: "/tmp/r36-demo",
    project_name: "r36-demo",
    title: "R36 Regression Test",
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
  const longPrefix = "const padding = '" + "x".repeat(220) + "'; // ";
  return {
    spec_label: "trunk()..@",
    resolved_from_commit: "aaa111",
    resolved_to_commit: "bbb222",
    commits: [],
    files: [
      {
        path: "src/r36_demo.ts",
        status: "modified",
        mode_changed: false,
        additions: 5,
        deletions: 3,
        hunks: [
          {
            header: "@@ -1,5 +1,7 @@",
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "export function demo() {" },
              { kind: "del", old_line: 2, new_line: null, text: "  const indentOnly = 42;" },
              { kind: "add", old_line: null, new_line: 2, text: "    const indentOnly = 42;" },
              { kind: "del", old_line: 3, new_line: null, text: "  const oldVal = 1;" },
              { kind: "add", old_line: null, new_line: 3, text: "  const newVal = 2;" },
              {
                kind: "add",
                old_line: null,
                new_line: 4,
                text: "  const turkish = 'İneedle_after_dotted_I';",
              },
              {
                kind: "add",
                old_line: null,
                new_line: 5,
                text: "  const second = 'needle_second';",
              },
              {
                kind: "add",
                old_line: null,
                new_line: 6,
                text: `${longPrefix}FAR_RIGHT_TOKEN`,
              },
              { kind: "context", old_line: 4, new_line: 7, text: "}" },
            ],
          },
        ],
      },
    ],
  };
}

const DEFAULT_FILES: Record<string, { content: string; sha256: string }> = {
  "README.md": {
    content: "# R36 Doc\n\nFirst needle in markdown.\n\nSecond needle in markdown.\n",
    sha256: "sha-readme",
  },
  "src/r36_demo.ts": {
    content: "export function demo() {\n  return 42;\n}\n",
    sha256: "sha-demo",
  },
};

async function setupMockBridge(
  p: Page,
  opts?: {
    files?: Record<string, { content: string; sha256: string }>;
    keymapOverrides?: Record<string, string[]>;
  },
) {
  const files = opts?.files ?? DEFAULT_FILES;
  const keymapOverrides = opts?.keymapOverrides ?? {};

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
            preferences: { keymap_overrides: keymapOverrides, ssh_hosts: [] },
          },
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          header: {
            title: "R36 Regression Test",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/r36-demo",
            project_cwd: "/tmp/r36-demo",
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
        const content = entry?.content ?? `// ${rel}\n`;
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
        return reply(makeDiffDoc());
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

async function openFileTab(p: Page, relPath: string) {
  await p.evaluate(
    ({ sessionKey, relPath }) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { session_key: sessionKey, rel_path: relPath, pin: true },
        }),
      );
    },
    { sessionKey: SESSION_KEY, relPath },
  );
}

test.describe("R36 DiffViewer, MarkdownView, and CodeEditor fixes", () => {
  test("ignoreWhitespace preserves original old-side text in split mode and submits old-side review comments", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem("pt.diff.mode", "split");
      localStorage.setItem("pt.diff.ignoreWhitespace", "true");
    });
    await setupMockBridge(page);
    await page.goto("/");
    await openDiffPane(page);
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(page.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-effective-mode",
      "split",
    );

    const oldCell = page.locator(
      '.diff-split-cell.left[data-diff-side="old"][data-diff-line="2"]',
    );
    const newCell = page.locator(
      '.diff-split-cell.right[data-diff-side="new"][data-diff-line="2"]',
    );
    await expect(oldCell).toBeVisible();
    await expect(newCell).toBeVisible();

    // Left split cell must render original old-side indentation (2 spaces),
    // while right split cell renders original new-side indentation (4 spaces).
    await expect(oldCell.locator(".diff-text")).toHaveText("  const indentOnly = 42;");
    await expect(newCell.locator(".diff-text")).toHaveText("    const indentOnly = 42;");

    // Open review comment form on the old side of the collapsed whitespace line.
    await oldCell.locator("[data-diff-comment-btn]").click({ force: true });
    const form = page.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();

    const input = form.locator("textarea");
    await input.click();
    await input.fill("Keep original 2-space indentation");
    await form.locator('button[type="submit"]').click();

    // Form closes AND comment is actually added as a reference (not dropped by validation).
    await expect(form).toBeHidden();
    await page.locator("[data-right-sidebar-zoom]").click();
    const chip = page.locator("[data-composer] .chip").first();
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("src/r36_demo.ts");
    await expect(chip).toContainText("old L2");
  });

  test("disabling find in keys.ts prevents Meta+F from opening find in DiffViewer, MarkdownView, and CodeEditor", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 860 });
    await page.addInitScript(() => {
      localStorage.setItem("keys.bindings.v1", JSON.stringify({ find: [] }));
    });
    await setupMockBridge(page, { keymapOverrides: { find: [] } });
    await page.goto("/");

    // 1. DiffViewer: Meta+F must NOT open find bar when `find` is disabled.
    await openDiffPane(page);
    await page.locator("[data-diff-viewer]").click();
    await page.keyboard.press("Meta+f");
    await expect(page.locator("[data-diff-find-bar]")).toHaveCount(0);

    // 2. MarkdownView: Meta+F must NOT open find bar when `find` is disabled.
    await openFileTab(page, "README.md");
    const sidebar = page.locator("[data-right-sidebar]");
    await sidebar.locator('[data-md-mode="read"]').click();
    const mdView = sidebar.locator("[data-markdown-view]");
    await expect(mdView).toBeVisible();
    await mdView.click();
    await page.keyboard.press("Meta+f");
    await expect(page.locator("[data-md-find-bar]")).toHaveCount(0);

    // 3. CodeEditor: Meta+F must NOT open CodeMirror search panel when `find` is disabled.
    await openFileTab(page, "src/r36_demo.ts");
    const codePane = sidebar.locator('[data-pane="fs:src/r36_demo.ts"]');
    const cmContent = codePane.locator(".cm-content");
    await expect(cmContent).toBeVisible();
    await cmContent.click();
    await page.keyboard.press("Meta+f");
    await expect(codePane.locator(".cm-search")).toHaveCount(0);
  });

  test("IME events (isComposing / keyCode 229) are ignored on DiffViewer and MarkdownView find Enter/Escape", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 860 });
    await setupMockBridge(page);
    await page.goto("/");

    // 1. DiffViewer find bar
    await openDiffPane(page);
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          detail: { session_key: sessionKey, pane_id: "jj" },
        }),
      );
    }, SESSION_KEY);
    const diffFindBar = page.locator("[data-diff-find-bar]");
    const diffFindInput = page.locator("[data-diff-find-input]");
    await expect(diffFindBar).toBeVisible();
    await diffFindInput.fill("needle");
    await expect(page.locator("[data-diff-find-count]")).toHaveText("1 / 2");

    // IME Enter (isComposing and keyCode 229) must not step match.
    await diffFindInput.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      const ev229 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(ev229, "keyCode", { value: 229 });
      el.dispatchEvent(ev229);
    });
    await expect(page.locator("[data-diff-find-count]")).toHaveText("1 / 2");

    // IME Escape (isComposing and keyCode 229) must not close find bar.
    await diffFindInput.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      );
      const ev229 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      Object.defineProperty(ev229, "keyCode", { value: 229 });
      el.dispatchEvent(ev229);
    });
    await expect(diffFindBar).toBeVisible();

    // 2. MarkdownView find bar
    await openFileTab(page, "README.md");
    const sidebar = page.locator("[data-right-sidebar]");
    await sidebar.locator('[data-md-mode="read"]').click();
    const mdView = sidebar.locator("[data-markdown-view]");
    await expect(mdView).toBeVisible();
    await mdView.click();
    await page.evaluate(() => {
      const target = document.querySelector("[data-markdown-view]");
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          detail: { target },
        }),
      );
    });
    const mdFindBar = page.locator("[data-md-find-bar]");
    const mdFindInput = mdFindBar.locator("[data-find-input]");
    await expect(mdFindBar).toBeVisible();
    await mdFindInput.fill("needle");
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 2");

    await mdFindInput.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      const ev229 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(ev229, "keyCode", { value: 229 });
      el.dispatchEvent(ev229);
    });
    await expect(mdFindBar.locator("[data-find-count]")).toHaveText("1 / 2");

    await mdFindInput.evaluate((el) => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      );
      const ev229 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
      Object.defineProperty(ev229, "keyCode", { value: 229 });
      el.dispatchEvent(ev229);
    });
    await expect(mdFindBar).toBeVisible();
  });

  test("case-insensitive diff search handles Turkish dotted İ without UTF-16 offset shift and scrolls horizontally in split mode", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem("pt.diff.mode", "split");
      localStorage.setItem("pt.diff.wrap", "false");
    });
    await setupMockBridge(page);
    await page.goto("/");
    await openDiffPane(page);
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(page.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-effective-mode",
      "split",
    );

    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          detail: { session_key: sessionKey, pane_id: "jj" },
        }),
      );
    }, SESSION_KEY);

    const diffFindInput = page.locator("[data-diff-find-input]");
    await expect(diffFindInput).toBeVisible();

    // 1. Case-insensitive search after İ (\u0130) must highlight exact "needle", not "eedle_".
    await diffFindInput.fill("needle");
    const currentHit = page.locator('[data-diff-find-current="true"]');
    await expect(currentHit).toBeVisible();
    await expect(currentHit).toHaveText("needle");

    // 2. Unwrapped split-mode horizontal scroll brings far-right match into view.
    await diffFindInput.fill("FAR_RIGHT_TOKEN");
    await expect(currentHit).toHaveText("FAR_RIGHT_TOKEN");
    await expect
      .poll(async () => {
        return await page.evaluate(() => {
          const mark = document.querySelector<HTMLElement>(
            '[data-diff-find-current="true"]',
          );
          if (!mark) return null;
          const scroller = mark.closest<HTMLElement>(".diff-text");
          if (!scroller) return null;
          const sr = scroller.getBoundingClientRect();
          const mr = mark.getBoundingClientRect();
          return {
            scrollLeft: scroller.scrollLeft,
            visibleHorizontally: mr.left >= sr.left - 1 && mr.right <= sr.right + 1,
          };
        });
      })
      .toEqual(
        expect.objectContaining({
          visibleHorizontally: true,
        }),
      );
    const scrollLeft = await page.evaluate(() => {
      const mark = document.querySelector<HTMLElement>(
        '[data-diff-find-current="true"]',
      );
      return mark?.closest<HTMLElement>(".diff-text")?.scrollLeft ?? 0;
    });
    expect(scrollLeft).toBeGreaterThan(0);
  });

  test("clicking Find in document in Markdown toolbar in split layout opens only Markdown find bar, not Transcript find bar", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1100, height: 860 });
    await setupMockBridge(page);
    await page.goto("/");

    await openFileTab(page, "README.md");
    await expect(page.locator('[data-workbench-layout="split"]')).toBeVisible();
    await expect(page.locator('[data-pane="chat"]')).toBeVisible();

    const sidebar = page.locator("[data-right-sidebar]");
    const viewer = sidebar.locator('[data-file-viewer][data-file-path="README.md"]');
    await expect(viewer).toBeVisible();

    // Ensure compact toolbar overflow is active (< 440px) so "Find in document" is exposed in toolbar menu.
    const toolbar = viewer.locator(".file-bar.file-toolbar");
    const overflowBtn = toolbar.locator("[data-file-toolbar-overflow]");
    if (!(await overflowBtn.isVisible())) {
      const resizer = page.locator("[data-workbench-resizer]");
      const resizerBox = await resizer.boundingBox();
      expect(resizerBox).toBeTruthy();
      await page.mouse.move(
        resizerBox!.x + resizerBox!.width / 2,
        resizerBox!.y + resizerBox!.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(820, resizerBox!.y + resizerBox!.height / 2, { steps: 10 });
      await page.mouse.up();
    }

    await toolbar.locator('[data-md-mode="read"]').click();
    await expect(viewer.locator("[data-markdown-view]")).toBeVisible();
    await expect(overflowBtn).toBeVisible();

    await overflowBtn.click();
    const mdFindTrigger = page.locator(
      "[data-file-toolbar-overflow-menu] [data-md-find-trigger]",
    );
    await expect(mdFindTrigger).toBeVisible();
    await expect(mdFindTrigger).toContainText("Find in document");
    await mdFindTrigger.click();

    // Markdown Read find bar opens, while Transcript find bar stays closed.
    await expect(viewer.locator("[data-md-find-bar]")).toBeVisible();
    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toHaveCount(0);
    await expect(page.locator("[data-find-bar]:not([data-md-find-bar])")).toHaveCount(0);
  });
});
