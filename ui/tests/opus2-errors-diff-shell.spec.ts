import { expect, test, type Page } from "@playwright/test";

const SESSION_1 = "local:o2-sess-1";
const SESSION_2 = "local:o2-sess-2";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";

const BASE_HEADER = (title: string) => ({
  title,
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/repo-o2",
  project_cwd: "/tmp/repo-o2",
  source_control: "jj",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
});

function makeSummary(sessionKey: string, sessionId: string, title: string) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionId,
    project_path: "/tmp/repo-o2",
    project_name: "repo-o2",
    title,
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

async function setupMockBridge(
  page: Page,
  opts?: {
    failFirstDiff?: boolean;
    failPinSession?: boolean;
  },
) {
  let diffAttempts = 0;
  const failFirstDiff = opts?.failFirstDiff ?? false;
  const failPinSession = opts?.failPinSession ?? false;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(
          JSON.stringify({
            id,
            res: { ok: false, error: { code, message } },
          }),
        );

      switch (req.type) {
        case "get_bootstrap":
          return reply({
            protocol_version: "1",
            hosts: [
              { host_id: "local", label: "Local", connection_state: "connected" },
            ],
            sessions: [
              makeSummary(SESSION_1, "o2-sess-1", "Primary Session"),
              makeSummary(SESSION_2, "o2-sess-2", "Secondary Session"),
            ],
            archived_recent: [],
            slash_commands: [],
            themes: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
        case "subscribe_session": {
          const isSecond = req.session_key === SESSION_2;
          return reply({
            session_key: req.session_key,
            daemon_epoch: "epoch-1",
            cursor: "1",
            header: BASE_HEADER(isSecond ? "Secondary Session" : "Primary Session"),
            transcript: [],
            has_older_history: false,
            oldest_history_token: null,
            interrogatives: [],
            fyi_updates: [],
            queued_inputs: [],
            attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
            catalog: {
              catalog_revision: "rev-1",
              context_clear_disabled: false,
              models: [],
              model_groups: [],
              facets: [],
              skills: [],
              subagents: [],
              mcp_servers: [
                {
                  name: "github",
                  transport: "stdio",
                  state: "connected",
                  enabled: true,
                  tool_count: 14,
                },
              ],
              plugins: [],
            },
          });
        }
        case "get_session_diagnostics":
          return reply({
            session_key: req.session_key,
            context_usage: null,
            effective_tools: ["read_file", "mcp__github__list_issues"],
            environment: {},
            plugins: [],
            mcp_servers: [
              {
                name: "github",
                transport: "stdio",
                state: "connected",
                enabled: true,
                tool_count: 14,
              },
            ],
          });
        case "session_evidence":
          return reply({ session_key: req.session_key, entries: [] });
        case "list_vcs_workspaces":
          return reply({ workspaces: [] });
        case "get_vcs_status":
          return reply({ entries: [] });
        case "get_vcs_diff": {
          diffAttempts += 1;
          if (failFirstDiff && diffAttempts === 1) {
            return fail(
              "vcs_failed",
              "RpcCallError: vcs_failed · Repository lock file is busy",
            );
          }
          return reply({
            spec_label: "Working copy",
            resolved_from_commit: "aaa111",
            resolved_to_commit: "bbb222",
            files: [
              {
                path: "src/main.rs",
                status: "modified",
                mode_changed: false,
                additions: 1,
                deletions: 1,
                hunks: [
                  {
                    header: "@@ -1,2 +1,2 @@",
                    lines: [
                      { kind: "del", old_line: 1, new_line: null, text: "fn old() {}" },
                      { kind: "add", old_line: null, new_line: 1, text: "fn next() {}" },
                    ],
                  },
                ],
              },
            ],
          });
        }
        case "toggle_star":
          if (failPinSession) {
            return fail(
              "store_unavailable",
              "RpcCallError: store_unavailable · Pin storage unavailable",
            );
          }
          return reply({ starred: true });
        default:
          return reply({ applied: true });
      }
    });
  });

  return {
    getDiffAttempts: () => diffAttempts,
  };
}

