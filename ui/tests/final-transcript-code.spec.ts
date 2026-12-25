import { test, expect, type Page } from "@playwright/test";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=";

const BASE_HEADER = {
  title: "Final Transcript Code Checks",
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
    session_key: "local:final-tc",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-final-tc",
    project_path: "/repo",
    project_name: "repo",
    title: "Final Transcript Code Checks",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: turnInFlight,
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

async function setupMock(
  page: Page,
  opts: {
    turns: unknown[];
    turnInFlight?: boolean;
  },
) {
  let emit!: (ev: Record<string, unknown>) => void;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (ev) => ws.send(JSON.stringify({ event: ev }));
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(!!opts.turnInFlight)],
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
          session_key: "local:final-tc",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: opts.turns,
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
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:final-tc", entries: [] };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "diff_summary") {
        data = { vcs: "git", files: [], truncated: false };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return {
    emit: (ev: Record<string, unknown>) => emit(ev),
  };
}

test("code blocks do not wrap by default, scroll horizontally, and toggle word wrap cleanly", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const longLine = `const veryLongIdentifier = "${"abcdefghij".repeat(24)}";`;
  await setupMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-code-wrap",
        user_prompt: { text: "Show a long line of code." },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "```ts\n" + longLine + "\n```",
        completion: { state: "completed_collapsed", duration_ms: 420 },
      },
    ],
  });

  await page.goto("/");
  const codeBlock = page.locator(".markdown .code-block").first();
  await expect(codeBlock).toBeVisible();
  const pre = codeBlock.locator("> pre");
  const wrapBtn = codeBlock.locator("[data-wrap-code]");

  await expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
  const initialStyle = await pre.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      whiteSpace: cs.whiteSpace,
      overflowWrap: cs.overflowWrap,
      overflowX: cs.overflowX,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    };
  });
  expect(initialStyle.whiteSpace).toBe("pre");
  expect(initialStyle.overflowWrap).toBe("normal");
  expect(initialStyle.overflowX).toBe("auto");
  expect(initialStyle.scrollWidth).toBeGreaterThan(initialStyle.clientWidth);

  await wrapBtn.click();
  await expect(codeBlock).toHaveClass(/\bcode-wrapped\b/);
  await expect(wrapBtn).toHaveAttribute("aria-pressed", "true");

  const wrappedStyle = await pre.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      whiteSpace: cs.whiteSpace,
      overflowWrap: cs.overflowWrap,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    };
  });
  expect(wrappedStyle.whiteSpace).toBe("pre-wrap");
  expect(wrappedStyle.overflowWrap).toBe("anywhere");
  expect(wrappedStyle.scrollWidth).toBeLessThanOrEqual(
    wrappedStyle.clientWidth + 2,
  );

  await wrapBtn.click();
  await expect(codeBlock).not.toHaveClass(/\bcode-wrapped\b/);
  await expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
  const unwrappedAgain = await pre.evaluate(
    (el) => getComputedStyle(el).whiteSpace,
  );
  expect(unwrappedAgain).toBe("pre");
});

test("multi-step thinking groups render all non-blank steps with clean separators", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-thinking",
        user_prompt: { text: "Think through multiple steps." },
        pre_answer_prose: [],
        activity_groups: [
          {
            group_id: "g-think-multi",
            kind: "other",
            label: "Thinking · 4 steps",
            in_progress: false,
            items: [
              {
                tool_use_id: "th-1",
                tool_name: "thinking",
                category: "other",
                status: "ok",
                summary_label: "Thinking",
                input_json: null,
                output_text: "Step one reasoning text",
              },
              {
                tool_use_id: "th-2",
                tool_name: "thinking",
                category: "other",
                status: "ok",
                summary_label: "Thinking",
                input_json: null,
                output_text: "   \n\t  ",
              },
              {
                tool_use_id: "th-3",
                tool_name: "thinking",
                category: "other",
                status: "ok",
                summary_label: "Thinking",
                input_json: null,
                output_text: "Step two reasoning text",
              },
              {
                tool_use_id: "th-4",
                tool_name: "thinking",
                category: "other",
                status: "ok",
                summary_label: "Thinking",
                input_json: null,
                output_text: "Step three reasoning text",
              },
            ],
          },
          {
            group_id: "g-think-single",
            kind: "other",
            label: "Thinking",
            in_progress: false,
            items: [
              {
                tool_use_id: "th-solo",
                tool_name: "thinking",
                category: "other",
                status: "ok",
                summary_label: "Thinking",
                input_json: null,
                output_text: "Solo thinking step",
              },
            ],
          },
        ],
        final_answer_markdown: "Done thinking.",
        completion: { state: "in_progress", started_at_ms: Date.now() },
      },
    ],
  });

  await page.goto("/");

  await expect(
    page.locator("article button", { hasText: /Thinking/ }),
  ).toHaveAttribute("aria-expanded", "true");
  const multiGroup = page.locator('details.group[data-origin="Thinking · 4 steps"]');
  await expect(multiGroup).toBeVisible();
  await multiGroup.locator("> summary").click();

  const steps = multiGroup.locator("pre.thinking-step");
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toHaveText("Step one reasoning text");
  await expect(steps.nth(1)).toHaveText("Step two reasoning text");
  await expect(steps.nth(2)).toHaveText("Step three reasoning text");
  await expect(multiGroup.locator("hr.thinking-step-divider")).toHaveCount(2);

  const singleGroup = page.locator('details.group[data-origin="Thinking"]');
  await singleGroup.locator("> summary").click();
  await expect(singleGroup.locator("pre.thinking-step")).toHaveCount(1);
  await expect(singleGroup.locator("pre.thinking-step")).toHaveText(
    "Solo thinking step",
  );
  await expect(singleGroup.locator("hr.thinking-step-divider")).toHaveCount(0);
});

