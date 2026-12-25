import { test, expect, type Page } from "@playwright/test";

function makeSession(
  id: string,
  title: string,
  extra: Record<string, unknown> = {},
) {
  return {
    session_key: `local:${id}`,
    host_id: "local",
    session_id: id,
    title,
    project_path: "/tmp/polytome",
    project_name: "polytome",
    lifecycle: "live",
    activity: "idle",
    active_model: "anthropic/claude-4",
    active_facet: "execute",
    updated_at: "2026-12-20T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
    ...extra,
  };
}

async function setupHarness(
  page: Page,
  opts?: {
    sessions?: Array<ReturnType<typeof makeSession>>;
    onCancel?: (finish: () => void) => void;
    onCompact?: (finish: (error?: string) => void) => void;
    initLocalStorage?: Record<string, string>;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const sessions = opts?.sessions ?? [
    makeSession("sess-1", "Primary Session"),
    makeSession("sess-2", "Snoozed Session", {
      snoozed_until: "2099-01-01T00:00:00Z",
    }),
  ];

  if (opts?.initLocalStorage) {
    const entries = opts.initLocalStorage;
    await page.addInitScript((kv) => {
      for (const [k, v] of Object.entries(kv)) {
        localStorage.setItem(k, v);
      }
    }, entries);
  }

  const headerState = {
    title: "Primary Session",
    project_cwd: "/tmp/polytome",
    cwd: "/tmp/polytome",
    active_facet: "execute",
    active_model: "anthropic/claude-4",
    reasoning_effort: "medium",
    permission_monitor: "standard",
    notification_autodrain: true,
    notification_autodrain_known: true,
    current_goal: null,
    model_options: { temperature: 0.2 },
    context_usage: { used_tokens: 78, limit_tokens: 100 },
  };

  const makeSnapshot = (sessionKey: string) => ({
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: { ...headerState },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        user_prompt: { text: "Hello" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "Hi there.",
        completion: { state: "completed_collapsed" },
      },
    ],
    attached: {
      todos: [],
      jobs: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    interrogatives: [],
    queued_inputs: [],
    queue_revision: 0,
    fyi_updates: [],
    catalog: {
      facets: [
        { name: "execute", description: "Execute changes" },
        { name: "plan", description: "Plan only" },
      ],
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      mcp_servers: [
        {
          name: "github",
          enabled: true,
          state: "connected",
          tool_count: 4,
        },
      ],
      plugins: [{ name: "sample-plugin", version: "1.0.0" }],
      slash_commands: [],
    },
    has_older_history: false,
    oldest_history_token: null,
  });

  let emit!: (event: unknown) => void;
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);
      const reply = (data: unknown) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      switch (req.type) {
        case "get_bootstrap":
          return reply({
            sessions,
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        case "subscribe_session":
          return reply(makeSnapshot(String(req.session_key)));
        case "cancel_compact":
          return opts?.onCancel?.(() => reply({ applied: true }));
        case "compact_context":
          if (!opts?.onCompact) return reply({ applied: true });
          return opts.onCompact((message) => {
            if (!message) return reply({ applied: true });
            const error = { code: "unavailable", message };
            ws.send(JSON.stringify({ id, res: { ok: false, error } }));
          });
        case "set_title":
          headerState.title = req.title ?? "";
          return reply({ applied: true });
        case "set_permission_monitor":
          headerState.permission_monitor = req.mode;
          return reply({ applied: true });
        case "create_session":
          return reply({
            session: makeSession("created-draft", "Created Draft", {
              project_path: req.project_path ?? "/tmp/polytome",
              project_name: "polytome",
            }),
          });
        case "send_prompt":
          return reply({
            client_draft_id: req.client_draft_id,
            disposition: "accepted",
          });
        case "read_vfs":
          return reply({ content: "default.yaml" });
        default:
          return reply({ applied: true });
      }
    });
  });

  await page.goto("/?live=1");
  if (sessions.length > 0) {
    await expect(
      page.locator('[data-popup-trigger="permissions"]'),
    ).toBeVisible({
      timeout: 15_000,
    });
  } else {
    await expect(
      page.getByRole("button", { name: /^New session/ }).first(),
    ).toBeVisible({
      timeout: 15_000,
    });
  }
  return { rpcCalls, emit: (event: unknown) => emit(event) };
}

