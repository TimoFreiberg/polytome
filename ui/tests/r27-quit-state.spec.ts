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
        final_answer_markdown: `Transcript answer for ${title}.`,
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

test.describe("R27 quit generation threading, timeout escape path, and separate discard consent", () => {
  test("threads probe_gen through requestQuit -> ack_quit_probe -> confirm_quit and coalesces repeated Cmd+Q", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let releaseSlowPrefWrite: (() => void) | null = null;
    const ackedProbeGens: Array<number | undefined> = [];
    const confirmedProbeGens: Array<number | undefined> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Gen Threading Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              preferences: { theme_id: "polytome-dark" },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Gen Threading Session"));
        }
        if (req.type === "save_preferences") {
          releaseSlowPrefWrite = () => reply({ applied: true });
          return;
        }
        if (req.type === "ack_quit_probe") {
          ackedProbeGens.push(req.probe_gen);
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 0 });
        }
        if (req.type === "confirm_quit") {
          confirmedProbeGens.push(req.probe_gen);
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Gen Threading Session."),
    ).toBeVisible();

    // Start a slow preference write so quit draining is in flight.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // First Cmd+Q carries probe_gen: 42.
    expect(bridgeWs).not.toBeNull();
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 42 },
      }),
    );
    await expect.poll(() => ackedProbeGens.length).toBe(1);
    expect(ackedProbeGens).toEqual([42]);
    expect(confirmedProbeGens).toEqual([]);

    // Repeated Cmd+Q while confirmingQuit is in flight coalesces with same probe_gen: 42.
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 42 },
      }),
    );
    await expect.poll(() => ackedProbeGens.length).toBe(2);
    expect(ackedProbeGens).toEqual([42, 42]);
    expect(confirmedProbeGens).toEqual([]);

    // Release slow write -> single confirm_quit with probe_gen: 42.
    releaseSlowPrefWrite!();
    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([42]);
    expect(pageErrors).toEqual([]);
  });

  test("stuck persistence write timeout opens persistence-error quit modal with Discard & quit escape path", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let stuckPrefWriteStarted = false;
    const confirmedProbeGens: Array<number | undefined> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Timeout Escape Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              preferences: { theme_id: "polytome-dark" },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Timeout Escape Session"));
        }
        if (req.type === "save_preferences") {
          // Intentionally never resolve to simulate a stuck write.
          stuckPrefWriteStarted = true;
          return;
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 11 });
        }
        if (req.type === "confirm_quit") {
          confirmedProbeGens.push(req.probe_gen);
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Timeout Escape Session."),
    ).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => stuckPrefWriteStarted).toBe(true);

    // Request quit while write is permanently stuck.
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 11 },
      }),
    );

    // After the 5s write-drain timeout, persistence-error quit modal MUST open.
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await expect(modal).toContainText("Timed out waiting for pending settings");
    expect(confirmedProbeGens).toEqual([]);

    // Clicking "Discard & quit" bypasses the stuck write and sends confirm_quit immediately.
    await page.locator("[data-quit-discard]").click();
    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([11]);
    expect(pageErrors).toEqual([]);
  });

  test("discarding dirty files does not suppress unseen persistence failures and retains failures on confirm error", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let failNextConfirmQuit = true;
    const confirmedProbeGens: Array<number | undefined> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Separate Consent Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              preferences: { theme_id: "polytome-dark" },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Separate Consent Session"));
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
        if (req.type === "put_client_store_entry") {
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
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 21 });
        }
        if (req.type === "confirm_quit") {
          confirmedProbeGens.push(req.probe_gen);
          if (failNextConfirmQuit) {
            failNextConfirmQuit = false;
            return ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: false,
                  error: { code: "quit_blocked", message: "Transient quit error" },
                },
              }),
            );
          }
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Separate Consent Session."),
    ).toBeVisible();

    // 1. Trigger a background draft persistence failure ("Disk full").
    const composer = page.locator("[data-composer]").first();
    await composer.click();
    await page.keyboard.type("draft that fails to save");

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

    // 3. Request quit -> file-only dirty modal opens first (unseen persistence failure).
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 21 },
      }),
    );
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("notes.txt");
    await expect(modal).not.toContainText("Disk full");

    // 4. Clicking "Discard & quit" discards dirty files ONLY and MUST transition to the
    // persistence-failure modal instead of silently calling confirm_quit!
    await page.locator("[data-quit-discard]").click();
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Disk full");
    expect(confirmedProbeGens).toEqual([]);

    // 5. Explicitly clicking "Discard & quit" on the persistence modal attempts confirm_quit,
    // which fails once ("Transient quit error") -> failures MUST be retained!
    await page.locator("[data-quit-discard]").click();
    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([21]);

    // 6. Next requestQuit MUST still surface "Disk full" because the prior confirm_quit failed!
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 22 },
      }),
    );
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Disk full");
    expect(confirmedProbeGens).toEqual([21]);

    // 7. Explicitly clicking "Discard & quit" again now succeeds with probe_gen: 22.
    await page.locator("[data-quit-discard]").click();
    await expect.poll(() => confirmedProbeGens.length).toBe(2);
    expect(confirmedProbeGens).toEqual([21, 22]);
    expect(pageErrors).toEqual([]);
  });

  test("Save all & quit retries failed draft write after storage recovers and completes confirm_quit", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let failDraftWrites = true;
    const savedDraftPayloads: Array<{ key: string; value: unknown }> = [];
    const confirmedProbeGens: Array<number | undefined> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      bridgeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Retry Draft Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            client_store: {
              preferences: { theme_id: "polytome-dark" },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Retry Draft Session"));
        }
        if (req.type === "put_client_store_entry") {
          if (failDraftWrites) {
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
          savedDraftPayloads.push({ key: req.key, value: req.value });
          return reply({ applied: true });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 31 });
        }
        if (req.type === "confirm_quit") {
          confirmedProbeGens.push(req.probe_gen);
          return reply({ applied: true });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Retry Draft Session."),
    ).toBeVisible();

    // 1. Type a draft; background persistence fails ("Disk full").
    const composer = page.locator("[data-composer]").first();
    await composer.click();
    await page.keyboard.type("recovered draft text");

    // 2. Request quit -> flushes draft, fails with "Disk full", opens persistence modal.
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 31 },
      }),
    );
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Disk full");
    expect(confirmedProbeGens).toEqual([]);
    expect(savedDraftPayloads).toEqual([]);

    // 3. Storage recovers, then user clicks "Save all & quit".
    failDraftWrites = false;
    await page.locator("[data-quit-save]").click();

    // 4. Retried draft write succeeds with the retained payload and confirm_quit completes.
    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([31]);
    expect(
      savedDraftPayloads.some(
        (entry) =>
          entry.key === "local:s1" &&
          JSON.stringify(entry.value).includes("recovered draft text"),
      ),
    ).toBe(true);
    expect(pageErrors).toEqual([]);
  });
});
