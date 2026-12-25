import { test, expect, type Page } from "@playwright/test";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

const BASE_HEADER = {
  title: "Transcript & Markdown Audit",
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
    session_key: "local:audit",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-audit",
    project_path: "/repo",
    project_name: "repo",
    title: "Transcript & Markdown Audit",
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

async function setupAuditMock(
  page: Page,
  opts: {
    turns: unknown[];
    evidence?: unknown[];
    todos?: unknown[];
    jobs?: unknown[];
    turnInFlight?: boolean;
    rewindError?: string;
    failFirstImageRead?: boolean;
  },
) {
  let emit!: (ev: Record<string, unknown>) => void;
  const fsReadImageCalls: string[] = [];
  let imageReadAttempts = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (ev) => ws.send(JSON.stringify({ event: ev }));
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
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
          session_key: "local:audit",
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
            jobs: opts.jobs ?? [],
            todos: opts.todos ?? [],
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
        data = { session_key: "local:audit", entries: opts.evidence ?? [] };
      } else if (req.type === "fs_read_image") {
        fsReadImageCalls.push(String(req.rel_path ?? ""));
        imageReadAttempts += 1;
        if (opts.failFirstImageRead && imageReadAttempts === 1) {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "not_found", message: "missing" },
              },
            }),
          );
          return;
        }
        data = {
          rel_path: String(req.rel_path ?? ""),
          mime: "image/png",
          data_base64: TINY_PNG_BASE64,
          size: 68,
        };
      } else if (req.type === "read_attachment") {
        data = {
          artifact_id: String(req.artifact_id ?? ""),
          offset: 0,
          total_bytes: Buffer.from(TINY_PNG_BASE64, "base64").length,
          media_type: "image/png",
          data_base64: TINY_PNG_BASE64,
        };
      } else if (req.type === "rewind_session" && opts.rewindError) {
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
      } else if (req.type === "read_job_output") {
        data = {
          handle: String(req.handle ?? ""),
          stream: "stdout",
          offset: 0,
          next_offset: 12,
          chunk: "job output!\n",
          eof: true,
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return { emit: (ev: Record<string, unknown>) => emit(ev), fsReadImageCalls };
}

test("semantic activity summaries, formatted ToolRow with RetainedDiffPreviewView, duration_ms, promoted_job_handle, TurnEditsCard, and TodoBar token", async ({
  page,
}) => {
  const now = Date.now();
  const inProgTurn = {
    kind: "turn",
    turn_id: "t-live",
    generation: 1,
    prompt_id: "p-live",
    user_prompt: { text: "Edit files and run tests", images_count: 0 },
    activity_groups: [
      {
        group_id: "g-edits",
        kind: "edit",
        label: "Edited 3 files",
        metric: "+12 -3",
        in_progress: false,
        items: [
          {
            tool_use_id: "tu-e1",
            tool_name: "file_edit",
            category: "edit",
            status: "ok",
            summary_label: "Edit src/a.ts",
            duration_ms: 420,
            input_json: { path: "src/a.ts", old_str: "a", new_str: "b" },
            diff_preview: {
              summary: "Updated src/a.ts",
              added_lines: 1,
              removed_lines: 1,
              omitted_line_count: 0,
              lines: [
                { kind: "hunk", old_start: 1, old_len: 1, new_start: 1, new_len: 1 },
                { kind: "removed", text: "const a = 1;" },
                { kind: "added", text: "const a = 2;" },
              ],
            },
          },
          {
            tool_use_id: "tu-e2",
            tool_name: "file_edit",
            category: "edit",
            status: "ok",
            summary_label: "Edit src/b.ts",
            duration_ms: 150,
            input_json: { path: "src/b.ts" },
          },
          {
            tool_use_id: "tu-e3",
            tool_name: "file_edit",
            category: "edit",
            status: "ok",
            summary_label: "Edit src/c.ts",
            duration_ms: 110,
            input_json: { path: "src/c.ts" },
          },
        ],
      },
      {
        group_id: "g-shell",
        kind: "shell",
        label: "Run cargo test",
        in_progress: true,
        items: [
          {
            tool_use_id: "tu-s1",
            tool_name: "shell",
            category: "shell",
            status: "backgrounded",
            summary_label: "cargo test --workspace",
            duration_ms: 1460,
            input_json: { command: "cargo test --workspace", cwd: "/repo" },
            output_text: "running 4 tests\nok",
            promoted_job_handle: "job-bg-42",
          },
          {
            tool_use_id: "tu-s2",
            tool_name: "shell",
            category: "shell",
            status: "ok",
            summary_label: "pnpm check",
            duration_ms: 820,
            input_json: { command: "pnpm check" },
          },
        ],
      },
    ],
    pre_answer_prose: [],
    final_answer_markdown: "",
    completion: { state: "in_progress", started_at_ms: now - 3000 },
    started_at_ms: now - 3000,
    ended_at_ms: null,
  };

  const doneTurn = {
    kind: "turn",
    turn_id: "t-done",
    generation: 1,
    prompt_id: "p-done",
    user_prompt: { text: "Finish previous edit", images_count: 0 },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown: "Done.",
    completion: { state: "completed_collapsed", duration_ms: 1200 },
    started_at_ms: now - 10_000,
    ended_at_ms: now - 8800,
  };

  await setupAuditMock(page, {
    turns: [doneTurn, inProgTurn],
    turnInFlight: true,
    jobs: [
      {
        handle: "job-bg-42",
        job_kind: "shell",
        label: "cargo test --workspace",
        status: "running",
      },
    ],
    evidence: [
      {
        kind: "edit",
        abs_path: "/repo/src/a.ts",
        turn_index: 0,
        prompt_id: "p-done",
        call_id: "c-1",
      },
    ],
    todos: [
      { id: "td-1", title: "Completed task", status: "completed" },
      { id: "td-2", title: "Active task", status: "in_progress" },
    ],
  });

  await page.goto("/?pt_token=test");

  // 1. Semantic activity summary: "Edited 3 files, ran 2 commands" (no "5 tool calls · " prefix).
  const liveDuration = page.locator('[data-turn="t-live"] .duration.running');
  await expect(liveDuration).toBeVisible();
  await expect(liveDuration).toContainText("Edited 3 files, ran 2 commands");
  await expect(liveDuration).not.toContainText("tool calls ·");

  // Live turn activity is visible by default while in flight -> expand groups -> inspect formatted ToolRows.
  await expect(liveDuration).toHaveAttribute("aria-expanded", "true");
  const editGroup = page.locator('[data-turn="t-live"] details.group').nth(0);
  await editGroup.locator("> summary").click();
  const firstEditRow = editGroup.locator("[data-tool-row]").first();
  await expect(firstEditRow.locator("[data-tool-duration]")).toHaveText("420ms");
  await firstEditRow.locator("> summary").click();
  await expect(firstEditRow.locator('[data-tool-path="src/a.ts"]')).toBeVisible();
  await expect(firstEditRow.locator("[data-retained-diff-preview]")).toBeVisible();
  await expect(firstEditRow.locator("[data-retained-diff-preview]")).toContainText("const a = 2;");
  // Raw input JSON is collapsed by default.
  const rawJsonDetails = firstEditRow.locator("[data-tool-raw-json]");
  await expect(rawJsonDetails).toBeVisible();
  expect(await rawJsonDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);

  // Shell ToolRow shows `$ cmd`, `1.5s`, and clickable `promoted_job_handle`.
  const shellGroup = page.locator('[data-turn="t-live"] details.group').nth(1);
  await shellGroup.locator("> summary").click();
  const shellRow = shellGroup.locator("[data-tool-row]").first();
  await expect(shellRow.locator("[data-tool-duration]")).toHaveText("1.5s");
  await shellRow.locator("> summary").click();
  await expect(shellRow.locator("[data-tool-command]")).toContainText("$cargo test --workspace");
  const jobBtn = shellRow.locator('[data-tool-promoted-job="job-bg-42"]');
  await expect(jobBtn).toBeVisible();
  await jobBtn.click();
  await expect(page.locator('[data-tab-id="job:job-bg-42"]')).toBeVisible();

  // 2. TurnEditsCard shows concise "Edited 1 file" without "(via tools)" or "read-only".
  const card = page.locator("[data-turn-edits-card]").first();
  await expect(card).toContainText("Edited 1 file");
  await expect(card).not.toContainText("(via tools)");
  await expect(card).not.toContainText("read-only");

  // 3. Shimmer pauses when document.hidden becomes true.
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator('.thread-wrap[data-doc-hidden="true"]')).toHaveCount(1);
});

