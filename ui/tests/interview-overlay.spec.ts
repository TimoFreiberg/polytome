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
          dev_ui_feedback_enabled: false,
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
