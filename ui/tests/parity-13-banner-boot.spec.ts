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

function makeView(sessionKey: string, title: string) {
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
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: "Check status" },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 800 },
        final_answer_markdown: "All good.",
      },
    ],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  };
}

test.describe("Parity Check #13: connection banner placement & light-mode boot skeleton", () => {
  test("connection banner sits below workbench-bar, keeps titlebars at y=0, and hides in floating composer", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.routeWebSocket("**/api/bridge*", (ws) => {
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
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Remote Session"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "read_file") {
          return reply({
            rel_path: req.rel_path ?? "README.md",
            content: "# Atlas\n",
            size_bytes: 8,
            truncated: false,
            binary: false,
            mtime_ms: 1,
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("All good.")).toBeVisible();

    const bar = page.locator(".workbench-bar");
    const banner = page.locator("[data-connection-banner]");
    await expect(bar).toBeVisible();
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();

    const barBox = await bar.boundingBox();
    const bannerBox = await banner.boundingBox();
    expect(barBox).not.toBeNull();
    expect(bannerBox).not.toBeNull();
    expect(barBox!.y).toBe(0);
    expect(barBox!.height).toBe(42);
    expect(bannerBox!.y).toBeGreaterThanOrEqual(barBox!.y + barBox!.height);

    // Collapse left sidebar and re-verify workbench-bar stays flush at y=0 and banner stays below it.
    await page.locator("[data-sidebar-toggle]").click();
    await expect(page.locator(".shell")).toHaveAttribute(
      "data-sidebar-open",
      "false",
    );
    const collapsedBarBox = await bar.boundingBox();
    const collapsedBannerBox = await banner.boundingBox();
    expect(collapsedBarBox!.y).toBe(0);
    expect(collapsedBannerBox!.y).toBeGreaterThanOrEqual(
      collapsedBarBox!.y + collapsedBarBox!.height,
    );

    // Open a file tab and maximize right sidebar: .rs-tabbar must stay at y=0 in the 42px band.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "README.md", pin: true },
        }),
      );
    });
    const zoomBtn = page.locator("[data-right-sidebar-zoom]");
    await expect(zoomBtn).toBeVisible();
    await zoomBtn.click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );

    const tabbar = page.locator(".rs-tabbar");
    await expect(tabbar).toBeVisible();
    const tabbarBox = await tabbar.boundingBox();
    expect(tabbarBox).not.toBeNull();
    expect(tabbarBox!.y).toBe(0);
    expect(tabbarBox!.height).toBe(42);

    // In full mode, the single connection banner renders below .rs-tabbar (not inside .workbench-main).
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();
    const fullBannerBox = await banner.boundingBox();
    expect(fullBannerBox).not.toBeNull();
    expect(fullBannerBox!.y).toBeGreaterThanOrEqual(
      tabbarBox!.y + tabbarBox!.height,
    );

    // Open floating composer: .connection-banner must stay out of .workbench-main.floating.
    await page.locator("[data-floating-composer-toggle]").click();
    await expect(page.locator(".workbench-main.floating")).toBeVisible();
    await expect(
      page.locator(".workbench-main.floating [data-connection-banner]"),
    ).toHaveCount(0);
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();
  });

  test("0-session fallback offsets connection banner below 42px titlebar at <=730px viewport and collapsed sidebar", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.setViewportSize({ width: 700, height: 800 });

    let activeWs: WebSocketRoute | null = null;
    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator("[data-session-empty]")).toBeVisible();

    // Ensure sidebar is collapsed if currently open.
    const sidebarOpen = await page
      .locator(".shell")
      .getAttribute("data-sidebar-open");
    if (sidebarOpen === "true") {
      await page.locator("[data-sidebar-toggle]").click();
    }

    // Trigger bridge connection banner on 0-session fallback.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ unexpected: true }));

    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();

    const bannerBox = await banner.boundingBox();
    expect(bannerBox).not.toBeNull();
    expect(bannerBox!.y).toBeGreaterThanOrEqual(42);
  });

  test("AppBootSkeleton respects light colorScheme and cached theme pref, index.html avoids inline dark bg, and user skeleton aligns right", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.emulateMedia({ colorScheme: "light" });

    // Hold get_bootstrap pending so AppBootSkeleton stays mounted for inspection.
    let releaseBootstrap: () => void = () => {};
    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        if (req.type === "get_bootstrap") {
          releaseBootstrap = () =>
            ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: true,
                  data: {
                    sessions: [],
                    archived_recent: [],
                    slash_commands: [],
                    hosts: [],
                  },
                },
              }),
            );
          return;
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data: { applied: true } } }));
      });
    });

    const resp = await page.goto("/?pt_token=test");
    expect(resp).not.toBeNull();
    const html = await resp!.text();
    expect(html).not.toMatch(/<body[^>]*style="[^"]*#181818/i);

    const skeleton = page.locator("[data-boot-skeleton]");
    await expect(skeleton).toBeVisible();
    await expect(skeleton).toHaveAttribute("data-variant", "light");

    const userCard = skeleton.locator(".pt-skeleton-card.is-user");
    await expect(userCard).toBeVisible();
    const alignSelf = await userCard.evaluate(
      (el) => getComputedStyle(el).alignSelf,
    );
    expect(alignSelf).toBe("flex-end");

    const bodyBg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    );
    expect(bodyBg).toBe("rgb(255, 255, 255)");

    releaseBootstrap();
    await expect(skeleton).toHaveCount(0);

    // Also verify cached light theme-variant pref wins even under dark OS colorScheme.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      localStorage.setItem("pt:theme-variant", JSON.stringify("light"));
    });
    await page.reload();
    await expect(skeleton).toBeVisible();
    await expect(skeleton).toHaveAttribute("data-variant", "light");
    releaseBootstrap();
  });
});
