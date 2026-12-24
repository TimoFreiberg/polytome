import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "Jobs Plan Todos Audit",
  title_is_manual: false,
  starred: false,
  cwd: "/repo",
  project_cwd: "/repo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary(turnInFlight = false) {
  return {
    session_key: "local:r2",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r2",
    project_path: "/repo",
    project_name: "repo",
    title: "Jobs Plan Todos Audit",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: turnInFlight,
      active_job_count: 1,
      active_service_count: 0,
      waiting_interrogative: null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

async function installClipboardSpy(page: Page) {
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as Record<string, unknown>).__copiedTexts = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
        readText: async () => copied[copied.length - 1] ?? "",
      },
    });
  });
}

async function installFailingClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("clipboard denied");
        },
        readText: async () => "",
      },
    });
    document.execCommand = () => false;
  });
}

async function setupMock(
  page: Page,
  opts: {
    activeTabId: string;
    tabs: Array<{ id: string; kind: string; title: string; scroll_top?: number }>;
    jobs?: unknown[];
    jobOutputs?: Record<string, { stdout: string; stderr: string }>;
    deferStderr?: boolean;
    todos?: unknown[];
    activePlan?: { path?: string; content: string } | null;
    turns?: unknown[];
    evidence?: unknown[];
  },
) {
  const calls: Array<{ type: string; [k: string]: unknown }> = [];
  let releaseStderr: (() => void) | null = null;
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      calls.push(req);
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(false)],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:r2": {
                open: true,
                layout: "split",
                active_tab_id: opts.activeTabId,
                tabs: opts.tabs.map((t) => ({
                  ...t,
                  scroll_top: t.scroll_top ?? 0,
                })),
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:r2",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: opts.turns ?? [],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: opts.jobs ?? [],
            todos: opts.todos ?? [],
            active_plan: opts.activePlan ?? null,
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
      } else if (req.type === "get_job_output") {
        const handle = String(req.handle ?? "");
        const stream = req.stream === "stderr" ? "stderr" : "stdout";
        const out = opts.jobOutputs?.[handle] ?? { stdout: "", stderr: "" };
        data = {
          handle,
          stream,
          content: stream === "stderr" ? out.stderr : out.stdout,
        };
        if (stream === "stderr" && opts.deferStderr) {
          releaseStderr = () =>
            ws.send(JSON.stringify({ id, res: { ok: true, data } }));
          return;
        }
      } else if (req.type === "cancel_job") {
        data = { cancelled: true };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:r2", entries: opts.evidence ?? [] };
      } else if (req.type === "fs_list") {
        data = { rel_path: "", entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/?live");
  await page.locator(".session", { hasText: "Jobs Plan Todos Audit" }).click();
  return { calls, releaseStderr: () => releaseStderr?.() };
}

test("Job header, segmented stdout/stderr, Copy, and 3s/Esc Stop confirmation", async ({
  page,
}) => {
  await installClipboardSpy(page);
  const { calls } = await setupMock(page, {
    activeTabId: "job:build-1",
    tabs: [{ id: "job:build-1", kind: "job", title: "Cargo build" }],
    jobs: [
      {
        handle: "build-1",
        job_kind: "shell",
        status: "running",
        label: "Cargo build",
        command_or_model: "cargo test --workspace --all-targets",
        duration_ms: 4200,
      },
    ],
    jobOutputs: {
      "build-1": {
        stdout: "compiling crate-a\ncompiling crate-b",
        stderr: "warning: unused variable `x`",
      },
    },
  });

  const header = page.locator("[data-job-header]");
  await expect(header).toBeVisible();
  await expect(header).toHaveClass(/pane-head/);
  await expect(header.locator("[data-job-title]")).toHaveText("Cargo build");
  await expect(header.locator("[data-job-status='running']")).toHaveClass(
    /rs-bg-task-status/,
  );
  await expect(header.locator("[data-job-command]")).toHaveText(
    "cargo test --workspace --all-targets",
  );
  await expect(header.locator("[data-job-elapsed]")).toHaveText("4.2s");

  // Segmented stdout | stderr tabs
  const stdoutBtn = header.locator("[data-job-stream='stdout']");
  const stderrBtn = header.locator("[data-job-stream='stderr']");
  await expect(stdoutBtn).toHaveAttribute("aria-pressed", "true");
  await expect(stderrBtn).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-job-scroller='stdout']")).toContainText(
    "compiling crate-a",
  );

  await stderrBtn.click();
  await expect(stderrBtn).toHaveAttribute("aria-pressed", "true");
  await expect(stdoutBtn).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("[data-job-scroller='stderr']")).toContainText(
    "warning: unused variable",
  );

  // Copy button copies active stream output
  await header.locator("[data-job-copy]").click();
  const copied = await page.evaluate(
    () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts,
  );
  expect(copied.at(-1)).toBe("warning: unused variable `x`");

  // Stop confirmation: Esc disarms without calling cancel_job
  const stopBtn = header.locator("[data-job-stop]");
  await expect(stopBtn).toContainText("Stop");
  await stopBtn.click();
  await expect(stopBtn).toHaveAttribute("data-job-stop-armed", "true");
  await expect(stopBtn).toContainText("Confirm stop");
  await page.keyboard.press("Escape");
  await expect(stopBtn).not.toHaveAttribute("data-job-stop-armed", "true");
  await expect(stopBtn).toContainText("Stop");
  expect(calls.filter((c) => c.type === "cancel_job")).toHaveLength(0);

  // Stop confirmation: 3s auto-disarms without calling cancel_job
  await stopBtn.click();
  await expect(stopBtn).toHaveAttribute("data-job-stop-armed", "true");
  await page.waitForTimeout(3200);
  await expect(stopBtn).not.toHaveAttribute("data-job-stop-armed", "true");
  expect(calls.filter((c) => c.type === "cancel_job")).toHaveLength(0);

  // Stop confirmation: second click within 3s sends cancel_job
  await stopBtn.click();
  await expect(stopBtn).toHaveAttribute("data-job-stop-armed", "true");
  await stopBtn.click();
  await expect
    .poll(() => calls.map((c) => c.type))
    .toContain("cancel_job");
});

