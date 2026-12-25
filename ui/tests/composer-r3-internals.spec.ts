import { test, expect, type Page } from "@playwright/test";

function makeSessionSummary(activity: "idle" | "running" = "idle") {
  return {
    session_key: "local:r3-1",
    host_id: "local",
    remote_host_label: null,
    session_id: "r3-1",
    project_path: "/tmp/polytome",
    project_name: "polytome",
    title: "Composer R3 Internals",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: activity === "running",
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

type DeferredSearch = {
  query: string;
  resolve: (entries: Array<{ path: string; kind: string }>) => void;
  reject: (message: string) => void;
};

async function setupR3Mock(
  page: Page,
  opts?: {
    deferFileSearch?: boolean;
    sharedHistory?: string[];
    transcriptPrompts?: string[];
    runningTurn?: boolean;
    queue?: Array<{
      id: string;
      preview: string;
      queue_revision: number;
    }>;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const sentPrompts: string[] = [];
  const fileSearchQueries: string[] = [];
  const pendingSearches: DeferredSearch[] = [];

  const slashCommands = [
    { canonical: "/model", aliases: ["/m"], category: "choice", description: "Switch active model" },
    { canonical: "/mcp", aliases: [], category: "choice", description: "Session settings" },
    { canonical: "/help", aliases: ["/h"], category: "immediate", description: "Show commands" },
    { canonical: "/clear", aliases: [], category: "immediate", description: "Clear working context" },
    { canonical: "/compact", aliases: [], category: "immediate", description: "Compact context" },
    { canonical: "/title", aliases: [], category: "immediate", description: "Set session title" },
    { canonical: "/goal", aliases: [], category: "choice", description: "Set session goal" },
    { canonical: "/facet", aliases: ["/f"], category: "choice", description: "Switch facet" },
    { canonical: "/feedback", aliases: [], category: "immediate", description: "Send feedback" },
    { canonical: "/version", aliases: [], category: "immediate", description: "Show version" },
  ];

  const allFiles = [
    { path: "src/main.rs", kind: "file" },
    { path: "docs/review.md", kind: "file" },
    { path: ".env", kind: "file" },
  ];

  const transcript: Array<Record<string, unknown>> = (
    opts?.transcriptPrompts ?? []
  ).map((text, idx) => ({
    kind: "turn",
    turn_id: `t-${idx}`,
    prompt_id: `p-${idx}`,
    generation: idx + 1,
    user_prompt: { text },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Done.",
    completion: { state: "completed_collapsed", duration_ms: 500 },
  }));

  if (opts?.runningTurn) {
    transcript.push({
      kind: "turn",
      turn_id: "t-running",
      prompt_id: "prompt-running",
      generation: 99,
      user_prompt: { text: "Long running turn" },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: null,
      completion: { state: "in_progress", started_at_ms: Date.now() - 1000 },
    });
  }

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const req = msg.req ?? msg;
      const id = msg.id;
      rpcCalls.push(req);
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
          sessions: [makeSessionSummary(opts?.runningTurn ? "running" : "idle")],
          archived_recent: [],
          themes: [],
          slash_commands: slashCommands,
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
        reply({
          session_key: "local:r3-1",
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          oldest_history_token: null,
          header: {
            title: "Composer R3 Internals",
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
          queued_inputs: opts?.queue ?? [],
          queue_revision: 1,
          interrogatives: [],
          transcript,
          attached: {
            jobs: [],
            flags: [],
            artifacts: [],
            surfaces: [],
            todos: [],
            active_plan: null,
          },
        });
        return;
      }

      if (req.type === "search_session_files") {
        const q = String(req.query ?? "").toLowerCase();
        fileSearchQueries.push(q);
        const entries = q
          ? allFiles.filter((f) => f.path.toLowerCase().includes(q))
          : allFiles;
        if (opts?.deferFileSearch) {
          pendingSearches.push({
            query: q,
            resolve: (custom) => reply({ entries: custom }),
            reject: (message) =>
              ws.send(
                JSON.stringify({
                  id,
                  res: { ok: false, error: { code: "internal", message } },
                }),
              ),
          });
          return;
        }
        reply({ entries });
        return;
      }

      if (req.type === "get_prompt_history") {
        reply({ entries: opts?.sharedHistory ?? [] });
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

      reply({ applied: true });
    });
  });

  await page.goto("/?pt_token=test");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  return { composer, rpcCalls, sentPrompts, fileSearchQueries, pendingSearches };
}