test("Lezer syntax highlight + Word Wrap, Mermaid diagram + error fallback, local/data images vs blocked remote images, exact vs search file links, floating Cmd+F, 768px width, and scrollable minimap flash", async ({
  page,
}) => {
  const remoteRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("evil.example.com")) {
      remoteRequests.push(req.url());
    }
  });

  const mdAnswer = [
    "# Heading One",
    "## Heading Two",
    "### Heading Three",
    "#### Heading Four",
    "",
    "Check `/repo/.workspaces/a/src/lib.rs:42` and relative `src/lib.rs` plus `inline_code`.",
    "",
    "```ts",
    "export const answer = 42; // very long comment ".repeat(4),
    "```",
    "",
    "```mermaid",
    "graph LR",
    "  A[Start] --> B[End]",
    "```",
    "",
    "```mermaid",
    "this is not valid mermaid syntax !!! ???",
    "```",
    "",
    `![Inline data image](${TINY_PNG_DATA_URL})`,
    "",
    "![Local chart](assets/chart.png)",
    "",
    "![Blocked tracker](https://evil.example.com/tracker.png)",
    "",
    "| Column One | Column Two | Column Three | Column Four | Column Five | Column Six |",
    "| --- | --- | --- | --- | --- | --- |",
    "| wide_cell_value_alpha_123456 | wide_cell_value_beta_123456 | wide_cell_value_gamma_123456 | wide_cell_value_delta_123456 | wide_cell_value_epsilon_123456 | wide_cell_value_zeta_123456 |",
  ].join("\n");

  // Create 26 turns so minimap has 25+ entries and transcript is scrollable.
  const turns = Array.from({ length: 26 }, (_, i) => ({
    kind: "turn",
    turn_id: `t-${i}`,
    generation: 1,
    prompt_id: `p-${i}`,
    user_prompt: { text: `Prompt number ${i + 1}`, images_count: 0 },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown:
      i === 25 ? mdAnswer : `Short answer for turn ${i + 1}.\n\nParagraph two.`,
    completion: { state: "completed_collapsed", duration_ms: 500 },
    started_at_ms: Date.now() - (30 - i) * 1000,
    ended_at_ms: Date.now() - (29 - i) * 1000,
  }));

  const mock = await setupAuditMock(page, { turns });
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.goto("/?pt_token=test");

  const lastTurn = page.locator('[data-turn="t-25"]');
  await expect(lastTurn).toBeVisible();

  // 1. Thread width is narrowed to 768px and wide table can expand beyond 768px.
  const layoutMetrics = await page.evaluate(() => {
    const prose = document.querySelector(".prose") as HTMLElement;
    const table = document.querySelector('[data-turn="t-25"] .markdown table') as HTMLElement;
    const h1 = parseFloat(getComputedStyle(document.querySelector('[data-turn="t-25"] h1')!).fontSize);
    const h2 = parseFloat(getComputedStyle(document.querySelector('[data-turn="t-25"] h2')!).fontSize);
    const h3 = parseFloat(getComputedStyle(document.querySelector('[data-turn="t-25"] h3')!).fontSize);
    const h4 = parseFloat(getComputedStyle(document.querySelector('[data-turn="t-25"] h4')!).fontSize);
    return {
      proseWidth: prose.getBoundingClientRect().width,
      tableWidth: table.getBoundingClientRect().width,
      h1,
      h2,
      h3,
      h4,
    };
  });
  expect(layoutMetrics.proseWidth).toBeLessThanOrEqual(769);
  expect(layoutMetrics.proseWidth).toBeGreaterThanOrEqual(760);
  expect(layoutMetrics.tableWidth).toBeGreaterThan(layoutMetrics.proseWidth);
  expect(layoutMetrics.h1).toBeGreaterThan(layoutMetrics.h2);
  expect(layoutMetrics.h2).toBeGreaterThan(layoutMetrics.h3);
  expect(layoutMetrics.h3).toBeGreaterThan(layoutMetrics.h4);

  // 2. Lezer code highlight + Word Wrap toggle.
  const tsCode = lastTurn.locator('code.language-ts[data-lezer-highlighted="true"]');
  await expect(tsCode).toBeVisible({ timeout: 10_000 });
  await expect(tsCode.locator(".tok-keyword").first()).toBeVisible();
  await expect(tsCode.locator(".tok-number").first()).toBeVisible();

  const wrapBtn = lastTurn.locator("[data-wrap-code]").first();
  await expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
  await wrapBtn.click();
  await expect(wrapBtn).toHaveAttribute("aria-pressed", "true");
  await expect(lastTurn.locator(".code-block.code-wrapped")).toHaveCount(1);

  // 3. File link distinction: absolute (exact, basename:line, full path tooltip) vs relative (search).
  const exactLink = lastTurn.locator('[data-file-link="/repo/.workspaces/a/src/lib.rs:42"]');
  await expect(exactLink).toHaveAttribute("data-file-link-kind", "exact");
  await expect(exactLink).toHaveText("lib.rs:42");
  await expect(exactLink).toHaveAttribute("title", "/repo/.workspaces/a/src/lib.rs:42");

  const searchLink = lastTurn.locator('[data-file-link="src/lib.rs"]');
  await expect(searchLink).toHaveAttribute("data-file-link-kind", "search");
  await expect(searchLink).toHaveText("src/lib.rs");

  // 4. Mermaid rendering + strict SVG sanitization + both Source/Diagram toggle directions + parse-error fallback.
  const validMermaid = lastTurn.locator('[data-mermaid-block="true"]').nth(0);
  await expect(validMermaid).toHaveAttribute("data-mermaid-state", "rendered", {
    timeout: 15_000,
  });
  const diagramWrap = validMermaid.locator("[data-mermaid-diagram]");
  const sourcePre = validMermaid.locator("pre");
  const toggleBtn = validMermaid.locator("[data-mermaid-toggle]");
  await expect(diagramWrap).toBeVisible();
  await expect(diagramWrap.locator("svg")).toBeVisible();
  await expect(sourcePre).toBeHidden();
  // Rendered Mermaid SVG must not include foreignObject, <style>, or active/external elements.
  expect(await diagramWrap.locator("foreignObject, style, script, iframe, object, embed, link").count()).toBe(0);

  // Scoped Polytome styles give Mermaid labels crisp foreground fill and visible connector strokes.
  const mermaidStyles = await diagramWrap.evaluate((el) => {
    const svg = el.querySelector("svg")!;
    const shell = document.querySelector(".shell")!;
    const fg = getComputedStyle(shell).color;
    const textEl = svg.querySelector("text, tspan") as SVGElement | null;
    const edgeEl = svg.querySelector(".flowchart-link, .edgePath .path, .edgePaths path") as SVGElement | null;
    const nodeRect = svg.querySelector(".node rect, .node polygon, .basic.label-container") as SVGElement | null;
    return {
      fg,
      textFill: textEl ? getComputedStyle(textEl).fill : null,
      edgeFill: edgeEl ? getComputedStyle(edgeEl).fill : null,
      edgeStroke: edgeEl ? getComputedStyle(edgeEl).stroke : null,
      nodeFill: nodeRect ? getComputedStyle(nodeRect).fill : null,
    };
  });
  expect(mermaidStyles.textFill).toBe(mermaidStyles.fg);
  expect(mermaidStyles.textFill).not.toBe("rgb(0, 0, 0)");
  expect(mermaidStyles.nodeFill).not.toBe(mermaidStyles.textFill);
  expect(mermaidStyles.edgeFill).toBe("none");
  expect(mermaidStyles.edgeStroke).toBeTruthy();
  expect(mermaidStyles.edgeStroke).not.toBe("none");
  expect(mermaidStyles.edgeStroke).not.toBe("rgba(0, 0, 0, 0)");

  // Toggle to Source: diagram must be hidden and source visible.
  await toggleBtn.click();
  await expect(diagramWrap).toBeHidden();
  await expect(sourcePre).toBeVisible();
  await expect(toggleBtn).toHaveText("Diagram");

  // Toggle back to Diagram: diagram must be visible and source hidden.
  await toggleBtn.click();
  await expect(diagramWrap).toBeVisible();
  await expect(sourcePre).toBeHidden();
  await expect(toggleBtn).toHaveText("Source");

  // Direct sanitizer check: strips foreignObject, <style>, external href/xlink:href/url(...), and CSS expression(...),
  // while preserving local #id references and safe inline styles.
  const sanitized = await page.evaluate(async () => {
    const modPath: string = "/src/mermaidBlock.ts";
    const mod = (await import(modPath)) as typeof import("../src/mermaidBlock");
    const dirty = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">',
      "<style>@import url(https://evil.example.com/leak.css); rect { fill: red; }</style>",
      '<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml"><img src="https://evil.example.com/p.png"/></div></foreignObject>',
      "<script>alert(1)</script>",
      '<iframe src="https://evil.example.com"></iframe>',
      '<a id="a-ext" href="https://evil.example.com/sprite.svg#a">ext</a>',
      '<a id="a-loc" href="#local-marker">loc</a>',
      '<path id="p1" marker-end="url(#arrow)" filter="url(https://evil.example.com/f.svg#x)" />',
      '<rect id="r1" style="background: url(https://evil.example.com/bg.png); width: expression(alert(1)); fill: #123456;" />',
      "</svg>",
    ].join("");
    const clean = mod.sanitizeMermaidSvg(dirty);
    const doc = new DOMParser().parseFromString(clean, "image/svg+xml");
    return {
      clean,
      forbiddenCount: doc.querySelectorAll("foreignObject, style, script, iframe, object, embed, link").length,
      extHref: doc.querySelector("#a-ext")?.getAttribute("href") ?? null,
      locHref: doc.querySelector("#a-loc")?.getAttribute("href") ?? null,
      p1Marker: doc.querySelector("#p1")?.getAttribute("marker-end") ?? null,
      p1Filter: doc.querySelector("#p1")?.getAttribute("filter") ?? null,
      r1Style: doc.querySelector("#r1")?.getAttribute("style") ?? "",
    };
  });
  expect(sanitized.forbiddenCount).toBe(0);
  expect(sanitized.clean).not.toContain("evil.example.com");
  expect(sanitized.clean).not.toContain("expression(");
  expect(sanitized.extHref).toBeNull();
  expect(sanitized.locHref).toBe("#local-marker");
  expect(sanitized.p1Marker).toBe("url(#arrow)");
  expect(sanitized.p1Filter).toBeNull();
  expect(sanitized.r1Style).toContain("fill: #123456");

  const brokenMermaid = lastTurn.locator('[data-mermaid-block="true"]').nth(1);
  await expect(brokenMermaid).toHaveAttribute("data-mermaid-state", "error", {
    timeout: 15_000,
  });
  await expect(brokenMermaid.locator("[data-mermaid-error]")).toBeVisible();
  await expect(brokenMermaid.locator("pre")).toBeVisible();

  // 5. Images: data:image/* and local path render + open ImageLightbox; remote https:// is blocked!
  const readyImgs = lastTurn.locator('img.md-img[data-md-image-ready="true"]');
  await expect(readyImgs).toHaveCount(2, { timeout: 10_000 });
  expect(mock.fsReadImageCalls).toContain("assets/chart.png");
  await expect(lastTurn.locator('[data-md-image-blocked="true"]')).toContainText(
    "External image blocked",
  );
  expect(remoteRequests).toEqual([]);

  await readyImgs.first().click();
  await expect(page.locator("[data-image-lightbox]")).toBeVisible();
  await page.locator("[data-image-lightbox-close]").click();
  await expect(page.locator("[data-image-lightbox]")).toHaveCount(0);

  // 6. Floating Cmd+F find bar does NOT shift scrollTop.
  const thread = page.locator(".thread");
  const scrollBeforeFind = await thread.evaluate((el) => el.scrollTop);
  await page.keyboard.press("Meta+f");
  const findBar = page.locator("[data-find-bar]");
  await expect(findBar).toBeVisible();
  const findPos = await findBar.evaluate((el) => getComputedStyle(el).position);
  expect(findPos).toBe("absolute");
  const scrollAfterFind = await thread.evaluate((el) => el.scrollTop);
  expect(Math.abs(scrollAfterFind - scrollBeforeFind)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(findBar).toHaveCount(0);

  // 7. Scrollable minimap for 25+ turns + 1.2s highlight flash on jump + centered jump-latest pill.
  const minimapButtons = page.locator(".minimap button");
  await expect(minimapButtons).toHaveCount(26);
  await minimapButtons.first().hover();
  await expect(page.locator("[data-minimap-preview]")).toBeVisible();
  await minimapButtons.first().click();
  await expect(page.locator('[data-turn="t-0"][data-minimap-flash="true"]')).toHaveCount(1);

  const jumpBtn = page.locator("[data-jump-latest]");
  await expect(jumpBtn).toBeVisible();
  const centerDelta = await page.evaluate(() => {
    const wrap = document.querySelector(".thread-wrap")!.getBoundingClientRect();
    const btn = document.querySelector("[data-jump-latest]")!.getBoundingClientRect();
    return Math.abs(btn.left + btn.width / 2 - (wrap.left + wrap.width / 2));
  });
  expect(centerDelta).toBeLessThan(4);
});