test("JobOutputScroller renders ANSI SGR safely, line numbers, inline filter, and Follow tail pill", async ({
  page,
}) => {
  const longLines = [
    "\x1b[1;31mERROR\x1b[0m: \x1b[3;4;92mrecovered\x1b[0m \x1b[2mdim-note\x1b[0m \x1b[44mbg-blue\x1b[0m \x1b[97mbright-white\x1b[0m",
    "<img src=x onerror=window.__xss=1> safe literal html",
    ...Array.from(
      { length: 80 },
      (_, idx) =>
        idx === 40
          ? `\x1b[33mWARN\x1b[0m line ${idx + 3} needle-match`
          : `log line ${idx + 3} normal output`,
    ),
  ].join("\n");

  await setupMock(page, {
    activeTabId: "job:ansi-1",
    tabs: [{ id: "job:ansi-1", kind: "job", title: "ANSI Job" }],
    jobs: [
      {
        handle: "ansi-1",
        job_kind: "shell",
        status: "completed",
        label: "ANSI Job",
        duration_ms: 850,
      },
    ],
    jobOutputs: {
      "ansi-1": { stdout: longLines, stderr: "" },
    },
  });

  const scroller = page.locator("[data-job-scroller='stdout']");
  await expect(scroller).toBeVisible();

  // ANSI SGR rendered as styled spans, no raw escape codes, no HTML injection
  const line1 = scroller.locator("[data-job-line='1']");
  await expect(line1.locator(".job-line-num")).toHaveText("1");
  await expect(line1.locator(".ansi-bold.ansi-fg-31")).toHaveText("ERROR");
  await expect(
    line1.locator(".ansi-italic.ansi-underline.ansi-fg-92"),
  ).toHaveText("recovered");
  await expect(line1.locator(".ansi-dim")).toHaveText("dim-note");
  await expect(line1.locator(".ansi-bg-44")).toHaveText("bg-blue");
  await expect(line1.locator(".ansi-fg-97")).toHaveText("bright-white");
  await expect(line1).not.toContainText("\x1b[");

  // Light Mode: .ansi-fg-97 uses high-contrast dark ink instead of invisible #ffffff on white canvas.
  const lightAnsiContrast = await page.evaluate(() => {
    const shell = document.querySelector(".shell") as HTMLElement;
    const prevVariant = shell.getAttribute("data-variant");
    shell.setAttribute("data-variant", "light");
    const fg97 = document.querySelector(".ansi-fg-97") as HTMLElement;
    const pre = document.querySelector(".job-output-pre") as HTMLElement;
    const fgColor = getComputedStyle(fg97).color;
    const bgColor = getComputedStyle(pre).backgroundColor;
    if (prevVariant === null) shell.removeAttribute("data-variant");
    else shell.setAttribute("data-variant", prevVariant);

    const parseRgb = (s: string) => {
      const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
    };
    const relLum = ([r, g, b]: number[]) => {
      const lin = [r, g, b].map((c) => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const l1 = relLum(parseRgb(fgColor));
    const l2 = relLum(parseRgb(bgColor));
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    return { fgColor, bgColor, ratio };
  });
  expect(lightAnsiContrast.fgColor).not.toBe("rgb(255, 255, 255)");
  expect(lightAnsiContrast.ratio).toBeGreaterThanOrEqual(7);

  const line2 = scroller.locator("[data-job-line='2']");
  await expect(line2).toContainText("<img src=x onerror=window.__xss=1>");
  expect(await line2.locator("img").count()).toBe(0);

  // Scroll up shows floating "Follow tail" pill, clicking returns to bottom
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  const followPill = page.locator("[data-job-follow-tail]");
  await expect(followPill).toBeVisible();
  await expect(followPill).toContainText("Follow tail");
  await followPill.click();
  await expect(followPill).toBeHidden();
  const atBottom = await scroller.evaluate(
    (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 36,
  );
  expect(atBottom).toBe(true);

  // Inline filter matches ANSI-stripped plain text and preserves original line numbers
  const filterInput = page.locator("[data-job-filter-input]");
  await filterInput.fill("needle-match");
  await expect(page.locator("[data-job-filter-count]")).toHaveText("1/82");
  await expect(scroller.locator("[data-job-line]")).toHaveCount(1);
  await expect(scroller.locator("[data-job-line='43'] .job-line-num")).toHaveText(
    "43",
  );
  await page.locator("[data-job-filter-clear]").click();
  await expect(scroller.locator("[data-job-line]")).toHaveCount(82);
});

test("TodosDoc reuses TodoBar status icons, progress ring, strikethrough, and depends_on chips", async ({
  page,
}) => {
  await setupMock(page, {
    activeTabId: "todos",
    tabs: [{ id: "todos", kind: "todos", title: "Todos" }],
    todos: [
      { id: "t1", title: "Draft schema", status: "done", depends_on: [] },
      {
        id: "t2",
        title: "Implement parser",
        status: "in_progress",
        depends_on: ["t1"],
      },
      {
        id: "t3",
        title: "Old approach",
        status: "cancelled",
        depends_on: [],
      },
      {
        id: "t4",
        title: "Ship release",
        status: "blocked",
        depends_on: ["t1", "t2"],
      },
    ],
  });

  await expect(page.locator("[data-todos-header] [data-todo-progress-ring]")).toBeVisible();
  await expect(page.locator("[data-todos-doc-count]")).toHaveText("1/4 steps");

  const t1 = page.locator("[data-todo-doc-item='t1']");
  await expect(t1).toHaveAttribute("data-todo-status", "completed");
  await expect(t1.locator(".todo-item-icon.todo-status-completed")).toBeVisible();
  const t1Decor = await t1
    .locator(".todo-item-title")
    .evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(t1Decor).toContain("line-through");

  const t3 = page.locator("[data-todo-doc-item='t3']");
  await expect(t3).toHaveAttribute("data-todo-status", "cancelled");
  const t3Decor = await t3
    .locator(".todo-item-title")
    .evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(t3Decor).toContain("line-through");

  const t4 = page.locator("[data-todo-doc-item='t4']");
  await expect(t4).toHaveAttribute("data-todo-status", "blocked");
  await expect(t4.locator("[data-todo-dep='t1']")).toHaveText("t1");
  await expect(t4.locator("[data-todo-dep='t2']")).toHaveText("t2");
  await expect(t4.locator("[data-todo-dep='t2']")).toHaveAttribute(
    "title",
    "Depends on t2: Implement parser",
  );
});

test("PlanDoc shows active_plan.path header, Copy Markdown, 72ch measure, and clean empty state", async ({
  page,
}) => {
  await installClipboardSpy(page);
  const planMarkdown = "# Release Plan\n\n- Verify build\n- Cut tag\n";
  await setupMock(page, {
    activeTabId: "plan",
    tabs: [{ id: "plan", kind: "plan", title: "Plan" }],
    activePlan: {
      path: "docs/release-plan.md",
      content: planMarkdown,
    },
  });

  await expect(page.locator("[data-plan-path]")).toHaveText(
    "docs/release-plan.md",
  );
  const copyBtn = page.locator("[data-plan-copy]");
  await expect(copyBtn).toBeEnabled();
  await copyBtn.click();
  await expect(copyBtn).toContainText("Copied");
  const copied = await page.evaluate(
    () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts,
  );
  expect(copied.at(-1)).toBe(planMarkdown);

  // Verify 72ch max-width measure on plan body
  const measurePx = await page.locator("[data-plan-body]").evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      maxWidth: cs.maxWidth,
      width: el.getBoundingClientRect().width,
    };
  });
  expect(measurePx.maxWidth).not.toBe("none");
  expect(parseFloat(measurePx.maxWidth)).toBeGreaterThan(350);
  expect(parseFloat(measurePx.maxWidth)).toBeLessThan(800);
});