test("Return on empty composer submits queued prompt immediately and Steer switches between pill and compact", async ({
  page,
}) => {
  const { composer, rpcCalls } = await setupR3Mock(page, {
    runningTurn: true,
    queue: [
      { id: "q-1", preview: "Follow up now", queue_revision: 1 },
      { id: "q-2", preview: "And one more thing", queue_revision: 2 },
    ],
  });

  await expect(page.locator(".queued-tray [data-submit-queued]")).toHaveCount(0);
  const steerPill = page.locator("[data-composer-steer]:not([data-composer-steer-compact])");
  const steerCompact = page.locator("[data-composer-steer-compact]");
  await expect(steerPill).toBeVisible();
  await expect(steerPill).toBeEnabled();
  await expect(steerPill).toHaveText("Steer");

  // Typing text switches Steer pill to compact Steer beside Queue/Send.
  await composer.click();
  await page.keyboard.type("draft");
  await expect(steerPill).toHaveCount(0);
  await expect(steerCompact).toBeVisible();

  // Clearing text brings back the Steer pill.
  await composer.fill("");
  await expect(steerPill).toBeVisible();
  await expect(steerCompact).toHaveCount(0);

  // Key repeat Enter does NOT cancel the running turn.
  await composer.dispatchEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  expect(rpcCalls.filter((r) => r.type === "cancel_turn")).toHaveLength(0);

  // Non-repeat Return on empty composer calls cancel_turn directly to submit the unified queue.
  await composer.press("Enter");
  await expect
    .poll(() => rpcCalls.filter((r) => r.type === "cancel_turn").length)
    .toBe(1);
});

test("bare / opens full slash menu without 7-item cap, ranks with fuzzyScore, and hover + Enter completes", async ({
  page,
}) => {
  const { composer } = await setupR3Mock(page);
  const rows = page.locator(".suggestions .suggestion-row");

  await composer.click();
  await page.keyboard.type("/");
  await expect(rows).toHaveCount(10);

  // Fuzzy match /mdl ranks /model first with <mark> highlights.
  await composer.fill("");
  await page.keyboard.type("/mdl");
  await expect(rows.first().locator(".suggestion-name")).toHaveText("/model");
  await expect(rows.first().locator("mark.suggestion-match").first()).toBeVisible();

  // Typing exact alias /m, hovering /mcp, and pressing Enter completes /mcp instead of running /model.
  await composer.fill("");
  await page.keyboard.type("/m");
  const mcpRow = rows.filter({ hasText: "/mcp" });
  await expect(mcpRow).toHaveCount(1);
  await mcpRow.hover();
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText("/mcp ");
});

test("stale @ file suggestions stay dimmed with inline spinner while pending, hide file badge in file_only mode, and style secret notice with icon", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupR3Mock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();
  await page.keyboard.type("@");
  await expect.poll(() => pendingSearches.length).toBe(1);

  pendingSearches[0].resolve([
    { path: "src/main.rs", kind: "file" },
    { path: ".env", kind: "file" },
  ]);
  await expect(rows).toHaveCount(2);
  // file_only mode hides redundant "file" badge.
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveCount(0);

  // Typing 'm' (@m) keeps stale file suggestions dimmed + inline spinner while next search is pending.
  await page.keyboard.type("m");
  await expect.poll(() => pendingSearches.length).toBe(2);
  await expect(listbox).toHaveAttribute("data-suggestions-stale", "true");
  await expect(page.locator("[data-suggestions-spinner]")).toBeVisible();
  await expect(rows).toHaveCount(2);

  // Stale file rows are non-selectable (aria-disabled="true") and ignored by Tab/Enter/click.
  await expect(rows.first()).toHaveAttribute("aria-disabled", "true");
  await expect(rows.first()).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("@m");
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText("@m");
  await rows.first().click({ force: true });
  await expect(composer).toHaveText("@m");

  // Resolving updates rows and clears stale state + spinner, with <mark> highlights.
  pendingSearches[1].resolve([{ path: "src/main.rs", kind: "file" }]);
  await expect(rows).toHaveCount(1);
  await expect(listbox).not.toHaveAttribute("data-suggestions-stale", "true");
  await expect(rows.first()).not.toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("[data-suggestions-spinner]")).toHaveCount(0);
  await expect(rows.first().locator("mark.suggestion-match").first()).toHaveText("m");

  // Search failure clears retained stale file rows instead of leaving them selectable.
  await page.keyboard.type("z");
  await expect.poll(() => pendingSearches.length).toBe(3);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("aria-disabled", "true");
  pendingSearches[2].reject("Search backend unavailable");
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".compose .notice")).toContainText("Search backend unavailable");

  // Completing .env shows secret notice with AlertTriangle SVG icon.
  await composer.fill("");
  await page.keyboard.type("@.env");
  await expect.poll(() => pendingSearches.length).toBe(4);
  pendingSearches[3].resolve([{ path: ".env", kind: "file" }]);
  await expect(rows).toHaveCount(1);
  await page.keyboard.press("Tab");
  const secretNotice = page.locator("[data-secret-notice]");
  await expect(secretNotice).toBeVisible();
  await expect(secretNotice).toContainText("May contain secrets");
  await expect(secretNotice.locator("svg")).toHaveCount(1);
});

test("IME compositionstart/compositionend with unchanged @ token restarts pending file search", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupR3Mock(page, {
    deferFileSearch: true,
  });
  const rows = page.locator(".suggestions .suggestion-row");

  await composer.click();
  await page.keyboard.type("@m");
  await expect.poll(() => pendingSearches.length).toBe(1);

  // Starting IME composition cancels the pending search; ending composition with @m unchanged must redispatch.
  await composer.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
  });

  await expect.poll(() => pendingSearches.length).toBe(2);
  pendingSearches[1].resolve([{ path: "src/main.rs", kind: "file" }]);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).not.toHaveAttribute("aria-disabled", "true");
});

