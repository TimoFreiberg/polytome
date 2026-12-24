import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "Interview Overlay Test",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/interview-demo",
  project_cwd: "/tmp/interview-demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:iv",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-iv",
    project_path: "/tmp/interview-demo",
    project_name: "interview-demo",
    title: "Interview Overlay Test",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: {
        id: "req-1",
        kind: "ask_user_question",
        summary: "Choose deployment target",
      },
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

const INTERROGATIVE = {
  id: "req-1",
  kind: "ask_user_question",
  question: "Choose `deploy` **strategy**",
  payload: {
    questions: [
      {
        id: "q1",
        question: "Choose `deploy` **strategy**",
        context: [
          "### Deployment Notes",
          "",
          "Review these **important** trade-offs before picking:",
          "",
          "- Canary via `kubectl apply`",
          "- Blue/green switch with instant rollback",
          "- Extra line 1 to verify max-height clamping",
          "- Extra line 2 to verify max-height clamping",
          "- Extra line 3 to verify max-height clamping",
          "- Extra line 4 to verify max-height clamping",
          "- Extra line 5 to verify max-height clamping",
          "",
          "<script>window.__xss_interview = true;</script>",
        ].join("\n"),
        mode: "single_select",
        allow_free_text: true,
        options: [
          {
            id: "opt-canary",
            label: "Canary rollout",
            description: "Gradually shift **10%** traffic using `argo`.",
            justification: "Lowest blast radius",
          },
          {
            id: "opt-bg",
            label: "Blue/Green swap",
            description: "Switch entire pool at once.",
          },
          {
            id: "opt-rolling",
            label: "Rolling update",
            description: "Replace pods sequentially.",
          },
        ],
      },
      {
        id: "q2",
        question: "Additional rollout notes",
        context: "Share any **constraints** or maintenance windows.",
        mode: "text",
      },
    ],
  },
};

async function setupMock(
  page: Page,
  interrogative: Record<string, unknown> = INTERROGATIVE,
) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:iv",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            {
              kind: "turn",
              turn_id: "turn-iv-1",
              generation: 1,
              prompt_id: "p-iv-1",
              user_prompt: {
                text: "Prepare the release rollout",
                images_count: 0,
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "Transcript content visible above the bottom-anchored interview overlay.",
              completion: {
                state: "completed_collapsed",
                duration_ms: 180,
              },
              started_at_ms: Date.now() - 2000,
              ended_at_ms: Date.now() - 1820,
            },
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [interrogative],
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
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:iv", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

test("overlay clamps to <=80% of chat, collapses via chevron and outside click, and preserves answers", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await setupMock(page);
  await page.goto("/");

  const chat = page.locator(".chat");
  const overlay = page.locator(".interview.interview-overlay");
  const transcript = page.locator(".thread");

  await expect(overlay).toBeVisible();
  await expect(transcript).toBeVisible();
  await expect(
    transcript.getByText("Transcript content visible above"),
  ).toBeVisible();

  const chatBox = await chat.boundingBox();
  const overlayBox = await overlay.boundingBox();
  expect(chatBox).not.toBeNull();
  expect(overlayBox).not.toBeNull();

  // Overlay is anchored at bottom and <= 80% of chat height (with 1px rounding tolerance).
  expect(overlayBox!.height).toBeLessThanOrEqual(chatBox!.height * 0.8 + 1);
  expect(overlayBox!.y).toBeGreaterThan(chatBox!.y + chatBox!.height * 0.18);

  // Select an option and type draft free text before collapsing.
  const canaryBtn = overlay.locator("button.option", {
    hasText: "Canary rollout",
  });
  await canaryBtn.click();
  await expect(canaryBtn).toHaveAttribute("aria-pressed", "true");
  await overlay.getByLabel("Your answer").fill("Keep error budget tight");

  // 1) Collapse via down-arrow button.
  await overlay.locator("[data-interview-collapse]").click();
  const collapsed = page.locator("[data-interview-collapsed]");
  await expect(collapsed).toBeVisible();
  await expect(overlay).toHaveCount(0);
  await expect(collapsed).toContainText("Question waiting · 1/2 answered");

  // Expand via Expand button and confirm draft answers are intact.
  await collapsed.locator("[data-interview-expand]").click();
  await expect(overlay).toBeVisible();
  await expect(canaryBtn).toHaveAttribute("aria-pressed", "true");
  await expect(overlay.getByLabel("Your answer")).toHaveValue(
    "Keep error budget tight",
  );

  // 2) Collapse by clicking outside on the visible transcript above the overlay.
  await page.mouse.click(
    chatBox!.x + chatBox!.width / 2,
    chatBox!.y + 40,
  );
  await expect(collapsed).toBeVisible();
  await expect(overlay).toHaveCount(0);

  // Clicking the collapsed bar itself re-expands with answers preserved.
  await collapsed.click();
  await expect(overlay).toBeVisible();
  await expect(canaryBtn).toHaveAttribute("aria-pressed", "true");
  await expect(overlay.getByLabel("Your answer")).toHaveValue(
    "Keep error budget tight",
  );
});

