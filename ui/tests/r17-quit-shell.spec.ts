import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

function makeSessionSummary(id: string, title: string) {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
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
    catalog: {
      models: [{ id: "alpha", label: "Alpha Model" }],
      facets: [],
      mcp_servers: [],
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: `Prompt for ${title}` },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 800 },
        final_answer_markdown: `Selectable transcript answer for ${title}.`,
      },
    ],
    interrogatives: [],
    attached: {
      jobs: [],
      todos: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    queued_inputs: [],
    fyi_updates: [],
  };
}

test.describe("R17 Shell dirty-quit guard, theme save errors, and clipboard notice", () => {
  test("save-all-and-quit rechecks dirty buffers after in-flight edits and clean requestQuit confirms immediately", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    const dirtyCounts: number[] = [];
    let confirmQuitCalls = 0;
    let writeCount = 0;
    let releaseFirstWrite: (() => void) | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "First Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [
              {
                id: "default",
                title: "Default",
                source: "builtin",
                dark_tokens: { bg: "#111111", fg: "#eeeeee" },
                light_tokens: { bg: "#ffffff", fg: "#111111" },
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
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "First Session"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "fs_list") {
          return reply({
            entries: [
              {
                name: "notes.txt",
                rel_path: "notes.txt",
                kind: "file",
                size: 12,
                mtime_ms: 1,
              },
            ],
          });
        }
        if (req.type === "fs_read") {
          return reply({
            rel_path: "notes.txt",
            content: "initial text",
            sha256: "sha-initial",
            size: 12,
            truncated: false,
            binary: false,
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1" });
        }
        if (req.type === "fs_write") {
          writeCount += 1;
          const seq = writeCount;
          const finish = () =>
            reply({
              rel_path: "notes.txt",
              sha256: `sha-v${seq}`,
              size: String(req.content ?? "").length,
            });
          if (seq === 1) {
            releaseFirstWrite = finish;
            return;
          }
          return finish();
        }
        if (req.type === "set_dirty_buffer_count") {
          dirtyCounts.push(req.count);
          return reply({ applied: true });
        }
        if (
          req.type === "put_client_store_entry" &&
          req.namespace === "dirty_buffers" &&
          req.value !== null &&
          req.value !== undefined
        ) {
          return ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: {
                  code: "store_error",
                  message: "Recovery persistence unavailable",
                },
              },
            }),
          );
        }
        if (req.type === "confirm_quit") {
          confirmQuitCalls += 1;
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Selectable transcript answer for First Session."),
    ).toBeVisible();

    // 1. Clean requestQuit immediately confirms without opening modal.
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    await expect.poll(() => confirmQuitCalls).toBe(1);
    await expect(page.locator("[data-quit-confirm-modal]")).toHaveCount(0);

    // 2. Open notes.txt and make it dirty.
    await page.keyboard.press("Meta+Shift+KeyE");
    await expect(page.locator('[data-tree-key="notes.txt"]')).toBeVisible();
    await page.locator('[data-tree-key="notes.txt"]').dblclick();
    const cmContent = page.locator(".cm-content").first();
    await expect(cmContent).toBeVisible();
    await cmContent.click();
    await page.keyboard.type(" edited");
    await expect(page.locator('[data-tab-id="fs:notes.txt"]')).toHaveAttribute(
      "data-dirty",
      "true",
    );
    await expect.poll(() => dirtyCounts.at(-1)).toBe(1);

    // 3. Trigger requestQuit and start "Save all & quit".
    bridgeWs!.send(
      JSON.stringify({ event: { type: "menu_action", action: "requestQuit" } }),
    );
    const quitModal = page.locator("[data-quit-confirm-modal]");
    await expect(quitModal).toBeVisible();
    await page.locator("[data-quit-save]").click();

    // Wait for the first fs_write RPC to be in flight.
    await expect.poll(() => releaseFirstWrite !== null).toBe(true);

    // 4. Land a new edit in the CodeMirror editor while the save is still in flight.
    await cmContent.evaluate((el) => {
      const target = el as HTMLElement;
      target.focus();
      const range = document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand("insertText", false, " inflight");
    });

    // Resolve the first in-flight save (returns "saved", but buffer stays dirty!).
    releaseFirstWrite!();
    releaseFirstWrite = null;

    // Quit modal MUST stay open with a clear alert and MUST NOT call confirm_quit.
    const alert = quitModal.locator('[role="alert"]');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Unsaved changes remain");
    await expect(alert).toContainText("notes.txt");
    await expect(quitModal).toBeVisible();
    expect(confirmQuitCalls).toBe(1);

    // 5. Clicking "Save all & quit" again now flushes the remaining edit and confirms quit.
    await page.locator("[data-quit-save]").click();
    await expect(quitModal).toBeHidden();
    await expect.poll(() => confirmQuitCalls).toBe(2);
    expect(writeCount).toBe(2);
  });

  test("failed savePrefs for theme and variant surfaces a visible accessible notice", async ({
    page,
  }) => {
    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "First Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [
              {
                id: "default",
                title: "Default",
                source: "builtin",
                dark_tokens: { bg: "#111111", fg: "#eeeeee" },
                light_tokens: { bg: "#ffffff", fg: "#111111" },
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
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "First Session"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        if (req.type === "save_preferences") {
          return ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "io_error", message: "Disk full" },
              },
            }),
          );
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Selectable transcript answer for First Session."),
    ).toBeVisible();

    // Open Appearance settings.
    await page.keyboard.press("Meta+Comma");
    await expect(page.locator('[data-theme-variant="light"]')).toBeVisible();

    // Failing theme choice save must show visible accessible toast notice.
    const toast = page.locator('.toast[role="status"]');
    await page.locator('[data-theme-choice="rose-pine"]').click();
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not save theme preference");
    await expect(toast).toContainText("Disk full");

    // Failing variant save must also surface a visible accessible toast notice.
    await page.locator('[data-theme-variant="light"]').click();
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not save theme variant");
    await expect(toast).toContainText("Disk full");
  });

  test("project-path copy failure surfaces shared [data-clipboard-notice]", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error("Clipboard blocked")),
        },
      });
      document.execCommand = () => false;
    });

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "First Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [
              {
                id: "default",
                title: "Default",
                source: "builtin",
                dark_tokens: { bg: "#111111", fg: "#eeeeee" },
                light_tokens: { bg: "#ffffff", fg: "#111111" },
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
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "First Session"));
        }
        if (req.type === "session_evidence") {
          return reply({ entries: [] });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Selectable transcript answer for First Session."),
    ).toBeVisible();

    await page
      .locator(".project-head", { hasText: "atlas" })
      .click({ button: "right" });
    await page
      .locator("[data-project-context-menu] [data-copy-project-path]")
      .click();

    const notice = page.locator("[data-clipboard-notice]");
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute("role", "status");
    await expect(notice).toHaveAttribute("aria-live", "polite");
    await expect(notice).toHaveText("Could not copy project path.");
  });
});
