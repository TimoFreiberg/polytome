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
  const promptDrafts: Record<string, unknown> = {};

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
            prompt_drafts: { ...promptDrafts },
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        });
        return;
      }

      if (req.type === "put_client_store_entry") {
        if (req.namespace === "prompt_drafts" && typeof req.key === "string") {
          promptDrafts[req.key] = req.value;
        }
        reply({ saved: true });
        return;
      }

      if (req.type === "delete_client_store_entry") {
        if (req.namespace === "prompt_drafts" && typeof req.key === "string") {
          delete promptDrafts[req.key];
        }
        reply({ deleted: true });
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
  const seedPromptDraft = (draft: unknown, sessionKey = "local:code-1") => {
    promptDrafts[sessionKey] = draft;
  };
  return { composer, sentPrompts, seedPromptDraft };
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
  await expect(lang).toHaveValue("ts");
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
  await expect(lang).toHaveValue("");
  await expect(lang).toHaveAttribute("placeholder", "code");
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
  await expect(restoredLang).toHaveValue("ts");
  await expect(restoredInput).toHaveValue("const x = 1;\nconst y = 2;");

  await restoredInput.focus();
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe(
    "Check this:\n```ts\nconst x = 1;\nconst y = 2;\n```",
  );
});

test("FR #17 repair: plain prose preserves two consecutive line breaks (a\\n\\nb)", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupMock(page);
  await composer.click();

  await page.keyboard.type("a");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("b");
  await page.keyboard.press("Enter");

  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("a\n\nb");
});

test("FR #17 repair: exact round-trip of blank lines around and between restored code blocks", async ({
  page,
}) => {
  const { sentPrompts, seedPromptDraft } = await setupMock(page);

  const aroundDraft = "before\n\n```ts\nx\n```\n\nafter";
  seedPromptDraft({ parts: [aroundDraft], images: [] });

  await page.reload();
  const composer1 = page.locator("[data-composer]");
  await expect(composer1).toBeVisible();
  const input1 = composer1.locator("[data-composer-code-input]").first();
  await expect(input1).toHaveValue("x");
  await input1.focus();
  await page.keyboard.press("Control+Enter");

  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe(aroundDraft);

  const betweenDraft = "```ts\na\n```\n\n```py\nb\n```";
  seedPromptDraft({ parts: [betweenDraft], images: [] });

  await page.reload();
  const composer2 = page.locator("[data-composer]");
  await expect(composer2).toBeVisible();
  const blocks2 = composer2.locator("[data-composer-code-block]");
  await expect(blocks2).toHaveCount(2);
  await expect(blocks2.nth(0).locator("[data-composer-code-input]")).toHaveValue("a");
  await expect(blocks2.nth(1).locator("[data-composer-code-input]")).toHaveValue("b");

  await blocks2.nth(0).locator("[data-composer-code-input]").focus();
  await page.keyboard.press("Control+Enter");

  await expect.poll(() => sentPrompts.length).toBe(2);
  expect(sentPrompts[1]).toBe(betweenDraft);
});