test("Transcript Find temporarily expands nested Raw input disclosure and restores original state on close", async ({
  page,
}) => {
  const turn = {
    kind: "turn",
    turn_id: "t-find-raw",
    generation: 1,
    prompt_id: "p-find-raw",
    user_prompt: { text: "Inspect config", images_count: 0 },
    activity_groups: [
      {
        group_id: "g-read",
        kind: "read",
        label: "Read 1 file",
        in_progress: false,
        items: [
          {
            tool_use_id: "tu-r1",
            tool_name: "read_file",
            category: "read",
            status: "ok",
            summary_label: "Read config.toml",
            duration_ms: 40,
            input_json: {
              path: "config.toml",
              extra_token: "secret_raw_input_needle_98765",
            },
            output_text: "ok",
          },
        ],
      },
    ],
    pre_answer_prose: [],
    final_answer_markdown: "Checked config.",
    completion: { state: "completed_collapsed", duration_ms: 200 },
    started_at_ms: Date.now() - 2000,
    ended_at_ms: Date.now() - 1800,
  };

  await setupAuditMock(page, { turns: [turn] });
  await page.goto("/?pt_token=test");

  await expect(page.locator('[data-turn="t-find-raw"]')).toBeVisible();

  // Open Find and search for text that exists ONLY inside collapsed Raw input JSON.
  await page.keyboard.press("Meta+f");
  const findInput = page.locator("[data-find-bar] input");
  await expect(findInput).toBeVisible();
  await findInput.fill("secret_raw_input_needle_98765");

  await expect(page.locator("[data-find-bar]")).toContainText("1 / 1");
  const rawInputDetails = page.locator("[data-tool-raw-json]").first();
  await expect(rawInputDetails).toBeVisible();
  expect(await rawInputDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  const rawContentBox = await rawInputDetails.locator("pre").boundingBox();
  expect(rawContentBox).not.toBeNull();
  expect(rawContentBox!.height).toBeGreaterThan(0);

  // Closing Find restores the nested Raw input disclosure back to collapsed.
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-find-bar]")).toHaveCount(0);
  // Expand the activity/group/tool manually to verify Raw input was restored to closed.
  const durationBtn = page.locator('[data-turn="t-find-raw"] .duration');
  if (await durationBtn.isVisible()) {
    const groupVisible = await page.locator('[data-turn="t-find-raw"] details.group').isVisible();
    if (!groupVisible) await durationBtn.click();
  }
  const groupEl = page.locator('[data-turn="t-find-raw"] details.group').first();
  if (!(await groupEl.evaluate((el) => (el as HTMLDetailsElement).open))) {
    await groupEl.locator("> summary").click();
  }
  const toolEl = groupEl.locator("[data-tool-row]").first();
  if (!(await toolEl.evaluate((el) => (el as HTMLDetailsElement).open))) {
    await toolEl.locator("> summary").click();
  }
  expect(await rawInputDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);

  // If the user manually opened Raw input before Find, closing Find keeps it open.
  await rawInputDetails.locator("> summary").click();
  expect(await rawInputDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  await page.keyboard.press("Meta+f");
  await page.locator("[data-find-bar] input").fill("secret_raw_input_needle_98765");
  await expect(page.locator("[data-find-bar]")).toContainText("1 / 1");
  await page.keyboard.press("Escape");
  expect(await rawInputDetails.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
});

test("Narrow (<730px) topbar padding keeps fixed nav controls from overlapping session title and full-width tabs when sidebar is open", async ({
  page,
}) => {
  await setupAuditMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-narrow",
        generation: 1,
        prompt_id: "p-narrow",
        user_prompt: { text: "Hello", images_count: 0 },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: "World.",
        completion: { state: "completed_collapsed", duration_ms: 100 },
        started_at_ms: Date.now() - 1000,
        ended_at_ms: Date.now() - 900,
      },
    ],
  });

  await page.setViewportSize({ width: 680, height: 640 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".workbench-bar")).toBeVisible();

  // Ensure sidebar is open below 730px.
  const shell = page.locator(".shell");
  if ((await shell.getAttribute("data-sidebar-open")) !== "true") {
    await page.locator("[data-toggle-sidebar]").click();
  }
  await expect(shell).toHaveAttribute("data-sidebar-open", "true");

  const barMetrics = await page.evaluate(() => {
    const shellEl = document.querySelector(".shell") as HTMLElement;
    const chromeLeftW = parseFloat(getComputedStyle(shellEl).getPropertyValue("--chrome-left-w"));
    const bar = document.querySelector(".workbench-bar") as HTMLElement;
    const head = document.querySelector(".workbench-bar .wb-bar-head") as HTMLElement;
    return {
      chromeLeftW,
      barPadLeft: parseFloat(getComputedStyle(bar).paddingLeft),
      headLeft: head.getBoundingClientRect().left,
    };
  });
  expect(barMetrics.barPadLeft).toBeGreaterThanOrEqual(barMetrics.chromeLeftW);
  expect(barMetrics.headLeft).toBeGreaterThanOrEqual(barMetrics.chromeLeftW);

  // Open right sidebar drawer (becomes full-width layout below 730px) while sidebar remains open.
  await page.locator("[data-toggle-drawer]").click();
  await expect(page.locator("[data-workbench]")).toHaveAttribute("data-workbench-layout", "full");
  await expect(shell).toHaveAttribute("data-sidebar-open", "true");
  const tabbar = page.locator(".rs-tabbar");
  await expect(tabbar).toBeVisible();

  const tabbarMetrics = await page.evaluate(() => {
    const shellEl = document.querySelector(".shell") as HTMLElement;
    const chromeLeftW = parseFloat(getComputedStyle(shellEl).getPropertyValue("--chrome-left-w"));
    const tb = document.querySelector(".rs-tabbar") as HTMLElement;
    return {
      chromeLeftW,
      tabbarPadLeft: parseFloat(getComputedStyle(tb).paddingLeft),
    };
  });
  expect(tabbarMetrics.tabbarPadLeft).toBeGreaterThanOrEqual(tabbarMetrics.chromeLeftW);
});

