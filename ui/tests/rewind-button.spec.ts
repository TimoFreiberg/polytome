import { test, expect, type Page } from "@playwright/test";

interface RewindMockOptions {
  rewindError?: string;
}

async function setupRewindMock(page: Page, opts: RewindMockOptions = {}) {
  const rewindCalls: Array<{ session_key?: string; target_id?: string }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { req, id } = msg;
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:rewind-test",
              host_id: "local",
              remote_host_label: null,
              session_id: "rewind-test",
              title: "Rewind Test Session",
              project_path: "/repo/demo",
              project_name: "demo",
              starred: false,
              lifecycle: "live",
              activity: {},
              archive_risk: { requires_double_confirm: false, at_risk_items: [] },
              warm_cache: { state: "unknown_or_cold" },
            },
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
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          has_older_history: false,
          header: {
            title: "Rewind Test Session",
            title_is_manual: false,
            starred: false,
            cwd: "/repo/demo",
            project_cwd: "/repo/demo",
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
          transcript: [
            {
              kind: "turn",
              turn_id: "t-1",
              generation: 1,
              prompt_id: "p-1",
              rewind_target_id: "rw-1",
              user_prompt: {
                text: "Refactor the session transport so reconnects reuse the stream cursor.",
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Done.",
              completion: { state: "completed_collapsed", duration_ms: 400 },
              started_at_ms: Date.now() - 5_000,
              ended_at_ms: Date.now() - 4_600,
            },
          ],
          interrogatives: [],
          queued_inputs: [],
          fyi_updates: [],
          attached: {
            jobs: [],
            artifacts: [],
            surfaces: [],
            flags: [],
            todos: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "rewind_session") {
        rewindCalls.push({
          session_key: req.session_key,
          target_id: req.target_id,
        });
        if (opts.rewindError) {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "rewind_failed", message: opts.rewindError },
              },
            }),
          );
          return;
        }
        data = { rewound: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return { rewindCalls };
}

test("inline two-click rewind button: zero layout shift, 500ms anti-double-click guard, Escape/outside-click dismissal, and confirm flow", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const { rewindCalls } = await setupRewindMock(page);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/?pt_token=test");

  const turn = page.locator('article[data-turn="t-1"]');
  const rewindBtn = turn.locator("button.msg-action.rewind.rewind-btn");
  const rewindAnchor = turn.locator(".rewind-anchor");
  const rewindPopover = turn.locator(".rewind-popover");
  await expect(turn).toBeVisible();

  await turn.locator(".operator-wrap").hover();
  const idleBox = await rewindBtn.boundingBox();
  expect(idleBox).not.toBeNull();
  expect(Math.round(idleBox!.width)).toBe(26);
  expect(Math.round(idleBox!.height)).toBe(26);

  // 1st click enters arming state (500ms anti-double-click guard) without moving the button.
  await rewindBtn.click();
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");
  await expect(rewindBtn).toHaveAttribute("aria-disabled", "true");
  await expect(rewindBtn).toBeFocused();
  await expect(rewindAnchor).toHaveAttribute("data-rewind-confirm", "true");
  await expect(rewindPopover).toHaveAttribute("data-open", "true");
  await expect(rewindPopover).toHaveAttribute("data-armed", "false");
  await expect(rewindPopover).toContainText(
    "Remove this turn and all later turns? Files on disk stay unchanged.",
  );
  await expect(rewindPopover).toContainText("Arming…");

  // Button stays visible (opacity 1) even after pointer leaves .operator-wrap.
  await page.mouse.move(10, 10);
  await expect(rewindBtn).toHaveCSS("opacity", "1");
  const armingBox = await rewindBtn.boundingBox();
  expect(armingBox).toEqual(idleBox);

  // Immediate accidental double-click at the exact same spot during arming is ignored
  // without losing focus (use mouse.click so Playwright doesn't wait for aria-disabled to clear).
  await page.mouse.click(
    idleBox!.x + idleBox!.width / 2,
    idleBox!.y + idleBox!.height / 2,
  );
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");
  await expect(rewindBtn).toBeFocused();
  expect(rewindCalls).toHaveLength(0);

  // Dismissing during arming via Escape cancels the pending arming timer cleanly.
  await page.keyboard.press("Escape");
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");
  await expect(rewindPopover).toHaveAttribute("data-open", "false");
  await expect(turn.locator("[data-rewind-confirm]")).toHaveCount(0);
  await expect(rewindBtn).toBeFocused();
  await page.waitForTimeout(600);
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");

  // Re-arm and wait for the 500ms cooldown to transition to armed in the exact same spot.
  await rewindBtn.click();
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  await expect(rewindBtn).not.toHaveAttribute("aria-disabled", "true");
  await expect(rewindPopover).toHaveAttribute("data-armed", "true");
  await expect(rewindPopover).toContainText(
    "Click again to rewind · Esc to cancel",
  );
  await page.mouse.move(10, 10);
  await expect(rewindBtn).toHaveCSS("opacity", "1");
  const armedBox = await rewindBtn.boundingBox();
  expect(armedBox).toEqual(idleBox);

  // Clicking outside .rewind-anchor disarms back to idle without invoking rewind.
  await turn.locator(".operator").click();
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");
  await expect(rewindPopover).toHaveAttribute("data-open", "false");
  await expect(turn.locator("[data-rewind-confirm]")).toHaveCount(0);
  expect(rewindCalls).toHaveLength(0);

  // Re-arm, wait until armed, and click the exact same spot to invoke rewind.
  await turn.locator(".operator-wrap").hover();
  await rewindBtn.click();
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  await rewindBtn.click();
  await expect.poll(() => rewindCalls.length).toBe(1);
  expect(rewindCalls[0]?.target_id).toBe("rw-1");
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");

  expect(pageErrors).toEqual([]);
});

