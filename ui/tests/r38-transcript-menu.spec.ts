import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

interface MockSession {
  session_key: string;
  host_id: string;
  remote_host_label: string | null;
  session_id: string;
  title: string;
  project_path: string;
  project_name: string;
  starred: boolean;
  lifecycle: string;
  activity: Record<string, unknown>;
  archive_risk: { requires_double_confirm: boolean; at_risk_items: unknown[] };
  warm_cache: { state: string };
}

interface MockOptions {
  sessions?: MockSession[];
  keymapOverrides?: Record<string, string[]>;
}

function makeSession(
  id: string,
  title: string,
  activity: Record<string, unknown> = {},
): MockSession {
  return {
    session_key: `local:${id}`,
    host_id: "local",
    remote_host_label: null,
    session_id: id,
    title,
    project_path: "/repo/demo",
    project_name: "demo",
    starred: false,
    lifecycle: "live",
    activity,
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };
}

async function setupMockApp(p: Page, opts: MockOptions = {}) {
  const sessions = opts.sessions ?? [
    makeSession("r38-main", "R38 Main Session"),
  ];
  const sockets: WebSocketRoute[] = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: {
              keymap_overrides: opts.keymapOverrides ?? {},
              ssh_hosts: [],
            },
          },
        };
      } else if (req.type === "subscribe_session") {
        const matched =
          sessions.find((s) => s.session_key === req.session_key) ?? sessions[0];
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: matched?.title ?? "R38 Session",
            title_is_manual: false,
            starred: false,
            cwd: "/repo/demo",
            project_cwd: "/repo/demo",
            active_facet: "execute",
            active_model: "Model",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            facets: [],
            models: [],
            model_groups: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
          transcript: [
            {
              kind: "turn",
              turn_id: "t-1",
              generation: 1,
              prompt_id: "p-1",
              rewind_target_id: "rw-1",
              user_prompt: {
                text: "First needle prompt",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Second needle response in transcript.",
              completion: { state: "completed_collapsed", duration_ms: 500 },
              started_at_ms: Date.now() - 3_000,
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "prompt_history") {
        data = { entries: [] };
      } else if (req.type === "list_vcs_workspaces") {
        data = { workspaces: [] };
      } else if (req.type === "get_vcs_diff") {
        data = {
          vcs: "jj",
          repo_root: "/repo/demo",
          scope_label: "Working copy",
          base_label: "main",
          commits: [],
          files: [
            {
              path: "src/demo.ts",
              status: "modified",
              mode_changed: false,
              additions: 1,
              deletions: 1,
              hunks: [
                {
                  header: "@@ -1,3 +1,3 @@",
                  lines: [
                    { kind: "context", old_line: 1, new_line: 1, text: "export function demo() {" },
                    { kind: "del", old_line: 2, new_line: null, text: "  return 'old';" },
                    { kind: "add", old_line: null, new_line: 2, text: "  return 'diff_needle';" },
                    { kind: "context", old_line: 3, new_line: 3, text: "}" },
                  ],
                },
              ],
            },
          ],
        };
      } else if (req.type === "get_store" || req.type === "get_store_namespace") {
        data = { entries: {}, value: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  function emit(event: Record<string, unknown>) {
    const payload = JSON.stringify({ event });
    for (const ws of sockets) {
      ws.send(payload);
    }
  }

  return { emit };
}

test("R38-1a: disabling find in keymap_overrides prevents Cmd/Ctrl+F from opening Transcript find bar", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockApp(p, {
    keymapOverrides: { find: [] },
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R38 Main Session" })).toBeVisible();
  await expect(p.locator(".thread")).toBeVisible();

  await p.locator(".thread").click();
  await p.keyboard.press("Meta+KeyF");
  await p.keyboard.press("Control+KeyF");
  await expect(p.locator("[data-find-bar]")).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test("R38-1b: reassigning find in keymap_overrides disables Cmd+F and opens Transcript find bar via reassigned chord", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockApp(p, {
    keymapOverrides: { find: ["Meta+Shift+KeyH"] },
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R38 Main Session" })).toBeVisible();
  await expect(p.locator(".thread")).toBeVisible();

  await p.locator(".thread").click();
  await p.keyboard.press("Meta+KeyF");
  await expect(p.locator("[data-find-bar]")).toHaveCount(0);

  await p.keyboard.press("Meta+Shift+KeyH");
  await expect(p.locator("[data-find-bar]")).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test("R38-2: moving focus from rewind confirmation to open a foreground ContextMenu disarms rewind and Escape closes the ContextMenu without stealing focus", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockApp(p);

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R38 Main Session" })).toBeVisible();

  const rewindBtn = p.locator("button.msg-action.rewind").first();
  const rewindConfirm = p.locator("[data-rewind-confirm]");
  const filterTrigger = p.locator("[data-sidebar-filter-trigger]");
  const contextMenu = p.locator(".context-menu");

  // Open rewind confirmation first, then move focus to the sidebar filter trigger.
  // Leaving .rewind-anchor disarms the inline rewind confirmation without stealing focus.
  await rewindBtn.click();
  await expect(rewindConfirm).toBeVisible();

  await filterTrigger.focus();
  await expect(rewindConfirm).toHaveCount(0);
  await expect(filterTrigger).toBeFocused();

  // Opening the foreground ContextMenu and pressing Escape closes the menu
  // and keeps focus on its invoker rather than returning focus to the rewind button.
  await p.keyboard.press("ArrowDown");
  await expect(contextMenu).toBeVisible();

  await p.keyboard.press("Escape");
  await expect(contextMenu).toHaveCount(0);
  await expect(rewindConfirm).toHaveCount(0);
  await expect(filterTrigger).toBeFocused();

  expect(pageErrors).toEqual([]);
});

test("R38-3: reactive sessions_updated updating sidebar filter counts preserves keyboard focus in open filter menu", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const initialSessions = [
    makeSession("r38-s1", "Alpha Session", { turn_in_flight: false }),
    makeSession("r38-s2", "Beta Session", { turn_in_flight: false }),
  ];

  const { emit } = await setupMockApp(p, {
    sessions: initialSessions,
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Alpha Session" })).toBeVisible();

  const filterTrigger = p.locator("[data-sidebar-filter-trigger]");
  const filterMenu = p.locator("[data-sidebar-filter-menu]");
  const runningOption = filterMenu.locator('[data-filter-option="running"]');
  const archivedOption = filterMenu.locator("[data-filter-archived]");

  await filterTrigger.click();
  await expect(filterMenu).toBeVisible();
  await expect(filterMenu.locator('[data-filter-count="all"]')).toHaveText("2");
  await expect(filterMenu.locator('[data-filter-count="running"]')).toHaveText("0");

  // Move keyboard focus onto the "Running" filter option.
  await runningOption.focus();
  await expect(runningOption).toBeFocused();

  // Emit a reactive sessions_updated that changes counts (adds running sessions).
  const updatedSessions = [
    makeSession("r38-s1", "Alpha Session", { turn_in_flight: true }),
    makeSession("r38-s2", "Beta Session", { turn_in_flight: false }),
    makeSession("r38-s3", "Gamma Session", { turn_in_flight: true }),
  ];
  emit({
    type: "sessions_updated",
    sessions: updatedSessions,
    archived_recent: [],
  });

  await expect(filterMenu.locator('[data-filter-count="all"]')).toHaveText("3");
  await expect(filterMenu.locator('[data-filter-count="running"]')).toHaveText("2");
  await expect(runningOption).toBeFocused();

  // Now focus "Archived sessions…" and trigger an update that inserts "Mark all as read" above it.
  await archivedOption.focus();
  await expect(archivedOption).toBeFocused();

  emit({
    type: "sessions_updated",
    sessions: [
      makeSession("r38-s1", "Alpha Session", { turn_in_flight: true }),
      makeSession("r38-s2", "Beta Session", {
        turn_in_flight: false,
        unread_completion: true,
      }),
      makeSession("r38-s3", "Gamma Session", { turn_in_flight: true }),
    ],
    archived_recent: [],
  });

  await expect(filterMenu.locator("[data-clear-all-unreads]")).toBeVisible();
  await expect(archivedOption).toBeFocused();

  expect(pageErrors).toEqual([]);
});

test("R38-4: unscoped pt-pane-find while DiffViewer is focused in split layout opens only DiffViewer find bar", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockApp(p);

  await p.setViewportSize({ width: 1440, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R38 Main Session" })).toBeVisible();
  await expect(p.locator("[data-composer]")).toBeVisible();

  // Open the right-sidebar Review (DiffViewer) pane in split layout alongside Transcript.
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  const diffPane = p.locator('[data-pane="jj"]');
  const diffViewer = diffPane.locator("[data-diff-viewer]");
  await expect(diffViewer).toBeVisible({ timeout: 15_000 });
  await expect(p.locator('[data-pane="chat"]')).toBeVisible();

  // Focus inside DiffViewer.
  await diffViewer.click();

  // Dispatch an unscoped query-only pt-pane-find event on window.
  await p.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("pt-pane-find", {
        bubbles: true,
        cancelable: true,
        detail: { query: "diff_needle" },
      }),
    );
  });

  // Only DiffViewer's find bar should open; Transcript's find bar must stay closed.
  await expect(diffPane.locator("[data-diff-find-bar]")).toBeVisible();
  await expect(p.locator('[data-pane="chat"] [data-find-bar]')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});
