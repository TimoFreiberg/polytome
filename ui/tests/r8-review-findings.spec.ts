import { test, expect, type Page } from "@playwright/test";

function makeSummary(sessionKey: string, title: string) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionKey.replace("local:", "s-"),
    project_path: "/tmp/r8-demo",
    project_name: "r8-demo",
    title,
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
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeSessionState(sessionKey: string, title: string) {
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    cursor: "1",
    header: {
      title,
      title_is_manual: false,
      starred: false,
      cwd: "/tmp/r8-demo",
      project_cwd: "/tmp/r8-demo",
      active_facet: "execute",
      active_model: "gpt-5.4",
      model_options: {},
      permission_monitor: "ask",
      notification_autodrain: false,
    },
    transcript: [
      {
        kind: "turn",
        turn_id: `turn-${sessionKey}`,
        generation: 1,
        prompt_id: `p-${sessionKey}`,
        user_prompt: {
          text: `Prompt for ${title}`,
          images_count: 0,
          attachments: [],
        },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: `Answer for ${title}.`,
        completion: {
          state: "completed_collapsed",
          duration_ms: 100,
        },
        started_at_ms: Date.now() - 2000,
        ended_at_ms: Date.now() - 1900,
      },
    ],
    has_older_history: false,
    oldest_history_token: null,
    interrogatives: [],
    fyi_updates: [],
    queued_inputs: [],
    attached: {
      jobs: [],
      todos: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      models: [],
      model_groups: [],
      facets: [],
      skills: [],
      subagents: [],
      mcp_servers: [],
      plugins: [],
    },
  };
}

async function openDiffPane(page: Page) {
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="review"]').dblclick();
  const diffPane = page.locator('[data-pane="jj"] [data-diff-viewer]');
  await expect(diffPane).toBeVisible({ timeout: 15_000 });
  return diffPane;
}

