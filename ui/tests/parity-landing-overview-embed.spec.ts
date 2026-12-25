import { test, expect, type Page } from "@playwright/test";

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    session_key: "local:sess-main",
    host_id: "local",
    session_id: "sess-main",
    title: "Parity Session",
    project_name: "atlas",
    project_path: "/work/atlas",
    lifecycle: "live",
    activity: "idle",
    active_model: "Model",
    active_facet: "execute",
    updated_at: "2026-12-23T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
    ...overrides,
  };
}

async function setupParityBridge(
  page: Page,
  opts: {
    sessions?: Array<Record<string, unknown>>;
    hosts?: Array<Record<string, unknown>>;
    transcript?: unknown[];
    attached?: Record<string, unknown>;
    evidence?: unknown[];
    plan?: Record<string, unknown> | null;
  } = {},
) {
  const sessions = opts.sessions ?? [makeSession()];
  const hosts = opts.hosts ?? [
    {
      host_id: "local",
      label: "Local",
      is_local: true,
      connection_state: "connected",
    },
    {
      host_id: "ssh:prod",
      label: "prod",
      ssh_target: "prod",
      is_local: false,
      connection_state: "connected",
    },
  ];
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts,
        };
      } else if (req.type === "list_projects") {
        data = {
          projects: [
            {
              host_id: "local",
              project_path: "/work/atlas",
              project_name: "atlas",
              source: "recent",
            },
            {
              host_id: "ssh:prod",
              project_path: "/srv/shared-svc",
              project_name: "shared-svc",
              source: "recent",
            },
          ],
          roots: [],
        };
      } else if (req.type === "subscribe_session") {
        const isTarget = req.session_key === sessions[0]?.session_key;
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/work/atlas",
            cwd: "/work/atlas",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: isTarget ? (opts.transcript ?? []) : [],
          interrogatives: [],
          attached: isTarget
            ? {
                jobs: [],
                todos: [],
                surfaces: [],
                flags: [],
                artifacts: [],
                active_plan: opts.plan ?? null,
                ...(opts.attached ?? {}),
              }
            : {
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
        data = {
          session_key: req.session_key,
          entries: opts.evidence ?? [],
        };
      } else if (req.type === "diff_summary") {
        data = { vcs: "git", files: [], truncated: false };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          rel_path: req.rel_path ?? "src/app.ts",
          content: "export const ok = true;\n",
          sha256: "abc",
          size: 24,
          truncated: false,
        };
      } else if (req.type === "open_artifact_sandbox") {
        const relPath = String(req.rel_path ?? "");
        if (relPath.includes("missing")) {
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: "File not found: " + relPath },
            }),
          );
          return;
        }
        data = {
          sandbox_url: "about:blank",
          frame_nonce: "nonce-1",
        };
      } else if (req.type === "get_job_output") {
        data = {
          handle: req.handle,
          status: "running",
          output: "Running audit...\n",
          truncated: false,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

test("Empty draft landing consolidates into a single clickable project-selector button without duplicate compose-draft-bar", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await setupParityBridge(page, {
    sessions: [makeSession({ session_key: "local:sess-empty" })],
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?pt_token=test");

  // Non-draft empty session: static landing badge, no clickable project picker button, no draft bar.
  const landing = page.locator("[data-empty-session-landing]");
  await expect(landing).toBeVisible();
  await expect(landing.locator(".empty-session-project")).toHaveText("atlas");
  await expect(page.locator("[data-composer-project]")).toHaveCount(0);
  await expect(page.locator("[data-composer-draft-project-bar]")).toHaveCount(0);

  // Open a new draft session (Cmd+N): single clickable project picker inside .empty-session-landing, zero .compose-draft-bar!
  await page.locator("[data-composer]").click();
  await page.keyboard.press("Meta+KeyN");

  await expect(landing).toBeVisible();
  await expect(page.locator("[data-composer-draft-project-bar]")).toHaveCount(0);
  const projectBtn = page.locator("[data-composer-project]");
  await expect(projectBtn).toHaveCount(1);
  await expect(projectBtn).toBeVisible();
  await expect(landing.locator("[data-composer-project]")).toHaveCount(1);
  await expect(projectBtn).toHaveText("atlas");
  await expect(projectBtn).toHaveAttribute("aria-haspopup", "dialog");
  await expect(projectBtn.locator(".composer-project-chevron")).toBeVisible();

  // Clicking the landing project button opens the project picker dialog and retargets cleanly without duplicating badges.
  await projectBtn.click();
  const dialog = page.getByRole("dialog", { name: "Open project" });
  await expect(dialog).toBeVisible();
  await page.getByLabel("Device or host").click();
  await page.getByRole("option", { name: /prod/i }).click();
  await page.getByLabel("Search projects or enter path").fill("/srv/shared-svc");
  const manualOption = page.locator('[data-project-option="ssh:prod:/srv/shared-svc"]');
  await expect(manualOption).toBeVisible();
  await manualOption.click();

  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[data-composer-draft-project-bar]")).toHaveCount(0);
  await expect(page.locator("[data-composer-project]")).toHaveCount(1);
  await expect(projectBtn).toHaveText("shared-svc · prod");
});

test("OverviewPopover stays open non-modally while stepping through plan, diff, files, jobs, and uploads until explicitly dismissed", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await setupParityBridge(page, {
    plan: {
      path: "/work/atlas/PLAN.md",
      content: "# Plan\n\n- Step 1\n",
      status: "active",
    },
    attached: {
      jobs: [
        {
          handle: "sub-1",
          label: "Audit subagent",
          job_kind: "subagent",
          status: "running",
        },
      ],
      flags: [{ path: "/work/atlas/src/app.ts", mode: "read" }, { path: "./PLAN.md" }],
      artifacts: [
        {
          artifact_key: "art-1",
          kind: "html",
          title: "Architecture",
          path: "docs/arch.html",
          source: "scratch",
          mentioned: true,
        },
      ],
    },
    evidence: [
      {
        call_id: "c-1",
        turn_index: 0,
        kind: "edit",
        abs_path: "/work/atlas/src/app.ts",
        diff_preview: {
          summary: "Edited app.ts",
          new_path: "src/app.ts",
          added_lines: 4,
          removed_lines: 1,
        },
      },
    ],
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        user_prompt: {
          text: "Review these files",
          attachments: [
            {
              attachment_id: "att-1",
              media_type: "application/pdf",
              byte_length: 1024,
              availability: "available",
              text_fallback: "spec.pdf",
            },
          ],
        },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "Done.",
        completion: { state: "completed" },
      },
    ],
  });
  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");

  // Subagent auto-expands Overview; stepping through every item kind keeps Overview open.
  const popover = page.locator("[data-overview-popover]");
  const trigger = page.locator("[data-overview-trigger]");
  await expect(popover).toBeVisible();

  await expect(popover.locator('[data-overview-item="file:flag:PLAN.md"]')).toHaveCount(0);
  await popover.locator('[data-overview-item="plan"]').click();
  await expect(popover).toBeVisible();
  await expect(page.locator('[data-pane="plan"]')).toBeVisible();

  await popover.locator('[data-overview-item="job:sub-1"]').click();
  await expect(popover).toBeVisible();
  await expect(page.locator('[data-pane="job:sub-1"]')).toBeVisible();

  await popover.locator('[data-overview-item="artifact:attached:art-1"]').click();
  await expect(popover).toBeVisible();
  await expect(page.locator('[data-pane="file:art-1"]')).toBeVisible();

  await popover.locator("[data-overview-open-diff]").click();
  await expect(popover).toBeVisible();
  await expect(page.locator('[data-pane="jj"]')).toBeVisible();

  await expect(popover.locator('[data-overview-group="uploads"]')).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  // Explicit dismissal via Escape closes Overview and restores focus to trigger.
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("Inline <agent-embed> is chromeless with hover/focus-revealed top-right expand button and clean error framing", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });
  await setupParityBridge(page, {
    transcript: [
      {
        kind: "turn",
        turn_id: "t-embed",
        prompt_id: "p-embed",
        user_prompt: { text: "Show widget" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown:
          '<agent-embed src="widget.html" title="Metrics Card" />\n\n<agent-embed src="missing.html" title="Missing Card" />',
        completion: { state: "completed" },
      },
    ],
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?pt_token=test");

  const okEmbed = page.locator('[data-agent-embed][data-embed-src="widget.html"]');
  await expect(okEmbed).toBeVisible();

  // No permanent .agent-embed-bar header strip or outer border on chromeless embed.
  await expect(page.locator(".agent-embed-bar")).toHaveCount(0);
  await expect(page.locator(".agent-embed-title")).toHaveCount(0);
  const embedStyle = await okEmbed.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      borderTopWidth: cs.borderTopWidth,
      position: cs.position,
    };
  });
  expect(embedStyle.borderTopWidth).toBe("0px");
  expect(embedStyle.position).toBe("relative");

  // Floating icon-only expand button positioned top-right, hidden until hover or focus-within.
  const expandBtn = okEmbed.locator("[data-embed-open-sidebar]");
  await expect(expandBtn).toHaveAttribute("aria-label", "Open Metrics Card in pane");
  await expect(expandBtn).toHaveText("");
  const btnLayout = await expandBtn.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { position: cs.position, top: cs.top, right: cs.right };
  });
  expect(btnLayout).toEqual({ position: "absolute", top: "8px", right: "8px" });

  // Move pointer away -> opacity 0 on hover-capable device.
  await page.mouse.move(10, 10);
  await expect
    .poll(() => expandBtn.evaluate((el) => Number(getComputedStyle(el).opacity)))
    .toBe(0);

  // Focus button via keyboard -> :focus-within reveals it at opacity 1.
  await expandBtn.focus();
  await expect
    .poll(() => expandBtn.evaluate((el) => Number(getComputedStyle(el).opacity)))
    .toBe(1);

  // Blur -> hides again; hovering embed reveals it.
  await expandBtn.blur();
  await expect
    .poll(() => expandBtn.evaluate((el) => Number(getComputedStyle(el).opacity)))
    .toBe(0);
  await okEmbed.hover();
  await expect
    .poll(() => expandBtn.evaluate((el) => Number(getComputedStyle(el).opacity)))
    .toBe(1);

  // Clicking expand button opens artifact in right sidebar.
  await expandBtn.click();
  await expect(page.locator('[data-tab-id="fs:widget.html"]')).toBeVisible();

  // Error fallback embed retains clean bordered framing.
  const errEmbed = page.locator('[data-agent-embed][data-embed-src="missing.html"]');
  const errBox = errEmbed.locator("[data-agent-embed-error]");
  await expect(errBox).toBeVisible();
  const errBorder = await errBox.evaluate((el) => getComputedStyle(el).borderTopWidth);
  expect(errBorder).toBe("1px");
});