test("Global z-index scale (.overlay above .overview-popover/.find-bar) and Transcript .find-bar Aa case toggle + 0/0 error tint", async ({
  page,
}) => {
  await setupAuditMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-find-1",
        generation: 1,
        prompt_id: "p-find-1",
        user_prompt: {
          text: "Check CamelCase and lowercase tokens",
          images_count: 0,
          attachments: [],
        },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown:
          "Here is AlphaBeta once and alphabeta twice (alphabeta).",
        completion: { state: "completed_collapsed", duration_ms: 100 },
        started_at_ms: Date.now() - 2000,
        ended_at_ms: Date.now() - 1900,
      },
    ],
  });
  await page.goto("/?pt_token=test");
  await expect(page.locator("[data-turn='t-find-1']")).toBeVisible();

  // Verify global z-index scale and --mono token in computed styles.
  const zMetrics = await page.evaluate(() => {
    const shell = document.querySelector(".shell") as HTMLElement;
    const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim();
    const probe = (cls: string) => {
      const el = document.createElement("div");
      el.className = cls;
      shell.appendChild(el);
      const z = parseInt(getComputedStyle(el).zIndex, 10);
      el.remove();
      return z;
    };
    return {
      mono,
      topbar: probe("topbar-left"),
      interview: probe("interview-overlay"),
      findBar: probe("find-bar"),
      overview: probe("overview-popover"),
      pin: probe("pin"),
      overlay: probe("overlay"),
      toast: probe("toast"),
      lightbox: probe("image-lightbox-backdrop"),
      tooltip: probe("pt-tooltip"),
    };
  });
  expect(zMetrics.mono).toContain("JetBrains Mono Variable");
  expect(zMetrics.pin).toBeGreaterThan(zMetrics.topbar);
  expect(zMetrics.pin).toBeGreaterThan(zMetrics.interview);
  expect(zMetrics.overlay).toBeGreaterThan(zMetrics.overview);
  expect(zMetrics.overlay).toBeGreaterThan(zMetrics.findBar);
  expect(zMetrics.toast).toBeGreaterThan(zMetrics.overlay);
  expect(zMetrics.lightbox).toBeGreaterThan(zMetrics.toast);
  expect(zMetrics.tooltip).toBeGreaterThan(zMetrics.lightbox);

  // Open Transcript find bar via Meta+F / Ctrl+F.
  await page.locator(".thread").click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
  const findBar = page.locator("[data-find-bar]");
  await expect(findBar).toBeVisible();

  const findInput = page.locator("[data-find-input]");
  const margins = await findInput.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { top: parseFloat(cs.marginTop), bottom: parseFloat(cs.marginBottom) };
  });
  expect(margins.top).toBe(0);
  expect(margins.bottom).toBe(0);

  // Case-insensitive by default: matches "AlphaBeta" + 2x "alphabeta" = 3 matches.
  await findInput.fill("AlphaBeta");
  const countEl = page.locator("[data-find-count]");
  await expect(countEl).toHaveText("1 / 3");
  await expect(countEl).not.toHaveAttribute("data-find-unmatched", "true");

  // Toggle Aa match-case: only 1 exact match ("AlphaBeta").
  const caseBtn = page.locator("[data-find-case]");
  await expect(caseBtn).toHaveAttribute("aria-pressed", "false");
  await caseBtn.click();
  await expect(caseBtn).toHaveAttribute("aria-pressed", "true");
  await expect(countEl).toHaveText("1 / 1");

  // Unmatched query shows 0 / 0 with var(--error) tint.
  await findInput.fill("ALPHABETA_NO_MATCH");
  await expect(countEl).toHaveText("0 / 0");
  await expect(countEl).toHaveAttribute("data-find-unmatched", "true");
  await expect(findInput).toHaveClass(/find-unmatched/);
});