test("PlanDoc renders clean empty state when no active plan is present", async ({
  page,
}) => {
  await setupMock(page, {
    activeTabId: "plan",
    tabs: [{ id: "plan", kind: "plan", title: "Plan" }],
    activePlan: null,
  });

  await expect(page.locator("[data-plan-empty]")).toBeVisible();
  await expect(page.locator("[data-plan-copy]")).toBeDisabled();
});

test("Job Copy disables during stream switch and Job/Plan surface clipboard failures without showing Copied", async ({
  page,
}) => {
  await installFailingClipboard(page);
  const { releaseStderr } = await setupMock(page, {
    activeTabId: "job:build-2",
    tabs: [
      { id: "job:build-2", kind: "job", title: "Cargo build" },
      { id: "plan", kind: "plan", title: "Plan" },
    ],
    jobs: [
      {
        handle: "build-2",
        job_kind: "shell",
        status: "completed",
        label: "Cargo build",
        command_or_model: "cargo build",
        duration_ms: 1200,
      },
    ],
    jobOutputs: {
      "build-2": {
        stdout: "stdout payload",
        stderr: "stderr payload",
      },
    },
    deferStderr: true,
    activePlan: {
      path: "docs/plan.md",
      content: "# Plan\n\nStep 1\n",
    },
  });

  const jobCopyBtn = page.locator("[data-job-copy]");
  await expect(page.locator("[data-job-scroller='stdout']")).toContainText("stdout payload");
  await expect(jobCopyBtn).toBeEnabled();

  // Switching to stderr disables Copy until stderr finishes loading.
  await page.locator("[data-job-stream='stderr']").click();
  await expect(jobCopyBtn).toBeDisabled();
  releaseStderr();
  await expect(page.locator("[data-job-scroller='stderr']")).toContainText("stderr payload");
  await expect(jobCopyBtn).toBeEnabled();

  // Failing clipboard on Job must NOT show "Copied" and must surface an error.
  await jobCopyBtn.click();
  await expect(jobCopyBtn).not.toHaveAttribute("title", "Copied");
  await expect(page.locator("[data-job-error]")).toContainText("Clipboard copy failed.");

  // Failing clipboard on Plan must NOT show "Copied" and must surface an error.
  await page.locator('[data-tab-id="plan"]').click();
  const planCopyBtn = page.locator("[data-plan-copy]");
  await expect(planCopyBtn).toBeEnabled();
  await planCopyBtn.click();
  await expect(planCopyBtn).not.toContainText("Copied");
  await expect(page.locator("[data-plan-copy-error]")).toContainText("Clipboard copy failed.");
});

