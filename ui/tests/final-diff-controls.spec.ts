import { expect, test, type Page } from "@playwright/test";

const SESSION = {
  session_key: "local:sess-1",
  session_id: "sess-1",
  host_id: "local",
  title: "Final Council Session",
  project_name: "repo-a",
  project_path: "/tmp/repo-a",
  activity: {},
  archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  warm_cache: { state: "unknown_or_cold" },
  lifecycle: "live",
};

async function setupMockBridge(
  page: Page,
  opts?: {
    watchUpdateError?: { code: string; message: string } | null;
    starred?: boolean;
  },
) {
  let starred = opts?.starred ?? false;
  let watchUpdateCalls = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      if (parsed.stream_sub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(
          JSON.stringify({ id, res: { ok: false, error: { code, message } } }),
        );

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [SESSION],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          header: {
            title: SESSION.title,
            starred,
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
      if (req.type === "toggle_star") {
        starred = !starred;
        return reply({ starred });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply({ workspaces: [] });
      }
      if (req.type === "get_vcs_status") {
        return reply({ entries: [] });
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
                    {
                      kind: "context",
                      old_line: 1,
                      new_line: 1,
                      text: "const x = 1;",
                    },
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 2,
                      text: "const y = 2;",
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (req.type === "fs_list") {
        const dir = String(req.rel_path ?? "");
        if (dir === "") {
          return reply({
            entries: [
              { rel_path: "src", name: "src", kind: "dir", size: 0 },
              { rel_path: "README.md", name: "README.md", kind: "file", size: 12 },
            ],
          });
        }
        if (dir === "src") {
          return reply({
            entries: [
              { rel_path: "src/app.ts", name: "app.ts", kind: "file", size: 24 },
            ],
          });
        }
        return reply({ entries: [] });
      }
      if (req.type === "fs_read") {
        const rel = String(req.rel_path ?? "README.md");
        const content = `// ${rel}\nexport const v = 1;\n`;
        return reply({
          rel_path: rel,
          path: rel,
          content,
          sha256: "sha-default",
          size: content.length,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        });
      }
      if (req.type === "fs_watch_start") {
        return reply({ watch_id: "watch-1", stream_name: "fs-watch-1" });
      }
      if (req.type === "fs_watch_update") {
        watchUpdateCalls += 1;
        if (opts?.watchUpdateError) {
          return fail(opts.watchUpdateError.code, opts.watchUpdateError.message);
        }
        return reply({ applied: true });
      }
      if (req.type === "fs_watch_stop") {
        return reply({ applied: true });
      }
      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }
      return reply({ applied: true });
    });
  });

  return {
    getWatchUpdateCalls: () => watchUpdateCalls,
  };
}

