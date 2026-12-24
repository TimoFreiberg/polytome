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

  test("cancelling a failed SSH host edit clears its retry so clean quit does not persist it", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let failSshWrites = true;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];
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
            sessions: [makeSessionSummary("s1", "SSH Cancel Clean Quit")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "SSH Cancel Clean Quit"));
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          if (failSshWrites) {
            return ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: false,
                  error: { code: "io_error", message: "SSH storage unavailable" },
                },
              }),
            );
          }
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 41 });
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
      page.getByText("Transcript answer for SSH Cancel Clean Quit."),
    ).toBeVisible();

    // 1. Open Settings -> SSH Hosts, edit prod-box -> prod-renamed, and fail the save.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await settingsModal.locator('[data-host-edit="prod-box"]').click();
    const aliasInput = settingsModal.locator("[data-host-select-form] input");
    await aliasInput.fill("prod-renamed");
    await settingsModal.locator('[data-host-select-form] button[type="submit"]').click();

    await expect(settingsModal.locator(".host-form-note")).toContainText(
      "SSH storage unavailable",
    );
    expect(configureCalls).toHaveLength(1);
    expect(configureCalls[0]!.hosts).toEqual([{ alias: "prod-renamed" }]);

    // 2. User cancels the failed SSH host edit.
    await settingsModal.locator("[data-host-cancel-edit]").click();
    await expect(settingsModal.locator("[data-host-cancel-edit]")).toHaveCount(0);

    // 3. Storage recovers and user triggers quit -> completes cleanly without retrying SSH edit.
    failSshWrites = false;
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 41 },
      }),
    );

    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([41]);
    await expect(page.locator("[data-quit-confirm-modal]")).toHaveCount(0);
    expect(configureCalls).toHaveLength(1);
    expect(pageErrors).toEqual([]);
  });

  test("Save all & quit retries other failed writes without re-applying a cancelled SSH host edit", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let failWrites = true;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];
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
            sessions: [makeSessionSummary("s1", "SSH Cancel Save All Quit")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "SSH Cancel Save All Quit"));
        }
        if (req.type === "put_client_store_entry") {
          if (failWrites) {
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
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          if (failWrites) {
            return ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: false,
                  error: { code: "io_error", message: "SSH storage unavailable" },
                },
              }),
            );
          }
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 42 });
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
      page.getByText("Transcript answer for SSH Cancel Save All Quit."),
    ).toBeVisible();

    // 1. Trigger a failed draft write so Save all & quit will run the retry loop.
    const composer = page.locator("[data-composer]").first();
    await composer.click();
    await page.keyboard.type("keep this draft");

    // 2. Edit SSH host -> fails -> click Cancel -> close Settings.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await settingsModal.locator('[data-host-edit="prod-box"]').click();
    await settingsModal.locator("[data-host-select-form] input").fill("prod-renamed");
    await settingsModal.locator('[data-host-select-form] button[type="submit"]').click();
    await expect(settingsModal.locator(".host-form-note")).toContainText(
      "SSH storage unavailable",
    );
    expect(configureCalls).toHaveLength(1);

    await settingsModal.locator("[data-host-cancel-edit]").click();
    await settingsModal.getByRole("button", { name: "Close" }).click();
    await expect(settingsModal).toHaveCount(0);

    // 3. Request quit -> only the draft failure surfaces (not the cancelled SSH failure).
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 42 },
      }),
    );
    const quitModal = page.locator("[data-quit-confirm-modal]");
    await expect(quitModal).toBeVisible();
    await expect(quitModal).toContainText("Disk full");
    await expect(quitModal).not.toContainText("SSH storage unavailable");

    // 4. Storage recovers, user clicks "Save all & quit" -> draft is retried and saved,
    // cancelled SSH edit is NOT persisted, and confirm_quit completes cleanly.
    failWrites = false;
    await page.locator("[data-quit-save]").click();

    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([42]);
    expect(
      savedDraftPayloads.some(
        (entry) =>
          entry.key === "local:s1" &&
          JSON.stringify(entry.value).includes("keep this draft"),
      ),
    ).toBe(true);
    expect(configureCalls).toHaveLength(1);
    expect(pageErrors).toEqual([]);
  });

  test("cancelling an in-flight SSH host save prevents a later rejection from retrying on quit", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let rejectInFlightSshWrite: (() => void) | null = null;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];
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
            sessions: [makeSessionSummary("s1", "SSH Cancel In-Flight")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "SSH Cancel In-Flight"));
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          if (configureCalls.length === 1) {
            rejectInFlightSshWrite = () =>
              ws.send(
                JSON.stringify({
                  id,
                  res: {
                    ok: false,
                    error: { code: "io_error", message: "SSH storage unavailable" },
                  },
                }),
              );
            return;
          }
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 51 });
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
      page.getByText("Transcript answer for SSH Cancel In-Flight."),
    ).toBeVisible();

    // 1. Open Settings -> SSH Hosts, start editing prod-box -> prod-renamed, and submit.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await settingsModal.locator('[data-host-edit="prod-box"]').click();
    await settingsModal.locator("[data-host-select-form] input").fill("prod-renamed");
    await settingsModal.locator('[data-host-select-form] button[type="submit"]').click();

    await expect.poll(() => rejectInFlightSshWrite !== null).toBe(true);
    expect(configureCalls).toHaveLength(1);

    // 2. Cancel the SSH edit while configure_ssh_hosts is still in flight.
    await settingsModal.locator("[data-host-cancel-edit]").click();
    await expect(settingsModal.locator("[data-host-cancel-edit]")).toHaveCount(0);

    // 3. The in-flight RPC rejects after cancellation.
    rejectInFlightSshWrite!();
    await expect(settingsModal.locator(".host-form-note")).toHaveCount(0);

    // 4. Subsequent quit completes cleanly without retrying the cancelled edit.
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 51 },
      }),
    );

    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([51]);
    await expect(page.locator("[data-quit-confirm-modal]")).toHaveCount(0);
    expect(configureCalls).toHaveLength(1);
    expect(pageErrors).toEqual([]);
  });

  test("cancelling an SSH host edit after a failed Save all & quit retry discards the newer retry", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let failSshWrites = true;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];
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
            sessions: [makeSessionSummary("s1", "SSH Cancel After Failed Retry")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView(req.session_key, "SSH Cancel After Failed Retry"),
          );
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          if (failSshWrites) {
            return ws.send(
              JSON.stringify({
                id,
                res: {
                  ok: false,
                  error: { code: "io_error", message: "SSH storage unavailable" },
                },
              }),
            );
          }
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 52 });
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
      page.getByText("Transcript answer for SSH Cancel After Failed Retry."),
    ).toBeVisible();

    // 1. Open Settings -> SSH Hosts, edit prod-box -> prod-renamed, and fail the save.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await settingsModal.locator('[data-host-edit="prod-box"]').click();
    await settingsModal.locator("[data-host-select-form] input").fill("prod-renamed");
    await settingsModal.locator('[data-host-select-form] button[type="submit"]').click();
    await expect(settingsModal.locator(".host-form-note")).toContainText(
      "SSH storage unavailable",
    );
    expect(configureCalls).toHaveLength(1);

    // 2. Request quit -> persistence modal opens -> click Save all & quit while storage still fails.
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 52 },
      }),
    );
    const quitModal = page.locator("[data-quit-confirm-modal]");
    await expect(quitModal).toBeVisible();
    await expect(quitModal).toContainText("SSH storage unavailable");

    await page.locator("[data-quit-save]").click();
    await expect.poll(() => configureCalls.length).toBe(2);
    await expect(quitModal).toBeVisible();
    expect(confirmedProbeGens).toEqual([]);

    // 3. Cancel the quit modal, then cancel the SSH edit.
    await page.locator("[data-quit-cancel]").click();
    await expect(quitModal).toHaveCount(0);

    await settingsModal.locator("[data-host-cancel-edit]").click();
    await expect(settingsModal.locator("[data-host-cancel-edit]")).toHaveCount(0);

    // 4. Storage recovers and user triggers quit -> completes cleanly without a 3rd SSH write.
    failSshWrites = false;
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 53 },
      }),
    );

    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([53]);
    await expect(quitModal).toHaveCount(0);
    expect(configureCalls).toHaveLength(2);
    expect(pageErrors).toEqual([]);
  });

  test("cancelling a queued SSH host edit behind a blocked preference write never dispatches configure_ssh_hosts", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let bridgeWs: WebSocketRoute | null = null;
    let releaseSlowPrefWrite: (() => void) | null = null;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];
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
            sessions: [makeSessionSummary("s1", "SSH Cancel Queued Behind Pref")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView(req.session_key, "SSH Cancel Queued Behind Pref"),
          );
        }
        if (req.type === "save_preferences") {
          releaseSlowPrefWrite = () => reply({ applied: true });
          return;
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        if (req.type === "ack_quit_probe") {
          return reply({ acknowledged: true, probe_gen: req.probe_gen ?? 54 });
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
      page.getByText("Transcript answer for SSH Cancel Queued Behind Pref."),
    ).toBeVisible();

    // 1. Start a slow save_preferences write so prefWriteTail is blocked.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // 2. Open Settings -> SSH Hosts, edit prod-box -> prod-renamed, and submit (queued behind prefWriteTail).
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await settingsModal.locator('[data-host-edit="prod-box"]').click();
    const aliasInput = settingsModal.locator("[data-host-select-form] input");
    await aliasInput.fill("prod-renamed");
    const submitBtn = settingsModal.locator(
      '[data-host-select-form] button[type="submit"]',
    );
    await submitBtn.click();
    await expect(submitBtn).toHaveText("Connecting…");
    expect(configureCalls).toHaveLength(0);

    // 3. Click Cancel BEFORE the preceding save_preferences write settles.
    await settingsModal.locator("[data-host-cancel-edit]").click();
    await expect(settingsModal.locator("[data-host-cancel-edit]")).toHaveCount(0);

    // 4. Release the preceding save_preferences write -> queued SSH write must be skipped.
    releaseSlowPrefWrite!();
    await expect(settingsModal.locator('[data-host-edit="prod-box"]')).toBeEnabled();
    await expect(settingsModal.locator(".host-form-note")).toHaveCount(0);
    expect(configureCalls).toHaveLength(0);

    // 5. Visible preferences stay at the committed value ("prod-box", not "prod-renamed").
    await aliasInput.fill("prod-box");
    await submitBtn.click();
    await expect(settingsModal.locator(".host-form-note")).toContainText(
      "This SSH host already exists.",
    );
    expect(configureCalls).toHaveLength(0);

    // 6. Quit drains cleanly without dispatching configure_ssh_hosts.
    bridgeWs!.send(
      JSON.stringify({
        event: { type: "menu_action", action: "requestQuit", probe_gen: 54 },
      }),
    );
    await expect.poll(() => confirmedProbeGens.length).toBe(1);
    expect(confirmedProbeGens).toEqual([54]);
    await expect(page.locator("[data-quit-confirm-modal]")).toHaveCount(0);
    expect(configureCalls).toHaveLength(0);
    expect(pageErrors).toEqual([]);
  });

  test("closing Settings or switching tabs preserves queued SSH host additions and confirmed removals", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let releaseSlowPrefWrite: (() => void) | null = null;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "SSH Preserve Queued On Close")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView(req.session_key, "SSH Preserve Queued On Close"),
          );
        }
        if (req.type === "save_preferences") {
          releaseSlowPrefWrite = () => {
            releaseSlowPrefWrite = null;
            reply({ applied: true });
          };
          return;
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for SSH Preserve Queued On Close."),
    ).toBeVisible();

    // 1. Block prefWriteTail with a slow save_preferences write.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // 2. Open Settings -> SSH Hosts, submit a new host addition, then close Settings while queued.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    const aliasInput = settingsModal.locator("[data-host-select-form] input");
    await aliasInput.fill("staging-box");
    const submitBtn = settingsModal.locator(
      '[data-host-select-form] button[type="submit"]',
    );
    await submitBtn.click();
    await expect(submitBtn).toHaveText("Connecting…");
    expect(configureCalls).toHaveLength(0);

    await settingsModal.getByRole("button", { name: "Close" }).click();
    await expect(settingsModal).toHaveCount(0);

    // 3. Release the preceding preference write -> queued addition still dispatches and persists.
    releaseSlowPrefWrite!();
    await expect.poll(() => configureCalls.length).toBe(1);
    expect(configureCalls[0]!.hosts).toEqual([
      { alias: "prod-box" },
      { alias: "staging-box" },
    ]);

    // 4. Block prefWriteTail again, confirm removal of staging-box, then switch Settings tab while queued.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "dark" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await expect(
      settingsModal.locator('[data-host-row="ssh:staging-box"]'),
    ).toBeVisible();
    await settingsModal.locator('[data-host-remove="staging-box"]').click();
    await settingsModal
      .locator('[data-host-confirm-remove="staging-box"]')
      .click();
    expect(configureCalls).toHaveLength(1);

    await settingsModal.getByRole("tab", { name: "Appearance" }).click();
    await expect(settingsModal.locator("[data-ssh-hosts-pane]")).toHaveCount(0);

    // 5. Release the preceding preference write -> queued removal still dispatches and persists.
    releaseSlowPrefWrite!();
    await expect.poll(() => configureCalls.length).toBe(2);
    expect(configureCalls[1]!.hosts).toEqual([{ alias: "prod-box" }]);

    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    await expect(
      settingsModal.locator('[data-host-row="ssh:staging-box"]'),
    ).toHaveCount(0);
    await expect(
      settingsModal.locator('[data-host-row="ssh:prod-box"]'),
    ).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test("opening Edit connection after closing Settings and clicking Cancel preserves an earlier queued SSH host addition", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let releaseSlowPrefWrite: (() => void) | null = null;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [
              {
                ...makeSessionSummary("s1", "SSH Form Scope Session"),
                session_key: "ssh:prod-box:s1",
                host_id: "ssh:prod-box",
                remote_host_label: "prod-box",
                project_name: "atlas",
                project_path: "/srv/atlas",
              },
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "SSH Form Scope Session"));
        }
        if (req.type === "save_preferences") {
          releaseSlowPrefWrite = () => {
            releaseSlowPrefWrite = null;
            reply({ applied: true });
          };
          return;
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for SSH Form Scope Session."),
    ).toBeVisible();

    // 1. Block prefWriteTail with a slow save_preferences write.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // 2. Open Settings -> SSH Hosts, queue an SSH host addition, then close Settings.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await settingsModal.getByRole("tab", { name: "SSH Hosts" }).click();
    const aliasInput = settingsModal.locator("[data-host-select-form] input");
    await aliasInput.fill("staging-box");
    const submitBtn = settingsModal.locator(
      '[data-host-select-form] button[type="submit"]',
    );
    await submitBtn.click();
    await expect(submitBtn).toHaveText("Connecting…");
    expect(configureCalls).toHaveLength(0);

    await settingsModal.getByRole("button", { name: "Close" }).click();
    await expect(settingsModal).toHaveCount(0);

    // 3. Open "Edit connection…" on the remote project and click Cancel in the new form instance.
    await page
      .locator('[data-project-host="ssh:prod-box"]')
      .click({ button: "right" });
    await page
      .locator("[data-project-context-menu]")
      .getByRole("menuitem", { name: "Edit connection…" })
      .click();
    await expect(settingsModal).toBeVisible();
    await expect(aliasInput).toHaveValue("prod-box");
    await settingsModal.locator("[data-host-cancel-edit]").click();
    await expect(settingsModal.locator("[data-host-cancel-edit]")).toHaveCount(
      0,
    );

    // 4. Release the preceding preference write -> earlier queued addition still dispatches and persists.
    releaseSlowPrefWrite!();
    await expect.poll(() => configureCalls.length).toBe(1);
    expect(configureCalls[0]!.hosts).toEqual([
      { alias: "prod-box" },
      { alias: "staging-box" },
    ]);
    await expect(
      settingsModal.locator('[data-host-row="ssh:staging-box"]'),
    ).toBeVisible();
    await expect(settingsModal.locator(".host-form-note")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("returning to the project picker while a queued SSH host removal settles falls back pickerHost to local", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let releaseSlowPrefWrite: (() => void) | null = null;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Picker Fallback Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(makeView(req.session_key, "Picker Fallback Session"));
        }
        if (req.type === "list_projects") {
          return reply({
            projects: [
              {
                host_id: "local",
                remote_host_label: null,
                project_path: "/repo/atlas",
                project_name: "atlas",
                source: "active",
                last_used_at_ms: 1_700_000_000_000,
              },
              {
                host_id: "ssh:prod-box",
                remote_host_label: "prod-box",
                project_path: "/srv/remote-app",
                project_name: "remote-app",
                source: "active",
                last_used_at_ms: 1_700_000_000_000,
              },
            ],
            roots: ["~/src"],
          });
        }
        if (req.type === "save_preferences") {
          releaseSlowPrefWrite = () => {
            releaseSlowPrefWrite = null;
            reply({ applied: true });
          };
          return;
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Picker Fallback Session."),
    ).toBeVisible();

    // 1. Open project picker and select the remote SSH host.
    await page.getByRole("button", { name: "Add project" }).click();
    const pickerDialog = page.getByRole("dialog", { name: "Open project" });
    await expect(pickerDialog).toBeVisible();
    await pickerDialog.locator("[data-host-select]").click();
    await page.getByRole("option", { name: "SSH · prod-box" }).click();
    await expect(pickerDialog.locator("[data-host-select]")).toContainText(
      "SSH · prod-box",
    );
    await expect(
      pickerDialog.locator('[data-project-option="ssh:prod-box:/srv/remote-app"]'),
    ).toBeVisible();

    // 2. Block prefWriteTail with a slow save_preferences write.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // 3. Navigate from picker to Manage SSH hosts…, confirm removal of prod-box (queued), then return to picker.
    await pickerDialog.locator("[data-host-select]").click();
    await page.getByRole("option", { name: "Manage SSH hosts…" }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsModal.locator("[data-ssh-hosts-pane]")).toBeVisible();
    await settingsModal.locator('[data-host-remove="prod-box"]').click();
    await settingsModal
      .locator('[data-host-confirm-remove="prod-box"]')
      .click();
    expect(configureCalls).toHaveLength(0);

    await settingsModal.locator(".host-back-btn").click();
    await expect(pickerDialog).toBeVisible();
    await expect(pickerDialog.locator("[data-host-select]")).toContainText(
      "SSH · prod-box",
    );

    // 4. Release the preceding preference write -> removal settles and pickerHost falls back to "local".
    releaseSlowPrefWrite!();
    await expect.poll(() => configureCalls.length).toBe(1);
    expect(configureCalls[0]!.hosts).toEqual([]);
    await expect(pickerDialog.locator("[data-host-select]")).toContainText(
      "This Mac",
    );
    await expect(
      pickerDialog.locator('[data-project-option="local:/repo/atlas"]'),
    ).toBeVisible();
    await expect(
      pickerDialog.locator('[data-project-option="ssh:prod-box:/srv/remote-app"]'),
    ).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test("automatic picker fallback to local clears typed remote path so Enter does not open it locally", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let releaseSlowPrefWrite: (() => void) | null = null;
    const configureCalls: Array<{ hosts: Array<{ alias: string }> }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || typeof req.type !== "string") return;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            sessions: [makeSessionSummary("s1", "Picker Query Clear Session")],
            archived_recent: [],
            slash_commands: [],
            hosts: [
              {
                host_id: "ssh:prod-box",
                label: "prod-box",
                is_local: false,
                connection_state: "connected",
                last_error: null,
              },
            ],
            client_store: {
              preferences: {
                theme_id: "polytome-dark",
                ssh_hosts: [{ alias: "prod-box" }],
              },
              prompt_drafts: {},
            },
          });
        }
        if (req.type === "subscribe_session") {
          return reply(
            makeView(req.session_key, "Picker Query Clear Session"),
          );
        }
        if (req.type === "list_projects") {
          return reply({
            projects: [
              {
                host_id: "local",
                remote_host_label: null,
                project_path: "/repo/atlas",
                project_name: "atlas",
                source: "active",
                last_used_at_ms: 1_700_000_000_000,
              },
            ],
            roots: ["~/src"],
          });
        }
        if (req.type === "save_preferences") {
          releaseSlowPrefWrite = () => {
            releaseSlowPrefWrite = null;
            reply({ applied: true });
          };
          return;
        }
        if (req.type === "configure_ssh_hosts") {
          configureCalls.push({ hosts: req.hosts });
          return reply({
            hosts: (req.hosts as Array<{ alias: string }>).map((h) => ({
              host_id: `ssh:${h.alias}`,
              label: h.alias,
              is_local: false,
              connection_state: "connected",
              last_error: null,
            })),
          });
        }
        return reply();
      });
    });

    await page.goto("/?pt_token=test");
    await expect(
      page.getByText("Transcript answer for Picker Query Clear Session."),
    ).toBeVisible();

    // 1. Open project picker and select the remote SSH host.
    await page.getByRole("button", { name: "Add project" }).click();
    const pickerDialog = page.getByRole("dialog", { name: "Open project" });
    await expect(pickerDialog).toBeVisible();
    await pickerDialog.locator("[data-host-select]").click();
    await page.getByRole("option", { name: "SSH · prod-box" }).click();
    await expect(pickerDialog.locator("[data-host-select]")).toContainText(
      "SSH · prod-box",
    );

    // 2. Block prefWriteTail with a slow save_preferences write.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-ui-command", {
          detail: { cmd: "theme", arg: "light" },
        }),
      );
    });
    await expect.poll(() => releaseSlowPrefWrite !== null).toBe(true);

    // 3. Queue removal of prod-box via Manage SSH hosts…, then return to the picker.
    await pickerDialog.locator("[data-host-select]").click();
    await page.getByRole("option", { name: "Manage SSH hosts…" }).click();
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsModal.locator("[data-ssh-hosts-pane]")).toBeVisible();
    await settingsModal.locator('[data-host-remove="prod-box"]').click();
    await settingsModal
      .locator('[data-host-confirm-remove="prod-box"]')
      .click();
    expect(configureCalls).toHaveLength(0);

    await settingsModal.locator(".host-back-btn").click();
    await expect(pickerDialog).toBeVisible();
    await expect(pickerDialog.locator("[data-host-select]")).toContainText(
      "SSH · prod-box",
    );

    // 4. Type a manual remote path while the queued removal is still pending.
    const pickerInput = pickerDialog.locator("[data-modal-primary]");
    await pickerInput.fill("/srv/remote-app");
    await expect(pickerInput).toHaveValue("/srv/remote-app");
    await expect(
      pickerDialog.locator(
        '[data-project-option="ssh:prod-box:/srv/remote-app"][data-manual-project="true"]',
      ),
    ).toBeVisible();

    // 5. Release the preceding preference write -> removal settles, pickerHost falls back to "local",
    //    and the typed remote path is cleared so no local manual option is offered.
    releaseSlowPrefWrite!();
    await expect.poll(() => configureCalls.length).toBe(1);
    expect(configureCalls[0]!.hosts).toEqual([]);
    await expect(pickerDialog.locator("[data-host-select]")).toContainText(
      "This Mac",
    );
    await expect(pickerInput).toHaveValue("");
    await expect(
      pickerDialog.locator('[data-project-option="local:/srv/remote-app"]'),
    ).toHaveCount(0);
    await expect(
      pickerDialog.locator('[data-manual-project="true"]'),
    ).toHaveCount(0);

    // 6. Pressing Enter must NOT open /srv/remote-app on "local".
    await pickerInput.focus();
    await pickerInput.press("Enter");
    await expect(
      page.locator('[data-project-group="local:/srv/remote-app"]'),
    ).toHaveCount(0);
    await expect(page.getByText("/srv/remote-app")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });
});
