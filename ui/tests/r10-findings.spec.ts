import { test, expect } from "@playwright/test";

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
  extra: Record<string, unknown> = {},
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

function makeSimpleDiff(label: string) {
  return {
    vcs: "jj",
    spec: { kind: "working_copy" },
    spec_label: "@",
    summary: `Diff for ${label}`,
    files: [
      {
        path: "src/app.ts",
        old_path: null,
        status: "modified",
        additions: 1,
        deletions: 0,
        binary: false,
        too_large: false,
        hunks: [
          {
            header: "@@ -1,1 +1,2 @@",
            old_start: 1,
            old_count: 1,
            new_start: 1,
            new_count: 2,
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "const x = 1;" },
              {
                kind: "add",
                old_line: null,
                new_line: 2,
                text: `const label = "${label}";`,
              },
            ],
          },
        ],
      },
    ],
    stats: { files_changed: 1, additions: 1, deletions: 0 },
  };
}

test.describe("R10 review findings regressions", () => {
  test("DiffViewer ignores superseded workspace refresh responses and failures", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });

    type PendingWsReply = {
      resolve: (workspaces: string[]) => void;
      reject: (message: string) => void;
    };
    const pendingWorkspaceReqs: PendingWsReply[] = [];
    let listWorkspacesCalls = 0;

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const replyErr = (message: string) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "vcs_error", message } },
            }),
          );

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              makeSessionSummary({
                session_key: "local:a",
                session_id: "a",
                title: "Diff Race Session",
              }),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView("local:a", "Diff Race Session", "Check diff", "Ready"),
          );
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        if (req.type === "get_vcs_diff") {
          return reply(makeSimpleDiff(req.workspace || "root"));
        }
        if (req.type === "list_vcs_workspaces") {
          listWorkspacesCalls += 1;
          if (listWorkspacesCalls === 1) {
            return reply(["ws-alpha", "ws-beta"]);
          }
          pendingWorkspaceReqs.push({
            resolve: (list) => reply(list),
            reject: (msg) => replyErr(msg),
          });
          return;
        }
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.getByText("Ready")).toBeVisible();

    // Open Diff pane in the right sidebar.
    await p.locator("[data-toggle-drawer]").click();
    await p.locator('[data-rs-action="review"]').dblclick();
    const diffPane = p.locator('[data-pane="jj"] [data-diff-viewer]');
    await expect(diffPane).toBeVisible({ timeout: 15_000 });

    const wsTrigger = diffPane.locator("[data-diff-workspace]");
    await expect(wsTrigger).toBeVisible();

    // Open selector -> fires list_vcs_workspaces #2 (held in flight).
    await wsTrigger.click();
    await expect.poll(() => pendingWorkspaceReqs.length).toBe(1);

    // Manually select "ws-alpha".
    await p.locator('[data-select-value="ws-alpha"]').click();
    await expect(wsTrigger).toHaveAttribute("data-value", "ws-alpha");

    // Re-open selector -> fires list_vcs_workspaces #3 (held in flight).
    await wsTrigger.click();
    await expect.poll(() => pendingWorkspaceReqs.length).toBe(2);

    // Resolve newer #3 first with ["ws-alpha", "ws-gamma"].
    pendingWorkspaceReqs[1]!.resolve(["ws-alpha", "ws-gamma"]);
    await expect(p.locator('[data-select-value="ws-gamma"]')).toBeVisible();

    // Now resolve superseded #2 with a stale list lacking "ws-alpha".
    pendingWorkspaceReqs[0]!.resolve(["ws-stale-only"]);
    // Close and re-check: ws-alpha must remain selected and ws-gamma must remain listed.
    await p.keyboard.press("Escape");
    await expect(wsTrigger).toHaveAttribute("data-value", "ws-alpha");

    // Now test a superseded failure: open selector (#4 held), close & open (#5 held),
    // resolve #5 with ["ws-alpha", "ws-delta"], then reject superseded #4.
    await wsTrigger.click();
    await expect.poll(() => pendingWorkspaceReqs.length).toBe(3);
    await p.keyboard.press("Escape");
    await wsTrigger.click();
    await expect.poll(() => pendingWorkspaceReqs.length).toBe(4);

    pendingWorkspaceReqs[3]!.resolve(["ws-alpha", "ws-delta"]);
    await expect(p.locator('[data-select-value="ws-delta"]')).toBeVisible();

    pendingWorkspaceReqs[2]!.reject("superseded refresh failed");
    await p.waitForTimeout(100);

    await expect(wsTrigger).toHaveAttribute("data-value", "ws-alpha");
    await expect(p.locator('[data-select-value="ws-delta"]')).toBeVisible();
    await expect(p.locator('[data-select-value="ws-stale-only"]')).toHaveCount(0);
  });

  test("Modal Tab and Shift+Tab trap focus cleanly at boundaries when an owned Select is open", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });

    await p.goto("/?demo");
    await expect(p.locator("[data-composer]")).toBeVisible();
    // Open Settings modal -> Notifications tab (contains <Select data-notif-sound>).
    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search" }).fill("preferences");
    await p.keyboard.press("Enter");
    const dialog = p.getByRole("dialog", { name: "Settings" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("tab", { name: "Notifications" }).click();

    const selectTrigger = dialog.locator("[data-notif-sound]");
    await expect(selectTrigger).toBeVisible();

    // 1. Mid-modal: open Select, press Tab -> Select closes and focus moves to next modal control.
    await selectTrigger.click();
    await expect(p.locator("[data-pt-select-menu]")).toBeVisible();
    await p.keyboard.press("Tab");
    await expect(p.locator("[data-pt-select-menu]")).toHaveCount(0);
    await expect(dialog.locator("[data-prevent-sleep]")).toBeFocused();

    // 2. Mid-modal: open Select, press Shift+Tab -> Select closes and focus moves to previous modal control.
    await selectTrigger.click();
    await expect(p.locator("[data-pt-select-menu]")).toBeVisible();
    await p.keyboard.press("Shift+Tab");
    await expect(p.locator("[data-pt-select-menu]")).toHaveCount(0);
    await expect(dialog.locator("[data-notif-questions]")).toBeFocused();

    // Helper to read tabbables inside the modal and check containment.
    const getModalFocusInfo = () =>
      dialog.evaluate((root) => {
        const active = document.activeElement as HTMLElement | null;
        const selector = [
          "a[href]",
          "area[href]",
          "button:not([disabled])",
          "input:not([disabled]):not([type='hidden'])",
          "select:not([disabled])",
          "textarea:not([disabled])",
          "[tabindex]:not([tabindex='-1'])",
        ].join(",");
        const tabbables = Array.from(
          root.querySelectorAll<HTMLElement>(selector),
        ).filter((el) => {
          if (el.tabIndex < 0 || !el.isConnected || el.hidden) return false;
          if (
            (el instanceof HTMLButtonElement ||
              el instanceof HTMLInputElement ||
              el instanceof HTMLSelectElement ||
              el instanceof HTMLTextAreaElement) &&
            el.disabled
          ) {
            return false;
          }
          const st = getComputedStyle(el);
          return st.display !== "none" && st.visibility !== "hidden";
        });
        return {
          insideModal: !!(active && root.contains(active)),
          index: active ? tabbables.indexOf(active) : -1,
          count: tabbables.length,
        };
      });

    // 3. Last-focusable boundary: disable focusables after Select so Select is the last tabbable.
    await dialog.evaluate((root) => {
      const sel = root.querySelector<HTMLElement>("[data-notif-sound]")!;
      const after = root.querySelectorAll<HTMLButtonElement>("[data-prevent-sleep]");
      for (const el of after) {
        el.dataset.testPrevDisabled = String(el.disabled);
        el.disabled = true;
      }
      sel.focus();
    });

    // Open Select at last focusable, press Tab -> closes Select and wraps to index 0 inside modal.
    await selectTrigger.click();
    await expect(p.locator("[data-pt-select-menu]")).toBeVisible();
    await p.keyboard.press("Tab");
    await expect(p.locator("[data-pt-select-menu]")).toHaveCount(0);
    const afterLastTab = await getModalFocusInfo();
    expect(afterLastTab.insideModal).toBe(true);
    expect(afterLastTab.index).toBe(0);

    // Open Select at last focusable, press Shift+Tab -> closes Select and moves to count - 2.
    await selectTrigger.click();
    await expect(p.locator("[data-pt-select-menu]")).toBeVisible();
    await p.keyboard.press("Shift+Tab");
    await expect(p.locator("[data-pt-select-menu]")).toHaveCount(0);
    const afterLastShiftTab = await getModalFocusInfo();
    expect(afterLastShiftTab.insideModal).toBe(true);
    expect(afterLastShiftTab.index).toBe(afterLastShiftTab.count - 2);

    // 4. First-focusable boundary: re-enable trailing control and disable all focusables before Select.
    await dialog.evaluate((root) => {
      const sel = root.querySelector<HTMLElement>("[data-notif-sound]")!;
      const trailing = root.querySelectorAll<HTMLButtonElement>("[data-prevent-sleep]");
      for (const el of trailing) {
        el.disabled = false;
      }
      const selector = "button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])";
      const all = Array.from(root.querySelectorAll<HTMLElement>(selector));
      const idx = all.indexOf(sel);
      for (let i = 0; i < idx; i += 1) {
        const el = all[i]!;
        if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) {
          el.disabled = true;
        } else {
          el.tabIndex = -1;
        }
      }
    });

    // Open Select at first focusable, press Shift+Tab -> closes Select and wraps to last tabbable.
    await selectTrigger.click();
    await expect(p.locator("[data-pt-select-menu]")).toBeVisible();
    await p.keyboard.press("Shift+Tab");
    await expect(p.locator("[data-pt-select-menu]")).toHaveCount(0);
    const afterFirstShiftTab = await getModalFocusInfo();
    expect(afterFirstShiftTab.insideModal).toBe(true);
    expect(afterFirstShiftTab.index).toBe(afterFirstShiftTab.count - 1);

    // Open Select at first focusable, press Tab -> closes Select and moves to index 1.
    await selectTrigger.click();
    await expect(p.locator("[data-pt-select-menu]")).toBeVisible();
    await p.keyboard.press("Tab");
    await expect(p.locator("[data-pt-select-menu]")).toHaveCount(0);
    const afterFirstTab = await getModalFocusInfo();
    expect(afterFirstTab.insideModal).toBe(true);
    expect(afterFirstTab.index).toBe(1);
  });

  test("Copy as Markdown blocks stale cached transcript during pending or failed A -> B -> A resubscription", async ({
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

    let subACount = 0;
    let holdSubA: {
      resolve: (answer: string) => void;
      reject: (message: string) => void;
    } | null = null;

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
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
            subACount += 1;
            if (subACount === 1) {
              return reply(
                makeView("local:a", "Session A", "Prompt A", "Answer A v1"),
              );
            }
            if (subACount === 2) {
              holdSubA = {
                resolve: (ans) =>
                  reply(makeView("local:a", "Session A", "Prompt A", ans)),
                reject: (msg) => replyErr(msg),
              };
              return;
            }
            return reply(
              makeView("local:a", "Session A", "Prompt A", "Answer A v2"),
            );
          }
          return reply(
            makeView("local:b", "Session B", "Prompt B", "Answer B"),
          );
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.getByText("Answer A v1")).toBeVisible();

    // Switch A -> B so A's view remains cached while inactive.
    await p.locator('[data-session-id="local:b"]').click();
    await expect(p.getByText("Answer B")).toBeVisible();

    // Switch B -> A; subscribe_session #2 for A is held pending.
    await p.locator('[data-session-id="local:a"]').click();
    await expect.poll(() => holdSubA !== null).toBe(true);

    // 1. While pending: sidebar context menu must NOT expose Copy as Markdown.
    await p.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(p.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await p.keyboard.press("Escape");

    // Command Palette copy must also refuse stale cached view.
    await p.keyboard.press("Meta+KeyK");
    const palette = p.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    const paletteInput = palette.getByRole("combobox", { name: "Search" });
    await paletteInput.fill("Copy conversation as Markdown");
    await p.keyboard.press("Enter");
    await expect(p.getByRole("status")).toContainText(
      "Session transcript is not ready to copy yet.",
    );
    expect(
      await p.evaluate(
        () =>
          (window as unknown as { __copiedTexts?: string[] }).__copiedTexts
            ?.length ?? 0,
      ),
    ).toBe(0);

    // 2. Fail A's resubscription: still must NOT expose or copy stale cached transcript.
    holdSubA!.reject("Session A temporarily unavailable");
    await expect(p.locator("[data-connection-banner]")).toContainText(
      "Session A temporarily unavailable",
    );

    await p.locator('[data-session-id="local:a"]').click({ button: "right" });
    await expect(p.locator("[data-ctx-copy-session-id]")).toBeVisible();
    await expect(p.locator("[data-ctx-copy-markdown]")).toHaveCount(0);
    await p.keyboard.press("Escape");

    // 3. Switch B -> A again and allow fresh subscription (#3) to succeed.
    await p.locator('[data-session-id="local:b"]').click();
    await expect(p.getByText("Answer B")).toBeVisible();
    await p.locator('[data-session-id="local:a"]').click();
    await expect(p.getByText("Answer A v2")).toBeVisible();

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
      .toContain("Answer A v2");
  });

  test("delayed unsubscribe_session rejection from an old session does not clobber a healthy new subscription", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });

    let rejectUnsubA: ((msg: string) => void) | null = null;

    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const replyErr = (message: string) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "unsubscribe_failed", message } },
            }),
          );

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
        if (req.type === "unsubscribe_session" && req.session_key === "local:a") {
          rejectUnsubA = (msg) => replyErr(msg);
          return;
        }
        if (req.type === "session_evidence") return reply({ entries: [] });
        return reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.getByText("Answer A")).toBeVisible();

    // Switch to Session B; subscribe_session(B) succeeds while unsubscribe_session(A) is still pending.
    await p.locator('[data-session-id="local:b"]').click();
    await expect(p.getByText("Answer B")).toBeVisible();
    await expect.poll(() => rejectUnsubA !== null).toBe(true);

    // Reject the stale unsubscribe for Session A after Session B is already healthy.
    rejectUnsubA!("Stale unsubscribe timeout for Session A");
    await p.waitForTimeout(150);

    // Recovery/error banner must remain clear.
    await expect(p.getByText("Stale unsubscribe timeout for Session A")).toHaveCount(
      0,
    );
    await expect(p.locator("[data-connection-banner]")).toHaveCount(0);
  });
});