test("Diff failed error formats cleanly and Retry button refetches diff", async ({
  page,
}) => {
  const mock = await setupMockBridge(page, { failFirstDiff: true });
  await page.goto("/?pt_token=test");
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Open Review / Diff pane via shortcut.
  await page.keyboard.press(`${PRIMARY_MOD}+Alt+b`);
  await expect(page.locator("[data-diff-viewer]")).toBeVisible();

  const errorBox = page.locator("[data-diff-error]");
  await expect(errorBox).toBeVisible();
  await expect(errorBox).toContainText("Diff failed");
  await expect(errorBox).toContainText("Repository lock file is busy");
  await expect(errorBox).not.toContainText("RpcCallError");
  await expect(errorBox).not.toContainText("vcs_failed ·");

  const retryBtn = errorBox.locator("[data-diff-retry]");
  await expect(retryBtn).toBeVisible();
  await expect(retryBtn).toHaveText("Retry");

  await retryBtn.click();

  await expect(errorBox).toHaveCount(0);
  await expect(page.locator(".diff-file")).toContainText("src/main.rs");
  expect(mock.getDiffAttempts()).toBe(2);
});

test("Right-clicking a session clears temporary selection on Esc and returns focus to row button", async ({
  page,
}) => {
  await setupMockBridge(page);
  await page.goto("/?pt_token=test");
  await expect(page.locator("[data-composer]")).toBeVisible();

  const row2 = page.locator(`.session[data-session-id="${SESSION_2}"]`);
  const row2Btn = row2.locator(":scope > button.fill");
  await expect(row2Btn).toBeVisible();

  // Right-click opens context menu and temporarily highlights the row.
  await row2.click({ button: "right" });
  const menu = page.locator("[data-session-context-menu]");
  await expect(menu).toBeVisible();
  await expect(row2).toHaveClass(/\bselected\b/);

  // Wait for menu initial focus on first menuitem, then press Escape.
  await expect(menu.locator('[role="menuitem"]').first()).toBeFocused();
  await page.keyboard.press("Escape");

  await expect(menu).toHaveCount(0);
  await expect(row2).not.toHaveClass(/\bselected\b/);
  await expect(row2Btn).toBeFocused();

  // Right-click again and dismiss via outside click -> temporary selection also clears.
  await row2.click({ button: "right" });
  await expect(menu).toBeVisible();
  await expect(row2).toHaveClass(/\bselected\b/);

  await page.locator("[data-composer]").click();
  await expect(menu).toHaveCount(0);
  await expect(row2).not.toHaveClass(/\bselected\b/);
});

test("MCP rows omit stray leading dot and toast dismiss stays on same row with formatted error", async ({
  page,
}) => {
  await setupMockBridge(page, { failPinSession: true });
  await page.goto("/?pt_token=test");
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Open Session Info and verify MCP server row formatting.
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  await expect(page.locator("[data-session-info-pane]")).toBeVisible();
  const mcpRow = page.locator('[data-si-mcp-server="github"]');
  await expect(mcpRow).toBeVisible();
  const metaText = (await mcpRow.locator("small").textContent())?.trim() ?? "";
  expect(metaText.startsWith("·")).toBe(false);
  expect(metaText).toBe("connected · stdio · 14 tools");

  // Trigger a Shell toast error via pin failure and verify formatted message + single-row layout.
  const row1 = page.locator(`.session[data-session-id="${SESSION_1}"]`);
  await row1.click({ button: "right" });
  await page.locator("[data-ctx-toggle-pin]").click();

  const toast = page.locator('.toast[role="status"]');
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("Could not pin session. Pin storage unavailable");
  await expect(toast).not.toContainText("RpcCallError");
  await expect(toast).not.toContainText("store_unavailable");

  const msgBox = await toast.locator(".toast-message").boundingBox();
  const dismissBox = await toast.locator(".toast-dismiss").boundingBox();
  expect(msgBox).not.toBeNull();
  expect(dismissBox).not.toBeNull();
  // Dismiss button sits to the right of the message on the same row, not wrapped underneath.
  expect(dismissBox!.x).toBeGreaterThanOrEqual(msgBox!.x + msgBox!.width - 2);
  expect(Math.abs(dismissBox!.y - msgBox!.y)).toBeLessThan(16);
});
