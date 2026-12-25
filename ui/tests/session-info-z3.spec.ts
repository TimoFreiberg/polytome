import { expect, test, type Page } from "@playwright/test";

type McpServer = {
  name: string;
  transport?: string;
  state: string;
  enabled: boolean;
  tool_count?: number;
  oauth_required?: boolean;
};

async function setupSessionInfoMock(
  page: Page,
  opts?: {
    mcpServers?: McpServer[];
    effectiveTools?: string[];
    plugins?: Array<{ name: string; state?: string; detail?: unknown }>;
    lspStatus?: {
      active: unknown[];
      installed: unknown[];
      missing: unknown[];
      failure_history: unknown[];
    };
    servedModel?: string;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const sessionKey = "local:sess-z3";
  let currentMcpServers: McpServer[] = opts?.mcpServers ?? [
    {
      name: "github",
      transport: "stdio",
      state: "connected",
      enabled: true,
      tool_count: 14,
    },
  ];
  let currentTools: string[] = opts?.effectiveTools ?? [
    "read_file",
    "edit_file",
    "run_shell",
    "mcp__github__list_issues",
  ];
  const currentPlugins = opts?.plugins ?? [
    {
      name: "polytoken-git",
      state: "active",
      detail: { version: "1.2.0" },
    },
  ];
  let currentLspStatus = opts?.lspStatus ?? {
    active: [{ name: "rust-analyzer", language: "rust", status: "ready" }],
    installed: [{ name: "typescript-language-server", language: "typescript" }],
    missing: [{ name: "pyright", language: "python" }],
    failure_history: [],
  };
  let catalogRev = 1;
  let failDiagnostics = false;
  let failMcp = false;
  let deferMcpCatalog = false;
  let holdMcpControl = false;
  const heldMcpControls: Array<{
    req: Record<string, unknown>;
    resolve: (data: unknown) => void;
    reject: (message: string) => void;
  }> = [];
  let sendEvent: ((ev: Record<string, unknown>) => void) | null = null;

  const makeCatalog = () => ({
    catalog_revision: `rev-${catalogRev}`,
    context_clear_disabled: false,
    facets: [
      { name: "execute", description: "Implement changes" },
      { name: "plan", description: "Plan before editing" },
    ],
    models: [
      {
        locator: "anthropic/claude-sonnet-4-5",
        provider: "anthropic",
        reasoning_efforts: ["low", "high"],
      },
    ],
    model_groups: [],
    skills: [
      { name: "jj-resolve", description: "Resolve Jujutsu conflicts cleanly" },
      { name: "quality-gate", description: "Review local change range" },
    ],
    subagents: [
      { name: "researcher", description: "Read-only codebase survey" },
    ],
    mcp_servers: currentMcpServers,
    plugins: currentPlugins,
  });

  const makeHeader = () => ({
    title: "Slim Footer Z3",
    title_is_manual: false,
    starred: false,
    cwd: "/repo/polytome",
    project_cwd: "/repo/polytome",
    source_control: "jj",
    active_facet: "execute",
    active_model: "anthropic/claude-sonnet-4-5",
    served_model: opts?.servedModel ?? null,
    reasoning_effort: "high",
    model_options: { temperature: 0.2 },
    permission_monitor: "standard",
    context_usage: null,
    current_goal: null,
    notification_autodrain: false,
    notification_autodrain_known: true,
    systemic_failure: null,
    reload_status: null,
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    sendEvent = (ev) => {
      ws.send(JSON.stringify({ event: ev }));
    };
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      const fail = (message: string) => {
        const error = { code: "unavailable", message };
        ws.send(JSON.stringify({ id, res: { ok: false, error } }));
      };
      switch (req.type) {
        case "get_bootstrap":
          return reply({
            protocol_version: "1",
            hosts: [{ host_id: "local", label: "Local", connection_state: "connected" }],
            sessions: [
              {
                session_key: sessionKey,
                session_id: "sess-z3",
                host_id: "local",
                project_name: "polytome",
                project_path: "/repo/polytome",
                title: "Slim Footer Z3",
                lifecycle: "live",
                starred: false,
                started_at: "2026-12-24T10:00:00Z",
                activity: {
                  turn_in_flight: false,
                  waiting_interrogative: false,
                  unread_completion: false,
                },
              },
            ],
            archived_recent: [],
            slash_commands: [
              { canonical: "/mcp", aliases: [], category: "choice", description: "Session info" },
            ],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          });
        case "subscribe_session":
          return reply({
            session_key: sessionKey,
            daemon_epoch: "epoch-z3",
            header: makeHeader(),
            catalog: makeCatalog(),
            transcript: [],
            has_older_history: false,
            oldest_history_token: null,
            queued_inputs: [],
            interrogatives: [],
            fyi_updates: [],
            attached: {
              jobs: [],
              services: [],
              todos: [],
              active_plan: null,
              artifacts: [],
              surfaces: [],
            },
          });
        case "lsp_status":
          if (failDiagnostics) return fail("LSP unavailable");
          return reply(currentLspStatus);
        case "get_effective_tools":
          if (failDiagnostics) return fail("Tools unavailable");
          return reply({
            facet: "execute",
            model: "anthropic/claude-sonnet-4-5",
            plan: {
              tools: currentTools,
            },
          });
        case "mcp_control": {
          if (failMcp) return fail("Server unreachable");
          if (holdMcpControl) {
            heldMcpControls.push({ req, resolve: reply, reject: fail });
            return;
          }
          const name = String(req.server_name ?? "");
          const action = String(req.action ?? "");
          currentMcpServers = currentMcpServers.map((s) => {
            if (s.name !== name) return s;
            if (action === "disable") return { ...s, enabled: false, state: "disabled" };
            if (action === "enable") return { ...s, enabled: true, state: "connected" };
            if (action === "reconnect") return { ...s, enabled: true, state: "connected" };
            return s;
          });
          catalogRev += 1;
          if (!deferMcpCatalog) {
            sendEvent?.({
              type: "session_catalog_updated",
              session_key: sessionKey,
              catalog: makeCatalog(),
            });
          }
          const server = currentMcpServers.find((s) => s.name === name)!;
          return reply({
            server_name: name,
            state: server.state,
            enabled: server.enabled,
          });
        }
        case "read_vfs":
          return reply({ path: req.path, entries: ["default.yaml"] });
        case "session_evidence":
          return reply({ entries: [] });
        default:
          return reply({ applied: true });
      }
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator("[data-composer]")).toBeVisible({ timeout: 15_000 });

  return {
    rpcCalls,
    failRuntimeRefresh: () => {
      failDiagnostics = true;
      sendEvent?.({
        type: "session_header_updated",
        session_key: sessionKey,
        header: { ...makeHeader(), active_facet: "plan", active_model: "other" },
      });
    },
    recoverRuntimeDiagnostics: () => {
      failDiagnostics = false;
    },
    switchFacet: (active_facet: string) => {
      sendEvent?.({
        type: "session_header_updated",
        session_key: sessionKey,
        header: { ...makeHeader(), active_facet },
      });
    },
    failMcpActions: () => { failMcp = true; },
    setDeferMcpCatalog: (defer: boolean) => { deferMcpCatalog = defer; },
    setHoldMcpControl: (hold: boolean) => { holdMcpControl = hold; },
    heldMcpControls,
    pushCatalog: () => {
      sendEvent?.({
        type: "session_catalog_updated",
        session_key: sessionKey,
        catalog: makeCatalog(),
      });
    },
    updateEffectiveTools: (tools: string[]) => {
      currentTools = tools;
    },
    updateLspStatus: (next: {
      active: unknown[];
      installed: unknown[];
      missing: unknown[];
      failure_history: unknown[];
    }) => {
      currentLspStatus = next;
    },
    updateMcpServers: (servers: McpServer[]) => {
      currentMcpServers = servers;
      catalogRev += 1;
      sendEvent?.({
        type: "session_catalog_updated",
        session_key: sessionKey,
        catalog: makeCatalog(),
      });
    },
  };
}

test.describe("Slim Composer Footer + Session Info Tab (Z3)", () => {
  test("composer footer keeps only Attach, Facet/Model/Effort, Permission mode, and Send/Stop with no Session & MCP pill", async ({
    page,
  }) => {
    await setupSessionInfoMock(page);

    const compose = page.locator(".compose");
    await expect(compose.locator("[data-composer-attach]")).toBeVisible();
    await expect(compose.locator('[data-popup-trigger="facet"]')).toBeVisible();
    await expect(compose.locator('[data-popup-trigger="model"]')).toBeVisible();
    await expect(
      compose.locator('[data-popup-trigger="permissions"]'),
    ).toBeVisible();
    await expect(compose.locator("[data-composer-send]")).toBeVisible();

    // No bulky Session & MCP popover pill or leftover title/pin/MCP controls in composer footer.
    await expect(
      compose.locator('[data-popup-trigger="settings"]'),
    ).toHaveCount(0);
    await expect(page.locator("[data-settings-popover]")).toHaveCount(0);
    await expect(compose.locator(".compose-settings-pill")).toHaveCount(0);
  });

  test("Session Info tab opens from topbar menu, Right Sidebar launcher, and Cmd+K, displaying streamlined summary, MCP, collapsed Skills/LSP/Plugins, and lazy Effective Tools in Advanced", async ({
    page,
  }) => {
    const { rpcCalls } = await setupSessionInfoMock(page, {
      servedModel: "claude-sonnet-4-5-20250929",
    });

    // 1. Open from topbar ⋯ session menu
    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();

    const infoPane = page.locator("[data-session-info-pane]");
    await expect(infoPane).toBeVisible();

    // No manual header refresh button, and Injected context is omitted when empty.
    await expect(infoPane.locator(".si-refresh-btn")).toHaveCount(0);
    await expect(infoPane.locator("[data-session-info-refresh]")).toHaveCount(0);
    await expect(
      infoPane.locator('[data-si-section="injected-context"]'),
    ).toHaveCount(0);

    // Compact metadata summary grid at top with readable values next to compact copy buttons.
    const summary = infoPane.locator('[data-si-section="summary"]');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText("anthropic/claude-sonnet-4-5 (high)");
    await expect(summary).toContainText("claude-sonnet-4-5-20250929");
    await expect(summary).toContainText("execute · Standard");
    await expect(summary.locator('[data-si-value="cwd"]')).toHaveText("/repo/polytome");
    await expect(summary.locator("[data-si-source-control]")).toHaveText("jj");
    await expect(summary.locator("[data-si-source-control]")).toHaveAttribute(
      "title",
      "Source control: jj",
    );
    await expect(summary.locator('[data-si-value="session_key"]')).toHaveText("local:sess-z3");

    // Copy buttons are compact siblings (not wrapping the values or source-control pill)
    // and associate with their readable values via aria-describedby.
    const cwdCopyBtn = summary.getByRole("button", { name: "Copy working directory" });
    const sessionCopyBtn = summary.getByRole("button", { name: "Copy session key" });
    await expect(cwdCopyBtn).toBeVisible();
    await expect(sessionCopyBtn).toBeVisible();
    await expect(cwdCopyBtn.locator('[data-si-value="cwd"]')).toHaveCount(0);
    await expect(cwdCopyBtn.locator("[data-si-source-control]")).toHaveCount(0);
    await expect(sessionCopyBtn.locator('[data-si-value="session_key"]')).toHaveCount(0);
    const cwdValueId = await summary.locator('[data-si-value="cwd"]').getAttribute("id");
    const sessionValueId = await summary.locator('[data-si-value="session_key"]').getAttribute("id");
    expect(cwdValueId).toBeTruthy();
    expect(sessionValueId).toBeTruthy();
    await expect(cwdCopyBtn).toHaveAttribute("aria-describedby", cwdValueId!);
    await expect(sessionCopyBtn).toHaveAttribute("aria-describedby", sessionValueId!);

    // MCP servers visible directly below summary.
    await expect(infoPane.locator('[data-si-section="mcp"]')).toContainText("github");
    await expect(infoPane.locator('[data-si-section="mcp"]')).toContainText("14 tools");

    // Skills & Subagents, LSP, and Plugins are collapsed by default with count badges.
    const skillsSection = infoPane.locator('[data-si-section="skills"]');
    await expect(skillsSection).not.toHaveAttribute("open", "");
    await expect(skillsSection.locator("[data-si-skills-count]")).toHaveText("2 · 1");

    const lspSection = infoPane.locator('[data-si-section="lsp"]');
    await expect(lspSection).not.toHaveAttribute("open", "");
    await expect(lspSection.locator("[data-si-lsp-count]")).toHaveText("1 active");

    const pluginsSection = infoPane.locator('[data-si-section="plugins"]');
    await expect(pluginsSection).not.toHaveAttribute("open", "");
    await expect(pluginsSection.locator(".si-count")).toHaveText("1");

    // Top-level Effective Tools & Diagnostics sections are gone; get_effective_tools is NOT called on open.
    await expect(infoPane.locator('[data-si-section="tools"]')).toHaveCount(0);
    await expect(infoPane.locator('[data-si-section="diagnostics"]')).toHaveCount(0);
    expect(rpcCalls.filter((c) => c.type === "get_effective_tools")).toHaveLength(0);

    // Expand Skills & Subagents and verify compact filter input.
    await skillsSection.locator("> summary").click();
    const skillFilter = skillsSection.locator('input[aria-label="Filter skills and subagents"]');
    await expect(skillFilter).toBeVisible();
    await expect(skillsSection.locator('[data-si-skill="jj-resolve"]')).toBeVisible();
    await expect(skillsSection.locator('[data-si-subagent="researcher"]')).toBeVisible();
    await skillFilter.fill("research");
    await expect(skillsSection.locator('[data-si-skill="jj-resolve"]')).toHaveCount(0);
    await expect(skillsSection.locator('[data-si-subagent="researcher"]')).toBeVisible();
    await skillFilter.fill("");

    // Expand LSP: active server is visible directly, idle/missing tucked in nested collapsed <details>.
    await lspSection.locator("> summary").click();
    await expect(lspSection.locator('[data-si-lsp-active="rust-analyzer"]')).toBeVisible();
    const inactiveLsp = lspSection.locator("[data-si-lsp-inactive]");
    await expect(inactiveLsp).not.toHaveAttribute("open", "");
    await expect(inactiveLsp.locator("> summary")).toHaveText("Show 1 idle, 1 missing");
    await inactiveLsp.locator("> summary").click();
    await expect(inactiveLsp).toContainText("typescript-language-server");
    await expect(inactiveLsp).toContainText("pyright");

    // Expand Plugins: plugin details are visible.
    await pluginsSection.locator("> summary").click();
    await expect(pluginsSection.locator('[data-si-plugin="polytoken-git"]')).toBeVisible();

    // Expand Advanced: model options, VFS inspector, and lazy Effective tools generator live here.
    const advanced = infoPane.locator("[data-session-advanced]");
    await expect(advanced).not.toHaveAttribute("open", "");
    await advanced.locator("> summary").click();
    await expect(advanced).toContainText('"temperature": 0.2');
    await expect(advanced.locator("[data-si-vfs]")).toBeVisible();

    // MCP reconnect works from Session Info
    await infoPane.locator('[data-mcp-reconnect="github"]').click();
    await expect
      .poll(() =>
        rpcCalls.filter(
          (c) => c.type === "mcp_control" && c.action === "reconnect",
        ).length,
      )
      .toBe(1);

    // Close Session Info tab
    await page.locator('[data-tab-close="session_info"]').click();
    await expect(infoPane).toHaveCount(0);

    // 2. Open from Right Sidebar + launcher
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="session_info"]').click();
    await expect(infoPane).toBeVisible();

    // Close Session Info tab
    await page.locator('[data-tab-close="session_info"]').click();
    await expect(infoPane).toHaveCount(0);

    // 3. Open from Cmd+K command palette
    await page.keyboard.press("Meta+KeyK");
    const paletteInput = page.locator("[data-palette-input]");
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("session info");
    await paletteInput.press("Enter");
    await expect(infoPane).toBeVisible();
  });

  test("amber warning dot appears on topbar ⋯ button ONLY when an MCP server has failed/errored", async ({
    page,
  }) => {
    const { updateMcpServers } = await setupSessionInfoMock(page, {
      mcpServers: [
        {
          name: "github",
          state: "connected",
          enabled: true,
          tool_count: 14,
        },
      ],
    });

    const titleActions = page.locator("[data-session-title-actions]");
    const errDot = titleActions.locator("[data-mcp-error-dot]");

    // Normal connected state stays completely calm (no warning dot).
    await expect(titleActions).toBeVisible();
    await expect(errDot).toHaveCount(0);
    await expect(titleActions).not.toHaveAttribute("data-mcp-error", "true");

    // Disabled server with error state also stays calm (no warning dot).
    updateMcpServers([
      { name: "github", state: "error", enabled: false, tool_count: 0 },
    ]);
    await expect(errDot).toHaveCount(0);

    // Enabled server with neutral/missing "disconnected" state also stays calm.
    updateMcpServers([
      { name: "github", state: "disconnected", enabled: true, tool_count: 0 },
    ]);
    await expect(errDot).toHaveCount(0);
    await expect(titleActions).not.toHaveAttribute("data-mcp-error", "true");

    // Enabled server failing/erroring surfaces the subtle amber warning dot on topbar ⋯.
    updateMcpServers([
      { name: "github", state: "failed", enabled: true, tool_count: 0 },
    ]);
    await expect(errDot).toBeVisible();
    await expect(titleActions).toHaveAttribute("data-mcp-error", "true");

    // Opening topbar ⋯ shows Session info with MCP error cue, and opening it shows the error badge.
    await titleActions.click();
    await expect(page.locator("[data-ctx-session-info]")).toHaveAttribute(
      "data-ctx-mcp-error",
      "true",
    );
    await page.locator("[data-ctx-session-info]").click();
    await expect(page.locator("[data-si-mcp-error-badge]")).toBeVisible();

    // Reconnecting clears the error and removes the amber warning dot.
    await page.locator('[data-mcp-reconnect="github"]').click();
    await expect(errDot).toHaveCount(0);
    await expect(titleActions).not.toHaveAttribute("data-mcp-error", "true");
  });

  test("effective tools diagnostic is lazy in Advanced, copies JSON without inline blob, and resets on facet change", async ({
    page,
  }) => {
    const { rpcCalls, switchFacet } = await setupSessionInfoMock(page, {
      effectiveTools: [
        "read_file",
        "edit_file",
        "run_shell",
        "mcp__github__list_issues",
      ],
    });

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();
    const infoPane = page.locator("[data-session-info-pane]");
    await expect(infoPane).toBeVisible();

    // Opening Session Info triggers lsp_status, never get_effective_tools.
    await expect
      .poll(() => rpcCalls.filter((c) => c.type === "lsp_status").length)
      .toBe(1);
    expect(rpcCalls.filter((c) => c.type === "get_effective_tools")).toHaveLength(0);

    // Expand Advanced -> Effective tools diagnostic starts with Generate JSON.
    const advanced = infoPane.locator("[data-session-advanced]");
    await advanced.locator("> summary").click();
    const toolsDiag = advanced.locator("[data-si-effective-tools]");
    const generateBtn = toolsDiag.locator("[data-si-generate-tools]");
    await expect(generateBtn).toHaveText("Generate JSON");

    // Clicking Generate JSON calls get_effective_tools once and replaces with Copy JSON (X KB).
    await generateBtn.click();
    await expect
      .poll(() => rpcCalls.filter((c) => c.type === "get_effective_tools").length)
      .toBe(1);

    const copyBtn = toolsDiag.locator("[data-si-copy-tools]");
    await expect(copyBtn).toBeVisible();
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);
    // Raw JSON blob is NOT rendered inline.
    await expect(toolsDiag.locator("pre")).toHaveCount(0);
    await expect(toolsDiag).not.toContainText("mcp__github__list_issues");

    // Changing facet resets the generated payload back to Generate JSON without auto-refetching.
    const summary = infoPane.locator('[data-si-section="summary"]');
    switchFacet("plan");
    await expect(summary).toContainText("plan · Standard");
    await expect(toolsDiag.locator("[data-si-generate-tools]")).toBeVisible();
    await expect(copyBtn).toHaveCount(0);
    expect(rpcCalls.filter((c) => c.type === "get_effective_tools")).toHaveLength(1);

    // Switching back to the original facet must NOT resurrect the discarded payload or auto-fetch.
    switchFacet("execute");
    await expect(summary).toContainText("execute · Standard");
    await expect(toolsDiag.locator("[data-si-generate-tools]")).toBeVisible();
    await expect(toolsDiag.locator("[data-si-generate-tools]")).toHaveText("Generate JSON");
    await expect(copyBtn).toHaveCount(0);
    expect(rpcCalls.filter((c) => c.type === "get_effective_tools")).toHaveLength(1);
  });

  test("delayed effective tools clipboard copy does not mark a newly generated payload as copied", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const pending: Array<{ text: string; resolve: () => void }> = [];
      (
        window as unknown as {
          __pendingClipboardWrites?: Array<{ text: string; resolve: () => void }>;
        }
      ).__pendingClipboardWrites = pending;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: (text: string) =>
            new Promise<void>((resolve) => {
              pending.push({ text, resolve });
            }),
        },
      });
    });

    const { rpcCalls, switchFacet, updateEffectiveTools } =
      await setupSessionInfoMock(page, {
        effectiveTools: ["read_file", "edit_file", "run_shell"],
      });

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();
    const infoPane = page.locator("[data-session-info-pane]");
    const summary = infoPane.locator('[data-si-section="summary"]');
    const advanced = infoPane.locator("[data-session-advanced]");
    await advanced.locator("> summary").click();
    const toolsDiag = advanced.locator("[data-si-effective-tools]");

    // Generate and start copying facet A ("execute") payload; clipboard write stays pending.
    await toolsDiag.locator("[data-si-generate-tools]").click();
    const copyBtn = toolsDiag.locator("[data-si-copy-tools]");
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);
    await copyBtn.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __pendingClipboardWrites?: unknown[];
              }
            ).__pendingClipboardWrites?.length ?? 0,
        ),
      )
      .toBe(1);

    // Switch to facet B ("plan") and generate a new payload before A's copy resolves.
    updateEffectiveTools(["read_file"]);
    switchFacet("plan");
    await expect(summary).toContainText("plan · Standard");
    await expect(toolsDiag.locator("[data-si-generate-tools]")).toBeVisible();
    await toolsDiag.locator("[data-si-generate-tools]").click();
    await expect
      .poll(() => rpcCalls.filter((c) => c.type === "get_effective_tools").length)
      .toBe(2);
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);

    // Resolving facet A's delayed clipboard write must NOT mark facet B's button as Copied.
    await page.evaluate(async () => {
      const pending = (
        window as unknown as {
          __pendingClipboardWrites?: Array<{ resolve: () => void }>;
        }
      ).__pendingClipboardWrites;
      pending?.[0]?.resolve();
      await new Promise((r) => setTimeout(r, 50));
    });
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);

    // Copying facet B's own payload still marks it as Copied when resolved.
    await copyBtn.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __pendingClipboardWrites?: unknown[];
              }
            ).__pendingClipboardWrites?.length ?? 0,
        ),
      )
      .toBe(2);
    await page.evaluate(() => {
      const pending = (
        window as unknown as {
          __pendingClipboardWrites?: Array<{ resolve: () => void }>;
        }
      ).__pendingClipboardWrites;
      pending?.[1]?.resolve();
    });
    await expect(copyBtn).toHaveText("Copied");
  });

  test("failed retry of effective tools copy immediately clears Copied label", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      let attempt = 0;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            attempt += 1;
            if (attempt > 1) {
              throw new Error("Clipboard unavailable");
            }
          },
        },
      });
    });

    await setupSessionInfoMock(page, {
      effectiveTools: ["read_file", "edit_file", "run_shell"],
    });

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();
    const infoPane = page.locator("[data-session-info-pane]");
    const advanced = infoPane.locator("[data-session-advanced]");
    await advanced.locator("> summary").click();
    const toolsDiag = advanced.locator("[data-si-effective-tools]");

    await toolsDiag.locator("[data-si-generate-tools]").click();
    const copyBtn = toolsDiag.locator("[data-si-copy-tools]");
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);

    // First copy succeeds and shows "Copied".
    await copyBtn.click();
    await expect(copyBtn).toHaveText("Copied");

    // Immediate retry fails within the 1.5s window; "Copied" must clear immediately.
    await copyBtn.click();
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);
    await page.waitForTimeout(50);
    await expect(copyBtn).toHaveText(/^Copy JSON \(\d+(\.\d+)? KB\)$/);
  });

  test("summary copy buttons copy directory and session key without hiding values from assistive tech", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await setupSessionInfoMock(page);
    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();

    const summary = page.locator('[data-si-section="summary"]');
    await expect(summary).toBeVisible();

    const cwdCopyBtn = summary.getByRole("button", { name: "Copy working directory" });
    const sessionCopyBtn = summary.getByRole("button", { name: "Copy session key" });
    await cwdCopyBtn.click();
    await sessionCopyBtn.click();

    const copied = await page.evaluate(
      () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? [],
    );
    expect(copied).toEqual(["/repo/polytome", "local:sess-z3"]);
  });

  test("LSP status refreshes on disclosure expand and via inline refresh button even when session metadata is unchanged", async ({
    page,
  }) => {
    const { rpcCalls, updateLspStatus } = await setupSessionInfoMock(page, {
      lspStatus: {
        active: [],
        installed: [{ name: "rust-analyzer", language: "rust" }],
        missing: [],
        failure_history: [],
      },
    });

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();

    const lsp = page.locator('[data-si-section="lsp"]');
    await expect(lsp.locator("[data-si-lsp-count]")).toHaveText("0 active");
    const initialCalls = rpcCalls.filter((c) => c.type === "lsp_status").length;
    expect(initialCalls).toBe(1);

    // Server starts while Session Info stays open and session metadata does not change.
    updateLspStatus({
      active: [{ name: "rust-analyzer", language: "rust", status: "ready" }],
      installed: [],
      missing: [],
      failure_history: [],
    });

    // Expanding Language Servers fetches fresh LSP status.
    await lsp.locator("> summary").click();
    await expect
      .poll(() => rpcCalls.filter((c) => c.type === "lsp_status").length)
      .toBe(2);
    await expect(lsp.locator("[data-si-lsp-count]")).toHaveText("1 active");
    await expect(lsp.locator('[data-si-lsp-active="rust-analyzer"]')).toBeVisible();

    // Another server crashes while the disclosure remains open and session metadata is unchanged.
    updateLspStatus({
      active: [{ name: "rust-analyzer", language: "rust", status: "ready" }],
      installed: [],
      missing: [],
      failure_history: [{ name: "pyright", error: "exited with code 1" }],
    });

    // Clicking the inline LSP refresh button fetches updated status.
    const refreshBtn = lsp.locator("[data-si-lsp-refresh]");
    await expect(refreshBtn).toBeVisible();
    await refreshBtn.click();
    await expect
      .poll(() => rpcCalls.filter((c) => c.type === "lsp_status").length)
      .toBe(3);
    await expect(lsp.locator("[data-si-lsp-count]")).toHaveText(
      "1 active · 1 failed",
    );
    await expect(lsp.locator('[data-si-lsp-failure="pyright"]')).toBeVisible();
  });

  test("Plugins section is omitted when 0 plugins are loaded and LSP badge surfaces failure count", async ({
    page,
  }) => {
    await setupSessionInfoMock(page, {
      mcpServers: [],
      plugins: [],
      lspStatus: {
        active: [
          { name: "rust-analyzer", language: "rust", status: "ready" },
          { name: "clangd", language: "cpp", status: "ready" },
        ],
        installed: [{ name: "gopls", language: "go" }],
        missing: [],
        failure_history: [{ name: "pyright", error: "binary crashed" }],
      },
    });

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();
    const infoPane = page.locator("[data-session-info-pane]");
    await expect(infoPane).toBeVisible();

    // Omitted when 0 MCP servers / 0 plugins.
    await expect(infoPane.locator('[data-si-section="mcp"]')).toHaveCount(0);
    await expect(infoPane.locator('[data-si-section="plugins"]')).toHaveCount(0);

    // LSP collapsed by default with active + failure count badge.
    const lsp = infoPane.locator('[data-si-section="lsp"]');
    await expect(lsp).not.toHaveAttribute("open", "");
    await expect(lsp.locator("[data-si-lsp-count]")).toHaveText(
      "2 active · 1 failed",
    );

    // Expanding shows active and failed servers directly, and tucks idle inside nested collapsed <details>.
    await lsp.locator("> summary").click();
    await expect(lsp.locator('[data-si-lsp-active="rust-analyzer"]')).toBeVisible();
    await expect(lsp.locator('[data-si-lsp-active="clangd"]')).toBeVisible();
    await expect(lsp.locator('[data-si-lsp-failure="pyright"]')).toBeVisible();
    const inactive = lsp.locator("[data-si-lsp-inactive]");
    await expect(inactive).not.toHaveAttribute("open", "");
    await expect(inactive.locator("> summary")).toHaveText("Show 1 idle");
  });
});