test("renders sanitized Markdown in context, question, and option descriptions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await setupMock(page);
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();

  const ctx = overlay.locator(".interview-context");
  await expect(ctx.locator("h3")).toHaveText("Deployment Notes");
  await expect(ctx.locator("ul li")).toHaveCount(7);
  await expect(ctx.locator("code")).toHaveText("kubectl apply");
  await expect(ctx.locator("strong")).toHaveText("important");

  // DOMPurify stripped the unsafe <script> tag.
  await expect(ctx.locator("script")).toHaveCount(0);
  const xssRan = await page.evaluate(
    () => Boolean((window as unknown as { __xss_interview?: boolean }).__xss_interview),
  );
  expect(xssRan).toBe(false);

  // Inline Markdown in question heading and option description.
  await expect(overlay.locator("h2 code")).toHaveText("deploy");
  await expect(overlay.locator("h2 strong")).toHaveText("strategy");
  const canaryBtn = overlay.locator("button.option", {
    hasText: "Canary rollout",
  });
  await expect(canaryBtn.locator(".option-meta strong")).toHaveText("10%");
  await expect(canaryBtn.locator(".option-meta code")).toHaveText("argo");
});

test("selected option shows clear highlight and check indicator", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await setupMock(page);
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  const canary = overlay.locator("button.option", { hasText: "Canary rollout" });
  const blueGreen = overlay.locator("button.option", {
    hasText: "Blue/Green swap",
  });

  await expect(canary).toHaveAttribute("aria-pressed", "false");
  await expect(canary.locator(".option-indicator svg")).toHaveCount(0);

  const unselectedStyle = await canary.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, bg: cs.backgroundColor };
  });

  await canary.click();
  await expect(canary).toHaveAttribute("aria-pressed", "true");
  await expect(canary).toHaveClass(/\bchosen\b/);
  await expect(canary.locator(".option-indicator.is-selected svg")).toBeVisible();
  await expect(blueGreen.locator(".option-indicator svg")).toHaveCount(0);

  const selectedStyle = await canary.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { border: cs.borderColor, bg: cs.backgroundColor };
  });
  expect(selectedStyle.border).not.toBe(unselectedStyle.border);
  expect(selectedStyle.bg).not.toBe(unselectedStyle.bg);
});

test("free-response textarea auto-grows on multi-line input and syncs height across question switches", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await setupMock(page);
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  const textarea = overlay.getByLabel("Your answer");
  await expect(textarea).toBeVisible();

  const initialHeight = await textarea.evaluate(
    (el) => el.getBoundingClientRect().height,
  );

  const multiLine = [
    "Line 1: Verify canary metrics",
    "Line 2: Watch p99 latency and 5xx rate",
    "Line 3: Hold at 10% for 15 minutes",
    "Line 4: Promote to 50% if green",
    "Line 5: Complete rollout and tag release",
  ].join("\n");

  await textarea.fill(multiLine);

  const grownHeight = await textarea.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(grownHeight).toBeGreaterThan(initialHeight + 30);
  expect(grownHeight).toBeLessThanOrEqual(242);

  // Advance to question 2 and return to question 1; height should still reflect saved multi-line text.
  await overlay.getByRole("button", { name: "Next", exact: true }).click();
  await expect(overlay).toContainText("Question 2 of 2");
  await overlay.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(overlay).toContainText("Question 1 of 2");

  const restoredTextarea = overlay.getByLabel("Your answer");
  await expect(restoredTextarea).toHaveValue(multiLine);
  const restoredHeight = await restoredTextarea.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(restoredHeight).toBeGreaterThan(initialHeight + 30);
});