test("opening Cmd+K modal dismisses open permission picker and typing Space never calls set_permission_monitor", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  await page.locator('[data-popup-trigger="permissions"]').click();
  const permPop = page.locator('[data-session-popup="permissions"]');
  await expect(permPop).toBeVisible();

  // Move keyboard highlight to Bypass so a leaked Space/Enter would invoke set_permission_monitor.
  await page.keyboard.press("ArrowDown");

  // Open command palette modal via Cmd+K.
  await page.keyboard.press("Meta+KeyK");
  const paletteDialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(paletteDialog).toBeVisible();

  // Background permission picker must be dismissed immediately on modal mount.
  await expect(permPop).toHaveCount(0);

  // Typing spaces and pressing Enter inside the modal must never trigger set_permission_monitor.
  await page.keyboard.type("hello world ");
  expect(
    rpcCalls.filter((c) => c.type === "set_permission_monitor"),
  ).toHaveLength(0);

  await page.keyboard.press("Escape");
  await expect(paletteDialog).toHaveCount(0);
});

test("Session Info tab displays plugins, model options, VFS inspector, and keeps Advanced daemon controls collapsed by default", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);

  await expect(page.locator('[data-popup-trigger="settings"]')).toHaveCount(0);

  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const infoPane = page.locator("[data-session-info-pane]");
  await expect(infoPane).toBeVisible();

  // Plugins and Advanced are collapsed by default.
  const plugins = infoPane.locator('[data-si-section="plugins"]');
  await expect(plugins).toBeVisible();
  await expect(plugins).not.toHaveAttribute("open", "");
  await plugins.locator("> summary").click();
  await expect(plugins).toContainText("sample-plugin");

  const advanced = infoPane.locator("[data-session-advanced]");
  await expect(advanced).toBeVisible();
  await expect(advanced).not.toHaveAttribute("open", "");

  // Expand Advanced: Notification autodrain, model options, and VFS inspector are present; no duplicate Permission monitor input.
  await advanced.locator("> summary").click();
  await expect(advanced.getByText("Notification autodrain")).toBeVisible();
  await expect(advanced).toContainText('"temperature": 0.2');
  await expect(advanced.getByLabel("Permission monitor")).toHaveCount(0);
  await expect(
    advanced.getByRole("button", { name: "Save monitor" }),
  ).toHaveCount(0);

  // VFS inspector triggers read_vfs RPC.
  await advanced.getByRole("button", { name: "Inspect VFS" }).click();
  await expect
    .poll(() => rpcCalls.filter((c) => c.type === "read_vfs").length)
    .toBe(1);
});

test("unbound shortcuts omit trailing () in Controls tooltips and .session-unsnooze is allowlisted in TooltipHost", async ({
  page,
}) => {
  await setupHarness(page, {
    initLocalStorage: {
      "keys.bindings.v1": JSON.stringify({
        facetMenu: [],
        modelMenu: [],
        mcpMenu: [],
      }),
    },
  });

  await expect(page.locator('[data-popup-trigger="facet"]')).toHaveAttribute(
    "title",
    "Switch facet",
  );
  await expect(page.locator('[data-popup-trigger="model"]')).toHaveAttribute(
    "title",
    "Switch model & effort",
  );
  await expect(page.locator('[data-popup-trigger="settings"]')).toHaveCount(0);

  // Snooze the second session via context menu, then hover .session-unsnooze to verify custom TooltipHost allowlist.
  await page
    .locator('[data-session-id="local:sess-2"]')
    .click({ button: "right" });
  await page.locator("[data-ctx-snooze-1h]").click();
  const snoozedRow = page.locator(
    '[data-snoozed-section] [data-session-id="local:sess-2"]',
  );
  await expect(snoozedRow).toBeVisible();
  await snoozedRow.hover();
  const unsnoozeBtn = snoozedRow.locator(".session-unsnooze");
  await expect(unsnoozeBtn).toBeVisible();
  await unsnoozeBtn.hover();
  const customTooltip = page.locator("[data-pt-tooltip]");
  await expect(customTooltip).toBeVisible({ timeout: 2_000 });
  await expect(customTooltip).toContainText(/unsnooze/i);
});

