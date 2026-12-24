import { test, expect, type Page } from "@playwright/test";

interface MockOptions {
  sessionKey: string;
  title: string;
  inProgress?: boolean;
  includeOverviewJob?: boolean;
  slashCommands?: Array<{
    canonical: string;
    aliases: string[];
    category: string;
    description: string;
  }>;
  promptHistory?: Array<{ text: string; timestamp_ms: number }>;
  transcript?: Array<Record<string, unknown>>;
}

async function setupMockSession(p: Page, opts: MockOptions) {
  const cancelRequests: string[] = [];

  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: opts.sessionKey,
              host_id: "local",
              remote_host_label: null,
              session_id: opts.sessionKey.replace(/^local:/, ""),
              title: opts.title,
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
          ],
          archived_recent: [],
          slash_commands: opts.slashCommands ?? [],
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
          has_older_history: false,
          header: {
            title: opts.title,
            title_is_manual: false,
            starred: false,
            cwd: "/repo/demo",
            project_cwd: "/repo/demo",
            active_facet: "execute",
            active_model: "Model",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            facets: [],
            models: [],
            model_groups: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
          transcript: opts.transcript ?? [
            {
              kind: "turn",
              turn_id: "t-1",
              generation: 1,
              prompt_id: "p-1",
              rewind_target_id: "rw-1",
              user_prompt: {
                text: "First needle prompt",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: opts.inProgress
                ? ""
                : "Second needle response in transcript.",
              completion: opts.inProgress
                ? { state: "in_progress", started_at_ms: Date.now() - 3_000 }
                : { state: "completed_collapsed", duration_ms: 500 },
              started_at_ms: Date.now() - 3_000,
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: opts.includeOverviewJob
              ? [
                  {
                    handle: "sub-run",
                    job_kind: "subagent",
                    status: "running",
                    label: "Audit helper",
                  },
                ]
              : [],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "prompt_history") {
        data = {
          entries: (opts.promptHistory ?? []).map((entry, idx) => ({
            id: `hist-${idx + 1}`,
            text: entry.text,
            timestamp_ms: entry.timestamp_ms,
            session_key: opts.sessionKey,
          })),
        };
      } else if (req.type === "cancel_turn") {
        cancelRequests.push(req.session_key);
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return { cancelRequests };
}

test("R37-1: Escape after dismissing Overview closes transcript find instead of cancelling a running turn", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  const { cancelRequests } = await setupMockSession(p, {
    sessionKey: "local:r37-overview-esc",
    title: "R37 Overview Escape",
    inProgress: true,
    includeOverviewJob: true,
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R37 Overview Escape" })).toBeVisible();

  const popover = p.locator("[data-overview-popover]");
  const trigger = p.locator("[data-overview-trigger]");
  const findBar = p.locator("[data-find-bar]");

  await expect(popover).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(p.locator("[data-composer-stop]")).toBeVisible();

  // Open transcript find while Overview is open.
  await p.keyboard.press("Meta+KeyF");
  await expect(findBar).toBeVisible();

  // Focus inside Overview and press Escape -> closes Overview, focus returns to trigger (aria-expanded="false").
  await popover.locator("[data-overview-close]").focus();
  await p.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveCSS("outline-offset", "-2px");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(findBar).toBeVisible();
  expect(cancelRequests).toEqual([]);

  // Second Escape while focus is on the closed Overview trigger -> closes transcript find, NOT cancelling the running turn.
  await p.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);
  expect(cancelRequests).toEqual([]);

  expect(pageErrors).toEqual([]);
});

test("R37-2: Escape dismisses composer reverse-history search and slash suggestions before transcript find", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockSession(p, {
    sessionKey: "local:r37-composer-esc",
    title: "R37 Composer Escape",
    slashCommands: [
      {
        canonical: "/plan",
        aliases: [],
        category: "immediate",
        description: "Create a plan",
      },
      {
        canonical: "/review",
        aliases: [],
        category: "immediate",
        description: "Review changes",
      },
    ],
    promptHistory: [
      { text: "inspect transcript escape handling", timestamp_ms: Date.now() - 10_000 },
      { text: "run webkit regression suite", timestamp_ms: Date.now() - 5_000 },
    ],
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R37 Composer Escape" })).toBeVisible();

  const findBar = p.locator("[data-find-bar]");
  const composer = p.locator("[data-composer]");
  const historySearch = p.locator("[data-prompt-history-search]");
  const suggestionsPopover = p.locator(".suggestions-popover");

  // Open transcript find first.
  await p.keyboard.press("Meta+KeyF");
  await expect(findBar).toBeVisible();

  // Focus composer and open reverse-history search (Ctrl+R).
  await composer.click();
  await p.keyboard.press("Control+r");
  await expect(historySearch).toBeVisible();
  await expect(findBar).toBeVisible();

  // Escape dismisses reverse-history search while keeping transcript find open.
  await p.keyboard.press("Escape");
  await expect(historySearch).toHaveCount(0);
  await expect(findBar).toBeVisible();

  // Type "/" in composer to open the slash suggestion picker while transcript find is still open.
  await composer.click();
  await p.keyboard.type("/");
  await expect(suggestionsPopover).toBeVisible();
  await expect(findBar).toBeVisible();

  // Escape dismisses the suggestion picker while keeping transcript find open.
  await p.keyboard.press("Escape");
  await expect(suggestionsPopover).toHaveCount(0);
  await expect(findBar).toBeVisible();

  // Next Escape (with no composer popover open) closes transcript find.
  await p.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test("R37-3: Find input Enter and Escape ignore IME composition events", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockSession(p, {
    sessionKey: "local:r37-ime-find",
    title: "R37 IME Find",
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R37 IME Find" })).toBeVisible();

  await p.keyboard.press("Meta+KeyF");
  const findBar = p.locator("[data-find-bar]");
  const findInput = p.locator("[data-find-input]");
  const findCount = p.locator("[data-find-count]");
  await expect(findBar).toBeVisible();
  await findInput.fill("needle");
  await expect(findCount).toHaveText("1 / 2");

  // Dispatch IME composing Enter/Escape (isComposing: true and keyCode: 229).
  await findInput.evaluate((input) => {
    const dispatchIme = (key: string, useKeyCode229: boolean) => {
      const ev = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: !useKeyCode229,
      });
      if (useKeyCode229) {
        Object.defineProperty(ev, "keyCode", { value: 229 });
      }
      input.dispatchEvent(ev);
    };
    dispatchIme("Enter", false);
    dispatchIme("Enter", true);
    dispatchIme("Escape", false);
    dispatchIme("Escape", true);
  });

  // Neither match index nor find bar visibility should have changed.
  await expect(findBar).toBeVisible();
  await expect(findCount).toHaveText("1 / 2");

  // Real Enter steps to match 2 / 2, and real Escape closes the find bar.
  await findInput.press("Enter");
  await expect(findCount).toHaveText("2 / 2");
  await findInput.press("Escape");
  await expect(findBar).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});

test("R37-4: Escape with both transcript find and rewind confirmation open closes only rewind confirmation", async ({
  page: p,
}) => {
  const pageErrors: string[] = [];
  p.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockSession(p, {
    sessionKey: "local:r37-rewind-esc",
    title: "R37 Rewind Escape",
  });

  await p.setViewportSize({ width: 1340, height: 870 });
  await p.goto("/?pt_token=test");
  await expect(p.locator(".session", { hasText: "R37 Rewind Escape" })).toBeVisible();

  const findBar = p.locator("[data-find-bar]");
  const rewindBtn = p.locator("button.msg-action.rewind").first();
  const rewindConfirm = p.locator("[data-rewind-confirm]");

  // Open transcript find first, then open rewind confirmation.
  await p.keyboard.press("Meta+KeyF");
  await expect(findBar).toBeVisible();
  await rewindBtn.click();
  await expect(rewindConfirm).toBeVisible();

  const buttons = rewindConfirm.getByRole("button");
  await expect(buttons.first()).toBeFocused();
  for (const key of ["Tab", "Shift+Tab"]) {
    await p.keyboard.press(key);
    await expect(buttons.last()).toBeFocused();
    await p.keyboard.press(key);
    await expect(buttons.first()).toBeFocused();
  }

  // Ctrl+Tab and Ctrl+Shift+Tab must not be intercepted by rewindConfirm's cycleTab
  // so workspace tab-cycling shortcuts still propagate cleanly.
  await p.evaluate(() => {
    const events: Array<{ ctrlKey: boolean; shiftKey: boolean; defaultPrevented: boolean }> = [];
    (window as unknown as Record<string, unknown>).__ctrlTabEvents = events;
    const listener = (ev: KeyboardEvent) => {
      if (ev.key === "Tab" && ev.ctrlKey) {
        events.push({
          ctrlKey: ev.ctrlKey,
          shiftKey: ev.shiftKey,
          defaultPrevented: ev.defaultPrevented,
        });
      }
    };
    document.addEventListener("keydown", listener);
    (window as unknown as Record<string, unknown>).__cleanupCtrlTab = () => {
      document.removeEventListener("keydown", listener);
    };
  });
  await p.keyboard.press("Control+Tab");
  await expect(buttons.first()).toBeFocused();
  await p.keyboard.press("Control+Shift+Tab");
  await expect(buttons.first()).toBeFocused();
  const ctrlTabEvents = await p.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    (w.__cleanupCtrlTab as () => void)?.();
    return w.__ctrlTabEvents;
  });
  expect(ctrlTabEvents).toEqual([
    { ctrlKey: true, shiftKey: false, defaultPrevented: false },
    { ctrlKey: true, shiftKey: true, defaultPrevented: false },
  ]);

  // IME Escape on rewind confirmation must be ignored.
  await rewindConfirm.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    el.dispatchEvent(ev);
  });
  await expect(rewindConfirm).toBeVisible();
  await expect(findBar).toBeVisible();

  // First real Escape dismisses ONLY rewind confirmation while leaving transcript find open.
  await p.keyboard.press("Escape");
  await expect(rewindConfirm).toHaveCount(0);
  await expect(findBar).toBeVisible();

  // Second Escape closes transcript find.
  await p.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});
