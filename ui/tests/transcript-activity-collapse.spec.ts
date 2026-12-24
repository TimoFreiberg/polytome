import { expect, test, type Page } from "@playwright/test";

const SESSION = {
  session_key: "local:ux-collapse",
  host_id: "local",
  remote_host_label: null,
  session_id: "ux-collapse",
  project_path: "/repo",
  project_name: "repo",
  title: "Transcript collapse UX",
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

const HEADER = {
  title: "Transcript collapse UX",
  title_is_manual: false,
  starred: false,
  cwd: "/repo",
  project_cwd: "/repo",
  active_facet: "code",
  active_model: "claude-sonnet",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

async function setupMock(
  page: Page,
  initialTranscript: unknown[],
  options?: {
    searchHits?: Array<Record<string, unknown>>;
    holdLink?: (release: () => void) => void;
  },
) {
  let emit!: (ev: Record<string, unknown>) => void;
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (ev) => ws.send(JSON.stringify({ event: ev }));
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: options?.holdLink ? [SESSION, {
            ...SESSION, session_key: "local:other", session_id: "other", title: "Other session",
          }] : [SESSION],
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
          header: HEADER,
          transcript: req.session_key === "local:other" ? [] : initialTranscript,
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
      } else if (req.type === "resolve_transcript_paths" && options?.holdLink) {
        const candidate = req.candidates[0];
        const matches = [{
          candidate, alternatives: [],
          best: { rel_path: candidate, abs_path: "/repo/" + candidate, source: "session_evidence" },
        }];
        options.holdLink(() => ws.send(JSON.stringify({ id, res: { ok: true, data: { matches } } })));
        return;
      } else if (req.type === "search_conversations") {
        const q = String(req.query ?? "").trim().toLowerCase();
        const hits = (options?.searchHits ?? []).filter((h) => {
          const hay = `${h.matched_text ?? ""} ${h.snippet ?? ""}`.toLowerCase();
          return !q || hay.includes(q);
        });
        data = { hits, warnings: [] };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:ux-collapse", entries: [] };
      } else if (req.type === "read_attachment") {
        const tinyPng =
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
        data = {
          artifact_id: String(req.artifact_id ?? ""),
          offset: 0,
          total_bytes: Buffer.from(tinyPng, "base64").length,
          media_type: "image/png",
          data_base64: tinyPng,
        };
      } else if (req.type === "list_dir") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  return { emit: (ev: Record<string, unknown>) => emit(ev) };
}

test("completed turns collapse tool & thinking activity into a calm summary line and expand on click", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(page, [
    {
      kind: "turn",
      turn_id: "t-done-1",
      user_prompt: { text: "Inspect the server startup path" },
      pre_answer_prose: ["Let me check the files and run tests."],
      activity_groups: [
        {
          group_id: "g-think-1",
          kind: "other",
          label: "Thinking",
          in_progress: false,
          items: [
            {
              tool_use_id: "th-1",
              tool_name: "thinking",
              category: "other",
              status: "ok",
              summary_label: "Thinking",
              input_json: {},
              output_text: "Checking boot sequence carefully.",
            },
          ],
        },
        {
          group_id: "g-read-1",
          kind: "read",
          label: "Read main.rs, config.rs, server.rs",
          in_progress: false,
          items: [
            {
              tool_use_id: "r-1",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read main.rs",
              input_json: { path: "src/main.rs" },
              output_text: "fn main() {}",
            },
            {
              tool_use_id: "r-2",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read config.rs",
              input_json: { path: "src/config.rs" },
              output_text: "pub struct Config;",
            },
            {
              tool_use_id: "r-3",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read server.rs",
              input_json: { path: "src/server.rs" },
              output_text: "pub fn serve() {}",
            },
          ],
        },
        {
          group_id: "g-shell-1",
          kind: "shell",
          label: "Ran 2 commands",
          in_progress: false,
          items: [
            {
              tool_use_id: "s-1",
              tool_name: "shell",
              category: "shell",
              status: "ok",
              summary_label: "cargo check",
              input_json: { command: "cargo check" },
              output_text: "Finished",
            },
            {
              tool_use_id: "s-2",
              tool_name: "shell",
              category: "shell",
              status: "ok",
              summary_label: "cargo test",
              input_json: { command: "cargo test" },
              output_text: "ok",
            },
          ],
        },
      ],
      final_answer_markdown: "Startup runs `config::load()` before `server::serve()`.",
      completion: { state: "completed_collapsed", duration_ms: 14_000 },
    },
    {
      kind: "turn",
      turn_id: "t-done-broad",
      user_prompt: { text: "Refactor and verify" },
      pre_answer_prose: [],
      activity_groups: [
        {
          group_id: "g-b-read",
          kind: "read",
          label: "Read 2 files",
          in_progress: false,
          items: [
            {
              tool_use_id: "br-1",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read a.ts",
              input_json: {},
            },
            {
              tool_use_id: "br-2",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read b.ts",
              input_json: {},
            },
          ],
        },
        {
          group_id: "g-b-edit",
          kind: "edit",
          label: "Edited a.ts",
          in_progress: false,
          items: [
            {
              tool_use_id: "be-1",
              tool_name: "edit_file",
              category: "edit",
              status: "ok",
              summary_label: "Edited a.ts",
              input_json: {},
            },
          ],
        },
        {
          group_id: "g-b-shell",
          kind: "shell",
          label: "Ran tests",
          in_progress: false,
          items: [
            {
              tool_use_id: "bs-1",
              tool_name: "shell",
              category: "shell",
              status: "ok",
              summary_label: "pnpm test",
              input_json: {},
            },
          ],
        },
      ],
      final_answer_markdown: "Refactored and verified.",
      completion: { state: "completed_collapsed", duration_ms: 9_000 },
    },
  ]);

  await page.goto("/?pt_token=test");

  // Completed turn 1: user prompt and final answer stay visible; tool + thinking activity is collapsed behind summary line.
  const turn1 = page.locator('[data-turn="t-done-1"]');
  await expect(turn1.getByText("Inspect the server startup path")).toBeVisible();
  await expect(
    turn1.getByText("Startup runs config::load() before server::serve()."),
  ).toBeVisible();

  const toggle1 = turn1.locator("[data-turn-activity-toggle]");
  await expect(toggle1).toHaveAttribute("aria-expanded", "false");
  await expect(toggle1).toContainText("Worked for 14s");
  await expect(toggle1).toContainText("Read 3 files, ran 2 commands");
  await expect(turn1.locator(".activity")).toHaveCount(0);

  // Clicking expands to reveal thinking & tool step groups; clicking again collapses.
  await toggle1.click();
  await expect(toggle1).toHaveAttribute("aria-expanded", "true");
  await expect(turn1.locator(".activity")).toBeVisible();
  await expect(turn1.locator(".activity details.group")).toHaveCount(3);
  await toggle1.click();
  await expect(toggle1).toHaveAttribute("aria-expanded", "false");
  await expect(turn1.locator(".activity")).toHaveCount(0);

  // Broad multi-category completed turn falls back cleanly to step count.
  const turn2 = page.locator('[data-turn="t-done-broad"]');
  const toggle2 = turn2.locator("[data-turn-activity-toggle]");
  await expect(toggle2).toHaveAttribute("aria-expanded", "false");
  await expect(toggle2).toContainText("Worked for 9s");
  await expect(toggle2).toContainText("4 steps");
  await expect(turn2.locator(".activity")).toHaveCount(0);
});

