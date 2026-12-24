import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

const SESSION_KEY = "local:wp2";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";

const BASE_HEADER = {
  title: "WebKit Polish 2 Audit",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/repo-wp2",
  project_cwd: "/tmp/repo-wp2",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

const EMPTY_CATALOG = {
  catalog_revision: "1",
  context_clear_disabled: false,
  models: [],
  model_groups: [],
  facets: [],
  skills: [],
  subagents: [],
  mcp_servers: [],
  plugins: [],
};

function makeSummary(waiting?: Record<string, unknown> | null) {
  return {
    session_key: SESSION_KEY,
    host_id: "local",
    remote_host_label: null,
    session_id: "wp2",
    project_path: "/tmp/repo-wp2",
    project_name: "repo-wp2",
    title: BASE_HEADER.title,
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: waiting ?? null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown_or_cold" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeDiffFiles(count: number, deepFirst = false) {
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const path =
      deepFirst && i === 0
        ? "crates/pt-core/src/very/deeply/nested/directory/structure/for/truncation/loader.rs"
        : `crates/pt-core/src/module_${String(i + 1).padStart(2, "0")}.rs`;
    files.push({
      path,
      status: "modified",
      mode_changed: false,
      additions: 2,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [
            { kind: "context", old_line: 1, new_line: 1, text: "pub fn init() {" },
            { kind: "del", old_line: 2, new_line: null, text: "    old();" },
            { kind: "add", old_line: null, new_line: 2, text: "    next();" },
            { kind: "add", old_line: null, new_line: 3, text: "}" },
          ],
        },
      ],
    });
  }
  return files;
}

async function setupMockBridge(
  page: Page,
  opts?: {
    transcript?: unknown[];
    interrogatives?: unknown[];
    diffFiles?: unknown[];
  },
) {
  let activeWs: WebSocketRoute | null = null;
  let currentInterrogatives = [...(opts?.interrogatives ?? [])];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [makeSummary()],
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
          session_key: SESSION_KEY,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: opts?.transcript ?? [],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: currentInterrogatives,
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        });
      }
      if (req.type === "session_evidence") {
        return reply({ session_key: SESSION_KEY, entries: [] });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply({ workspaces: [] });
      }
      if (req.type === "get_vcs_status") {
        return reply({ entries: [] });
      }
      if (req.type === "get_vcs_diff") {
        return reply({
          spec_label: "Working copy",
          resolved_from_commit: "aaa111",
          resolved_to_commit: "bbb222",
          files: opts?.diffFiles ?? makeDiffFiles(12, true),
        });
      }
      if (req.type === "fs_list") {
        const dir = String(req.rel_path ?? "");
        if (dir === "") {
          return reply({
            entries: [
              { rel_path: "crates", name: "crates", kind: "dir", size: 0 },
              { rel_path: "README.md", name: "README.md", kind: "file", size: 12 },
            ],
          });
        }
        return reply({ entries: [] });
      }
      if (req.type === "pty_open") {
        return reply({ pty_id: "pty-wp2", cols: 80, rows: 24 });
      }
      if (req.type === "pty_close" || req.type === "pty_resize" || req.type === "pty_write") {
        return reply({ applied: true });
      }
      if (req.type === "respond_interrogative") {
        const resolvedId = req.interrogative_id;
        currentInterrogatives = currentInterrogatives.filter(
          (item: any) => item.id !== resolvedId,
        );
        reply({ applied: true });
        ws.send(
          JSON.stringify({
            event: {
              type: "session_interrogatives_updated",
              session_key: SESSION_KEY,
              interrogatives: currentInterrogatives,
            },
          }),
        );
        return;
      }
      return reply({ applied: true });
    });
  });

  return {
    getWs: () => activeWs,
  };
}

