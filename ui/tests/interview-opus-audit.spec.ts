import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

const mac = process.platform === "darwin";
const advance = mac ? "Meta+Enter" : "Control+Enter";
const hint = mac ? "⌘⏎" : "⌃⏎";

async function checkTabCycle(page: Page) {
  const prompt = page.locator("[data-interview-expanded]");
  const controls = prompt.locator("button:enabled:visible, textarea:enabled:visible");
  const count = await controls.count();
  expect(count).toBeGreaterThan(1);
  await prompt.focus();
  for (let i = 0; i <= count; i++) {
    await page.keyboard.press("Tab");
    await expect(controls.nth(i % count)).toBeFocused();
  }
  await page.keyboard.press("Shift+Tab");
  await expect(controls.last()).toBeFocused();
}

const BASE_HEADER = {
  title: "Opus Interview Audit",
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

function makeSummary(
  sessionKey: string,
  opts?: {
    turnInFlight?: boolean;
    waiting?: Record<string, unknown> | null;
  },
) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionKey.split(":")[1] || "audit",
    project_path: "/repo/demo",
    project_name: "demo",
    title: "Opus Interview Audit",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: opts?.turnInFlight ?? false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: opts?.waiting ?? null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeTurn(
  index: number,
  markdown: string,
  opts?: { inProgress?: boolean },
) {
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
    completion: opts?.inProgress
      ? { state: "in_progress" }
      : {
          state: "completed_collapsed",
          duration_ms: 200,
        },
    started_at_ms: Date.now() - 5000 + index * 100,
    ended_at_ms: opts?.inProgress ? null : Date.now() - 4800 + index * 100,
  };
}

async function mountSession(
  page: Page,
  opts: {
    sessionKey: string;
    turnInFlight?: boolean;
    interrogatives?: unknown[];
    promptDrafts?: Record<string, unknown>;
  },
) {
  let activeWs: WebSocketRoute | null = null;
  const submittedResponses: unknown[] = [];
  let cancelTurnCalls = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary(opts.sessionKey, {
              turnInFlight: opts.turnInFlight ?? false,
            }),
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: opts.promptDrafts ?? {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: opts.sessionKey,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            makeTurn(1, "Working on your request...", {
              inProgress: opts.turnInFlight,
            }),
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: opts.interrogatives ?? [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: opts.sessionKey, entries: [] };
      } else if (req.type === "respond_interrogative") {
        submittedResponses.push(req.response);
        data = { applied: true };
      } else if (req.type === "cancel_turn") {
        cancelTurnCalls += 1;
        data = { applied: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [], notice: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  await expect(page.locator("[data-composer]")).toBeVisible();

  return {
    sendInterrogatives(interrogatives: unknown[]) {
      expect(activeWs).not.toBeNull();
      activeWs!.send(
        JSON.stringify({
          event: {
            type: "session_interrogatives_updated",
            session_key: opts.sessionKey,
            interrogatives,
          },
        }),
      );
    },
    getSubmittedResponses: () => submittedResponses,
    getCancelTurnCalls: () => cancelTurnCalls,
  };
}

test("Opus #1: empty composer auto-focuses incoming prompt, Escape collapses without cancelling turn, and D submits deny after grace", async ({
  page,
}) => {
  const harness = await mountSession(page, {
    sessionKey: "local:opus1",
    turnInFlight: true,
  });

  const composer = page.locator("[data-composer]");
  await composer.click();
  await expect(composer).toBeFocused();

  harness.sendInterrogatives([
    {
      id: "perm-empty-composer",
      kind: "permission",
      question: "Run git status?",
      payload: {
        question: "Run git status?",
        permission_tool_call: {
          tool_name: "shell_exec",
          input: { command: "git status" },
        },
      },
    },
  ]);

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();
  // Auto-focused because composer was empty; shell_exec title is "Allow this command?".
  await expect(overlay).toBeFocused();
  await expect(overlay.locator(".interview-header-title")).toHaveText(
    "Allow this command?",
  );

  await page.keyboard.press("Tab");
  await page.keyboard.press("Alt+Shift+KeyI");
  await expect.poll(() => overlay.evaluate((el) =>
    getComputedStyle(el, "::after").boxShadow,
  )).toContain("inset");
  await checkTabCycle(page);

  // WebKit does not focus a button on click. The portaled listbox still
  // needs to return Shift+Tab to the preceding prompt control.
  await overlay.locator("[data-permission-scope-toggle]").click();
  await expect(page.locator("[data-permission-scope-menu]")).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator("[data-permission-scope-menu]")).toHaveCount(0);
  await expect(overlay.locator("[data-permission-allow]")).toBeFocused();

  // Escape collapses the prompt and must NEVER send cancel_turn.
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-interview-collapsed]")).toBeVisible();
  expect(harness.getCancelTurnCalls()).toBe(0);

  // Positive control: once the interview is collapsed, Escape cancels the in-progress turn.
  await page.keyboard.press("Escape");
  await expect.poll(() => harness.getCancelTurnCalls()).toBe(1);

  // Expand again, wait past grace period, press D -> denies permission, does not type into composer.
  await page.locator("[data-interview-expand]").click();
  await expect(overlay).toBeFocused();
  await page.waitForTimeout(320);
  await page.keyboard.press("d");

  await expect.poll(() => harness.getSubmittedResponses().length).toBe(1);
  expect(harness.getSubmittedResponses()[0]).toEqual({
    kind: "permission_answer",
    granted: false,
  });
  await expect(composer).toHaveText("");
  expect(harness.getCancelTurnCalls()).toBe(1);
});