test("running turns keep live activity visible while in flight and collapse cleanly on completion", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const liveTurn = {
    kind: "turn",
    turn_id: "t-running",
    user_prompt: { text: "Run checks" },
    pre_answer_prose: ["Checking repository state."],
    activity_groups: [
      {
        group_id: "g-live-read",
        kind: "read",
        label: "Read package.json",
        in_progress: false,
        items: [
          {
            tool_use_id: "lr-1",
            tool_name: "read_file",
            category: "read",
            status: "ok",
            summary_label: "Read package.json",
            input_json: { path: "package.json" },
            output_text: '{"name":"polytome"}',
          },
        ],
      },
      {
        group_id: "g-live-shell",
        kind: "shell",
        label: "Running vitest",
        in_progress: true,
        items: [
          {
            tool_use_id: "ls-1",
            tool_name: "shell",
            category: "shell",
            status: "running",
            summary_label: "pnpm test:unit",
            input_json: { command: "pnpm test:unit" },
          },
        ],
      },
    ],
    final_answer_markdown: null,
    completion: { state: "in_progress", started_at_ms: Date.now() - 3_000 },
  };

  const { emit } = await setupMock(page, [liveTurn]);
  await page.goto("/?pt_token=test");

  const runningTurn = page.locator('[data-turn="t-running"]');
  const toggle = runningTurn.locator("[data-turn-activity-toggle]");

  // Live activity is visible by default while the turn is running.
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(runningTurn.locator(".activity")).toBeVisible();
  await expect(runningTurn.locator(".activity details.group")).toHaveCount(2);

  // Transitioning from in_progress to completed_collapsed collapses cleanly into the summary line.
  emit({
    type: "session_turn_delta",
    session_key: "local:ux-collapse",
    fyi_updates: [],
    queued_inputs: [],
    turn: {
      ...liveTurn,
      activity_groups: liveTurn.activity_groups.map((g) => ({
        ...g,
        in_progress: false,
      })),
      final_answer_markdown: "All unit tests passed.",
      completion: { state: "completed_collapsed", duration_ms: 8_000 },
    },
  });

  await expect(runningTurn.getByText("All unit tests passed.")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("Worked for 8s");
  await expect(toggle).toContainText("Read 1 file, ran 1 command");
  await expect(runningTurn.locator(".activity")).toHaveCount(0);

  // Clicking the completed summary line expands it smoothly again.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(runningTurn.locator(".activity")).toBeVisible();
});

