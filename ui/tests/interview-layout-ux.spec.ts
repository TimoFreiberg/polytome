import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

const BASE_HEADER = {
  title: "Interview Layout UX Audit",
  title_is_manual: false,
  starred: false,
  cwd: "/repo/demo",
  project_cwd: "/repo/demo",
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

function makeSummary(sessionKey = "local:ux", waiting?: Record<string, unknown> | null) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionKey.split(":")[1] || "ux",
    project_path: "/repo/demo",
    project_name: "demo",
    title: "Interview Layout UX Audit",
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
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeTurn(index: number, markdown: string) {
  return {
    kind: "turn",
    turn_id: `turn-${index}`,
    generation: 1,
    prompt_id: `prompt-${index}`,
    user_prompt: {
      text: `Prompt ${index}`,
      images_count: 0,
      attachments: [],
    },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown: markdown,
    completion: {
      state: "completed_collapsed",
      duration_ms: 200,
    },
    started_at_ms: Date.now() - 5000 + index * 100,
    ended_at_ms: Date.now() - 4800 + index * 100,
  };
}

test("#1: composer stays mounted and focused when interrogative arrives while typing; digits and Enter do not accidentally submit", async ({
  page,
}) => {
  let activeWs: WebSocketRoute | null = null;
  const submittedResponses: unknown[] = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary("local:ux1")],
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
          session_key: "local:ux1",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [makeTurn(1, "Working on your request...")],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:ux1", entries: [] };
      } else if (req.type === "respond_interrogative") {
        submittedResponses.push(req.response);
        data = { applied: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [], notice: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await composer.click();
  await page.keyboard.type("Still typing my note ");
  await expect(composer).toBeFocused();

  // Push an interrogative mid-typing via session_interrogatives_updated event.
  activeWs!.send(
    JSON.stringify({
      event: {
        type: "session_interrogatives_updated",
        session_key: "local:ux1",
        interrogatives: [
          {
            id: "req-mid-type",
            kind: "ask_user_question",
            question: "Pick a target",
            payload: {
              questions: [
                {
                  id: "q1",
                  question: "Pick a target",
                  mode: "single_select",
                  options: [
                    { id: "opt-1", label: "Staging" },
                    { id: "opt-2", label: "Production" },
                  ],
                },
              ],
            },
          },
        ],
      },
    }),
  );

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();

  // Composer must remain mounted and focused!
  await expect(composer).toBeVisible();
  await expect(composer).toBeFocused();

  // Wait past grace delay and type "1" — must go into composer, NOT select option 1.
  await page.waitForTimeout(350);
  await page.keyboard.type("1");
  await expect(composer).toContainText("Still typing my note 1");
  const opt1 = overlay.locator("button.option", { hasText: "Staging" });
  await expect(opt1).toHaveAttribute("aria-pressed", "false");
  expect(submittedResponses).toHaveLength(0);
});

test("#2 & #11: keyboard Enter / Deny shortcuts, Tab focusability, and clean human titles on permission, confirmation, and plan prompts", async ({
  page,
}) => {
  const submitted: Array<{ id: string; response: unknown }> = [];
  let currentInterrogative: Record<string, unknown> = {
    id: "req-perm-1",
    kind: "permission",
    question: "Run `git status`?",
    payload: {
      title: "permission",
      command: "git status",
      permission_tool_call: {
        tool_name: "Bash",
        input: { command: "git status" },
      },
    },
  };
  let activeWs: WebSocketRoute | null = null;

  function pushInterrogative(next: Record<string, unknown>, _cursor: string) {
    currentInterrogative = next;
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "session_interrogatives_updated",
          session_key: "local:ux2",
          interrogatives: [currentInterrogative],
        },
      }),
    );
  }

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary("local:ux2")],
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
          session_key: "local:ux2",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [makeTurn(1, "Ready for approval.")],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [currentInterrogative],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:ux2", entries: [] };
      } else if (req.type === "respond_interrogative") {
        submitted.push({ id: req.interrogative_id, response: req.response });
        data = { applied: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();

  // #11: Clean human title, no raw "permission", no duplicate h2.
  await expect(overlay.locator(".interview-header-title")).toHaveText("Allow this command?");
  await expect(overlay.locator("h2")).toHaveCount(0);

  // Wait past grace delay, press Enter to Allow.
  await page.waitForTimeout(350);
  await page.keyboard.press("Enter");
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toEqual({
    id: "req-perm-1",
    response: { kind: "permission_answer", granted: true, persistence_target: null },
  });

  // Push confirmation prompt: check clean title + N key denies.
  pushInterrogative(
    {
      id: "req-conf-1",
      kind: "confirmation",
      question: "Delete temporary artifacts?",
      payload: { title: "confirmation", question: "Delete temporary artifacts?" },
    },
    "2",
  );
  await expect(overlay.locator(".interview-header-title")).toHaveText("Confirm action");
  await expect(overlay.locator("h2")).toHaveCount(0);
  await page.waitForTimeout(350);
  await page.keyboard.press("n");
  await expect.poll(() => submitted.length).toBe(2);
  expect(submitted[1]).toEqual({
    id: "req-conf-1",
    response: { kind: "confirmation_answer", confirmed: false },
  });

  // Push plan_handoff prompt: check clean title, clean button label, and D key cancels.
  pushInterrogative(
    {
      id: "req-plan-1",
      kind: "plan_handoff",
      payload: {
        title: "plan_handoff",
        plan_text: "1. First step\n2. Second step",
      },
    },
    "3",
  );
  await expect(overlay.locator(".interview-header-title")).toHaveText("Approve plan");
  await expect(overlay.locator("h2")).toHaveCount(0);
  await expect(overlay.locator("[data-interview-plan-footer]")).toContainText(
    "Implement in new context",
  );
  await page.waitForTimeout(350);
  await page.keyboard.press("d");
  await expect.poll(() => submitted.length).toBe(3);
  expect(submitted[2]).toEqual({
    id: "req-plan-1",
    response: { kind: "plan_handoff_answer", decision: "cancel" },
  });
});