test("clicking or activating inline Markdown links opens externally without toggling options or advancing", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.addInitScript(() => {
    const opened: string[] = [];
    (window as unknown as { __openedExternalUrls: string[] }).__openedExternalUrls =
      opened;
    window.addEventListener("pt-external-url", (ev) => {
      const url = (ev as CustomEvent<{ url?: string }>).detail?.url;
      if (url) opened.push(url);
    });
    window.open = () => null;
  });

  const linkInterrogative = {
    id: "req-links",
    kind: "ask_user_question",
    question: "Pick rollout per [runbook](https://example.com/runbook)",
    payload: {
      questions: [
        {
          id: "q1",
          question: "Pick rollout per [runbook](https://example.com/runbook)",
          context: "See [architecture doc](https://example.com/arch) for details.",
          mode: "single_select",
          options: [
            {
              id: "opt-canary",
              label: "Canary rollout",
              description: "Follow [canary guide](https://example.com/canary).",
            },
            {
              id: "opt-bg",
              label: "Blue/Green swap",
              description: "Switch entire pool at once.",
            },
          ],
        },
        {
          id: "q2",
          question: "Follow-up",
          mode: "text",
        },
      ],
    },
  };

  await setupMock(page, linkInterrogative);
  await page.goto("/");
  const initialUrl = page.url();

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("Question 1 of 2");

  const canaryBtn = overlay.locator("button.option", {
    hasText: "Canary rollout",
  });
  await expect(canaryBtn).toHaveAttribute("aria-pressed", "false");

  // Clicking an inline Markdown link inside an option description opens it externally
  // without toggling the option or navigating the page.
  await canaryBtn.locator("a", { hasText: "canary guide" }).click();
  await expect(canaryBtn).toHaveAttribute("aria-pressed", "false");
  expect(page.url()).toBe(initialUrl);

  // Select an option so pressing Enter globally would advance to Question 2.
  await canaryBtn.click();
  await expect(canaryBtn).toHaveAttribute("aria-pressed", "true");

  // Activating a focused inline Markdown link in the question heading via Enter
  // opens it externally and does not advance to Question 2.
  const headingLink = overlay.locator("h2 a", { hasText: "runbook" });
  await headingLink.focus();
  await page.keyboard.press("Enter");
  await expect(overlay).toContainText("Question 1 of 2");
  expect(page.url()).toBe(initialUrl);

  // Clicking a link inside <Markdown> context also opens externally without navigating.
  await overlay
    .locator(".interview-context a", { hasText: "architecture doc" })
    .click();
  expect(page.url()).toBe(initialUrl);

  const openedUrls = await page.evaluate(
    () =>
      (window as unknown as { __openedExternalUrls: string[] })
        .__openedExternalUrls,
  );
  expect(openedUrls).toEqual([
    "https://example.com/canary",
    "https://example.com/runbook",
    "https://example.com/arch",
  ]);
});

test("clarification textarea auto-measures on re-expand with multi-line draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  const clarificationInterrogative = {
    id: "req-clarify",
    kind: "clarification",
    question: "Clarify scope",
    payload: {
      title: "Clarify scope",
      question: "Which environments should be included?",
    },
  };
  await setupMock(page, clarificationInterrogative);
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  const textarea = overlay.getByLabel("Clarification");
  await expect(textarea).toBeVisible();

  const initialHeight = await textarea.evaluate(
    (el) => el.getBoundingClientRect().height,
  );

  const multiLine = [
    "Line 1: staging-us-east",
    "Line 2: staging-eu-west",
    "Line 3: prod-canary",
    "Line 4: prod-primary",
    "Line 5: dr-standby",
  ].join("\n");
  await textarea.fill(multiLine);

  const grownHeight = await textarea.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(grownHeight).toBeGreaterThan(initialHeight + 30);

  // Collapse and re-expand; the re-mounted textarea should auto-measure without clipping.
  await overlay.locator("[data-interview-collapse]").click();
  await page.locator("[data-interview-expand]").click();
  const expandedTextarea = overlay.getByLabel("Clarification");
  await expect(expandedTextarea).toHaveValue(multiLine);
  const restoredHeight = await expandedTextarea.evaluate(
    (el) => el.getBoundingClientRect().height,
  );
  expect(restoredHeight).toBeGreaterThan(initialHeight + 30);
});