test("failed and cancelled turns collapse activity behind a summary line with reason and step count", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(page, [
    {
      kind: "turn",
      turn_id: "t-failed",
      user_prompt: { text: "Deploy build" },
      pre_answer_prose: ["Starting deploy checks."],
      activity_groups: [
        {
          group_id: "g-f-shell",
          kind: "shell",
          label: "Ran deploy script",
          in_progress: false,
          items: [
            {
              tool_use_id: "fs-1",
              tool_name: "shell",
              category: "shell",
              status: "error",
              summary_label: "./deploy.sh",
              input_json: { command: "./deploy.sh" },
              output_text: "rate limit exceeded",
            },
          ],
        },
      ],
      final_answer_markdown: null,
      completion: {
        state: "failed",
        duration_ms: 4_000,
        error_message: "upstream_rate_limit",
      },
    },
    {
      kind: "turn",
      turn_id: "t-cancelled",
      user_prompt: { text: "Long scan" },
      pre_answer_prose: [],
      activity_groups: [
        {
          group_id: "g-c-read",
          kind: "read",
          label: "Read 2 files",
          in_progress: false,
          items: [
            {
              tool_use_id: "cr-1",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read a.rs",
              input_json: {},
            },
            {
              tool_use_id: "cr-2",
              tool_name: "read_file",
              category: "read",
              status: "ok",
              summary_label: "Read b.rs",
              input_json: {},
            },
          ],
        },
      ],
      final_answer_markdown: null,
      completion: {
        state: "cancelled",
        duration_ms: 2_000,
        reason: "Operator pressed Escape",
      },
    },
  ]);

  await page.goto("/?pt_token=test");

  const failTurn = page.locator('[data-turn="t-failed"]');
  const failToggle = failTurn.locator("[data-turn-activity-toggle]");
  await expect(failToggle).toHaveAttribute("aria-expanded", "false");
  await expect(failToggle).toContainText("Turn failed · upstream_rate_limit");
  await expect(failToggle).toContainText("1 step");
  await expect(failToggle).toContainText("4s");
  await expect(failTurn.locator(".activity")).toHaveCount(0);

  await failToggle.click();
  await expect(failToggle).toHaveAttribute("aria-expanded", "true");
  await expect(failTurn.locator(".activity")).toBeVisible();
  await expect(failTurn.locator("[data-diagnostic-details]")).toBeVisible();

  const cancelTurn = page.locator('[data-turn="t-cancelled"]');
  const cancelToggle = cancelTurn.locator("[data-turn-activity-toggle]");
  await expect(cancelToggle).toHaveAttribute("aria-expanded", "false");
  await expect(cancelToggle).toContainText(
    "Turn cancelled · Operator pressed Escape",
  );
  await expect(cancelToggle).toContainText("2 steps");
  await expect(cancelToggle).toContainText("2s");
  await expect(cancelTurn.locator(".activity")).toHaveCount(0);
});

