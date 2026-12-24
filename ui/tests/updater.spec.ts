import { expect, test, type Page } from "@playwright/test";

interface UpdateStatePayload {
  state_revision?: number;
  current_version: string;
  commit_sha?: string | null;
  status:
    | "disabled"
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "ready_to_install"
    | "installing"
    | "error";
  disabled_reason?: string | null;
  target_version?: string | null;
  progress_percent?: number | null;
  downloaded_bytes?: number | null;
  total_bytes?: number | null;
  error?: string | null;
}

interface UpdaterMockBridge {
  pushEvent: (event: Record<string, unknown>) => void;
  setUpdateState: (state: UpdateStatePayload) => void;
  setBackendStateSilent: (state: UpdateStatePayload) => void;
  resolvePendingInstall: (state?: UpdateStatePayload) => void;
  setFailDirtyBufferStoreWrite: (fail: boolean) => void;
  setFailCommitRpc: (fail: boolean) => void;
  setFailAbortRpc: (fail: boolean) => void;
  getUpdateStateCalls: number;
  checkCalls: number;
  installCalls: number;
  commitCalls: number;
  abortCalls: number;
  dirtyBufferWrites: number;
}

async function setupUpdaterMockBridge(
  page: Page,
  opts?: {
    initialState?: UpdateStatePayload;
    holdInstall?: boolean;
    failDirtyBufferStoreWrite?: boolean;
    failCommitRpc?: boolean;
    failAbortRpc?: boolean;
  },
): Promise<UpdaterMockBridge> {
  let revisionCounter = opts?.initialState?.state_revision ?? 1;
  let failDirtyBufferStoreWrite = Boolean(opts?.failDirtyBufferStoreWrite);
  let failCommitRpc = Boolean(opts?.failCommitRpc);
  let failAbortRpc = Boolean(opts?.failAbortRpc);
  const stamp = (s: UpdateStatePayload): UpdateStatePayload => {
    if (typeof s.state_revision === "number") {
      revisionCounter = Math.max(revisionCounter, s.state_revision);
      return s;
    }
    revisionCounter += 1;
    return { ...s, state_revision: revisionCounter };
  };
  let state: UpdateStatePayload = {
    ...(opts?.initialState ?? {
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "idle",
    }),
    state_revision: revisionCounter,
  };
  let activeWs: { send: (data: string) => void } | null = null;
  let pendingInstallResolve: ((snap: UpdateStatePayload) => void) | null = null;

  const bridge: UpdaterMockBridge = {
    pushEvent(event) {
      activeWs?.send(JSON.stringify({ event }));
    },
    setUpdateState(next) {
      const stamped = stamp(next);
      state = stamped;
      activeWs?.send(
        JSON.stringify({
          event: { type: "update_state_changed", state: stamped },
        }),
      );
    },
    setBackendStateSilent(next) {
      state = stamp(next);
    },
    resolvePendingInstall(next) {
      const fn = pendingInstallResolve;
      pendingInstallResolve = null;
      if (fn) {
        const finalState = stamp(
          next ?? {
            ...state,
            status: "downloading",
            progress_percent: 0,
            state_revision: undefined,
          },
        );
        state = finalState;
        fn(finalState);
      }
    },
    setFailDirtyBufferStoreWrite(fail) {
      failDirtyBufferStoreWrite = fail;
    },
    setFailCommitRpc(fail) {
      failCommitRpc = fail;
    },
    setFailAbortRpc(fail) {
      failAbortRpc = fail;
    },
    getUpdateStateCalls: 0,
    checkCalls: 0,
    installCalls: 0,
    commitCalls: 0,
    abortCalls: 0,
    dirtyBufferWrites: 0,
  };

  const sessions = [
    {
      session_key: "local:s1",
      host_id: "local",
      remote_host_label: null,
      session_id: "s1",
      project_path: "/tmp/polytome-demo",
      project_name: "polytome-demo",
      title: "Updater test session",
      starred: false,
      lifecycle: "live",
      activity: {
        turn_in_flight: false,
        active_job_count: 0,
        active_service_count: 0,
        waiting_interrogative: null,
        unread_completion: false,
        discreet_error: null,
      },
      warm_cache: { state: "unknown_or_cold" },
      archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    },
  ];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const replyErr = (code: string, message: string) =>
        ws.send(
          JSON.stringify({
            id,
            res: { ok: false, error: { code, message, retryable: true } },
          }),
        );

      if (req.type === "get_bootstrap") {
        return reply({
          app_mode: "desktop",
          polytoken_binary_version: "0.10.5",
          hosts: [
            {
              host_id: "local",
              label: "local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          sessions,
          archived_recent: [],
          themes: [],
          slash_commands: [],
          tui_actions: [],
          tools: [],
          client_store: { preferences: {} },
        });
      }
      if (req.type === "get_update_state") {
        bridge.getUpdateStateCalls += 1;
        return reply(state);
      }
      if (req.type === "check_for_update") {
        bridge.checkCalls += 1;
        return reply(state);
      }
      if (req.type === "install_update") {
        bridge.installCalls += 1;
        if (opts?.holdInstall) {
          pendingInstallResolve = (snap) => reply(snap);
          return;
        }
        state = stamp({
          ...state,
          status: "downloading",
          progress_percent: 0,
          state_revision: undefined,
        });
        return reply(state);
      }
      if (req.type === "commit_update_install") {
        bridge.commitCalls += 1;
        if (failCommitRpc) {
          return replyErr("rpc_failed", "Simulated transport failure before commit");
        }
        state = stamp({
          ...state,
          status: "installing",
          progress_percent: 100,
          state_revision: undefined,
        });
        return reply(state);
      }
      if (req.type === "abort_update_install") {
        bridge.abortCalls += 1;
        if (failAbortRpc) {
          return replyErr("rpc_failed", "Simulated abort RPC failure");
        }
        state = stamp({
          ...state,
          status: state.target_version ? "available" : "idle",
          progress_percent: null,
          downloaded_bytes: null,
          total_bytes: null,
          error: null,
          state_revision: undefined,
        });
        return reply(state);
      }
      if (req.type === "put_client_store_entry") {
        if (
          req.namespace === "dirty_buffers" ||
          req.namespace === "prompt_drafts"
        ) {
          bridge.dirtyBufferWrites += 1;
          if (failDirtyBufferStoreWrite) {
            return replyErr("io_error", "Simulated disk full on recovery write");
          }
        }
        return reply({ saved: true });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          daemon_epoch: "1",
          cursor: "1",
          has_older_history: false,
          oldest_history_token: null,
          header: {
            title: "Updater test session",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/polytome-demo",
            project_cwd: "/tmp/polytome-demo",
            active_facet: "execute",
            active_model: "Model",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            facets: [],
            models: [],
            model_groups: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
          transcript: [],
          interrogatives: [],
          attached: {
            active_plan: null,
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "fs_list") {
        return reply({
          rel_path: "",
          entries: [
            {
              name: "notes.txt",
              rel_path: "notes.txt",
              kind: "file",
              size: 12,
            },
          ],
        });
      }
      if (req.type === "fs_read") {
        return reply({
          rel_path: req.rel_path ?? "notes.txt",
          content: "hello world\n",
          sha256: "sha-notes",
          size: 12,
          truncated: false,
        });
      }
      if (req.type === "terminal_list") {
        return reply({ terminals: [] });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply([]);
      }
      if (req.type === "get_vcs_status") {
        return reply({ files: [] });
      }
      if (req.type === "session_evidence") {
        return reply({ session_key: req.session_key, entries: [] });
      }
      if (req.type === "get_prompt_history") {
        return reply({ entries: [], read_only: false });
      }
      return reply({ applied: true });
    });
  });

  await page.goto("/");
  await expect(page.locator(".sidebar-footer button[aria-label='Settings']")).toBeVisible();
  return bridge;
}