test("Opus #1 + P2 focus hint: non-empty composer keeps focus on arrival, Escape still collapses without cancel_turn, and clicking Focus prompt focuses the prompt", async ({
  page,
}) => {
  const harness = await mountSession(page, {
    sessionKey: "local:opus1-nonempty",
    turnInFlight: true,
  });

  const composer = page.locator("[data-composer]");
  await composer.click();
  await page.keyboard.type("keep typing this");
  await expect(composer).toBeFocused();

  harness.sendInterrogatives([
    {
      id: "perm-nonempty-composer",
      kind: "permission",
      question: "Allow running tests?",
      payload: {
        question: "Allow running tests?",
        permission_tool_call: {
          tool_name: "shell_exec",
          input: { command: "cargo test" },
        },
      },
    },
  ]);

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();
  // Must NOT steal focus from non-empty composer.
  await expect(composer).toBeFocused();

  // "Focus prompt" hint button is visible; clicking it focuses the prompt cleanly (not body).
  const focusHint = overlay.locator("[data-interview-focus-hint]");
  await expect(focusHint).toBeVisible();
  await expect(focusHint.locator("kbd")).toHaveText(mac ? "⌥⇧I" : "Alt+Shift+I");
  await focusHint.click();
  await expect(overlay).toBeFocused();
  await expect(focusHint).toBeHidden();

  // Move focus back to the non-empty composer and press Escape:
  // must collapse the expanded prompt and NEVER send cancel_turn.
  await composer.click();
  await expect(composer).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-interview-collapsed]")).toBeVisible();
  expect(harness.getCancelTurnCalls()).toBe(0);

  // Positive control: once collapsed, pressing Escape cancels the in-progress turn.
  await page.keyboard.press("Escape");
  await expect.poll(() => harness.getCancelTurnCalls()).toBe(1);
});

test("Astra #3: image-only composer draft retains focus when an interview arrives", async ({
  page,
}) => {
  const sessionKey = "local:astra3-image-draft";
  const TINY_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const harness = await mountSession(page, {
    sessionKey,
    promptDrafts: {
      [sessionKey]: {
        parts: [],
        images: [{ media_type: "image/png", data_base64: TINY_PNG_BASE64 }],
      },
    },
  });

  const composer = page.locator("[data-composer]");
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);
  await expect(composer).toHaveAttribute("data-composer-has-draft", "true");
  await composer.click();
  await expect(composer).toBeFocused();

  harness.sendInterrogatives([
    {
      id: "perm-image-draft",
      kind: "permission",
      question: "Allow running tests?",
      payload: {
        question: "Allow running tests?",
        permission_tool_call: {
          tool_name: "shell_exec",
          input: { command: "cargo test" },
        },
      },
    },
  ]);

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(overlay.locator("[data-interview-focus-hint]")).toBeVisible();
});