test("keyboard navigation (Esc, arrows, digit Other), Review cues, CTA kbd hints, and non-occluded SessionFooter", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await setupMock(page);
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  const footer = page.locator(".chat .foot");
  await expect(overlay).toBeVisible();
  await expect(footer).toBeVisible();

  // Overlay must not occlude SessionFooter.
  const overlayBox = await overlay.boundingBox();
  const footerBox = await footer.boundingBox();
  expect(overlayBox).not.toBeNull();
  expect(footerBox).not.toBeNull();
  expect(overlayBox!.y + overlayBox!.height).toBeLessThanOrEqual(
    footerBox!.y + 1,
  );

  // Esc hint on collapse button, ⏎ hint on primary CTA, and "Other…" framing on free-text.
  await expect(
    overlay.locator("[data-interview-collapse] .interview-esc-hint"),
  ).toHaveText("Esc");
  await expect(overlay.locator("button.primary .cta-kbd")).toHaveText("⏎");
  const otherWrap = overlay.locator(".option.option-other");
  await expect(otherWrap.locator("kbd")).toHaveText("4");
  const textarea = otherWrap.getByLabel("Your answer");
  await expect(textarea).toHaveAttribute("placeholder", "Other…");
  await expect(
    overlay.locator(".interview-cancel-btn.btn-ghost"),
  ).toHaveText("Cancel request");

  // Digit options.length + 1 (4) focuses Other without inserting "4".
  await page.waitForTimeout(320);
  await page.keyboard.press("4");
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue("");

  // ArrowUp from start of Other moves focus back to last option (Rolling update).
  await page.keyboard.press("ArrowUp");
  await expect(
    overlay.locator("button.option", { hasText: "Rolling update" }),
  ).toBeFocused();

  // ArrowDown moves focus back to Other textarea.
  await page.keyboard.press("ArrowDown");
  await expect(textarea).toBeFocused();

  // Blur textarea, then ArrowRight steps through Q2 -> Review, ArrowLeft steps back.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowRight");
  await expect(overlay).toContainText("Question 2 of 2");
  await page.keyboard.press("ArrowRight");
  await expect(overlay.locator("h2")).toHaveText("Review answers");

  // Review screen shows step numbers, Unanswered label, and Edit cue.
  const step1 = overlay.locator('[data-interview-review-step="1"]');
  const step2 = overlay.locator('[data-interview-review-step="2"]');
  await expect(step1.locator(".interview-review-step")).toHaveText("1");
  await expect(step1.locator(".interview-review-unanswered")).toHaveText(
    "Unanswered",
  );
  await expect(step1.locator(".interview-review-edit")).toHaveText("Edit");
  await expect(step2.locator(".interview-review-step")).toHaveText("2");

  await page.keyboard.press("ArrowLeft");
  await expect(overlay).toContainText("Question 2 of 2");

  // Esc minimizes the overlay.
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-interview-collapsed]")).toBeVisible();
  await expect(overlay).toHaveCount(0);
});

