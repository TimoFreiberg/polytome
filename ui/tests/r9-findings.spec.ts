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

function makeView(sessionKey: string, title: string, prompt: string, answer: string, extra: Record<string, unknown> = {}) {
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
        completion: { state: "completed_collapsed", duration_ms: 1200 },
        final_answer_markdown: answer,
      },
    ],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
    ...extra,
  };
}

test.describe("R9 review findings regressions", () => {
  test("snooze until reply captures baseline flags and ignores mid-turn lastActiveAtMs advances", async ({
    page: p,
  }) => {
    const baseTs = 1_700_000_000_000;
    let emit = (_event: unknown) => {};

    const initialSessions = [
      makeSessionSummary({
        session_key: "local:active",
        session_id: "active",
        title: "Active Anchor",
        last_active_at_ms: baseTs,
      }),
      makeSessionSummary({
        session_key: "local:unread",
        session_id: "unread",
        title: "Already Unread",
        activity: { unread_completion: true },
        last_active_at_ms: baseTs,
      }),
      makeSessionSummary({
        session_key: "local:busy",
        session_id: "busy",
        title: "Running Turn",
        activity: { turn_in_flight: true },
        last_active_at_ms: baseTs,
      }),
      makeSessionSummary({
        session_key: "local:errored",
        session_id: "errored",
        title: "Had Error",
        activity: { discreet_error: "Old failure" },
        last_active_at_ms: baseTs,
      }),
    ];

    p.on("pageerror", (err) => {
      throw err;
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      emit = (event) => ws.send(JSON.stringify({ event }));
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: initialSessions,
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, req.session_key, "Hi", "Hello"));
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.locator('[data-session-id="local:unread"]')).toBeVisible();

    const snoozed = p.locator("[data-snoozed-section]");

    // Snooze all 3 sessions "until reply": none should wake immediately on preexisting flags.
    for (const sid of ["local:unread", "local:busy", "local:errored"]) {
      await p.locator(`[data-session-id="${sid}"]`).click({ button: "right" });
      await p.locator("[data-ctx-snooze-reply]").click();
      await expect(snoozed.locator(`[data-session-id="${sid}"]`)).toBeVisible();
    }
    await expect(snoozed.locator("[data-snoozed-count]")).toHaveText("3");

    // Mid-turn lastActiveAtMs advance on local:busy must NOT wake it.
    emit({
      type: "sessions_updated",
      sessions: [
        initialSessions[0],
        initialSessions[1],
        {
          ...initialSessions[2],
          activity: { turn_in_flight: true },
          last_active_at_ms: baseTs + 5_000,
        },
        initialSessions[3],
      ],
      archived_recent: [],
    });
    await expect(snoozed.locator('[data-session-id="local:busy"]')).toBeVisible();
    await expect(snoozed.locator("[data-snoozed-count]")).toHaveText("3");

    // In-flight -> completed transition wakes local:busy while unread/errored remain snoozed.
    emit({
      type: "sessions_updated",
      sessions: [
        initialSessions[0],
        initialSessions[1],
        {
          ...initialSessions[2],
          activity: { turn_in_flight: false },
          last_active_at_ms: baseTs + 9_000,
        },
        initialSessions[3],
      ],
      archived_recent: [],
    });
    await expect(snoozed.locator('[data-session-id="local:busy"]')).toHaveCount(0);
    await expect(snoozed.locator('[data-session-id="local:unread"]')).toBeVisible();
    await expect(snoozed.locator('[data-session-id="local:errored"]')).toBeVisible();

    // New waiting interrogative wakes local:unread; new distinct error wakes local:errored.
    emit({
      type: "sessions_updated",
      sessions: [
        initialSessions[0],
        {
          ...initialSessions[1],
          activity: {
            unread_completion: true,
            waiting_interrogative: {
              id: "q1",
              kind: "permission",
              summary: "Run command",
            },
          },
        },
        {
          ...initialSessions[2],
          activity: { turn_in_flight: false },
          last_active_at_ms: baseTs + 9_000,
        },
        {
          ...initialSessions[3],
          activity: { discreet_error: "New distinct failure" },
        },
      ],
      archived_recent: [],
    });
    await expect(snoozed).toHaveCount(0);
  });

  test("inline rename works inside snoozed rows and auto-expands collapsed Snoozed section", async ({
    page: p,
  }) => {
    const renameCalls: Array<{ session_key: string; title: string }> = [];
    let currentTitle = "Snoozable Task";
    let emit = (_event: unknown) => {};

    p.on("pageerror", (err) => {
      throw err;
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      emit = (event) => ws.send(JSON.stringify({ event }));
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              makeSessionSummary({
                session_key: "local:s1",
                session_id: "s1",
                title: currentTitle,
              }),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView("local:s1", currentTitle, "Prompt", "Answer"));
        }
        if (req.type === "set_title") {
          currentTitle = req.title;
          renameCalls.push({ session_key: req.session_key, title: req.title });
          reply({ applied: true });
          emit({
            type: "sessions_updated",
            sessions: [
              makeSessionSummary({
                session_key: "local:s1",
                session_id: "s1",
                title: currentTitle,
              }),
            ],
            archived_recent: [],
          });
          return;
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.locator('[data-session-id="local:s1"]')).toBeVisible();

    // Snooze the session for 1h.
    await p.locator('[data-session-id="local:s1"]').click({ button: "right" });
    await p.locator("[data-ctx-snooze-1h]").click();

    const snoozed = p.locator("[data-snoozed-section]");
    const snoozedRow = snoozed.locator('[data-session-id="local:s1"]');
    await expect(snoozedRow).toBeVisible();

    // Context-menu Rename renders and focuses the inline rename input inside the snoozed row.
    await snoozedRow.click({ button: "right" });
    await p.locator("[data-ctx-rename]").click();
    const renameInput = snoozedRow.locator("[data-rename-session]");
    await expect(renameInput).toBeVisible();
    await expect(renameInput).toBeFocused();
    await renameInput.fill("Renamed While Snoozed");
    await renameInput.press("Enter");

    await expect(snoozedRow).toContainText("Renamed While Snoozed");
    expect(renameCalls).toContainEqual({
      session_key: "local:s1",
      title: "Renamed While Snoozed",
    });

    // Collapse the Snoozed section, then invoke rename shortcut for the active snoozed session.
    const toggle = snoozed.locator("[data-snoozed-toggle]");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(snoozedRow).toHaveCount(0);

    await p.keyboard.press("Meta+Alt+KeyR");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(snoozedRow.locator("[data-rename-session]")).toBeVisible();
    await expect(snoozedRow.locator("[data-rename-session]")).toBeFocused();
  });

  test("Copy as Markdown in live sidebar context menu is restricted to the active loaded session", async ({
    page: p,
  }) => {
    await p.addInitScript(() => {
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

    p.on("pageerror", (err) => {
      throw err;
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              makeSessionSummary({
                session_key: "local:a",
                session_id: "a",
                title: "Session A",
              }),
              makeSessionSummary({
                session_key: "local:b",
                session_id: "b",
                title: "Session B",
              }),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          if (req.session_key === "local:a") {
            return reply(makeView("local:a", "Session A", "Prompt A", "Answer A"));
          }
          return reply(makeView("local:b", "Session B", "Prompt B", "Answer B"));
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.getByText("Answer A")).toBeVisible();

    // Unopened inactive session B must NOT expose Copy as Markdown.
    await p.locator('[data-session-id="local:b"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(p.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await p.keyboard.press("Escape");

    // Active loaded session A exposes Copy as Markdown and copies fresh transcript.
    await p.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-copy-markdown]")).toBeVisible();
    await p.locator("[data-ctx-copy-markdown]").click();
    await expect
      .poll(() =>
        p.evaluate(
          () =>
            (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(
              -1,
            ) ?? "",
        ),
      )
      .toContain("Answer A");

    // Switch to session B; now session A has a stale cached view and must NOT expose Copy as Markdown.
    await p.locator('[data-session-id="local:b"]').click();
    await expect(p.getByText("Answer B")).toBeVisible();

    await p.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(p.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await p.keyboard.press("Escape");

    // Active session B exposes Copy as Markdown and copies fresh transcript.
    await p.locator('[data-session-id="local:b"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-copy-markdown]")).toBeVisible();
    await p.locator("[data-ctx-copy-markdown]").click();
    await expect
      .poll(() =>
        p.evaluate(
          () =>
            (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(
              -1,
            ) ?? "",
        ),
      )
      .toContain("Answer B");
  });

  test("reconnect recovery clears arbitrary subscription/history error banners while keeping transport errors distinct", async ({
    page: p,
  }) => {
    let connCount = 0;
    let activeWs: WebSocketRoute | null = null;
    let failNextSubscribeB = true;
    let failNextOlder = true;

    p.on("pageerror", (err) => {
      throw err;
    });

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      connCount += 1;
      activeWs = ws;
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const replyErr = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              makeSessionSummary({
                session_key: "local:a",
                session_id: "a",
                title: "Session A",
              }),
              makeSessionSummary({
                session_key: "local:b",
                session_id: "b",
                title: "Session B",
              }),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          if (req.session_key === "local:b" && failNextSubscribeB) {
            failNextSubscribeB = false;
            return replyErr("daemon_restarting", "Daemon restarting for Session B");
          }
          return reply(
            makeView(req.session_key, req.session_key, "Prompt", "Answer", {
              has_older_history: true,
              oldest_history_token: "tok-1",
            }),
          );
        }
        if (req.type === "load_older_history") {
          if (failNextOlder) {
            failNextOlder = false;
            return replyErr("history_locked", "History archive temporarily locked");
          }
          return reply({
            prepended_items: [],
            has_older_history: false,
            oldest_history_token: null,
          });
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.getByText("Answer")).toBeVisible();

    const banner = p.locator("[data-connection-banner]");

    // 1. Trigger an arbitrary subscription error on local:b (does not start with "Bridge lagged").
    await p.locator('[data-session-id="local:b"]').click();
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Daemon restarting for Session B");

    // Drop the WS so automatic reconnect + lag recovery runs and succeeds.
    expect(activeWs).not.toBeNull();
    activeWs!.close();

    await expect.poll(() => connCount).toBeGreaterThanOrEqual(2);
    await expect(banner).toBeHidden({ timeout: 5000 });

    // 2. Trigger an arbitrary load_older_history error, then verify reconnect recovery clears it.
    await p.getByRole("button", { name: "Load older history" }).click();
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("History archive temporarily locked");

    activeWs!.close();
    await expect.poll(() => connCount).toBeGreaterThanOrEqual(3);
    await expect(banner).toBeHidden({ timeout: 5000 });

    // 3. Transport protocol failure is tracked separately and NOT swallowed by bridge_lagged recovery.
    activeWs!.send(JSON.stringify({ unexpected: true }));
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Unknown bridge message");

    activeWs!.send(JSON.stringify({ event: { type: "bridge_lagged" } }));
    await p.waitForTimeout(300);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Unknown bridge message");
  });
});
