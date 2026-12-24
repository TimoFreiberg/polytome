import { test, expect, type Page } from "@playwright/test";

interface ReloadStatus {
  phase: "reloading" | "waiting_for_idle" | "needs_attention";
  label: string;
  detail: string;
  failed?: string[];
  failed_details?: string[];
  deferred?: boolean;
  unknown_fields?: string[];
  can_retry?: boolean;
}

function makeSessionSummary(id: string, title: string) {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_path: "/tmp/polytome",
    project_name: "polytome",
    lifecycle: "live",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    starred: false,
  };
}

function makeSnapshot(sessionKey: string, title: string, reloadStatus: ReloadStatus | null) {
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: {
      title,
      title_is_manual: false,
      starred: false,
      cwd: "/tmp/polytome",
      project_cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: "anthropic/claude-4",
      reasoning_effort: "medium",
      model_options: {},
      permission_monitor: "standard",
      current_goal: null,
      notification_autodrain: false,
      notification_autodrain_known: true,
      reload_status: reloadStatus,
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [{ name: "execute", description: "Execute changes" }],
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      model_groups: [],
      skills: [],
      subagents: [],
      mcp_servers: [],
      plugins: [],
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        user_prompt: { text: "Hello" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "Ready.",
        completion: { state: "completed_collapsed" },
      },
    ],
    interrogatives: [],
    attached: {
      todos: [],
      jobs: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    queued_inputs: [],
    queue_revision: 0,
    fyi_updates: [],
  };
}