test("global search jump to pre_answer_prose temporarily reveals collapsed activity without overwriting user preference", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(
    page,
    [
      {
        kind: "turn",
        turn_id: "t-prose-hit",
        prompt_id: "p-prose-hit",
        user_prompt: { text: "Check telemetry ingestion" },
        pre_answer_prose: [
          "Inspecting cobalt_quantum_telemetry_prose_needle in worker queue.",
        ],
        activity_groups: [
          {
            group_id: "g-prose-read",
            kind: "read",
            label: "Read queue.rs",
            in_progress: false,
            items: [
              {
                tool_use_id: "pr-1",
                tool_name: "read_file",
                category: "read",
                status: "ok",
                summary_label: "Read queue.rs",
                input_json: { path: "src/queue.rs" },
              },
            ],
          },
        ],
        final_answer_markdown: "Ingestion is healthy.",
        completion: { state: "completed_collapsed", duration_ms: 5_000 },
      },
      {
        kind: "turn",
        turn_id: "t-answer-hit",
        prompt_id: "p-answer-hit",
        user_prompt: { text: "Summarize status" },
        pre_answer_prose: ["Double checking metrics."],
        activity_groups: [],
        final_answer_markdown: "All amber_answer_needle checks passed.",
        completion: { state: "completed_collapsed", duration_ms: 3_000 },
      },
    ],
    {
      searchHits: [
        {
          session_id: "ux-collapse",
          session_key: "local:ux-collapse",
          title: "Transcript collapse UX",
          project_cwd: "/repo",
          turn_index: 0,
          prompt_id: "p-prose-hit",
          role: "assistant",
          snippet:
            "Inspecting cobalt_quantum_telemetry_prose_needle in worker queue.",
          matched_text: "cobalt_quantum_telemetry_prose_needle",
        },
        {
          session_id: "ux-collapse",
          session_key: "local:ux-collapse",
          title: "Transcript collapse UX",
          project_cwd: "/repo",
          turn_index: 1,
          prompt_id: "p-answer-hit",
          role: "assistant",
          snippet: "All amber_answer_needle checks passed.",
          matched_text: "amber_answer_needle",
        },
      ],
    },
  );

  await page.goto("/?pt_token=test");

  const proseTurn = page.locator('[data-turn="t-prose-hit"]');
  const proseToggle = proseTurn.locator("[data-turn-activity-toggle]");
  await expect(proseToggle).toHaveAttribute("aria-expanded", "false");
  await expect(proseTurn.locator(".activity")).toHaveCount(0);

  // Jump via Cmd+K global search to the match inside pre_answer_prose.
  await page.keyboard.press("Meta+KeyK");
  const palette = page.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("cobalt_quantum_telemetry_prose_needle");
  const hitRow = palette.locator(".palette-item", {
    hasText: "cobalt_quantum_telemetry_prose_needle",
  });
  await expect(hitRow).toBeVisible();
  await hitRow.click();

  // Collapsed turn activity is temporarily revealed so the matching prose is visible.
  await expect(proseToggle).toHaveAttribute("aria-expanded", "true");
  await expect(proseTurn.locator(".activity")).toBeVisible();
  await expect(
    proseTurn.locator(".activity").getByText("cobalt_quantum_telemetry_prose_needle"),
  ).toBeVisible();

  // Jumping to another turn's final_answer_markdown clears the temporary reveal,
  // proving the user's collapsed preference on t-prose-hit was never overwritten.
  await page.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await input.fill("amber_answer_needle");
  const secondHit = palette.locator(".palette-item", {
    hasText: "amber_answer_needle",
  });
  await expect(secondHit).toBeVisible();
  await secondHit.click();

  await expect(proseToggle).toHaveAttribute("aria-expanded", "false");
  await expect(proseTurn.locator(".activity")).toHaveCount(0);
});