test("streaming auto-follow disengages on small upward scroll and resumes on downward scroll near bottom", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const fillerTurns = Array.from({ length: 8 }, (_, i) => ({
    kind: "turn",
    turn_id: `t-fill-${i}`,
    user_prompt: { text: `Prompt ${i + 1}` },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: Array.from(
      { length: 6 },
      (_, j) => `Filler turn ${i + 1} line ${j + 1} with enough height to scroll.`,
    ).join("\n\n"),
    completion: { state: "completed_collapsed", duration_ms: 100 },
  }));

  const streamingTurnBase = {
    kind: "turn",
    turn_id: "t-stream",
    user_prompt: { text: "Stream output" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Initial streamed paragraph.\n\n",
    completion: { state: "in_progress", started_at_ms: Date.now() },
  };

  const mock = await setupMock(page, {
    turns: [...fillerTurns, streamingTurnBase],
    turnInFlight: true,
  });

  await page.goto("/");
  const scroller = page.locator(".thread.scroll");
  await expect(scroller).toBeVisible();
  await expect(page.getByText("Initial streamed paragraph.")).toBeVisible();

  // Confirm we start pinned to bottom with real scroll room.
  await expect
    .poll(async () => {
      return scroller.evaluate((el) => ({
        maxScroll: el.scrollHeight - el.clientHeight,
        dist: el.scrollHeight - el.scrollTop - el.clientHeight,
      }));
    })
    .toMatchObject({
      dist: expect.any(Number),
    });

  const initialMetrics = await scroller.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollTop: el.scrollTop,
    dist: el.scrollHeight - el.scrollTop - el.clientHeight,
  }));
  expect(initialMetrics.scrollHeight).toBeGreaterThan(
    initialMetrics.clientHeight + 300,
  );
  expect(initialMetrics.dist).toBeLessThanOrEqual(2);

  // Small upward user wheel scroll (well within the 24px FOLLOW_SNAP_PX zone).
  await scroller.hover();
  await page.mouse.wheel(0, -12);
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeGreaterThan(1);
  const targetUpScrollTop = await scroller.evaluate((el) => el.scrollTop);

  // Let scroll event settle.
  await page.waitForTimeout(80);

  // Emit streaming content growth (+many lines).
  const chunk1 = Array.from(
    { length: 14 },
    (_, idx) => `Streamed chunk one paragraph ${idx + 1} adding vertical height.`,
  ).join("\n\n");

  mock.emit({
    type: "session_transcript_appended",
    session_key: "local:final-tc",
    items: [
      {
        kind: "turn",
        turn_id: "t-stream-1",
        user_prompt: { text: "Continue stream 1" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: chunk1 + "\n\n",
        completion: { state: "in_progress", started_at_ms: Date.now() },
      },
    ],
  });

  await expect(
    page.getByText("Streamed chunk one paragraph 14 adding vertical height."),
  ).toBeVisible();
  await page.waitForTimeout(120);

  const afterUpChunk = await scroller.evaluate((el) => ({
    scrollTop: el.scrollTop,
    dist: el.scrollHeight - el.scrollTop - el.clientHeight,
  }));
  // Auto-follow must stay disengaged — user was NOT pulled back to the bottom.
  expect(afterUpChunk.dist).toBeGreaterThan(100);
  expect(Math.abs(afterUpChunk.scrollTop - targetUpScrollTop)).toBeLessThan(40);

  // Now scroll DOWN into the bottom proximity zone via real user wheel input.
  await scroller.hover();
  const distToBottom = await scroller.evaluate(
    (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
  );
  await page.mouse.wheel(0, distToBottom + 40);
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThanOrEqual(24);

  // Emit another streaming chunk; follow should now be re-engaged and pin to bottom.
  const chunk2 = Array.from(
    { length: 10 },
    (_, idx) => `Streamed chunk two paragraph ${idx + 1} should auto-follow.`,
  ).join("\n\n");

  mock.emit({
    type: "session_transcript_appended",
    session_key: "local:final-tc",
    items: [
      {
        kind: "turn",
        turn_id: "t-stream-2",
        user_prompt: { text: "Continue stream 2" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: chunk2 + "\n\n",
        completion: { state: "in_progress", started_at_ms: Date.now() },
      },
    ],
  });

  await expect(
    page.getByText("Streamed chunk two paragraph 10 should auto-follow."),
  ).toBeVisible();

  await expect
    .poll(async () =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      ),
    )
    .toBeLessThanOrEqual(2);
});