async function openFileTab(
  page: Page,
  sessionKey: string,
  relPath: string,
  pin: boolean,
) {
  await page.evaluate(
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

test.describe("Final Copilot Council fixes: DiffViewer, RightSidebar, FileTree, Controls", () => {
  test("DiffViewer Changes options menu portals into .shell, stays in viewport in narrow split view, and supports keyboard nav + Escape focus restore", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    await setupMockBridge(page);
    await page.goto("/?pt_token=test");
    await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();

    // Open Review / Diff pane in the right sidebar (narrow split view).
    await page.locator("[data-toggle-drawer]").click();
    const sidebar = page.locator("[data-right-sidebar]");
    await sidebar.locator('[data-rs-action="review"]').click();
    const diffPane = page.locator('[data-pane="jj"]');
    await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible();

    const optionsBtn = diffPane.locator("[data-diff-options-btn]");
    await expect(optionsBtn).toBeVisible();
    await optionsBtn.click();

    const menu = page.locator("[data-diff-options-menu]");
    await expect(menu).toBeVisible();

    // Portaled into .shell (outside .diff-viewer so overflow:hidden cannot clip it).
    const portalInfo = await menu.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        mountedInShell:
          !!el.closest(".shell") &&
          el.parentElement?.parentElement?.classList.contains("shell") === true,
        insideDiffViewer: !!el.closest(".diff-viewer"),
        position: style.position,
        animationName: style.animationName,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        vw: window.innerWidth,
        vh: window.innerHeight,
      };
    });
    expect(portalInfo.mountedInShell).toBe(true);
    expect(portalInfo.insideDiffViewer).toBe(false);
    expect(portalInfo.position).toBe("fixed");
    expect(portalInfo.animationName).toBe("pt-surface-enter");
    expect(portalInfo.left).toBeGreaterThanOrEqual(0);
    expect(portalInfo.right).toBeLessThanOrEqual(portalInfo.vw);
    expect(portalInfo.top).toBeGreaterThanOrEqual(0);
    expect(portalInfo.bottom).toBeLessThanOrEqual(portalInfo.vh);

    // ArrowDown / ArrowUp / Home / End focus navigation across menu buttons.
    await optionsBtn.focus();
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator('[data-diff-mode-btn="auto"]')).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(menu.locator('[data-diff-mode-btn="unified"]')).toBeFocused();

    await page.keyboard.press("End");
    await expect(menu.locator("[data-diff-collapse-all]")).toBeFocused();

    await page.keyboard.press("ArrowUp");
    await expect(menu.locator("[data-diff-word-diff-toggle]")).toBeFocused();

    await page.keyboard.press("Home");
    await expect(menu.locator('[data-diff-mode-btn="auto"]')).toBeFocused();

    // Escape closes the portaled menu and restores focus to optionsBtn.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(optionsBtn).toBeFocused();
  });

  test("RightSidebar keeps tabIndex='0' on active tab while new-tab launcher is open", async ({
    page,
  }) => {
    await setupMockBridge(page);
    await page.goto("/?pt_token=test");
    await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();

    await openFileTab(page, SESSION.session_key, "README.md", true);
    await openFileTab(page, SESSION.session_key, "src/app.ts", true);

    const sidebar = page.locator("[data-right-sidebar]");
    const tabA = sidebar.locator('[data-tab-id="fs:README.md"] .rs-tab-btn');
    const tabB = sidebar.locator('[data-tab-id="fs:src/app.ts"] .rs-tab-btn');

    await expect(tabB).toHaveAttribute("tabindex", "0");
    await expect(tabA).toHaveAttribute("tabindex", "-1");

    // Open new-tab launcher while tabB is the remembered active tab.
    await sidebar.locator("[data-rs-new-tab]").click();
    await expect(sidebar.locator("[data-rs-empty]")).toBeVisible();

    // tabB must still have tabIndex="0" so Tab can reach the tablist.
    await expect(tabB).toHaveAttribute("tabindex", "0");
    await expect(tabA).toHaveAttribute("tabindex", "-1");
  });

  test("FileTree surfaces watch-paused notice when fs_watch_update fails on folder expand", async ({
    page,
  }) => {
    const mock = await setupMockBridge(page, {
      watchUpdateError: { code: "watch_limit", message: "too many watched paths" },
    });
    await page.goto("/?pt_token=test");
    await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    const sidebar = page.locator("[data-right-sidebar]");
    await sidebar.locator('[data-rs-action="files"]').click();
    const filesPane = page.locator("[data-files-pane]");
    await expect(filesPane).toBeVisible();

    // Expanding `src` triggers fs_watch_update with the new watched path.
    const srcRow = filesPane.locator('[data-tree-key="src"]');
    await expect(srcRow).toBeVisible();
    await srcRow.click();

    await expect.poll(() => mock.getWatchUpdateCalls()).toBeGreaterThan(0);
    await expect(filesPane.locator("[data-watch-paused-notice]")).toBeVisible();
    await expect(filesPane.locator("[data-watch-paused-refresh]")).toBeVisible();
  });

  test("FileTree does not surface watch-paused notice when fs_watch_update fails with unsupported remote error", async ({
    page,
  }) => {
    const mock = await setupMockBridge(page, {
      watchUpdateError: {
        code: "unsupported_remote",
        message: "unsupported_remote: not available over SSH",
      },
    });
    await page.goto("/?pt_token=test");
    await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    const sidebar = page.locator("[data-right-sidebar]");
    await sidebar.locator('[data-rs-action="files"]').click();
    const filesPane = page.locator("[data-files-pane]");
    await expect(filesPane).toBeVisible();

    const srcRow = filesPane.locator('[data-tree-key="src"]');
    await expect(srcRow).toBeVisible();
    await srcRow.click();

    await expect.poll(() => mock.getWatchUpdateCalls()).toBeGreaterThan(0);
    await expect(filesPane.locator("[data-watch-paused-notice]")).toHaveCount(0);
  });

  test("Controls Session & MCP popover uses Pin/Unpin instead of Star/Unstar", async ({
    page,
  }) => {
    await setupMockBridge(page, { starred: false });
    await page.goto("/?pt_token=test");
    await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();

    await page.getByTitle("Open Session settings").click();
    const controls = page.locator("[data-settings-popover]");
    await expect(controls).toBeVisible();

    const pinBtn = controls.getByRole("button", { name: "Pin", exact: true });
    await expect(pinBtn).toBeVisible();
    await expect(controls.getByRole("button", { name: "Star", exact: true })).toHaveCount(0);
    await expect(controls.getByRole("button", { name: "Unstar", exact: true })).toHaveCount(0);

    await pinBtn.click();
    const unpinBtn = controls.getByRole("button", { name: "Unpin", exact: true });
    await expect(unpinBtn).toBeVisible();
    await expect(controls.getByRole("button", { name: "Unstar", exact: true })).toHaveCount(0);
  });
});