test("clicking a Find-forced expanded summary collapses without persisting, and empty running turn toggle is disabled", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const emptyRunningTurn = {
    kind: "turn",
    turn_id: "t-empty-running",
    user_prompt: { text: "Start background task" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: null,
    completion: { state: "in_progress", started_at_ms: Date.now() - 1_000 },
  };

  const { emit } = await setupMock(page, [
    {
      kind: "turn",
      turn_id: "t-find-collapse",
      user_prompt: { text: "Check build logs" },
      pre_answer_prose: ["Investigating find_toggle_reconcile_needle output."],
      activity_groups: [
        {
          group_id: "g-find-1",
          kind: "shell",
          label: "Ran build",
          in_progress: false,
          items: [
            {
              tool_use_id: "ft-1",
              tool_name: "shell",
              category: "shell",
              status: "ok",
              summary_label: "pnpm build",
              input_json: { command: "pnpm build" },
              output_text: "ok",
            },
          ],
        },
      ],
      final_answer_markdown: "Build succeeded.",
      completion: { state: "completed_collapsed", duration_ms: 4_000 },
    },
    emptyRunningTurn,
  ]);

  await page.goto("/?pt_token=test");

  // 1. Find forces the collapsed completed turn's activity open.
  const findTurn = page.locator('[data-turn="t-find-collapse"]');
  const findToggle = findTurn.locator("[data-turn-activity-toggle]");
  await expect(findToggle).toHaveAttribute("aria-expanded", "false");
  await expect(findTurn.locator(".activity")).toHaveCount(0);

  await page.keyboard.press("Meta+f");
  const findInput = page.locator("[data-find-input]");
  await expect(findInput).toBeVisible();
  await findInput.fill("find_toggle_reconcile_needle");

  await expect(findToggle).toHaveAttribute("aria-expanded", "true");
  await expect(findTurn.locator(".activity")).toBeVisible();

  // Clicking the Find-forced expanded summary collapses it immediately rather than persisting expansion.
  await findToggle.click();
  await expect(findToggle).toHaveAttribute("aria-expanded", "false");
  await expect(findTurn.locator(".activity")).toHaveCount(0);

  // Closing Find leaves the turn collapsed (expansion was not persisted).
  await page.locator("[data-find-close]").click();
  await expect(page.locator("[data-find-bar]")).toHaveCount(0);
  await expect(findToggle).toHaveAttribute("aria-expanded", "false");
  await expect(findTurn.locator(".activity")).toHaveCount(0);

  // 2. Empty running turn has nothing to disclose: toggle is disabled and cannot disable auto-expansion.
  const runTurn = page.locator('[data-turn="t-empty-running"]');
  const runToggle = runTurn.locator("[data-turn-activity-toggle]");
  await expect(runToggle).toBeDisabled();
  await expect(runToggle).toHaveAttribute("aria-expanded", "false");
  await expect(runTurn.locator(".activity")).toHaveCount(0);
  await runToggle.click({ force: true });

  // Once activity arrives while still running, it auto-expands and the toggle becomes enabled.
  emit({
    type: "session_turn_delta",
    session_key: "local:ux-collapse",
    fyi_updates: [],
    queued_inputs: [],
    turn: {
      ...emptyRunningTurn,
      activity_groups: [
        {
          group_id: "g-late-tool",
          kind: "read",
          label: "Read Cargo.toml",
          in_progress: true,
          items: [
            {
              tool_use_id: "lt-1",
              tool_name: "read_file",
              category: "read",
              status: "running",
              summary_label: "Read Cargo.toml",
              input_json: { path: "Cargo.toml" },
            },
          ],
        },
      ],
    },
  });

  await expect(runToggle).toBeEnabled();
  await expect(runToggle).toHaveAttribute("aria-expanded", "true");
  await expect(runTurn.locator(".activity")).toBeVisible();
});

