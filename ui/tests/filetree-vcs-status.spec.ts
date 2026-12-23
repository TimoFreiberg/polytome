import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

const PROJECT_ROOT = "/tmp/ft-vcs-parity-repo";

function makeSessionSummary() {
  return {
    session_key: "local:ft-vcs",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-ft-vcs",
    project_path: PROJECT_ROOT,
    project_name: "ft-vcs-parity-repo",
    title: "FileTree VCS Parity",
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

function makeSessionView() {
  return {
    session_key: "local:ft-vcs",
    daemon_epoch: "epoch-1",
    cursor: "1",
    header: {
      title: "FileTree VCS Parity",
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
    transcript: [],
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
  };
}

async function openFilesTree(page: Page) {
  await page.locator("[data-toggle-drawer]").click();
  const filesAction = page.locator('[data-rs-action="files"]');
  await expect(filesAction).toBeVisible();
  await filesAction.click();
  await expect(page.locator("[data-file-tree]")).toBeVisible();
}

test.describe("FileTree VCS status parity, coalescing, whole-project filter, and virtualization", () => {
  test("Git untracked U badge uses lightweight get_vcs_status and coalesces FS watch bursts", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let vcsStatusCalls = 0;
    let vcsDiffCalls = 0;
    let watchStreamId: number | null = null;
    let activeWs: WebSocketRoute | null = null;
    let watchFiles = [
      { path: "untracked.txt", status: "untracked" },
      { path: "src/app.ts", status: "modified" },
      { path: "docs/notes.md", status: "added" },
    ];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) {
          watchStreamId = parsed.stream_sub.id;
          return;
        }
        const { id, req } = parsed;
        if (!req) return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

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
        if (req.type === "subscribe_session") return reply(makeSessionView());
        if (req.type === "session_evidence") return reply({ session_key: "local:ft-vcs", entries: [] });
        if (req.type === "put_client_store_entry") return reply({ saved: true });
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-coalesce", stream_name: "fs:watch:w-coalesce" });
        }
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
          return reply({ applied: true });
        }
        if (req.type === "get_vcs_diff") {
          vcsDiffCalls += 1;
          return reply({ spec_label: "@", files: [] });
        }
        if (req.type === "get_vcs_status") {
          vcsStatusCalls += 1;
          return reply({ files: watchFiles });
        }
        if (req.type === "fs_list") {
          const rel = req.rel_path ?? "";
          if (rel === "") {
            return reply({
              entries: [
                { name: "src", rel_path: "src", kind: "dir", size: 0 },
                { name: "docs", rel_path: "docs", kind: "dir", size: 0 },
                { name: "untracked.txt", rel_path: "untracked.txt", kind: "file", size: 10 },
              ],
            });
          }
          if (rel === "src") {
            return reply({
              entries: [{ name: "app.ts", rel_path: "src/app.ts", kind: "file", size: 20 }],
            });
          }
          if (rel === "docs") {
            return reply({
              entries: [{ name: "notes.md", rel_path: "docs/notes.md", kind: "file", size: 12 }],
            });
          }
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/");
    await openFilesTree(page);

    // Untracked U badge renders and uses lightweight get_vcs_status (never get_vcs_diff)
    const untrackedBadge = page.locator('[data-tree-path="untracked.txt"] [data-ft-vcs-status="U"]');
    await expect(untrackedBadge).toHaveText("U");
    await expect(untrackedBadge).toHaveAttribute("title", "Untracked");
    expect(vcsStatusCalls).toBe(1);
    expect(vcsDiffCalls).toBe(0);

    // Expand both src and docs so multiple watched directories are active
    await page.locator('[data-tree-path="src"]').click();
    await page.locator('[data-tree-path="docs"]').click();
    await expect(page.locator('[data-tree-path="src/app.ts"] [data-ft-vcs-status="M"]')).toHaveText("M");
    await expect(page.locator('[data-tree-path="docs/notes.md"] [data-ft-vcs-status="A"]')).toHaveText("A");

    // Push a burst of watch frames touching 3 watched dirs at once
    const callsBeforeBurst = vcsStatusCalls;
    watchFiles = [
      { path: "untracked.txt", status: "untracked" },
      { path: "src/app.ts", status: "deleted" },
      { path: "docs/notes.md", status: "untracked" },
    ];
    expect(watchStreamId).not.toBeNull();
    activeWs!.send(
      JSON.stringify({
        stream_id: watchStreamId,
        frame: {
          kind: "json",
          seq: 1,
          data: { kind: "changed", paths: ["src/app.ts", "docs/notes.md", "untracked.txt"] },
        },
      }),
    );
    activeWs!.send(
      JSON.stringify({
        stream_id: watchStreamId,
        frame: {
          kind: "json",
          seq: 2,
          data: { kind: "changed", paths: ["src/app.ts", "docs/notes.md"] },
        },
      }),
    );

    // Wait for coalesced refresh to update badges
    await expect(page.locator('[data-tree-path="docs/notes.md"] [data-ft-vcs-status="U"]')).toHaveText("U");
    await expect(page.locator('[data-tree-path="src/app.ts"] [data-ft-vcs-status="D"]')).toHaveText("D");

    // Burst across 3 watched dirs coalesced into ONE single get_vcs_status RPC
    expect(vcsStatusCalls - callsBeforeBurst).toBe(1);
    expect(vcsDiffCalls).toBe(0);
  });

  test("Whole-project filter finds files in collapsed dirs, shows searching/error/empty states, and restores expansion on clear", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let pendingSearchResolve: ((entries: Array<{ path: string; kind: "file" | "dir" }>) => void) | null = null;
    let shouldFailSearch = false;
    const searchQueries: string[] = [];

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
        if (req.type === "subscribe_session") return reply(makeSessionView());
        if (req.type === "session_evidence") return reply({ session_key: "local:ft-vcs", entries: [] });
        if (req.type === "put_client_store_entry") return reply({ saved: true });
        if (req.type === "fs_watch_start") return reply({ watch_id: "w-2", stream_name: "fs:watch:w-2" });
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") return reply({ applied: true });
        if (req.type === "get_vcs_status") return reply({ files: [] });
        if (req.type === "fs_list") {
          const rel = req.rel_path ?? "";
          if (rel === "") {
            return reply({
              entries: [
                { name: "src", rel_path: "src", kind: "dir", size: 0 },
                { name: "docs", rel_path: "docs", kind: "dir", size: 0 },
                { name: "README.md", rel_path: "README.md", kind: "file", size: 42 },
              ],
            });
          }
          if (rel === "docs") {
            return reply({
              entries: [{ name: "guide.md", rel_path: "docs/guide.md", kind: "file", size: 20 }],
            });
          }
          return reply({ entries: [] });
        }
        if (req.type === "search_session_files") {
          searchQueries.push(req.query);
          if (shouldFailSearch) {
            return fail("search_failed", "Index unavailable");
          }
          if (req.query === "secret") {
            pendingSearchResolve = (entries) => reply({ entries });
            return;
          }
          if (req.query === "missing-xyz") {
            return reply({ entries: [] });
          }
          return reply({
            entries: [{ path: "src/deep/nested/secret.ts", kind: "file" }],
          });
        }
        return reply();
      });
    });

    await page.goto("/");
    await openFilesTree(page);

    // Expand docs (leaving src collapsed!) so we can verify original expansion state is restored later
    await page.locator('[data-tree-path="docs"]').click();
    await expect(page.locator('[data-tree-path="docs/guide.md"]')).toBeVisible();
    await expect(page.locator('[data-tree-path="src"]')).toHaveAttribute("aria-expanded", "false");

    // 1. Searching state while RPC is in-flight, then temporary expanded ancestor hierarchy appears
    const filterInput = page.locator("[data-ft-filter]");
    await filterInput.fill("secret");
    await expect(page.locator('[data-ft-filter-status="searching"]')).toHaveText("Searching files…");

    // Wait until search RPC arrived, then resolve with a deep file inside collapsed `src`
    await expect.poll(() => pendingSearchResolve !== null).toBe(true);
    pendingSearchResolve!([{ path: "src/deep/nested/secret.ts", kind: "file" }]);

    await expect(page.locator('[data-tree-path="src/deep/nested/secret.ts"]')).toBeVisible();
    await expect(page.locator('[data-tree-path="src"]')).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[data-tree-path="src/deep"]')).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[data-tree-path="src/deep/nested"]')).toHaveAttribute("aria-expanded", "true");

    // 2. Empty state when search returns no matches
    await filterInput.fill("missing-xyz");
    await expect(page.locator('[data-ft-filter-status="empty"]')).toHaveText("No matching files");

    // 3. Error state + Retry recovery
    shouldFailSearch = true;
    await filterInput.fill("broken-query");
    await expect(page.locator('[data-ft-filter-status="error"]')).toContainText("Index unavailable");
    shouldFailSearch = false;
    await page.locator("[data-ft-filter-retry]").click();
    await expect(page.locator('[data-tree-path="src/deep/nested/secret.ts"]')).toBeVisible();

    // 4. Clearing filter restores the exact original directory expansion state (docs open, src collapsed)
    await filterInput.press("Escape");
    await expect(filterInput).toHaveValue("");
    await expect(page.locator('[data-tree-path="docs/guide.md"]')).toBeVisible();
    await expect(page.locator('[data-tree-path="src"]')).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator('[data-tree-path="src/deep/nested/secret.ts"]')).toHaveCount(0);
    expect(searchQueries).toContain("secret");
  });

  test("scrollTop persistence, clickable sticky ancestor strip, and large-tree virtualization with keyboard nav & ARIA", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const largeFiles = Array.from({ length: 200 }, (_, i) => {
      const num = String(i).padStart(3, "0");
      return {
        name: `file-${num}.ts`,
        rel_path: `packages/core/src/file-${num}.ts`,
        kind: "file",
        size: 100 + i,
      };
    });

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        const { id, req } = parsed;
        if (!req) return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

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
        if (req.type === "subscribe_session") return reply(makeSessionView());
        if (req.type === "session_evidence") return reply({ session_key: "local:ft-vcs", entries: [] });
        if (req.type === "put_client_store_entry") return reply({ saved: true });
        if (req.type === "fs_watch_start") return reply({ watch_id: "w-3", stream_name: "fs:watch:w-3" });
        if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") return reply({ applied: true });
        if (req.type === "get_vcs_status") return reply({ files: [] });
        if (req.type === "fs_list") {
          const rel = req.rel_path ?? "";
          if (rel === "") {
            return reply({
              entries: [{ name: "packages", rel_path: "packages", kind: "dir", size: 0 }],
            });
          }
          if (rel === "packages") {
            return reply({
              entries: [{ name: "core", rel_path: "packages/core", kind: "dir", size: 0 }],
            });
          }
          if (rel === "packages/core") {
            return reply({
              entries: [{ name: "src", rel_path: "packages/core/src", kind: "dir", size: 0 }],
            });
          }
          if (rel === "packages/core/src") {
            return reply({ entries: largeFiles });
          }
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/");
    await openFilesTree(page);

    // Expand deep path containing 200 files -> triggers virtualization (>160 rows)
    await page.locator('[data-tree-path="packages"]').click();
    await page.locator('[data-tree-path="packages/core"]').click();
    await page.locator('[data-tree-path="packages/core/src"]').click();

    const tree = page.locator("[data-file-tree]");
    await expect(tree).toHaveAttribute("data-ft-virtualized", "true");
    await expect(tree).toHaveAttribute("data-ft-total-rows", "203");

    // Rendered DOM row count is windowed (far fewer than 203 rows)
    const renderedCount = await tree.locator('[role="treeitem"]').count();
    expect(renderedCount).toBeGreaterThan(10);
    expect(renderedCount).toBeLessThan(90);

    // ARIA semantics (aria-level, aria-setsize, aria-posinset) remain accurate
    const firstFile = tree.locator('[data-tree-path="packages/core/src/file-000.ts"]');
    await expect(firstFile).toHaveAttribute("aria-level", "4");
    await expect(firstFile).toHaveAttribute("aria-setsize", "200");
    await expect(firstFile).toHaveAttribute("aria-posinset", "1");

    // Scroll deep into packages/core/src -> sticky ancestor strip appears
    await tree.evaluate((el) => {
      el.scrollTop = 1400;
      el.dispatchEvent(new Event("scroll"));
    });
    const sticky = page.locator("[data-ft-sticky-ancestors]");
    await expect(sticky).toBeVisible();
    await expect(sticky.locator('[data-ft-sticky-crumb="packages"]')).toHaveText("packages");
    await expect(sticky.locator('[data-ft-sticky-crumb="packages/core"]')).toHaveText("core");
    await expect(sticky.locator('[data-ft-sticky-crumb="packages/core/src"]')).toHaveText("src");

    // Switch away by closing the drawer and reopening it -> FileTree remounts and restores scrollTop
    await page.locator("[data-toggle-drawer]").click();
    await expect(tree).toBeHidden();
    await page.locator("[data-toggle-drawer]").click();
    await expect(tree).toBeVisible();
    await expect.poll(() => tree.evaluate((el) => el.scrollTop)).toBeGreaterThan(1000);

    // Click sticky ancestor crumb -> scrolls back up and selects that ancestor
    await page.locator('[data-ft-sticky-crumb="packages/core"]').click();
    await expect(tree.locator('[data-tree-path="packages/core"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect.poll(() => tree.evaluate((el) => el.scrollTop)).toBeLessThan(200);

    // Keyboard navigation on virtualized tree: End -> last item, ArrowUp -> second-to-last, Home -> first
    await tree.focus();
    await page.keyboard.press("End");
    const lastFile = tree.locator('[data-tree-path="packages/core/src/file-199.ts"]');
    await expect(lastFile).toBeVisible();
    await expect(lastFile).toHaveAttribute("aria-selected", "true");
    await expect(lastFile).toHaveAttribute("aria-posinset", "200");
    await expect(lastFile).toHaveAttribute("aria-setsize", "200");

    await page.keyboard.press("ArrowUp");
    const prevFile = tree.locator('[data-tree-path="packages/core/src/file-198.ts"]');
    await expect(prevFile).toHaveAttribute("aria-selected", "true");
    await expect(prevFile).toHaveAttribute("aria-posinset", "199");

    await page.keyboard.press("Home");
    await expect(tree.locator('[data-tree-path="packages"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });
});
