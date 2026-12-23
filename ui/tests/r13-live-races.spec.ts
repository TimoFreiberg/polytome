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

test.describe("R13 live recovery race regressions", () => {
  test("superseded lag recovery success does not clear a newer reconnectHost failure banner or its pending retry", async ({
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
    let hostConnected = false;
    let bootCount = 0;
    let subCount = 0;
    let holdLagBoot: { resolve: () => void } | null = null;
    let holdLagSub: { resolve: (answer: string) => void } | null = null;
    let holdRetrySub: { resolve: (answer: string) => void } | null = null;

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
              connection_state: hostConnected ? "connected" : "error",
              last_error: hostConnected ? null : "ssh timeout",
            },
          ],
        });

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) return reply(bootstrapData());
          if (bootCount === 2) {
            // Lag recovery #1 bootstrap held in flight while reconnectHost supersedes it.
            holdLagBoot = { resolve: () => reply(bootstrapData()) };
            return;
          }
          return reply(bootstrapData());
        }
        if (req.type === "configure_ssh_hosts") {
          hostConnected = true;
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
            // Lag recovery #1 subscribe held in flight.
            holdLagSub = {
              resolve: (ans) =>
                reply(makeView("ssh:mini:s1", "Remote Session", "Status?", ans)),
            };
            return;
          }
          if (subCount === 3) {
            // reconnectHost resubscription fails and schedules a retry.
            return replyErr("Host sync warming up");
          }
          holdRetrySub = {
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
    await expect(banner).toContainText("ssh timeout");

    // Start lag recovery #1 and hold its RPCs in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => holdLagBoot !== null && holdLagSub !== null).toBe(true);

    // Supersede lag recovery #1 with reconnectHost(), whose resubscription fails.
    await page.locator("[data-connection-reconnect]").click();
    await expect.poll(() => subCount).toBe(3);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Host sync warming up");

    // Now resolve the older superseded lag recovery #1 RPCs.
    holdLagBoot!.resolve();
    holdLagSub!.resolve("Stale Lag Recovery v1.5");
    holdLagBoot = null;
    holdLagSub = null;

    // Give the UI a beat to settle; stale recovery must NOT clear the newer banner or render stale data.
    await page.waitForTimeout(80);
    await expect(page.getByText("Stale Lag Recovery v1.5")).toHaveCount(0);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Host sync warming up");

    // reconnectHost's scheduled retry fires (#4) and restores readiness.
    await expect.poll(() => subCount).toBe(4);
    expect(holdRetrySub).not.toBeNull();
    holdRetrySub!.resolve("Retried Remote v2");
    holdRetrySub = null;

    await expect(page.getByText("Retried Remote v2")).toBeVisible();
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
      .toContain("Retried Remote v2");
  });

  test("superseded lag recovery failure does not raise a false banner or invalidate a fresh reconnectHost subscription", async ({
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
    let hostConnected = false;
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

        const bootstrapData = () => ({
          sessions: [makeSessionSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "ssh:mini",
              label: "mini",
              connection_state: hostConnected ? "connected" : "error",
              last_error: hostConnected ? null : "ssh timeout",
            },
          ],
        });

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) return reply(bootstrapData());
          if (bootCount === 2) {
            holdLagBoot = { reject: (msg) => replyErr(msg) };
            return;
          }
          return reply(bootstrapData());
        }
        if (req.type === "configure_ssh_hosts") {
          hostConnected = true;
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
    await expect(banner).toContainText("ssh timeout");

    // Start lag recovery #1 and hold its RPCs in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => holdLagBoot !== null && holdLagSub !== null).toBe(true);

    // Supersede lag recovery #1 with a successful reconnectHost().
    await page.locator("[data-connection-reconnect]").click();
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // Now reject the superseded lag recovery #1 RPCs.
    holdLagSub!.reject("Stale lag sub failure");
    holdLagBoot!.reject("Stale lag boot failure");
    holdLagSub = null;
    holdLagBoot = null;

    // Wait past the 200ms initial retry backoff: failed bootstrap retries independently
    // (bootCount -> 3) without re-subscribing the active session (subCount stays 3)
    // and without leaving a false banner.
    await page.waitForTimeout(350);
    await expect(banner).toHaveCount(0);
    expect(subCount).toBe(3);
    expect(bootCount).toBe(3);

    // Fresh reconnectHost subscription readiness must still be intact.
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

  test("superseded lag recovery failure still honors an explicit bridge_lagged rerun requested after reconnectHost", async ({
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
    let hostConnected = false;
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
              connection_state: hostConnected ? "connected" : "error",
              last_error: hostConnected ? null : "ssh timeout",
            },
          ],
        });

        if (req.type === "get_bootstrap") {
          bootCount += 1;
          if (bootCount === 1) return reply(bootstrapData());
          if (bootCount === 2) {
            holdLagBoot = { reject: (msg) => replyErr(msg) };
            return;
          }
          return reply(bootstrapData());
        }
        if (req.type === "configure_ssh_hosts") {
          hostConnected = true;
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

    // Start lag recovery #1 and hold its RPCs in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => holdLagBoot !== null && holdLagSub !== null).toBe(true);

    // Supersede lag recovery #1 with a successful reconnectHost().
    await page.locator("[data-connection-reconnect]").click();
    await expect(page.getByText("Fresh Reconnect v2")).toBeVisible();
    await expect(banner).toHaveCount(0);

    // Explicitly request another lag recovery while lag recovery #1 is still in flight.
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));

    // Reject the old superseded lag recovery #1 RPCs -> loop must rerun cleanly without surfacing the stale error.
    holdLagSub!.reject("Old superseded lag error");
    holdLagBoot!.reject("Old superseded boot error");
    holdLagSub = null;
    holdLagBoot = null;

    await expect.poll(() => subCount).toBe(4);
    await expect(banner).toHaveCount(0);
    expect(holdRerunSub).not.toBeNull();

    // Resolve the explicit rerun -> fresh snapshot renders and readiness unlocks.
    holdRerunSub!.resolve("Rerun Recovery v3");
    holdRerunSub = null;
    await expect(page.getByText("Rerun Recovery v3")).toBeVisible();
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
      .toContain("Rerun Recovery v3");
  });
});
