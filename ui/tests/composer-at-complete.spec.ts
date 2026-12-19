import { test, expect, type Page } from "@playwright/test";

function makeSessionSummary() {
  return {
    session_key: "local:at-1",
    host_id: "local",
    remote_host_label: null,
    session_id: "at-1",
    project_path: "/tmp/polytome",
    project_name: "polytome",
    title: "At Reference Completion",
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
    warm_cache: { state: "unknown_or_cold" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeSnapshot() {
  return {
    session_key: "local:at-1",
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: {
      title: "At Reference Completion",
      title_is_manual: false,
      starred: false,
      cwd: "/tmp/polytome",
      project_cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: "anthropic/claude-4",
      reasoning_effort: "medium",
      model_options: {},
      permission_monitor: "standard",
      notification_autodrain: false,
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [{ name: "execute", description: "Execute changes" }],
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "openai/gpt-5.4",
          provider: "openai",
          family: "gpt-5",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "google/gemini-fast",
          provider: "google",
          family: "gemini",
          reasoning_efforts: [],
        },
      ],
      model_groups: [
        {
          name: "fast-tier",
          members: ["google/gemini-fast", "openai/gpt-5.4"],
        },
        {
          name: "review-council",
          members: ["anthropic/claude-4", "openai/gpt-5.4"],
        },
      ],
      skills: [
        {
          name: "review-brief",
          description: "Annotated walkthrough of a change",
        },
        {
          name: "quality-gate",
          description: "Review diff and repair findings",
        },
        {
          name: "fast-check",
          description: "Quick sanity checks",
        },
      ],
      subagents: [
        {
          name: "fast-explorer",
          description: "Quick codebase search delegate",
        },
        {
          name: "plan-reviewer",
          description: "Reviews implementation plans",
        },
      ],
      mcp_servers: [],
      plugins: [],
    },
    fyi_updates: [],
    queued_inputs: [],
    interrogatives: [],
    transcript: [],
    attached: {
      jobs: [],
      flags: [],
      artifacts: [],
      surfaces: [],
      todos: [],
      active_plan: null,
    },
  };
}

const ALL_FILES = [
  { path: "src/fast_path.rs", kind: "file" },
  { path: "src/main.rs", kind: "file" },
  { path: "docs/review.md", kind: "file" },
];

async function setupMock(page: Page) {
  const fileSearchQueries: string[] = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const req = msg.req ?? msg;
      const id = msg.id;
      const reply = (data: unknown = {}) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        reply({
          app_mode: "headless_dev",
          dev_ui_feedback_enabled: false,
          polytoken_binary_version: "0.10.4",
          hosts: [
            {
              host_id: "local",
              label: "Local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          sessions: [makeSessionSummary()],
          archived_recent: [],
          themes: [],
          slash_commands: [
            {
              canonical: "/model",
              aliases: ["/m"],
              category: "choice",
              description: "Switch active model",
            },
            {
              canonical: "/help",
              aliases: ["/h"],
              category: "immediate",
              description: "Show commands",
            },
          ],
          tui_actions: [],
          tools: [],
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
        reply(makeSnapshot());
        return;
      }

      if (req.type === "search_session_files") {
        const q = String(req.query ?? "").toLowerCase();
        fileSearchQueries.push(q);
        const entries = q
          ? ALL_FILES.filter((f) => f.path.toLowerCase().includes(q))
          : ALL_FILES;
        reply({ entries });
        return;
      }

      if (req.type === "get_prompt_history") {
        reply({ entries: [] });
        return;
      }

      reply({});
    });
  });

  await page.goto("/?pt_token=test");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  return { composer, fileSearchQueries };
}

test("FR #27: typed @skill:/@s:, @subagent:/@a:, @model:/@m:, @modelgroup:/@mg: completions", async ({
  page,
}) => {
  const { composer, fileSearchQueries } = await setupMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();

  // 1. @skill: and @s: preserve chosen prefix and accept via Tab and Enter
  await page.keyboard.type("Run @skill:REV");
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@skill:review-brief",
  );
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "skill",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Run @skill:review-brief ");
  await expect(listbox).toHaveCount(0);

  await page.keyboard.type("and @s:qg");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@s:quality-gate",
  );
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText(
    "Run @skill:review-brief and @s:quality-gate ",
  );

  // 2. @subagent: and @a: with ArrowDown + Enter and click
  await page.keyboard.type("via @a:");
  await expect(rows).toHaveCount(2);
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "subagent",
  );
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText(
    "Run @skill:review-brief and @s:quality-gate via @a:plan-reviewer ",
  );

  await page.keyboard.type("or @subagent:fast");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@subagent:fast-explorer",
  );
  await rows.first().click();
  await expect(composer).toHaveText(
    "Run @skill:review-brief and @s:quality-gate via @a:plan-reviewer or @subagent:fast-explorer ",
  );

  // 3. @model: and @m: fuzzy matching (case-insensitive)
  await composer.fill("");
  await page.keyboard.type("Use @m:C4");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@m:anthropic/claude-4",
  );
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "model",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Use @m:anthropic/claude-4 ");

  await page.keyboard.type("vs @model:gpt");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@model:openai/gpt-5.4",
  );
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText(
    "Use @m:anthropic/claude-4 vs @model:openai/gpt-5.4 ",
  );

  // 4. @modelgroup: and @mg:
  await page.keyboard.type("in @mg:rev");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@mg:review-council",
  );
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "group",
  );
  await expect(rows.first().locator("[data-suggestion-desc]")).toContainText(
    "anthropic/claude-4",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText(
    "Use @m:anthropic/claude-4 vs @model:openai/gpt-5.4 in @mg:review-council ",
  );

  await page.keyboard.type("or @modelgroup:fast");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@modelgroup:fast-tier",
  );
  await rows.first().click();
  await expect(composer).toHaveText(
    "Use @m:anthropic/claude-4 vs @model:openai/gpt-5.4 in @mg:review-council or @modelgroup:fast-tier ",
  );

  // Typed prefixes must not trigger unnecessary file-search RPCs
  expect(fileSearchQueries).toHaveLength(0);
});

test("FR #27: bare @<query> cross-category fuzzy matching, mid-text replacement, and existing @file / /slash", async ({
  page,
}) => {
  const { composer } = await setupMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();

  // Bare @FAST matches across all 5 categories with clear badges
  await page.keyboard.type("Check @FAST");
  await expect(listbox).toBeVisible();
  await expect
    .poll(async () => {
      const badges = await rows
        .locator("[data-suggestion-badge]")
        .allTextContents();
      return badges.sort();
    })
    .toEqual(["file", "group", "model", "skill", "subagent"]);

  // Select the model group item by click
  await rows.filter({ hasText: "@modelgroup:fast-tier" }).click();
  await expect(composer).toHaveText("Check @modelgroup:fast-tier ");
  await expect(listbox).toHaveCount(0);

  // Mid-text replacement preserves surrounding text before and after caret
  await composer.fill("Before @s:rev after");
  await composer.evaluate((el) => {
    const tn = el.firstChild as Text;
    const idx = tn.data.indexOf("@s:rev") + "@s:rev".length;
    const r = document.createRange();
    r.setStart(tn, idx);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await composer.dispatchEvent("keyup");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@s:review-brief",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Before @s:review-brief  after");

  // Existing bare @ file completion and /slash completion continue working
  await composer.fill("");
  await page.keyboard.type("@main");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "file",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("@src/main.rs ");

  await composer.fill("/mo");
  await expect(rows.first()).toContainText("/model");
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("/model ");
});