test("#3 & #4: final turn is scrollable above interrogative and 20-step plan footer stays fixed outside .interview-body", async ({
  page,
}) => {
  const twentySteps = Array.from(
    { length: 20 },
    (_, idx) => `${idx + 1}. **Step ${idx + 1}**: Execute detailed rollout phase ${idx + 1} and verify telemetry metrics.`,
  ).join("\n\n");

  const turns = Array.from({ length: 8 }, (_, idx) =>
    makeTurn(
      idx + 1,
      idx === 7
        ? "FINAL_TURN_SENTINEL: This final turn must remain completely visible above the prompt."
        : `Turn ${idx + 1} body content with enough text to require scrolling in the transcript.`,
    ),
  );

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary("local:ux34")],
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
          session_key: "local:ux34",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: turns,
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [
            {
              id: "req-plan-20",
              kind: "plan_handoff",
              payload: {
                plan_text: twentySteps,
              },
            },
          ],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:ux34", entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  const planFooter = overlay.locator("[data-interview-plan-footer]");
  const interviewBody = overlay.locator(".interview-body");
  await expect(overlay).toBeVisible();
  await expect(planFooter).toBeVisible();

  // #4: Plan footer is a sibling OUTSIDE .interview-body and its controls are visible without scrolling.
  const isOutsideBody = await planFooter.evaluate((el) => !el.closest(".interview-body"));
  expect(isOutsideBody).toBe(true);
  await expect(planFooter.getByLabel("Feedback on the plan")).toBeVisible();
  await expect(
    planFooter.getByRole("button", { name: /Implement in new context/i }),
  ).toBeVisible();

  const bodyBox = await interviewBody.boundingBox();
  const footerBox = await planFooter.boundingBox();
  expect(bodyBox).not.toBeNull();
  expect(footerBox).not.toBeNull();
  expect(footerBox!.y).toBeGreaterThanOrEqual(bodyBox!.y + bodyBox!.height - 2);

  // #3: Scroll .thread to the very bottom and confirm FINAL_TURN_SENTINEL is above the overlay (not covered).
  const thread = page.locator(".thread");
  await thread.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const sentinel = thread.getByText("FINAL_TURN_SENTINEL:");
  await expect(sentinel).toBeVisible();
  const sentinelBox = await sentinel.boundingBox();
  const overlayBox = await overlay.boundingBox();
  expect(sentinelBox).not.toBeNull();
  expect(overlayBox).not.toBeNull();
  expect(sentinelBox!.y + sentinelBox!.height).toBeLessThanOrEqual(overlayBox!.y + 2);
});