test.describe("WebKit UX Polish 2 (#7, #8, #10, #12, #13, #16, #17)", () => {
  test("#7, #12, #13: stacked review file tree height > 76px, dir truncates while filename stays visible, and Changes options is never clipped at 1000px", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1000, height: 720 });
    await setupMockBridge(page, {
      diffFiles: makeDiffFiles(12, true),
    });
    await page.goto("/?pt_token=test");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open Review via shortcut ⌥⌘B.
    await page.keyboard.press(`${PRIMARY_MOD}+Alt+b`);
    const viewer = page.locator("[data-diff-viewer]");
    await expect(viewer).toBeVisible();
    await expect(viewer).toHaveClass(/is-stacked-sidebar/);

    // #7: Stacked file list should NOT be capped at 76px (~2 files); it should show many files up to min(35%, 240px).
    const sidebarMetrics = await viewer.evaluate((el) => {
      const sidebar = el.querySelector<HTMLElement>(".diff-sidebar")!;
      const list = el.querySelector<HTMLElement>("[data-diff-file-list]")!;
      const workspace = el.querySelector<HTMLElement>(".diff-workspace")!;
      return {
        sidebarHeight: sidebar.getBoundingClientRect().height,
        listHeight: list.getBoundingClientRect().height,
        workspaceHeight: workspace.getBoundingClientRect().height,
        itemCount: list.querySelectorAll(".diff-file-list-item").length,
      };
    });
    expect(sidebarMetrics.itemCount).toBe(12);
    expect(sidebarMetrics.listHeight).toBeGreaterThan(120);
    expect(sidebarMetrics.sidebarHeight).toBeLessThanOrEqual(242);

    // #13: At 1000px window width, toolbar does not clip behind hidden horizontal scrollbar and Changes options button is fully visible and clickable.
    const toolbarMetrics = await viewer.evaluate((el) => {
      const toolbar = el.querySelector<HTMLElement>("[data-diff-toolbar]")!;
      const optionsBtn = el.querySelector<HTMLElement>("[data-diff-options-btn]")!;
      const label = optionsBtn.querySelector<HTMLElement>(".diff-options-btn-label");
      const viewerRect = el.getBoundingClientRect();
      const toolbarRect = toolbar.getBoundingClientRect();
      const btnRect = optionsBtn.getBoundingClientRect();
      return {
        scrollWidth: toolbar.scrollWidth,
        clientWidth: toolbar.clientWidth,
        btnLeft: btnRect.left,
        btnRight: btnRect.right,
        viewerRight: viewerRect.right,
        toolbarRight: toolbarRect.right,
        labelDisplay: label ? getComputedStyle(label).display : null,
      };
    });
    expect(toolbarMetrics.scrollWidth).toBeLessThanOrEqual(
      toolbarMetrics.clientWidth + 1,
    );
    expect(toolbarMetrics.btnRight).toBeLessThanOrEqual(
      toolbarMetrics.viewerRight + 1,
    );
    expect(toolbarMetrics.btnLeft).toBeGreaterThanOrEqual(0);
    expect(toolbarMetrics.labelDisplay).toBe("none");

    await viewer.locator("[data-diff-options-btn]").click();
    await expect(page.locator("[data-diff-options-menu]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-diff-options-menu]")).toHaveCount(0);

    // #12: Deep diff file header truncates .diff-dir while keeping .diff-name ("loader.rs") fully visible.
    const firstFilePath = viewer
      .locator(
        '[data-diff-file="crates/pt-core/src/very/deeply/nested/directory/structure/for/truncation/loader.rs"] .diff-file-path',
      )
      .first();
    await expect(firstFilePath).toBeVisible();
    const headerMetrics = await firstFilePath.evaluate((el) => {
      const dir = el.querySelector<HTMLElement>(".diff-dir")!;
      const name = el.querySelector<HTMLElement>(".diff-name")!;
      const pathRect = el.getBoundingClientRect();
      const nameRect = name.getBoundingClientRect();
      return {
        pathWidth: pathRect.width,
        dirWidth: dir.getBoundingClientRect().width,
        nameWidth: nameRect.width,
        nameScrollWidth: name.scrollWidth,
        nameClientWidth: name.clientWidth,
        dirText: dir.textContent,
        nameText: name.textContent,
        dirOverflow: dir.scrollWidth > dir.clientWidth,
        nameOverflow: name.scrollWidth > name.clientWidth + 1,
        nameVisibleInPath:
          nameRect.left >= pathRect.left - 1 &&
          nameRect.right <= pathRect.right + 1,
      };
    });
    expect(headerMetrics.dirText).toBe(
      "crates/pt-core/src/very/deeply/nested/directory/structure/for/truncation/",
    );
    expect(headerMetrics.nameText).toBe("loader.rs");
    expect(headerMetrics.dirOverflow).toBe(true);
    expect(
      headerMetrics.nameOverflow,
      `metrics=${JSON.stringify(headerMetrics)}`,
    ).toBe(false);
    expect(headerMetrics.nameVisibleInPath).toBe(true);
  });

  test("#10: Shift+Cmd+E (Files) focuses file filter and Opt+Cmd+B (Review) focuses diff viewer", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupMockBridge(page);
    await page.goto("/?pt_token=test");

    const composer = page.locator("[data-composer]");
    await composer.click();
    await expect(composer).toBeFocused();

    // Press Shift+Mod+E to open Files -> focus moves out of composer to the file filter input.
    await page.keyboard.press(`${PRIMARY_MOD}+Shift+e`);
    const filterInput = page.locator("[data-files-pane] [data-ft-filter]");
    await expect(filterInput).toBeVisible();
    await expect(filterInput).toBeFocused();

    // Return focus to composer, then press Opt+Mod+B to open Review -> focus moves to diff viewer.
    await composer.click();
    await expect(composer).toBeFocused();
    await page.keyboard.press(`${PRIMARY_MOD}+Alt+b`);
    const diffViewer = page.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible();
    await expect(diffViewer).toBeFocused();

    // Diff keyboard shortcut 'b' toggles sidebar immediately without typing into composer.
    await expect(diffViewer).toHaveAttribute("data-diff-sidebar-open", "true");
    await page.keyboard.press("b");
    await expect(diffViewer).toHaveAttribute("data-diff-sidebar-open", "false");
    await expect(composer).toHaveText("");
  });

  test("#8: closing terminal with Cmd+W and resolving an interrogative prompt both return focus to composer", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupMockBridge(page, {
      interrogatives: [
        {
          id: "perm-1",
          kind: "permission",
          question: "Allow running cargo test?",
          payload: {
            title: "Permission required",
            question: "Allow running cargo test?",
            permission_tool_call: {
              tool_name: "bash",
              input: { command: "cargo test" },
            },
          },
        },
      ],
    });
    await page.goto("/?pt_token=test");

    const composer = page.locator("[data-composer]");
    const interview = page.locator(".interview");
    await expect(interview).toBeVisible();

    // Focus the permission prompt and click Allow to resolve & unmount it.
    const allowBtn = interview.getByRole("button", { name: /^Allow/ });
    await allowBtn.focus();
    await expect(allowBtn).toBeFocused();
    await allowBtn.click();

    await expect(interview).toHaveCount(0);
    await expect(composer).toBeFocused();

    // Now open terminal via shortcut, then close it with Mod+W -> focus returns to composer (not <body>).
    await page.keyboard.press(`${PRIMARY_MOD}+j`);
    await expect(page.locator("[data-terminal-pane]")).toBeVisible();

    await page.keyboard.press(`${PRIMARY_MOD}+w`);
    await expect(page.locator("[data-terminal-pane]")).toHaveCount(0);
    await expect(composer).toBeFocused();

    const activeTag = await page.evaluate(() => document.activeElement?.tagName);
    expect(activeTag).not.toBe("BODY");
  });

  test("#16 & #17: cancelled turns render in muted text (not error red) and user prompt timestamps align with bubble right edge", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    const now = Date.now();
    await setupMockBridge(page, {
      transcript: [
        {
          kind: "turn",
          turn_id: "t-cancelled",
          generation: 1,
          prompt_id: "p-1",
          rewind_target_id: "rw-1",
          user_prompt: {
            text: "Please run the long benchmark",
            submitted_at: new Date(now - 120_000).toISOString(),
            images_count: 0,
            attachments: [],
          },
          activity_groups: [],
          pre_answer_prose: [],
          final_answer_markdown: null,
          completion: {
            state: "cancelled",
            reason: "cancelled",
            duration_ms: 1500,
          },
          started_at_ms: now - 120_000,
          ended_at_ms: now - 118_500,
        },
        {
          kind: "turn",
          turn_id: "t-failed",
          generation: 1,
          prompt_id: "p-2",
          rewind_target_id: "rw-2",
          user_prompt: {
            text: "Retry the request",
            submitted_at: new Date(now - 60_000).toISOString(),
            images_count: 0,
            attachments: [],
          },
          activity_groups: [],
          pre_answer_prose: [],
          final_answer_markdown: null,
          completion: {
            state: "failed",
            error_message: "upstream_rate_limit",
            duration_ms: 800,
          },
          started_at_ms: now - 60_000,
          ended_at_ms: now - 59_200,
        },
      ],
    });
    await page.goto("/?pt_token=test");

    // #16: Cancelled turn uses calm muted color (terminal-cancelled), failed turn uses error red (terminal-error).
    const cancelledBar = page.locator(
      '[data-turn="t-cancelled"] .duration.terminal-cancelled',
    );
    const failedBar = page.locator(
      '[data-turn="t-failed"] .duration.terminal-error',
    );
    await expect(cancelledBar).toBeVisible();
    await expect(cancelledBar).not.toHaveClass(/terminal-error/);
    await expect(failedBar).toBeVisible();

    const colors = await page.evaluate(() => {
      const cancelEl = document.querySelector<HTMLElement>(
        '[data-turn="t-cancelled"] .duration',
      )!;
      const failEl = document.querySelector<HTMLElement>(
        '[data-turn="t-failed"] .duration',
      )!;
      const shell = document.querySelector(".shell") ?? document.body;
      const probe = document.createElement("span");
      probe.style.color = "var(--mut)";
      shell.appendChild(probe);
      const mutColor = getComputedStyle(probe).color;
      probe.style.color = "var(--error)";
      const errColor = getComputedStyle(probe).color;
      probe.remove();
      return {
        cancelColor: getComputedStyle(cancelEl).color,
        failColor: getComputedStyle(failEl).color,
        mutColor,
        errColor,
      };
    });
    expect(colors.cancelColor).toBe(colors.mutColor);
    expect(colors.failColor).toBe(colors.errColor);
    expect(colors.cancelColor).not.toBe(colors.failColor);

    // #17: User prompt timestamp aligns with the trailing edge of the prompt bubble (not ~60px left).
    const wrap = page.locator('[data-turn="t-cancelled"] .operator-wrap');
    await expect(wrap).toBeVisible();
    const unhoveredAlignment = await wrap.evaluate((el) => {
      const bubble = el.querySelector<HTMLElement>(".operator")!;
      const time = el.querySelector<HTMLElement>(".operator-meta time.msg-time")!;
      const bRect = bubble.getBoundingClientRect();
      const tRect = time.getBoundingClientRect();
      return {
        deltaRight: Math.abs(bRect.right - tRect.right),
        bubbleRight: bRect.right,
        timeRight: tRect.right,
      };
    });
    expect(unhoveredAlignment.deltaRight).toBeLessThanOrEqual(4);

    // Hovering reveals actions without shifting the timestamp away from the bubble edge.
    await wrap.hover();
    await expect(wrap.locator(".operator-meta .msg-action").first()).toHaveCSS(
      "opacity",
      "1",
    );
    const hoveredAlignment = await wrap.evaluate((el) => {
      const bubble = el.querySelector<HTMLElement>(".operator")!;
      const time = el.querySelector<HTMLElement>(".operator-meta time.msg-time")!;
      const bRect = bubble.getBoundingClientRect();
      const tRect = time.getBoundingClientRect();
      return {
        deltaRight: Math.abs(bRect.right - tRect.right),
      };
    });
    expect(hoveredAlignment.deltaRight).toBeLessThanOrEqual(4);
  });
});
