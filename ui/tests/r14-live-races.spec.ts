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

test.describe("R14 live recovery race regressions", () => {
  test("pending lag bootstrap still applies fleet updates after reconnectHost supersedes session recovery without clobbering newer hosts", async ({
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
    let holdLagBoot: { resolve: () => void } | null = null;
    let holdLagSub: { resolve: (answer: string) => void } | null = null;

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
              hosts: [
                {
                  host_id: "ssh:mini",
                  label: "mini",
                  connection_state: "error",
                  last_error: "ssh timeout",
                },
              ],
            });
          }
          if (bootCount === 2) {
            // Lag recovery bootstrap returns missed fleet session + stale host error.
            holdLagBoot = {
              resolve: () =>
                reply({
                  sessions: [
                    makeSessionSummary(),
                    makeSessionSummary({
                      session_key: "local:s2",
                      session_id: "s2",
                      host_id: "local",
                      remote_host_label: null,
                      title: "Missed Fleet Session",
                    }),
                  ],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [
                    {
                      host_id: "ssh:mini",
                      label: "mini",
                      connection_state: "error",
                      last_error: "stale ssh timeout",
                    },
                  ],
                }),
            };
            return;
          }
          return reply({
            sessions: [makeSessionSummary()],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "connected",
                last_error: null,
              },
            ],
          });
        }
        if (req.type === "configure_ssh_hosts") {
          return reply({
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "connected",
                last_error: null,
              },
            ],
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
            holdLagSub = {
              resolve: (ans) =>
                reply(makeView("ssh:mini:s1", "Remote Session", "Status?", ans)),
            };
            return;
          }
          return reply(
            makeView(
              "ssh:mini:s1",
              "Remote Session",
              "Status?",
              "Fresh Reconnect v2",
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
    await expect(banner).toContainText("ssh timeout");

    // Start lag recovery and hold both RPCs in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect
      .poll(() => holdLagBoot !== null && holdLagSub !== null)
      .toBe(true);

    // Supersede session recovery with reconnectHost().
    await page.locator("[data-connection-reconnect]").click();
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // Resolve the pending lag bootstrap and superseded lag subscribe.
    holdLagBoot!.resolve();
    holdLagSub!.resolve("Stale Lag Recovery v1.5");
    holdLagBoot = null;
    holdLagSub = null;

    // Missed fleet session from bootstrap must apply, while newer host state and session view stay intact.
    await expect(page.locator('[data-session-id="local:s2"]')).toBeVisible();
    await expect(page.getByText("Missed Fleet Session")).toBeVisible();
    await expect(banner).toHaveCount(0);
    await expect(page.getByText("Stale Lag Recovery v1.5")).toHaveCount(0);
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();

    // Fresh reconnectHost subscription readiness must remain intact.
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

  test("failed lag bootstrap retries independently after reconnectHost without re-subscribing the active session", async ({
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
    let holdLagBoot: { reject: (msg: string) => void } | null = null;
    let holdLagSub: { reject: (msg: string) => void } | null = null;
    let holdRetryBoot: { resolve: () => void } | null = null;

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
              hosts: [
                {
                  host_id: "ssh:mini",
                  label: "mini",
                  connection_state: "error",
                  last_error: "ssh timeout",
                },
              ],
            });
          }
          if (bootCount === 2) {
            holdLagBoot = { reject: (msg) => replyErr(msg) };
            return;
          }
          holdRetryBoot = {
            resolve: () =>
              reply({
                sessions: [
                  makeSessionSummary(),
                  makeSessionSummary({
                    session_key: "local:s2",
                    session_id: "s2",
                    host_id: "local",
                    remote_host_label: null,
                    title: "Recovered Fleet Session",
                  }),
                ],
                archived_recent: [],
                slash_commands: [],
                hosts: [
                  {
                    host_id: "ssh:mini",
                    label: "mini",
                    connection_state: "connected",
                    last_error: null,
                  },
                ],
              }),
          };
          return;
        }
        if (req.type === "configure_ssh_hosts") {
          return reply({
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "connected",
                last_error: null,
              },
            ],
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
            holdLagSub = { reject: (msg) => replyErr(msg) };
            return;
          }
          return reply(
            makeView(
              "ssh:mini:s1",
              "Remote Session",
              "Status?",
              "Fresh Reconnect v2",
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

    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect
      .poll(() => holdLagBoot !== null && holdLagSub !== null)
      .toBe(true);

    // Supersede session recovery with reconnectHost().
    await page.locator("[data-connection-reconnect]").click();
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // Reject both lag RPCs: session failure is superseded, bootstrap failure retries independently.
    holdLagSub!.reject("Superseded lag sub failure");
    holdLagBoot!.reject("Transient bootstrap outage");
    holdLagSub = null;
    holdLagBoot = null;

    await expect.poll(() => bootCount).toBe(3);
    expect(subCount).toBe(3);
    expect(holdRetryBoot).not.toBeNull();

    holdRetryBoot!.resolve();
    holdRetryBoot = null;

    await expect(page.locator('[data-session-id="local:s2"]')).toBeVisible();
    await expect(page.getByText("Recovered Fleet Session")).toBeVisible();
    await expect(banner).toHaveCount(0);
    expect(subCount).toBe(3);

    // Active session subscription readiness stayed intact throughout the bootstrap retry.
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

  test("lag event queued before a successful reconnectHost does not rerun session recovery or invalidate readiness, while still syncing bootstrap", async ({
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
    let holdLagBoot: { reject: (msg: string) => void } | null = null;
    let holdLagSub: { reject: (msg: string) => void } | null = null;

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
              hosts: [
                {
                  host_id: "ssh:mini",
                  label: "mini",
                  connection_state: "error",
                  last_error: "ssh timeout",
                },
              ],
            });
          }
          if (bootCount === 2) {
            holdLagBoot = { reject: (msg) => replyErr(msg) };
            return;
          }
          return reply({
            sessions: [
              makeSessionSummary(),
              makeSessionSummary({
                session_key: "local:s2",
                session_id: "s2",
                host_id: "local",
                remote_host_label: null,
                title: "Pre-Reconnect Lag Fleet Session",
              }),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "connected",
                last_error: null,
              },
            ],
          });
        }
        if (req.type === "configure_ssh_hosts") {
          return reply({
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "connected",
                last_error: null,
              },
            ],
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
            holdLagSub = { reject: (msg) => replyErr(msg) };
            return;
          }
          if (subCount === 3) {
            return reply(
              makeView(
                "ssh:mini:s1",
                "Remote Session",
                "Status?",
                "Fresh Reconnect v2",
              ),
            );
          }
          // If a stale pre-reconnect lag rerun mistakenly fired, fail it loudly.
          return replyErr("Unexpected stale lag rerun");
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Initial Remote v1")).toBeVisible();

    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();

    // Start lag recovery #1 and hold its RPCs in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect
      .poll(() => holdLagBoot !== null && holdLagSub !== null)
      .toBe(true);

    // Queue lag event #2 BEFORE reconnectHost().
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));

    // Now reconnectHost() succeeds and supersedes both lag #1 and queued lag #2 for session recovery.
    await page.locator("[data-connection-reconnect]").click();
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // Settle lag #1 RPCs with errors.
    holdLagSub!.reject("Old lag sub error");
    holdLagBoot!.reject("Old lag boot error");
    holdLagSub = null;
    holdLagBoot = null;

    // Bootstrap still syncs for the pre-reconnect lag event, without rerunning session recovery.
    await expect(page.locator('[data-session-id="local:s2"]')).toBeVisible();
    await expect(
      page.getByText("Pre-Reconnect Lag Fleet Session"),
    ).toBeVisible();

    // Wait past retry backoff to confirm no session rerun fired and no false banner appeared.
    await page.waitForTimeout(350);
    expect(subCount).toBe(3);
    expect(bootCount).toBe(3);
    await expect(banner).toHaveCount(0);

    // Fresh reconnectHost subscription readiness must remain intact.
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

  test("lag event queued after reconnectHost still reruns session recovery even when an earlier pre-reconnect lag was superseded", async ({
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
    let holdLagBoot: { reject: (msg: string) => void } | null = null;
    let holdLagSub: { reject: (msg: string) => void } | null = null;
    let holdRerunSub: { resolve: (answer: string) => void } | null = null;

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

        const bootstrapData = () => ({
          sessions: [makeSessionSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "ssh:mini",
              label: "mini",
              connection_state: "connected",
              last_error: null,
            },
          ],
        });

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) {
            return reply({
              sessions: [makeSessionSummary()],
              archived_recent: [],
              slash_commands: [],
              hosts: [
                {
                  host_id: "ssh:mini",
                  label: "mini",
                  connection_state: "error",
                  last_error: "ssh timeout",
                },
              ],
            });
          }
          if (bootCount === 2) {
            holdLagBoot = { reject: (msg) => replyErr(msg) };
            return;
          }
          return reply(bootstrapData());
        }
        if (req.type === "configure_ssh_hosts") {
          return reply({
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "connected",
                last_error: null,
              },
            ],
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
            holdLagSub = { reject: (msg) => replyErr(msg) };
            return;
          }
          if (subCount === 3) {
            return reply(
              makeView(
                "ssh:mini:s1",
                "Remote Session",
                "Status?",
                "Fresh Reconnect v2",
              ),
            );
          }
          holdRerunSub = {
            resolve: (ans) =>
              reply(makeView("ssh:mini:s1", "Remote Session", "Status?", ans)),
          };
          return;
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Initial Remote v1")).toBeVisible();

    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toBeVisible();

    // Start lag #1 and queue lag #2 before reconnectHost().
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect
      .poll(() => holdLagBoot !== null && holdLagSub !== null)
      .toBe(true);
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));

    // reconnectHost() succeeds.
    await page.locator("[data-connection-reconnect]").click();
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // Queue lag #3 AFTER reconnectHost().
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));

    // Settle lag #1 with errors -> lag #3 must still trigger a clean session recovery rerun.
    holdLagSub!.reject("Old lag sub error");
    holdLagBoot!.reject("Old lag boot error");
    holdLagSub = null;
    holdLagBoot = null;

    await expect.poll(() => subCount).toBe(4);
    await expect(banner).toHaveCount(0);
    expect(holdRerunSub).not.toBeNull();

    holdRerunSub!.resolve("Post-Reconnect Lag v3");
    holdRerunSub = null;
    await expect(page.getByText("Post-Reconnect Lag v3")).toBeVisible();
    await expect(banner).toHaveCount(0);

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
      .toContain("Post-Reconnect Lag v3");
  });
});