test("failed LSP refresh hides previous diagnostics/counts and offers inline Retry that recovers", async ({
  page,
}) => {
  const mock = await setupSessionInfoMock(page);
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const lsp = page.locator('[data-si-section="lsp"]');
  await expect(lsp.locator("[data-si-lsp-count]")).toHaveText("1 active");
  await lsp.locator("> summary").click();
  await expect(lsp).toContainText("rust-analyzer");

  mock.failRuntimeRefresh();
  await expect(lsp).toContainText("LSP unavailable");
  await expect(lsp).not.toContainText("rust-analyzer");
  await expect(lsp.locator(".si-count")).toHaveCount(0);
  await expect(lsp.locator("[data-si-lsp-error-badge]")).toBeVisible();

  const retryBtn = lsp.locator("[data-si-lsp-retry]");
  await expect(retryBtn).toBeVisible();
  mock.recoverRuntimeDiagnostics();
  await retryBtn.click();
  await expect(lsp.locator("[data-si-lsp-count]")).toHaveText("1 active");
  await expect(lsp.locator('[data-si-lsp-active="rust-analyzer"]')).toBeVisible();
  await expect(lsp.locator("[data-si-lsp-error-badge]")).toHaveCount(0);
});

test("MCP feedback stays across unrelated catalog updates, clears on authoritative state change, and announces failures", async ({
  page,
}) => {
  const mock = await setupSessionInfoMock(page, {
    mcpServers: ["github", "docs"].map((name) => ({
      name,
      state: "connected",
      enabled: true,
    })),
  });
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const github = page.locator('[data-si-mcp-server="github"]');
  const docs = page.locator('[data-si-mcp-server="docs"]');
  await github.getByRole("button", { name: "Disable" }).click();
  await expect(github.getByRole("status")).toContainText("github: disabled");
  await expect(docs.getByRole("status")).toBeEmpty();
  await expect(github.locator("pre")).toBeHidden();
  await github.getByText("Response details").click();
  await expect(github.locator("pre")).toBeVisible();
  await expect(github.locator("pre")).toContainText('"server_name": "github"');
  await expect(github.locator("pre")).toContainText('"state": "disabled"');
  await expect(github.locator("pre")).not.toContainText("catalog_revision");

  // Unrelated catalog update (docs changes while github stays disabled) preserves feedback.
  mock.updateMcpServers([
    { name: "github", state: "disabled", enabled: false },
    { name: "docs", state: "connecting", enabled: true },
  ]);
  await expect(github.getByRole("status")).toContainText("github: disabled");

  // External authoritative state change for github invalidates the stale disabled feedback.
  mock.updateMcpServers([
    { name: "github", state: "connected", enabled: true },
    { name: "docs", state: "connected", enabled: true },
  ]);
  await expect(github).toContainText("connected");
  await expect(github.getByRole("status")).toBeEmpty();
  await expect(github.locator("details")).toHaveCount(0);

  mock.failMcpActions();
  await docs.getByRole("button", { name: "Reconnect" }).click();
  await expect(docs.getByRole("alert")).toContainText("Server unreachable");
  await expect(github.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".session-info > .si-feedback")).toHaveCount(0);

  // External authoritative state change for docs clears its stale error alert.
  mock.updateMcpServers([
    { name: "github", state: "connected", enabled: true },
    { name: "docs", state: "disabled", enabled: false },
  ]);
  await expect(docs.getByRole("alert")).toHaveCount(0);
});