test("draft popups inherit project settings without guessing, expose accessible facet warning/descriptions, and send explicit selections on launch", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);
  await page.getByRole("button", { name: "New session in polytome" }).click();
  const facet = page.getByRole("button", {
    name: "Facet: inherits project settings",
  });
  const model = page.getByRole("button", {
    name: "Model: inherits project settings",
  });
  const context = page.getByRole("button", { name: "Context & compaction" });
  await expect(facet).toHaveText("Facet");
  await expect(model).toContainText("Model");
  // Permission mode button is omitted in draft view; cache pill is hidden when cache state is unknown.
  await expect(page.locator('[data-popup-trigger="permissions"]')).toHaveCount(0);
  await expect(page.locator("[data-cache-status]")).toHaveCount(0);

  for (const trigger of [facet, model, context]) {
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    const id = await trigger.getAttribute("aria-controls");
    expect(id).toBeTruthy();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    const dialog = page.locator('[data-session-popup][role="dialog"]');
    await expect(dialog).toHaveId(id!);
    if (trigger === context) {
      await expect(dialog).toBeFocused();
      await expect(dialog).toHaveAccessibleDescription(
        /Send the first message/,
      );
      await expect(dialog.locator("button:enabled, input:enabled")).toHaveCount(
        0,
      );
      await expect(dialog.getByLabel("Compact instructions")).toBeDisabled();
      await expect(
        dialog.getByText("Compact", { exact: true }),
      ).toBeDisabled();
    }
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(trigger).toHaveAttribute("aria-controls", id!);
  }

  // Facet popup: no "Project default" list item, no guessed checked row, accessible warning & descriptions, keyboard-reachable "?" help.
  await facet.click();
  const facetPop = page.locator('[data-session-popup="facet"]');
  await expect(facetPop).not.toContainText("Project default");
  await expect(facetPop).not.toContainText("Resets context on next prompt");
  await expect(facetPop.locator(".pop-item")).toHaveCount(2);
  await expect(facetPop.locator(".pop-item.chosen")).toHaveCount(0);
  await expect(facetPop.locator('[data-draft-inherit-note="facet"]')).toBeVisible();
  await expect(facetPop).toHaveAttribute("aria-describedby", /.+/);
  await expect(facetPop).toHaveAccessibleDescription(
    /Sending a prompt after changing the facet resets conversation context\./,
  );

  const executeItem = facetPop.locator('[data-facet-item="execute"]');
  const planItem = facetPop.locator('[data-facet-item="plan"]');
  await expect(planItem).toHaveText("plan");
  await expect(executeItem).toHaveAttribute("aria-describedby", /.+/);
  await expect(executeItem).toHaveAccessibleDescription("Execute changes");
  await expect(planItem).toHaveAttribute("aria-describedby", /.+/);
  await expect(planItem).toHaveAccessibleDescription("Plan only");

  // "?" help button is keyboard-reachable via Tab and operable via Enter/Space without closing dialog or selecting a facet.
  const helpBtn = facetPop.locator("[data-facet-help]");
  await expect(helpBtn).toBeVisible();
  await expect(helpBtn).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Shift+Tab");
  await expect(helpBtn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(helpBtn).toHaveAttribute("aria-expanded", "true");
  await expect(facetPop.locator("[data-facet-help-text]")).toHaveClass(
    /pop-help-banner/,
  );
  await expect(facetPop).toBeVisible();
  await page.keyboard.press("Space");
  await expect(helpBtn).toHaveAttribute("aria-expanded", "false");
  await expect(facetPop).toBeVisible();

  await helpBtn.hover();
  const helpTooltip = page.locator("[data-pt-tooltip]");
  await expect(helpTooltip).toBeVisible({ timeout: 2_000 });
  await expect(helpTooltip).toContainText(
    "Sending a prompt after changing the facet resets conversation context.",
  );

  // Hovering "plan" reveals its description in a floating card without changing row height.
  const beforeBox = (await planItem.boundingBox())!;
  await planItem.hover();
  const descCard = page.locator('[data-facet-desc-card="plan"]');
  await expect(descCard).toBeVisible();
  await expect(descCard).toContainText("Plan only");
  const afterBox = (await planItem.boundingBox())!;
  expect(Math.abs(afterBox.height - beforeBox.height)).toBeLessThanOrEqual(1);

  await planItem.click();
  await expect(page.locator('[data-popup-trigger="facet"]')).toHaveText("plan");

  // Model popup: no "Project default", no guessed checked row, no "default" effort option, inline effort strip works.
  await model.click();
  const modelPop = page.locator('[data-session-popup="model"]');
  await expect(modelPop).not.toContainText("Project default");
  await expect(modelPop.locator(".model-row.chosen")).toHaveCount(0);
  await expect(modelPop.locator('[data-draft-inherit-note="model"]')).toBeVisible();
  await expect(modelPop.locator('[data-effort-option="default"]')).toHaveCount(0);
  await expect(modelPop.locator("[data-model-idx] .model-row-main")).toBeEnabled();
  await modelPop.locator('[data-effort-option="high"]').click();
  await expect(
    page.locator('[data-popup-trigger="model"]'),
  ).toHaveAccessibleName(/claude-4, high/);

  // Sending the first prompt includes the explicitly selected facet, model, and effort in create_session.
  const composer = page.locator("[data-composer]");
  await composer.click();
  await composer.fill("Launch with explicit plan and high effort");
  await composer.press("Enter");
  await expect
    .poll(() => rpcCalls.find((r) => r.type === "create_session"))
    .toBeTruthy();
  const createReq = rpcCalls.find((r) => r.type === "create_session")!;
  expect(createReq.facet).toBe("plan");
  expect(createReq.model).toBe("anthropic/claude-4");
  expect(createReq.reasoning_effort).toBe("high");

  expect(
    rpcCalls.filter((r) =>
      ["set_permission_monitor", "compact_context", "clear_context"].includes(
        String(r.type),
      ),
    ),
  ).toEqual([]);
});

