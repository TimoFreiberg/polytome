import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;
const evidenceDir = process.env.PT_N5_EVIDENCE_DIR;

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function nextLine(child: ChildProcess, label: string): Promise<string> {
  const lines = createInterface({ input: child.stdout! });
  let timer: NodeJS.Timeout | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(([code]) => {
        throw new Error(`${label} exited early (${code})`);
      }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${label} timeout`)), 15_000);
      }),
    ]);
    return String(line);
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
  }
}

test("N5: compact TodoBar & OverviewPopover hide empty groups, open right-sidebar tabs, and stay non-modal until explicitly closed", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const sessionRich = {
    session_key: "local:n5-rich",
    host_id: "local",
    remote_host_label: null,
    session_id: "n5-rich",
    title: "Overview & Todos",
    project_path: "/repo/demo",
    project_name: "demo",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };
  const sessionEmpty = {
    ...sessionRich,
    session_key: "local:n5-empty",
    session_id: "n5-empty",
    title: "Clean Session",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionRich, sessionEmpty],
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
        };
      } else if (req.type === "subscribe_session") {
        const isRich = req.session_key === "local:n5-rich";
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: isRich ? "Overview & Todos" : "Clean Session",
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
          transcript: isRich
            ? [
                {
                  kind: "turn",
                  turn_id: "t1",
                  prompt_id: "p1",
                  user_prompt: { text: "Build the overview popover and todo bar" },
                  pre_answer_prose: [],
                  activity_groups: [],
                  final_answer_markdown: "Implemented the overview popover and compact todo bar.",
                  completion: { state: "completed_collapsed", duration_ms: 1400 },
                },
              ]
            : [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: isRich
            ? {
                jobs: [
                  {
                    handle: "sub-audit",
                    job_kind: "subagent",
                    status: "running",
                    label: "Audit layout",
                  },
                  {
                    handle: "shell-test",
                    job_kind: "shell",
                    status: "completed",
                    label: "pnpm check",
                  },
                ],
                artifacts: [
                  {
                    artifact_key: "arch-html",
                    kind: "html",
                    title: "Architecture",
                    path: "scratch/architecture.html",
                    source: "scratch",
                    mentioned: true,
                  },
                ],
                surfaces: [],
                flags: [],
                todos: [
                  { id: "td-1", title: "Wire overview trigger in header", status: "done", depends_on: [] },
                  { id: "td-2", title: "Build compact todo bar above composer", status: "in_progress", depends_on: [] },
                  { id: "td-3", title: "Verify narrow viewport layout", status: "pending", depends_on: [] },
                  { id: "td-4", title: "Wait for upstream schema merge", status: "blocked", depends_on: [] },
                  { id: "td-5", title: "Drop legacy strip fallback", status: "cancelled", depends_on: [] },
                ],
              }
            : { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] },
        };
      } else if (req.type === "session_evidence") {
        data = {
          session_key: req.session_key,
          entries:
            req.session_key === "local:n5-rich"
              ? [
                  {
                    call_id: "c1",
                    turn_index: 0,
                    kind: "edit",
                    abs_path: "/repo/demo/src/Session.tsx",
                    diff_preview: {
                      summary: "Edited Session.tsx",
                      new_path: "src/Session.tsx",
                      added_lines: 12,
                      removed_lines: 3,
                      omitted_line_count: 0,
                      lines: [],
                    },
                  },
                  {
                    call_id: "c2",
                    turn_index: 0,
                    kind: "write",
                    abs_path: "/repo/demo/preview/report.html",
                    diff_preview: {
                      summary: "Created report.html",
                      new_path: "preview/report.html",
                      added_lines: 24,
                      removed_lines: 0,
                      omitted_line_count: 0,
                      lines: [],
                    },
                  },
                ]
              : [],
        };
      } else if (req.type === "get_job_detail") {
        data = {
          summary: { handle: req.handle, job_kind: "subagent", status: "running", label: "Audit layout" },
          stdout: "Checking layout\n",
          stderr: "",
          subagent_transcript: [],
        };
      } else if (req.type === "open_artifact_sandbox") {
        data = {
          sandbox_url: "about:blank",
          frame_nonce: "nonce-1",
          content_kind: "html",
        };
      } else if (req.type === "resolve_transcript_paths") {
        data = {
          matches: [
            {
              candidate: req.candidates[0],
              best: {
                rel_path: "src/Session.tsx",
                abs_path: "/repo/demo/src/Session.tsx",
                source: "session_evidence",
              },
              alternatives: [],
            },
          ],
        };
      } else if (req.type === "fs_read") {
        data = {
          rel_path: req.rel_path,
          content: "export const ok = true;\n",
          sha256: "abc",
          size: 24,
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Overview & Todos" })).toBeVisible();

  // 1. TodoBar renders collapsed above composer with "1/5 steps" and active step summary.
  const todoBar = p.locator("[data-todo-bar]");
  await expect(todoBar).toBeVisible();
  await expect(todoBar).toHaveAttribute("data-todo-expanded", "false");
  await expect(todoBar.locator("[data-todo-bar-count]")).toHaveText("1/5 steps");
  await expect(todoBar.locator("[data-todo-bar-active]")).toContainText("Build compact todo bar");
  await expect(todoBar.locator("[data-todo-bar-list]")).toHaveCount(0);

  // Expand TodoBar and verify all 5 status icons/rows render, keeping "blocked" distinct from "cancelled".
  await todoBar.locator("[data-todo-bar-toggle]").click();
  await expect(todoBar).toHaveAttribute("data-todo-expanded", "true");
  await expect(todoBar.locator('[data-todo-item="td-1"]')).toHaveAttribute("data-todo-status", "completed");
  await expect(todoBar.locator('[data-todo-item="td-2"]')).toHaveAttribute("data-todo-status", "in_progress");
  await expect(todoBar.locator('[data-todo-item="td-3"]')).toHaveAttribute("data-todo-status", "pending");

  const blockedItem = todoBar.locator('[data-todo-item="td-4"]');
  await expect(blockedItem).toHaveAttribute("data-todo-status", "blocked");
  await expect(blockedItem.locator(".todo-item-icon")).toHaveAttribute("aria-label", "Blocked");
  await expect(blockedItem).toHaveCSS("text-decoration-line", "none");

  const cancelledItem = todoBar.locator('[data-todo-item="td-5"]');
  await expect(cancelledItem).toHaveAttribute("data-todo-status", "cancelled");
  await expect(cancelledItem.locator(".todo-item-icon")).toHaveAttribute("aria-label", "Cancelled");
  await expect(cancelledItem).toHaveCSS("text-decoration-line", "line-through");

  // 0. Main conversation header shows only the Overview trigger; session files/panes live in the overview popover.
  // Because sessionRich has a subagent, OverviewPopover auto-expanded; dismiss it before testing the right-sidebar menu.
  const launchers = p.locator(".wb-actions");
  await expect(launchers.locator("[data-open-pane]")).toHaveCount(0);
  await expect(launchers.locator("[data-wb-launcher-overflow]")).toHaveCount(0);
  await expect(launchers.locator("[data-overview-trigger]")).toBeVisible();
  await expect(p.locator("[data-overview-popover]")).toBeVisible();
  await p.locator("[data-overview-close]").click();
  await expect(p.locator("[data-overview-popover]")).toHaveCount(0);

  // 0b. FR #9: Opening right sidebar with zero tabs shows Antigravity-style empty launcher.
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);
  await p.locator("[data-toggle-drawer]").click();
  const rsEmpty = p.locator("[data-rs-empty]");
  await expect(rsEmpty).toBeVisible();
  const rsSearch = rsEmpty.locator("[data-rs-empty-search]");
  await expect(rsSearch).toHaveAttribute("placeholder", "Search files or commands…");
  await expect(rsEmpty.locator('[data-rs-action="review"]')).toContainText("Review");
  await expect(rsEmpty.locator('[data-rs-action="files"]')).toContainText("Open file");
  await expect(rsEmpty.locator('[data-rs-action="terminal"]')).toContainText("Terminal");
  await expect(rsEmpty.locator("[data-rs-bg-tasks]")).toBeVisible();
  await expect(rsEmpty.locator("[data-rs-bg-tasks-count]")).toHaveText("2");
  await expect(rsEmpty.locator('[data-rs-bg-task="job:sub-audit"]')).toBeVisible();
  await expect(rsEmpty.locator('[data-rs-bg-task="job:shell-test"]')).toBeVisible();

  // Search filters actions and tasks.
  await rsSearch.fill("term");
  await expect(rsEmpty.locator('[data-rs-action="terminal"]')).toBeVisible();
  await expect(rsEmpty.locator('[data-rs-action="review"]')).toHaveCount(0);
  await rsSearch.fill("");
  await expect(rsEmpty.locator('[data-rs-action="review"]')).toBeVisible();
  await expect(rsEmpty.locator("[data-rs-empty-menu]")).toHaveCount(0);

  // Clicking each quick action and background task opens the corresponding tab.
  await rsEmpty.locator('[data-rs-action="review"]').click();
  await expect(p.locator('[data-pane="jj"]')).toBeVisible();
  await p.locator('[data-tab-close="jj"]').click();
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);

  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="files"]').click();
  await expect(p.locator('[data-pane="files"]')).toBeVisible();
  await p.locator('[data-tab-close="files"]').click();
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);

  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="terminal"]').click();
  await expect(p.locator('[data-pane="terminal"]')).toBeVisible();
  await p.locator('[data-tab-close="terminal"]').click();
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);

  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-bg-task="job:sub-audit"]').click();
  await expect(p.locator('[data-pane="job:sub-audit"]')).toBeVisible();
  await p.locator('[data-tab-close="job:sub-audit"]').click();
  await expect(p.locator("[data-right-sidebar]")).toHaveCount(0);

  // 2. Open OverviewPopover via header trigger; populated [Review / Files / Jobs] groups show with counts.
  const trigger = p.locator("[data-overview-trigger]");
  await trigger.click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();
  await expect(popover.locator("[data-overview-group]")).toHaveCount(3);
  await expect(popover.locator("[data-overview-group]").nth(0)).toHaveAttribute("data-overview-group", "review");
  await expect(popover.locator("[data-overview-group]").nth(1)).toHaveAttribute("data-overview-group", "files");
  await expect(popover.locator("[data-overview-group]").nth(2)).toHaveAttribute("data-overview-group", "jobs");
  await expect(popover.locator('[data-overview-count="review"]')).toHaveText("1");
  await expect(popover.locator('[data-overview-count="files"]')).toHaveText("2");
  await expect(popover.locator('[data-overview-count="jobs"]')).toHaveText("2");
  await expect(popover.locator('[data-overview-item="change:preview/report.html"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-item="artifact:attached:arch-html"]')).toBeVisible();
  await expect(popover.locator('[data-overview-item="artifact:evidence:preview/report.html"]')).toBeVisible();
  await expect(popover.locator('[data-overview-item^="surface:"]')).toHaveCount(0);

  // Gate V screenshots (normal 1340x870 + narrow 760x520).
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
    await p.screenshot({ path: join(evidenceDir, "n5-normal.png") });
    await p.setViewportSize({ width: 760, height: 520 });
    await expect(popover).toBeVisible();
    await expect(todoBar).toBeVisible();
    await p.screenshot({ path: join(evidenceDir, "n5-narrow.png") });
    await p.setViewportSize({ width: 1340, height: 870 });
  }

  // 3. Escape closes popover and returns focus to trigger; Cmd+E reopens; outside click in composer keeps it open (non-modal); Cmd+E closes it.
  await p.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await p.keyboard.press("Meta+KeyE");
  await expect(popover).toBeVisible();
  await p.locator("[data-composer]").click();
  await expect(popover).toBeVisible();
  await p.keyboard.press("Meta+KeyE");
  await expect(popover).toHaveCount(0);

  // 4. Clicking items in OverviewPopover opens their right-sidebar tabs while keeping Overview open non-modally.
  await trigger.click();
  await popover.locator('[data-overview-item="job:sub-audit"]').click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="job:sub-audit"]')).toBeVisible();

  await popover.locator('[data-overview-item="artifact:attached:arch-html"]').click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="file:arch-html"]')).toBeVisible();

  await popover.locator("[data-overview-close]").click();
  await expect(popover).toHaveCount(0);

  // 5. Collapse TodoBar, then switch to empty session: TodoBar is hidden and Overview shows empty state.
  await todoBar.locator("[data-todo-bar-toggle]").click();
  await expect(todoBar).toHaveAttribute("data-todo-expanded", "false");

  await p.locator(".session", { hasText: "Clean Session" }).click();
  await expect(p.locator("[data-todo-bar]")).toHaveCount(0);
  await trigger.click();
  await expect(p.locator("[data-overview-empty]")).toHaveText("Nothing in this session yet");
  await expect(p.locator("[data-overview-group]")).toHaveCount(0);
  await p.keyboard.press("Escape");

  // Clean Session empty right sidebar shows Background Tasks count 0 cleanly.
  await p.locator("[data-toggle-drawer]").click();
  await expect(p.locator("[data-rs-empty]")).toBeVisible();
  await expect(p.locator("[data-rs-bg-tasks-count]")).toHaveText("0");

  expect(pageErrors).toEqual([]);
});

test("N5: real pt-sim-fixture session populates OverviewPopover groups and opens artifact/job/diff tabs", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-n5-overview-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0n5ovr-overview",
        "--title",
        "N5 Live Overview",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    host = spawn(
      resolve(hostBinary!),
      ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PT_NO_BROWSER_OPEN: "1" },
      },
    );
    const bootUrl = await nextLine(host, "pt-headless-host");

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(bootUrl, { waitUntil: "domcontentloaded" });
    await page.locator(".session button.fill").filter({ hasText: "N5 Live Overview" }).click();

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();
    await expect(page.locator("[data-todo-bar]")).toHaveCount(0);

    // Add a subagent job and run scripted file-tools turn so Changes, Jobs, Artifacts, and Surfaces populate.
    fixture.stdin!.write(
      JSON.stringify({ cmd: "add_job", handle: "sub-review", kind: "subagent", status: "completed", stdout: "ok\n" }) +
        "\n",
    );
    fixture.stdin!.write(JSON.stringify({ cmd: "enqueue_file_tools_turn" }) + "\n");
    await composer.click();
    await composer.fill("Run overview fixture turn");
    await composer.press("Enter");
    await expect(page.getByText("Grouped the latency bars")).toBeVisible({ timeout: 20_000 });

    const trigger = page.locator("[data-overview-trigger]");
    const popover = page.locator("[data-overview-popover]");
    if (!(await popover.isVisible())) await trigger.click();
    await expect(popover).toBeVisible();
    await expect(popover.locator('[data-overview-group="review"]')).toBeVisible();
    await expect(popover.locator('[data-overview-group="files"]')).toBeVisible();
    await expect(popover.locator('[data-overview-group="jobs"]')).toBeVisible();
    await expect(popover.locator('[data-overview-group="files"] [data-overview-item^="surface:"]')).toBeVisible();

    await popover.getByText("Other scratch files (1)").click();
    // Clicking the scratch HTML artifact opens the isolated Artifact right-sidebar tab while keeping Overview open.
    await popover.locator('[data-overview-group="files"] [data-overview-item^="artifact:"]').first().click();
    await expect(popover).toBeVisible();
    await expect(page.locator("[data-right-sidebar] iframe")).toBeVisible({ timeout: 15_000 });

    // Clicking Diff action in Changes opens the filtered Diff tab while keeping Overview open.
    await popover.locator("[data-overview-open-diff]").click();
    await expect(popover).toBeVisible();
    await expect(page.locator('[data-pane="jj"]')).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup().catch(() => {});
    await rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("FR 7–10 Search: RightSidebar seeds CommandPalette with trimmed one-time query on Enter/click, ignores blank whitespace, allows edits, and does not persist to shortcut open", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const historyQueries: string[] = [];
  const textSearchQueries: string[] = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:search-seed",
              host_id: "local",
              remote_host_label: null,
              session_id: "search-seed",
              title: "Seeded Search Session",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Seeded Search Session",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "fs_catalog") {
        data = {
          entries: [
            { rel_path: "src/needle.ts", size: 120 },
            { rel_path: "src/needle-two.ts", size: 140 },
            { rel_path: "src/alpha-file.ts", size: 100 },
          ],
        };
      } else if (req.type === "list_historical_sessions") {
        historyQueries.push(String(req.query ?? ""));
        data = { entries: [] };
      } else if (req.type === "search_conversations") {
        textSearchQueries.push(String(req.query ?? ""));
        data = { hits: [], warnings: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Seeded Search Session" })).toBeVisible();

  await p.locator("[data-toggle-drawer]").click();
  const rsSearch = p.locator("[data-rs-empty-search]");
  await expect(rsSearch).toBeVisible();

  const paletteInput = p.locator("[data-palette-input]");

  // 1. Enter with leading/trailing whitespace seeds trimmed query before initial search, and allows edits.
  await rsSearch.fill("  needle  ");
  await rsSearch.press("Enter");
  await expect(paletteInput).toBeVisible();
  await expect(paletteInput).toHaveValue("needle");
  await expect.poll(() => historyQueries.length).toBeGreaterThan(0);
  expect(historyQueries[0]).toBe("needle");
  await expect.poll(() => textSearchQueries.length).toBeGreaterThan(0);
  expect(textSearchQueries[0]).toBe("needle");
  await expect(p.locator('[data-palette-item="file:src/needle.ts"]')).toBeVisible();
  await expect(p.locator('[data-palette-item="file:src/alpha-file.ts"]')).toHaveCount(0);

  // Subsequent edits in the palette work normally.
  await paletteInput.fill("needle-two");
  await expect(paletteInput).toHaveValue("needle-two");
  await expect(p.locator('[data-palette-item="file:src/needle-two.ts"]')).toBeVisible();
  await expect(p.locator('[data-palette-item="file:src/needle.ts"]')).toHaveCount(0);

  await p.keyboard.press("Escape");
  await expect(paletteInput).toHaveCount(0);

  // 2. Click on "Search … in command palette…" with whitespace seeds trimmed query.
  const histBeforeClick = historyQueries.length;
  await rsSearch.fill("  alpha-file  ");
  const paletteAction = p.locator('[data-rs-action="palette"]');
  await expect(paletteAction).toContainText("Search “alpha-file” in command palette");
  await paletteAction.click();
  await expect(paletteInput).toBeVisible();
  await expect(paletteInput).toHaveValue("alpha-file");
  await expect.poll(() => historyQueries.length).toBeGreaterThan(histBeforeClick);
  expect(historyQueries[histBeforeClick]).toBe("alpha-file");
  await expect(p.locator('[data-palette-item="file:src/alpha-file.ts"]')).toBeVisible();
  await expect(p.locator('[data-palette-item="file:src/needle.ts"]')).toHaveCount(0);

  await p.keyboard.press("Escape");
  await expect(paletteInput).toHaveCount(0);

  // 3. Subsequent unseeded shortcut opening (⌘K) does NOT retain the previous seeded query.
  const histBeforeShortcut = historyQueries.length;
  await p.keyboard.press("Meta+k");
  await expect(paletteInput).toBeVisible();
  await expect(paletteInput).toHaveValue("");
  await expect.poll(() => historyQueries.length).toBeGreaterThan(histBeforeShortcut);
  expect(historyQueries[histBeforeShortcut]).toBe("");

  await p.keyboard.press("Escape");
  await expect(paletteInput).toHaveCount(0);

  // 4. Blank whitespace does not show palette action or seed junk when opening search via shortcut.
  const histBeforeBlank = historyQueries.length;
  await rsSearch.fill("   ");
  await expect(p.locator('[data-rs-action="palette"]')).toHaveCount(0);
  await p.keyboard.press("Meta+k");
  await expect(paletteInput).toBeVisible();
  await expect(paletteInput).toHaveValue("");
  await expect.poll(() => historyQueries.length).toBeGreaterThan(histBeforeBlank);
  expect(historyQueries[histBeforeBlank]).toBe("");

  expect(pageErrors).toEqual([]);
});

test("FR 7–10 OverviewPopover: relativizes only at project directory boundary (with trailing slash) and excludes out-of-root paths", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const fsReadPaths: string[] = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:path-id",
              host_id: "local",
              remote_host_label: null,
              session_id: "path-id",
              title: "Path Identity",
              project_path: "/repo/",
              project_name: "repo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Path Identity",
            title_is_manual: false,
            starred: false,
            cwd: "/repo/",
            project_cwd: "/repo/",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [
              { path: "/repo/a", mode: "read" },
              { path: "/repo2/a", mode: "read" },
              { path: ".//repo2/a", mode: "read" },
            ],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = {
          session_key: req.session_key,
          entries: [
            { call_id: "r1", turn_index: 0, kind: "read", abs_path: "/repo/read-only.ts" },
            { call_id: "r2", turn_index: 0, kind: "read", abs_path: "/repo2/a" },
          ],
        };
      } else if (req.type === "fs_read") {
        fsReadPaths.push(String(req.rel_path));
        data = {
          rel_path: req.rel_path,
          content: `content of ${req.rel_path}\n`,
          sha256: "abc",
          size: 24,
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Path Identity" })).toBeVisible();

  const trigger = p.locator("[data-overview-trigger]");
  await trigger.click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();

  // Out-of-project /repo2/a and read-only evidence are excluded; in-project /repo/a -> a and .//repo2/a -> repo2/a remain distinct.
  await expect(popover.locator('[data-overview-count="files"]')).toHaveText("2");
  await expect(popover.locator("[data-overview-read-toggle]")).toHaveCount(0);

  const inRepoRow = popover.locator('[data-overview-item="file:flag:a"]');
  const externalAbsRow = popover.locator('[data-overview-item="file:flag:/repo2/a"]');
  const externalReadRow = popover.locator('[data-overview-item="file:read:/repo2/a"]');
  const readOnlyRow = popover.locator('[data-overview-item="file:read:read-only.ts"]');
  const relativeSiblingRow = popover.locator('[data-overview-item="file:flag:repo2/a"]');

  await expect(inRepoRow).toBeVisible();
  await expect(inRepoRow.locator("[data-overview-path]")).toHaveText("a");

  await expect(externalAbsRow).toHaveCount(0);
  await expect(externalReadRow).toHaveCount(0);
  await expect(readOnlyRow).toHaveCount(0);

  await expect(relativeSiblingRow).toBeVisible();
  await expect(relativeSiblingRow.locator("[data-overview-path]")).toHaveText("repo2/a");
  await expect(relativeSiblingRow.locator("[data-overview-mode]")).toHaveText("read");

  // Open each in-project target while Overview stays open and verify distinct pane IDs and fs_read targets.
  await inRepoRow.click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="fs:a"]')).toBeVisible();

  await popover.locator('[data-overview-item="file:flag:repo2/a"]').click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="fs:repo2/a"]')).toBeVisible();

  await expect.poll(() => fsReadPaths).toEqual(["a", "repo2/a"]);
  expect(pageErrors).toEqual([]);
});

test("OverviewPopover & Workbench: preserves significant leading/trailing filename whitespace in keys, pane IDs, and fs_read targets", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const fsReadPaths: string[] = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:ws-names",
              host_id: "local",
              remote_host_label: null,
              session_id: "ws-names",
              title: "Whitespace Filenames",
              project_path: "/repo",
              project_name: "repo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Whitespace Filenames",
            title_is_manual: false,
            starred: false,
            cwd: "/repo",
            project_cwd: "/repo",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [
              { path: " notes.md", mode: "" },
              { path: "notes.md", mode: "" },
              { path: "notes.md ", mode: "" },
            ],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "fs_read") {
        fsReadPaths.push(String(req.rel_path));
        data = {
          rel_path: req.rel_path,
          content: `content of [${req.rel_path}]\n`,
          sha256: "abc",
          size: 24,
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Whitespace Filenames" })).toBeVisible();

  const trigger = p.locator("[data-overview-trigger]");
  await trigger.click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();

  // All 3 whitespace-distinct filenames must appear without collapsing and render visibly distinct labels.
  await expect(popover.locator('[data-overview-count="files"]')).toHaveText("3");
  const leadingRow = popover.locator('[data-overview-item="file:flag: notes.md"]');
  const plainRow = popover.locator('[data-overview-item="file:flag:notes.md"]');
  const trailingRow = popover.locator('[data-overview-item="file:flag:notes.md "]');
  await expect(leadingRow).toBeVisible();
  await expect(plainRow).toBeVisible();
  await expect(trailingRow).toBeVisible();

  await expect(leadingRow.locator(".overview-row-main")).toHaveText("␣notes.md");
  await expect(leadingRow.locator("[data-overview-path]")).toHaveText("␣notes.md");
  await expect(leadingRow.locator(".overview-row-main")).toHaveCSS("white-space", "pre");
  await expect(plainRow.locator(".overview-row-main")).toHaveText("notes.md");
  await expect(plainRow.locator("[data-overview-path]")).toHaveText("notes.md");
  await expect(trailingRow.locator(".overview-row-main")).toHaveText("notes.md␣");
  await expect(trailingRow.locator("[data-overview-path]")).toHaveText("notes.md␣");

  // Clicking each opens a distinct pane ID, renders a distinct tab label, and requests the exact untrimmed rel_path while keeping Overview open.
  await leadingRow.click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="fs: notes.md"]')).toBeVisible();
  await expect(p.locator('[data-tab-id="fs: notes.md"] .rs-tab-btn .preserve-space')).toHaveText("␣notes.md");

  await popover.locator('[data-overview-item="file:flag:notes.md"]').click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="fs:notes.md"]')).toBeVisible();
  await expect(p.locator('[data-tab-id="fs:notes.md"] .rs-tab-btn .preserve-space')).toHaveText("notes.md");

  await popover.locator('[data-overview-item="file:flag:notes.md "]').click();
  await expect(popover).toBeVisible();
  await expect(p.locator('[data-pane="fs:notes.md "]')).toBeVisible();
  await expect(p.locator('[data-tab-id="fs:notes.md "] .rs-tab-btn .preserve-space')).toHaveText("notes.md␣");

  await expect.poll(() => fsReadPaths).toEqual([" notes.md", "notes.md", "notes.md "]);
  expect(pageErrors).toEqual([]);
});

test("OverviewPopover layout: long nested paths and flag modes remain unclipped and visually distinct at 1340x870 and 760x520", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:long-paths",
              host_id: "local",
              remote_host_label: null,
              session_id: "long-paths",
              title: "Long External Paths",
              project_path: "/repo",
              project_name: "repo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Long External Paths",
            title_is_manual: false,
            starred: false,
            cwd: "/repo",
            project_cwd: "/repo",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [
              { path: "/repo/packages/services/projects/alpha/src/index.ts", mode: "read" },
              { path: "/repo/packages/services/projects/bravo/src/index.ts", mode: "write" },
            ],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Long External Paths" })).toBeVisible();

  await p.locator("[data-overview-trigger]").click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();

  for (const vp of [
    { width: 1340, height: 870 },
    { width: 760, height: 520 },
  ]) {
    await p.setViewportSize(vp);
    const alphaRow = popover.locator('[data-overview-item="file:flag:packages/services/projects/alpha/src/index.ts"]');
    const bravoRow = popover.locator('[data-overview-item="file:flag:packages/services/projects/bravo/src/index.ts"]');
    await expect(alphaRow).toBeVisible();
    await expect(bravoRow).toBeVisible();

    await expect(alphaRow.locator("[data-overview-mode]")).toHaveText("read");
    await expect(bravoRow.locator("[data-overview-mode]")).toHaveText("write");
    await expect(alphaRow.locator("[data-overview-path]")).toHaveText("packages/services/projects/alpha/src/index.ts");
    await expect(bravoRow.locator("[data-overview-path]")).toHaveText("packages/services/projects/bravo/src/index.ts");

    const metrics = await popover.evaluate((popEl) => {
      const popRect = popEl.getBoundingClientRect();
      const rows = Array.from(popEl.querySelectorAll<HTMLElement>("[data-overview-item]"));
      return rows.map((row) => {
        const modeEl = row.querySelector<HTMLElement>("[data-overview-mode]")!;
        const pathEl = row.querySelector<HTMLElement>("[data-overview-path]")!;
        const modeRect = modeEl.getBoundingClientRect();
        const pathRect = pathEl.getBoundingClientRect();
        return {
          modeClipped: modeEl.scrollWidth > modeEl.clientWidth + 1,
          pathClipped: pathEl.scrollWidth > pathEl.clientWidth + 1,
          modeWithinPopover: modeRect.right <= popRect.right + 1,
          pathWithinPopover: pathRect.right <= popRect.right + 1,
          pathText: pathEl.innerText,
          modeText: modeEl.innerText,
        };
      });
    });

    expect(metrics).toHaveLength(2);
    for (const m of metrics) {
      expect(m.modeClipped).toBe(false);
      expect(m.pathClipped).toBe(false);
      expect(m.modeWithinPopover).toBe(true);
      expect(m.pathWithinPopover).toBe(true);
    }
    expect(metrics[0]!.pathText).toContain("alpha/src/index.ts");
    expect(metrics[1]!.pathText).toContain("bravo/src/index.ts");
    expect(metrics[0]!.modeText).toBe("read");
    expect(metrics[1]!.modeText).toBe("write");
  }

  expect(pageErrors).toEqual([]);
});

test("Overview exposes active_plan even when no other attachments exist and opens the plan pane", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:plan-only",
              host_id: "local",
              remote_host_label: null,
              session_id: "plan-only",
              title: "Plan Only Session",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Plan Only Session",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            active_plan: {
              path: "/repo/demo/docs/implementation-plan.md",
              content: "# Implementation Plan\n\n- Step 1: Wire active plan in Overview",
            },
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Plan Only Session" })).toBeVisible();

  await p.locator("[data-overview-trigger]").click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();
  await expect(popover.locator("[data-overview-empty]")).toHaveCount(0);

  const planRow = popover.locator('[data-overview-group="plan"] [data-overview-item="plan"]');
  await expect(planRow).toBeVisible();
  await expect(planRow).toContainText("implementation-plan.md");
  await expect(planRow.locator("[data-overview-path]")).toHaveText("docs/implementation-plan.md");

  await planRow.click();
  await expect(popover).toBeVisible();
  const planPane = p.locator('[data-pane="plan"]');
  await expect(planPane).toBeVisible();
  await expect(planPane).toContainText("Implementation Plan");
  await expect(planPane).toContainText("Step 1: Wire active plan in Overview");

  expect(pageErrors).toEqual([]);
});

test("Pointing mode allows commenting on CodeMirror lines with data-origin while rejecting composer contenteditable", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:cm-point",
              host_id: "local",
              remote_host_label: null,
              session_id: "cm-point",
              title: "CodeMirror Pointing",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "CodeMirror Pointing",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [{ path: "src/app.ts", mode: "read" }],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          rel_path: req.rel_path,
          content: "export const greeting = 'hello';\nexport const count = 42;\n",
          sha256: "abc",
          size: 58,
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "CodeMirror Pointing" })).toBeVisible();

  // Open the source file in the right sidebar via Overview.
  await p.locator("[data-overview-trigger]").click();
  await p.locator('[data-overview-popover] [data-overview-item="file:flag:src/app.ts"]').click();
  const cmLine = p.locator('.cm-line[data-origin="src/app.ts L2"]');
  await expect(cmLine).toBeVisible();

  // Enter pointing mode.
  await p.keyboard.press("Meta+Alt+Shift+KeyP");
  await expect(p.locator("body")).toHaveClass(/pointing/);

  // Clicking the composer [contenteditable] must NOT open a comment editor.
  const composer = p.locator("[data-composer]");
  await composer.click();
  await expect(p.locator(".pin")).toHaveCount(0);

  // Clicking the annotated CodeMirror line inside .cm-content[contenteditable] MUST open a comment editor.
  await cmLine.click();
  await expect(p.locator(".pin textarea")).toBeVisible();
  await p.locator(".pin textarea").fill("Verify magic constant");
  await p.locator(".pin textarea").press("Enter");
  await expect(p.locator("body")).not.toHaveClass(/pointing/);
  await expect(composer.locator(".chip")).toHaveCount(1);
  await expect(composer.locator(".chip")).toContainText("src/app.ts L2");

  expect(pageErrors).toEqual([]);
});

test("Overview auto-expands on first subagent, sticks closed after Esc/dismiss, sticks open on explicit open, and shows attention dot when closed with active jobs", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const sessionA = {
    session_key: "local:auto-a",
    host_id: "local",
    remote_host_label: null,
    session_id: "auto-a",
    title: "Auto Overview A",
    project_path: "/repo/demo",
    project_name: "demo",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };
  const sessionB = {
    ...sessionA,
    session_key: "local:auto-b",
    session_id: "auto-b",
    title: "Auto Overview B",
  };

  let attachedA: {
    jobs: Array<{
      handle: string;
      job_kind: string;
      status: string;
      label: string;
    }>;
    artifacts: unknown[];
    surfaces: unknown[];
    flags: unknown[];
    todos: unknown[];
  } = { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] };

  let activeWs: { send: (data: string) => void } | null = null;
  const pushAttachedA = (
    jobs: Array<{
      handle: string;
      job_kind: string;
      status: string;
      label: string;
    }>,
  ) => {
    attachedA = { ...attachedA, jobs };
    activeWs?.send(
      JSON.stringify({
        event: {
          type: "session_attached_updated",
          session_key: "local:auto-a",
          attached: attachedA,
        },
      }),
    );
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA, sessionB],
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
        };
      } else if (req.type === "subscribe_session") {
        const isA = req.session_key === "local:auto-a";
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: isA ? "Auto Overview A" : "Auto Overview B",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: isA
            ? attachedA
            : { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Auto Overview A" })).toBeVisible();

  const trigger = p.locator("[data-overview-trigger]");
  const popover = p.locator("[data-overview-popover]");
  const dot = trigger.locator("[data-overview-attention-dot]");

  // 1. Starts closed (undefined pref, no subagents, no active jobs).
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(popover).toHaveCount(0);
  await expect(dot).toHaveCount(0);

  // 2. Active non-subagent shell job does NOT auto-expand, but DOES show attention dot.
  pushAttachedA([
    { handle: "sh-1", job_kind: "shell", status: "running", label: "cargo test" },
  ]);
  await expect(popover).toHaveCount(0);
  await expect(trigger).toHaveAttribute("data-overview-attention", "true");
  await expect(dot).toBeVisible();

  // 3. First subagent arrives while pref is undefined -> auto-expands in 270-320px responsive width range, hides dot.
  pushAttachedA([
    { handle: "sh-1", job_kind: "shell", status: "running", label: "cargo test" },
    { handle: "sub-1", job_kind: "subagent", status: "running", label: "Audit agent" },
  ]);
  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(dot).toHaveCount(0);
  await expect
    .poll(async () => {
      const w = Math.round((await popover.boundingBox())?.width ?? 0);
      return w >= 270 && w <= 320;
    })
    .toBe(true);

  // Non-modal: outside clicks in chat stage or composer do NOT dismiss the auto-expanded popover.
  await p.locator("[data-composer]").click();
  await expect(popover).toBeVisible();
  await p.locator(".chat-stage").click({ position: { x: 20, y: 20 } });
  await expect(popover).toBeVisible();

  // 4. Esc while focus is outside Overview does NOT dismiss it; Esc when focused inside Overview dismisses and sets pref=false -> sticks closed and shows attention dot while active.
  await p.keyboard.press("Escape");
  await expect(popover).toBeVisible();
  await popover.locator("[data-overview-close]").focus();
  await p.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  await expect(dot).toBeVisible();

  // Another subagent arriving must NOT re-open while pref is false.
  pushAttachedA([
    { handle: "sh-1", job_kind: "shell", status: "running", label: "cargo test" },
    { handle: "sub-1", job_kind: "subagent", status: "running", label: "Audit agent" },
    { handle: "sub-2", job_kind: "subagent", status: "queued", label: "Verify agent" },
  ]);
  await expect(popover).toHaveCount(0);
  await expect(dot).toBeVisible();

  // Switching to session B and back preserves pref=false (sticks closed).
  await p.locator(".session", { hasText: "Auto Overview B" }).click();
  await expect(popover).toHaveCount(0);
  await expect(dot).toHaveCount(0);
  await p.locator(".session", { hasText: "Auto Overview A" }).click();
  await expect(popover).toHaveCount(0);
  await expect(dot).toBeVisible();

  // Completing all jobs clears the attention dot.
  pushAttachedA([
    { handle: "sh-1", job_kind: "shell", status: "completed", label: "cargo test" },
    { handle: "sub-1", job_kind: "subagent", status: "completed", label: "Audit agent" },
    { handle: "sub-2", job_kind: "subagent", status: "completed", label: "Verify agent" },
  ]);
  await expect(dot).toHaveCount(0);

  // 5. Explicit user open sets pref=true -> sticks open across outside clicks & session switches.
  await trigger.click();
  await expect(popover).toBeVisible();
  await p.locator("[data-composer]").click();
  await expect(popover).toBeVisible();
  await p.locator(".session", { hasText: "Auto Overview B" }).click();
  await expect(popover).toHaveCount(0);
  await p.locator(".session", { hasText: "Auto Overview A" }).click();
  await expect(popover).toBeVisible();

  // Explicit close via ×, ⌘E, and clicking Overview trigger all close and record pref=false.
  await popover.locator("[data-overview-close]").click();
  await expect(popover).toHaveCount(0);

  await p.keyboard.press("Meta+KeyE");
  await expect(popover).toBeVisible();
  await p.keyboard.press("Meta+KeyE");
  await expect(popover).toHaveCount(0);

  await trigger.click();
  await expect(popover).toBeVisible();
  await trigger.click();
  await expect(popover).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover omits Uploads and read-only evidence, and deduplicates Review vs Files", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:dedupe-clean",
              host_id: "local",
              remote_host_label: null,
              session_id: "dedupe-clean",
              title: "Overview Dedupe Session",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Overview Dedupe Session",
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
              turn_id: "turn-up-1",
              prompt_id: "p-up-1",
              user_prompt: {
                text: "Please inspect these two uploads",
                attachments: [
                  {
                    attachment_id: "att-img-1",
                    media_type: "image/png",
                    byte_length: 24576,
                    availability: "available",
                    text_fallback: "architecture-diagram.png",
                  },
                  {
                    attachment_id: "att-pdf-2",
                    media_type: "application/pdf",
                    byte_length: 1572864,
                    availability: "available",
                    text_fallback: "spec.pdf",
                  },
                ],
              },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Updated files and reports.",
              completion: { state: "completed_collapsed", duration_ms: 800 },
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [
              {
                artifact_key: "spec-doc",
                kind: "document",
                path: "/repo/demo/docs/spec.md",
                title: "Spec Doc",
              },
            ],
            surfaces: [],
            flags: [
              // Both edited and flagged -> Review wins.
              { path: "/repo/demo/src/app.ts", mode: "read" },
              // Unedited flagged file -> stays in Files.
              { path: "/repo/demo/src/config.ts", mode: "read" },
            ],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = {
          session_key: req.session_key,
          entries: [
            // Edited + flagged -> Review only.
            { call_id: "e1", turn_index: 0, kind: "edit", abs_path: "/repo/demo/src/app.ts", added_lines: 4, removed_lines: 1 },
            // Edited + attached artifact -> Files only.
            { call_id: "e2", turn_index: 0, kind: "edit", abs_path: "/repo/demo/docs/spec.md", added_lines: 2, removed_lines: 0 },
            // Edited HTML artifact -> Files only.
            { call_id: "e3", turn_index: 0, kind: "write", abs_path: "/repo/demo/preview/report.html", added_lines: 10, removed_lines: 0 },
            // Read-only evidence -> omitted from Overview.
            { call_id: "r1", turn_index: 0, kind: "read", abs_path: "/repo/demo/README.md" },
          ],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1440, height: 900 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Overview Dedupe Session" })).toBeVisible();

  await p.locator("[data-overview-trigger]").click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();

  // Only Review and Files groups appear (no Uploads, no Read X files toggle).
  await expect(popover.locator('[data-overview-group="uploads"]')).toHaveCount(0);
  await expect(popover.locator("[data-overview-read-toggle]")).toHaveCount(0);

  // Review contains only src/app.ts (artifacts and HTML files stay in Files).
  await expect(popover.locator('[data-overview-count="review"]')).toHaveText("1");
  await expect(popover.locator('[data-overview-item="change:src/app.ts"]')).toBeVisible();
  await expect(popover.locator('[data-overview-item="change:docs/spec.md"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-item="change:preview/report.html"]')).toHaveCount(0);

  // Files contains attached artifact, HTML artifact, and unedited flagged file (not src/app.ts or README.md).
  await expect(popover.locator('[data-overview-count="files"]')).toHaveText("3");
  await expect(popover.locator('[data-overview-item="artifact:attached:spec-doc"]')).toBeVisible();
  await expect(popover.locator('[data-overview-item="artifact:evidence:preview/report.html"]')).toBeVisible();
  await expect(popover.locator('[data-overview-item="file:flag:src/config.ts"]')).toBeVisible();
  await expect(popover.locator('[data-overview-item="file:flag:src/app.ts"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-item="file:read:README.md"]')).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover latches auto-expansion when subagents clear and shows attention dot for all active job statuses", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const sessionA = {
    session_key: "local:latch-a",
    host_id: "local",
    remote_host_label: null,
    session_id: "latch-a",
    title: "Latch Session A",
    project_path: "/repo/demo",
    project_name: "demo",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };
  const sessionB = {
    ...sessionA,
    session_key: "local:latch-b",
    session_id: "latch-b",
    title: "Latch Session B",
  };

  let attachedA: {
    jobs: Array<{
      handle: string;
      job_kind: string;
      status: string;
      label: string;
    }>;
    artifacts: unknown[];
    surfaces: unknown[];
    flags: unknown[];
    todos: unknown[];
  } = { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] };

  let activeWs: { send: (data: string) => void } | null = null;
  const pushJobsA = (
    jobs: Array<{
      handle: string;
      job_kind: string;
      status: string;
      label: string;
    }>,
  ) => {
    attachedA = { ...attachedA, jobs };
    activeWs?.send(
      JSON.stringify({
        event: {
          type: "session_attached_updated",
          session_key: "local:latch-a",
          attached: attachedA,
        },
      }),
    );
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionA, sessionB],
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
        };
      } else if (req.type === "subscribe_session") {
        const isA = req.session_key === "local:latch-a";
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: isA ? "Latch Session A" : "Latch Session B",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: isA
            ? attachedA
            : { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Latch Session A" })).toBeVisible();

  const trigger = p.locator("[data-overview-trigger]");
  const popover = p.locator("[data-overview-popover]");
  const dot = trigger.locator("[data-overview-attention-dot]");

  // 1. Auto-expand on first subagent, then remove the subagent -> Overview stays open (latched).
  await expect(popover).toHaveCount(0);
  pushJobsA([
    { handle: "sub-1", job_kind: "subagent", status: "running", label: "Subagent 1" },
  ]);
  await expect(popover).toBeVisible();

  pushJobsA([]);
  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  // Switching away and back preserves latched open state.
  await p.locator(".session", { hasText: "Latch Session B" }).click();
  await expect(popover).toHaveCount(0);
  await p.locator(".session", { hasText: "Latch Session A" }).click();
  await expect(popover).toBeVisible();

  // Explicit close dismisses it and sets pref=false.
  await popover.locator("[data-overview-close]").click();
  await expect(popover).toHaveCount(0);

  // 2. Verify attention dot recognizes all active job statuses case-insensitively.
  for (const status of [
    "starting",
    "pending",
    "reconnecting",
    "in_progress",
    "reserved",
    "stopping",
    "STARTING",
    "In_Progress",
  ]) {
    pushJobsA([
      { handle: "sh-1", job_kind: "shell", status, label: `Job ${status}` },
    ]);
    await expect(dot, `expected attention dot for status=${status}`).toBeVisible();
  }

  for (const status of ["completed", "failed", "cancelled"]) {
    pushJobsA([
      { handle: "sh-1", job_kind: "shell", status, label: `Job ${status}` },
    ]);
    await expect(dot, `expected no attention dot for status=${status}`).toHaveCount(0);
  }

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover lets composer slash picker consume Escape before dismissing Overview", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:esc-prio",
              host_id: "local",
              remote_host_label: null,
              session_id: "esc-prio",
              title: "Escape Priority Session",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
          archived_recent: [],
          slash_commands: [
            {
              canonical: "/help",
              aliases: ["/h"],
              category: "immediate",
              description: "Show commands",
            },
          ],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Escape Priority Session",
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
          transcript: [],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [
              {
                handle: "sub-1",
                job_kind: "subagent",
                status: "running",
                label: "Helper",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "search_session_files") {
        data = {
          items: [
            { rel_path: "src/Session.tsx", score: 100 },
          ],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Escape Priority Session" })).toBeVisible();

  const trigger = p.locator("[data-overview-trigger]");
  const popover = p.locator("[data-overview-popover]");
  const composer = p.locator("[data-composer]");

  // Auto-expanded because of subagent.
  await expect(popover).toBeVisible();

  // Open slash suggestions picker in composer while Overview is open.
  await composer.click();
  await p.keyboard.insertText("/h");
  const suggestionsPopover = p.locator(".suggestions-popover");
  await expect(suggestionsPopover).toBeVisible();

  // First Escape closes the slash picker and leaves Overview open.
  await p.keyboard.press("Escape");
  await expect(suggestionsPopover).toHaveCount(0);
  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  // Open @ file picker in composer while Overview is still open.
  await p.keyboard.insertText(" @src");
  await expect(suggestionsPopover).toBeVisible();

  // Escape closes the @ picker and still leaves Overview open.
  await p.keyboard.press("Escape");
  await expect(suggestionsPopover).toHaveCount(0);
  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  // Next Escape while focus stays in the composer leaves Overview open (focus-scoped Escape).
  await p.keyboard.press("Escape");
  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  // Focusing inside Overview and pressing Escape dismisses Overview and restores focus to Overview trigger.
  await popover.locator("[data-overview-close]").focus();
  await p.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover and find-bar never overlap in wide or narrow panes, and Transcript find supports Cmd+G / Shift+Cmd+G", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:find-overview",
              host_id: "local",
              remote_host_label: null,
              session_id: "find-overview",
              title: "Find & Overview Geometry",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Find & Overview Geometry",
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
                text: "Find needle alpha right-aligned prompt text",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "First needle match here.\n\nSecond needle match here.\n\nThird needle match here.",
              completion: { state: "completed_collapsed", duration_ms: 200 },
              started_at_ms: Date.now() - 20_000,
              ended_at_ms: Date.now() - 18_000,
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [
              {
                handle: "sub-1",
                job_kind: "subagent",
                status: "running",
                label: "Audit subagent",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  const boxesOverlap = (
    a: { x: number; y: number; width: number; height: number },
    b: { x: number; y: number; width: number; height: number },
  ) =>
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y;

  // Wide chat pane (~1040px chat stage).
  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Find & Overview Geometry" })).toBeVisible();

  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();

  // Open find bar via Cmd+F and verify non-overlap in wide pane.
  await p.locator(".thread").click();
  await p.keyboard.press("Meta+KeyF");
  const findBar = p.locator("[data-find-bar]");
  const findInput = p.locator("[data-find-input]");
  const findCount = p.locator("[data-find-count]");
  await expect(findBar).toBeVisible();

  await expect
    .poll(async () => {
      const fb = await findBar.boundingBox();
      const ov = await popover.boundingBox();
      if (!fb || !ov) return true;
      return boxesOverlap(fb, ov);
    })
    .toBe(false);

  // Cmd+G / Shift+Cmd+G navigate through matches.
  await findInput.fill("needle");
  await expect(findCount).toHaveText("1 / 4");
  await p.keyboard.press("Meta+KeyG");
  await expect(findCount).toHaveText("2 / 4");
  await p.keyboard.press("Meta+KeyG");
  await expect(findCount).toHaveText("3 / 4");
  await p.keyboard.press("Meta+Shift+KeyG");
  await expect(findCount).toHaveText("2 / 4");

  // Narrow chat pane (< 720px chat stage): find bar and Overview stack cleanly without overlapping.
  await p.setViewportSize({ width: 680, height: 760 });
  await expect
    .poll(async () => {
      const fb = await findBar.boundingBox();
      const ov = await popover.boundingBox();
      if (!fb || !ov) return true;
      return boxesOverlap(fb, ov);
    })
    .toBe(false);

  // Also verify pt-pane-find reopens find bar after closing.
  await p.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);
  await p.evaluate(() => {
    window.dispatchEvent(new CustomEvent("pt-pane-find", { detail: {} }));
  });
  await expect(findBar).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test("Escape stops a running turn when Overview is open and focus is outside Overview, while Escape inside Overview closes Overview", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));
  const cancelRequests: string[] = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:esc-stop",
              host_id: "local",
              remote_host_label: null,
              session_id: "esc-stop",
              title: "Escape Stop Turn",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: { busy: true },
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Escape Stop Turn",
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
              turn_id: "t-run",
              generation: 1,
              prompt_id: "p-run",
              rewind_target_id: "rw-run",
              user_prompt: {
                text: "Run long audit",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "",
              completion: { state: "in_progress", started_at_ms: Date.now() - 3_000 },
              started_at_ms: Date.now() - 3_000,
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [
              {
                handle: "sub-run",
                job_kind: "subagent",
                status: "running",
                label: "Audit helper",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "cancel_turn") {
        cancelRequests.push(req.session_key);
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Escape Stop Turn" })).toBeVisible();

  const popover = p.locator("[data-overview-popover]");
  const trigger = p.locator("[data-overview-trigger]");
  const composer = p.locator("[data-composer]");
  await expect(popover).toBeVisible();
  await expect(p.locator("[data-composer-stop]")).toBeVisible();

  // Focus composer (outside Overview) and press Escape -> cancels running turn, Overview stays open.
  await composer.click();
  await p.keyboard.press("Escape");
  await expect.poll(() => cancelRequests.length).toBe(1);
  expect(cancelRequests[0]).toBe("local:esc-stop");
  await expect(popover).toBeVisible();

  // Now focus inside Overview and press Escape -> closes Overview without triggering another cancel_turn.
  await popover.locator("[data-overview-close]").focus();
  await p.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(cancelRequests.length).toBe(1);

  expect(pageErrors).toEqual([]);
});

test("R35: Ctrl+G in composer reverse-history search cancels history search instead of stepping transcript find", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:r35-ctrl-g",
              host_id: "local",
              remote_host_label: null,
              session_id: "r35-ctrl-g",
              title: "R35 Ctrl+G",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "R35 Ctrl+G",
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
              turn_id: "t1",
              prompt_id: "p1",
              user_prompt: { text: "First prompt in history" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "First needle occurrence in transcript.",
              completion: { state: "completed_collapsed", duration_ms: 800 },
            },
            {
              kind: "turn",
              turn_id: "t2",
              prompt_id: "p2",
              user_prompt: { text: "Second prompt in history" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Second needle occurrence in transcript.",
              completion: { state: "completed_collapsed", duration_ms: 900 },
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: { jobs: [], artifacts: [], surfaces: [], flags: [], todos: [] },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "get_prompt_history") {
        data = { entries: ["Older shared prompt"] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R35 Ctrl+G" })).toBeVisible();

  // Open transcript find and populate 2 matches.
  await p.keyboard.press("Meta+KeyF");
  const findBar = p.locator("[data-find-bar]");
  const findInput = p.locator("[data-find-input]");
  await expect(findBar).toBeVisible();
  await findInput.fill("needle");
  await expect(findBar.locator(".find-count")).toHaveText("1 / 2");

  // Open composer reverse-history search with Ctrl+R, then cancel with Ctrl+G.
  const composer = p.locator("[data-composer]");
  await composer.click();
  await composer.press("Control+KeyR");
  const historySearch = p.locator("[data-prompt-history-search]");
  const historyInput = p.locator("[data-prompt-history-input]");
  await expect(historySearch).toBeVisible();
  await expect(historyInput).toBeFocused();

  await p.keyboard.press("Control+KeyG");
  await expect(historySearch).toHaveCount(0);
  await expect(findBar).toBeVisible();
  await expect(findBar.locator(".find-count")).toHaveText("1 / 2");

  // Focusing the find bar still allows Ctrl+G to step transcript find matches.
  await findInput.focus();
  await p.keyboard.press("Control+KeyG");
  await expect(findBar.locator(".find-count")).toHaveText("2 / 2");

  expect(pageErrors).toEqual([]);
});

test("R35: Escape inside Overview closes Overview and leaves transcript find open", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:r35-esc-overview",
              host_id: "local",
              remote_host_label: null,
              session_id: "r35-esc-overview",
              title: "R35 Escape Overview",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "R35 Escape Overview",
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
              turn_id: "t1",
              prompt_id: "p1",
              user_prompt: { text: "Check find and overview escape order" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Both Overview and find bar are open.",
              completion: { state: "completed_collapsed", duration_ms: 800 },
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [
              {
                handle: "sub-check",
                job_kind: "subagent",
                status: "running",
                label: "Audit helper",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R35 Escape Overview" })).toBeVisible();

  const popover = p.locator("[data-overview-popover]");
  const trigger = p.locator("[data-overview-trigger]");
  await expect(popover).toBeVisible();

  // Open transcript find while Overview is open.
  await p.keyboard.press("Meta+KeyF");
  const findBar = p.locator("[data-find-bar]");
  const findInput = p.locator("[data-find-input]");
  await expect(findBar).toBeVisible();
  await findInput.fill("Overview");

  // Focus inside Overview and press Escape -> Overview closes, find bar stays open.
  await popover.locator("[data-overview-close]").focus();
  await p.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(findBar).toBeVisible();

  // Focusing the find bar and pressing Escape closes the find bar.
  await findInput.focus();
  await p.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test("R35: narrow pane with stopped banner, open find bar, and open Overview has zero overlap", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:r35-narrow-banner",
              host_id: "local",
              remote_host_label: null,
              session_id: "r35-narrow-banner",
              title: "R35 Narrow Banner",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "stopped",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "R35 Narrow Banner",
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
              turn_id: "t1",
              prompt_id: "p1",
              user_prompt: { text: "Verify narrow banner geometry" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Stopped banner pushes thread-wrap and find-bar downward.",
              completion: { state: "completed_collapsed", duration_ms: 800 },
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [
              {
                handle: "sub-narrow",
                job_kind: "subagent",
                status: "completed",
                label: "Narrow layout audit",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 640, height: 700 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".stopped-banner")).toBeVisible();

  // Open transcript find while Overview and stopped-banner are visible in a narrow (<720px) chat-stage.
  await p.keyboard.press("Meta+KeyF");
  const findBar = p.locator("[data-find-bar]");
  const popover = p.locator("[data-overview-popover]");
  await expect(findBar).toBeVisible();
  await expect(popover).toBeVisible();

  await expect
    .poll(async () => {
      return await p.evaluate(() => {
        const stage = document.querySelector(".chat-stage")?.getBoundingClientRect();
        const banner = document.querySelector(".stopped-banner")?.getBoundingClientRect();
        const find = document.querySelector("[data-find-bar]")?.getBoundingClientRect();
        const overview = document.querySelector("[data-overview-popover]")?.getBoundingClientRect();
        if (!stage || !banner || !find || !overview) return null;
        return {
          stageWidth: stage.width,
          bannerBottom: banner.bottom,
          findTop: find.top,
          findBottom: find.bottom,
          overviewTop: overview.top,
          nonOverlapping: overview.top >= find.bottom,
        };
      });
    })
    .toMatchObject({ nonOverlapping: true });

  const geom = await p.evaluate(() => {
    const stage = document.querySelector(".chat-stage")!.getBoundingClientRect();
    const banner = document.querySelector(".stopped-banner")!.getBoundingClientRect();
    const find = document.querySelector("[data-find-bar]")!.getBoundingClientRect();
    const overview = document.querySelector("[data-overview-popover]")!.getBoundingClientRect();
    return {
      stageWidth: stage.width,
      bannerBottom: banner.bottom,
      findTop: find.top,
      findBottom: find.bottom,
      overviewTop: overview.top,
    };
  });
  expect(geom.stageWidth).toBeLessThan(720);
  expect(geom.findTop).toBeGreaterThanOrEqual(geom.bannerBottom);
  expect(geom.overviewTop).toBeGreaterThanOrEqual(geom.findBottom);

  expect(pageErrors).toEqual([]);
});

test("Overview popover uses collision-only responsive layout across wide, nudge, overview-shrink, transcript-shrink, and narrow bands", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:overview-no-shift",
              host_id: "local",
              remote_host_label: null,
              session_id: "overview-no-shift",
              title: "Overview No Shift",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Overview No Shift",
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
                text: "Check that Overview uses collision-only shifting across responsive stage widths.",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "The transcript column, composer, and todo bar should stay stationary when wide, nudge into left dead space on laptop widths, shrink cleanly when tight, and revert to a floating overlay when narrow.",
              completion: { state: "completed_collapsed", duration_ms: 150 },
              started_at_ms: Date.now() - 10_000,
              ended_at_ms: Date.now() - 9_850,
            },
            {
              kind: "turn",
              turn_id: "t-2",
              generation: 2,
              prompt_id: "p-2",
              rewind_target_id: "rw-2",
              user_prompt: {
                text: "Second turn so the left-side minimap renders alongside Overview.",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "Confirming the left-side minimap keeps clearance from transcript text even at the left floor.",
              completion: { state: "completed_collapsed", duration_ms: 120 },
              started_at_ms: Date.now() - 5_000,
              ended_at_ms: Date.now() - 4_880,
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [
              {
                handle: "sub-1",
                job_kind: "subagent",
                status: "completed",
                label: "Background check",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [
              { id: "td-1", content: "Inspect layout", status: "in_progress" },
              { id: "td-2", content: "Verify responsive bands", status: "pending" },
            ],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  const measureLayout = () =>
    p.evaluate(() => {
      const rectOf = (sel: string) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width };
      };
      return {
        stage: rectOf(".chat-stage"),
        overview: rectOf("[data-overview-popover]"),
        minimap: rectOf(".minimap"),
        turn: rectOf(".thread article[data-turn]"),
        composeWrap: rectOf(".compose-wrap"),
        todoBar: rectOf(".todo-bar"),
      };
    });

  await p.setViewportSize({ width: 1760, height: 900 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".thread article[data-turn]").first()).toBeVisible();
  await expect(p.locator(".todo-bar")).toBeVisible();

  const trigger = p.locator("[data-overview-trigger]");
  const popover = p.locator("[data-overview-popover]");

  if ((await popover.count()) > 0) {
    await trigger.click();
    await expect(popover).toHaveCount(0);
  }

  // 1. Wide stage (>= 1464px): Overview at 320px, 0px shift on open/close.
  await p.setViewportSize({ width: 1760, height: 900 });
  const wideClosed = await measureLayout();
  expect(wideClosed.stage!.width).toBeGreaterThanOrEqual(1464);
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect
    .poll(async () => Math.round((await popover.boundingBox())?.width ?? 0))
    .toBe(320);
  const wideOpen = await measureLayout();
  expect(Math.round(wideOpen.overview!.width)).toBe(320);
  expect(wideOpen.turn).toEqual(wideClosed.turn);
  expect(wideOpen.composeWrap).toEqual(wideClosed.composeWrap);
  expect(wideOpen.todoBar).toEqual(wideClosed.todoBar);
  expect(wideOpen.turn!.right).toBeLessThanOrEqual(wideOpen.overview!.left - 12);
  await trigger.click();
  await expect(popover).toHaveCount(0);

  // 2. Nudge band (~1140–1464px, e.g. 1440px laptop with sidebar -> ~1200px stage):
  // zero overlap, Overview at 320px, transcript full 768px nudged into left gutter.
  await p.setViewportSize({ width: 1440, height: 900 });
  const nudgeClosed = await measureLayout();
  expect(nudgeClosed.stage!.width).toBeGreaterThanOrEqual(1140);
  expect(nudgeClosed.stage!.width).toBeLessThan(1464);
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect
    .poll(async () => Math.round((await popover.boundingBox())?.width ?? 0))
    .toBe(320);
  const nudgeOpen = await measureLayout();
  expect(Math.round(nudgeOpen.overview!.width)).toBe(320);
  expect(Math.round(nudgeOpen.turn!.width)).toBe(768);
  expect(Math.round(nudgeOpen.composeWrap!.width)).toBe(768);
  expect(Math.round(nudgeOpen.todoBar!.width)).toBe(768);
  expect(nudgeOpen.turn!.left).toBeLessThan(nudgeClosed.turn!.left);
  expect(nudgeOpen.turn!.left - nudgeOpen.stage!.left).toBeGreaterThanOrEqual(32);
  expect(nudgeOpen.minimap!.right).toBeLessThanOrEqual(nudgeOpen.turn!.left);
  expect(nudgeOpen.turn!.right).toBeLessThanOrEqual(nudgeOpen.overview!.left - 12);
  expect(nudgeOpen.composeWrap!.right).toBeLessThanOrEqual(nudgeOpen.overview!.left - 12);
  expect(nudgeOpen.todoBar!.right).toBeLessThanOrEqual(nudgeOpen.overview!.left - 12);
  await trigger.click();
  await expect(popover).toHaveCount(0);
  await expect
    .poll(async () => (await measureLayout()).turn)
    .toEqual(nudgeClosed.turn);

  // 3. Overview-shrink band (~1090–1140px stage): transcript stays full 768px at left floor, Overview shrinks in (270, 320).
  const sidebarW = Math.round(1440 - nudgeClosed.stage!.width);
  await p.setViewportSize({ width: sidebarW + 1115, height: 900 });
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect
    .poll(async () => Math.round((await popover.boundingBox())?.width ?? 0))
    .toBeGreaterThan(270);
  await p.waitForTimeout(220);
  const ovShrinkOpen = await measureLayout();
  expect(ovShrinkOpen.overview!.width).toBeGreaterThan(270);
  expect(ovShrinkOpen.overview!.width).toBeLessThan(320);
  expect(Math.round(ovShrinkOpen.turn!.width)).toBe(768);
  expect(Math.round(ovShrinkOpen.composeWrap!.left - ovShrinkOpen.stage!.left)).toBe(32);
  expect(ovShrinkOpen.minimap!.right).toBeLessThanOrEqual(ovShrinkOpen.turn!.left);
  expect(ovShrinkOpen.turn!.right).toBeLessThanOrEqual(ovShrinkOpen.overview!.left - 12);
  await trigger.click();
  await expect(popover).toHaveCount(0);

  // 4. Transcript-shrink band (~880–1090px, e.g. 1280px laptop with sidebar -> ~1040px stage):
  // Overview pinned at 270px, transcript/composer/todo gently shrink without overlapping.
  await p.setViewportSize({ width: 1280, height: 800 });
  await trigger.click();
  await expect(popover).toBeVisible();
  await expect
    .poll(async () => Math.round((await popover.boundingBox())?.width ?? 0))
    .toBe(270);
  const txShrinkOpen = await measureLayout();
  expect(txShrinkOpen.stage!.width).toBeGreaterThanOrEqual(880);
  expect(txShrinkOpen.stage!.width).toBeLessThan(1090);
  expect(Math.round(txShrinkOpen.overview!.width)).toBe(270);
  expect(txShrinkOpen.turn!.width).toBeLessThan(768);
  expect(txShrinkOpen.turn!.width).toBeGreaterThanOrEqual(550);
  expect(txShrinkOpen.minimap!.right).toBeLessThanOrEqual(txShrinkOpen.turn!.left);
  expect(txShrinkOpen.turn!.right).toBeLessThanOrEqual(txShrinkOpen.overview!.left - 12);
  expect(txShrinkOpen.composeWrap!.right).toBeLessThanOrEqual(txShrinkOpen.overview!.left - 12);
  expect(txShrinkOpen.todoBar!.right).toBeLessThanOrEqual(txShrinkOpen.overview!.left - 12);
  await trigger.click();
  await expect(popover).toHaveCount(0);

  // 5. Narrow stage (< 880px): floating overlay with 0px shift.
  await p.setViewportSize({ width: sidebarW + 820, height: 800 });
  const narrowClosed = await measureLayout();
  expect(narrowClosed.stage!.width).toBeLessThan(880);
  await trigger.click();
  await expect(popover).toBeVisible();
  await p.waitForTimeout(220);
  const narrowOpen = await measureLayout();
  expect(narrowOpen.turn).toEqual(narrowClosed.turn);
  expect(narrowOpen.composeWrap).toEqual(narrowClosed.composeWrap);
  expect(narrowOpen.todoBar).toEqual(narrowClosed.todoBar);

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover excludes out-of-project scratch/external edits, reads, and flags while keeping in-project and workspace files", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const fsReadPaths: string[] = [];

  const sessionScratchOnly = {
    session_key: "local:scratch-only",
    host_id: "local",
    remote_host_label: null,
    session_id: "scratch-only",
    title: "Scratch Only",
    project_path: "/repo/demo",
    project_name: "demo",
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };
  const sessionMixed = {
    ...sessionScratchOnly,
    session_key: "local:mixed-paths",
    session_id: "mixed-paths",
    title: "Mixed Paths",
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [sessionScratchOnly, sessionMixed],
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
        };
      } else if (req.type === "subscribe_session") {
        const isMixed = req.session_key === "local:mixed-paths";
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: isMixed ? "Mixed Paths" : "Scratch Only",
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
              turn_id: "t1",
              prompt_id: "p1",
              user_prompt: { text: "Edit files" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Done.",
              completion: { state: "completed_collapsed", duration_ms: 400 },
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: isMixed
            ? {
                jobs: [],
                artifacts: [
                  {
                    artifact_key: "scratch-report",
                    kind: "html",
                    title: "Scratch Report",
                    path: "scratch/report.html",
                    source: "scratch",
                    mentioned: true,
                  },
                ],
                surfaces: [],
                flags: [
                  { path: "/etc/hosts", mode: "read" },
                  { path: "../outside.md", mode: "read" },
                  { path: "/repo/demo-sibling/a.ts", mode: "read" },
                ],
                todos: [],
              }
            : {
                jobs: [],
                artifacts: [],
                surfaces: [],
                flags: [
                  {
                    path: "/Users/tester/.local/share/polytoken/sessions-v1/scratch-only/scratch/user_feedback.md",
                    mode: "read",
                  },
                  { path: "../outside.md", mode: "read" },
                ],
                todos: [],
              },
        };
      } else if (req.type === "session_evidence") {
        const scratchEntries = [
          {
            call_id: "e-scratch",
            prompt_id: "p1",
            turn_index: 0,
            kind: "write",
            abs_path:
              "/Users/tester/.local/share/polytoken/sessions-v1/scratch-only/scratch/user_feedback.md",
            diff_preview: {
              summary: "Created user_feedback.md",
              new_path: "user_feedback.md",
              added_lines: 5,
              removed_lines: 0,
              omitted_line_count: 0,
              lines: [],
            },
          },
          {
            call_id: "e-etc",
            prompt_id: "p1",
            turn_index: 0,
            kind: "edit",
            abs_path: "/etc/hosts",
            diff_preview: {
              summary: "Edited hosts",
              new_path: "/etc/hosts",
              added_lines: 1,
              removed_lines: 0,
              omitted_line_count: 0,
              lines: [],
            },
          },
          {
            call_id: "e-sibling",
            prompt_id: "p1",
            turn_index: 0,
            kind: "edit",
            abs_path: "/repo/demo-sibling/a.ts",
            diff_preview: {
              summary: "Edited a.ts",
              new_path: "/repo/demo-sibling/a.ts",
              added_lines: 2,
              removed_lines: 0,
              omitted_line_count: 0,
              lines: [],
            },
          },
          {
            call_id: "e-traversal",
            prompt_id: "p1",
            turn_index: 0,
            kind: "edit",
            abs_path: "../outside.md",
            diff_preview: {
              summary: "Edited outside.md",
              new_path: "../outside.md",
              added_lines: 1,
              removed_lines: 0,
              omitted_line_count: 0,
              lines: [],
            },
          },
          {
            call_id: "r-scratch",
            prompt_id: "p1",
            turn_index: 0,
            kind: "read",
            abs_path:
              "/Users/tester/.local/share/polytoken/sessions-v1/scratch-only/scratch/user_feedback.md",
          },
          {
            call_id: "r-etc",
            prompt_id: "p1",
            turn_index: 0,
            kind: "read",
            abs_path: "/etc/hosts",
          },
        ];
        data = {
          session_key: req.session_key,
          entries:
            req.session_key === "local:mixed-paths"
              ? [
                  ...scratchEntries,
                  {
                    call_id: "e-project",
                    prompt_id: "p1",
                    turn_index: 0,
                    kind: "edit",
                    abs_path: "/repo/demo/src/app.ts",
                    diff_preview: {
                      summary: "Edited app.ts",
                      new_path: "src/app.ts",
                      added_lines: 4,
                      removed_lines: 1,
                      omitted_line_count: 0,
                      lines: [],
                    },
                  },
                  {
                    call_id: "e-workspace",
                    prompt_id: "p1",
                    turn_index: 0,
                    kind: "write",
                    abs_path: "/repo/demo/.workspaces/ws-a/src/helper.ts",
                    diff_preview: {
                      summary: "Created helper.ts",
                      new_path: ".workspaces/ws-a/src/helper.ts",
                      added_lines: 8,
                      removed_lines: 0,
                      omitted_line_count: 0,
                      lines: [],
                    },
                  },
                  {
                    call_id: "r-project",
                    prompt_id: "p1",
                    turn_index: 0,
                    kind: "read",
                    abs_path: "/repo/demo/README.md",
                  },
                ]
              : scratchEntries,
        };
      } else if (req.type === "fs_read") {
        fsReadPaths.push(String(req.rel_path));
        data = {
          rel_path: req.rel_path,
          content: `content of ${req.rel_path}\n`,
          sha256: "abc",
          size: 24,
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "Scratch Only" })).toBeVisible();

  // Scratch-only session: Review and Files sections are hidden (empty state) and TurnEditsCard is absent.
  await expect(p.locator("[data-turn-edits-card]")).toHaveCount(0);
  await p.locator("[data-overview-trigger]").click();
  const popover = p.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();
  await expect(popover.locator('[data-overview-group="review"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-group="files"]')).toHaveCount(0);
  await expect(popover.locator("[data-overview-empty]")).toHaveText(
    "Nothing in this session yet",
  );

  // Switch to Mixed Paths session: only in-project & .workspaces/<ws> edits, in-project reads, and attached scratch artifacts appear.
  await p.locator(".session", { hasText: "Mixed Paths" }).click();
  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeVisible();
  await expect(popover.locator('[data-overview-count="review"]')).toHaveText("2");
  await expect(
    popover.locator('[data-overview-item="change:src/app.ts"]'),
  ).toBeVisible();
  await expect(
    popover.locator('[data-overview-item="change:.workspaces/ws-a/src/helper.ts"]'),
  ).toBeVisible();
  await expect(popover.locator('[data-overview-item*="user_feedback"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-item*="/etc/hosts"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-item*="demo-sibling"]')).toHaveCount(0);
  await expect(popover.locator('[data-overview-item*="outside.md"]')).toHaveCount(0);

  // Files section has 1 item: attached scratch HTML artifact (read-only README.md is omitted).
  await expect(popover.locator('[data-overview-count="files"]')).toHaveText("1");
  await expect(
    popover.locator('[data-overview-item="artifact:attached:scratch-report"]'),
  ).toBeVisible();
  await expect(popover.locator("[data-overview-read-toggle]")).toHaveCount(0);
  await expect(
    popover.locator('[data-overview-item="file:read:README.md"]'),
  ).toHaveCount(0);
  expect(fsReadPaths).toEqual([]);

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover shifts .fyi-banner and .stopped-banner into the left column without overlap at >=880px stage width", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const session = {
    session_key: "local:fyi-overview-shift",
    host_id: "local",
    remote_host_label: null,
    session_id: "fyi-overview-shift",
    title: "FYI Banner Shift",
    project_path: "/repo/demo",
    project_name: "demo",
    starred: false,
    lifecycle: "stopped",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [session],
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "FYI Banner Shift",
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
              turn_id: "t1",
              prompt_id: "p1",
              user_prompt: { text: "Check banner alignment" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Checking banner alignment with Overview open.",
              completion: { state: "completed_collapsed", duration_ms: 800 },
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [
            "FYI: /Users/timo/src/polytome/.workspaces/very-long-unbroken-workspace-identifier-for-overview-boundary-wrapping-regression-test/crates/pt-bridge/src/session_resume_handler.rs",
          ],
          attached: {
            jobs: [
              {
                handle: "shell-1",
                job_kind: "shell",
                status: "completed",
                label: "cargo check",
              },
            ],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "resume_session") {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: false,
              error: {
                code: "resume_failed",
                message:
                  "Cannot resume /Users/timo/src/polytome/.workspaces/very-long-unbroken-workspace-identifier-for-overview-boundary-wrapping-regression-test/sessions/0195f8a2-7b3c-7d4e-8f90-123456789abc/daemon.sock",
              },
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");

  const stage = p.locator(".chat-stage");
  const fyiBanner = p.locator("[data-fyi-banner]");
  const stoppedBanner = p.locator(".stopped-banner");
  const composeWrap = p.locator(".compose-wrap");
  const popover = p.locator("[data-overview-popover]");

  await expect(fyiBanner).toBeVisible();
  await expect(stoppedBanner).toBeVisible();
  await expect(composeWrap).toBeVisible();

  const stageBefore = await stage.boundingBox();
  expect(stageBefore).not.toBeNull();
  expect(stageBefore!.width).toBeGreaterThanOrEqual(880);

  const fyiBefore = await fyiBanner.boundingBox();
  const stoppedBefore = await stoppedBanner.boundingBox();
  expect(fyiBefore).not.toBeNull();
  expect(stoppedBefore).not.toBeNull();

  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeVisible();
  await expect(stage).toHaveClass(/has-overview-open/);

  const overviewRect = await popover.boundingBox();
  const fyiAfter = await fyiBanner.boundingBox();
  const stoppedAfter = await stoppedBanner.boundingBox();
  const composeAfter = await composeWrap.boundingBox();

  expect(overviewRect).not.toBeNull();
  expect(fyiAfter).not.toBeNull();
  expect(stoppedAfter).not.toBeNull();
  expect(composeAfter).not.toBeNull();

  // Banners shift left into the reserved transcript/composer column and do not collide with Overview.
  expect(fyiAfter!.x).toBeLessThan(fyiBefore!.x);
  expect(stoppedAfter!.x).toBeLessThan(stoppedBefore!.x);
  expect(fyiAfter!.x + fyiAfter!.width).toBeLessThanOrEqual(overviewRect!.x);
  expect(stoppedAfter!.x + stoppedAfter!.width).toBeLessThanOrEqual(overviewRect!.x);
  expect(Math.abs(fyiAfter!.x - composeAfter!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(fyiAfter!.width - composeAfter!.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(stoppedAfter!.x - composeAfter!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(stoppedAfter!.width - composeAfter!.width)).toBeLessThanOrEqual(1);

  // Closing Overview restores the banners to the centered column.
  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeHidden();
  const fyiRestored = await fyiBanner.boundingBox();
  const stoppedRestored = await stoppedBanner.boundingBox();
  expect(Math.abs(fyiRestored!.x - fyiBefore!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(stoppedRestored!.x - stoppedBefore!.x)).toBeLessThanOrEqual(1);

  // At the exact 880px stage boundary (column shrinks to 550px), long unbroken tokens in
  // both .fyi-banner and a .stopped-banner resume error wrap inside the banner without
  // overflowing behind .overview-popover, and Retry stays inside the banner and clickable.
  const sidebarW = Math.round(1340 - stageBefore!.width);
  await p.setViewportSize({ width: sidebarW + 880, height: 870 });
  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeVisible();
  await expect(stage).toHaveClass(/has-overview-open/);
  await expect
    .poll(async () => Math.round((await stage.boundingBox())?.width ?? 0))
    .toBe(880);

  await stoppedBanner.getByRole("button", { name: "Resume" }).click();
  const retryBtn = stoppedBanner.getByRole("button", { name: "Retry" });
  const errorEl = stoppedBanner.locator("small.error");
  await expect(retryBtn).toBeVisible();
  await expect(errorEl).toBeVisible();

  const overviewAt880 = await popover.boundingBox();
  const fyiAt880 = await fyiBanner.boundingBox();
  const stoppedAt880 = await stoppedBanner.boundingBox();
  const errorAt880 = await errorEl.boundingBox();
  const retryAt880 = await retryBtn.boundingBox();

  expect(overviewAt880).not.toBeNull();
  expect(fyiAt880).not.toBeNull();
  expect(stoppedAt880).not.toBeNull();
  expect(errorAt880).not.toBeNull();
  expect(retryAt880).not.toBeNull();

  const overflow = await p.evaluate(() => {
    const fyi = document.querySelector("[data-fyi-banner]") as HTMLElement;
    const stopped = document.querySelector(".stopped-banner") as HTMLElement;
    const err = document.querySelector(".stopped-banner small.error") as HTMLElement;
    const btn = document.querySelector(".stopped-banner button.primary") as HTMLElement;
    const btnRect = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(
      btnRect.left + btnRect.width / 2,
      btnRect.top + btnRect.height / 2,
    );
    return {
      fyiOverflow: fyi.scrollWidth - fyi.clientWidth,
      stoppedOverflow: stopped.scrollWidth - stopped.clientWidth,
      errOverflow: err.scrollWidth - err.clientWidth,
      retryHitMatches: hit === btn || btn.contains(hit),
    };
  });

  expect(overflow.fyiOverflow).toBeLessThanOrEqual(1);
  expect(overflow.stoppedOverflow).toBeLessThanOrEqual(1);
  expect(overflow.errOverflow).toBeLessThanOrEqual(1);
  expect(fyiAt880!.x + fyiAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);
  expect(stoppedAt880!.x + stoppedAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);
  expect(errorAt880!.x + errorAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);
  expect(retryAt880!.x).toBeGreaterThanOrEqual(stoppedAt880!.x);
  expect(retryAt880!.x + retryAt880!.width).toBeLessThanOrEqual(
    stoppedAt880!.x + stoppedAt880!.width + 1,
  );
  expect(retryAt880!.x + retryAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);
  expect(overflow.retryHitMatches).toBe(true);
  await retryBtn.click({ trial: true });

  expect(pageErrors).toEqual([]);
});

test("OverviewPopover shifts .empty-session-landing into the left column without overlap at >=880px stage width", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const longProjectPath =
    "/Users/timo/src/polytome/.workspaces/very-long-unbroken-workspace-identifier-for-empty-landing-overview-shift-regression-test/crates/pt-bridge";
  const longProjectName =
    "very-long-unbroken-project-name-for-empty-landing-overview-shift-regression-test";
  const remoteProjectName =
    "verylongunbrokenprojectidentifierwithoutspacesorhyphensforemptylandingtest";
  const remoteProjectPath = `/srv/workspaces/${remoteProjectName}`;
  const remoteHostLabel =
    "verylongunbrokenremotehostnameforemptylandingoverviewshift.internal.example.com";

  const session = {
    session_key: "local:empty-landing-overview-shift",
    host_id: "local",
    remote_host_label: null,
    session_id: "empty-landing-overview-shift",
    title: "Empty Landing Shift",
    project_path: longProjectPath,
    project_name: longProjectName,
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };
  const remoteSession = {
    session_key: "ssh:long-remote:empty-landing-remote",
    host_id: "ssh:long-remote",
    remote_host_label: remoteHostLabel,
    session_id: "empty-landing-remote",
    title: "Empty Landing Remote",
    project_path: remoteProjectPath,
    project_name: remoteProjectName,
    starred: false,
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
  };

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [session, remoteSession],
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
        };
      } else if (req.type === "subscribe_session") {
        const isRemote = req.session_key === remoteSession.session_key;
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: isRemote ? remoteSession.title : session.title,
            title_is_manual: false,
            starred: false,
            cwd: isRemote ? remoteProjectPath : longProjectPath,
            project_cwd: isRemote ? remoteProjectPath : longProjectPath,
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
          transcript: [],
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
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");

  const stage = p.locator(".chat-stage");
  const landing = p.locator("[data-empty-session-landing]");
  const badge = landing.locator(".empty-session-badge");
  const pathEl = landing.locator(".empty-session-path");
  const composeWrap = p.locator(".compose-wrap");
  const popover = p.locator("[data-overview-popover]");

  await expect(landing).toBeVisible();
  await expect(badge).toBeVisible();
  await expect(pathEl).toBeVisible();
  await expect(composeWrap).toBeVisible();

  const stageBefore = await stage.boundingBox();
  const landingBefore = await landing.boundingBox();
  expect(stageBefore).not.toBeNull();
  expect(landingBefore).not.toBeNull();
  expect(stageBefore!.width).toBeGreaterThanOrEqual(880);

  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeVisible();
  await expect(stage).toHaveClass(/has-overview-open/);

  const overviewRect = await popover.boundingBox();
  const landingAfter = await landing.boundingBox();
  const badgeAfter = await badge.boundingBox();
  const pathAfter = await pathEl.boundingBox();
  const composeAfter = await composeWrap.boundingBox();

  expect(overviewRect).not.toBeNull();
  expect(landingAfter).not.toBeNull();
  expect(badgeAfter).not.toBeNull();
  expect(pathAfter).not.toBeNull();
  expect(composeAfter).not.toBeNull();

  // Landing shifts left to match .compose-wrap and stays clear of .overview-popover.
  expect(landingAfter!.x).toBeLessThan(landingBefore!.x);
  expect(Math.abs(landingAfter!.x - composeAfter!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(landingAfter!.width - composeAfter!.width)).toBeLessThanOrEqual(1);
  expect(landingAfter!.x + landingAfter!.width).toBeLessThanOrEqual(overviewRect!.x);
  expect(badgeAfter!.x + badgeAfter!.width).toBeLessThanOrEqual(overviewRect!.x);
  expect(pathAfter!.x + pathAfter!.width).toBeLessThanOrEqual(overviewRect!.x);

  // Closing Overview restores the centered landing column.
  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeHidden();
  const landingRestored = await landing.boundingBox();
  expect(Math.abs(landingRestored!.x - landingBefore!.x)).toBeLessThanOrEqual(1);

  // At the exact 880px stage boundary, long project badge and path stay inside the
  // shifted landing column without overflowing behind .overview-popover.
  const sidebarW = Math.round(1340 - stageBefore!.width);
  await p.setViewportSize({ width: sidebarW + 880, height: 870 });
  await p.locator("[data-overview-trigger]").click();
  await expect(popover).toBeVisible();
  await expect(stage).toHaveClass(/has-overview-open/);
  await expect
    .poll(async () => Math.round((await stage.boundingBox())?.width ?? 0))
    .toBe(880);

  const overviewAt880 = await popover.boundingBox();
  const landingAt880 = await landing.boundingBox();
  const badgeAt880 = await badge.boundingBox();
  const pathAt880 = await pathEl.boundingBox();
  const composeAt880 = await composeWrap.boundingBox();

  expect(overviewAt880).not.toBeNull();
  expect(landingAt880).not.toBeNull();
  expect(badgeAt880).not.toBeNull();
  expect(pathAt880).not.toBeNull();
  expect(composeAt880).not.toBeNull();

  const overflow = await p.evaluate(() => {
    const landingEl = document.querySelector("[data-empty-session-landing]") as HTMLElement;
    const badgeEl = landingEl.querySelector(".empty-session-badge") as HTMLElement;
    return {
      landingOverflow: landingEl.scrollWidth - landingEl.clientWidth,
      badgeOverflow: badgeEl.scrollWidth - badgeEl.clientWidth,
    };
  });

  expect(overflow.landingOverflow).toBeLessThanOrEqual(1);
  expect(overflow.badgeOverflow).toBeLessThanOrEqual(1);
  expect(Math.abs(landingAt880!.x - composeAt880!.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(landingAt880!.width - composeAt880!.width)).toBeLessThanOrEqual(1);
  expect(landingAt880!.x + landingAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);
  expect(badgeAt880!.x + badgeAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);
  expect(pathAt880!.x + pathAt880!.width).toBeLessThanOrEqual(overviewAt880!.x);

  // Switch to a non-draft remote session with both a long SSH host label and a
  // genuinely unbroken project name (no hyphens/spaces) at the 880px boundary.
  await p.locator(".session", { hasText: "Empty Landing Remote" }).click();
  const projectEl = landing.locator(".empty-session-project");
  const hostEl = landing.locator(".empty-session-host");
  await expect(projectEl).toHaveText(remoteProjectName);
  await expect(hostEl).toBeVisible();
  await expect(hostEl).toHaveAttribute("data-remote", "true");
  await expect(hostEl).toHaveAttribute("title", `SSH · ${remoteHostLabel}`);

  if (!(await popover.isVisible())) {
    await p.locator("[data-overview-trigger]").click();
  }
  await expect(popover).toBeVisible();
  await expect(stage).toHaveClass(/has-overview-open/);
  await expect
    .poll(async () => Math.round((await stage.boundingBox())?.width ?? 0))
    .toBe(880);

  const remoteOverview = await popover.boundingBox();
  const remoteLanding = await landing.boundingBox();
  const remoteBadge = await badge.boundingBox();
  const remoteProject = await projectEl.boundingBox();
  const remoteHost = await hostEl.boundingBox();
  const remotePath = await pathEl.boundingBox();

  expect(remoteOverview).not.toBeNull();
  expect(remoteLanding).not.toBeNull();
  expect(remoteBadge).not.toBeNull();
  expect(remoteProject).not.toBeNull();
  expect(remoteHost).not.toBeNull();
  expect(remotePath).not.toBeNull();

  const remoteOverflow = await p.evaluate(() => {
    const landingEl = document.querySelector("[data-empty-session-landing]") as HTMLElement;
    const badgeEl = landingEl.querySelector(".empty-session-badge") as HTMLElement;
    const projectNode = landingEl.querySelector(".empty-session-project") as HTMLElement;
    return {
      landingOverflow: landingEl.scrollWidth - landingEl.clientWidth,
      badgeOverflow: badgeEl.scrollWidth - badgeEl.clientWidth,
      projectOverflow: projectNode.scrollWidth - projectNode.clientWidth,
    };
  });

  expect(remoteOverflow.landingOverflow).toBeLessThanOrEqual(1);
  expect(remoteOverflow.badgeOverflow).toBeLessThanOrEqual(1);
  expect(remoteOverflow.projectOverflow).toBeLessThanOrEqual(1);

  const landingLeft = remoteLanding!.x;
  const landingRight = remoteLanding!.x + remoteLanding!.width;
  expect(remoteBadge!.x).toBeGreaterThanOrEqual(landingLeft - 1);
  expect(remoteBadge!.x + remoteBadge!.width).toBeLessThanOrEqual(landingRight + 1);
  expect(remoteProject!.x).toBeGreaterThanOrEqual(landingLeft - 1);
  expect(remoteProject!.x + remoteProject!.width).toBeLessThanOrEqual(landingRight + 1);
  expect(remoteHost!.x).toBeGreaterThanOrEqual(landingLeft - 1);
  expect(remoteHost!.x + remoteHost!.width).toBeLessThanOrEqual(landingRight + 1);

  // Project keeps readable horizontal room instead of being squeezed by the host pill.
  expect(remoteProject!.width).toBeGreaterThanOrEqual(150);

  // Zero overlap against .overview-popover.
  expect(landingRight).toBeLessThanOrEqual(remoteOverview!.x);
  expect(remoteBadge!.x + remoteBadge!.width).toBeLessThanOrEqual(remoteOverview!.x);
  expect(remoteProject!.x + remoteProject!.width).toBeLessThanOrEqual(remoteOverview!.x);
  expect(remoteHost!.x + remoteHost!.width).toBeLessThanOrEqual(remoteOverview!.x);
  expect(remotePath!.x + remotePath!.width).toBeLessThanOrEqual(remoteOverview!.x);

  expect(pageErrors).toEqual([]);
});