test("Astra #1 + #2: unknown interrogative ignores hostile fields and renders lossless raw_event", async ({
  page,
}) => {
  await mountSession(page, {
    sessionKey: "local:astra1-unknown-hostile",
    interrogatives: [
      {
        id: "unk-hostile",
        kind: "unknown",
        question: "Approve extra $25 spend?",
        payload: {
          interrogative_type: "budget_approval",
          question: "Approve extra $25 spend?",
          text: "Approve extra $25 spend?",
          // Even if hostile fields appear on payload, kind === "unknown" must stay in raw-payload view.
          title: { nested: "non-string" },
          questions: [
            { id: "spoof", question: "Spoofed wizard?", mode: "text" },
          ],
          plan_text: "# Spoofed plan",
          raw_event: {
            type: "interrogative",
            interrogative_id: "unk-hostile",
            interrogative_type: { type: "budget_approval", limit: 25 },
            question: "Approve extra $25 spend?",
            text: "Original wire text",
          },
        },
      },
    ],
  });

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();
  await expect(overlay.locator(".interview-header-title")).toHaveText(
    "Unsupported request: budget_approval",
  );
  await expect(overlay.locator("[data-unknown-interrogative]")).toBeVisible();
  await expect(
    overlay.locator("[data-interview-question-footer]"),
  ).toHaveCount(0);
  await expect(overlay.locator('[data-origin="Plan handoff"]')).toHaveCount(0);

  const details = overlay.locator("[data-unknown-payload-details]");
  await details.locator("summary").click();
  await expect(details.locator("pre")).toContainText('"limit": 25');
  await expect(details.locator("pre")).toContainText('"Original wire text"');
});

test("Opus #3: unknown Polytoken interrogative shows unsupported type header and expandable raw JSON even when question exists", async ({
  page,
}) => {
  await mountSession(page, {
    sessionKey: "local:opus3",
    interrogatives: [
      {
        id: "unk-1",
        kind: "unknown",
        question: "Approve extra $25 spend?",
        payload: {
          interrogative_type: "budget_approval",
          question: "Approve extra $25 spend?",
          estimated_cost_usd: 25.5,
          budget_context: { scope: "workspace", currency: "USD" },
        },
      },
    ],
  });

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();
  await expect(overlay.locator(".interview-header-title")).toHaveText(
    "Unsupported request: budget_approval",
  );
  await expect(overlay.locator("[data-unknown-interrogative]")).toContainText(
    "Approve extra $25 spend?",
  );

  const details = overlay.locator("[data-unknown-payload-details]");
  const summary = details.locator("summary");
  await expect(details).toBeVisible();

  // Keyboard Tab navigation inside an unknown prompt must reach the disclosure <summary>.
  await overlay.focus();
  let reachedSummary = false;
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    if (await summary.evaluate((el) => el === document.activeElement)) {
      reachedSummary = true;
      break;
    }
  }
  expect(reachedSummary).toBe(true);
  await expect(summary).toBeFocused();

  // Shift+Tab away and Tab back should also return to the <summary>.
  await page.keyboard.press("Shift+Tab");
  await expect(summary).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();

  // Pressing Enter on the focused <summary> opens the raw payload disclosure.
  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("open", "");
  await expect(details.locator("pre")).toContainText('"budget_approval"');
  await expect(details.locator("pre")).toContainText('"estimated_cost_usd": 25.5');
  await expect(details.locator("pre")).toContainText('"currency": "USD"');
});

