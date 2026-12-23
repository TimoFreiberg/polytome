import { test, expect, type Page } from "@playwright/test";

function makeSession() {
  return {
    session_key: "local:sess-empty-landing",
    host_id: "local",
    session_id: "sess-empty-landing",
    title: "Empty Session Landing",
    project_name: "atlas",
    project_path: "/tmp/atlas",
    lifecycle: "live",
    activity: "idle",
    active_model: "Model",
    active_facet: "execute",
    updated_at: "2026-12-23T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
  };
}

async function setupMockBridge(page: Page) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSession()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/atlas",
            cwd: "/tmp/atlas",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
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
      } else if (req.type === "session_evidence") {
        data = { entries: [] };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          path: req.rel_path ?? "README.md",
          content: "# Atlas\n\nEmpty session test fixture.\n",
          mtime_ms: 1,
          truncated: false,
          binary: false,
        };
      } else if (req.type === "diff_summary") {
        data = { vcs: "git", files: [], truncated: false };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

test("empty-session landing collapses thread-wrap, centers composer, and resets in floating mode", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMockBridge(page);
  await page.goto("/");

  const chat = page.locator(".chat.is-empty-session");
  const stage = chat.locator(".chat-stage");
  const threadWrap = chat.locator(".thread-wrap");
  const landing = chat.locator("[data-empty-session-landing]");
  const composeWrap = chat.locator(".compose-wrap");

  await expect(chat).toBeVisible();
  await expect(landing).toBeVisible();
  await expect(composeWrap).toBeVisible();

  // .thread-wrap must collapse to 0 height in an empty session so it doesn't push landing+composer to the bottom.
  const threadWrapBox = await threadWrap.boundingBox();
  expect(threadWrapBox).not.toBeNull();
  expect(threadWrapBox!.height).toBe(0);

  // .empty-session-landing + .compose-wrap should be vertically centered inside .chat-stage (with 6vh bottom padding).
  const stageBox = await stage.boundingBox();
  const landingBox = await landing.boundingBox();
  const composeBox = await composeWrap.boundingBox();
  expect(stageBox).not.toBeNull();
  expect(landingBox).not.toBeNull();
  expect(composeBox).not.toBeNull();

  const stagePadBottom = await stage.evaluate((el) =>
    parseFloat(getComputedStyle(el).paddingBottom),
  );
  const contentTop = landingBox!.y;
  const contentBottom = composeBox!.y + composeBox!.height;
  const contentCenterY = (contentTop + contentBottom) / 2;
  const availableCenterY =
    stageBox!.y + (stageBox!.height - stagePadBottom) / 2;

  expect(Math.abs(contentCenterY - availableCenterY)).toBeLessThanOrEqual(24);
  expect(contentTop - stageBox!.y).toBeGreaterThan(100);
  expect(stageBox!.y + stageBox!.height - contentBottom).toBeGreaterThan(100);

  // Open a file tab, maximize the right sidebar, and summon the floating composer.
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("pt-open-file", {
        detail: { rel_path: "README.md", pin: true },
      }),
    );
  });

  const zoomBtn = page.locator("[data-right-sidebar-zoom]");
  await expect(zoomBtn).toBeVisible();
  await zoomBtn.click();
  await expect(page.locator("[data-workbench]")).toHaveAttribute(
    "data-workbench-layout",
    "full",
  );

  const floatingToggle = page.locator("[data-floating-composer-toggle]");
  await expect(floatingToggle).toBeVisible();
  await floatingToggle.click();

  const floatingMain = page.locator(".workbench-main.floating");
  await expect(floatingMain).toBeVisible();
  await expect(floatingMain.locator(".empty-session-landing")).toBeHidden();

  const floatingStageStyles = await floatingMain
    .locator(".chat.is-empty-session .chat-stage")
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        paddingBottom: cs.paddingBottom,
        justifyContent: cs.justifyContent,
      };
    });
  expect(floatingStageStyles.paddingBottom).toBe("0px");
  expect(floatingStageStyles.justifyContent).toBe("flex-start");
});