test.describe("In-app updater UI", () => {
  test("left sidebar update button lifecycle: hidden -> available -> immediate downloading -> progress -> installing overlay -> retryable error", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "idle",
      },
      holdInstall: true,
    });

    const updateBtn = page.locator("[data-sidebar-update-btn]");
    await expect(updateBtn).toHaveCount(0);

    // Push available update -> appears directly above Settings with target version tooltip
    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "available",
      target_version: "0.1.2",
    });

    await expect(updateBtn).toBeVisible();
    await expect(updateBtn).toContainText("Update available");
    await expect(updateBtn).toHaveAttribute("title", /0\.1\.2/);

    // Verify it is positioned above the Settings button
    const updateBox = await updateBtn.boundingBox();
    const settingsBox = await page
      .locator(".sidebar-footer button[aria-label='Settings']")
      .boundingBox();
    expect(updateBox).not.toBeNull();
    expect(settingsBox).not.toBeNull();
    expect(updateBox!.y + updateBox!.height).toBeLessThanOrEqual(
      settingsBox!.y + 2,
    );

    // Clicking gives immediate local Downloading… feedback BEFORE install_update RPC resolves
    await updateBtn.click();
    await expect(updateBtn).toBeDisabled();
    await expect(updateBtn).toContainText("Downloading…");
    await expect.poll(() => bridge.installCalls).toBe(1);

    // Resolve install_update and stream progress %
    bridge.resolvePendingInstall({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "downloading",
      target_version: "0.1.2",
      progress_percent: 42,
      downloaded_bytes: 420_000,
      total_bytes: 1_000_000,
    });
    await expect(updateBtn).toContainText("Downloading… 42%");

    // Transition to installing -> visible overlay "Updating Polytome…"
    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "installing",
      target_version: "0.1.2",
      progress_percent: 100,
    });
    await expect(updateBtn).toContainText("Installing…");
    const overlay = page.locator("[data-updating-overlay]");
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText("Updating Polytome…");

    // Transition to error -> overlay clears, button becomes retryable
    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "error",
      target_version: "0.1.2",
      error: "signature verification failed",
    });
    await expect(overlay).toHaveCount(0);
    await expect(updateBtn).toBeEnabled();
    await expect(updateBtn).toContainText("Update failed · Retry");

    // Clicking Retry invokes install_update again
    await updateBtn.click();
    await expect(updateBtn).toBeDisabled();
    await expect(updateBtn).toContainText("Downloading…");
    await expect.poll(() => bridge.installCalls).toBe(2);
  });

  test("Settings Updates tab and Check for Updates menu action display version, commit SHA, status, and controls", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "f00ba42",
        status: "idle",
      },
    });

    // Trigger macOS menu action checkForUpdates -> opens Settings -> Updates and triggers check
    bridge.pushEvent({ type: "menu_action", action: "checkForUpdates" });

    const panel = page.locator("[data-updates-panel]");
    await expect(panel).toBeVisible();
    await expect(panel.locator("[data-update-version]")).toHaveText("0.1.0");
    await expect(panel.locator("[data-update-commit]")).toHaveText("f00ba42");
    await expect(panel.locator("[data-update-status-text]")).toHaveText(
      "Up to date",
    );
    await expect.poll(() => bridge.checkCalls).toBe(1);

    // Push available state -> Install update button appears inside Settings
    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "f00ba42",
      status: "available",
      target_version: "0.2.0",
    });
    await expect(panel.locator("[data-update-status-text]")).toHaveText(
      "Update available (0.2.0)",
    );
    const installBtn = panel.locator("[data-update-install-btn]");
    await expect(installBtn).toBeVisible();
    await expect(installBtn).toHaveText("Install update");

    // Push disabled state -> displays disabled reason and disables Check button
    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "f00ba42",
      status: "disabled",
      disabled_reason: "development build",
    });
    await expect(panel.locator("[data-update-status-text]")).toHaveText(
      "Disabled (development build)",
    );
    await expect(panel.locator("[data-update-check-btn]")).toBeDisabled();
  });

  test("zero-popup install when persistence succeeds, and fallback modal when recovery persistence fails", async ({
    page,
  }) => {
    // Part A: persistence succeeds -> no confirmation popup
    const okBridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.3",
      },
      failDirtyBufferStoreWrite: false,
    });

    await page.locator("[data-sidebar-update-btn]").click();
    await expect.poll(() => okBridge.installCalls).toBe(1);
    await expect(page.locator("[data-quit-confirm-modal]")).toHaveCount(0);

    // Part B: recovery persistence fails -> abort install & open persistence-failure modal
    const failBridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.3",
      },
      failDirtyBufferStoreWrite: true,
    });

    // Type in the composer so a pending prompt draft write runs and fails on flush
    const composer = page.getByRole("combobox", { name: "Message session" });
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type("unsaved prompt draft that fails persistence");

    // Click Update available -> must NOT call install_update, must open persistence-failure modal
    await page.locator("[data-sidebar-update-btn]").click();
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Simulated disk full on recovery write");
    expect(failBridge.installCalls).toBe(0);

    // Cancel modal -> update button remains cleanly retryable
    await modal.locator("[data-quit-cancel]").click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator("[data-sidebar-update-btn]")).toBeEnabled();
    await expect(page.locator("[data-sidebar-update-btn]")).toContainText(
      "Update available",
    );
  });

  test("edits made during download are drained at ready_to_install before commit, and drain failure aborts cleanly", async ({
    page,
  }) => {
    // Part A: edit made during download is persisted before commit_update_install
    const okBridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.4",
      },
    });

    await page.locator("[data-sidebar-update-btn]").click();
    await expect.poll(() => okBridge.installCalls).toBe(1);
    await expect(page.locator("[data-sidebar-update-btn]")).toContainText(
      "Downloading…",
    );
    // App stays editable during download
    await expect(page.locator("[data-updating-overlay]")).toHaveCount(0);
    const writesBeforeEdit = okBridge.dirtyBufferWrites;
    const composer = page.getByRole("combobox", { name: "Message session" });
    await composer.click();
    await page.keyboard.type("draft typed while update downloads");

    // Backend finishes download and enters ready_to_install
    okBridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.4",
      progress_percent: 100,
    });

    // Final drain persists the draft and then commits the install with blocking overlay
    await expect.poll(() => okBridge.dirtyBufferWrites).toBeGreaterThan(
      writesBeforeEdit,
    );
    await expect.poll(() => okBridge.commitCalls).toBe(1);
    await expect(page.locator("[data-updating-overlay]")).toBeVisible();

    // Part B: persistence failure at ready_to_install aborts install and opens modal
    const failBridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.4",
      },
    });

    await page.locator("[data-sidebar-update-btn]").click();
    await expect.poll(() => failBridge.installCalls).toBe(1);

    // Simulate disk failure starting while download is in flight
    failBridge.setFailDirtyBufferStoreWrite(true);
    const composer2 = page.getByRole("combobox", { name: "Message session" });
    await composer2.click();
    await page.keyboard.type("draft that fails final drain");

    failBridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.4",
      progress_percent: 100,
    });

    await expect.poll(() => failBridge.abortCalls).toBe(1);
    expect(failBridge.commitCalls).toBe(0);
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Simulated disk full on recovery write");
    await expect(page.locator("[data-updating-overlay]")).toHaveCount(0);

    // Cancelling leaves the update cleanly retryable
    await modal.locator("[data-quit-cancel]").click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator("[data-sidebar-update-btn]")).toBeEnabled();
    await expect(page.locator("[data-sidebar-update-btn]")).toContainText(
      "Update available",
    );
  });

  test("late RPC response with older state_revision cannot regress newer updater state", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        state_revision: 1,
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.5",
      },
      holdInstall: true,
    });

    const updateBtn = page.locator("[data-sidebar-update-btn]");
    await updateBtn.click();
    await expect.poll(() => bridge.installCalls).toBe(1);

    // Newer progress events arrive BEFORE install_update RPC resolves
    bridge.setUpdateState({
      state_revision: 5,
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "downloading",
      target_version: "0.1.5",
      progress_percent: 85,
    });
    await expect(updateBtn).toContainText("Downloading… 85%");

    // Late install_update RPC resolves with older revision (rev 3, 0%)
    bridge.resolvePendingInstall({
      state_revision: 3,
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "downloading",
      target_version: "0.1.5",
      progress_percent: 0,
    });

    // Also push an even older stale event (rev 1, idle)
    bridge.setUpdateState({
      state_revision: 1,
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "idle",
    });

    // UI must stay at 85% and never regress
    await expect(updateBtn).toContainText("Downloading… 85%");
  });

  test("updating overlay marks shell inert and blocks type-anywhere keyboard input", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.6",
      },
    });

    const composer = page.getByRole("combobox", { name: "Message session" });
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type("saved");
    await expect(composer).toContainText("saved");

    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "installing",
      target_version: "0.1.6",
      progress_percent: 100,
    });

    await expect(page.locator("[data-updating-overlay]")).toBeVisible();
    await expect(page.locator(".shell")).toHaveAttribute("inert", "");

    // Type-anywhere must be blocked during installation.
    await page.keyboard.type("lost-after-drain");
    await expect(composer).toHaveText("saved");
  });

  test("failed commit_update_install RPC reconciles, aborts staged install, and clears overlay for retry", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.7",
      },
      failCommitRpc: true,
    });

    const updateBtn = page.locator("[data-sidebar-update-btn]");
    await updateBtn.click();
    await expect.poll(() => bridge.installCalls).toBe(1);

    bridge.setUpdateState({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.7",
      progress_percent: 100,
    });

    // commit_update_install fails -> reconciles via get_update_state -> aborts staged install -> clears overlay
    await expect.poll(() => bridge.commitCalls).toBe(1);
    await expect.poll(() => bridge.abortCalls).toBe(1);
    await expect(page.locator("[data-updating-overlay]")).toHaveCount(0);
    await expect(page.locator(".shell")).not.toHaveAttribute("inert", "");
    await expect(updateBtn).toBeEnabled();
    await expect(updateBtn).toContainText("Update failed · Retry");

    // Retrying now succeeds
    bridge.setFailCommitRpc(false);
    await updateBtn.click();
    await expect.poll(() => bridge.installCalls).toBe(2);
  });

  test("bridge_lagged recovery fetches get_update_state and commits a dropped ready_to_install event", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "downloading",
        target_version: "0.1.8",
        progress_percent: 90,
      },
    });

    await expect(page.locator("[data-sidebar-update-btn]")).toContainText(
      "Downloading… 90%",
    );
    const getCallsBefore = bridge.getUpdateStateCalls;

    // Backend transitions to ready_to_install, but the update_state_changed event is dropped;
    // instead the client receives bridge_lagged.
    bridge.setBackendStateSilent({
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.8",
      progress_percent: 100,
    });
    bridge.pushEvent({ type: "bridge_lagged" });

    // Lag recovery fetches get_update_state, sees ready_to_install, and commits the update.
    await expect.poll(() => bridge.getUpdateStateCalls).toBeGreaterThan(
      getCallsBefore,
    );
    await expect.poll(() => bridge.commitCalls).toBe(1);
    await expect(page.locator("[data-updating-overlay]")).toBeVisible();
  });

  test("failed persistence drain plus failed abort does not loop, releases shell inert lock, and retries only on explicit action or newer revision", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        state_revision: 1,
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.9",
      },
      failAbortRpc: true,
    });

    const updateBtn = page.locator("[data-sidebar-update-btn]");
    await updateBtn.click();
    await expect.poll(() => bridge.installCalls).toBe(1);

    // Fail persistence writes while download is in flight
    bridge.setFailDirtyBufferStoreWrite(true);
    const composer = page.getByRole("combobox", { name: "Message session" });
    await composer.click();
    await page.keyboard.type("draft that fails drain while abort also fails");

    // Backend enters ready_to_install (rev 5); drain fails AND abort fails, leaving backend ready_to_install
    bridge.setUpdateState({
      state_revision: 5,
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.9",
      progress_percent: 100,
    });

    await expect.poll(() => bridge.abortCalls).toBe(1);
    expect(bridge.commitCalls).toBe(0);

    // Shell must NOT stay inert, overlay must clear, and persistence failure modal must be interactive
    await expect(page.locator("[data-updating-overlay]")).toHaveCount(0);
    await expect(page.locator(".shell")).not.toHaveAttribute("inert", "");
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await expect(modal).toContainText("Simulated disk full on recovery write");

    // Wait briefly and confirm no automatic retry loop occurred for rev 5
    await page.waitForTimeout(250);
    expect(bridge.abortCalls).toBe(1);
    expect(bridge.commitCalls).toBe(0);

    // Modal controls are interactive (Cancel dismisses modal)
    await modal.locator("[data-quit-cancel]").click();
    await expect(modal).toHaveCount(0);

    // Update button surfaces local error and is clickable for explicit retry
    await expect(updateBtn).toBeEnabled();
    await expect(updateBtn).toContainText("Update failed · Retry");

    // Explicit user retry while drain & abort still fail runs once without looping
    await updateBtn.click();
    await expect.poll(() => bridge.abortCalls).toBe(2);
    await expect(modal).toBeVisible();
    await expect(page.locator(".shell")).not.toHaveAttribute("inert", "");
    await page.waitForTimeout(250);
    expect(bridge.abortCalls).toBe(2);
    expect(bridge.commitCalls).toBe(0);

    await modal.locator("[data-quit-cancel]").click();
    await expect(modal).toHaveCount(0);

    // Once persistence recovers, a newer ready_to_install revision retries and commits cleanly
    bridge.setFailDirtyBufferStoreWrite(false);
    bridge.setUpdateState({
      state_revision: 6,
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.9",
      progress_percent: 100,
    });

    await expect.poll(() => bridge.commitCalls).toBe(1);
    await expect(page.locator("[data-updating-overlay]")).toBeVisible();
  });

  test("clicking Check for Updates after a failed abort at ready_to_install keeps UI unlocked and interactive", async ({
    page,
  }) => {
    const bridge = await setupUpdaterMockBridge(page, {
      initialState: {
        state_revision: 1,
        current_version: "0.1.0",
        commit_sha: "abc1234",
        status: "available",
        target_version: "0.1.10",
      },
      failAbortRpc: true,
    });

    const updateBtn = page.locator("[data-sidebar-update-btn]");
    await updateBtn.click();
    await expect.poll(() => bridge.installCalls).toBe(1);

    // Fail persistence writes while download is in flight
    bridge.setFailDirtyBufferStoreWrite(true);
    const composer = page.getByRole("combobox", { name: "Message session" });
    await composer.click();
    await page.keyboard.type("draft that fails drain before check for updates");

    // Backend enters ready_to_install (rev 5); drain fails AND abort fails, leaving backend ready_to_install
    bridge.setUpdateState({
      state_revision: 5,
      current_version: "0.1.0",
      commit_sha: "abc1234",
      status: "ready_to_install",
      target_version: "0.1.10",
      progress_percent: 100,
    });

    await expect.poll(() => bridge.abortCalls).toBe(1);
    const modal = page.locator("[data-quit-confirm-modal]");
    await expect(modal).toBeVisible();
    await modal.locator("[data-quit-cancel]").click();
    await expect(modal).toHaveCount(0);

    // Trigger macOS menu action checkForUpdates -> opens Settings -> Updates, must NOT lock the shell
    bridge.pushEvent({ type: "menu_action", action: "checkForUpdates" });
    const panel = page.locator("[data-updates-panel]");
    await expect(panel).toBeVisible();
    await expect(page.locator("[data-updating-overlay]")).toHaveCount(0);
    await expect(page.locator(".shell")).not.toHaveAttribute("inert", "");
    expect(bridge.checkCalls).toBe(0);

    // "Check for updates" must be disabled while awaiting ready_to_install recovery,
    // keeping the UI unlocked and error visible while Retry remains available.
    const checkBtn = panel.locator("[data-update-check-btn]");
    await expect(checkBtn).toBeDisabled();
    await expect(page.locator("[data-updating-overlay]")).toHaveCount(0);
    await expect(page.locator(".shell")).not.toHaveAttribute("inert", "");
    await expect(panel.locator("[data-update-status-text]")).toContainText(
      "Simulated disk full on recovery write",
    );
    expect(bridge.checkCalls).toBe(0);

    // Retry button remains interactive and works once persistence recovers
    bridge.setFailDirtyBufferStoreWrite(false);
    const retryBtn = panel.locator("[data-update-install-btn]");
    await expect(retryBtn).toBeEnabled();
    await retryBtn.click();
    await expect.poll(() => bridge.commitCalls).toBe(1);
    await expect(page.locator("[data-updating-overlay]")).toBeVisible();
  });
});
