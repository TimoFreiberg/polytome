import { test, expect, type Page } from "@playwright/test";

function makeSessionSummary() {
  return {
    session_key: "local:code-1",
    host_id: "local",
    remote_host_label: null,
    session_id: "code-1",
    project_path: "/tmp/polytome",
    project_name: "polytome",
    title: "Composer Code Block",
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
    session_key: "local:code-1",
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: {
      title: "Composer Code Block",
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
      ],
      model_groups: [],
      skills: [],
      subagents: [],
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

async function setupMock(page: Page) {
  const sentPrompts: string[] = [];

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
          slash_commands: [],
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

      if (req.type === "send_prompt") {
        sentPrompts.push(String(req.text ?? ""));
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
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
  return { composer, sentPrompts };
}

test("FR #17: ```ts + Enter opens code box, Enter inserts newline, ArrowDown + Enter sends exact fenced Markdown", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupMock(page);
  await composer.click();

  await page.keyboard.type("```ts");
  await page.keyboard.press("Enter");

  const block = composer.locator("[data-composer-code-block]");
  const lang = block.locator("[data-composer-code-lang]");
  const input = block.locator("[data-composer-code-input]");

  await expect(block).toBeVisible();
  await expect(lang).toHaveText("ts");
  await expect(input).toBeFocused();
  expect(sentPrompts).toHaveLength(0);

  await page.keyboard.type("const x = 1;");
  await page.keyboard.press("Enter");
  await page.keyboard.type("const y = 2;");

  expect(sentPrompts).toHaveLength(0);
  await expect(input).toHaveValue("const x = 1;\nconst y = 2;");

  // ArrowDown on last line exits back to [data-composer]
  await page.keyboard.press("ArrowDown");
  await expect(composer).toBeFocused();

  // Enter outside code box submits exact fenced Markdown
  await page.keyboard.press("Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("```ts\nconst x = 1;\nconst y = 2;\n```");
  await expect(block).toHaveCount(0);
});

test("FR #17: bare ``` + Space opens unlabeled code box, Tab indents, Cmd/Ctrl+Enter submits", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupMock(page);
  await composer.click();

  await page.keyboard.type("```");
  await page.keyboard.press("Space");

  const block = composer.locator("[data-composer-code-block]");
  const lang = block.locator("[data-composer-code-lang]");
  const input = block.locator("[data-composer-code-input]");

  await expect(block).toBeVisible();
  await expect(block).toHaveAttribute("data-lang", "");
  await expect(lang).toHaveText("code");
  await expect(input).toBeFocused();

  await page.keyboard.press("Tab");
  await page.keyboard.type("hello()");
  await expect(input).toHaveValue("  hello()");

  // Ctrl+Enter inside code box submits cleanly
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("```\n  hello()\n```");
});

test("FR #17: closing ``` on its own line exits code box, and Backspace on empty code box removes it", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupMock(page);
  await composer.click();

  // 1. Backspace on empty code box removes it and focuses [data-composer]
  await page.keyboard.type("```py");
  await page.keyboard.press("Enter");
  const block = composer.locator("[data-composer-code-block]");
  const input = block.locator("[data-composer-code-input]");
  await expect(block).toBeVisible();
  await expect(input).toBeFocused();

  await page.keyboard.press("Backspace");
  await expect(block).toHaveCount(0);
  await expect(composer).toBeFocused();

  // 2. Typing closing ``` on its own line + Enter exits without sending
  await page.keyboard.type("```js");
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await page.keyboard.type("let a = 1;");
  await page.keyboard.press("Enter");
  await page.keyboard.type("```");
  await page.keyboard.press("Enter");

  expect(sentPrompts).toHaveLength(0);
  await expect(composer).toBeFocused();
  await expect(input).toHaveValue("let a = 1;");

  await page.keyboard.type("done");
  await page.keyboard.press("Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("```js\nlet a = 1;\n```\ndone");
});

test("FR #17: draft persistence across reload restores visible code box losslessly", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupMock(page);
  await composer.click();

  await page.keyboard.type("Check this:");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("```ts");
  await page.keyboard.press("Enter");
  await page.keyboard.type("const x = 1;");
  await page.keyboard.press("Enter");
  await page.keyboard.type("const y = 2;");

  const block = composer.locator("[data-composer-code-block]");
  await expect(block).toBeVisible();

  await page.reload();
  const reloadedComposer = page.locator("[data-composer]");
  await expect(reloadedComposer).toBeVisible();

  const restoredBlock = reloadedComposer.locator("[data-composer-code-block]");
  const restoredLang = restoredBlock.locator("[data-composer-code-lang]");
  const restoredInput = restoredBlock.locator("[data-composer-code-input]");

  await expect(restoredBlock).toBeVisible();
  await expect(restoredLang).toHaveText("ts");
  await expect(restoredInput).toHaveValue("const x = 1;\nconst y = 2;");

  await restoredInput.focus();
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe(
    "Check this:\n```ts\nconst x = 1;\nconst y = 2;\n```",
  );
});