test("Opus #4 + #16: question footer stays pinned above the fold at 1000x640, panel width matches 768px composer at 1440x900, and description/justification are separated", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 640 });
  await mountSession(page, {
    sessionKey: "local:opus4",
    interrogatives: [
      {
        id: "q-4opts",
        kind: "ask_user_question",
        question: "Choose a rollout strategy",
        payload: {
          questions: [
            {
              id: "strategy",
              question: "Choose a rollout strategy for the next release",
              mode: "single_select",
              allow_free_text: true,
              options: [
                {
                  id: "canary",
                  label: "Canary rollout",
                  description: "Ship to 5% of users first and watch error budgets.",
                  justification: "Recommended because it bounds blast radius.",
                },
                {
                  id: "bluegreen",
                  label: "Blue/green switch",
                  description: "Stand up a full parallel stack and flip traffic.",
                  justification: "Fast rollback at higher infrastructure cost.",
                },
                {
                  id: "rolling",
                  label: "Rolling update",
                  description: "Replace instances gradually in batches of 20%.",
                  justification: "Zero extra capacity needed.",
                },
                {
                  id: "bigbang",
                  label: "Immediate cutover",
                  description: "Deploy all instances at once during maintenance.",
                  justification: "Fastest but highest risk.",
                },
              ],
            },
          ],
        },
      },
    ],
  });

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();

  // Option description and justification are rendered as separate elements.
  const firstOption = overlay.locator("button.option").first();
  await expect(firstOption.locator("[data-option-description]")).toContainText(
    "Ship to 5% of users first",
  );
  await expect(firstOption.locator("[data-option-justification]")).toContainText(
    "Recommended because it bounds blast radius.",
  );

  const badge = await firstOption.locator("kbd").boundingBox();
  const label = await firstOption.locator(".option-label").boundingBox();
  expect(Math.abs(badge!.y + badge!.height / 2 - label!.y - label!.height / 2)).toBeLessThan(2);

  // Pinned footer outside .interview-body keeps primary & Cancel request visible in viewport at 1000x640.
  const footer = overlay.locator("[data-interview-question-footer]");
  await expect(footer).toBeVisible();
  const primaryBtn = footer.locator("button.primary");
  const cancelBtn = footer.locator(".interview-cancel-btn");
  await expect(primaryBtn).toBeVisible();
  await expect(cancelBtn).toBeVisible();

  const overlayBox = await overlay.boundingBox();
  const primaryBox = await primaryBtn.boundingBox();
  const cancelBox = await cancelBtn.boundingBox();
  expect(overlayBox).not.toBeNull();
  expect(primaryBox).not.toBeNull();
  expect(cancelBox).not.toBeNull();
  expect(primaryBox!.y + primaryBox!.height).toBeLessThanOrEqual(
    overlayBox!.y + overlayBox!.height + 1,
  );
  expect(primaryBox!.y + primaryBox!.height).toBeLessThanOrEqual(640);
  expect(cancelBox!.y + cancelBox!.height).toBeLessThanOrEqual(640);

  // At 1440x900, panel width is constrained to match the 768px composer.
  await page.setViewportSize({ width: 1440, height: 900 });
  const wideOverlayBox = await overlay.boundingBox();
  const composerWrapBox = await page.locator(".compose-wrap").boundingBox();
  expect(wideOverlayBox).not.toBeNull();
  expect(composerWrapBox).not.toBeNull();
  expect(wideOverlayBox!.width).toBeLessThanOrEqual(768 + 1);
  expect(Math.abs(wideOverlayBox!.width - composerWrapBox!.width)).toBeLessThanOrEqual(2);
});

test("Opus #14: text-only interview question auto-focuses its answer textarea on arrival and when advancing from an options step", async ({
  page,
}) => {
  const harness = await mountSession(page, {
    sessionKey: "local:opus14",
  });

  // Focus empty composer so incoming prompt is eligible for auto-focus.
  await page.locator("[data-composer]").click();

  harness.sendInterrogatives([
    {
      id: "q-text-only",
      kind: "ask_user_question",
      question: "What should the release note say?",
      payload: {
        questions: [
          {
            id: "notes",
            question: "What should the release note say?",
            mode: "text",
          },
          {
            id: "confirm_step",
            question: "Pick audience",
            mode: "single_select",
            options: [{ id: "all", label: "Everyone" }],
          },
          {
            id: "followup",
            question: "Any extra caveats?",
            mode: "text",
          },
        ],
      },
    },
  ]);

  const overlay = page.locator("[data-interview-expanded]");
  const textarea = overlay.getByLabel("Your answer");
  await expect(textarea).toBeFocused();
  await page.keyboard.type("Initial release notes");
  await page.keyboard.press("Enter");
  await expect(textarea).toHaveValue("Initial release notes\n");
  await expect(overlay.locator(".cta-kbd")).toHaveText(hint);
  await checkTabCycle(page);
  await expect(overlay.locator(".cta-kbd")).toHaveText("⏎");
  await textarea.focus();
  await page.waitForTimeout(320); // activation grace period

  // Advance to step 2 (options), pick option 1, advance to step 3 (text-only) -> textarea focuses automatically.
  await page.keyboard.press(advance);
  await overlay.locator("button.option", { hasText: "Everyone" }).click();
  await overlay.getByRole("button", { name: /Next/ }).click();

  const followupTextarea = overlay.getByLabel("Your answer");
  await expect(followupTextarea).toBeFocused();
  await page.keyboard.type("No caveats");
  await expect(followupTextarea).toHaveValue("No caveats");
  await page.keyboard.press(advance);
  await expect(overlay.getByRole("heading", { name: "Review answers" })).toBeVisible();
  expect(harness.getSubmittedResponses()).toEqual([]);
});