test("Up/Down history walks merged sharedHistory + promptHistory and Ctrl+R highlights matches", async ({
  page,
}) => {
  const { composer } = await setupR3Mock(page, {
    sharedHistory: ["older shared prompt", "newer shared prompt"],
    transcriptPrompts: ["current session prompt"],
  });

  await composer.click();
  // Wait briefly for initial get_prompt_history to resolve.
  await page.waitForTimeout(80);

  await page.keyboard.press("ArrowUp");
  await expect(composer).toHaveText("current session prompt");
  await page.keyboard.press("ArrowUp");
  await expect(composer).toHaveText("newer shared prompt");
  await page.keyboard.press("ArrowUp");
  await expect(composer).toHaveText("older shared prompt");
  await page.keyboard.press("ArrowDown");
  await expect(composer).toHaveText("newer shared prompt");
  await page.keyboard.press("ArrowDown");
  await expect(composer).toHaveText("current session prompt");
  await page.keyboard.press("ArrowDown");
  await expect(composer).toHaveText("");

  // Ctrl+R highlights query with <mark> in preview.
  await composer.press("Control+KeyR");
  const searchInput = page.locator("[data-prompt-history-input]");
  await expect(searchInput).toBeVisible();
  await searchInput.fill("shared");
  const mark = page.locator("[data-prompt-history-preview] mark.prompt-history-match");
  await expect(mark.first()).toHaveText("shared");
});

test("pasteUndoStack Cmd+Z does not wipe subsequent user edits, Unfold expands paste chip, short fenced paste creates editable code block, and pasted non-image file shows notice", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupR3Mock(page);
  const longText = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n");

  const pastePlain = async (text: string) => {
    await composer.evaluate((el, value) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", value);
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, text);
  };

  await composer.click();
  await pastePlain(longText);
  await expect(page.locator("[data-paste-chip]")).toHaveCount(1);

  // Immediate Cmd+Z undoes the paste.
  await page.keyboard.press("Meta+KeyZ");
  await expect(page.locator("[data-paste-chip]")).toHaveCount(0);

  // Paste again, then type user text -> Cmd+Z must NOT pop pasteUndoStack and wipe typed text.
  await pastePlain(longText);
  await expect(page.locator("[data-paste-chip]")).toHaveCount(1);
  await page.keyboard.type(" keep-this-edit");
  await page.keyboard.press("Meta+KeyZ");
  // Paste chip must still be present (not wiped back to empty pre-paste snapshot).
  await expect(page.locator("[data-paste-chip]")).toHaveCount(1);

  // Clicking Unfold replaces the paste chip with inline text.
  await page.locator("[data-paste-unfold]").click();
  await expect(page.locator("[data-paste-chip]")).toHaveCount(0);
  await expect(composer).toContainText("line 1");
  await expect(composer).toContainText("line 16");

  // Short paste with fenced code block creates an inline code block with editable language input.
  await composer.fill("");
  await pastePlain("```rust\nfn hi() {}\n```");
  const codeBlock = composer.locator("[data-composer-code-block]");
  const langInput = codeBlock.locator("[data-composer-code-lang]");
  await expect(codeBlock).toBeVisible();
  await expect(langInput).toHaveValue("rust");
  await langInput.fill("rs");
  await langInput.press("Control+Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("```rs\nfn hi() {}\n```");

  // Pasting an unrelated external file whose basename matches a project file must NOT rewrite to @src/main.rs.
  await composer.fill("");
  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(["fn external_only() {}"], "main.rs", { type: "text/plain" }));
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(composer).toContainText("fn external_only()");
  await expect(composer).not.toContainText("@src/main.rs");

  // Pasting an unsupported non-image file from Finder surfaces the notice.
  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([80, 75, 3, 4])], "archive.zip", { type: "application/zip" }));
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(page.locator(".compose .notice")).toContainText(
    "Unsupported pasted file: archive.zip",
  );
});

test("WKWebView IME Enter grace window prevents accidental submit and defers autocomplete RPCs while composing", async ({
  page,
}) => {
  const { composer, sentPrompts, fileSearchQueries } = await setupR3Mock(page);

  await composer.click();
  // Start IME composition and type @main -> autocomplete RPC must be deferred while composing.
  await composer.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.textContent = "@main";
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  });
  await page.waitForTimeout(80);
  expect(fileSearchQueries).toHaveLength(0);

  // End composition with finalized non-@ text and immediately dispatch Enter (WKWebView post-compositionend quirk).
  await composer.evaluate((el) => {
    el.textContent = "日本語テスト";
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本語テスト" }));
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.waitForTimeout(30);
  expect(sentPrompts).toHaveLength(0);

  // Wait past the 50ms grace window -> real Enter submits normally.
  await page.waitForTimeout(60);
  await composer.press("Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0]).toBe("日本語テスト");
});