test("inline two-click rewind button surfaces .rewind-error on failure and honors prefers-reduced-motion", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.emulateMedia({ reducedMotion: "reduce" });
  const { rewindCalls } = await setupRewindMock(page, {
    rewindError: "Cannot rewind active checkpoint",
  });
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/?pt_token=test");

  const turn = page.locator('article[data-turn="t-1"]');
  const rewindBtn = turn.locator("button.msg-action.rewind.rewind-btn");
  await expect(turn).toBeVisible();

  await turn.locator(".operator-wrap").hover();
  await rewindBtn.click();
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");

  // Under prefers-reduced-motion: reduce, spin and ring animations are disabled,
  // while the 500ms anti-double-click guard still blocks immediate clicks.
  const reducedMotionStyles = await rewindBtn.evaluate((btn) => {
    const icon = btn.querySelector(".rewind-icon") as HTMLElement;
    const ring = btn.querySelector(".rewind-ring") as HTMLElement;
    const rect = btn.querySelector(".rewind-ring rect") as HTMLElement;
    return {
      iconAnim: getComputedStyle(icon).animationName,
      rectAnim: getComputedStyle(rect).animationName,
      ringOpacity: getComputedStyle(ring).opacity,
    };
  });
  expect(reducedMotionStyles.iconAnim).toBe("none");
  expect(reducedMotionStyles.rectAnim).toBe("none");
  expect(reducedMotionStyles.ringOpacity).toBe("0");

  // Click immediately while aria-disabled="true" (force bypasses Playwright's enabled wait).
  await rewindBtn.click({ force: true });
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");
  expect(rewindCalls).toHaveLength(0);

  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  await rewindBtn.click();

  const rewindError = turn.locator("[data-rewind-error]");
  await expect(rewindError).toBeVisible();
  await expect(rewindError).toContainText("Cannot rewind active checkpoint");

  expect(pageErrors).toEqual([]);
});

test("holding Enter on focused rewind button does not auto-confirm after 500ms; releasing and pressing again confirms", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const { rewindCalls } = await setupRewindMock(page);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/?pt_token=test");

  const turn = page.locator('article[data-turn="t-1"]');
  const rewindBtn = turn.locator("button.msg-action.rewind.rewind-btn");
  await expect(turn).toBeVisible();

  await rewindBtn.focus();
  await expect(rewindBtn).toBeFocused();

  // Initial Enter press (held down) starts arming.
  await page.keyboard.down("Enter");
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");

  // Repeated Enter keydown (repeat: true) after 500ms must be prevented and must NOT confirm rewind.
  await page.keyboard.down("Enter");
  const repeatPrevented = await rewindBtn.evaluate((btn) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    btn.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(repeatPrevented).toBe(true);
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  expect(rewindCalls).toHaveLength(0);

  // Releasing Enter and pressing Enter again confirms rewind.
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect.poll(() => rewindCalls.length).toBe(1);
  expect(rewindCalls[0]?.target_id).toBe("rw-1");
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");

  expect(pageErrors).toEqual([]);
});

test("Tabbing away from armed rewind button disarms it cleanly without stealing focus", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const { rewindCalls } = await setupRewindMock(page);
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/?pt_token=test");

  const turn = page.locator('article[data-turn="t-1"]');
  const rewindBtn = turn.locator("button.msg-action.rewind.rewind-btn");
  const rewindPopover = turn.locator(".rewind-popover");
  await expect(turn).toBeVisible();

  await rewindBtn.focus();
  await page.keyboard.press("Enter");
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  await expect(rewindBtn).toBeFocused();

  // Tab away from .rewind-anchor -> disarms cleanly without stealing focus back.
  await page.keyboard.press("Tab");
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");
  await expect(rewindPopover).toHaveAttribute("data-open", "false");
  await expect(turn.locator("[data-rewind-confirm]")).toHaveCount(0);
  await expect(rewindBtn).not.toBeFocused();

  // Pressing Escape after tabbing away must not steal focus back to the rewind button.
  await page.keyboard.press("Escape");
  await expect(rewindBtn).not.toBeFocused();
  expect(rewindCalls).toHaveLength(0);

  expect(pageErrors).toEqual([]);
});