test("Round-3 transcript ergonomics: prevPrompt/nextPrompt shortcuts, Markdown table Copy & Expand modal with sticky headers, rewind-confirm alertdialog, copied action visibility, folded prompt images, and unknown-wire-card framing", async ({
  page,
}) => {
  const longPromptText = Array.from(
    { length: 24 },
    (_, i) => `Line ${i + 1}: This is a very long operator prompt explaining the architecture and constraints in detail.`,
  ).join("\n");

  const tableRows = Array.from(
    { length: 28 },
    (_, i) => `| Row ${i + 1} | Val ${i + 1} | Cell ${i + 1} with pipe \\| ok |`,
  ).join("\n");

  const tallMarkdown = [
    "Intro paragraph before a tall table.",
    "",
    "| Name | Value | Notes |",
    "| --- | --- | --- |",
    tableRows,
    "",
    ...Array.from({ length: 18 }, (_, i) => `Trailing paragraph ${i + 1} to make this turn tall enough to scroll partway through.\n`),
  ].join("\n");

  const turns: unknown[] = [
    {
      kind: "turn",
      turn_id: "t-r3-0",
      generation: 1,
      prompt_id: "p-r3-0",
      rewind_target_id: "rw-0",
      user_prompt: {
        text: longPromptText,
        images_count: 1,
        attachments: [
          {
            attachment_id: "att-1",
            media_type: "image/png",
            availability: "available",
            text_fallback: "attached screenshot",
          },
        ],
      },
      activity_groups: [],
      pre_answer_prose: [],
      final_answer_markdown: Array.from(
        { length: 16 },
        (_, i) => `Turn 0 paragraph ${i + 1} providing enough vertical height for prompt jumping.`,
      ).join("\n\n"),
      completion: { state: "completed_collapsed", duration_ms: 400 },
      started_at_ms: Date.now() - 30_000,
      ended_at_ms: Date.now() - 29_000,
    },
    {
      kind: "turn",
      turn_id: "t-r3-1",
      generation: 1,
      prompt_id: "p-r3-1",
      rewind_target_id: "rw-1",
      user_prompt: { text: "Second prompt with table", images_count: 0 },
      activity_groups: [],
      pre_answer_prose: [],
      final_answer_markdown: tallMarkdown,
      completion: { state: "completed_collapsed", duration_ms: 600 },
      started_at_ms: Date.now() - 20_000,
      ended_at_ms: Date.now() - 19_000,
    },
    {
      kind: "turn",
      turn_id: "t-r3-2",
      generation: 1,
      prompt_id: "p-r3-2",
      rewind_target_id: "rw-2",
      user_prompt: { text: "Third prompt at end", images_count: 0 },
      activity_groups: [],
      pre_answer_prose: [],
      final_answer_markdown: "Final short answer for turn 2.",
      completion: { state: "completed_collapsed", duration_ms: 300 },
      started_at_ms: Date.now() - 10_000,
      ended_at_ms: Date.now() - 9_000,
    },
    {
      kind: "unknown_wire",
      diagnostic: {
        id: "unk-1",
        raw_type: "mystery_event",
        payload: { foo: "bar" },
      },
    },
  ];

  // Intercept clipboard writes so Copy table & Copy answer can be verified deterministically in WebKit.
  await page.addInitScript(() => {
    const win = window as unknown as { __copiedTexts?: string[] };
    win.__copiedTexts = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          win.__copiedTexts!.push(text);
        },
      },
    });
  });

  await setupAuditMock(page, {
    turns,
    rewindError: "Cannot rewind active checkpoint",
  });

  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto("/?pt_token=test");

  const turn0 = page.locator('[data-turn="t-r3-0"]');
  const turn1 = page.locator('[data-turn="t-r3-1"]');
  const turn2 = page.locator('[data-turn="t-r3-2"]');
  await expect(turn2).toBeVisible();

  // 1. Folded long prompt clamps only .operator-text so .prompt-images stay visible + chevron on .prompt-toggle.
  await page.locator(".minimap button").nth(0).click();
  await expect(turn0.locator(".operator.prompt-folded")).toBeVisible();
  const promptImgThumb = turn0.locator("[data-prompt-image-thumb]");
  await expect(promptImgThumb).toBeVisible();
  const foldMetrics = await page.evaluate(() => {
    const op = document.querySelector('[data-turn="t-r3-0"] .operator.prompt-folded') as HTMLElement;
    const text = op.querySelector(".operator-text") as HTMLElement;
    const imgWrap = op.querySelector(".prompt-images") as HTMLElement;
    const opRect = op.getBoundingClientRect();
    const imgRect = imgWrap.getBoundingClientRect();
    return {
      opOverflow: getComputedStyle(op).overflow,
      textOverflow: getComputedStyle(text).overflow,
      textScrollH: text.scrollHeight,
      textClientH: text.clientHeight,
      imgVisibleInsideOp: imgRect.height > 20 && imgRect.bottom <= opRect.bottom + 2,
    };
  });
  expect(foldMetrics.opOverflow).not.toBe("hidden");
  expect(foldMetrics.textOverflow).toBe("hidden");
  expect(foldMetrics.textScrollH).toBeGreaterThan(foldMetrics.textClientH + 20);
  expect(foldMetrics.imgVisibleInsideOp).toBe(true);
  await expect(turn0.locator(".prompt-toggle svg.lucide")).toHaveCount(1);

  // 2. prevPrompt / nextPrompt shortcuts sharing jumpToTurn ("Previous" goes to top of current turn first if partway through).
  // Jump to turn 1 via nextPrompt from turn 0.
  await page.keyboard.press("Meta+Alt+BracketRight");
  await expect(page.locator('.minimap button.current')).toHaveAttribute("aria-label", /Second prompt with table/);
  await expect(turn1).toHaveAttribute("data-minimap-flash", "true");

  // Scroll partway down into turn 1 so its top is well above the scroll viewport top.
  const scrollMetricsBeforePrev = await page.evaluate(() => {
    const thread = document.querySelector(".thread") as HTMLElement;
    const t1 = document.querySelector('[data-turn="t-r3-1"]') as HTMLElement;
    thread.scrollTop += 320;
    return {
      relTop: t1.getBoundingClientRect().top - thread.getBoundingClientRect().top,
    };
  });
  expect(scrollMetricsBeforePrev.relTop).toBeLessThan(-100);

  // First prevPrompt goes to top of turn 1 (current turn), NOT turn 0.
  await page.keyboard.press("Meta+Alt+BracketLeft");
  await expect(page.locator('.minimap button.current')).toHaveAttribute("aria-label", /Second prompt with table/);
  const relTopAfterFirstPrev = await page.evaluate(() => {
    const thread = document.querySelector(".thread") as HTMLElement;
    const t1 = document.querySelector('[data-turn="t-r3-1"]') as HTMLElement;
    return t1.getBoundingClientRect().top - thread.getBoundingClientRect().top;
  });
  expect(Math.abs(relTopAfterFirstPrev)).toBeLessThan(20);

  // Second prevPrompt (now at top of turn 1) jumps to turn 0.
  await page.keyboard.press("Meta+Alt+BracketLeft");
  await expect(page.locator('.minimap button.current')).toHaveAttribute("aria-label", /Line 1:/);

  // nextPrompt twice reaches turn 2.
  await page.keyboard.press("Meta+Alt+BracketRight");
  await expect(page.locator('.minimap button.current')).toHaveAttribute("aria-label", /Second prompt with table/);
  await page.keyboard.press("Meta+Alt+BracketRight");
  await expect(page.locator('.minimap button.current')).toHaveAttribute("aria-label", /Third prompt at end/);

  // 3. Markdown table actions: Copy table (clean Markdown serialization) + Expand table modal with sticky headers.
  await page.keyboard.press("Meta+Alt+BracketLeft"); // back to turn 1
  const tableBlock = turn1.locator('[data-table-block="true"]').first();
  await expect(tableBlock).toBeVisible();
  const tableActions = tableBlock.locator('[data-table-actions="true"]');
  await expect(tableActions).toHaveAttribute("data-ui-control", "true");

  const copyTableBtn = tableBlock.locator('[data-copy-table="true"]');
  const expandTableBtn = tableBlock.locator('[data-expand-table="true"]');
  await expect(copyTableBtn).toHaveAttribute("data-ui-control", "true");
  await expect(expandTableBtn).toHaveAttribute("data-ui-control", "true");

  await tableBlock.hover();
  await copyTableBtn.click();
  await expect(copyTableBtn).toHaveClass(/copied/);
  // Move pointer away; .msg-action.copied must stay visible (opacity: 1) with --success color.
  await page.mouse.move(10, 10);
  await expect(copyTableBtn).toHaveCSS("opacity", "1");
  const copiedTableStyle = await copyTableBtn.evaluate((el) => {
    const cs = getComputedStyle(el);
    const successToken = cs.getPropertyValue("--success").trim();
    const probe = document.createElement("span");
    probe.style.color = successToken;
    el.parentElement!.append(probe);
    const expectedColor = getComputedStyle(probe).color;
    probe.remove();
    return {
      color: cs.color,
      expectedColor,
    };
  });
  expect(copiedTableStyle.color).toBe(copiedTableStyle.expectedColor);

  const copiedMarkdown = await page.evaluate(
    () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? "",
  );
  expect(copiedMarkdown).toContain("| Name | Value | Notes |");
  expect(copiedMarkdown).toContain("| --- | --- | --- |");
  expect(copiedMarkdown).toContain("| Row 1 | Val 1 | Cell 1 with pipe \\| ok |");

  // Expand table opens Modal.tsx with sticky headers.
  await tableBlock.hover();
  await expandTableBtn.click();
  const tableModal = page.locator('[data-table-modal="true"]');
  await expect(tableModal).toBeVisible();
  await expect(tableModal).toHaveAttribute("role", "dialog");
  const stickyMetrics = await page.evaluate(() => {
    const body = document.querySelector("[data-table-modal-body]") as HTMLElement;
    const th = body.querySelector("thead th") as HTMLElement;
    const pos = getComputedStyle(th).position;
    body.scrollTop = 300;
    const bodyTop = body.getBoundingClientRect().top;
    const thTop = th.getBoundingClientRect().top;
    return {
      position: pos,
      scrollTop: body.scrollTop,
      deltaTop: Math.abs(thTop - bodyTop),
    };
  });
  expect(stickyMetrics.position).toBe("sticky");
  expect(stickyMetrics.scrollTop).toBeGreaterThan(100);
  expect(stickyMetrics.deltaTop).toBeLessThan(3);

  await page.keyboard.press("Escape");
  await expect(tableModal).toHaveCount(0);

  // 4. .msg-action.copied visibility on answer CopyActionButton even after pointer leaves.
  const copyAnswerBtn = turn2.locator('[data-copy-kind="answer"]');
  await turn2.scrollIntoViewIfNeeded();
  await turn2.locator(".answer-wrap").hover();
  await copyAnswerBtn.click();
  await expect(copyAnswerBtn).toHaveClass(/copied/);
  await page.mouse.move(10, 10);
  await expect(copyAnswerBtn).toHaveCSS("opacity", "1");

  // 5. Inline two-click rewind button: zero layout shift, 500ms anti-double-click guard,
  //    outside-click & Escape dismissal, visibility without hover, and rewind error framing.
  const rewindBtn = turn2.locator("button.msg-action.rewind");
  const rewindPopover = turn2.locator(".rewind-popover");
  await turn2.locator(".operator-wrap").hover();
  const idleBox = await rewindBtn.boundingBox();
  expect(idleBox).not.toBeNull();

  // First click enters arming state (500ms anti-double-click guard).
  await rewindBtn.click();
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");
  await expect(rewindBtn).toHaveAttribute("aria-disabled", "true");
  await expect(rewindPopover).toHaveAttribute("data-open", "true");
  await expect(rewindPopover).toHaveAttribute("data-armed", "false");
  await expect(rewindPopover).toContainText(
    "Remove this turn and all later turns? Files on disk stay unchanged.",
  );
  await expect(rewindPopover).toContainText("Arming…");

  // Button stays visible (opacity 1) even when pointer leaves .operator-wrap, with zero layout shift.
  await page.mouse.move(10, 10);
  await expect(rewindBtn).toHaveCSS("opacity", "1");
  const armingBox = await rewindBtn.boundingBox();
  expect(armingBox).toEqual(idleBox);

  // Accidental double-click during arming is ignored and does not trigger rewind.
  await rewindBtn.click({ force: true });
  await expect(rewindBtn).toHaveAttribute("data-state", "arming");
  await expect(turn2.locator("[data-rewind-error]")).toHaveCount(0);

  // After 500ms cooldown, button transitions to armed state in the exact same position.
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  await expect(rewindBtn).not.toHaveAttribute("aria-disabled", "true");
  await expect(rewindPopover).toHaveAttribute("data-armed", "true");
  await expect(rewindPopover).toContainText(
    "Click again to rewind · Esc to cancel",
  );
  await expect(rewindBtn).toHaveCSS("opacity", "1");
  const armedBox = await rewindBtn.boundingBox();
  expect(armedBox).toEqual(idleBox);

  // Clicking outside .rewind-anchor disarms back to idle.
  await turn2.locator(".operator").click();
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");
  await expect(rewindPopover).toHaveAttribute("data-open", "false");
  await expect(turn2.locator("[data-rewind-confirm]")).toHaveCount(0);

  // Escape dismisses back to idle and returns focus to the rewind button.
  await turn2.locator(".operator-wrap").hover();
  await rewindBtn.click();
  await expect(turn2.locator("[data-rewind-confirm]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rewindBtn).toHaveAttribute("data-state", "idle");
  await expect(turn2.locator("[data-rewind-confirm]")).toHaveCount(0);
  await expect(rewindBtn).toBeFocused();

  // Confirming on second click once armed triggers framed rewind error card.
  await rewindBtn.click();
  await expect(rewindBtn).toHaveAttribute("data-state", "armed");
  await rewindBtn.click();
  const rewindError = turn2.locator("[data-rewind-error]");
  await expect(rewindError).toBeVisible();
  await expect(rewindError).toContainText("Cannot rewind active checkpoint");

  // 6. details.unknown-wire-card has error tint and neutral --fg <Json> pre.
  const unknownCard = page.locator("details.unknown-wire-card");
  await expect(unknownCard).toBeVisible();
  await unknownCard.locator("> summary").click();
  const unknownStyles = await unknownCard.evaluate((el) => {
    const pre = el.querySelector("pre") as HTMLElement;
    const summary = el.querySelector("summary") as HTMLElement;
    return {
      summaryColor: getComputedStyle(summary).color,
      preColor: getComputedStyle(pre).color,
      borderWidth: parseFloat(getComputedStyle(el).borderTopWidth),
    };
  });
  expect(unknownStyles.borderWidth).toBeGreaterThan(0);
  expect(unknownStyles.preColor).not.toBe(unknownStyles.summaryColor);
});

