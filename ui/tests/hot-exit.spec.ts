import { test, expect, type WebSocketRoute } from "@playwright/test";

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

test.describe("Hot Exit: sub-second dirty buffer persistence, relaunch restore, and zero-popup quit", () => {
  test("persists dirty buffer under <1s, quits with zero modal, restores across reload, and preserves CAS conflict protection", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    const dirtyBuffersStore: Record<string, unknown> = {};
    const workbenchTabsStore: Record<string, unknown> = {};
    let confirmQuitCalls = 0;
    let diskContent = "initial text";
    let diskSha = "sha-initial";
    let lastExpectedSha: string | null | undefined;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string, http_status?: number) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message, http_status } },
            }),
          );

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Hot Exit Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              dirty_buffers: { ...dirtyBuffersStore },
              comment_drafts: {},
              view_strips: {},
              workbench_tabs: { ...workbenchTabsStore },
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
            themes: [
              {
                id: "default",
                title: "Default",
                source: "builtin",
                dark_tokens: { bg: "#111111", fg: "#eeeeee" },
                light_tokens: { bg: "#ffffff", fg: "#111111" },
              },
            ],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Hot Exit Session"));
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
                size: diskContent.length,
                mtime_ms: 1,
              },
            ],
          });
        }
        if (req.type === "fs_read") {
          return reply({
            rel_path: "notes.txt",
            content: diskContent,
            sha256: diskSha,
            size: diskContent.length,
            truncated: false,
            binary: false,
          });
        }
        if (req.type === "fs_watch_start") {
          return reply({ watch_id: "w-1" });
        }
        if (req.type === "put_client_store_entry") {
          if (req.namespace === "dirty_buffers") {
            if (req.value === null) {
              delete dirtyBuffersStore[req.key];
            } else {
              dirtyBuffersStore[req.key] = req.value;
            }
          } else if (req.namespace === "workbench_tabs") {
            if (req.value === null) {
              delete workbenchTabsStore[req.key];
            } else {
              workbenchTabsStore[req.key] = req.value;
            }
          }
          return reply({ saved: true });
        }
        if (req.type === "fs_write") {
          lastExpectedSha = req.expected_sha256;
          if (req.expected_sha256 !== diskSha) {
            return fail("file_conflict", "File changed on disk", 409);
          }
          diskContent = String(req.content ?? "");
          diskSha = "sha-saved";
          return reply({
            rel_path: "notes.txt",
            sha256: diskSha,
            size: diskContent.length,
          });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 1 });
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
      page.getByText("Selectable transcript answer for Hot Exit Session."),
    ).toBeVisible();

    // Open Files pane and notes.txt.
    await page.keyboard.press("Meta+Shift+KeyE");
    const fileRow = page.locator('[data-tree-key="notes.txt"]');
    await expect(fileRow).toBeVisible();
    await fileRow.dblclick();

    const editor = page.locator(".cm-content").first();
    await expect(editor).toBeVisible();
    await expect(editor).toContainText("initial text");

    // Type an edit and verify recovery snapshot persists within <1s.
    await editor.click();
    await page.keyboard.type(" + hot-exit");
    await expect(editor).toContainText("hot-exit");

    await expect
      .poll(() => Object.keys(dirtyBuffersStore).length, { timeout: 1000 })
      .toBe(1);
    const savedKey = Object.keys(dirtyBuffersStore)[0];
    const savedSnap = dirtyBuffersStore[savedKey] as Record<string, unknown>;
    expect(savedSnap.relPath).toBe("notes.txt");
    expect(savedSnap.baseSha256).toBe("sha-initial");
    expect(String(savedSnap.content)).toContain("hot-exit");

    // Trigger requestQuit while buffer is dirty -> ZERO confirmation modal!
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 10 },
      }),
    );
    await expect.poll(() => confirmQuitCalls).toBe(1);
    await expect(page.locator("[data-quit-confirm-modal]")).toHaveCount(0);

    // Simulate external file modification while app was closed, then reload (relaunch).
    diskContent = "changed externally while closed";
    diskSha = "sha-external-v2";

    await page.reload();
    await expect(
      page.getByText("Selectable transcript answer for Hot Exit Session."),
    ).toBeVisible();

    // The restored tab shows the hydrated dirty content (NOT overwritten by disk).
    const restoredEditor = page.locator(".cm-content").first();
    await expect(restoredEditor).toBeVisible();
    await expect(restoredEditor).toContainText("hot-exit");

    // Saving uses the original baseSha256 ("sha-initial") and triggers the CAS conflict banner.
    await restoredEditor.click();
    await page.keyboard.press("Meta+KeyS");
    await expect.poll(() => lastExpectedSha).toBe("sha-initial");
    await expect(page.getByRole("button", { name: "Overwrite" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Compare" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
  });

  test("falls back to warning/save/discard modal when recovery persistence fails on quit", async ({
    page,
  }) => {
    let bridgeWs: WebSocketRoute | null = null;
    let confirmQuitCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code, message } },
            }),
          );

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Disk Full Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              dirty_buffers: {},
              comment_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
            themes: [
              {
                id: "default",
                title: "Default",
                source: "builtin",
                dark_tokens: { bg: "#111111", fg: "#eeeeee" },
                light_tokens: { bg: "#ffffff", fg: "#111111" },
              },
            ],
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Disk Full Session"));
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
        if (
          req.type === "put_client_store_entry" &&
          req.namespace === "dirty_buffers"
        ) {
          return fail("store_error", "No space left on device");
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 1 });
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
      page.getByText("Selectable transcript answer for Disk Full Session."),
    ).toBeVisible();

    await page.keyboard.press("Meta+Shift+KeyE");
    const fileRow = page.locator('[data-tree-key="notes.txt"]');
    await expect(fileRow).toBeVisible();
    await fileRow.dblclick();

    const editor = page.locator(".cm-content").first();
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.type(" unsaved edit");

    // Request quit -> recovery persistence fails -> fallback modal appears!
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 20 },
      }),
    );
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("No space left on device");
    expect(confirmQuitCalls).toBe(0);

    // Discard & quit proceeds with ignorePersistenceFailures.
    await modal.locator("[data-quit-discard]").click();
    await expect.poll(() => confirmQuitCalls).toBe(1);
  });
});
