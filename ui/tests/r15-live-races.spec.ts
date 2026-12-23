import { test, expect, type WebSocketRoute } from "@playwright/test";

function makeSessionSummary(overrides: Record<string, unknown> = {}) {
  return {
    session_key: "ssh:mini:s1",
    session_id: "s1",
    host_id: "ssh:mini",
    remote_host_label: "mini",
    title: "Remote Session",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function makeView(
  sessionKey: string,
  title: string,
  prompt: string,
  answer: string,
) {
  return {
    session_key: sessionKey,
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
    },
    catalog: { models: [], facets: [], mcp_servers: [] },
    transcript: [
      {
        kind: "turn",
        turn_id: `t-${sessionKey}`,
        prompt_id: `p-${sessionKey}`,
        generation: 1,
        user_prompt: { text: prompt },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 900 },
        final_answer_markdown: answer,
      },
    ],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  };
}

function hostRow(alias: string) {
  return {
    host_id: `ssh:${alias}`,
    label: alias,
    is_local: false,
    ssh_target: alias,
    connection_state: "connected",
    last_error: null,
  };
}

test.describe("R15 live recovery regressions", () => {
  test("session recovery retry does not advance bootstrap epoch or discard a slow in-flight lag bootstrap", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: WebSocketRoute | null = null;
    let bootCount = 0;
    let subCount = 0;
    let holdSlowLagBoot: { resolve: () => void } | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const replyErr = (message: string) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "daemon_error", message } },
            }),
          );

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) {
            return reply({
              sessions: [makeSessionSummary()],
              archived_recent: [],
              slash_commands: [],
              hosts: [hostRow("mini")],
            });
          }
          if (bootCount === 2) {
            holdSlowLagBoot = {
              resolve: () =>
                reply({
                  sessions: [
                    makeSessionSummary(),
                    makeSessionSummary({
                      session_key: "local:s2",
                      session_id: "s2",
                      host_id: "local",
                      remote_host_label: null,
                      title: "Slow Bootstrap Fleet Session",
                    }),
                  ],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [hostRow("mini")],
                }),
            };
            return;
          }
          return reply({
            sessions: [makeSessionSummary()],
            archived_recent: [],
            slash_commands: [],
            hosts: [hostRow("mini")],
          });
        }
        if (req.type === "subscribe_session") {
          subCount += 1;
          if (subCount === 1) {
            return reply(
              makeView(
                "ssh:mini:s1",
                "Remote Session",
                "Status?",
                "Initial Remote v1",
              ),
            );
          }
          if (subCount === 2) {
            // Fail the first lag session subscribe so a session retry timer is scheduled.
            return replyErr("transient subscribe timeout");
          }
          return reply(
            makeView(
              "ssh:mini:s1",
              "Remote Session",
              "Status?",
              "Retried Remote v2",
            ),
          );
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Initial Remote v1")).toBeVisible();

    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));

    // Wait for slow bootstrap #2 to be in flight and session retry #3 to succeed.
    await expect.poll(() => holdSlowLagBoot !== null).toBe(true);
    await expect(page.getByText("Retried Remote v2")).toBeVisible();

    // Session retry must not have triggered another bootstrap request.
    expect(bootCount).toBe(2);

    // Resolving the slow bootstrap #2 must apply its fleet update rather than discarding it.
    holdSlowLagBoot!.resolve();
    holdSlowLagBoot = null;

    await expect(page.locator('[data-session-id="local:s2"]')).toBeVisible();
    await expect(page.getByText("Slow Bootstrap Fleet Session")).toBeVisible();
    await expect(page.getByText("Retried Remote v2")).toBeVisible();
    expect(bootCount).toBe(2);
  });

  test("delayed session retry scheduled before reconnectHost does not invalidate reconnectHost's pending subscription", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: WebSocketRoute | null = null;
    let bootCount = 0;
    let subCount = 0;
    let configureCount = 0;
    let holdReconnectSub: { resolve: () => void } | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const replyErr = (message: string) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "daemon_error", message } },
            }),
          );

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          return reply({
            sessions: [makeSessionSummary()],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                is_local: false,
                ssh_target: "mini",
                connection_state: "error",
                last_error: "ssh timeout",
              },
            ],
          });
        }
        if (req.type === "configure_ssh_hosts") {
          configureCount += 1;
          return reply({
            hosts: [hostRow("mini")],
          });
        }
        if (req.type === "subscribe_session") {
          subCount += 1;
          if (subCount === 1) {
            return reply(
              makeView(
                "ssh:mini:s1",
                "Remote Session",
                "Status?",
                "Initial Remote v1",
              ),
            );
          }
          if (subCount === 2) {
            // Lag recovery subscribe fails immediately, scheduling a 200ms retry timer.
            return replyErr("lag subscribe failed");
          }
          if (subCount === 3) {
            // Hold reconnectHost()'s subscribe_session open past the 200ms retry timer.
            holdReconnectSub = {
              resolve: () =>
                reply(
                  makeView(
                    "ssh:mini:s1",
                    "Remote Session",
                    "Status?",
                    "Fresh Reconnect v2",
                  ),
                ),
            };
            return;
          }
          return reply(
            makeView(
              "ssh:mini:s1",
              "Remote Session",
              "Status?",
              "Unexpected Retry v3",
            ),
          );
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Initial Remote v1")).toBeVisible();

    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();

    // Trigger lag recovery whose subscribe_session fails and schedules a 200ms retry.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => subCount).toBe(2);

    // Trigger reconnectHost() via the sidebar host reconnect pill before the 200ms timer fires.
    await page
      .getByRole("button", { name: /SSH · mini · error .* Reconnect/ })
      .click();
    await expect.poll(() => configureCount).toBe(1);
    await expect.poll(() => holdReconnectSub !== null).toBe(true);

    // Wait past the 200ms retry timer while reconnectHost()'s subscribe #3 is still in flight.
    await page.waitForTimeout(350);
    expect(subCount).toBe(3);

    // Resolve reconnectHost()'s subscribe #3; it must not have been invalidated by the stale timer.
    holdReconnectSub!.resolve();
    holdReconnectSub = null;

    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);
    expect(subCount).toBe(3);

    // Verify readiness is intact on the reconnected session.
    await page
      .locator('[data-session-id="ssh:mini:s1"]')
      .click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-markdown]")).toBeVisible();
    await page.locator("[data-ctx-copy-markdown]").click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(
              -1,
            ) ?? "",
        ),
      )
      .toContain("Fresh Reconnect v2");
  });

  test("bootstrap and session recovery retries stop permanently after bridge disposal", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const origSetTimeout = window.setTimeout.bind(window);
      const tracker = {
        recording: false,
        scheduledDelays: [] as number[],
      };
      (
        window as unknown as { __retryTimerTracker: typeof tracker }
      ).__retryTimerTracker = tracker;
      window.setTimeout = ((
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
      ) => {
        if (tracker.recording && typeof timeout === "number" && timeout >= 200) {
          tracker.scheduledDelays.push(timeout);
        }
        return origSetTimeout(handler, timeout, ...args);
      }) as typeof window.setTimeout;
    });

    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: WebSocketRoute | null = null;
    let bootCount = 0;
    let subCount = 0;
    let holdLagBoot = false;
    let holdLagSub = false;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) {
            return reply({
              sessions: [makeSessionSummary()],
              archived_recent: [],
              slash_commands: [],
              hosts: [hostRow("mini")],
            });
          }
          // Hold lag bootstrap in flight so bridge disposal rejects it.
          holdLagBoot = true;
          return;
        }
        if (req.type === "subscribe_session") {
          subCount += 1;
          if (subCount === 1) {
            return reply(
              makeView(
                "ssh:mini:s1",
                "Remote Session",
                "Status?",
                "Initial Remote v1",
              ),
            );
          }
          // Hold lag subscribe in flight so bridge disposal rejects it.
          holdLagSub = true;
          return;
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Initial Remote v1")).toBeVisible();

    // Start lag recovery so both get_bootstrap and subscribe_session are in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => holdLagBoot && holdLagSub).toBe(true);

    // Start recording retry timers, then dispose the bridge while both RPCs are pending.
    await page.evaluate(() => {
      const w = window as unknown as {
        __retryTimerTracker: { recording: boolean; scheduledDelays: number[] };
        __ptHeadlessStreamTest?: { disposeBridge: () => void };
      };
      w.__retryTimerTracker.scheduledDelays = [];
      w.__retryTimerTracker.recording = true;
      w.__ptHeadlessStreamTest?.disposeBridge();
    });

    // Wait longer than the initial 200ms + 400ms backoff windows.
    await page.waitForTimeout(700);

    const scheduledAfterDispose = await page.evaluate(
      () =>
        (
          window as unknown as {
            __retryTimerTracker: { scheduledDelays: number[] };
          }
        ).__retryTimerTracker.scheduledDelays,
    );
    expect(scheduledAfterDispose).toEqual([]);
    expect(bootCount).toBe(2);
    expect(subCount).toBe(2);
  });

  test("configure() advances hostsEventEpoch so an older in-flight lag bootstrap does not overwrite newly configured hosts", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const projectPath = "/work/atlas";
    let activeWs: WebSocketRoute | null = null;
    let bootCount = 0;
    let holdLagBoot: { resolve: () => void } | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) {
            return reply({
              sessions: [
                makeSessionSummary({
                  session_key: "ssh:build:s1",
                  session_id: "s1",
                  host_id: "ssh:build",
                  remote_host_label: "build",
                  title: "Build Session",
                  project_path: projectPath,
                }),
              ],
              archived_recent: [],
              slash_commands: [],
              hosts: [
                {
                  ...hostRow("build"),
                  connection_state: "error",
                  last_error: "stale ssh error",
                },
              ],
              client_store: {
                preferences: { ssh_hosts: [{ alias: "build" }] },
              },
            });
          }
          if (bootCount === 2) {
            // Lag bootstrap captured before configure() only knows about `build` in error state,
            // plus a missed fleet session so we can confirm the bootstrap ran.
            holdLagBoot = {
              resolve: () =>
                reply({
                  sessions: [
                    makeSessionSummary({
                      session_key: "ssh:build:s1",
                      session_id: "s1",
                      host_id: "ssh:build",
                      remote_host_label: "build",
                      title: "Build Session",
                      project_path: projectPath,
                    }),
                    makeSessionSummary({
                      session_key: "local:s2",
                      session_id: "s2",
                      host_id: "local",
                      remote_host_label: null,
                      title: "Missed Fleet Session",
                      project_path: projectPath,
                    }),
                  ],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [
                    {
                      ...hostRow("build"),
                      connection_state: "error",
                      last_error: "stale ssh error",
                    },
                  ],
                }),
            };
            return;
          }
        }
        if (req.type === "configure_ssh_hosts") {
          return reply({
            hosts: [hostRow("build"), hostRow("dev")],
          });
        }
        if (req.type === "list_projects") {
          return reply({
            roots: ["~/src"],
            projects: [
              {
                host_id: "local",
                project_path: projectPath,
                project_name: "atlas",
                source: "active",
              },
            ],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView(
              req.session_key,
              "Local Session",
              "Hello",
              "Local reply v1",
            ),
          );
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Local reply v1")).toBeVisible();
    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("stale ssh error");

    // Start lag recovery and hold its get_bootstrap in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => holdLagBoot !== null).toBe(true);

    // Configure a new SSH host `dev` via the UI while lag bootstrap is in flight.
    await page.getByRole("button", { name: "Add project", exact: true }).click();
    const machine = page.locator('[data-host-select][role="combobox"]');
    await machine.click();
    await page
      .locator('[data-pt-select-menu][role="listbox"]')
      .getByRole("option", { name: "Manage SSH hosts…" })
      .click();
    await page.getByLabel("SSH host alias").fill("dev");
    await page.getByRole("button", { name: "Add host", exact: true }).click();
    await expect(machine).toHaveAttribute("data-value", "ssh:dev");
    await page.keyboard.press("Escape");

    // Fresh configure_ssh_hosts response cleared the host error banner.
    await expect(banner).toHaveCount(0);

    // Now resolve the older lag bootstrap containing stale hosts (`build` in error state).
    holdLagBoot!.resolve();
    holdLagBoot = null;

    // Fleet update from bootstrap must apply, while stale hosts must not overwrite freshly configured hosts.
    await expect(page.locator('[data-session-id="local:s2"]')).toBeVisible();
    await expect(page.getByText("Missed Fleet Session")).toBeVisible();
    await expect(banner).toHaveCount(0);
  });
});