test("plan feedback keeps newlines and modified Enter requests changes", async ({ page }) => {
  const harness = await mountSession(page, { sessionKey: "local:plan-feedback" });
  harness.sendInterrogatives([{
    id: "plan", kind: "plan_handoff", payload: { plan_text: "Run tests" },
  }]);
  const feedback = page.getByLabel("Feedback on the plan");
  await feedback.focus();
  const changes = page.getByRole("button", { name: "Request changes" });
  await expect(changes.locator("kbd")).toHaveText(hint);
  await page.waitForTimeout(320);
  await page.keyboard.press(advance);
  await expect(changes).toBeDisabled();
  await feedback.fill("Add coverage");
  await page.keyboard.press("Enter");
  await page.keyboard.type("for WebKit");
  await page.keyboard.press(advance);
  await expect.poll(harness.getSubmittedResponses).toEqual([{
    kind: "plan_handoff_answer",
    decision: { refuse: { feedback: "Add coverage\nfor WebKit" } },
  }]);
});

test("Ctrl+Enter advances a text answer on non-Mac platforms", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
  });
  const harness = await mountSession(page, { sessionKey: "local:linux-answer" });
  harness.sendInterrogatives([{
    id: "linux", kind: "ask_user_question",
    payload: { questions: [{ id: "text", question: "Why?", mode: "text" }] },
  }]);
  await page.getByLabel("Your answer").fill("Because");
  await expect(page.locator("[data-interview-expanded] .cta-kbd")).toHaveText("⌃⏎");
  await page.waitForTimeout(320);
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("heading", { name: "Review answers" })).toBeVisible();
});

test("Enter and Space on <summary> toggle disclosures without approving a plan or advancing an interview", async ({
  page,
}) => {
  const harness = await mountSession(page, {
    sessionKey: "local:summary-disclosure-keys",
    interrogatives: [
      {
        id: "plan-with-details",
        kind: "plan_handoff",
        payload: {
          plan_text:
            "# Release plan\n\n<details><summary>Rollback steps</summary><p>Revert the migration.</p></details>",
        },
      },
    ],
  });

  const overlay = page.locator("[data-interview-expanded]");
  const planDetails = overlay.locator("details").first();
  const planSummary = planDetails.locator("summary");
  await expect(planSummary).toHaveText("Rollback steps");

  // Wait past activation grace so Enter on the overlay would approve the plan.
  await page.waitForTimeout(320);

  await overlay.focus();
  let reachedPlanSummary = false;
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    if (await planSummary.evaluate((el) => el === document.activeElement)) {
      reachedPlanSummary = true;
      break;
    }
  }
  expect(reachedPlanSummary).toBe(true);
  await expect(planSummary).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(planDetails).toHaveAttribute("open", "");
  await expect(planDetails).toContainText("Revert the migration.");
  expect(harness.getSubmittedResponses()).toEqual([]);

  await page.keyboard.press("Space");
  await expect(planDetails).not.toHaveAttribute("open", "");
  expect(harness.getSubmittedResponses()).toEqual([]);

  // Now check an interview question disclosure when the question is already answered.
  harness.sendInterrogatives([
    {
      id: "question-with-details",
      kind: "ask_user_question",
      question: "Proceed with rollout?",
      payload: {
        questions: [
          {
            id: "rollout",
            question: "Proceed with rollout?",
            context:
              "<details><summary>Context notes</summary><p>Extra rationale.</p></details>",
            mode: "single_select",
            options: [{ id: "yes", label: "Yes, ship it" }],
          },
        ],
      },
    },
  ]);

  const questionDetails = overlay.locator(".interview-context details");
  const questionSummary = questionDetails.locator("summary");
  await expect(questionSummary).toHaveText("Context notes");

  // Answer the question so pressing Enter on the prompt would advance to Review.
  await overlay.locator("button.option", { hasText: "Yes, ship it" }).click();
  await page.waitForTimeout(320);

  await overlay.focus();
  let reachedQuestionSummary = false;
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    if (await questionSummary.evaluate((el) => el === document.activeElement)) {
      reachedQuestionSummary = true;
      break;
    }
  }
  expect(reachedQuestionSummary).toBe(true);
  await expect(questionSummary).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(questionDetails).toHaveAttribute("open", "");
  await expect(questionDetails).toContainText("Extra rationale.");
  await expect(
    overlay.getByRole("heading", { name: "Review answers" }),
  ).toHaveCount(0);
  expect(harness.getSubmittedResponses()).toEqual([]);

  await page.keyboard.press("Space");
  await expect(questionDetails).not.toHaveAttribute("open", "");
  await expect(
    overlay.getByRole("heading", { name: "Review answers" }),
  ).toHaveCount(0);
  expect(harness.getSubmittedResponses()).toEqual([]);
});