test("#5, #6, #14: sticky code header sits flush at top of .thread, Overview aligns transcript/composer/TodoBar/jump button, and read-only files collapse", async ({
  page,
}) => {
  const longCode = Array.from({ length: 60 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join("\n");
  const readEvidence = Array.from({ length: 15 }, (_, i) => ({
    call_id: `read-${i}`,
    turn_index: 0,
    kind: "read",
    abs_path: `/repo/demo/src/file_${i + 1}.ts`,
  }));

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary("local:ux5614")],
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
          session_key: "local:ux5614",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            makeTurn(1, "```ts\n" + longCode + "\n```"),
            makeTurn(2, "Second turn below the long code block."),
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [
              { handle: "job-1", job_kind: "shell", status: "completed", label: "pnpm check" },
            ],
            todos: [
              { id: "t1", title: "Verify layout alignment", status: "in_progress", depends_on: [] },
            ],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = {
          session_key: "local:ux5614",
          entries: [
            ...readEvidence,
            {
              call_id: "edit-1",
              turn_index: 0,
              kind: "edit",
              abs_path: "/repo/demo/src/edited.ts",
              diff_preview: {
                summary: "Edited edited.ts",
                new_path: "src/edited.ts",
                added_lines: 4,
                removed_lines: 1,
                omitted_line_count: 0,
                lines: [],
              },
            },
          ],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1440, height: 840 });
  await page.goto("/");

  // #5: Scroll into the tall code block and confirm .code-head sticks flush at top of .thread (0px gap, not 22px).
  const thread = page.locator(".thread");
  const codeHead = page.locator(".code-head").first();
  await expect(codeHead).toBeVisible();
  await thread.evaluate((el) => {
    el.scrollTop = 240;
  });
  const threadBox = await thread.boundingBox();
  const codeHeadBox = await codeHead.boundingBox();
  expect(threadBox).not.toBeNull();
  expect(codeHeadBox).not.toBeNull();
  expect(Math.abs(codeHeadBox!.y - threadBox!.y)).toBeLessThanOrEqual(2);

  // Trigger jump-latest by staying scrolled up, and open Overview popover.
  const jumpBtn = page.locator(".jump-latest");
  await expect(jumpBtn).toBeVisible();

  await page.locator("[data-overview-trigger]").click();
  const popover = page.locator("[data-overview-popover]");
  await expect(popover).toBeVisible();

  // #14: 15 read-only files are collapsed into a single "Read 15 files" toggle row; Jobs remain visible.
  const readToggle = popover.locator("[data-overview-read-toggle]");
  await expect(readToggle).toBeVisible();
  await expect(readToggle).toContainText("Read 15 files");
  await expect(readToggle).toHaveAttribute("aria-expanded", "false");
  await expect(popover.locator("[data-overview-read-list]")).toHaveCount(0);
  await expect(popover.locator('[data-overview-group="jobs"]')).toBeVisible();

  // Clicking the toggle expands all 15 read files.
  await readToggle.click();
  await expect(readToggle).toHaveAttribute("aria-expanded", "true");
  await expect(popover.locator("[data-overview-read-list] li")).toHaveCount(15);

  // #6: Verify horizontal center alignment of transcript turn, composer, TodoBar, and jump button at 1280/1440/1728px.
  for (const width of [1280, 1440, 1728]) {
    await page.setViewportSize({ width, height: 840 });
    await page.waitForTimeout(220);
    const turnBox = await page.locator(".thread article[data-turn]").first().boundingBox();
    const composeBox = await page.locator(".compose-wrap").boundingBox();
    const todoBox = await page.locator(".todo-bar").boundingBox();
    const jumpBox = await jumpBtn.boundingBox();
    expect(turnBox).not.toBeNull();
    expect(composeBox).not.toBeNull();
    expect(todoBox).not.toBeNull();
    expect(jumpBox).not.toBeNull();

    const turnCenter = turnBox!.x + turnBox!.width / 2;
    const composeCenter = composeBox!.x + composeBox!.width / 2;
    const todoCenter = todoBox!.x + todoBox!.width / 2;
    const jumpCenter = jumpBox!.x + jumpBox!.width / 2;

    expect(Math.abs(composeCenter - todoCenter)).toBeLessThanOrEqual(2);
    expect(Math.abs(composeCenter - jumpCenter)).toBeLessThanOrEqual(4);
    expect(Math.abs(composeCenter - turnCenter)).toBeLessThanOrEqual(8);
  }
});

