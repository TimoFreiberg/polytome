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

test.describe("R11 review findings regressions", () => {
  test("connection banner moves below .rs-tabbar in full mode without duplicates and Reconnect remains actionable", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let reconnectHostCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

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
                connection_state: "error",
                last_error: "ssh timeout",
              },
            ],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView("ssh:mini:s1", "Remote Session", "Status?", "Connected once."),
          );
        }
        if (req.type === "configure_ssh_hosts") {
          reconnectHostCalls += 1;
          return reply({
            hosts: [
              {
                host_id: "ssh:mini",
                label: "mini",
                connection_state: "error",
                last_error: "still retrying",
              },
            ],
          });
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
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
    await expect(page.getByText("Connected once.")).toBeVisible();

    const banner = page.locator("[data-connection-banner]");
    await expect(banner).toHaveCount(1);
    await expect(
      page.locator(".workbench-main [data-connection-banner]"),
    ).toHaveCount(1);

    // Open a file tab (split mode): banner still only in .workbench-main.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "README.md", pin: true },
        }),
      );
    });
    const zoomBtn = page.locator("[data-right-sidebar-zoom]");
    await expect(zoomBtn).toBeVisible();
    await expect(banner).toHaveCount(1);
    await expect(
      page.locator(".right-sidebar [data-connection-banner]"),
    ).toHaveCount(0);

    // Maximize right sidebar to full mode: single banner moves below .rs-tabbar.
    await zoomBtn.click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );

    const tabbar = page.locator(".rs-tabbar");
    await expect(tabbar).toBeVisible();
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();
    await expect(
      page.locator(".right-sidebar > [data-connection-banner]"),
    ).toHaveCount(1);
    await expect(
      page.locator(".workbench-main [data-connection-banner]"),
    ).toHaveCount(0);

    const tabbarBox = await tabbar.boundingBox();
    const bannerBox = await banner.boundingBox();
    expect(tabbarBox).not.toBeNull();
    expect(bannerBox).not.toBeNull();
    expect(tabbarBox!.y).toBe(0);
    expect(tabbarBox!.height).toBe(42);
    expect(bannerBox!.y).toBeGreaterThanOrEqual(
      tabbarBox!.y + tabbarBox!.height,
    );

    // Reconnect button works while maximized in full mode.
    await page.locator("[data-connection-reconnect]").click();
    await expect.poll(() => reconnectHostCalls).toBe(1);

    // Open floating composer: banner stays out of .workbench-main.floating and remains single.
    await page.locator("[data-floating-composer-toggle]").click();
    await expect(page.locator(".workbench-main.floating")).toBeVisible();
    await expect(
      page.locator(".workbench-main.floating [data-connection-banner]"),
    ).toHaveCount(0);
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();

    // Restore split mode: banner returns to .workbench-main with no duplicates.
    await zoomBtn.click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "split",
    );
    await expect(banner).toHaveCount(1);
    await expect(
      page.locator(".workbench-main [data-connection-banner]"),
    ).toHaveCount(1);
    await expect(
      page.locator(".right-sidebar [data-connection-banner]"),
    ).toHaveCount(0);
  });

  test("lag recovery and bridge reconnection clear readySubscription until recovery snapshot succeeds", async ({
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
    let subCount = 0;
    let holdSub: {
      resolve: (answer: string) => void;
      reject: (message: string) => void;
    } | null = null;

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
          return reply({
            sessions: [makeSessionSummary()],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          subCount += 1;
          if (subCount === 1) {
            return reply(
              makeView("local:a", "Session A", "Prompt A", "Answer A v1"),
            );
          }
          holdSub = {
            resolve: (ans) =>
              reply(makeView("local:a", "Session A", "Prompt A", ans)),
            reject: (msg) => replyErr(msg),
          };
          return;
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.getByText("Answer A v1")).toBeVisible();

    // Initially ready: Copy as Markdown is available.
    await page.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-markdown]")).toBeVisible();
    await page.keyboard.press("Escape");

    // 1. Trigger bridge_lagged while recovery subscribe_session #2 is held pending.
    expect(activeWs).not.toBeNull();
    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await expect.poll(() => subCount).toBe(2);
    expect(holdSub).not.toBeNull();

    // While lag recovery is pending, Copy as Markdown must be blocked.
    await page.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(page.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await page.keyboard.press("Meta+KeyK");
    const palette = page.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    await palette
      .getByRole("combobox", { name: "Search" })
      .fill("Copy conversation as Markdown");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status")).toContainText(
      "Session transcript is not ready to copy yet.",
    );
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __copiedTexts?: string[] }).__copiedTexts
            ?.length ?? 0,
      ),
    ).toBe(0);

    // 2. Fail recovery #2 -> retry #3 starts; still blocked until #3 resolves.
    const failedSub = holdSub!;
    holdSub = null;
    failedSub.reject("Temporary lag recovery error");
    await expect.poll(() => subCount).toBe(3);

    await page.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Resolve recovery #3 -> Copy as Markdown is restored with fresh v2 transcript.
    holdSub!.resolve("Answer A v2");
    holdSub = null;
    await expect(page.getByText("Answer A v2")).toBeVisible();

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
      .toContain("Answer A v2");

    // 3. Bridge disconnect & reconnect: readySubscription must clear on disconnect and
    // stay cleared until reconnect subscribe_session #4 succeeds.
    activeWs!.close();
    await expect.poll(() => subCount).toBe(4);
    expect(holdSub).not.toBeNull();

    await page.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(page.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await page.keyboard.press("Escape");

    holdSub!.resolve("Answer A v3");
    holdSub = null;
    await expect(page.getByText("Answer A v3")).toBeVisible();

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
      .toContain("Answer A v3");
  });

  test("index.html pre-paint script applies cached theme variant before JS mounts and falls back to OS preference", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    // Block /src/index.tsx so we inspect pure index.html pre-paint state before any app JS runs.
    await page.route("**/src/index.tsx*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "",
      }),
    );

    // 1. Cached "light" on dark OS -> html[data-variant="light"] and white background.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/?pt_token=test");
    await page.evaluate(() => {
      localStorage.setItem("pt:theme-variant", JSON.stringify("light"));
    });
    await page.reload();

    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.variant))
      .toBe("light");
    expect(
      await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    ).toBe("rgb(255, 255, 255)");
    expect(
      await page.evaluate(
        () => getComputedStyle(document.documentElement).backgroundColor,
      ),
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

    // 3. "auto" falls back to OS prefers-color-scheme (light).
    await page.evaluate(() => {
      localStorage.setItem("pt:theme-variant", JSON.stringify("auto"));
    });
    await page.reload();

    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.variant))
      .toBe("light");
    expect(
      await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    ).toBe("rgb(255, 255, 255)");
  });

  test("Shell persists Appearance theme and variant choices via savePrefs across reloads with zero boot flash", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.emulateMedia({ colorScheme: "dark" });

    let holdBootstrap = false;
    let releaseBootstrap: (() => void) | null = null;
    const configuredVariant = "dark";
    const savedPrefs: { theme_id?: string; theme_variant?: string } = {};
    const prefPatches: Array<Record<string, unknown>> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "save_preferences") {
          const patch = (req.preferences ?? {}) as Record<string, unknown>;
          prefPatches.push(patch);
          if (typeof patch.theme_id === "string") {
            if (patch.theme_id.trim()) savedPrefs.theme_id = patch.theme_id;
            else delete savedPrefs.theme_id;
          }
          if (typeof patch.theme_variant === "string") {
            if (patch.theme_variant.trim())
              savedPrefs.theme_variant = patch.theme_variant;
            else delete savedPrefs.theme_variant;
          }
          return reply({ applied: true });
        }
        if (req.type === "get_bootstrap") {
          const sendBoot = () =>
            reply({
              sessions: [],
              archived_recent: [],
              slash_commands: [],
              hosts: [],
              configured_theme_id: "default",
              configured_theme_variant: configuredVariant,
              client_store: {
                prompt_drafts: {},
                interview_drafts: {},
                view_strips: {},
                preferences: {
                  keymap_overrides: {},
                  ssh_hosts: [],
                  ...savedPrefs,
                },
              },
              themes: [
                {
                  id: "default",
                  title: "Default",
                  source: "builtin",
                  dark_tokens: { bg: "#181818", fg: "#dcdcdc" },
                  light_tokens: { bg: "#ffffff", fg: "#1e1e1e" },
                },
                {
                  id: "rose-pine",
                  title: "Rose Pine",
                  source: "builtin",
                  dark_tokens: { bg: "#191724", fg: "#e0def4" },
                  light_tokens: { bg: "#faf4ed", fg: "#575279" },
                },
              ],
            });
          if (holdBootstrap) {
            releaseBootstrap = sendBoot;
            return;
          }
          return sendBoot();
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator("[data-session-empty]")).toBeVisible();
    await expect(page.locator(".shell")).toHaveAttribute("data-variant", "dark");
    await expect(page.locator(".shell")).toHaveAttribute("data-theme", "default");

    // Configured variant "dark" should be cached in localStorage.
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("pt:theme-variant")))
      .toBe(JSON.stringify("dark"));

    // Open Settings -> Appearance and select Light variant + Rose Pine theme.
    await page.keyboard.press("Meta+Comma");
    const lightBtn = page.locator('[data-theme-variant="light"]');
    await expect(lightBtn).toBeVisible();
    await lightBtn.click();
    await page.locator('[data-theme-choice="rose-pine"]').click();

    // Live UI, save_preferences RPC, and boot-cache pt:theme-variant all reflect the persisted choices.
    await expect(page.locator(".shell")).toHaveAttribute("data-variant", "light");
    await expect(page.locator(".shell")).toHaveAttribute("data-theme", "rose-pine");
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("pt:theme-variant")))
      .toBe(JSON.stringify("light"));
    await expect.poll(() => savedPrefs).toEqual({
      theme_variant: "light",
      theme_id: "rose-pine",
    });

    // Reload while holding bootstrap pending: index.html, AppBootSkeleton, and Shell must all agree on "light" + "rose-pine".
    holdBootstrap = true;
    await page.reload();

    const skeleton = page.locator("[data-boot-skeleton]");
    await expect(skeleton).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.dataset.variant),
    ).toBe("light");
    expect(
      await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    ).toBe("rgb(255, 255, 255)");
    await expect(skeleton).toHaveAttribute("data-variant", "light");

    expect(releaseBootstrap).not.toBeNull();
    releaseBootstrap!();
    await expect(skeleton).toHaveCount(0);
    await expect(page.locator(".shell")).toHaveAttribute("data-variant", "light");
    await expect(page.locator(".shell")).toHaveAttribute("data-theme", "rose-pine");

    // Resetting to Polytoken config clears saved prefs via save_preferences and updates pt:theme-variant back to "dark".
    await page.keyboard.press("Meta+Comma");
    await page.locator("[data-theme-reset]").click();
    await expect(page.locator(".shell")).toHaveAttribute("data-variant", "dark");
    await expect(page.locator(".shell")).toHaveAttribute("data-theme", "default");
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("pt:theme-variant")))
      .toBe(JSON.stringify("dark"));
    await expect.poll(() => savedPrefs).toEqual({});
    expect(prefPatches.at(-1)).toEqual({ theme_id: "", theme_variant: "" });
  });
});
