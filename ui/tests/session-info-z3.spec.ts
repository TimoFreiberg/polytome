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
  opts?: { mcpServers?: McpServer[]; effectiveTools?: string[] },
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
    plugins: [
      {
        name: "polytoken-git",
        state: "active",
        detail: { version: "1.2.0" },
      },
    ],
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
          return reply({
            active: [{ name: "rust-analyzer", language: "rust", status: "ready" }],
            installed: [{ name: "typescript-language-server", language: "typescript" }],
            missing: [{ name: "pyright", language: "python" }],
            failure_history: [],
          });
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

  test("Session Info tab opens from topbar menu, Right Sidebar launcher, and Cmd+K, displaying MCP/Skills/Plugins/LSP/Effective Tools/Diagnostics", async ({
    page,
  }) => {
    const { rpcCalls } = await setupSessionInfoMock(page);

    // 1. Open from topbar ⋯ session menu
    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();

    const infoPane = page.locator("[data-session-info-pane]");
    await expect(infoPane).toBeVisible();

    // Verify all sections & data
    await expect(infoPane.locator('[data-si-section="mcp"]')).toContainText("github");
    await expect(infoPane.locator('[data-si-section="mcp"]')).toContainText("14 tools");
    await expect(infoPane.locator('[data-si-section="skills"]')).toContainText("jj-resolve");
    await expect(infoPane.locator('[data-si-section="skills"]')).toContainText("researcher");
    await expect(infoPane.locator('[data-si-section="plugins"]')).toContainText("polytoken-git");
    await expect(infoPane.locator('[data-si-section="lsp"]')).toContainText("rust-analyzer");
    await expect(infoPane.locator('[data-si-section="tools"]')).toContainText(
      "mcp__github__list_issues",
    );
    await expect(infoPane.locator('[data-si-section="diagnostics"]')).toContainText(
      "/repo/polytome",
    );
    await expect(infoPane.locator('[data-si-section="diagnostics"]')).toContainText(
      '"temperature": 0.2',
    );

    // MCP reconnect & disable work from Session Info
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

  test("effective-tools search input stays visible when a refresh drops tool count to <=8 with an active query", async ({
    page,
  }) => {
    const { updateEffectiveTools } = await setupSessionInfoMock(page, {
      effectiveTools: [
        "read_file",
        "edit_file",
        "write_file",
        "delete_file",
        "run_shell",
        "grep_search",
        "find_by_name",
        "list_dir",
        "zeta_tool",
        "omega_tool",
      ],
    });

    await page.locator("[data-session-title-actions]").click();
    await page.locator("[data-ctx-session-info]").click();

    const toolsSection = page.locator('[data-si-section="tools"]');
    const filterInput = toolsSection.locator(
      'input[aria-label="Filter effective tools"]',
    );
    await expect(filterInput).toBeVisible();

    await filterInput.fill("zeta");
    await expect(toolsSection.locator(".si-tool-chip")).toHaveText([
      "zeta_tool",
    ]);

    // Refresh drops tool count to <=8 without matching the active query; input
    // must remain visible so the user can see and clear the filter.
    updateEffectiveTools(["read_file", "edit_file", "run_shell", "list_dir"]);
    await page.locator("[data-session-info-refresh]").click();
    await expect(toolsSection.locator(".si-count")).toHaveText("4");
    await expect(filterInput).toBeVisible();
    await expect(filterInput).toHaveValue("zeta");
    await expect(toolsSection).toContainText("No matching tools.");

    // Clearing the query restores all 4 tools and hides the input cleanly.
    await filterInput.fill("");
    await expect(toolsSection.locator(".si-tool-chip")).toHaveCount(4);
    await expect(filterInput).toHaveCount(0);
  });
});

test("failed refresh after switching model and facet hides both previous diagnostics and counts", async ({
  page,
}) => {
  const mock = await setupSessionInfoMock(page);
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  const tools = page.locator('[data-si-section="tools"]');
  const lsp = page.locator('[data-si-section="lsp"]');
  await expect(tools).toContainText("read_file");
  await expect(lsp).toContainText("rust-analyzer");
  mock.failRuntimeRefresh();
  await expect(tools).toContainText("Tools unavailable");
  await expect(lsp).toContainText("LSP unavailable");
  await expect(tools).not.toContainText("read_file");
  await expect(lsp).not.toContainText("rust-analyzer");
  for (const section of [tools, lsp]) {
    await expect(section.locator(".si-count")).toHaveCount(0);
  }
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