test("FR #17 repair: fence before .chip in non-root paragraph keeps .chip after code block", async ({
  page,
}) => {
  const { sentPrompts, seedPromptDraft } = await setupMock(page);
  seedPromptDraft({
    parts: [
      "line1",
      {
        uid: "ref-1",
        sessionKey: "local:code-1",
        source: "file",
        title: "src/app.ts",
        text: "export const a = 1;",
        note: "",
        pane: "file",
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      },
    ],
    images: [],
  });

  await page.reload();
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  const chip = composer.locator(".chip").first();
  await expect(chip).toBeVisible();

  // Put the .chip inside a non-root <div> paragraph with ```ts immediately before it
  await composer.evaluate((el) => {
    const chipEl = el.querySelector(".chip");
    if (!chipEl) throw new Error("missing chip");
    const div = document.createElement("div");
    const prefix = document.createTextNode("prefix ");
    const fence = document.createTextNode("```ts");
    const tail = document.createTextNode(" tail");
    div.append(prefix, fence, chipEl, tail);
    el.append(div);
    el.focus();
    const r = document.createRange();
    r.setStart(fence, fence.data.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });

  await page.keyboard.press("Enter");

  const block = composer.locator("[data-composer-code-block]");
  const input = block.locator("[data-composer-code-input]");
  await expect(block).toBeVisible();
  await expect(input).toBeFocused();

  const chipFollowsBlock = await composer.evaluate((el) => {
    const blockEl = el.querySelector("[data-composer-code-block]");
    const chipEl = el.querySelector(".chip");
    if (!blockEl || !chipEl) return false;
    return Boolean(
      blockEl.compareDocumentPosition(chipEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
  expect(chipFollowsBlock).toBe(true);

  await page.keyboard.type("const n = 1;");
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  const codeIdx = sentPrompts[0].indexOf("```ts\nconst n = 1;\n```");
  const chipIdx = sentPrompts[0].indexOf("[src/app.ts]");
  const tailIdx = sentPrompts[0].indexOf("tail");
  expect(codeIdx).toBeGreaterThan(-1);
  expect(chipIdx).toBeGreaterThan(codeIdx);
  expect(tailIdx).toBeGreaterThan(chipIdx);
});

test("FR #17 repair: exiting code block next to non-editable sibling keeps caret editable", async ({
  page,
}) => {
  const { composer } = await setupMock(page);
  await composer.click();

  await page.keyboard.type("```ts");
  await page.keyboard.press("Enter");
  await page.keyboard.type("a");
  await page.keyboard.press("Escape");
  await page.keyboard.type("```py");
  await page.keyboard.press("Enter");
  await page.keyboard.type("b");

  // Remove any text node between the two blocks so they are direct non-editable siblings
  await composer.evaluate((el) => {
    const blocks = el.querySelectorAll("[data-composer-code-block]");
    if (blocks.length !== 2) throw new Error("expected 2 blocks");
    while (blocks[0].nextSibling && blocks[0].nextSibling !== blocks[1]) {
      blocks[0].nextSibling.remove();
    }
  });

  const firstInput = composer.locator("[data-composer-code-input]").nth(0);
  await firstInput.focus();
  await page.keyboard.press("ArrowDown");

  const anchorInsideNonEditable = await page.evaluate(() => {
    const sel = window.getSelection();
    const anchor = sel?.anchorNode;
    if (!anchor) return true;
    const elem =
      anchor.nodeType === Node.ELEMENT_NODE
        ? (anchor as HTMLElement)
        : anchor.parentElement;
    return Boolean(elem?.closest('[contenteditable="false"]'));
  });
  expect(anchorInsideNonEditable).toBe(false);

  await page.keyboard.type("between");
  await expect(composer).toContainText("between");
});

test("FR #17 repair: clicking prose below last code block preserves native caret placement", async ({
  page,
}) => {
  const { sentPrompts, seedPromptDraft } = await setupMock(page);
  seedPromptDraft({ parts: ["```ts\nx\n```\nhello world"], images: [] });

  await page.reload();
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // Click near the right end of the prose text below the code block
  const clickPoint = await composer.evaluate((el) => {
    const block = el.querySelector("[data-composer-code-block]");
    const textNode = Array.from(el.childNodes).find(
      (n) => n.nodeType === Node.TEXT_NODE && (n.textContent || "").includes("hello world"),
    );
    if (!block || !textNode) throw new Error("missing prose after block");
    const r = document.createRange();
    r.selectNodeContents(textNode);
    const rect = r.getBoundingClientRect();
    return { x: rect.right - 2, y: rect.top + rect.height / 2 };
  });

  await page.mouse.click(clickPoint.x, clickPoint.y);
  await page.keyboard.type("!");
  await page.keyboard.press("Enter");

  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("```ts\nx\n```\nhello world!");
});

test("FR #17 repair: Tab and Shift+Tab indent/outdent multi-line selection and preserve selection", async ({
  page,
}) => {
  const { composer } = await setupMock(page);
  await composer.click();

  await page.keyboard.type("```ts");
  await page.keyboard.press("Enter");
  const input = composer.locator("[data-composer-code-input]");
  await expect(input).toBeFocused();

  await input.fill("foo\nbar\nbaz");
  await input.evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(1, 6); // "oo\nba"
  });

  await page.keyboard.press("Tab");
  await expect(input).toHaveValue("  foo\n  bar\nbaz");
  let sel = await input.evaluate((el: HTMLTextAreaElement) => [
    el.selectionStart,
    el.selectionEnd,
  ]);
  expect(sel).toEqual([3, 10]);

  await page.keyboard.press("Shift+Tab");
  await expect(input).toHaveValue("foo\nbar\nbaz");
  sel = await input.evaluate((el: HTMLTextAreaElement) => [
    el.selectionStart,
    el.selectionEnd,
  ]);
  expect(sel).toEqual([1, 6]);
});