test("tool-output images render inside keyboard-accessible prompt-image-thumb buttons", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-tool-img",
        user_prompt: { text: "Capture a screenshot." },
        pre_answer_prose: [],
        activity_groups: [
          {
            group_id: "g-shot",
            kind: "other",
            label: "screenshot",
            in_progress: false,
            items: [
              {
                tool_use_id: "call-shot-1",
                tool_name: "screenshot",
                category: "other",
                status: "ok",
                summary_label: "Captured viewport",
                input_json: { target: "viewport" },
                output_text: "Saved screenshot",
                images: [
                  {
                    media_type: "image/png",
                    data_base64: TINY_PNG_BASE64,
                  },
                ],
              },
            ],
          },
        ],
        final_answer_markdown: "Here is the screenshot.",
        completion: { state: "in_progress", started_at_ms: Date.now() },
      },
    ],
  });

  await page.goto("/");

  await expect(
    page.locator("article button", { hasText: /screenshot/ }),
  ).toHaveAttribute("aria-expanded", "true");
  const group = page.locator('details.group[data-origin="screenshot"]');
  await expect(group).toBeVisible();
  await group.locator("> summary").click();

  const toolRow = group.locator("details").first();
  await toolRow.locator("> summary").click();

  // No bare clickable img.md-img in tool output.
  await expect(toolRow.locator("img.md-img")).toHaveCount(0);

  const thumbBtn = toolRow.locator(
    'button[type="button"].prompt-image-thumb[data-tool-image-thumb]',
  );
  await expect(thumbBtn).toHaveCount(1);
  await expect(thumbBtn).toBeVisible();
  await expect(thumbBtn).toHaveAttribute(
    "aria-label",
    /Preview screenshot image 1/i,
  );
  await expect(thumbBtn.locator("img")).toHaveCount(1);

  // Keyboard activation opens the lightbox.
  await thumbBtn.focus();
  await expect(thumbBtn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".image-lightbox-img")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.locator(".image-lightbox-img")).toHaveCount(0);
});

test("mermaid copy button toggles .copied and uses descriptive Copy Mermaid source title", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await page.addInitScript(() => {
    (window as unknown as { __copiedTexts: string[] }).__copiedTexts = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(
            text,
          );
        },
      },
    });
  });

  const mermaidSrc = "graph TD\n  A[Start] --> B[End]";
  await setupMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-mermaid-copy",
        user_prompt: { text: "Draw a flowchart." },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "```mermaid\n" + mermaidSrc + "\n```",
        completion: { state: "completed_collapsed", duration_ms: 300 },
      },
    ],
  });

  await page.goto("/");

  const mermaidBlock = page.locator('[data-mermaid-block="true"]').first();
  await expect(mermaidBlock).toBeVisible();

  const copyBtn = mermaidBlock.locator('[data-copy-code="true"]');
  await expect(copyBtn).toBeVisible();
  await expect(copyBtn).toHaveAttribute("title", "Copy Mermaid source");
  await expect(copyBtn).toHaveAttribute("aria-label", "Copy Mermaid source");
  await expect(copyBtn).not.toHaveClass(/\bcopied\b/);

  await copyBtn.click();
  await expect(copyBtn).toHaveClass(/\bcopied\b/);
  await expect
    .poll(() =>
      copyBtn.evaluate(
        (el) => el.getAttribute("title") || el.getAttribute("data-pt-title-stash"),
      ),
    )
    .toBe("Copied");

  const copied = await page.evaluate(
    () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts,
  );
  expect(copied).toEqual([mermaidSrc]);

  await expect(copyBtn).not.toHaveClass(/\bcopied\b/, { timeout: 3000 });
  await expect
    .poll(() =>
      copyBtn.evaluate(
        (el) => el.getAttribute("title") || el.getAttribute("data-pt-title-stash"),
      ),
    )
    .toBe("Copy Mermaid source");
});
