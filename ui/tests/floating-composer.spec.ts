import { test, expect, type Page } from "@playwright/test";

function makeSummary(opts: {
  sessionKey: string;
  sessionId: string;
  title: string;
  waiting?: boolean;
}) {
  return {
    session_key: opts.sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: opts.sessionId,
    project_path: "/tmp/floating-demo",
    project_name: "floating-demo",
    title: opts.title,
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: opts.waiting
        ? {
            id: "req-float-1",
            kind: "ask_user_question",
            summary: "Choose deployment target",
          }
        : null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeTallInterrogative() {
  return {
    id: "req-float-1",
    kind: "ask_user_question",
    question: "Choose deployment strategy",
    payload: {
      questions: [
        {
          id: "q1",
          question: "Choose deployment strategy",
          context: [
            "### Rollout checklist",
            "",
            ...Array.from(
              { length: 24 },
              (_, i) =>
                `- Checklist item ${i + 1}: verify staging telemetry and rollback hooks before promoting.`,
            ),
          ].join("\n"),
          mode: "single_select",
          allow_free_text: false,
          options: [
            {
              id: "opt-canary",
              label: "Canary rollout",
              description: "Shift 10% traffic first.",
            },
            {
              id: "opt-blue-green",
              label: "Blue/Green swap",
              description: "Switch entire pool with instant rollback.",
            },
            {
              id: "opt-rolling",
              label: "Rolling update",
              description: "Replace instances sequentially.",
            },
          ],
        },
      ],
    },
  };
}

async function openFloatingComposer(page: Page) {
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
  return floatingMain;
}

test("floating composer renders tall pending interview in-flow, capped at 520px, scrollable, and interactive", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const submittedResponses: Array<Record<string, unknown>> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary({
              sessionKey: "local:float-iv",
              sessionId: "float-iv",
              title: "Floating Interview",
              waiting: true,
            }),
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
          header: {
            title: "Floating Interview",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/floating-demo",
            project_cwd: "/tmp/floating-demo",
            active_facet: "execute",
            active_model: "Model",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [makeTallInterrogative()],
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
      } else if (req.type === "respond_interrogative") {
        submittedResponses.push(req);
        data = { applied: true };
      } else if (req.type === "session_evidence") {
        data = { entries: [] };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          path: req.rel_path ?? "README.md",
          content: "# Floating Interview\n\nPreview content.\n",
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

  await page.goto("/");
  await expect(page.locator(".interview-overlay")).toBeVisible();

  const floatingMain = await openFloatingComposer(page);
  await expect(
    floatingMain.locator("[data-floating-waiting-badge]"),
  ).toBeVisible();

  const overlay = floatingMain.locator(".interview-overlay");
  await expect(overlay).toBeVisible();

  const viewportHeight = page.viewportSize()!.height;
  const maxAllowedHeight = Math.min(viewportHeight * 0.68, 520);

  const mainBox = await floatingMain.boundingBox();
  const overlayBox = await overlay.boundingBox();
  expect(mainBox).not.toBeNull();
  expect(overlayBox).not.toBeNull();

  // Floating shell stays within min(68vh, 520px), and overlay is visible with substantial height.
  expect(mainBox!.height).toBeLessThanOrEqual(maxAllowedHeight + 1);
  expect(overlayBox!.height).toBeGreaterThan(40);
  expect(overlayBox!.y + overlayBox!.height).toBeLessThanOrEqual(
    mainBox!.y + mainBox!.height + 1,
  );

  // Tall interview body overflows and scrolls cleanly inside the capped floating container.
  const body = overlay.locator(".interview-body");
  const scrollMetrics = await body.evaluate((el) => {
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    return {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      before,
      after: el.scrollTop,
    };
  });
  expect(scrollMetrics.scrollHeight).toBeGreaterThan(
    scrollMetrics.clientHeight + 20,
  );
  expect(scrollMetrics.after).toBeGreaterThan(scrollMetrics.before);

  // Interview options and submit remain interactive in floating mode.
  const canaryOption = overlay.getByRole("button", {
    name: /Canary rollout/i,
  });
  await canaryOption.scrollIntoViewIfNeeded();
  await canaryOption.click();

  const submitBtn = overlay.getByRole("button", { name: /Submit answers/i });
  if (!(await submitBtn.isVisible())) {
    const nextBtn = overlay
      .locator('button.primary[type="submit"], button.primary')
      .last();
    await nextBtn.scrollIntoViewIfNeeded();
    await nextBtn.click();
  }
  await expect(submitBtn).toBeVisible();
  await submitBtn.scrollIntoViewIfNeeded();
  await submitBtn.click();

  await expect.poll(() => submittedResponses.length).toBe(1);
});

test("floating composer hides overview popover and todo bar so composer stays clickable", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary({
              sessionKey: "local:float-ov",
              sessionId: "float-ov",
              title: "Floating Overview",
            }),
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
          header: {
            title: "Floating Overview",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/floating-demo",
            project_cwd: "/tmp/floating-demo",
            active_facet: "execute",
            active_model: "Model",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [
            {
              kind: "turn",
              turn_id: "t1",
              prompt_id: "p1",
              user_prompt: { text: "Check overview and todos" },
              pre_answer_prose: [],
              activity_groups: [],
              final_answer_markdown: "Done.",
              completion: { state: "completed_collapsed", duration_ms: 500 },
            },
          ],
          interrogatives: [],
          attached: {
            jobs: [
              {
                handle: "job-1",
                job_kind: "shell",
                status: "running",
                label: "cargo test",
              },
            ],
            todos: [
              {
                id: "td-1",
                title: "Verify floating composer hides todo bar",
                status: "in_progress",
                depends_on: [],
              },
            ],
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
          content: "# Floating Overview\n\nPreview content.\n",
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

  await page.goto("/");

  // Open overview popover and confirm both overview popover and todo bar are visible before floating.
  const overviewTrigger = page.locator("[data-overview-trigger]");
  await expect(overviewTrigger).toBeVisible();
  await overviewTrigger.click();

  const overviewPopover = page.locator("[data-overview-popover]");
  const todoBar = page.locator("[data-todo-bar]");
  await expect(overviewPopover).toBeVisible();
  await expect(todoBar).toBeVisible();

  const floatingMain = await openFloatingComposer(page);

  await expect(floatingMain.locator(".overview-popover")).toBeHidden();
  await expect(floatingMain.locator(".todo-bar")).toBeHidden();

  const displays = await floatingMain.evaluate((el) => {
    const ov = el.querySelector(".overview-popover");
    const td = el.querySelector(".todo-bar");
    return {
      overview: ov ? getComputedStyle(ov).display : null,
      todoBar: td ? getComputedStyle(td).display : null,
    };
  });
  expect(displays.overview).toBe("none");
  expect(displays.todoBar).toBe("none");

  // Floating composer input is unobstructed and accepts clicks + typing.
  const composer = floatingMain.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await composer.click();
  await page.keyboard.type("hello floating");
  await expect(composer).toContainText("hello floating");
});