test.describe("R8 review findings", () => {
  test("virtualized ctx jump after deletions targets canonical new_line in unified and split modes", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    // Hunk 2 has 260 context lines (> VIRTUALIZE_ROW_THRESHOLD = 200) starting at
    // old_line=180, new_line=10 (as if 170 lines were deleted earlier).
    // Row 0 has old_line=180, new_line=10 (rendered at top).
    // Row 170 has old_line=350, new_line=180 (virtualized out of DOM).
    const hunk2Lines = Array.from({ length: 260 }, (_, idx) => {
      const oldLine = 180 + idx;
      const newLine = 10 + idx;
      return {
        kind: "context",
        old_line: oldLine,
        new_line: newLine,
        text: `ctx_line_old${oldLine}_new${newLine}`,
      };
    });

    const virtualizedDiff = {
      vcs: "jj",
      spec_label: "@",
      resolved_from_commit: "aaa111",
      resolved_to_commit: "bbb222",
      commits: [],
      files: [
        {
          path: "src/big.ts",
          old_path: null,
          status: "modified",
          is_binary: false,
          too_large: false,
          additions: 0,
          deletions: 1,
          hunks: [
            {
              header: "@@ -1,2 +1,1 @@",
              old_start: 1,
              old_count: 2,
              new_start: 1,
              new_count: 1,
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: "const top = 1;" },
                { kind: "del", old_line: 2, new_line: null, text: "const removed = 2;" },
              ],
            },
            {
              header: "@@ -180,260 +10,260 @@",
              old_start: 180,
              old_count: 260,
              new_start: 10,
              new_count: 260,
              lines: hunk2Lines,
            },
          ],
        },
      ],
    };

    const refItem = {
      uid: "ref-virt-ctx-180",
      sessionKey: "local:r8",
      source: "diff",
      title: "src/big.ts (ctx L180 · @)",
      text: "ctx_line_old350_new180",
      note: "Jump to canonical new_line 180, not old_line 180",
      pane: "jj",
      anchor: "@ · src/big.ts ctx L180",
      diff: {
        filePath: "src/big.ts",
        side: "ctx",
        startLine: 180,
        endLine: 180,
        revLabel: "@",
        workspace: null,
        resolvedFromCommit: "aaa111",
        resolvedToCommit: "bbb222",
        quote: "ctx_line_old350_new180",
        beforeText: "ctx_line_old349_new179",
        afterText: "ctx_line_old351_new181",
      },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    await page.addInitScript(
      ({ item }) => {
        localStorage.setItem("pt:references:local:r8", JSON.stringify([item]));
      },
      { item: refItem },
    );

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        let data: unknown = { applied: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [makeSummary("local:r8", "R8 Virtualized Jump")],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          };
        } else if (req.type === "subscribe_session") {
          data = makeSessionState("local:r8", "R8 Virtualized Jump");
        } else if (req.type === "session_evidence") {
          data = { session_key: "local:r8", entries: [] };
        } else if (req.type === "put_client_store_entry") {
          data = { saved: true };
        } else if (req.type === "get_vcs_diff") {
          data = virtualizedDiff;
        } else if (req.type === "list_vcs_workspaces") {
          data = [];
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await page.setViewportSize({ width: 1680, height: 900 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    // Ensure we start in Unified mode even on wide viewports.
    await diffPane.getByRole("button", { name: "Unified" }).click();
    const file = diffPane.locator('[data-diff-file="src/big.ts"]');
    await expect(file).toBeVisible();

    // Confirm early row (old=180, new=10) is rendered and target row (old=350, new=180) is virtualized out.
    await expect(file.locator('.diff-line[data-diff-line="10"]')).toBeVisible();
    await expect(file.locator('.diff-line[data-diff-line="180"]')).toHaveCount(0);

    // 1. Unified mode jump must scroll to and highlight new_line=180 (NOT old_line=180).
    const trayJumpBtn = diffPane
      .locator("[data-review-tray-item] [data-review-tray-jump]")
      .first();
    await expect(trayJumpBtn).toBeVisible();
    await trayJumpBtn.click();

    const targetUnified = file.locator(
      '.diff-line[data-diff-side="ctx"][data-diff-line="180"]',
    );
    await expect(targetUnified).toBeVisible({ timeout: 5_000 });
    await expect(targetUnified).toContainText("ctx_line_old350_new180");
    await expect(targetUnified).toHaveClass(/\btarget\b/);

    // 2. Maximize right sidebar, switch to split mode, scroll back to top, and verify split mode jump too.
    await page.locator("[data-right-sidebar-zoom]").click();
    await diffPane.getByRole("button", { name: "Split" }).click();
    await expect(diffPane).toHaveAttribute("data-diff-effective-mode", "split");
    const scroller = diffPane.locator(".diff-main");
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(
      file.locator('.diff-split-cell.ctx[data-diff-side="old"][data-diff-line="180"]'),
    ).toBeVisible();
    await expect(
      file.locator('.diff-split-cell.ctx[data-diff-side="new"][data-diff-line="180"]'),
    ).toHaveCount(0);

    await trayJumpBtn.click();
    const targetSplit = file.locator(
      '.diff-split-cell.ctx[data-diff-side="new"][data-diff-line="180"]',
    );
    await expect(targetSplit).toBeVisible({ timeout: 5_000 });
    await expect(targetSplit).toContainText("ctx_line_old350_new180");
    await expect(targetSplit).toHaveClass(/\btarget\b/);
  });

  test("manual workspace selection and session switch cancel a pending diff jump", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const makeWsDiff = (label: string) => ({
      vcs: "jj",
      spec_label: "@",
      resolved_from_commit: "aaa111",
      resolved_to_commit: `bbb-${label}`,
      commits: [],
      files: [
        {
          path: `src/${label}.ts`,
          old_path: null,
          status: "modified",
          is_binary: false,
          too_large: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,1 +1,2 @@",
              old_start: 1,
              old_count: 1,
              new_start: 1,
              new_count: 2,
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: `// ${label} top` },
                { kind: "add", old_line: null, new_line: 2, text: `export const ws = "${label}";` },
              ],
            },
          ],
        },
      ],
    });

    const refWsA = {
      uid: "ref-ws-a",
      sessionKey: "local:s1",
      source: "diff",
      title: ".workspaces/ws-a/src/ws-a.ts (new L2 · @)",
      text: 'export const ws = "ws-a";',
      note: "Check ws-a",
      pane: "jj",
      anchor: ".workspaces/ws-a · @ · src/ws-a.ts new L2",
      diff: {
        filePath: "src/ws-a.ts",
        side: "new",
        startLine: 2,
        endLine: 2,
        revLabel: "@",
        workspace: "ws-a",
        resolvedFromCommit: "aaa111",
        resolvedToCommit: "bbb-ws-a",
        quote: 'export const ws = "ws-a";',
      },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    await page.addInitScript(
      ({ item }) => {
        localStorage.setItem("pt:references:local:s1", JSON.stringify([item]));
      },
      { item: refWsA },
    );

    const pendingWsAResponders: Array<() => void> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (req.type === "get_vcs_diff" && req.workspace === "ws-a") {
          pendingWsAResponders.push(() => {
            ws.send(
              JSON.stringify({
                id,
                res: { ok: true, data: makeWsDiff("ws-a") },
              }),
            );
          });
          return;
        }
        let data: unknown = { applied: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [
              makeSummary("local:s1", "Session One"),
              makeSummary("local:s2", "Session Two"),
            ],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          };
        } else if (req.type === "subscribe_session") {
          const title =
            req.session_key === "local:s2" ? "Session Two" : "Session One";
          data = makeSessionState(req.session_key, title);
        } else if (req.type === "session_evidence") {
          data = { session_key: req.session_key, entries: [] };
        } else if (req.type === "put_client_store_entry") {
          data = { saved: true };
        } else if (req.type === "list_vcs_workspaces") {
          data = ["ws-a", "ws-b"];
        } else if (req.type === "get_vcs_diff") {
          data = makeWsDiff(req.workspace || "default");
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    await expect(diffPane).toHaveAttribute("data-diff-loaded-workspace", "");
    const wsSelect = diffPane.locator("[data-diff-workspace]");
    await expect(wsSelect).toBeVisible();

    // 1. Trigger a jump to ws-a (its get_vcs_diff stays in-flight).
    await diffPane
      .locator("[data-review-tray-item] [data-review-tray-jump]")
      .first()
      .click();
    await expect(wsSelect).toHaveAttribute("data-value", "ws-a");

    // While ws-a is still loading, manually switch to ws-b.
    await wsSelect.click();
    const wsMenu = page.locator('[data-pt-select-menu][role="listbox"]');
    await expect(wsMenu).toBeVisible();
    await wsMenu.locator('[role="option"][data-select-value="ws-b"]').click();
    await expect(wsSelect).toHaveAttribute("data-value", "ws-b");
    await expect(diffPane).toHaveAttribute("data-diff-loaded-workspace", "ws-b");
    await expect(diffPane.locator('[data-diff-file="src/ws-b.ts"]')).toBeVisible();

    // Even after the old ws-a response finishes, manual selection ws-b must remain active.
    while (pendingWsAResponders.length > 0) {
      pendingWsAResponders.shift()?.();
    }
    await expect(wsSelect).toHaveAttribute("data-value", "ws-b");
    await expect(diffPane).toHaveAttribute("data-diff-loaded-workspace", "ws-b");

    // 2. Ensure Session Two also has the Review pane open, then return to Session One,
    // start a pending jump to ws-a, and switch to Session Two while ws-a is in-flight.
    await page.locator("aside.sidebar .session", { hasText: "Session Two" }).click();
    await openDiffPane(page);
    await expect(diffPane).toHaveAttribute("data-diff-loaded-workspace", "");

    await page.locator("aside.sidebar .session", { hasText: "Session One" }).click();
    await expect(diffPane).toBeVisible();
    await diffPane
      .locator("[data-review-tray-item] [data-review-tray-jump]")
      .first()
      .click();
    await expect(wsSelect).toHaveAttribute("data-value", "ws-a");

    await page.locator("aside.sidebar .session", { hasText: "Session Two" }).click();
    await expect(diffPane).toHaveAttribute("data-diff-loaded-workspace", "");
    await expect(wsSelect).toHaveAttribute("data-value", "");

    while (pendingWsAResponders.length > 0) {
      pendingWsAResponders.shift()?.();
    }
    await expect(wsSelect).toHaveAttribute("data-value", "");
    await expect(diffPane).toHaveAttribute("data-diff-loaded-workspace", "");
  });

  test("Modal focus trap only exempts menus owned by the topmost modal and Select exposes combobox ARIA", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/?demo");
    await expect(page.locator(".operator")).toBeVisible();

    // Open Settings modal (contains a <Select> for notification sound).
    await page.keyboard.press("Meta+Comma");
    const settingsModal = page.getByRole("dialog", { name: "Settings" });
    await expect(settingsModal).toBeVisible();
    const settingsModalId = await settingsModal.getAttribute("data-pt-modal-id");
    expect(settingsModalId).toBeTruthy();

    // Navigate to Notifications tab where Notification Sound <Select> lives.
    await settingsModal.getByRole("tab", { name: "Notifications" }).click();
    const soundSelect = settingsModal.locator(
      'button.pt-select-trigger[role="combobox"]',
    ).first();
    await expect(soundSelect).toBeVisible();

    // Verify closed select-only combobox ARIA attributes.
    await expect(soundSelect).toHaveAttribute("role", "combobox");
    await expect(soundSelect).toHaveAttribute("aria-haspopup", "listbox");
    await expect(soundSelect).toHaveAttribute("aria-expanded", "false");
    expect(await soundSelect.getAttribute("aria-controls")).toBeNull();
    expect(await soundSelect.getAttribute("aria-activedescendant")).toBeNull();

    // Open the Select menu via click and verify combobox + listbox + owner modal wiring.
    await soundSelect.click();
    const menu = page.locator('[data-pt-select-menu][role="listbox"]');
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute("data-pt-owner-modal-id", settingsModalId!);

    const listboxId = await menu.getAttribute("id");
    expect(listboxId).toBeTruthy();
    await expect(soundSelect).toHaveAttribute("aria-expanded", "true");
    await expect(soundSelect).toHaveAttribute("aria-controls", listboxId!);

    const initialActiveId = await soundSelect.getAttribute("aria-activedescendant");
    expect(initialActiveId).toBeTruthy();
    await expect(menu.locator(`#${initialActiveId}`)).toHaveAttribute("role", "option");

    // ArrowDown moves aria-activedescendant to a different option while keeping modal open.
    await page.keyboard.press("ArrowDown");
    const nextActiveId = await soundSelect.getAttribute("aria-activedescendant");
    expect(nextActiveId).toBeTruthy();
    expect(nextActiveId).not.toBe(initialActiveId);
    await expect(menu.locator(`#${nextActiveId}`)).toHaveAttribute("role", "option");

    // Escape closes the owned Select menu WITHOUT closing the Settings modal.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(settingsModal).toBeVisible();
    await expect(soundSelect).toHaveAttribute("aria-expanded", "false");
    expect(await soundSelect.getAttribute("aria-controls")).toBeNull();
    expect(await soundSelect.getAttribute("aria-activedescendant")).toBeNull();

    // Inject an unrelated portaled menu owned by a different/underlying modal into .shell.
    // The active topmost modal's focus trap and Escape handler must NOT exempt it.
    await page.evaluate(() => {
      const shell = document.querySelector(".shell") ?? document.body;
      const staleMenu = document.createElement("div");
      staleMenu.className = "context-menu";
      staleMenu.setAttribute("data-stale-foreign-menu", "true");
      staleMenu.setAttribute("data-pt-owner-modal-id", "other-underlying-modal");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "foreign-menu-btn";
      btn.textContent = "Foreign menu item";
      staleMenu.appendChild(btn);
      shell.appendChild(staleMenu);
      btn.focus();
    });

    // Focus must be pulled back inside the topmost Settings modal, NOT retained by the foreign menu.
    const focusInsideSettings = await settingsModal.evaluate((modal) =>
      modal.contains(document.activeElement),
    );
    expect(focusInsideSettings).toBe(true);

    // Escape must still close the topmost Settings modal (not blocked by the foreign menu).
    await page.keyboard.press("Escape");
    await expect(settingsModal).toHaveCount(0);

    // Clean up injected element.
    await page.evaluate(() => {
      document.querySelector('[data-stale-foreign-menu="true"]')?.remove();
    });
  });
});