test("RetainedDiffPreviewView shows line numbers and readable foreground over add/delete backgrounds", async ({
  page,
}) => {
  await setupMock(page, {
    activeTabId: "todos",
    tabs: [{ id: "todos", kind: "todos", title: "Todos" }],
    turns: [
      {
        kind: "turn",
        turn_id: "t-1",
        generation: 1,
        prompt_id: "p1",
        user_prompt: { text: "Update greet function", images_count: 0 },
        activity_groups: [
          {
            group_id: "g-edits",
            kind: "edit",
            label: "Edited 1 file",
            metric: "+1 -1",
            in_progress: false,
            items: [
              {
                tool_use_id: "tu-e1",
                tool_name: "file_edit",
                category: "edit",
                status: "ok",
                summary_label: "Edit src/greet.ts",
                duration_ms: 120,
                input_json: { path: "src/greet.ts" },
                diff_preview: {
                  summary: "Updated src/greet.ts",
                  old_path: "src/greet.ts",
                  new_path: "src/greet.ts",
                  added_lines: 1,
                  removed_lines: 1,
                  omitted_line_count: 0,
                  lines: [
                    { kind: "hunk", old_start: 10, old_len: 3, new_start: 10, new_len: 3 },
                    { kind: "context", text: "export function greet() {" },
                    { kind: "removed", text: '  return "old";' },
                    { kind: "added", text: '  return "new";' },
                    { kind: "context", text: "}" },
                  ],
                },
              },
            ],
          },
        ],
        pre_answer_prose: [],
        final_answer_markdown: "Updated `src/greet.ts`.",
        completion: { state: "completed_collapsed", duration_ms: 1200 },
        started_at_ms: Date.now() - 5000,
        ended_at_ms: Date.now() - 3800,
      },
    ],
  });

  // Expand the turn activity, edit group, and tool row to reveal RetainedDiffPreviewView
  await page.locator('[data-turn="t-1"] .duration').click();
  const editGroup = page.locator('[data-turn="t-1"] details.group').first();
  await editGroup.locator("> summary").click();
  await editGroup.locator("[data-tool-row] > summary").first().click();

  const preview = page.locator("[data-retained-diff-preview]").first();
  await expect(preview).toBeVisible();

  // Check old/new line numbers
  const ctx1 = preview.locator("[data-retained-diff-line='ctx']").first();
  await expect(ctx1.locator("[data-diff-old-line='10']")).toHaveText("10");
  await expect(ctx1.locator("[data-diff-new-line='10']")).toHaveText("10");

  const delLine = preview.locator("[data-retained-diff-line='del']").first();
  await expect(delLine.locator("[data-diff-old-line='11']")).toHaveText("11");
  await expect(delLine.locator(".diff-ln-new")).toHaveText("");

  const addLine = preview.locator("[data-retained-diff-line='add']").first();
  await expect(addLine.locator(".diff-ln-old")).toHaveText("");
  await expect(addLine.locator("[data-diff-new-line='11']")).toHaveText("11");

  // Foreground on add/del text matches readable --fg rather than green/red tint, while .sign keeps semantic color
  const colors = await preview.evaluate((el) => {
    const shell = document.querySelector(".shell")!;
    const fg = getComputedStyle(shell).color;
    const addRow = el.querySelector("[data-retained-diff-line='add']")!;
    const delRow = el.querySelector("[data-retained-diff-line='del']")!;
    return {
      fg,
      addTextColor: getComputedStyle(addRow.querySelector(".diff-text")!).color,
      addSignColor: getComputedStyle(addRow.querySelector(".sign")!).color,
      delTextColor: getComputedStyle(delRow.querySelector(".diff-text")!).color,
      delSignColor: getComputedStyle(delRow.querySelector(".sign")!).color,
    };
  });
  expect(colors.addTextColor).toBe(colors.fg);
  expect(colors.delTextColor).toBe(colors.fg);
  expect(colors.addSignColor).not.toBe(colors.fg);
  expect(colors.delSignColor).not.toBe(colors.fg);
});