async function setupReloadHarness(page: Page) {
  const reloadCalls: string[] = [];
  const reloadStates = new Map<string, ReloadStatus | null>();
  const titles = new Map<string, string>([
    ["local:sess-a", "Session Alpha"],
    ["local:sess-b", "Session Beta"],
  ]);

  let emitEvent = (_event: Record<string, unknown>) => {};
  let pendingReloadResponder:
    | ((action: {
        ok: boolean;
        data?: unknown;
        error?: { code: string; message: string };
        nextStatus: ReloadStatus | null;
      }) => void)
    | null = null;

  const setReloadStatus = (sessionKey: string, status: ReloadStatus | null) => {
    reloadStates.set(sessionKey, status);
    const snap = makeSnapshot(
      sessionKey,
      titles.get(sessionKey) ?? sessionKey,
      status,
    );
    emitEvent({
      type: "session_header_updated",
      session_key: sessionKey,
      header: snap.header,
    });
  };

  page.on("pageerror", (err) => {
    throw err;
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emitEvent = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw)) as {
        id: number;
        req: Record<string, unknown>;
      };

      const replyOk = (data: unknown) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const replyErr = (code: string, message: string) =>
        ws.send(
          JSON.stringify({ id, res: { ok: false, error: { code, message } } }),
        );

      switch (req.type) {
        case "get_bootstrap":
          replyOk({
            app_mode: "desktop",
            polytoken_binary_version: "0.10.4",
            sessions: [
              makeSessionSummary("sess-a", "Session Alpha"),
              makeSessionSummary("sess-b", "Session Beta"),
            ],
            archived_recent: [],
            hosts: [
              {
                host_id: "local",
                label: "Local",
                kind: "local",
                connection_state: "connected",
              },
            ],
            slash_commands: [
              {
                canonical: "/daemon-reload",
                aliases: [],
                category: "immediate",
                description: "Reload daemon configuration.",
              },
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
          return;
        case "subscribe_session": {
          const sk = String(req.session_key);
          replyOk(
            makeSnapshot(
              sk,
              titles.get(sk) ?? sk,
              reloadStates.get(sk) ?? null,
            ),
          );
          return;
        }
        case "unsubscribe_session":
          replyOk({ unsubscribed: true });
          return;
        case "get_session_evidence":
          replyOk({ entries: [] });
          return;
        case "put_client_store":
        case "save_preferences":
        case "set_session_unread":
          replyOk({ applied: true });
          return;
        case "reload_daemon": {
          const sk = String(req.session_key);
          reloadCalls.push(sk);
          // Coordinator immediately marks Reloading while in flight
          setReloadStatus(sk, {
            phase: "reloading",
            label: "Reloading",
            detail: "Applying daemon configuration changes.",
            can_retry: false,
          });
          pendingReloadResponder = ({ ok, data, error, nextStatus }) => {
            setReloadStatus(sk, nextStatus);
            if (ok) {
              replyOk(data);
            } else {
              replyErr(error?.code ?? "reload_failed", error?.message ?? "Reload failed");
            }
          };
          return;
        }
        default:
          replyOk({ applied: true });
      }
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator(".workbench-bar")).toContainText("Session Alpha");

  return {
    reloadCalls,
    setReloadStatus,
    resolveReload: (action: {
      ok: boolean;
      data?: unknown;
      error?: { code: string; message: string };
      nextStatus: ReloadStatus | null;
    }) => {
      if (!pendingReloadResponder) {
        throw new Error("No pending reload_daemon RPC to resolve");
      }
      const fn = pendingReloadResponder;
      pendingReloadResponder = null;
      fn(action);
    },
  };
}

test("Settings reload and /daemon-reload both drive the single session-header status through Waiting for idle and clear on confirmed success", async ({
  page,
}) => {
  const h = await setupReloadHarness(page);

  // 1. Trigger from Session Info -> Advanced -> Reload daemon
  await page.locator("[data-session-title-actions]").click();
  await page.locator("[data-ctx-session-info]").click();
  await page.locator("[data-session-advanced] > summary").click();

  // Verify Settings explains the config-only limit and never claims credentials refreshed
  const scopeNote = page.locator("[data-reload-scope-note]");
  await expect(scopeNote).toContainText("does not rotate live credentials");
  await expect(scopeNote).not.toContainText(/credentials refreshed/i);

  await page.locator("[data-reload-daemon]").click();
  expect(h.reloadCalls).toEqual(["local:sess-a"]);

  // Single header indicator shows "Reloading" while in flight
  const statusBtn = page.locator("[data-reload-status]");
  await expect(statusBtn).toHaveCount(1);
  await expect(statusBtn).toHaveAttribute("data-reload-phase", "reloading");
  await expect(statusBtn).toContainText("Reloading");

  // Queued acknowledgement transitions to "Waiting for idle"
  h.resolveReload({
    ok: true,
    data: {
      queued: true,
      facets_changed: false,
      hooks_changed: false,
      permissions_changed: false,
      context_files_reloaded: false,
    },
    nextStatus: {
      phase: "waiting_for_idle",
      label: "Waiting for idle",
      detail: "Reload queued; waiting for the current turn or active work to finish.",
      can_retry: false,
    },
  });

  await expect(statusBtn).toHaveAttribute("data-reload-phase", "waiting_for_idle");
  await expect(statusBtn).toContainText("Waiting for idle");

  // Activating via click opens details popover inside .shell with themed opaque background
  await statusBtn.click();
  const popover = page.locator("[data-reload-status-popover]");
  await expect(popover).toBeVisible();
  const themeCheck = await popover.evaluate((el) => {
    const bg = getComputedStyle(el).backgroundColor;
    return {
      inShell: !!el.closest(".shell"),
      bg,
    };
  });
  expect(themeCheck.inShell).toBe(true);
  expect(themeCheck.bg).not.toBe("rgba(0, 0, 0, 0)");
  expect(themeCheck.bg).not.toBe("transparent");
  await expect(popover).toContainText("Waiting for idle");
  await expect(popover).toContainText("does not rotate live credentials");
  await expect(popover).not.toContainText(/credentials refreshed/i);
  await expect(popover.locator("[data-reload-retry]")).toHaveCount(0);
  // Initial focus moves to Close button when Retry is absent
  await expect(popover.locator(".wb-reload-close")).toBeFocused();

  // Confirmed reload_completed clears the indicator completely
  h.setReloadStatus("local:sess-a", null);
  await expect(statusBtn).toHaveCount(0);
  await expect(popover).toHaveCount(0);

  // 2. Trigger from /daemon-reload in the composer -> drives the exact same header status
  const editor = page.locator(".compose-editor, [contenteditable='true']").first();
  await editor.click();
  await page.keyboard.type("/daemon-reload");
  await page.keyboard.press("Enter");

  await expect.poll(() => h.reloadCalls.length).toBe(2);
  expect(h.reloadCalls[1]).toBe("local:sess-a");
  await expect(statusBtn).toHaveCount(1);
  await expect(statusBtn).toHaveAttribute("data-reload-phase", "reloading");
  await expect(statusBtn).toContainText("Reloading");

  // Synchronous clean success removes the header indicator immediately
  h.resolveReload({
    ok: true,
    data: {
      queued: false,
      facets_changed: true,
      hooks_changed: false,
      permissions_changed: false,
      context_files_reloaded: false,
    },
    nextStatus: null,
  });
  await expect(statusBtn).toHaveCount(0);
});

test("Config needs attention shows details on keyboard Enter, persists across session switch, and Retry clears on success", async ({
  page,
}) => {
  const h = await setupReloadHarness(page);

  // Trigger /daemon-reload on Session Alpha
  const editor = page.locator(".compose-editor, [contenteditable='true']").first();
  await editor.click();
  await page.keyboard.type("/daemon-reload");
  await page.keyboard.press("Enter");
  await expect.poll(() => h.reloadCalls.length).toBe(1);

  // Resolve with partial failure + deferred work + unknown fields
  h.resolveReload({
    ok: true,
    data: {
      queued: false,
      facets_changed: false,
      hooks_changed: false,
      permissions_changed: false,
      context_files_reloaded: false,
      plugins_deferred: true,
      failed: ["providers"],
      failed_details: ["provider openai failed: Bearer <redacted>"],
      unknown_fields: ["future_flag"],
    },
    nextStatus: {
      phase: "needs_attention",
      label: "Config needs attention",
      detail: "Failed to reload: providers. Plugin reload was deferred.",
      failed: ["providers"],
      failed_details: ["provider openai failed: Bearer <redacted>"],
      deferred: true,
      unknown_fields: ["future_flag"],
      can_retry: true,
    },
  });

  const statusBtn = page.locator("[data-reload-status]");
  await expect(statusBtn).toHaveAttribute("data-reload-phase", "needs_attention");
  await expect(statusBtn).toContainText("Config needs attention");

  // Switch to Session Beta -> Beta has no reload status
  await page.getByText("Session Beta").click();
  await expect(page.locator(".workbench-bar")).toContainText("Session Beta");
  await expect(statusBtn).toHaveCount(0);

  // Switch back to Session Alpha -> status persisted!
  await page.getByText("Session Alpha").click();
  await expect(page.locator(".workbench-bar")).toContainText("Session Alpha");
  await expect(statusBtn).toHaveAttribute("data-reload-phase", "needs_attention");
  await expect(statusBtn).toContainText("Config needs attention");

  // Activate via keyboard Enter -> focus moves into popover (Retry button)
  await statusBtn.focus();
  await page.keyboard.press("Enter");
  const popover = page.locator("[data-reload-status-popover]");
  await expect(popover).toBeVisible();
  await expect(popover.locator("[data-reload-retry]")).toBeFocused();
  await expect(popover).toContainText("providers");
  await expect(popover).toContainText("Bearer <redacted>");
  await expect(popover).toContainText("future_flag");
  await expect(popover).toContainText("does not rotate live credentials");

  // Click Retry -> invokes the same reload_daemon coordinator and restores focus to trigger
  await popover.locator("[data-reload-retry]").click();
  await expect(statusBtn).toBeFocused();
  await expect.poll(() => h.reloadCalls.length).toBe(2);
  await expect(statusBtn).toHaveAttribute("data-reload-phase", "reloading");

  // Retry belonged to the previous popover. Reopening while the request
  // is pending must focus the currently mounted Close button.
  await statusBtn.click();
  await expect(popover.locator("[data-reload-retry]")).toHaveCount(0);
  await expect(popover.locator(".wb-reload-close")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(statusBtn).toBeFocused();

  // Confirm clean completion -> removes status indicator
  h.resolveReload({
    ok: true,
    data: {
      queued: false,
      facets_changed: true,
      hooks_changed: false,
      permissions_changed: false,
      context_files_reloaded: false,
    },
    nextStatus: null,
  });
  await expect(statusBtn).toHaveCount(0);
});
