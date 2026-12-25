import { test, expect, type Page } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;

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

async function startHost(stateDir: string, dataDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PT_NO_BROWSER_OPEN: "1" },
    },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test("Z4: optional per-turn agent edits filter in DiffViewer with retained previews and rewind reset", async ({
  page,
}) => {
  test.setTimeout(60_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-z4-turn-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await writeFile(
      join(repo.repoDir, "shell_created.txt"),
      "created via shell, not built-in file tools\n",
    );
    await writeFile(
      join(repo.workspaces.a, "shell_ws.txt"),
      "created via shell in workspace a\n",
    );
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0z4trn-turn-diff",
        "--title",
        "Z4 Turn Diff",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info.scenario).toBe("default");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: /Z4 Turn Diff/ }).first().click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Before any tool edits exist, opening Diff keeps the default view uncluttered
    // (no turn-filter selector rendered).
    await page.keyboard.press("Meta+k");
    const paletteInput = page.locator("[data-palette-input]");
    await expect(paletteInput).toBeVisible({ timeout: 10_000 });
    await paletteInput.fill("Open diff");
    await page.keyboard.press("Enter");
    const diffViewer = page.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer.locator("[data-diff-turn-filter]")).toHaveCount(0);

    // Turn 1: edits src/Dashboard.tsx via built-in tool.
    await composer.click();
    await composer.fill("Update Dashboard layout");
    await composer.press("Enter");
    await expect(
      page.locator("article[data-turn]").getByText("Grouped the latency bars"),
    ).toBeVisible({
      timeout: 20_000,
    });

    // Turn 2: scripted file-tools turn (.workspaces/a/generated.md, .workspaces/a/notes.md, src/obsolete.ts).
    fixture.stdin!.write(
      JSON.stringify({ cmd: "enqueue_file_tools_turn" }) + "\n",
    );
    await composer.click();
    await composer.fill("Apply scripted file-tool edits");
    await composer.press("Enter");
    await expect(
      page.locator("article[data-turn]").getByText("File tool summary"),
    ).toBeVisible({
      timeout: 20_000,
    });

    // Turn-scope selector now appears quietly, defaulting to "all" (unfiltered).
    const turnFilter = diffViewer.locator("[data-diff-turn-filter]");
    await expect(turnFilter).toBeVisible({ timeout: 15_000 });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(diffViewer.locator("[data-diff-filter-banner]")).toHaveCount(0);

    // Helper to open the custom Select combobox and pick an option by regex.
    async function pickTurnOption(name: RegExp) {
      await turnFilter.click();
      const opt = page.getByRole("option", { name }).first();
      await expect(opt).toBeVisible({ timeout: 5_000 });
      await opt.click();
    }

    // Inspect available options: All workspace changes, All agent-edited files (4), Turn 1, Turn 2.
    await turnFilter.click();
    const options = page.getByRole("option");
    const optionTexts = await options.allTextContents();
    expect(optionTexts[0]).toContain("All workspace changes");
    expect(optionTexts[1]).toContain("All agent-edited files (4)");
    expect(optionTexts[2]).toContain("Turn 1: Update Dashboard layout (1 file)");
    expect(optionTexts[3]).toContain(
      "Turn 2: Apply scripted file-tool edits (3 files)",
    );

    // Select Turn 2 via the turn-scope selector.
    await page
      .getByRole("option", { name: /Turn 2: Apply scripted file-tool edits/ })
      .click();

    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", /^turn:/);
    const filterBanner = diffViewer.locator("[data-diff-filter-banner]");
    await expect(filterBanner).toBeVisible();
    await expect(filterBanner).toContainText(
      "Working copy · may include other edits",
    );
    await expect(filterBanner).toContainText("Turn 2");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(diffViewer.locator('[data-diff-file="notes.md"]')).toBeVisible();
    await expect(diffViewer.locator('[data-diff-file="shell_ws.txt"]')).toHaveCount(
      0,
    );

    // Retained tool DiffPreviews are available in a collapsible drawer.
    const previewsSection = diffViewer.locator("[data-diff-turn-previews]");
    await expect(previewsSection).toBeVisible();
    await expect(previewsSection).toHaveAttribute("data-expanded", "false");
    await previewsSection.locator("[data-diff-turn-previews-toggle]").click();
    await expect(previewsSection).toHaveAttribute("data-expanded", "true");
    await expect(previewsSection).toContainText("Deleted src/obsolete.ts");

    // Select Turn 1 -> filters to src/Dashboard.tsx (no working-copy diff on disk),
    // keeping honest notice and showing empty filtered working-copy state.
    await pickTurnOption(/Turn 1: Update Dashboard layout/);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText(
      "Working copy · may include other edits",
    );
    await expect(filterBanner).toContainText("Turn 1");
    await expect(
      diffViewer.locator('[data-diff-filtered-empty="true"]'),
    ).toBeVisible();

    // Regression 1: switching workspaces clears turnScope, attribution banner,
    // and recorded previews so unrelated dirty files are never shown under a turn.
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(previewsSection).toBeVisible();

    const workspaceSelect = diffViewer.locator("[data-diff-workspace]");
    await workspaceSelect.click();
    await page.getByRole("option", { name: "Repo root", exact: true }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);
    await expect(
      diffViewer.locator('[data-diff-file="shell_created.txt"]'),
    ).toBeVisible();

    // Regression 2: switching to a non-working-copy preset, custom revision, or
    // custom range clears turnScope, attribution banner, and recorded previews.
    const presetSelect = diffViewer.locator("[data-diff-preset]");

    // 2a. Non-working-copy preset (Parent..@)
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");
    await expect(previewsSection).toBeVisible();
    await presetSelect.click();
    await page.getByRole("option", { name: /Parent\.\.@/ }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);

    // 2b. Custom revision input
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");
    const revInput = diffViewer.locator("[data-diff-rev-input]");
    await revInput.fill("@-");
    await revInput.press("Enter");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);

    // 2c. Custom range endpoints (--from / --to)
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");
    await presetSelect.click();
    await page.getByRole("option", { name: /Custom endpoints/ }).click();
    const toInput = diffViewer.locator("[data-diff-to-input]");
    await expect(toInput).toBeVisible();
    await toInput.press("Enter");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);

    // Regression 3: selecting another turn locally replaces the transcript-originated
    // diff filter request so closing and reopening DiffViewer does not restore the old turn.
    const secondTurn = page.locator("article[data-turn]").nth(1);
    await secondTurn.locator("[data-view-wc-diff]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText("Turn 2");

    await pickTurnOption(/Turn 1: Update Dashboard layout/);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText("Turn 1");

    await page.locator("[data-right-sidebar-close]").click();
    await expect(diffViewer).toHaveCount(0);

    await page.locator("[data-toggle-drawer]").click();
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText("Turn 1");
    await expect(filterBanner).not.toContainText("Turn 2");

    // Switch back to Turn 2, then rewind Turn 2 -> filter resets cleanly to "all"
    // and Turn 2 disappears from the turn filter.
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");

    const rewindBtn = secondTurn.locator("button.msg-action.rewind");
    await rewindBtn.click();
    await expect(rewindBtn).toHaveAttribute("data-state", "armed");
    await rewindBtn.click();
    await expect(page.locator("article[data-turn]")).toHaveCount(1, {
      timeout: 15_000,
    });

    await expect(turnFilter).toHaveAttribute("data-value", "all", {
      timeout: 15_000,
    });
    await expect(diffViewer.locator("[data-diff-filter-banner]")).toHaveCount(0);
    await turnFilter.click();
    const remainingOptions = await page.getByRole("option").allTextContents();
    expect(remainingOptions).toHaveLength(3); // All workspace changes, All agent-edited (1), Turn 1
    expect(remainingOptions.some((t) => t.includes("Turn 2"))).toBe(false);
    await page.keyboard.press("Escape");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

test("P1: selecting a turn filter from a multi-commit range does not repopulate stale commit tabs", async ({
  page,
}) => {
  test.setTimeout(60_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-p1-commit-tabs-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    // Create an additional commit in repo root so trunk()..@ has multiple commits.
    await writeFile(
      join(repo.repoDir, "src", "range_extra.ts"),
      "export const rangeExtra = 1;\n",
    );
    const commitRes = spawnSync(
      "jj",
      ["--no-pager", "commit", "-m", "second range commit"],
      { cwd: repo.repoDir, env: repo.jjEnv, encoding: "utf8" },
    );
    expect(commitRes.status).toBe(0);
    await writeFile(
      join(repo.repoDir, "src", "wc_after_commit.ts"),
      "export const wcAfterCommit = true;\n",
    );

    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0p1tabs-turn-diff",
        "--title",
        "P1 Stale Commit Tabs",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page
      .getByRole("button", { name: /P1 Stale Commit Tabs/ })
      .first()
      .click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Run Turn 1 (scripted file-tools turn) so turn filter options are available.
    await composer.click();
    await composer.fill("Apply scripted file-tool edits");
    await composer.press("Enter");
    await expect(
      page.locator("article[data-turn]").getByText("File tool summary"),
    ).toBeVisible({ timeout: 20_000 });

    // Open DiffViewer.
    await page.keyboard.press("Meta+k");
    const paletteInput = page.locator("[data-palette-input]");
    await expect(paletteInput).toBeVisible({ timeout: 10_000 });
    await paletteInput.fill("Open diff");
    await page.keyboard.press("Enter");

    const diffViewer = page.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });

    // Switch to Branch (trunk()..@) so multi-commit tabs render.
    const presetSelect = diffViewer.locator("[data-diff-preset]");
    await presetSelect.click();
    await page.getByRole("option", { name: /Branch since merge base/ }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });

    const commitTabs = diffViewer.locator("[data-diff-commit-tabs]");
    await expect(commitTabs).toBeVisible({ timeout: 15_000 });
    const individualTabs = commitTabs.locator(
      '[data-diff-commit-tab]:not([data-diff-commit-tab="all"])',
    );
    expect(await individualTabs.count()).toBeGreaterThanOrEqual(2);

    // Select Turn 1 from the turn-scope selector while viewing the multi-commit range.
    const turnFilter = diffViewer.locator("[data-diff-turn-filter]");
    await turnFilter.click();
    await page
      .getByRole("option", { name: /Turn 1: Apply scripted file-tool edits/ })
      .click();

    // Stale commit tabs must not repopulate during loading or after working-copy loads.
    await expect(commitTabs).toHaveCount(0);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(commitTabs).toHaveCount(0);
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(diffViewer.locator("[data-diff-filter-banner]")).toContainText(
      "Turn 1",
    );

    // Returning to Repo root + Branch and clicking an individual commit tab keeps turn filter cleared.
    const workspaceSelect = diffViewer.locator("[data-diff-workspace]");
    await workspaceSelect.click();
    await page.getByRole("option", { name: "Repo root", exact: true }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await presetSelect.click();
    await page.getByRole("option", { name: /Branch since merge base/ }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(commitTabs).toBeVisible({ timeout: 15_000 });
    await individualTabs.first().click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(diffViewer.locator("[data-diff-filter-banner]")).toHaveCount(0);
    await expect(diffViewer.locator("[data-diff-turn-previews]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

async function openMockDiff(page: Page) {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const SESSION_KEY = "local:turn-diff-reg";
  const PROJECT_PATH = "/tmp/turn-diff-reg";

  const turn1 = {
    kind: "turn",
    turn_id: "t1",
    prompt_id: "p1",
    user_prompt: { text: "Edit root file" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Updated root file.",
    completion: { state: "completed_collapsed", duration_ms: 100 },
  };
  const turn2 = {
    kind: "turn",
    turn_id: "t2",
    prompt_id: "p2",
    user_prompt: { text: "Edit workspace a files" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Updated workspace a files.",
    completion: { state: "completed_collapsed", duration_ms: 120 },
  };

  let currentTranscript: unknown[] = [turn1];
  let evidenceCalls = 0;
  let failEvidence = false;
  let sourceSuffix = "";
  let currentEvidence: Array<Record<string, unknown>> = [
    {
      call_id: "e1",
      prompt_id: "p1",
      turn_index: 0,
      kind: "edit",
      abs_path: `${PROJECT_PATH}/src/root.ts`,
      diff_preview: {
        summary: "Edited src/root.ts (+1 -0)",
        old_path: "src/root.ts",
        new_path: "src/root.ts",
        added_lines: 1,
        removed_lines: 0,
        omitted_line_count: 0,
        lines: [{ kind: "added", text: "export const root = 1;" }],
      },
    },
  ];

  let holdWorkingCopyDiff = false;
  let releaseWorkingCopyDiff: (() => void) | null = null;
  let wsADiffCalls = 0;
  let activeWs: { send: (data: string) => void } | null = null;

  function makeDiffDoc(
    specLabel: string,
    filePath: string,
    commits: Array<Record<string, unknown>> = [],
  ) {
    return {
      vcs: "jj",
      spec_label: specLabel,
      total_files: 1,
      total_additions: 1,
      total_deletions: 0,
      truncated: false,
      commits,
      files: [
        {
          path: filePath,
          old_path: null,
          status: "modified",
          is_binary: false,
          mode_changed: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,1 +1,2 @@",
              lines: [
                {
                  kind: "add",
                  old_line: null,
                  new_line: 1,
                  text: `// ${filePath}${sourceSuffix}`,
                },
              ],
            },
          ],
        },
      ],
    };
  }

  function makeSnapshot(transcript: unknown[]) {
    return {
      session_key: SESSION_KEY,
      daemon_epoch: "epoch-1",
      cursor: String(transcript.length),
      header: {
        title: "Turn Diff Regressions",
        title_is_manual: false,
        starred: false,
        cwd: PROJECT_PATH,
        project_cwd: PROJECT_PATH,
        active_facet: "execute",
        active_model: "gpt-5.4",
        model_options: {},
        permission_monitor: "ask",
        notification_autodrain: false,
      },
      transcript,
      has_older_history: false,
      oldest_history_token: null,
      interrogatives: [],
      fyi_updates: [],
      queued_inputs: [],
      attached: {
        jobs: [],
        todos: [],
        surfaces: [],
        flags: [],
        artifacts: [],
      },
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

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      const sendOk = (data: unknown) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        sendOk({
          sessions: [
            {
              session_key: SESSION_KEY,
              host_id: "local",
              remote_host_label: null,
              session_id: "s-turn-diff-reg",
              project_path: PROJECT_PATH,
              project_name: "turn-diff-reg",
              title: "Turn Diff Regressions",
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
        });
        return;
      }
      if (req.type === "subscribe_session") {
        sendOk(makeSnapshot(currentTranscript));
        return;
      }
      if (req.type === "session_evidence") {
        evidenceCalls++;
        if (failEvidence) {
          ws.send(JSON.stringify({ id, res: { ok: false,
            error: { code: "daemon_error", message: "Evidence unavailable" } } }));
          return;
        }
        sendOk({ session_key: SESSION_KEY, entries: currentEvidence });
        return;
      }
      if (req.type === "list_vcs_workspaces") {
        sendOk(["a"]);
        return;
      }
      if (req.type === "put_client_store_entry") {
        sendOk({ saved: true });
        return;
      }
      if (req.type === "get_vcs_diff") {
        const spec = req.spec as { kind: string; rev?: string };
        const workspace = (req.workspace as string | undefined) ?? "";
        if (workspace === "a") wsADiffCalls += 1;
        if (spec.kind === "branch") {
          sendOk(
            makeDiffDoc("trunk()..@", "src/root.ts", [
              { commit_id: "c1111111", short_id: "c1111111", subject: "Commit 1" },
              { commit_id: "c2222222", short_id: "c2222222", subject: "Commit 2" },
            ]),
          );
          return;
        }
        const doc =
          workspace === "a"
            ? makeDiffDoc("working copy (@)", "one.ts")
            : makeDiffDoc("working copy (@)", "src/root.ts");
        if (spec.kind === "working_copy" && holdWorkingCopyDiff) {
          holdWorkingCopyDiff = false;
          releaseWorkingCopyDiff = () => sendOk(doc);
          return;
        }
        sendOk(doc);
        return;
      }
      sendOk({ applied: true });
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Open DiffViewer.
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="review"]').dblclick();
  const diffViewer = page.locator("[data-diff-viewer]");
  await expect(diffViewer).toBeVisible({ timeout: 15_000 });
  await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");

  return {
    diffViewer, pageErrors, turn1, turn2, PROJECT_PATH,
    evidence: currentEvidence,
    calls: () => evidenceCalls,
    workspaceCalls: () => wsADiffCalls,
    fail: (value: boolean) => { failEvidence = value; },
    changeSource: (suffix: string) => { sourceSuffix = suffix; },
    hold: () => { holdWorkingCopyDiff = true; },
    release: () => {
      expect(releaseWorkingCopyDiff).not.toBeNull();
      releaseWorkingCopyDiff!();
      releaseWorkingCopyDiff = null;
    },
    replace: (transcript: unknown[]) => {
      currentTranscript = transcript;
      activeWs!.send(JSON.stringify({ event: {
        type: "session_snapshot_replaced", session_key: SESSION_KEY,
        reason: "resync", snapshot: makeSnapshot(transcript),
      } }));
    },
  };
}

test("P1 loading race & P2 workspace reconciliation: stale commit tabs stay hidden while loading, and agent_all reconciles + persists workspace", async ({
  page,
}) => {
  test.setTimeout(45_000);
  const mock = await openMockDiff(page);
  const { diffViewer, pageErrors, turn1, turn2, PROJECT_PATH } = mock;
  // --- P1 loading race: switch to multi-commit Branch range, hold working_copy fetch,
  // then select a turn filter. Stale commit tabs must stay gone while loading is true. ---
  const presetSelect = diffViewer.locator("[data-diff-preset]");
  await presetSelect.click();
  await page.getByRole("option", { name: /Branch since merge base/ }).click();
  await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");

  const commitTabs = diffViewer.locator("[data-diff-commit-tabs]");
  await expect(commitTabs).toBeVisible();

  mock.hold();
  const turnFilter = diffViewer.locator("[data-diff-turn-filter]");
  await turnFilter.click();
  await page.getByRole("option", { name: /All agent-edited files/ }).click();

  // While working_copy diff is still in flight, commit tabs must NOT repopulate from stale diffDoc.
  await expect(diffViewer).toHaveAttribute("data-diff-loading", "true");
  await expect(commitTabs).toHaveCount(0);

  // Release the working_copy diff response.
  mock.release();

  await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");
  await expect(commitTabs).toHaveCount(0);
  await expect(turnFilter).toHaveAttribute("data-value", "agent_all");
  await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "");
  await expect(
    diffViewer.locator('[data-diff-file="src/root.ts"]'),
  ).toBeVisible();

  // --- P2 workspace reconciliation: Turn 2 adds 2 edits in workspace `a`, shifting
  // agent_all's resolved workspace from "" to "a". ---
  mock.evidence.push(
    {
      call_id: "e2",
      prompt_id: "p2",
      turn_index: 1,
      kind: "write",
      abs_path: `${PROJECT_PATH}/.workspaces/a/one.ts`,
    },
    {
      call_id: "e3",
      prompt_id: "p2",
      turn_index: 1,
      kind: "write",
      abs_path: `${PROJECT_PATH}/.workspaces/a/two.ts`,
    },
  );
  mock.replace([turn1, turn2]);

  // Active DiffViewer reconciles workspace immediately to "a" without looping.
  await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a", {
    timeout: 15_000,
  });
  await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");
  await expect(turnFilter).toHaveAttribute("data-value", "agent_all");
  await expect(diffViewer.locator('[data-diff-file="one.ts"]')).toBeVisible();
  const callsAfterReconcile = mock.workspaceCalls();
  expect(callsAfterReconcile).toBe(1);

  // Closing and reopening DiffViewer restores the reconciled workspace "a", not stale "".
  await page.locator("[data-right-sidebar-close]").click();
  await expect(diffViewer).toHaveCount(0);

  await page.locator("[data-toggle-drawer]").click();
  await expect(diffViewer).toBeVisible({ timeout: 15_000 });
  await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");
  await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
  await expect(turnFilter).toHaveAttribute("data-value", "agent_all");
  await expect(diffViewer.locator('[data-diff-file="one.ts"]')).toBeVisible();

  expect(pageErrors).toEqual([]);
});

test("one evidence request per snapshot preserves turn scope through failure and clears on success", async ({
  page,
}) => {
  const mock = await openMockDiff(page);
  const filter = mock.diffViewer.locator("[data-diff-turn-filter]");
  await filter.click();
  await page.getByRole("option", { name: /Edit root file/ }).click();
  await expect(filter).toHaveAttribute("data-value", "turn:t1");
  expect(mock.calls()).toBe(1);

  mock.fail(true);
  mock.replace([{ ...mock.turn2, turn_index: 1 }]);
  const retry = mock.diffViewer.locator("[data-evidence-error]");
  await expect(retry).toBeVisible();
  expect(mock.calls()).toBe(2);
  await expect(filter).toHaveAttribute("data-value", "turn:t1");
  await expect(
    mock.diffViewer.locator("[data-diff-filter-banner]"),
  ).toBeVisible();

  mock.fail(false);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(filter).toHaveAttribute("data-value", "all");
  await filter.click();
  await page.getByRole("option", { name: /All agent-edited files/ }).click();
  await expect(filter).toHaveAttribute("data-value", "agent_all");
  mock.evidence.length = 0;
  mock.replace([mock.turn2]);
  await expect(filter).toHaveCount(0);
  await expect(
    mock.diffViewer.locator("[data-diff-filter-banner]"),
  ).toHaveCount(0);
  expect(mock.calls()).toBe(4);
  expect(mock.pageErrors).toEqual([]);
});

test("Quote retains unfinished prose only for the same source and Cancel discards it", async ({
  page,
}) => {
  const mock = await openMockDiff(page);
  const viewer = mock.diffViewer;
  const comment = viewer.locator("[data-diff-comment-btn]").first();
  const editor = viewer.locator("textarea[data-diff-comment-input]");
  await comment.click({ force: true });
  await editor.fill("unfinished review");
  await viewer.locator("[data-diff-quote-btn]").click();
  await expect(editor).toHaveCount(0);
  await comment.click({ force: true });
  await expect(editor).toHaveValue("unfinished review");

  async function reopen(suffix: string) {
    await page.locator("[data-right-sidebar-close]").click();
    await expect(viewer).toHaveCount(0);
    mock.changeSource(suffix);
    await page.locator("[data-toggle-drawer]").click();
    await comment.click({ force: true });
  }
  await reopen(" changed");
  await expect(editor).toHaveValue("");
  await reopen("");
  await expect(editor).toHaveValue("unfinished review");
  await viewer.getByRole("button", { name: "Cancel", exact: true }).click();
  await comment.click({ force: true });
  await expect(editor).toHaveValue("");
  expect(mock.pageErrors).toEqual([]);
});