for (const { initialStatus, terminalStatus, finalLine } of [
  {
    initialStatus: "starting",
    terminalStatus: "completed",
    finalLine: "FINAL_COMPLETED_LINE",
  },
  {
    initialStatus: "stopping",
    terminalStatus: "failed",
    finalLine: "FINAL_FAILED_LINE",
  },
  {
    initialStatus: "running",
    terminalStatus: "cancelled",
    finalLine: "FINAL_CANCELLED_LINE",
  },
]) {
  test(`Job pane performs final fetch on ${initialStatus} -> ${terminalStatus} transition (even queued behind an in-flight poll)`, async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: { send: (data: string) => void } | null = null;
    let outputCalls = 0;
    let releaseInFlightPoll: (() => void) | null = null;
    let currentContent = "initial line\n";
    let currentJob = {
      handle: "j-term",
      kind: "shell",
      label: "Build script",
      command_or_model: "make test",
      status: initialStatus,
      started_at: new Date(Date.now() - 1000).toISOString(),
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || !id) return;
        let data: unknown = { applied: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [makeSummary(false)],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {
                "local:r2": {
                  open: true,
                  layout: "split",
                  active_tab_id: "job:j-term",
                  tabs: [
                    {
                      id: "job:j-term",
                      kind: "job",
                      title: "Build script",
                      scroll_top: 0,
                    },
                  ],
                  closed_tabs: [],
                },
              },
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          };
        } else if (req.type === "subscribe_session") {
          data = {
            session_key: "local:r2",
            daemon_epoch: "epoch-1",
            cursor: "1",
            header: BASE_HEADER,
            transcript: [],
            has_older_history: false,
            oldest_history_token: null,
            interrogatives: [],
            fyi_updates: [],
            queued_inputs: [],
            attached: {
              jobs: [currentJob],
              todos: [],
              active_plan: null,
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
        } else if (req.type === "get_job_output") {
          outputCalls += 1;
          const snapshot = currentContent;
          const payload = {
            handle: req.handle,
            stream: req.stream ?? "stdout",
            content: snapshot,
          };
          // Hold the 2nd fetch (first background poll) in flight so we can
          // transition the job to terminal while a poll is actively running.
          if (outputCalls === 2) {
            releaseInFlightPoll = () =>
              ws.send(JSON.stringify({ id, res: { ok: true, data: payload } }));
            return;
          }
          data = payload;
        } else if (req.type === "fs_list") {
          data = { rel_path: "", entries: [] };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await page.goto("/?live");
    await page.locator(".session", { hasText: "Jobs Plan Todos Audit" }).click();

    const pane = page.locator('[data-job-pane="j-term"]');
    await expect(pane).toBeVisible();
    await expect(pane.locator("[data-job-status]")).toHaveText(initialStatus);
    await expect(pane.locator("[data-job-scroller='stdout']")).toContainText(
      "initial line",
    );

    // Wait for the periodic poll (which proves non-running/queued statuses like
    // starting/stopping are actively polled too) to be in flight.
    await expect.poll(() => outputCalls, { timeout: 5000 }).toBe(2);

    // Backend finishes the job and writes the final output while poll #2 is in flight.
    currentContent = `initial line\n${finalLine}\n`;
    currentJob = { ...currentJob, status: terminalStatus };
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "session_attached_updated",
          session_key: "local:r2",
          attached: {
            jobs: [currentJob],
            todos: [],
            active_plan: null,
            surfaces: [],
            flags: [],
            artifacts: [],
          },
        },
      }),
    );

    await expect(pane.locator("[data-job-status]")).toHaveText(terminalStatus);
    // Release the stale in-flight poll (which carried only "initial line\n").
    releaseInFlightPoll!();

    // Queued final fetch must fire automatically and render the final line.
    await expect(pane.locator("[data-job-scroller='stdout']")).toContainText(
      finalLine,
    );
    expect(outputCalls).toBe(3);
  });
}