test("Overview keeps deliverables and active or unknown jobs visible above folded history", async ({ page }) => {
  const scratch = (key: string, updated_at_ms: number, mentioned = false) => ({
    artifact_key: key, source: "scratch", kind: "markdown", title: key.split("/").at(-1),
    path: `/sessions/demo/scratch/${key}`, updated_at_ms, mentioned,
  });
  const statuses = ["completed", "running", "failed", "future_state", "cancelled", "timed_out"];
  await setupParityBridge(page, {
    transcript: [{
      kind: "turn", turn_id: "t-1", prompt_id: "p-1", user_prompt: { text: "Review" },
      pre_answer_prose: [], activity_groups: [], final_answer_markdown: "Done.",
      completion: { state: "completed" },
    }],
    plan: { path: "/sessions/demo//scratch/./plan.md" },
    attached: {
      artifacts: [
        scratch("plan.md", 99, true), scratch("report.md", 1, true),
        scratch("a/review.md", 2), scratch("z/review.md", 3),
        ...Array.from({ length: 20 }, (_, i) => scratch(`note-${i}.md`, 1)),
      ],
      jobs: statuses.map((status) => ({ status, handle: status, job_kind: "shell" })),
    },
  });
  await page.setViewportSize({ width: 1100, height: 1000 });
  await page.goto("/?pt_token=test");
  await page.locator("[data-overview-trigger]").click();
  const pop = page.locator("[data-overview-popover]");
  const files = pop.locator('[data-overview-group="files"]');
  await expect(files).not.toContainText("plan.md");
  await expect(files.getByText("report.md")).toBeVisible();
  await expect(files.getByText("a/review.md")).toBeHidden();
  const jobs = pop.locator("[data-overview-job-status]:visible");
  await expect(jobs).toHaveText(["running", "future_state"]);
  await pop.getByText("Finished (4 · 2 failed)").click();
  await expect(jobs).toHaveText(["running", "future_state", "failed", "timed_out", "completed", "cancelled"]);
  await files.getByText("Other scratch files (22)").click();
  await expect(files.locator("details .overview-row-main").nth(0)).toHaveText("z/review.md");
  await expect(files.locator("details .overview-row-main").nth(1)).toHaveText("a/review.md");
  await expect.poll(async () => (await pop.boundingBox())!.height).toBeGreaterThan(440);
  for (const width of [1100, 510]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => pop.evaluate(el =>
      el.getBoundingClientRect().bottom - document.querySelector(".compose-wrap")!.getBoundingClientRect().top,
    )).toBeLessThan(0);
  }
  await page.setViewportSize({ width: 1100, height: 1000 });
  await expect(jobs).toHaveCount(6);
  await pop.locator('[data-overview-close]').click();
  await page.locator("[data-overview-trigger]").click();
  await expect(jobs).toHaveCount(2);
  await expect(files.getByText("z/review.md")).toBeHidden();
});
