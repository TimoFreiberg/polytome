import { test, expect } from "@playwright/test";

function makeRemoteSession(hostId: string, label: string, sessionId = "s-remote-1") {
  const sessionKey = `${hostId}:${sessionId}`;
  return {
    summary: {
      session_key: sessionKey,
      host_id: hostId,
      remote_host_label: label,
      session_id: sessionId,
      project_path: "/home/dev/repo",
      project_name: "repo",
      title: "Remote devbox session",
      starred: false,
      started_at: "2026-12-25T20:00:00Z",
      model: "claude-sonnet-4-5",
      facet: "default",
      lifecycle: "live",
      activity: {
        turn_in_progress: false,
        queued_count: 0,
        active_job_count: 0,
        active_subagent_count: 0,
        waiting_interrogatives: [],
        read_state: "read",
        unread_completion: false,
      },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    },
    snapshot: {
      session_key: sessionKey,
      header: {
        title: "Remote devbox session",
        title_is_manual: true,
        starred: false,
        cwd: "/home/dev/repo",
        project_cwd: "/home/dev/repo",
        active_model: "claude-sonnet-4-5",
        active_facet: "default",
        reasoning_effort: "medium",
        permission_monitor: "standard",
        model_options: {},
        context_usage: {
          used_tokens: 0,
          limit_tokens: 200000,
          source: "provider",
          usage_includes_fixed_overhead: false,
        },
        warm_cache: { state: "unknown_or_cold" },
      },
      catalog: {
        catalog_revision: "1",
        context_clear_disabled: false,
        models: [],
        model_groups: [],
        facets: [],
        mcp_servers: [],
        plugins: [],
        skills: [],
        subagents: [],
      },
      attached: {
        jobs: [],
        artifacts: [],
        surfaces: [],
        flags: [],
        todos: [],
      },
      transcript: [],
      has_older_history: false,
      queued_inputs: [],
      fyi_updates: [],
      interrogatives: [],
    },
  };
}