test("Parity Check #2: .code-block overflow clip, GFM task-list checkboxes + non-checkbox input stripping, table column alignment + copy preservation, and expanded-table modal link handling", async ({
  page,
}) => {
  const mdAnswer = [
    "```ts",
    ...Array.from({ length: 12 }, (_, i) => `const line_${i + 1} = ${i + 1};`),
    "```",
    "",
    "- [x] Shipped feature",
    "- [ ] Pending follow-up",
    "",
    '<input type="text" value="injected" /><input type="password" value="secret" />',
    "",
    "| Item | Status | Count |",
    "| :--- | :---: | ---: |",
    "| [Docs](https://example.com/docs) | ok | 42 |",
    "| `src/lib.rs` | pending | 7 |",
  ].join("\n");

  await page.addInitScript(() => {
    const win = window as unknown as {
      __copiedTexts?: string[];
      __externalUrls?: string[];
    };
    win.__copiedTexts = [];
    win.__externalUrls = [];
    window.addEventListener("pt-external-url", (ev) => {
      win.__externalUrls!.push(
        String((ev as CustomEvent<{ url?: string }>).detail?.url ?? ""),
      );
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          win.__copiedTexts!.push(text);
        },
      },
    });
  });

  await setupAuditMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-parity-2",
        generation: 1,
        prompt_id: "p-parity-2",
        user_prompt: { text: "Verify markdown parity fixes", images_count: 0 },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: mdAnswer,
        completion: { state: "completed_collapsed", duration_ms: 250 },
        started_at_ms: Date.now() - 2000,
        ended_at_ms: Date.now() - 1750,
      },
    ],
  });

  await page.goto("/?pt_token=test");
  const turn = page.locator('[data-turn="t-parity-2"]');
  await expect(turn).toBeVisible();

  // 1. .code-block uses overflow: clip so sticky .code-head is not defeated.
  const codeBlock = turn.locator(".code-block").first();
  await expect(codeBlock).toHaveCSS("overflow-x", "clip");
  await expect(codeBlock).toHaveCSS("overflow-y", "clip");

  // 2. GFM task-list checkboxes render as disabled checkboxes; non-checkbox <input> elements are stripped.
  const taskList = turn.locator(".markdown ul.md-task-list");
  await expect(taskList).toHaveCount(1);
  const checkboxes = turn.locator('.markdown input.md-task-checkbox[type="checkbox"]');
  await expect(checkboxes).toHaveCount(2);
  await expect(checkboxes.nth(0)).toBeDisabled();
  await expect(checkboxes.nth(0)).toBeChecked();
  await expect(checkboxes.nth(1)).toBeDisabled();
  await expect(checkboxes.nth(1)).not.toBeChecked();
  await expect(turn.locator('.markdown input:not([type="checkbox"])')).toHaveCount(0);

  // 3. Table column alignment classes + computed text-align + serializeTableToMarkdown preservation.
  const tableBlock = turn.locator('[data-table-block="true"]').first();
  const headers = tableBlock.locator("thead th");
  await expect(headers.nth(0)).toHaveClass(/md-align-left/);
  await expect(headers.nth(1)).toHaveClass(/md-align-center/);
  await expect(headers.nth(2)).toHaveClass(/md-align-right/);
  await expect(headers.nth(0)).toHaveCSS("text-align", "left");
  await expect(headers.nth(1)).toHaveCSS("text-align", "center");
  await expect(headers.nth(2)).toHaveCSS("text-align", "right");

  await tableBlock.hover();
  await tableBlock.locator('[data-copy-table="true"]').click();
  const copiedMd = await page.evaluate(
    () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? "",
  );
  expect(copiedMd).toContain("| :--- | :---: | ---: |");

  // 4. Expanded-table modal reuses Markdown click handler: external links dispatch openExternalUrl and do not navigate.
  await tableBlock.hover();
  await tableBlock.locator('[data-expand-table="true"]').click();
  const modal = page.locator('[data-table-modal="true"]');
  await expect(modal).toBeVisible();
  const modalHeaders = modal.locator("[data-table-modal-body] thead th");
  await expect(modalHeaders.nth(1)).toHaveCSS("text-align", "center");
  await expect(modalHeaders.nth(2)).toHaveCSS("text-align", "right");

  const urlBefore = page.url();
  const extLink = modal.locator('[data-table-modal-body] a[href="https://example.com/docs"]');
  await expect(extLink).toBeVisible();
  await extLink.click();
  expect(page.url()).toBe(urlBefore);
  const openedUrls = await page.evaluate(
    () => (window as unknown as { __externalUrls: string[] }).__externalUrls,
  );
  expect(openedUrls).toContain("https://example.com/docs");
});

