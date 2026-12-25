import { test, expect, type WebSocketRoute } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const hostBinary = process.env.PT_HOST;

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function nextLine(child: ChildProcess, label: string): Promise<string> {
  const lines = createInterface({ input: child.stdout! });
  let timer: NodeJS.Timeout | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(([code]) => {
        throw new Error(`${label} exited early (${code})`);
      }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${label} timeout`)), 15_000);
      }),
    ]);
    return String(line);
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
  }
}

async function startHost(stateDir: string, dataDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

function makeSummary(
  key: string,
  opts: {
    inFlight?: boolean;
    unread?: boolean;
    waiting?: { id: string; kind: string; summary?: string } | null;
    warmExpires?: number;
    error?: string | null;
  } = {},
) {
  return {
    session_key: key,
    host_id: "local",
    remote_host_label: null,
    session_id: key.replace(/^local:/, ""),
    project_path: "/tmp/demo",
    project_name: "demo",
    title: key,
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: !!opts.inFlight,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: opts.waiting ?? null,
      last_completed_turn_id: opts.unread ? `${key}-completed` : undefined,
      unread_completion: !!opts.unread,
      discreet_error: opts.error ?? null,
    },
    warm_cache: opts.warmExpires
      ? {
          state: "warm",
          expires_at_ms: opts.warmExpires,
          last_refreshed_at_ms: opts.warmExpires - 1000,
          cached_tokens: 100,
          model: "test-model",
        }
      : { state: "unknown_or_cold" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

test("I2: notification & prevent-sleep prefs persist across reload and suppression/dedup work", async ({
  page,
}) => {
  test.setTimeout(60_000);
  test.skip(!hostBinary, "Set PT_HOST");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-i2-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  let activeWs: WebSocketRoute | undefined;

  try {
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);
    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      activeWs = ws;
      const server = ws.connectToServer();
      ws.onMessage((raw) => server.send(raw));
      server.onMessage((raw) => ws.send(raw));
    });

    await page.goto(started.bootUrl);
    await expect(page.locator('button[title="Settings"]')).toBeVisible();

    // 0. Appearance modal geometry at 1340x870 and 760x520:
    // no checkbox/select overlaps its caption, sound selector fits horizontally,
    // and prevent-sleep control is reachable/visible inside the modal.
    for (const vp of [
      { width: 1340, height: 870 },
      { width: 760, height: 520 },
    ]) {
      await page.setViewportSize(vp);
      await page.locator('button[title="Settings"]').click();
      const modal = page.locator(".modal.settings-modal");
      await expect(modal).toBeVisible();

      const preventSleep = modal.locator("[data-prevent-sleep]");
      await preventSleep.scrollIntoViewIfNeeded();
      await expect(preventSleep).toBeVisible();

      const geometry = await page.evaluate(() => {
        const modalEl = document.querySelector(".modal.settings-modal")!;
        const modalRect = modalEl.getBoundingClientRect();
        const rows = [
          {
            name: "permissions",
            control: modalEl.querySelector("[data-notif-permissions]")!,
          },
          {
            name: "questions",
            control: modalEl.querySelector("[data-notif-questions]")!,
          },
          {
            name: "sound",
            control: modalEl.querySelector("[data-notif-sound]")!,
          },
          {
            name: "prevent_sleep",
            control: modalEl.querySelector("[data-prevent-sleep]")!,
          },
        ].map(({ name, control }) => {
          const row = control.closest("label")!;
          const caption = row.querySelector("span, small")!;
          const cRect = control.getBoundingClientRect();
          const lRect = caption.getBoundingClientRect();
          return {
            name,
            labelRight: lRect.right,
            controlLeft: cRect.left,
            controlRight: cRect.right,
            controlTop: cRect.top,
            controlBottom: cRect.bottom,
          };
        });
        return {
          viewportHeight: window.innerHeight,
          modalTop: modalRect.top,
          modalBottom: modalRect.bottom,
          modalLeft: modalRect.left,
          modalRight: modalRect.right,
          rows,
        };
      });

      expect(geometry.modalTop).toBeGreaterThanOrEqual(0);
      expect(geometry.modalBottom).toBeLessThanOrEqual(
        geometry.viewportHeight + 1,
      );
      for (const row of geometry.rows) {
        expect(
          row.labelRight,
          `${vp.width}x${vp.height} ${row.name} caption must not overlap control`,
        ).toBeLessThanOrEqual(row.controlLeft + 1);
        expect(
          row.controlRight,
          `${vp.width}x${vp.height} ${row.name} control must fit horizontally inside modal`,
        ).toBeLessThanOrEqual(geometry.modalRight + 1);
        expect(
          row.controlLeft,
          `${vp.width}x${vp.height} ${row.name} control must stay inside modal left edge`,
        ).toBeGreaterThanOrEqual(geometry.modalLeft - 1);
      }
      const sleepRow = geometry.rows.find((r) => r.name === "prevent_sleep")!;
      expect(sleepRow.controlTop).toBeGreaterThanOrEqual(geometry.modalTop - 1);
      expect(sleepRow.controlBottom).toBeLessThanOrEqual(
        geometry.modalBottom + 1,
      );

      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);
    }
    await page.setViewportSize({ width: 1340, height: 870 });

    // 1. Open Appearance modal and verify defaults + update all I2 prefs.
    await page.locator('button[title="Settings"]').click();
    await expect(page.locator("[data-notifications-settings]")).toBeVisible();
    await expect(page.locator('[data-notif-turn-mode="unfocused"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(page.locator("[data-notif-permissions]")).toBeChecked();
    await expect(page.locator("[data-notif-questions]")).toBeChecked();
    await expect(page.locator("[data-notif-sound]")).toHaveValue("default");
    await expect(page.locator("[data-prevent-sleep]")).not.toBeChecked();

    await page.locator('[data-notif-turn-mode="always"]').click();
    await page.locator("[data-notif-permissions]").uncheck();
    await page.locator("[data-notif-sound]").selectOption("Glass");
    await page.locator("[data-prevent-sleep]").check();

    // Wait for save_preferences RPCs to flush, then reload and verify persistence.
    await page.waitForTimeout(250);
    await page.reload();
    await expect(page.locator('button[title="Settings"]')).toBeVisible();
    await page.locator('button[title="Settings"]').click();

    await expect(page.locator('[data-notif-turn-mode="always"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(page.locator("[data-notif-permissions]")).not.toBeChecked();
    await expect(page.locator("[data-notif-questions]")).toBeChecked();
    await expect(page.locator("[data-notif-sound]")).toHaveValue("Glass");
    await expect(page.locator("[data-prevent-sleep]")).toBeChecked();

    // 2. Install notification sink and focus mock to test suppression & dedup.
    await page.evaluate(() => {
      const w = window as unknown as {
        __PT_TEST_FOCUSED__?: boolean;
        __PT_NOTIFS__?: Array<{
          sessionKey: string;
          kind: string;
          tag: string;
          sound?: string;
        }>;
        __PT_NOTIFICATION_SINK__?: (item: {
          sessionKey: string;
          kind: string;
          tag: string;
          sound?: string;
        }) => void;
      };
      w.__PT_TEST_FOCUSED__ = true;
      w.__PT_NOTIFS__ = [];
      document.hasFocus = () => !!w.__PT_TEST_FOCUSED__;
      w.__PT_NOTIFICATION_SINK__ = (item) => {
        w.__PT_NOTIFS__!.push({
          sessionKey: item.sessionKey,
          kind: item.kind,
          tag: item.tag,
          sound: item.sound,
        });
      };
    });

    const pushSessions = (sessions: unknown[]) => {
      activeWs!.send(
        JSON.stringify({
          event: {
            type: "sessions_updated",
            sessions,
            archived_recent: [],
          },
        }),
      );
    };
    const getNotifs = () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __PT_NOTIFS__: Array<{
                sessionKey: string;
                kind: string;
                tag: string;
                sound?: string;
              }>;
            }
          ).__PT_NOTIFS__,
      );

    // Seed an active session and a background session so local:bg stays unfocused.
    pushSessions([
      makeSummary("local:active", { inFlight: true }),
      makeSummary("local:bg", { inFlight: true }),
    ]);
    await page.waitForTimeout(100);

    // Completing the active & visible session is suppressed even under mode="always".
    pushSessions([
      makeSummary("local:active", { inFlight: false, unread: true, warmExpires: 999 }),
      makeSummary("local:bg", { inFlight: true }),
    ]);
    await page.waitForTimeout(100);
    expect((await getNotifs()).length).toBe(0);

    // Completing a background session fires under mode="always" while focused.
    pushSessions([
      makeSummary("local:active", { inFlight: false, unread: true, warmExpires: 999 }),
      makeSummary("local:bg", { inFlight: false, unread: true, warmExpires: 1001 }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(1);
    expect((await getNotifs())[0]).toMatchObject({
      sessionKey: "local:bg",
      kind: "completed",
      sound: "Glass",
    });

    // Replaying the exact same completion event must be deduplicated.
    pushSessions([
      makeSummary("local:active", { inFlight: false, unread: true, warmExpires: 999 }),
      makeSummary("local:bg", { inFlight: false, unread: true, warmExpires: 1001 }),
    ]);
    await page.waitForTimeout(100);
    expect((await getNotifs()).length).toBe(1);

    // Permissions disabled -> permission interrogative suppressed; question interrogative fires.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", {
        waiting: { id: "perm-1", kind: "permission", summary: "Run bash" },
      }),
    ]);
    await page.waitForTimeout(100);
    expect((await getNotifs()).length).toBe(1);

    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", {
        waiting: { id: "q-1", kind: "ask_user_question", summary: "Pick one" },
      }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(2);
    expect((await getNotifs())[1]).toMatchObject({
      sessionKey: "local:bg",
      kind: "interview",
      tag: "local:bg:interview:q-1",
    });

    // Mode "unfocused": suppresses turn completion while focused, fires when unfocused.
    await page.locator('[data-notif-turn-mode="unfocused"]').click();
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg2", { inFlight: true }),
    ]);
    await page.waitForTimeout(50);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg2", { inFlight: false, unread: true, warmExpires: 2002 }),
    ]);
    await page.waitForTimeout(100);
    expect((await getNotifs()).length).toBe(2);

    await page.evaluate(() => {
      (window as unknown as { __PT_TEST_FOCUSED__: boolean }).__PT_TEST_FOCUSED__ =
        false;
    });
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg2", { inFlight: true }),
    ]);
    await page.waitForTimeout(50);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg2", { inFlight: false, unread: true, warmExpires: 3003 }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(3);

    // Mode "off": suppresses turn completion even when unfocused.
    await page.locator('[data-notif-turn-mode="off"]').click();
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg2", { inFlight: true }),
    ]);
    await page.waitForTimeout(50);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg2", { inFlight: false, unread: true, warmExpires: 4004 }),
    ]);
    await page.waitForTimeout(100);
    expect((await getNotifs()).length).toBe(3);

    // 3. Regression: 3 distinct turn completions sharing the EXACT same warm_cache_expires_at
    // must all notify, while replaying the same completion state does NOT duplicate.
    await page.locator('[data-notif-turn-mode="always"]').click();
    await page.evaluate(() => {
      const w = window as unknown as {
        __PT_TEST_FOCUSED__: boolean;
        __PT_NOTIFS__: Array<unknown>;
      };
      w.__PT_TEST_FOCUSED__ = true;
      w.__PT_NOTIFS__ = [];
    });
    const sharedWarmExpires = 777777;
    for (let turn = 1; turn <= 3; turn += 1) {
      pushSessions([
        makeSummary("local:active"),
        makeSummary("local:bg", { inFlight: true, warmExpires: sharedWarmExpires }),
      ]);
      await page.waitForTimeout(40);
      pushSessions([
        makeSummary("local:active"),
        makeSummary("local:bg", {
          inFlight: false,
          unread: true,
          warmExpires: sharedWarmExpires,
        }),
      ]);
      await expect.poll(async () => (await getNotifs()).length).toBe(turn);
      // Replay exact same completion state -> must not duplicate.
      pushSessions([
        makeSummary("local:active"),
        makeSummary("local:bg", {
          inFlight: false,
          unread: true,
          warmExpires: sharedWarmExpires,
        }),
      ]);
      await page.waitForTimeout(60);
      expect((await getNotifs()).length).toBe(turn);
    }
    const distinctTags = new Set((await getNotifs()).map((n) => n.tag));
    expect(distinctTags.size).toBe(3);

    // 4. Regression: consecutive identical failures across separate turns must each
    // notify with distinct tags, while replaying the same failure event is suppressed.
    await page.evaluate(() => {
      const w = window as unknown as {
        __PT_TEST_FOCUSED__: boolean;
        __PT_NOTIFS__: Array<unknown>;
      };
      w.__PT_TEST_FOCUSED__ = true;
      w.__PT_NOTIFS__ = [];
    });
    const repeatedError = "Rate limit exceeded";
    // Turn 1 fails.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: null }),
    ]);
    await page.waitForTimeout(40);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: repeatedError }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(1);
    expect((await getNotifs())[0]).toMatchObject({
      sessionKey: "local:bg",
      kind: "failure",
    });
    // Replay of Turn 1 failure must be suppressed.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: repeatedError }),
    ]);
    await page.waitForTimeout(60);
    expect((await getNotifs()).length).toBe(1);

    // Turn 2 clears error while in flight and fails with the exact same error message.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: null }),
    ]);
    await page.waitForTimeout(40);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: repeatedError }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(2);
    // Replay of Turn 2 failure must be suppressed.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: repeatedError }),
    ]);
    await page.waitForTimeout(60);
    expect((await getNotifs()).length).toBe(2);

    // Turn 3 starts with sticky error still present -> no alert on start, alerts on fail.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: repeatedError }),
    ]);
    await page.waitForTimeout(50);
    expect((await getNotifs()).length).toBe(2);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: repeatedError }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(3);
    // Replay of Turn 3 failure must be suppressed.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: repeatedError }),
    ]);
    await page.waitForTimeout(60);
    expect((await getNotifs()).length).toBe(3);

    const failureNotifs = await getNotifs();
    expect(failureNotifs.every((n) => n.kind === "failure")).toBe(true);
    expect(new Set(failureNotifs.map((n) => n.tag)).size).toBe(3);

    // 4b. Regression: an error observed while in-flight, followed by repeated
    // identical in-flight snapshots and then terminal failure, must fire ONLY ONCE.
    await page.evaluate(() => {
      const w = window as unknown as {
        __PT_TEST_FOCUSED__: boolean;
        __PT_NOTIFS__: Array<unknown>;
      };
      w.__PT_TEST_FOCUSED__ = true;
      w.__PT_NOTIFS__ = [];
    });
    const inFlightError = "Upstream timeout";
    // Start a clean in-flight turn.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: null }),
    ]);
    await page.waitForTimeout(40);
    // Error appears while still in-flight -> fires 1st (and only) notification.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: inFlightError }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(1);
    // Repeated identical in-flight snapshots must NOT clear failureNotified or re-notify.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: inFlightError }),
    ]);
    await page.waitForTimeout(50);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: inFlightError }),
    ]);
    await page.waitForTimeout(50);
    expect((await getNotifs()).length).toBe(1);
    // Terminal snapshot for the same turn/error must remain suppressed.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: inFlightError }),
    ]);
    await page.waitForTimeout(80);
    expect((await getNotifs()).length).toBe(1);
    // Replaying the terminal snapshot must also remain suppressed.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: inFlightError }),
    ]);
    await page.waitForTimeout(60);
    expect((await getNotifs()).length).toBe(1);

    // 4c. Regression: repeated in-flight "Upstream timeout" snapshots followed by a
    // different terminal error ("Turn failed") on the SAME turn must still fire ONLY ONCE,
    // while a subsequent separate turn failing must fire a distinct 2nd alert.
    await page.evaluate(() => {
      const w = window as unknown as {
        __PT_TEST_FOCUSED__: boolean;
        __PT_NOTIFS__: Array<unknown>;
      };
      w.__PT_TEST_FOCUSED__ = true;
      w.__PT_NOTIFS__ = [];
    });
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: null }),
    ]);
    await page.waitForTimeout(40);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: "Upstream timeout" }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(1);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: "Upstream timeout" }),
    ]);
    await page.waitForTimeout(50);
    // Terminal failure has different text ("Turn failed") on the same turn -> must NOT re-notify.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: "Turn failed" }),
    ]);
    await page.waitForTimeout(80);
    expect((await getNotifs()).length).toBe(1);
    // Next distinct turn starts and fails -> MUST fire a 2nd alert.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: true, error: "Turn failed" }),
    ]);
    await page.waitForTimeout(40);
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: "Turn failed" }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(2);

    // 4d. Regression: a previously unseen background session arriving after startup
    // already in terminal failure must notify once (and suppress replays).
    await page.evaluate(() => {
      const w = window as unknown as {
        __PT_TEST_FOCUSED__: boolean;
        __PT_NOTIFS__: Array<unknown>;
      };
      w.__PT_TEST_FOCUSED__ = true;
      w.__PT_NOTIFS__ = [];
    });
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: "Turn failed" }),
      makeSummary("local:new-failed", {
        inFlight: false,
        error: "Crash on boot",
      }),
    ]);
    await expect.poll(async () => (await getNotifs()).length).toBe(1);
    expect((await getNotifs())[0]).toMatchObject({
      sessionKey: "local:new-failed",
      kind: "failure",
    });
    // Replay of the newly discovered failed session must be suppressed.
    pushSessions([
      makeSummary("local:active"),
      makeSummary("local:bg", { inFlight: false, error: "Turn failed" }),
      makeSummary("local:new-failed", {
        inFlight: false,
        error: "Crash on boot",
      }),
    ]);
    await page.waitForTimeout(60);
    expect((await getNotifs()).length).toBe(1);

    // 5. Native notification_activated BridgeEvent routes focus to the target session_key.
    await page.keyboard.press("Escape");
    await expect(page.locator(".modal.settings-modal")).toHaveCount(0);
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "notification_activated",
          session_key: "local:bg",
        },
      }),
    );
    await expect(page.locator(".session.chosen")).toContainText("local:bg");
  } finally {
    stopChild(host);
    await rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("I2: seeded in-flight error suppresses same-turn text changes and terminal replay until a new turn starts", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __PT_TEST_FOCUSED__?: boolean;
      __PT_NOTIFS__?: Array<{ sessionKey: string; kind: string; tag: string }>;
      __PT_NOTIFICATION_SINK__?: (item: {
        sessionKey: string;
        kind: string;
        tag: string;
      }) => void;
    };
    w.__PT_TEST_FOCUSED__ = true;
    w.__PT_NOTIFS__ = [];
    document.hasFocus = () => !!w.__PT_TEST_FOCUSED__;
    w.__PT_NOTIFICATION_SINK__ = (item) => {
      w.__PT_NOTIFS__!.push({
        sessionKey: item.sessionKey,
        kind: item.kind,
        tag: item.tag,
      });
    };
  });

  let activeWs: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/api\/bridge/, (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (!msg.req) return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id: msg.id, res: { ok: true, data } }));
      if (msg.req.type === "get_bootstrap") {
        return reply({
          protocol_version: 1,
          hosts: [
            {
              host_id: "local",
              label: "Local",
              kind: "local",
              status: "connected",
            },
          ],
          sessions: [
            makeSummary("local:active"),
            makeSummary("local:seeded-err", {
              inFlight: true,
              error: "Upstream timeout",
            }),
          ],
          archived_recent: [],
          projects: ["/tmp/demo"],
          client_store: {
            preferences: {
              notifications_turn_mode: "always",
            },
          },
          drafts: {},
          ui_state: { active_session_key: "local:active" },
        });
      }
      if (msg.req.type === "subscribe_session") {
        return reply({
          summary: makeSummary(msg.req.session_key),
          turns: [],
          live_turn: null,
          waiting: null,
          todos: [],
          context_usage: null,
        });
      }
      return reply();
    });
  });

  await page.goto("/");
  await expect(page.locator('button[title="Settings"]')).toBeVisible();

  const pushSessions = (sessions: unknown[]) => {
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions,
          archived_recent: [],
        },
      }),
    );
  };
  const getNotifs = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            __PT_NOTIFS__: Array<{
              sessionKey: string;
              kind: string;
              tag: string;
            }>;
          }
        ).__PT_NOTIFS__,
    );

  // Initial seed must NOT notify.
  await page.waitForTimeout(80);
  expect((await getNotifs()).length).toBe(0);

  // Transient in-flight error clearing ('Upstream timeout' -> null -> 'Provider 502')
  // must stay suppressed while the seeded turn remains in flight.
  pushSessions([
    makeSummary("local:active"),
    makeSummary("local:seeded-err", {
      inFlight: true,
      error: null,
    }),
  ]);
  await page.waitForTimeout(50);
  pushSessions([
    makeSummary("local:active"),
    makeSummary("local:seeded-err", {
      inFlight: true,
      error: "Provider 502",
    }),
  ]);
  await page.waitForTimeout(80);
  expect((await getNotifs()).length).toBe(0);

  // Terminal snapshot with changed error text + replay must stay suppressed.
  pushSessions([
    makeSummary("local:active"),
    makeSummary("local:seeded-err", {
      inFlight: false,
      error: "Turn failed",
    }),
  ]);
  await page.waitForTimeout(80);
  pushSessions([
    makeSummary("local:active"),
    makeSummary("local:seeded-err", {
      inFlight: false,
      error: "Turn failed",
    }),
  ]);
  await page.waitForTimeout(80);
  expect((await getNotifs()).length).toBe(0);

  // Genuine new turn starts (inFlight: false -> true) and fails -> MUST notify once.
  pushSessions([
    makeSummary("local:active"),
    makeSummary("local:seeded-err", {
      inFlight: true,
      error: "Turn failed",
    }),
  ]);
  await page.waitForTimeout(40);
  pushSessions([
    makeSummary("local:active"),
    makeSummary("local:seeded-err", {
      inFlight: false,
      error: "Turn failed",
    }),
  ]);
  await expect.poll(async () => (await getNotifs()).length).toBe(1);
  expect((await getNotifs())[0]).toMatchObject({
    sessionKey: "local:seeded-err",
    kind: "failure",
  });
});
