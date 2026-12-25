import { expect, test, type Page } from "@playwright/test";

type McpServer = {
  name: string;
  transport?: string;
  state: string;
  enabled: boolean;
  tool_count?: number;
  oauth_required?: boolean;
};

type MockSessionSpec = {
  key: string;
  id: string;
  title: string;
  hostId?: string;
  remoteHostLabel?: string | null;
  harnessType?: string | null;
  mcpServers?: McpServer[];
};

async function setupTopbarMock(page: Page, specs: MockSessionSpec[]) {
  let sendEvent: ((ev: Record<string, unknown>) => void) | null = null;
  const mcpByKey = new Map<string, McpServer[]>(
    specs.map((s) => [s.key, s.mcpServers ?? []]),
  );
  let catalogRev = 1;

  const makeHeader = (s: MockSessionSpec) => ({
    title: s.title,
    title_is_manual: false,
    starred: false,
    cwd: "/repo/polytome",
    project_cwd: "/repo/polytome",
    source_control: "jj",
    active_facet: "execute",
    active_model: "anthropic/claude-sonnet-4-5",
    reasoning_effort: "high",
    model_options: {},
    permission_monitor: "standard",
    context_usage: null,
    current_goal: null,
    notification_autodrain: false,
    notification_autodrain_known: true,
    systemic_failure: null,
    reload_status: null,
    ...(s.harnessType !== undefined ? { harness_type: s.harnessType } : {}),
  });

  const makeCatalog = (key: string) => ({
    catalog_revision: `rev-${catalogRev}`,
    context_clear_disabled: false,
    facets: [{ name: "execute", description: "Implement changes" }],
    models: [
      {
        locator: "anthropic/claude-sonnet-4-5",
        provider: "anthropic",
        reasoning_efforts: ["low", "high"],
      },
    ],
    model_groups: [],
    skills: [],
    subagents: [],
    mcp_servers: mcpByKey.get(key) ?? [],
    plugins: [],
  });

  const makeView = (s: MockSessionSpec) => ({
    session_key: s.key,
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: makeHeader(s),
    catalog: makeCatalog(s.key),
    fyi_updates: [],
    queued_inputs: [],
    interrogatives: [],
    transcript: [],
    attached: {
      jobs: [],
      services: [],
      flags: [],
      artifacts: [],
      surfaces: [],
      todos: [],
      active_plan: null,
      context_files: [],
      effective_tools: [],
      unknown_wire: [],
    },
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    sendEvent = (ev) => {
      ws.send(JSON.stringify({ event: ev }));
    };
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      switch (req.type) {
        case "get_bootstrap":
          return reply({
            protocol_version: "1",
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
              ...Array.from(
                new Map(
                  specs
                    .filter((s) => s.hostId && s.hostId !== "local")
                    .map((s) => [
                      s.hostId!,
                      {
                        host_id: s.hostId!,
                        label:
                          s.remoteHostLabel ?? s.hostId!.replace(/^ssh:/, ""),
                        is_local: false,
                        connection_state: "connected",
                      },
                    ]),
                ).values(),
              ),
            ],
            sessions: specs.map((s) => ({
              session_key: s.key,
              host_id: s.hostId ?? "local",
              remote_host_label: s.remoteHostLabel ?? null,
              session_id: s.id,
              project_path: "/repo/polytome",
              project_name: "polytome",
              title: s.title,
              starred: false,
              started_at: "2026-12-24T10:00:00Z",
              ...(s.harnessType !== undefined
                ? { harness_type: s.harnessType }
                : {}),
              lifecycle: "live",
              activity: {
                turn_in_flight: false,
                active_job_count: 0,
                active_service_count: 0,
                waiting_interrogative: null,
                unread_completion: false,
                unread_error: false,
                discreet_error: null,
              },
              warm_cache: { state: "unknown_or_cold" },
              archive_risk: {
                requires_double_confirm: false,
                at_risk_items: [],
              },
            })),
            archived_recent: [],
            themes: [],
            slash_commands: [],
            tui_actions: [],
            tools: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          });
        case "subscribe_session": {
          const spec =
            specs.find((s) => s.key === req.session_key) ?? specs[0]!;
          return reply(makeView(spec));
        }
        case "list_projects":
          return reply({ projects: [], roots: [] });
        case "list_files":
          return reply({ entries: [], truncated: false });
        case "get_diff":
          return reply({
            vcs: "jj",
            label: "@",
            files: [],
            total_additions: 0,
            total_deletions: 0,
          });
        case "get_session_evidence":
          return reply({
            session_key: req.session_key,
            touched_files: [],
            revisions: [],
            vcs: "jj",
          });
        default:
          return reply({ applied: true });
      }
    });
  });

  await page.goto("/?pt_token=test");
  await expect(page.locator(".shell")).toBeVisible();

  return {
    updateMcpServers(sessionKey: string, next: McpServer[]) {
      mcpByKey.set(sessionKey, next);
      catalogRev += 1;
      sendEvent?.({
        type: "session_catalog_updated",
        session_key: sessionKey,
        catalog: makeCatalog(sessionKey),
      });
    },
  };
}