test("Job pane final stderr fetch is not blocked by an obsolete stalled stdout poll", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  let activeWs: { send: (data: string) => void } | null = null;
  let stdoutCalls = 0;
  let stderrCalls = 0;
  let releaseStalledStdout: (() => void) | null = null;
  let stderrContent = "stderr initial\n";
  let currentJob = {
    handle: "j-stream-stall",
    job_kind: "shell",
    label: "Build script",
    command_or_model: "npm test",
    status: "running",
    started_at: new Date(Date.now() - 1000).toISOString(),
  };

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || !id) return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(false)],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:r2": {
                open: true,
                layout: "split",
                active_tab_id: "job:j-stream-stall",
                tabs: [
                  {
                    id: "job:j-stream-stall",
                    kind: "job",
                    title: "Build script",
                    scroll_top: 0,
                  },
                ],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:r2",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [currentJob],
            todos: [],
            active_plan: null,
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
      } else if (req.type === "get_job_output") {
        const stream = req.stream ?? "stdout";
        if (stream === "stdout") {
          stdoutCalls += 1;
          const payload = {
            handle: req.handle,
            stream: "stdout",
            content:
              stdoutCalls === 2
                ? "stdout stale late response\n"
                : "stdout initial\n",
            is_complete: false,
          };
          if (stdoutCalls === 2) {
            releaseStalledStdout = () =>
              ws.send(JSON.stringify({ id, res: { ok: true, data: payload } }));
            return;
          }
          data = payload;
        } else {
          stderrCalls += 1;
          data = {
            handle: req.handle,
            stream: "stderr",
            content: stderrContent,
            is_complete: currentJob.status !== "running",
          };
        }
      } else if (req.type === "fs_list") {
        data = { rel_path: "", entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/?live");
  await page.locator(".session", { hasText: "Jobs Plan Todos Audit" }).click();

  const pane = page.locator('[data-job-pane="j-stream-stall"]');
  await expect(pane).toBeVisible();
  await expect(pane.locator("[data-job-status]")).toHaveText("running");
  await expect(pane.locator("[data-job-scroller='stdout']")).toContainText(
    "stdout initial",
  );

  // Wait for stdout periodic poll #2 to stall in flight.
  await expect.poll(() => stdoutCalls, { timeout: 5000 }).toBe(2);
  expect(releaseStalledStdout).not.toBeNull();

  // Switch to stderr while stdout poll #2 remains stalled.
  await pane.locator('[data-job-stream="stderr"]').click();
  await expect(pane.locator("[data-job-scroller='stderr']")).toContainText(
    "stderr initial",
  );
  expect(stderrCalls).toBe(1);

  // Complete the job while stdout poll #2 is still stalled; final stderr fetch
  // must fire immediately without waiting for the obsolete stdout request.
  stderrContent = "stderr initial\nfinal stderr line\n";
  currentJob = { ...currentJob, status: "completed" };
  activeWs!.send(
    JSON.stringify({
      event: {
        type: "session_attached_updated",
        session_key: "local:r2",
        attached: {
          jobs: [currentJob],
          todos: [],
          active_plan: null,
          surfaces: [],
          flags: [],
          artifacts: [],
        },
      },
    }),
  );

  await expect(pane.locator("[data-job-status]")).toHaveText("completed");
  await expect(pane.locator("[data-job-scroller='stderr']")).toContainText(
    "final stderr line",
  );
  expect(stderrCalls).toBe(2);
  expect(stdoutCalls).toBe(2);

  // Releasing the obsolete stalled stdout response later must not clobber stderr
  // or trigger another fetch.
  releaseStalledStdout!();

  // Synchronize on browser processing of the released stdout response: a
  // subsequent event on the same WebSocket is delivered strictly after the
  // stale response, so once the DOM reflects the updated label and a browser
  // frame/macrotask completes, the stale response and its microtasks have settled.
  currentJob = { ...currentJob, label: "Build script (synced)" };
  activeWs!.send(
    JSON.stringify({
      event: {
        type: "session_attached_updated",
        session_key: "local:r2",
        attached: {
          jobs: [currentJob],
          todos: [],
          active_plan: null,
          surfaces: [],
          flags: [],
          artifacts: [],
        },
      },
    }),
  );
  await expect(pane.locator("[data-job-title]")).toHaveText(
    "Build script (synced)",
  );
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => setTimeout(resolve, 0)),
      ),
  );

  await expect(pane.locator("[data-job-scroller='stderr']")).toContainText(
    "final stderr line",
  );
  await expect(pane.locator("[data-job-scroller='stderr']")).not.toContainText(
    "stdout stale late response",
  );
  expect(stderrCalls).toBe(2);
  expect(stdoutCalls).toBe(2);
});