test("Parity Check #3: Modal default portal inside .shell, .agent-embed-frame 2400px max-height, and Mermaid dotted/dashed connector stroke-dasharray", async ({
  page,
}) => {
  const mdAnswer = [
    "| Col A | Col B |",
    "| --- | --- |",
    "| one | two |",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Solid] --> B[Next]",
    "  B -.-> C[Dotted]",
    "```",
    "",
    "```mermaid",
    "sequenceDiagram",
    "  Alice->>Bob: Solid request",
    "  Bob-->>Alice: Dashed reply",
    "```",
  ].join("\n");

  await setupAuditMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-parity-3",
        generation: 1,
        prompt_id: "p-parity-3",
        user_prompt: { text: "Verify Parity Check #3 fixes", images_count: 0 },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: mdAnswer,
        completion: { state: "completed_collapsed", duration_ms: 200 },
        started_at_ms: Date.now() - 2000,
        ended_at_ms: Date.now() - 1800,
      },
    ],
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?pt_token=test");
  const turn = page.locator('[data-turn="t-parity-3"]');
  await expect(turn).toBeVisible();

  // 1. Expanded table modal portals inside .shell by default and resolves theme tokens.
  const tableBlock = turn.locator('[data-table-block="true"]').first();
  await tableBlock.hover();
  await tableBlock.locator('[data-expand-table="true"]').click();
  const tableModal = page.locator('[data-table-modal="true"]');
  await expect(tableModal).toBeVisible();
  const modalTheme = await tableModal.evaluate((el) => {
    const shell = document.querySelector(".shell");
    const cs = getComputedStyle(el);
    return {
      insideShell: Boolean(shell && shell.contains(el)),
      popupVar: cs.getPropertyValue("--popup").trim(),
      fgVar: cs.getPropertyValue("--fg").trim(),
    };
  });
  expect(modalTheme.insideShell).toBe(true);
  expect(modalTheme.popupVar).not.toBe("");
  expect(modalTheme.fgVar).not.toBe("");
  await page.keyboard.press("Escape");
  await expect(tableModal).toHaveCount(0);

  // 2. .agent-embed-frame computes max-height: 2400px at wide and narrow (<=900px) viewports.
  const probeEmbedMaxHeight = async () =>
    page.evaluate(() => {
      const iframe = document.createElement("iframe");
      iframe.className = "agent-embed-frame";
      document.querySelector(".shell")!.appendChild(iframe);
      const maxHeight = getComputedStyle(iframe).maxHeight;
      iframe.remove();
      return maxHeight;
    });
  expect(await probeEmbedMaxHeight()).toBe("2400px");
  await page.setViewportSize({ width: 800, height: 700 });
  expect(await probeEmbedMaxHeight()).toBe("2400px");
  await page.setViewportSize({ width: 1280, height: 800 });

  // 3. Mermaid solid, dotted, and dashed connectors have distinct stroke-dasharray styles.
  const diagrams = turn.locator('[data-mermaid-block="true"][data-mermaid-state="rendered"] [data-mermaid-diagram] svg');
  await expect(diagrams).toHaveCount(2, { timeout: 15_000 });

  const flowDash = await diagrams.nth(0).evaluate((svg) => {
    const solid = svg.querySelector(".edge-pattern-solid");
    const dotted = svg.querySelector(".edge-pattern-dotted");
    return {
      solid: solid ? getComputedStyle(solid).strokeDasharray : null,
      dotted: dotted ? getComputedStyle(dotted).strokeDasharray : null,
    };
  });
  expect(flowDash.solid).toBe("none");
  expect(flowDash.dotted).toBeTruthy();
  expect(flowDash.dotted).not.toBe("none");

  const seqDash = await diagrams.nth(1).evaluate((svg) => {
    const solid = svg.querySelector(".messageLine0");
    const dashed = svg.querySelector(".messageLine1");
    return {
      solid: solid ? getComputedStyle(solid).strokeDasharray : null,
      dashed: dashed ? getComputedStyle(dashed).strokeDasharray : null,
    };
  });
  expect(seqDash.solid).toBe("none");
  expect(seqDash.dashed).toBeTruthy();
  expect(seqDash.dashed).not.toBe("none");
});