test("MCP feedback survives delayed catalog catch-up and clears if server later reverts", async ({
  page,
}) => {
  const mock = await setupSessionInfoMock(page, {
    mcpServers: [{ name: "github", state: "connected", enabled: true }],
  });
  mock.setDeferMcpCatalog(true);
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const github = page.locator('[data-si-mcp-server="github"]');

  // RPC returns disabled before session_catalog_updated arrives.
  await github.getByRole("button", { name: "Disable" }).click();
  await expect(github.getByRole("status")).toContainText("github: disabled");

  // Expected catalog state lands; feedback remains visible.
  mock.pushCatalog();
  await expect(github).toContainText("disabled");
  await expect(github.getByRole("status")).toContainText("github: disabled");

  // External re-enable back to connected invalidates the now-stale disabled feedback.
  mock.updateMcpServers([
    { name: "github", state: "connected", enabled: true },
  ]);
  await expect(github).toContainText("connected");
  await expect(github.getByRole("status")).toBeEmpty();
});

test("R78 #3: late MCP disable response after disabled then external re-enable does not resurrect stale feedback", async ({
  page,
}) => {
  const mock = await setupSessionInfoMock(page, {
    mcpServers: [{ name: "github", state: "connected", enabled: true }],
  });
  mock.setHoldMcpControl(true);
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const github = page.locator('[data-si-mcp-server="github"]');

  await github.getByRole("button", { name: "Disable" }).click();
  await expect.poll(() => mock.heldMcpControls.length).toBe(1);

  // While the disable RPC is still in flight, catalog transitions connected -> disabled -> connected.
  mock.updateMcpServers([
    { name: "github", state: "disabled", enabled: false },
  ]);
  await expect(github).toContainText("disabled");

  mock.updateMcpServers([
    { name: "github", state: "connected", enabled: true },
  ]);
  await expect(github).toContainText("connected");

  // Late disabled RPC response arrives; must NOT resurrect "github: disabled" alongside "connected".
  const disableBtn = github.getByRole("button", { name: "Disable" });
  await expect(disableBtn).toBeDisabled();
  mock.heldMcpControls[0].resolve({
    server_name: "github",
    state: "disabled",
    enabled: false,
  });

  // Wait for run()'s finally block to clear busy state before asserting feedback stayed absent.
  await expect(disableBtn).toBeEnabled();
  await expect(github).toContainText("connected");
  await expect(github.getByRole("status")).toBeEmpty();
  await expect(github.locator("details")).toHaveCount(0);
});

test("R80 #3: late MCP rejection after server removal and recreation does not attach stale error", async ({
  page,
}) => {
  const mock = await setupSessionInfoMock(page, {
    mcpServers: [{ name: "github", state: "connected", enabled: true }],
  });
  mock.setHoldMcpControl(true);
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const github = page.locator('[data-si-mcp-server="github"]');

  const disableBtn = github.getByRole("button", { name: "Disable" });
  await disableBtn.click();
  await expect.poll(() => mock.heldMcpControls.length).toBe(1);
  await expect(disableBtn).toBeDisabled();

  // While the disable RPC is still in flight, server is removed and recreated with the same name.
  mock.updateMcpServers([]);
  await expect(github).toHaveCount(0);

  mock.updateMcpServers([
    { name: "github", state: "connected", enabled: true },
  ]);
  await expect(github).toContainText("connected");
  await expect(disableBtn).toBeDisabled();

  // Late rejection arrives; must NOT attach the old error to the replacement server.
  mock.heldMcpControls[0].reject("Old server timed out");

  await expect(disableBtn).toBeEnabled();
  await expect(github).toContainText("connected");
  await expect(github.getByRole("alert")).toHaveCount(0);
  await expect(github.getByRole("status")).toBeEmpty();
});