test("permission request formats tool call and candidate rule and maps scope labels in split popover", async ({
  page,
}) => {
  const submitted: unknown[] = [];
  const permInterrogative = {
    id: "req-perm",
    kind: "permission",
    question: "Allow running shell command?",
    payload: {
      title: "Permission required",
      question: "Allow running shell command?",
      permission_tool_call: {
        tool_use_id: "tu-1",
        tool_name: "Bash",
        input: { command: "git status --short", timeout_ms: 5000 },
      },
      permission_candidate_rule: {
        candidate_rule_raw: "Bash(git status *)",
        candidate_rule_resolved_today: "Bash(git status --short)",
        keep_targets: ["session", "project_local", "user_local"],
        default_target: "session",
        floor_context: {},
      },
    },
  };

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:iv",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [permInterrogative],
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
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:iv", entries: [] };
      } else if (req.type === "respond_interrogative") {
        submitted.push(req.response);
        data = { applied: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();

  // Structured tool call & rule cards instead of raw JSON <pre data-origin="Request details">.
  await expect(overlay.locator('[data-origin="Request details"]')).toHaveCount(0);
  await expect(overlay.locator("[data-permission-tool-call] .permission-tool-name")).toHaveText("Bash");
  await expect(overlay.locator("[data-permission-tool-call]")).toContainText("git status --short");
  await expect(overlay.locator("[data-permission-candidate-rule] .permission-rule-value")).toHaveText(
    "Bash(git status --short)",
  );

  // Split/popover selector maps wire values to human labels and submits exact wire value.
  await overlay.locator("[data-permission-scope-toggle]").click();
  const menu = page.locator("[data-permission-scope-menu]");
  await expect(menu).toBeVisible();
  await expect(menu.locator('[data-permission-scope="project_local"]')).toContainText("Project (local)");
  await expect(menu.locator('[data-permission-scope="user_local"]')).toContainText("User (local)");
  await expect(menu).not.toContainText("project_local");

  await menu.locator('[data-permission-scope="project_local"]').click();
  await expect(menu).toHaveCount(0);
  const allowBtn = overlay.locator("[data-permission-allow]");
  await expect(allowBtn).toContainText("Allow · Project (local)");
  await allowBtn.click();

  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toEqual({
    kind: "permission_answer",
    granted: true,
    persistence_target: "project_local",
  });
});

test("review submission validates all answers and jumps to first unanswered question", async ({
  page,
}) => {
  const submitted: unknown[] = [];
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:iv",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [INTERROGATIVE],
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
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:iv", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "respond_interrogative") {
        submitted.push(req.response);
        data = { applied: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("Question 1 of 2");

  // Use ArrowRight to reach Review without answering either question.
  await page.keyboard.press("ArrowRight");
  await expect(overlay).toContainText("Question 2 of 2");
  await page.keyboard.press("ArrowRight");
  await expect(overlay.locator("h2")).toHaveText("Review answers");

  // Attempting to submit from Review is blocked and jumps to Q1 with validation error + focus.
  await overlay.getByRole("button", { name: /Submit answers/ }).click();
  await expect(overlay).toContainText("Question 1 of 2");
  await expect(overlay.locator(".error")).toHaveText(
    "Answer question 1 of 2 before submitting.",
  );
  await expect(
    overlay.locator("button.option", { hasText: "Canary rollout" }),
  ).toBeFocused();
  expect(submitted).toHaveLength(0);

  // Answer Q1, skip Q2 via ArrowRight to Review, and try submitting again.
  await overlay.locator("button.option", { hasText: "Canary rollout" }).click();
  await page.keyboard.press("ArrowRight");
  await expect(overlay).toContainText("Question 2 of 2");
  await page.keyboard.press("ArrowRight");
  await expect(overlay.locator("h2")).toHaveText("Review answers");

  await overlay.getByRole("button", { name: /Submit answers/ }).click();
  await expect(overlay).toContainText("Question 2 of 2");
  await expect(overlay.locator(".error")).toHaveText(
    "Answer question 2 of 2 before submitting.",
  );
  await expect(overlay.getByLabel("Your answer")).toBeFocused();
  expect(submitted).toHaveLength(0);

  // Answer Q2, proceed to Review, and submit the complete batch.
  await overlay.getByLabel("Your answer").fill("Deploy during off-peak hours");
  await overlay.getByRole("button", { name: /Review answers/ }).click();
  await expect(overlay.locator("h2")).toHaveText("Review answers");
  await overlay.getByRole("button", { name: /Submit answers/ }).click();

  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toEqual({
    kind: "ask_user_question_answers",
    answers: [
      {
        question_id: "q1",
        selected_option_ids: ["opt-canary"],
        free_text: null,
      },
      {
        question_id: "q2",
        selected_option_ids: [],
        free_text: "Deploy during off-peak hours",
      },
    ],
  });
});

test("permission request with empty keep_targets shows Once only without scope selector", async ({
  page,
}) => {
  const submitted: unknown[] = [];
  const onceOnlyInterrogative = {
    id: "req-perm-once",
    kind: "permission",
    question: "Allow running one-off command?",
    payload: {
      title: "Permission required",
      question: "Allow running one-off command?",
      permission_candidate_rule: {
        candidate_rule_raw: "Bash(rm -rf /tmp/demo)",
        keep_targets: [],
      },
    },
  };

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:iv",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [onceOnlyInterrogative],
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
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:iv", entries: [] };
      } else if (req.type === "respond_interrogative") {
        submitted.push(req.response);
        data = { applied: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();

  const allowBtn = overlay.locator("[data-permission-allow]");
  await expect(allowBtn).toContainText("Allow");
  await expect(overlay.locator("[data-permission-scope-toggle]")).toHaveCount(0);
  await expect(page.locator("[data-permission-scope-menu]")).toHaveCount(0);

  await allowBtn.click();
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toEqual({
    kind: "permission_answer",
    granted: true,
    persistence_target: null,
  });
});

test("permission scope menu renders in shell portal unclipped on short prompts and closes on Esc or outside click", async ({
  page,
}) => {
  const shortPermInterrogative = {
    id: "req-perm-short",
    kind: "permission",
    question: "Allow tool?",
    payload: {
      title: "Permission required",
      question: "Allow tool?",
    },
  };

  await setupMock(page, shortPermInterrogative);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto("/");

  const overlay = page.locator(".interview.interview-overlay");
  await expect(overlay).toBeVisible();

  await overlay.locator("[data-permission-scope-toggle]").click();

  // Menu is portaled into .shell, outside the clipped .interview-body container.
  await expect(overlay.locator("[data-permission-scope-menu]")).toHaveCount(0);
  const menu = page.locator(".shell [data-permission-scope-menu]");
  await expect(menu).toBeVisible();

  const bodyBox = await overlay.locator(".interview-body").boundingBox();
  const menuBox = await menu.boundingBox();
  const onceOption = menu.locator('[data-permission-scope="once"]');
  const userOption = menu.locator('[data-permission-scope="user"]');
  const onceBox = await onceOption.boundingBox();
  const userBox = await userOption.boundingBox();

  expect(bodyBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  expect(onceBox).not.toBeNull();
  expect(userBox).not.toBeNull();

  // Menu extends above the short interview body without clipping and stays within viewport bounds.
  expect(menuBox!.y).toBeLessThan(bodyBox!.y);
  expect(menuBox!.y).toBeGreaterThanOrEqual(0);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(760);
  expect(onceBox!.y).toBeGreaterThanOrEqual(menuBox!.y);
  expect(userBox!.y + userBox!.height).toBeLessThanOrEqual(
    menuBox!.y + menuBox!.height + 1,
  );

  // Top scope choice is genuinely hit-testable (not clipped by .interview-body).
  const hitTop = await page.evaluate(
    ({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return Boolean(el?.closest('[data-permission-scope="once"]'));
    },
    { x: onceBox!.x + onceBox!.width / 2, y: onceBox!.y + onceBox!.height / 2 },
  );
  expect(hitTop).toBe(true);

  // Escape closes the scope menu without collapsing the interview overlay.
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(overlay).toBeVisible();

  // Reopen and close via outside click.
  await overlay.locator("[data-permission-scope-toggle]").click();
  await expect(menu).toBeVisible();
  await page.mouse.click(20, 20);
  await expect(menu).toHaveCount(0);

  // Reopen and close via scroll on the interview body.
  await overlay.locator("[data-permission-scope-toggle]").click();
  await expect(menu).toBeVisible();
  await overlay.locator(".interview-body").evaluate((el) => {
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(menu).toHaveCount(0);
});

test("Interview keyboard handler ignores events from other panes, sidebar, and external editables", async ({
  page,
}) => {
  await setupMock(page);
  await page.goto("/");

  const overlay = page.locator("[data-interview-expanded]");
  await expect(overlay).toBeVisible();

  // Digit and Escape dispatched from aside.sidebar must not select options or collapse Interview.
  const sidebarBtn = page.locator("aside.sidebar button").first();
  await expect(sidebarBtn).toBeVisible();
  await sidebarBtn.focus();
  await page.keyboard.press("1");
  await expect(overlay.locator("button.option").first()).not.toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("Escape");
  await expect(overlay).toBeVisible();

  // Escape from an editable outside Interview (e.g. Composer or external input) must not collapse Interview.
  const externalInput = await page.evaluate(() => {
    const pane = document.createElement("div");
    pane.setAttribute("data-pane", "external-test");
    const input = document.createElement("input");
    input.id = "external-pane-input";
    pane.appendChild(input);
    document.body.appendChild(pane);
    return "#external-pane-input";
  });
  await page.locator(externalInput).focus();
  await page.keyboard.press("1");
  await expect(overlay.locator("button.option").first()).not.toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.keyboard.press("Escape");
  await expect(overlay).toBeVisible();

  // Pressing Escape when focused inside Interview still collapses it.
  await overlay.locator("button.option").first().focus();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-interview-collapsed]")).toBeVisible();
});