for (const { initialStatus, terminalStatus, finalAnswer } of [
  {
    initialStatus: "in_progress",
    terminalStatus: "completed",
    finalAnswer: "Subagent completed final answer.",
  },
  {
    initialStatus: "reconnecting",
    terminalStatus: "failed",
    finalAnswer: "Subagent failed final summary.",
  },
  {
    initialStatus: "running",
    terminalStatus: "cancelled",
    finalAnswer: "Subagent cancelled final summary.",
  },
]) {
  test(`Subagent pane performs final history fetch on ${initialStatus} -> ${terminalStatus} transition`, async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let activeWs: { send: (data: string) => void } | null = null;
    let historyCalls = 0;
    const historyOffsets: number[] = [];
    let releaseInFlightPoll: (() => void) | null = null;
    let includeFinalTurn = false;
    let currentJob = {
      handle: "sub-term",
      job_kind: "subagent",
      label: "Research agent",
      command_or_model: "gpt-5.4",
      status: initialStatus,
      started_at: new Date(Date.now() - 1000).toISOString(),
    };

    const initialTurn = {
      kind: "turn",
      turn_id: "st-1",
      prompt_id: "sp-1",
      prompt: { text: "Investigate issue", images: [] },
      activity_groups: [],
      pre_answer_prose: ["Working on it..."],
      final_answer_markdown: "",
      completion: { state: "in_progress", started_at_ms: Date.now() - 1000 },
      started_at_ms: Date.now() - 1000,
    };

    const finalTurnDelta = {
      ...initialTurn,
      pre_answer_prose: [],
      final_answer_markdown: finalAnswer,
      completion: { state: "completed_collapsed", duration_ms: 1500 },
      ended_at_ms: Date.now(),
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      activeWs = ws;
      ws.onMessage((raw) => {
        const { id, req } = JSON.parse(String(raw));
        if (!req || !id) return;
        let data: unknown = { applied: true };
        if (req.type === "get_bootstrap") {
          data = {
            sessions: [makeSummary(false)],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
            themes: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {
                "local:r2": {
                  open: true,
                  layout: "split",
                  active_tab_id: "job:sub-term",
                  tabs: [
                    {
                      id: "job:sub-term",
                      kind: "agent",
                      title: "Research agent",
                      scroll_top: 0,
                    },
                  ],
                  closed_tabs: [],
                },
              },
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          };
        } else if (req.type === "subscribe_session") {
          data = {
            session_key: "local:r2",
            daemon_epoch: "epoch-1",
            cursor: "1",
            header: BASE_HEADER,
            transcript: [],
            has_older_history: false,
            oldest_history_token: null,
            interrogatives: [],
            fyi_updates: [],
            queued_inputs: [],
            attached: {
              jobs: [currentJob],
              todos: [],
              active_plan: null,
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
        } else if (req.type === "get_subagent_history") {
          historyCalls += 1;
          const requestedOffset =
            typeof req.offset === "number" ? req.offset : 0;
          historyOffsets.push(requestedOffset);
          const payload =
            requestedOffset === 0
              ? {
                  handle: req.handle,
                  status: currentJob.status,
                  offset: 0,
                  message_count: 1,
                  truncated: false,
                  cumulative: false,
                  unchanged: false,
                  items: [initialTurn],
                }
              : includeFinalTurn
                ? {
                    handle: req.handle,
                    status: currentJob.status,
                    offset: requestedOffset,
                    message_count: 1,
                    truncated: false,
                    cumulative: false,
                    unchanged: false,
                    items: [finalTurnDelta],
                  }
                : {
                    handle: req.handle,
                    status: currentJob.status,
                    offset: requestedOffset,
                    message_count: 0,
                    truncated: false,
                    cumulative: false,
                    unchanged: true,
                    items: [],
                  };
          if (historyCalls === 2) {
            releaseInFlightPoll = () =>
              ws.send(JSON.stringify({ id, res: { ok: true, data: payload } }));
            return;
          }
          data = payload;
        } else if (req.type === "fs_list") {
          data = { rel_path: "", entries: [] };
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      });
    });

    await page.goto("/?live");
    await page.locator(".session", { hasText: "Jobs Plan Todos Audit" }).click();
    await page.locator('[data-rs-bg-task="job:sub-term"]').click();

    const pane = page.locator('[data-job-pane="sub-term"]');
    await expect(pane).toBeVisible();
    await expect(pane.locator("[data-job-status]")).toHaveText(initialStatus);
    await expect(pane).toContainText("Working on it...");

    await expect.poll(() => historyCalls, { timeout: 5000 }).toBe(2);

    includeFinalTurn = true;
    currentJob = { ...currentJob, status: terminalStatus };
    activeWs!.send(
      JSON.stringify({
        event: {
          type: "session_attached_updated",
          session_key: "local:r2",
          attached: {
            jobs: [currentJob],
            todos: [],
            active_plan: null,
            surfaces: [],
            flags: [],
            artifacts: [],
          },
        },
      }),
    );

    await expect(pane.locator("[data-job-status]")).toHaveText(terminalStatus);
    releaseInFlightPoll!();

    await expect(pane).toContainText(finalAnswer);
    expect(historyCalls).toBe(3);
    expect(historyOffsets).toEqual([0, 1, 1]);
  });
}