test("compact preserves failed submissions and newer edits, then clears on success", async ({
  page,
}) => {
  const pending: Array<(error?: string) => void> = [];
  const { rpcCalls } = await setupHarness(page, {
    onCompact: (finish) => pending.push(finish),
  });
  const trigger = page.locator('[data-popup-trigger="context"]');
  const input = page.getByLabel("Compact instructions");
  const button = page.locator("[data-compact-btn]");
  const submit = async () => {
    await button.click();
    await button.click();
    await expect.poll(() => pending.length).toBe(1);
  };
  await trigger.click();
  await input.fill("  Keep notes  ");
  await submit();
  expect(rpcCalls.find((r) => r.type === "compact_context")?.instructions).toBe(
    "Keep notes",
  );
  pending.shift()!("Compact failed");
  await expect(
    page.locator('[data-session-popup="context"] .error'),
  ).toContainText("Compact failed");
  await expect(input).toHaveValue("  Keep notes  ");
  await submit();
  await input.fill("Newer notes");
  pending.shift()!();
  await expect(input).toHaveCount(0);
  await trigger.click();
  await expect(input).toHaveValue("Newer notes");
  await submit();
  pending.shift()!();
  await expect(input).toHaveCount(0);
  await trigger.click();
  await expect(input).toHaveValue("");
});