test.describe("SSH helper one-click Install / Update prompt (H4)", () => {
  test("missing helper shows exact copy and Install button, calls install_ssh_helper, and hides when ready", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const remote = makeRemoteSession("ssh:devbox", "devbox");
    const installCalls: Array<{ host_id: string }> = [];
    let hostState: Record<string, unknown> = {
      host_id: "ssh:devbox",
      label: "devbox",
      is_local: false,
      ssh_target: "devbox",
      connection_state: "connected",
      helper_status: { state: "missing" },
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            app_mode: "headless_dev",
            polytoken_binary_version: "0.10.5",
            client_epoch: 1,
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
              hostState,
            ],
            sessions: [remote.summary],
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
              preferences: {
                keymap_overrides: {},
                ssh_hosts: [{ alias: "devbox" }],
              },
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(remote.snapshot);
        }
        if (req.type === "install_ssh_helper") {
          installCalls.push({ host_id: req.host_id });
          hostState = {
            ...hostState,
            helper_status: {
              state: "ready",
              protocol_version: 1,
              binary_path: "/home/dev/.local/lib/polytome/pt-ssh-helper-1-abcdef123456",
            },
          };
          ws.send(
            JSON.stringify({
              event: {
                type: "hosts_updated",
                hosts: [
                  {
                    host_id: "local",
                    label: "Local",
                    is_local: true,
                    connection_state: "connected",
                  },
                  hostState,
                ],
              },
            }),
          );
          return reply({
            host_id: req.host_id,
            helper_status: hostState.helper_status,
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");

    // Open the remote session in the sidebar.
    await page.locator(".session", { hasText: "Remote devbox session" }).click();

    const banner = page.locator('[data-ssh-helper-banner="ssh:devbox"]');
    await expect(banner).toBeVisible();
    await expect(banner.locator("[data-ssh-helper-copy]")).toHaveText(
      "Install a small helper on devbox to enable files, terminals and attachments.",
    );

    const installBtn = banner.locator('[data-ssh-helper-action="install"]');
    await expect(installBtn).toHaveText("Install");
    await installBtn.click();

    await expect(banner).toHaveCount(0);
    expect(installCalls).toEqual([{ host_id: "ssh:devbox" }]);
  });

  test("outdated helper shows Update button, surfaces actionable error on failure, and succeeds on Retry", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const remote = makeRemoteSession("ssh:prodbox", "prodbox", "s-remote-2");
    let attempt = 0;
    let hostState: Record<string, unknown> = {
      host_id: "ssh:prodbox",
      label: "prodbox",
      is_local: false,
      ssh_target: "prodbox",
      connection_state: "connected",
      helper_status: {
        state: "outdated",
        remote_protocol: 0,
        required_protocol: 1,
      },
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            app_mode: "headless_dev",
            polytoken_binary_version: "0.10.5",
            client_epoch: 1,
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
              hostState,
            ],
            sessions: [remote.summary],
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
              preferences: {
                keymap_overrides: {},
                ssh_hosts: [{ alias: "prodbox" }],
              },
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(remote.snapshot);
        }
        if (req.type === "install_ssh_helper") {
          attempt += 1;
          if (attempt === 1) {
            const reason =
              "remote home directory does not allow executing binaries (/home/dev/.local/lib/polytome/pt-ssh-helper-1-abcdef123456; check noexec mount or permissions): Permission denied";
            hostState = {
              ...hostState,
              helper_status: { state: "unavailable", reason },
            };
            ws.send(
              JSON.stringify({
                event: {
                  type: "hosts_updated",
                  hosts: [
                    {
                      host_id: "local",
                      label: "Local",
                      is_local: true,
                      connection_state: "connected",
                    },
                    hostState,
                  ],
                },
              }),
            );
            return ws.send(
              JSON.stringify({
                id,
                res: { ok: false, error: { code: "noexec_home", message: reason } },
              }),
            );
          }
          hostState = {
            ...hostState,
            helper_status: {
              state: "ready",
              protocol_version: 1,
              binary_path: "/home/dev/.local/lib/polytome/pt-ssh-helper-1-abcdef123456",
            },
          };
          ws.send(
            JSON.stringify({
              event: {
                type: "hosts_updated",
                hosts: [
                  {
                    host_id: "local",
                    label: "Local",
                    is_local: true,
                    connection_state: "connected",
                  },
                  hostState,
                ],
              },
            }),
          );
          return reply({
            host_id: req.host_id,
            helper_status: hostState.helper_status,
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await page.locator(".session", { hasText: "Remote devbox session" }).click();

    const banner = page.locator('[data-ssh-helper-banner="ssh:prodbox"]');
    await expect(banner).toBeVisible();
    await expect(banner.locator("[data-ssh-helper-copy]")).toHaveText(
      "Install a small helper on prodbox to enable files, terminals and attachments.",
    );

    const updateBtn = banner.locator('[data-ssh-helper-action="update"]');
    await expect(updateBtn).toHaveText("Update");
    await updateBtn.click();

    // First attempt fails -> actionable error text and Retry button shown.
    await expect(banner.locator("[data-ssh-helper-error]")).toContainText("noexec mount");
    const retryBtn = banner.locator('[data-ssh-helper-action="retry"]');
    await expect(retryBtn).toHaveText("Retry");

    // Second attempt succeeds -> banner hides.
    await retryBtn.click();
    await expect(banner).toHaveCount(0);
    expect(attempt).toBe(2);
  });

  test("probe_failed shows Recheck button and triggers read-only recheck_ssh_helper rather than install", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const remote = makeRemoteSession("ssh:flakybox", "flakybox", "s-remote-3");
    const installCalls: Array<{ host_id: string }> = [];
    const recheckCalls: Array<{ host_id: string }> = [];
    let hostState: Record<string, unknown> = {
      host_id: "ssh:flakybox",
      label: "flakybox",
      is_local: false,
      ssh_target: "flakybox",
      connection_state: "connected",
      helper_status: {
        state: "probe_failed",
        reason: "SSH helper probe on flakybox timed out after 5s",
      },
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            app_mode: "headless_dev",
            polytoken_binary_version: "0.10.5",
            client_epoch: 1,
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
              hostState,
            ],
            sessions: [remote.summary],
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
              preferences: {
                keymap_overrides: {},
                ssh_hosts: [{ alias: "flakybox" }],
              },
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(remote.snapshot);
        }
        if (req.type === "install_ssh_helper") {
          installCalls.push({ host_id: req.host_id });
          return ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "unexpected", message: "install must not be called" } },
            }),
          );
        }
        if (req.type === "recheck_ssh_helper") {
          recheckCalls.push({ host_id: req.host_id });
          hostState = {
            ...hostState,
            helper_status: { state: "missing" },
          };
          ws.send(
            JSON.stringify({
              event: {
                type: "hosts_updated",
                hosts: [
                  {
                    host_id: "local",
                    label: "Local",
                    is_local: true,
                    connection_state: "connected",
                  },
                  hostState,
                ],
              },
            }),
          );
          return reply({
            host_id: req.host_id,
            helper_status: hostState.helper_status,
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await page.locator(".session", { hasText: "Remote devbox session" }).click();

    const banner = page.locator('[data-ssh-helper-banner="ssh:flakybox"]');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute("data-ssh-helper-state", "probe_failed");
    await expect(banner.locator("[data-ssh-helper-copy]")).toHaveText(
      "Could not check SSH helper status on flakybox.",
    );
    await expect(banner.locator("[data-ssh-helper-error]")).toContainText(
      "timed out after 5s",
    );

    const recheckBtn = banner.locator('[data-ssh-helper-action="recheck"]');
    await expect(recheckBtn).toHaveText("Recheck");
    await recheckBtn.click();

    // After read-only recheck resolves to Missing, banner switches to Install without ever calling install_ssh_helper.
    await expect(banner).toHaveAttribute("data-ssh-helper-state", "missing");
    await expect(banner.locator('[data-ssh-helper-action="install"]')).toHaveText("Install");
    expect(recheckCalls).toEqual([{ host_id: "ssh:flakybox" }]);
    expect(installCalls).toEqual([]);
  });
});
