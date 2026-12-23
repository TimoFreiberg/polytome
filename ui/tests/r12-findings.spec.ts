import { test, expect, type WebSocketRoute } from "@playwright/test";

function makeSessionSummary(overrides: Record<string, unknown> = {}) {
  return {
    session_key: "local:a",
    session_id: "a",
    host_id: "local",
    title: "Session A",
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

test.describe("R12 review findings regressions", () => {
  test("external theme-boot.js sets cached variant before JS mounts under strict script-src 'self' CSP with zero CSP errors", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => {
      throw err;
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    const prodCsp =
      "default-src 'self'; connect-src 'self' ws://127.0.0.1:5265; frame-src http://127.0.0.1:*; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'none'; object-src 'none'; base-uri 'none'";

    let bootScriptStatus = 0;
    page.on("response", (res) => {
      if (new URL(res.url()).pathname === "/theme-boot.js") {
        bootScriptStatus = res.status();
      }
    });

    // Inject production pt-headless-host CSP on the HTML document.
    await page.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.pathname.startsWith("/src/index.tsx")) {
        return route.fulfill({
          status: 200,
          contentType: "application/javascript",
          body: "",
        });
      }
      if (req.resourceType() === "document") {
        const response = await route.fetch();
        const headers = {
          ...response.headers(),
          "content-security-policy": prodCsp,
        };
        return route.fulfill({ response, headers });
      }
      return route.continue();
    });

    // 1. Cached "light" on dark OS -> html[data-variant="light"] and white background.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/?pt_token=test");
    await page.evaluate(() => {
      localStorage.setItem("pt:theme-variant", JSON.stringify("light"));
    });
    await page.reload();

    expect(bootScriptStatus).toBe(200);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.variant))
      .toBe("light");
    expect(
      await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    ).toBe("rgb(255, 255, 255)");

    // 2. Cached "dark" on light OS -> html[data-variant="dark"] and dark background.
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => {
      localStorage.setItem("pt:theme-variant", JSON.stringify("dark"));
    });
    await page.reload();

    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.variant))
      .toBe("dark");
    expect(
      await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    ).toBe("rgb(24, 24, 24)");

    expect(consoleErrors).toEqual([]);
  });

  test("stale in-flight initial subscription cannot restore readiness after bridge_lagged starts recovery", async ({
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
    const pendingSubs: Array<{
      resolve: (answer: string) => void;
    }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary()],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          pendingSubs.push({
            resolve: (ans) =>
              reply(makeView("local:a", "Session A", "Prompt A", ans)),
          });
          return;
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator('[data-session-id="local:a"]')).toBeVisible();
    await expect.poll(() => pendingSubs.length).toBe(1);

    // Bridge lags while initial subscribe_session #1 is still in flight.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => pendingSubs.length).toBe(2);

    // Resolve the stale pre-lag subscription #1 while recovery #2 is still pending.
    pendingSubs[0].resolve("Stale Answer v1");

    // Give the UI a beat to process the stale message, then assert it was ignored.
    await page.waitForTimeout(100);
    await expect(page.getByText("Stale Answer v1")).toHaveCount(0);
    await page.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(page.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Now resolve the recovery subscription #2 -> transcript renders and Copy as Markdown unlocks.
    pendingSubs[1].resolve("Fresh Recovery Answer v2");
    await expect(page.getByText("Fresh Recovery Answer v2")).toBeVisible();

    await page.locator('[data-session-id="local:a"]').click({ button: "right" });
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
      .toContain("Fresh Recovery Answer v2");
  });

  test("failed resubscription in reconnectHost keeps error banner visible and automatically recovers readiness on retry", async ({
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

    let hostConnected = false;
    let subCount = 0;
    let holdRetrySub: { resolve: (answer: string) => void } | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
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
          return reply({
            sessions: [
              makeSessionSummary({
                session_key: "ssh:mini:s1",
                session_id: "s1",
                host_id: "ssh:mini",
                remote_host_label: "mini",
                title: "Remote Session",
              }),
            ],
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
            // Resubscription immediately after host reconnect fails while host is already reported connected.
            return replyErr("Daemon warming up");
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

    // Click Reconnect -> host becomes "connected", but subscribe_session #2 fails.
    await page.locator("[data-connection-reconnect]").click();
    await expect.poll(() => subCount).toBe(2);

    // Banner must stay visible with the sync failure even though host is connected.
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Daemon warming up");

    // Automatic recovery retry fires (#3) and Copy as Markdown stays disabled until #3 succeeds.
    await expect.poll(() => subCount).toBe(3);
    expect(holdRetrySub).not.toBeNull();

    await page
      .locator('[data-session-id="ssh:mini:s1"]')
      .click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(page.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Resolve automatic retry #3 -> banner clears and Copy as Markdown is restored.
    holdRetrySub!.resolve("Recovered Remote v2");
    holdRetrySub = null;
    await expect(page.getByText("Recovered Remote v2")).toBeVisible();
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
      .toContain("Recovered Remote v2");
  });
});