test("Find matching diagnostics in failed/cancelled turns temporarily opens nested diagnostics details and restores prior state", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(page, [
    {
      kind: "turn",
      turn_id: "t-fail-diag",
      user_prompt: { text: "Run failing job" },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: null,
      completion: {
        state: "failed",
        duration_ms: 3_000,
        error_message: "diag_sentinel_rate_limit",
      },
    },
    {
      kind: "turn",
      turn_id: "t-cancel-diag",
      user_prompt: { text: "Run cancellable job" },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: null,
      completion: {
        state: "cancelled",
        duration_ms: 2_000,
        reason: "diag_sentinel_cancelled_reason",
      },
    },
  ]);

  await page.goto("/?pt_token=test");

  // 1. Collapsed failed turn: Find reveals activity AND opens nested Diagnostics <details>.
  const failTurn = page.locator('[data-turn="t-fail-diag"]');
  const failToggle = failTurn.locator("[data-turn-activity-toggle]");
  await expect(failToggle).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("Meta+f");
  const findInput = page.locator("[data-find-input]");
  await findInput.fill("diag_sentinel_rate_limit");

  const failDiag = failTurn.locator("[data-diagnostic-details]");
  await expect(failDiag).toBeVisible();
  expect(
    await failDiag.evaluate((el) => (el as HTMLDetailsElement).open),
  ).toBe(true);
  const failPreBox = await failDiag.locator("pre").boundingBox();
  expect(failPreBox).not.toBeNull();
  expect(failPreBox!.height).toBeGreaterThan(0);

  // Closing Find collapses the failed turn back to its prior collapsed state.
  await page.locator("[data-find-close]").click();
  await expect(page.locator("[data-find-bar]")).toHaveCount(0);
  await expect(failTurn.locator(".activity")).toHaveCount(0);

  // 2. Already-expanded cancelled turn with closed Diagnostics: Find opens it, then restores closed on close.
  const cancelTurn = page.locator('[data-turn="t-cancel-diag"]');
  const cancelToggle = cancelTurn.locator("[data-turn-activity-toggle]");
  await cancelToggle.click();
  const cancelDiag = cancelTurn.locator("[data-diagnostic-details]");
  await expect(cancelDiag).toBeVisible();
  expect(
    await cancelDiag.evaluate((el) => (el as HTMLDetailsElement).open),
  ).toBe(false);

  await page.keyboard.press("Meta+f");
  await page.locator("[data-find-input]").fill("diag_sentinel_cancelled_reason");
  expect(
    await cancelDiag.evaluate((el) => (el as HTMLDetailsElement).open),
  ).toBe(true);
  const cancelPreBox = await cancelDiag.locator("pre").boundingBox();
  expect(cancelPreBox).not.toBeNull();
  expect(cancelPreBox!.height).toBeGreaterThan(0);

  await page.locator("[data-find-close]").click();
  await expect(page.locator("[data-find-bar]")).toHaveCount(0);
  await expect(cancelDiag).toBeVisible();
  expect(
    await cancelDiag.evaluate((el) => (el as HTMLDetailsElement).open),
  ).toBe(false);

  // 3. If the user manually opened Diagnostics before Find, closing Find preserves it open.
  await cancelDiag.locator("> summary").click();
  expect(
    await cancelDiag.evaluate((el) => (el as HTMLDetailsElement).open),
  ).toBe(true);
  await page.keyboard.press("Meta+f");
  await page.locator("[data-find-input]").fill("diag_sentinel_cancelled_reason");
  await page.locator("[data-find-close]").click();
  expect(
    await cancelDiag.evaluate((el) => (el as HTMLDetailsElement).open),
  ).toBe(true);
});

test("global search jump to assistant hit reveals collapsed pre_answer_prose even when user prompt shares the matched text", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(
    page,
    [
      {
        kind: "turn",
        turn_id: "t-shared-needle",
        prompt_id: "p-shared-needle",
        user_prompt: {
          text: "Investigate shared_role_needle_token in the scheduler",
        },
        pre_answer_prose: [
          "Found shared_role_needle_token inside collapsed assistant prose.",
        ],
        activity_groups: [
          {
            group_id: "g-shared-read",
            kind: "read",
            label: "Read scheduler.rs",
            in_progress: false,
            items: [
              {
                tool_use_id: "sr-1",
                tool_name: "read_file",
                category: "read",
                status: "ok",
                summary_label: "Read scheduler.rs",
                input_json: { path: "src/scheduler.rs" },
              },
            ],
          },
        ],
        final_answer_markdown: "Scheduler loop is clean.",
        completion: { state: "completed_collapsed", duration_ms: 4_000 },
      },
    ],
    {
      searchHits: [
        {
          session_id: "ux-collapse",
          session_key: "local:ux-collapse",
          title: "Transcript collapse UX",
          project_cwd: "/repo",
          turn_index: 0,
          prompt_id: "p-shared-needle",
          role: "user",
          snippet: "Investigate shared_role_needle_token in the scheduler",
          matched_text: "shared_role_needle_token",
        },
        {
          session_id: "ux-collapse",
          session_key: "local:ux-collapse",
          title: "Transcript collapse UX",
          project_cwd: "/repo",
          turn_index: 0,
          prompt_id: "p-shared-needle",
          role: "assistant",
          snippet:
            "Found shared_role_needle_token inside collapsed assistant prose.",
          matched_text: "shared_role_needle_token",
        },
      ],
    },
  );

  await page.goto("/?pt_token=test");

  const turn = page.locator('[data-turn="t-shared-needle"]');
  const toggle = turn.locator("[data-turn-activity-toggle]");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(turn.locator(".activity")).toHaveCount(0);

  // 1. Jumping to the user-role hit keeps collapsed activity closed.
  await page.keyboard.press("Meta+KeyK");
  const palette = page.locator("[data-command-palette]");
  await expect(palette).toBeVisible();
  const input = palette.getByRole("combobox", { name: "Search" });
  await input.fill("shared_role_needle_token");
  const userHit = palette.locator(".palette-item", {
    hasText: "Investigate shared_role_needle_token",
  });
  await expect(userHit).toBeVisible();
  await userHit.click();

  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(turn.locator(".activity")).toHaveCount(0);

  // 2. Jumping to the assistant-role hit reveals collapsed pre_answer_prose
  //    even though the user prompt also contains the matched text.
  await page.keyboard.press("Meta+KeyK");
  await expect(palette).toBeVisible();
  await input.fill("shared_role_needle_token");
  const assistantHit = palette.locator(".palette-item", {
    hasText: "Found shared_role_needle_token",
  });
  await expect(assistantHit).toBeVisible();
  await assistantHit.click();

  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(turn.locator(".activity")).toBeVisible();
  await expect(
    turn
      .locator(".activity")
      .getByText(
        "Found shared_role_needle_token inside collapsed assistant prose.",
      ),
  ).toBeVisible();
});