test("opening facet popup by shortcut in a fresh draft with an empty catalog focuses help, toggles via keyboard, and dismisses with Escape", async ({
  page,
}) => {
  await setupHarness(page, { sessions: [] });

  await page.getByRole("button", { name: /^New session/ }).first().click();
  const projectInput = page.getByLabel("Search projects or enter path");
  await expect(projectInput).toBeVisible();
  await projectInput.fill("/tmp/fresh-project");
  await projectInput.press("Enter");

  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await composer.click();
  await expect(composer).toBeFocused();

  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+Shift+KeyF`);

  const facetPop = page.locator('[data-session-popup="facet"]');
  await expect(facetPop).toBeVisible();
  await expect(facetPop.locator(".pop-item")).toHaveCount(0);
  await expect(facetPop).toContainText(
    "Start a session in this project to load available facets.",
  );

  const helpBtn = facetPop.locator("[data-facet-help]");
  await expect(helpBtn).toBeFocused();
  await expect(helpBtn).toHaveAttribute("aria-expanded", "false");

  // Toggle help banner via Enter and Space while staying in the dialog.
  await page.keyboard.press("Enter");
  await expect(helpBtn).toHaveAttribute("aria-expanded", "true");
  await expect(facetPop.locator("[data-facet-help-text]")).toHaveClass(
    /pop-help-banner/,
  );
  await expect(facetPop).toBeVisible();

  await page.keyboard.press("Space");
  await expect(helpBtn).toHaveAttribute("aria-expanded", "false");
  await expect(facetPop).toBeVisible();

  // Dismiss cleanly with Escape and return focus to composer.
  await page.keyboard.press("Escape");
  await expect(facetPop).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test("Meta/Ctrl+Shift+Enter in Goal description triggers zoom without submitting the goal", async ({
  page,
}) => {
  const { rpcCalls } = await setupHarness(page);
  const isMac = await page.evaluate(() =>
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent),
  );
  const mod = isMac ? "Meta" : "Control";
  const wb = page.locator("[data-workbench]");

  // Open right sidebar so we start in split layout.
  await page.keyboard.press(`${mod}+Shift+KeyB`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");

  // Open the Goal popup and enter a nonempty unfinished draft.
  const composer = page.locator("[data-composer]");
  await composer.fill("/goal");
  await composer.press("Enter");
  const goalPop = page.locator('[data-session-popup="goal"]');
  const goalArea = page.getByLabel("Goal description");
  await expect(goalPop).toBeVisible();
  await goalArea.fill("Unfinished goal draft");
  await expect(goalArea).toBeFocused();

  // Zoom shortcut bubbles to global zoom without submitting or inserting a newline.
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "full");
  await expect(goalPop).toBeVisible();
  await expect(goalArea).toHaveValue("Unfinished goal draft");
  expect(rpcCalls.filter((r) => r.type === "goal_control")).toHaveLength(0);

  // Pressing again restores split layout and still leaves the goal unsubmitted.
  await page.keyboard.press(`${mod}+Shift+Enter`);
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await expect(goalPop).toBeVisible();
  await expect(goalArea).toHaveValue("Unfinished goal draft");
  expect(rpcCalls.filter((r) => r.type === "goal_control")).toHaveLength(0);

  // Plain Meta/Ctrl+Enter still submits the goal.
  await goalArea.focus();
  await page.keyboard.press(`${mod}+Enter`);
  await expect
    .poll(() => rpcCalls.filter((r) => r.type === "goal_control").length)
    .toBe(1);
  expect(rpcCalls.find((r) => r.type === "goal_control")).toMatchObject({
    type: "goal_control",
    action: { kind: "set", text: "Unfinished goal draft" },
  });
});

test("context ring expands left on hover, focus and open", async ({ page }) => {
  await setupHarness(page);
  const control = page.getByRole("button", { name: "Context & compaction, 22% left" });
  const label = control.locator(".compose-bar-label");
  await expect(control).toHaveAttribute("title", "Context & compaction");
  await expect(label).toHaveCSS("opacity", "0");
  const ring = control.locator("svg");
  const before = (await ring.boundingBox())!;
  await ring.hover();
  await expect(label).toHaveCSS("opacity", "1");
  await expect(control).toHaveCSS("border-top-width", "0px");
  await expect(control).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect((await ring.boundingBox())!.x).toBeLessThan(before.x - 20);
  await label.click();
  await page.mouse.move(0, 0);
  await expect(control).toHaveAttribute("aria-expanded", "true");
  await expect(label).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");
  await control.focus();
  await expect(label).toHaveCSS("opacity", "1");
});

test("compaction marker progresses in place and guards cancel", async ({ page }) => {
  let finish!: () => void;
  const { emit, rpcCalls } = await setupHarness(page, { onCancel: (done) => { finish = done; } });
  const session_key = "local:sess-1";
  const compaction_id = "cmp-8f2abcde";
  const marker = {
    id: "compaction-a", marker_type: "compaction", label: "Compaction queued",
    compaction: { state: "queued", compaction_id },
  };
  emit({ type: "session_transcript_appended", session_key, items: [{ kind: "lifecycle_marker", ...marker }] });
  const row = page.locator(".compact-row");
  await expect(row).toContainText("runs after current turn");
  const started_at_ms = Date.now() - 7000;
  function update(state: string, label: string, extra = {}) {
    emit({
      type: "session_compaction_updated", session_key, marker_id: marker.id,
      marker: { ...marker, label, compaction: { state, compaction_id, started_at_ms, ...extra },
        detail: state === "completed" ? { summary: "Kept migration decisions." } : null },
    });
  }
  update("running", "Compacting context");
  await expect(row).toContainText("Compacting context…");
  const time = row.locator(".compact-time");
  await expect(time).toHaveText(/\d+s/);
  const initial = await time.textContent();
  await expect(time).not.toHaveText(initial!);
  update("retrying", "Compacting context", { attempt: 2, max_attempts: 3 });
  await expect(row).toContainText("retry 2/3");
  const cancel = row.getByRole("button", { name: "Cancel" });
  await cancel.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(cancel).toBeDisabled();
  await expect.poll(() => rpcCalls.filter(r => r.type === "cancel_compact")).toEqual([
    { type: "cancel_compact", session_key, compaction_id },
  ]);
  finish();
  update("cancelled", "Compaction cancelled", { elapsed_ms: 9000, reason: "Cancelled by user" });
  await expect(row).toContainText("9s");
  await row.locator("summary").click();
  await expect(row.locator("p")).toHaveText("Cancelled by user");
  await row.locator("summary").click();
  update("discarded", "Compaction discarded", { reason: "Automatic compaction already ran." });
  await row.locator("summary").click();
  await expect(row.locator("p")).toHaveText("Automatic compaction already ran.");
  await row.locator("summary").click();
  update("failed", "Compaction failed", { reason: "Provider timeout", auto_retry: true });
  await expect(row.locator("summary")).toContainText("Provider timeout");
  await row.locator("summary").click();
  await expect(row.locator(".compact-body")).toContainText("Automatic retry");
  await row.locator("summary").click();
  update("completed", "Context compacted", { elapsed_ms: 14000, before_pct: 78, after_pct: 24, preserved_files_count: 3, todos_count: 2 });
  await expect(row).toHaveCount(1);
  await expect(row.locator("summary")).toContainText("78% → 24%");
  await expect(row.locator(".compact-body")).toBeHidden();
  await row.locator("summary").click();
  await expect(row.locator("p")).toHaveText("Kept migration decisions.");
  await expect(row.locator(".compact-tags span")).toHaveText(["3 preserved files", "2 todos", "cmp-8f2a"]);
});