test.describe("Top-bar ••• session actions dropdown & non-Polytome harness pill", () => {
  test("compact inline Snooze row supports quick-picks, active highlight, unsnooze, and keyboard navigation", async ({
    page,
  }) => {
    await setupTopbarMock(page, [
      { key: "local:s1", id: "s1", title: "Primary Session" },
    ]);

    const titleActions = page.locator("[data-session-title-actions]");
    await titleActions.click();

    const menu = page.locator("[data-session-context-menu]");
    await expect(menu).toBeVisible();

    // Single compact inline row with 1h, Tmrw, Reply quick-picks (not 3 stacked rows).
    const snoozeRow = menu.locator("[data-ctx-snooze-row]");
    await expect(snoozeRow).toBeVisible();
    await expect(snoozeRow.locator(".context-menu-inline-label")).toHaveText("Snooze");

    const btn1h = snoozeRow.locator("[data-ctx-snooze-1h]");
    const btnTmrw = snoozeRow.locator("[data-ctx-snooze-tomorrow]");
    const btnReply = snoozeRow.locator("[data-ctx-snooze-reply]");
    await expect(btn1h).toHaveText("1h");
    await expect(btnTmrw).toHaveText("Tmrw");
    await expect(btnReply).toHaveText("Reply");
    await expect(menu.locator("[data-ctx-unsnooze]")).toHaveCount(0);

    // Click 1h -> session becomes snoozed.
    await btn1h.click();
    await expect(page.locator("[data-snoozed-section]")).toBeVisible();

    // Reopen ••• -> 1h is actively highlighted and Unsnooze is available.
    await titleActions.click();
    await expect(menu.locator("[data-ctx-snooze-1h]")).toHaveAttribute(
      "data-active",
      "true",
    );
    await expect(menu.locator("[data-ctx-snooze-tomorrow]")).not.toHaveAttribute(
      "data-active",
      "true",
    );
    await expect(menu.locator("[data-ctx-unsnooze]")).toBeVisible();

    // Keyboard navigation: focus 1h, ArrowRight -> Tmrw -> Reply, ArrowLeft -> Tmrw, Enter switches preset to Tmrw.
    await menu.locator("[data-ctx-snooze-1h]").focus();
    await page.keyboard.press("ArrowRight");
    await expect(menu.locator("[data-ctx-snooze-tomorrow]")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(menu.locator("[data-ctx-snooze-reply]")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(menu.locator("[data-ctx-snooze-tomorrow]")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);

    // Reopen ••• -> Tmrw is now active; clicking active Tmrw unsnoozes cleanly.
    await titleActions.click();
    await expect(menu.locator("[data-ctx-snooze-tomorrow]")).toHaveAttribute(
      "data-active",
      "true",
    );
    await menu.locator("[data-ctx-snooze-tomorrow]").click();
    await expect(page.locator("[data-snoozed-section]")).toHaveCount(0);
  });

  test("Session info shows compact MCP status chip (omitted at 0, healthy count, amber error count) while preserving ••• warning dot", async ({
    page,
  }) => {
    const { updateMcpServers } = await setupTopbarMock(page, [
      {
        key: "local:mcp",
        id: "mcp",
        title: "MCP Health Session",
        mcpServers: [],
      },
    ]);

    const titleActions = page.locator("[data-session-title-actions]");
    const errDot = titleActions.locator("[data-mcp-error-dot]");

    // 0 MCP servers -> chip omitted, no warning dot.
    await expect(errDot).toHaveCount(0);
    await titleActions.click();
    const sessionInfoItem = page.locator("[data-ctx-session-info]");
    await expect(sessionInfoItem.locator(".context-menu-label")).toHaveText(
      "Session info",
    );
    await expect(sessionInfoItem.locator("[data-ctx-mcp-chip]")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // 3 healthy MCP servers -> "3 MCP" neutral chip, no warning dot.
    updateMcpServers("local:mcp", [
      { name: "github", state: "connected", enabled: true, tool_count: 5 },
      { name: "linear", state: "ready", enabled: true, tool_count: 3 },
      { name: "slack", state: "running", enabled: true, tool_count: 2 },
    ]);
    await expect(errDot).toHaveCount(0);
    await titleActions.click();
    await expect(sessionInfoItem.locator(".context-menu-label")).toHaveText(
      "Session info",
    );
    const healthyChip = sessionInfoItem.locator("[data-ctx-mcp-chip]");
    await expect(healthyChip).toBeVisible();
    await expect(healthyChip).toHaveText("3 MCP");
    await expect(healthyChip).toHaveAttribute("data-tone", "ok");
    await expect(sessionInfoItem).not.toHaveAttribute("data-ctx-mcp-error", "true");
    await page.keyboard.press("Escape");

    // 1 errored MCP server -> amber "1 MCP error" chip + warning dot preserved on •••.
    updateMcpServers("local:mcp", [
      { name: "github", state: "connected", enabled: true, tool_count: 5 },
      { name: "linear", state: "failed", enabled: true, tool_count: 0 },
      { name: "slack", state: "running", enabled: true, tool_count: 2 },
    ]);
    await expect(errDot).toBeVisible();
    await expect(titleActions).toHaveAttribute("data-mcp-error", "true");
    await titleActions.click();
    await expect(sessionInfoItem.locator(".context-menu-label")).toHaveText(
      "Session info",
    );
    const errChip = sessionInfoItem.locator("[data-ctx-mcp-chip]");
    await expect(errChip).toBeVisible();
    await expect(errChip).toHaveText("1 MCP error");
    await expect(errChip).toHaveAttribute("data-tone", "warn");
    await expect(sessionInfoItem).toHaveAttribute("data-ctx-mcp-error", "true");
  });

  test("title bar omits harness pill for polytome/unset sessions and shows subtle pill with tooltip for non-Polytome harness", async ({
    page,
  }) => {
    await setupTopbarMock(page, [
      {
        key: "local:poly",
        id: "poly",
        title: "Polytome Session",
        harnessType: "polytome",
      },
      {
        key: "local:unset",
        id: "unset",
        title: "Unset Harness Session",
        harnessType: null,
      },
      {
        key: "local:tui",
        id: "tui",
        title: "TUI Session",
        harnessType: "tui",
      },
      {
        key: "local:custom",
        id: "custom",
        title: "Custom Harness Session",
        harnessType: "claude-code",
      },
    ]);

    const pill = page.locator("[data-harness-pill]");

    // Active session is polytome -> no pill.
    await expect(pill).toHaveCount(0);

    // Switch to unset harness -> no pill.
    await page.locator('aside.sidebar .session[data-session-id="local:unset"]').click();
    await expect(page.locator(".wb-bar-title")).toContainText("Unset Harness Session");
    await expect(pill).toHaveCount(0);

    // Switch to tui session -> subtle "CLI harness" pill with explanatory hover tooltip.
    await page.locator('aside.sidebar .session[data-session-id="local:tui"]').click();
    await expect(pill).toBeVisible();
    await expect(pill).toHaveAttribute("data-harness-type", "tui");
    await expect(pill).toHaveText("CLI harness");
    await pill.hover();
    const tooltip = page.locator("[data-pt-tooltip]");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/Started outside Polytome/i);
    await expect(tooltip).toContainText(/<agent-embed>/i);

    // Switch to custom harness -> "<harness> harness" pill.
    await page.locator('aside.sidebar .session[data-session-id="local:custom"]').click();
    await expect(pill).toBeVisible();
    await expect(pill).toHaveAttribute("data-harness-type", "claude-code");
    await expect(pill).toHaveText("claude-code harness");
  });

  test("long custom harness pill truncates and collapses to icon-only in narrow headers without hiding session title or remote host", async ({
    page,
  }) => {
    const longHarness = "super-long-enterprise-custom-cli-harness-runner-v2";
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupTopbarMock(page, [
      {
        key: "ssh:build-box:s1",
        id: "s1",
        title: "Investigate flaky WebSocket reconnects",
        hostId: "ssh:build-box",
        remoteHostLabel: "build-box",
        harnessType: longHarness,
      },
    ]);

    const title = page.locator(".wb-bar-title");
    const titleText = title.locator(".truncate");
    const hostIcon = title.locator(".wb-host");
    const pill = page.locator("[data-harness-pill]");
    const pillLabel = pill.locator(".wb-harness-pill-label");

    // Wide viewport: pill is width-capped and truncates its label while title and host stay fully visible.
    await expect(title).toBeVisible();
    await expect(hostIcon).toBeVisible();
    await expect(pill).toBeVisible();
    await expect(pillLabel).toBeVisible();

    const wideMetrics = await page.evaluate(() => {
      const titleRect = document
        .querySelector(".wb-bar-title .truncate")!
        .getBoundingClientRect();
      const hostRect = document
        .querySelector(".wb-bar-title .wb-host")!
        .getBoundingClientRect();
      const pillRect = document
        .querySelector("[data-harness-pill]")!
        .getBoundingClientRect();
      const labelEl = document.querySelector(".wb-harness-pill-label")!;
      return {
        titleWidth: titleRect.width,
        hostWidth: hostRect.width,
        pillWidth: pillRect.width,
        labelTruncated: labelEl.scrollWidth > labelEl.clientWidth,
      };
    });
    expect(wideMetrics.hostWidth).toBeGreaterThanOrEqual(12);
    expect(wideMetrics.titleWidth).toBeGreaterThan(100);
    expect(wideMetrics.pillWidth).toBeLessThanOrEqual(141);
    expect(wideMetrics.labelTruncated).toBe(true);

    // Narrow viewport: pill collapses to icon-only while title and remote host stay visible and readable.
    await page.setViewportSize({ width: 420, height: 800 });
    await expect(pillLabel).toBeHidden();
    await expect(pill).toBeVisible();
    await expect(hostIcon).toBeVisible();
    await expect(titleText).toBeVisible();

    const narrowMetrics = await page.evaluate(() => {
      const headRect = document
        .querySelector(".wb-bar-head")!
        .getBoundingClientRect();
      const titleRect = document
        .querySelector(".wb-bar-title .truncate")!
        .getBoundingClientRect();
      const hostRect = document
        .querySelector(".wb-bar-title .wb-host")!
        .getBoundingClientRect();
      const pillRect = document
        .querySelector("[data-harness-pill]")!
        .getBoundingClientRect();
      return {
        headWidth: headRect.width,
        titleWidth: titleRect.width,
        hostWidth: hostRect.width,
        pillWidth: pillRect.width,
      };
    });
    expect(narrowMetrics.headWidth).toBeLessThanOrEqual(280);
    expect(narrowMetrics.hostWidth).toBeGreaterThanOrEqual(12);
    expect(narrowMetrics.titleWidth).toBeGreaterThan(60);
    expect(narrowMetrics.pillWidth).toBeLessThanOrEqual(36);

    // Hovering the collapsed icon-only pill still reveals the full harness name and explanation.
    await pill.hover();
    const tooltip = page.locator("[data-pt-tooltip]");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(longHarness);
    await expect(tooltip).toContainText(/Started outside Polytome/i);
  });

  test("harness pill is keyboard-focusable via Tab, exposes accessible name, and opens tooltip on focus-visible", async ({
    page,
    browserName,
  }) => {
    await setupTopbarMock(page, [
      {
        key: "local:tui",
        id: "tui",
        title: "TUI Session",
        harnessType: "tui",
      },
    ]);

    const pillButton = page.getByRole("button", {
      name: /CLI harness\.\s*Started outside Polytome \(tui\)/i,
    });
    await expect(pillButton).toBeVisible();
    await expect(pillButton).toHaveAttribute("data-harness-pill", "");

    // Focus the preceding ••• actions button and Tab onto the harness pill.
    // On macOS WebKit, Option+Tab (Alt+Tab) moves keyboard focus across buttons.
    const titleActions = page.locator("[data-session-title-actions]");
    await titleActions.focus();
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");

    await expect(pillButton).toBeFocused();
    const isFocusVisible = await pillButton.evaluate((el) =>
      el.matches(":focus-visible"),
    );
    expect(isFocusVisible).toBe(true);

    // Shared TooltipHost opens .pt-tooltip with the full harness explanation.
    const tooltip = page.locator(".pt-tooltip[data-pt-tooltip]");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/Started outside Polytome \(tui\)/i);
    await expect(tooltip).toContainText(/<agent-embed>/i);

    // Escape dismisses the tooltip.
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // Pressing Enter while still focused reopens the explanation.
    await expect(pillButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/Started outside Polytome \(tui\)/i);

    // Escape dismisses it again, and Space reopens it.
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
    await page.keyboard.press("Space");
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/<agent-embed>/i);

    // Space again toggles it closed cleanly.
    await page.keyboard.press("Space");
    await expect(tooltip).toHaveCount(0);

    // Clicking the pill opens the explanation and keeps it visible over empty space
    // and when moving across another titled toolbar control until outside click or second click.
    await pillButton.click();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/Started outside Polytome \(tui\)/i);
    await page.mouse.move(10, 10);
    await page.waitForTimeout(250);
    await expect(tooltip).toBeVisible();

    const otherToolbarControl = page.locator("[data-toggle-drawer]");
    await expect(otherToolbarControl).toBeVisible();
    await expect(otherToolbarControl).toHaveAttribute("title", /.+/);
    await otherToolbarControl.hover();
    await page.waitForTimeout(350);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/Started outside Polytome \(tui\)/i);

    // Outside click dismisses it cleanly.
    await page.locator(".wb-bar-title").click();
    await expect(tooltip).toHaveCount(0);

    // Clicking the pill again opens it, and a second click toggles it closed.
    await pillButton.click();
    await expect(tooltip).toBeVisible();
    await pillButton.click();
    await expect(tooltip).toHaveCount(0);
  });
});