test("global search centers a folded prompt and a passage spanning inline Markdown", async ({
  page,
}) => {
  const padding = "Some surrounding text.\n\n".repeat(65);
  const hits = [
    ["user", "hidden passage"],
    ["assistant", "specific answer"],
  ];
  await setupMock(
    page,
    [
      {
        kind: "turn",
        turn_id: "long",
        prompt_id: "long-prompt",
        user_prompt: { text: padding + "hidden passage" + padding },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: padding + "specific **answer**" + padding,
        completion: { state: "completed_collapsed", duration_ms: 100 },
      },
    ],
    {
      searchHits: hits.map(([role, text]) => ({
        ...SESSION,
        project_cwd: "/repo",
        turn_index: 0,
        prompt_id: "long-prompt",
        role,
        matched_text: text,
        snippet: text,
      })),
    },
  );
  await page.goto("/?pt_token=test");
  const toggle = page.locator(".prompt-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  for (const [role, text] of hits) {
    await page.keyboard.press("Meta+k");
    const palette = page.locator("[data-command-palette]");
    await palette.getByRole("combobox", { name: "Search" }).fill(text);
    await palette.locator(".palette-item", { hasText: text }).click();
    await expect(toggle).toHaveAttribute(
      "aria-expanded",
      String(role === "user"),
    );
    await expect
      .poll(() =>
        page.locator(".thread").evaluate((thread) => {
          const match = CSS.highlights.get("pt-search")?.values().next()
            .value as Range | undefined;
          if (!match) return null;
          const rect = match.getBoundingClientRect();
          const box = thread.getBoundingClientRect();
          if (
            Math.abs(rect.top + rect.height / 2 - box.top - box.height / 2) > 30
          )
            return null;
          return match.toString();
        }),
      )
      .toBe(text);
  }
});

test("Collapse prompt dismisses just the current Find prompt reveal", async ({
  page,
}) => {
  await setupMock(page, [
    {
      kind: "turn",
      turn_id: "prompt",
      prompt_id: "prompt-id",
      user_prompt: { text: "padding\n".repeat(25) + "hidden phrase" },
      pre_answer_prose: ["hidden phrase"],
      activity_groups: [],
      final_answer_markdown: "Done.",
      completion: { state: "completed_collapsed", duration_ms: 100 },
    },
  ]);
  await page.goto("/?pt_token=test");
  const toggle = page.locator(".prompt-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Meta+f");
  const input = page.locator("[data-find-input]");
  await input.fill("hidden");
  await expect(toggle).toHaveAttribute("aria-label", "Collapse prompt");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveText("");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".activity")).toBeVisible();
  await input.fill("phrase");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await page.locator("[data-find-close]").click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Meta+f");
  await input.fill("phrase");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
});