test("GFM mixed and nested task lists preserve bullets, inline flow, and vertical nesting", async ({
  page,
}) => {
  const mdAnswer = [
    "- Regular bullet sibling",
    "- [x] Done task with **bold** and `code`",
    "  - [ ] Nested unchecked child",
    "  - Nested regular bullet",
    "- [ ] Open task item",
  ].join("\n");

  await setupAuditMock(page, {
    turns: [
      {
        kind: "turn",
        turn_id: "t-task-lists",
        generation: 1,
        prompt_id: "p-task-lists",
        user_prompt: { text: "Render mixed and nested task lists", images_count: 0 },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: mdAnswer,
        completion: { state: "completed_collapsed", duration_ms: 150 },
        started_at_ms: Date.now() - 1000,
        ended_at_ms: Date.now() - 850,
      },
    ],
  });

  await page.goto("/?pt_token=test");
  const md = page.locator('[data-turn="t-task-lists"] .markdown');
  await expect(md).toBeVisible();

  const metrics = await md.evaluate((root) => {
    const outerUl = root.querySelector("ul");
    if (!outerUl) throw new Error("Missing outer <ul>");
    const directLis = Array.from(outerUl.children).filter(
      (el): el is HTMLLIElement => el.tagName === "LI",
    );
    const regularLi = directLis[0]!;
    const doneTaskLi = directLis[1]!;
    const nestedUl = doneTaskLi.querySelector("ul");
    if (!nestedUl) throw new Error("Missing nested <ul>");
    const nestedLis = Array.from(nestedUl.children).filter(
      (el): el is HTMLLIElement => el.tagName === "LI",
    );
    const checkbox = doneTaskLi.querySelector<HTMLInputElement>(
      ":scope > input.md-task-checkbox",
    );
    const strong = doneTaskLi.querySelector("strong");
    const code = doneTaskLi.querySelector("code");
    if (!checkbox || !strong || !code) {
      throw new Error("Missing checkbox, strong, or code in done task");
    }
    const cbRect = checkbox.getBoundingClientRect();
    const strongRect = strong.getBoundingClientRect();
    const codeRect = code.getBoundingClientRect();
    const nestedRect = nestedUl.getBoundingClientRect();

    return {
      regularListStyle: getComputedStyle(regularLi).listStyleType,
      doneTaskDisplay: getComputedStyle(doneTaskLi).display,
      doneTaskListStyle: getComputedStyle(doneTaskLi).listStyleType,
      nestedTaskListStyle: getComputedStyle(nestedLis[0]!).listStyleType,
      nestedRegularListStyle: getComputedStyle(nestedLis[1]!).listStyleType,
      // Nested <ul> must stack below the task line, not sit side-by-side horizontally.
      nestedBelowCheckbox: nestedRect.top >= cbRect.bottom - 2,
      // Inline <strong> and <code> must sit on the same horizontal line as the checkbox.
      strongSameLine: Math.abs(strongRect.top - cbRect.top) < 12,
      codeSameLine: Math.abs(codeRect.top - cbRect.top) < 12,
    };
  });

  expect(metrics.regularListStyle).not.toBe("none");
  expect(metrics.doneTaskDisplay).toBe("list-item");
  expect(metrics.doneTaskListStyle).toBe("none");
  expect(metrics.nestedTaskListStyle).toBe("none");
  expect(metrics.nestedRegularListStyle).not.toBe("none");
  expect(metrics.nestedBelowCheckbox).toBe(true);
  expect(metrics.strongSameLine).toBe(true);
  expect(metrics.codeSameLine).toBe(true);
});

test("failed markdown images render compact retry placeholder and recover on retry", async ({
  page,
}) => {
  const turn = {
    kind: "turn",
    turn_id: "t-img-retry",
    prompt_id: "p-img-retry",
    user_prompt: { text: "Show broken then recovered image" },
    pre_answer_prose: [],
    activity_groups: [],
    fyi_updates: [],
    queued_inputs: [],
    final_answer_markdown: "![Missing chart](assets/missing-chart.png)",
    completion: { state: "completed", duration_ms: 100 },
  };
  const unknownWire = {
    kind: "unknown_wire",
    diagnostic: {
      id: "diag-sync-1",
      stream: "sync",
      reason: "unhandled_fields",
      wire_type: "turn_started",
      unhandled_field_paths: ["payload.priority"],
      raw_json: '{"type":"turn_started","payload":{"priority":"high"}}',
    },
  };
  const lifecycleMarker = {
    kind: "lifecycle_marker",
    id: "marker-lifecycle-1",
    marker_type: "compaction",
    label: "Context compacted",
    detail: { reason: "reconnect" },
  };
  await setupAuditMock(page, {
    turns: [turn, lifecycleMarker, unknownWire],
    failFirstImageRead: true,
  });

  await page.goto("/");
  await page.locator(".session.row").first().click();

  const unknownCard = page.locator("[data-unknown-wire-card]");
  await expect(unknownCard.locator(".summary-text")).toHaveText(
    "Unhandled sync field on turn_started: payload.priority",
  );
  await unknownCard.locator("summary").click();
  const unknownPre = await unknownCard.locator("pre").textContent();
  expect(unknownPre).toContain('"priority": "high"');
  expect(unknownPre).not.toContain('\\"priority\\"');

  const markerSummary = page.locator(
    'details > summary.tool-summary:has-text("Context compacted")',
  );
  await expect(markerSummary).toBeVisible();
  await expect(markerSummary.locator("svg.disclosure")).toHaveCount(1);
  const markerListStyle = await markerSummary.evaluate(
    (el) => getComputedStyle(el).listStyleType,
  );
  expect(markerListStyle).toBe("none");

  const failedBox = page.locator('[data-md-image-state="failed"]');
  await expect(failedBox).toBeVisible({ timeout: 10_000 });
  await expect(failedBox).toContainText("Failed to load image: Missing chart");
  await expect(page.locator("img.md-img")).toHaveCount(0);

  await failedBox.locator("[data-md-image-retry]").click();
  const decodedImg = page.locator('img.md-img[data-md-image-state="decoded"]');
  await expect(decodedImg).toBeVisible({ timeout: 10_000 });
  await expect(decodedImg).toHaveAttribute("tabindex", "0");
  const cursor = await decodedImg.evaluate((el) => getComputedStyle(el).cursor);
  expect(cursor).toBe("zoom-in");
});