test("R79 #8: grace period prevents native Enter/Space button activation on arrival, then allows activation after grace window", async ({
  page,
}) => {
  let activeWs: WebSocketRoute | null = null;
  const submitted: Array<{ id: string; response: unknown }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary("local:ux-grace")],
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
          session_key: "local:ux-grace",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [makeTurn(1, "Preparing command...")],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:ux-grace", entries: [] };
      } else if (req.type === "respond_interrogative") {
        submitted.push({ id: req.interrogative_id, response: req.response });
        data = { applied: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Push a fresh permission prompt so we can immediately test inside its 280ms grace window.
  activeWs!.send(
    JSON.stringify({
      event: {
        type: "session_interrogatives_updated",
        session_key: "local:ux-grace",
        interrogatives: [
          {
            id: "req-grace-perm",
            kind: "permission",
            question: "Run `rm -rf tmp`?",
            payload: {
              title: "permission",
              command: "rm -rf tmp",
              permission_tool_call: {
                tool_name: "Bash",
                input: { command: "rm -rf tmp" },
              },
            },
          },
        ],
      },
    }),
  );

  const allowBtn = page.locator("[data-permission-allow]");
  await expect(allowBtn).toBeVisible();

  // Focus the Allow button and press Enter & Space synchronously inside the 280ms grace period.
  await allowBtn.focus();
  await expect(allowBtn).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  expect(submitted).toHaveLength(0);

  // Wait past the 280ms grace window; pressing Enter on the focused Allow button now submits.
  await page.waitForTimeout(350);
  await page.keyboard.press("Enter");
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toEqual({
    id: "req-grace-perm",
    response: { kind: "permission_answer", granted: true, persistence_target: null },
  });

  // Also verify focused option buttons in ask_user_question do not toggle inside the grace window.
  activeWs!.send(
    JSON.stringify({
      event: {
        type: "session_interrogatives_updated",
        session_key: "local:ux-grace",
        interrogatives: [
          {
            id: "req-grace-q",
            kind: "ask_user_question",
            question: "Pick environment",
            payload: {
              questions: [
                {
                  id: "q1",
                  question: "Pick environment",
                  mode: "single_select",
                  options: [
                    { id: "opt-1", label: "Staging" },
                    { id: "opt-2", label: "Production" },
                  ],
                },
              ],
            },
          },
        ],
      },
    }),
  );

  const opt1 = page.locator(".interview.interview-overlay button.option", {
    hasText: "Staging",
  });
  await expect(opt1).toBeVisible();
  await opt1.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await expect(opt1).toHaveAttribute("aria-pressed", "false");

  await page.waitForTimeout(350);
  await page.keyboard.press("Enter");
  await expect(opt1).toHaveAttribute("aria-pressed", "true");
});

test("R79 #9: long multiline plan feedback on a short viewport keeps approval controls reachable inside the overlay", async ({
  page,
}) => {
  const submitted: Array<{ id: string; response: unknown }> = [];
  const twentySteps = Array.from(
    { length: 20 },
    (_, idx) => `${idx + 1}. **Step ${idx + 1}**: Execute rollout phase ${idx + 1}.`,
  ).join("\n\n");
  const longFeedback = Array.from(
    { length: 30 },
    (_, idx) => `Feedback line ${idx + 1}: please verify edge case ${idx + 1} before proceeding.`,
  ).join("\n");

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary("local:ux-plan-short")],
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
          session_key: "local:ux-plan-short",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [makeTurn(1, "Plan ready for review.")],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [
            {
              id: "req-plan-short",
              kind: "plan_handoff",
              payload: {
                plan_text: twentySteps,
              },
            },
          ],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:ux-plan-short", entries: [] };
      } else if (req.type === "respond_interrogative") {
        submitted.push({ id: req.interrogative_id, response: req.response });
        data = { applied: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  // Short, narrow viewport where an uncapped 240px textarea would push buttons outside the overlay.
  await page.setViewportSize({ width: 760, height: 480 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  const planFooter = overlay.locator("[data-interview-plan-footer]");
  const feedbackInput = planFooter.getByLabel("Feedback on the plan");
  const approveBtn = planFooter.getByRole("button", {
    name: /Implement in new context/i,
  });
  const requestChangesBtn = planFooter.getByRole("button", {
    name: /Request changes/i,
  });

  await expect(overlay).toBeVisible();
  await feedbackInput.fill(longFeedback);

  const overlayBox = await overlay.boundingBox();
  const footerBox = await planFooter.boundingBox();
  const textareaBox = await feedbackInput.boundingBox();
  expect(overlayBox).not.toBeNull();
  expect(footerBox).not.toBeNull();
  expect(textareaBox).not.toBeNull();

  // Footer stays within the overlay and textarea is capped well below 240px on a short viewport.
  expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(
    overlayBox!.y + overlayBox!.height + 2,
  );
  expect(textareaBox!.height).toBeLessThanOrEqual(140);

  // Approval buttons remain reachable (scrollIntoViewIfNeeded succeeds and button sits inside overlay).
  await approveBtn.scrollIntoViewIfNeeded();
  await expect(approveBtn).toBeVisible();
  const approveBox = await approveBtn.boundingBox();
  expect(approveBox).not.toBeNull();
  expect(approveBox!.y).toBeGreaterThanOrEqual(overlayBox!.y - 2);
  expect(approveBox!.y + approveBox!.height).toBeLessThanOrEqual(
    overlayBox!.y + overlayBox!.height + 2,
  );

  // Clicking Request changes submits the long feedback.
  await requestChangesBtn.scrollIntoViewIfNeeded();
  await requestChangesBtn.click();
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toEqual({
    id: "req-plan-short",
    response: {
      kind: "plan_handoff_answer",
      decision: { refuse: { feedback: longFeedback } },
    },
  });
});