test("folded user prompt shows bottom chevron, expands on bubble click, collapses via chevron, and respects selection and interactive children", async ({
  page,
}) => {
  const longText =
    "First line of a very long prompt with selectable text\n" +
    "padding line\n".repeat(25) +
    "Final hidden line of the long prompt";

  await setupMock(page, [
    {
      kind: "turn",
      turn_id: "t-fold-ux",
      prompt_id: "p-fold-ux",
      user_prompt: {
        text: longText,
        images_count: 1,
        attachments: [
          {
            attachment_id: "att-1",
            media_type: "image/png",
            availability: "available",
            text_fallback: "screenshot.png",
          },
        ],
      },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: "Acknowledged.",
      completion: { state: "completed_collapsed", duration_ms: 100 },
    },
  ]);

  await page.goto("/?pt_token=test");

  const turn = page.locator('[data-turn="t-fold-ux"]');
  const bubble = turn.locator(".operator");
  const toggle = turn.locator(".operator .prompt-toggle");

  // 1. Renders folded with icon-only chevron at bottom of bubble and no "Show full prompt" text.
  await expect(bubble).toHaveClass(/prompt-folded/);
  await expect(bubble).toHaveCSS("cursor", "pointer");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-label", "Expand prompt");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveText("");
  await expect(toggle.locator("svg.lucide")).toHaveCount(1);
  await expect(turn.locator(".operator-meta .prompt-toggle")).toHaveCount(0);
  await expect(turn).not.toContainText("Show full prompt");
  await expect(turn).not.toContainText("Show less");

  // 2. Clicking an attachment thumbnail inside the folded bubble opens lightbox without expanding.
  const thumb = turn.locator("[data-prompt-image-thumb]");
  await expect(thumb).toBeVisible();
  await thumb.click();
  await expect(page.locator("[data-image-lightbox]")).toBeVisible();
  await expect(bubble).toHaveClass(/prompt-folded/);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-image-lightbox]")).toHaveCount(0);

  // 3. Dragging a text selection inside the folded bubble does not expand it.
  const textBox = await turn.locator(".operator-text").boundingBox();
  expect(textBox).not.toBeNull();
  await page.mouse.move(textBox!.x + 10, textBox!.y + 10);
  await page.mouse.down();
  await page.mouse.move(textBox!.x + 120, textBox!.y + 10, { steps: 6 });
  await page.mouse.up();
  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
  expect(selected.length).toBeGreaterThan(0);
  await expect(bubble).toHaveClass(/prompt-folded/);

  // 4. Clicking the folded bubble body (outside the prior selection) expands the prompt.
  await turn.locator(".operator-text").click({ position: { x: 20, y: 80 } });
  await expect(bubble).not.toHaveClass(/prompt-folded/);
  await expect(toggle).toHaveAttribute("aria-label", "Collapse prompt");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveText("");
  await expect(toggle.locator("svg.lucide")).toHaveCount(1);

  // 5. Clicking inside the expanded bubble does not collapse it.
  await turn.locator(".operator-text").click({ position: { x: 20, y: 20 } });
  await expect(bubble).not.toHaveClass(/prompt-folded/);

  // 6. Clicking the collapse chevron re-collapses the prompt.
  await toggle.click();
  await expect(bubble).toHaveClass(/prompt-folded/);
  await expect(toggle).toHaveAttribute("aria-label", "Expand prompt");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  // 7. Keyboard activation on the chevron expands and collapses cleanly.
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(bubble).not.toHaveClass(/prompt-folded/);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(bubble).toHaveClass(/prompt-folded/);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

for (const change of ["session", "project"]) {
  test(`late transcript link results cannot open a tab after a ${change} change`, async ({
    page,
  }) => {
    let release: (() => void) | undefined;
    const { emit } = await setupMock(
      page,
      [
        {
          kind: "turn",
          turn_id: "link",
          prompt_id: "link-id",
          user_prompt: { text: "Which file?" },
          pre_answer_prose: [],
          activity_groups: [],
          final_answer_markdown: "See src/old.ts",
          completion: { state: "completed_collapsed", duration_ms: 100 },
        },
      ],
      {
        holdLink: (resolve) => {
          release = resolve;
        },
      },
    );
    await page.goto("/?pt_token=test");
    await page.locator('[data-session-id="local:ux-collapse"]').first().click();
    await page.locator('[data-file-link="src/old.ts"]').click();
    await expect.poll(() => !!release).toBe(true);
    const switchSession = change === "session";
    if (switchSession) {
      await page.locator('[data-session-id="local:other"]').first().click();
      await expect(page.locator('[data-turn="link"]')).toHaveCount(0);
    } else {
      emit({
        type: "session_header_updated",
        session_key: SESSION.session_key,
        header: { ...HEADER, project_cwd: "/new-project", cwd: "/new-project" },
      });
    }
    release!();
    // A later event on the same socket ensures the resolution has been processed.
    emit({
      type: "session_turn_delta",
      session_key: switchSession ? "local:other" : SESSION.session_key,
      fyi_updates: [],
      queued_inputs: [],
      turn: {
        kind: "turn",
        turn_id: "other-turn",
        prompt_id: "other-prompt",
        user_prompt: { text: "Next" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "Other response",
        completion: { state: "completed_collapsed", duration_ms: 100 },
      },
    });
    await expect(page.locator('[data-turn="other-turn"]')).toBeVisible();
    await expect(page.locator('[data-tab-id="fs:src/old.ts"]')).toHaveCount(0);
  });
}
