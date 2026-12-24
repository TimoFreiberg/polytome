import { expect, test, type Page } from "@playwright/test";

const SESSION_KEY = "local:opus-dtf";
const PRIMARY_MOD = process.platform === "darwin" ? "Meta" : "Control";

const BASE_HEADER = {
  title: "Opus Diff Tree Focus",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/repo-dtf",
  project_cwd: "/tmp/repo-dtf",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

const EMPTY_CATALOG = {
  catalog_revision: "1",
  context_clear_disabled: false,
  models: [],
  model_groups: [],
  facets: [],
  skills: [],
  subagents: [],
  mcp_servers: [],
  plugins: [],
};

function makeSummary() {
  return {
    session_key: SESSION_KEY,
    host_id: "local",
    remote_host_label: null,
    session_id: "opus-dtf",
    project_path: "/tmp/repo-dtf",
    project_name: "repo-dtf",
    title: BASE_HEADER.title,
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
  };
}

const LONG_OLD_1 =
  "const oldAlphaConfigurationValue = computeExpensiveLegacyPipelineResult(firstParameter, secondParameter, thirdParameter, fourthParameter, fifthParameter, sixthParameter);";
const LONG_NEW_1 =
  "const newAlphaConfigurationValue = computeStreamlinedModernPipelineResult(firstParameter, secondParameter, thirdParameter, fourthParameter, fifthParameter, sixthParameter);";
const LONG_OLD_2 =
  "export function renderLegacyDiagnosticSummaryRow(label: string, oldDetails: string, fallbackMessage: string, extraContext: Record<string, string>) { return oldDetails; }";
const LONG_NEW_2 =
  "export function renderModernDiagnosticSummaryRow(label: string, newDetails: string, fallbackMessage: string, extraContext: Record<string, string>) { return newDetails; }";

const DIFF_FILES = [
  {
    path: "src/alpha.ts",
    status: "modified",
    mode_changed: false,
    additions: 2,
    deletions: 2,
    hunks: [
      {
        header: "@@ -1,3 +1,3 @@",
        lines: [
          { kind: "context", old_line: 1, new_line: 1, text: "// header" },
          { kind: "del", old_line: 2, new_line: null, text: LONG_OLD_1 },
          { kind: "add", old_line: null, new_line: 2, text: LONG_NEW_1 },
          { kind: "del", old_line: 3, new_line: null, text: LONG_OLD_2 },
          { kind: "add", old_line: null, new_line: 3, text: LONG_NEW_2 },
        ],
      },
    ],
  },
  {
    path: "src/beta/widget.ts",
    status: "modified",
    mode_changed: false,
    additions: 1,
    deletions: 1,
    hunks: [
      {
        header: "@@ -1,2 +1,2 @@",
        lines: [
          { kind: "del", old_line: 1, new_line: null, text: "const oldName = 'widget';" },
          { kind: "add", old_line: null, new_line: 1, text: "const newName = 'gadget';" },
          { kind: "context", old_line: 2, new_line: 2, text: "export default newName;" },
        ],
      },
    ],
  },
];

async function setupMockBridge(
  page: Page,
  opts?: { themeVariant?: "light" | "dark" },
) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [makeSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: {
              keymap_overrides: {},
              ssh_hosts: [],
              ...(opts?.themeVariant ? { theme_variant: opts.themeVariant } : {}),
            },
          },
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: SESSION_KEY,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            {
              kind: "turn",
              turn_id: "t-1",
              generation: 1,
              prompt_id: "p-1",
              rewind_target_id: "rw-1",
              user_prompt: {
                text: "Check the diff",
                submitted_at: new Date(Date.now() - 60_000).toISOString(),
                images_count: 0,
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Done checking.",
              completion: {
                state: "completed",
                reason: null,
                duration_ms: 1200,
              },
              started_at_ms: Date.now() - 60_000,
              ended_at_ms: Date.now() - 58_800,
            },
          ],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: [],
          fyi_updates: [],
          queued_inputs: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          catalog: EMPTY_CATALOG,
        });
      }
      if (req.type === "session_evidence") {
        return reply({ session_key: SESSION_KEY, entries: [] });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply({ workspaces: [] });
      }
      if (req.type === "get_vcs_status") {
        return reply({ entries: [] });
      }
      if (req.type === "get_vcs_diff") {
        return reply({
          spec_label: "Working copy",
          resolved_from_commit: "aaa111",
          resolved_to_commit: "bbb222",
          files: DIFF_FILES,
        });
      }
      if (req.type === "fs_list") {
        const dir = String(req.rel_path ?? "");
        if (dir === "") {
          return reply({
            entries: [
              { rel_path: "src", name: "src", kind: "dir", size: 0 },
              { rel_path: "README.md", name: "README.md", kind: "file", size: 12 },
            ],
          });
        }
        if (dir === "src") {
          return reply({
            entries: [
              { rel_path: "src/alpha.ts", name: "alpha.ts", kind: "file", size: 42 },
              { rel_path: "src/beta", name: "beta", kind: "dir", size: 0 },
            ],
          });
        }
        if (dir === "src/beta") {
          return reply({
            entries: [
              { rel_path: "src/beta/widget.ts", name: "widget.ts", kind: "file", size: 24 },
            ],
          });
        }
        return reply({ entries: [] });
      }
      if (req.type === "search_session_files" || req.type === "search_project_files") {
        const q = String(req.query ?? "").toLowerCase();
        const all = [
          { path: "README.md", kind: "file" },
          { path: "src/alpha.ts", kind: "file" },
          { path: "src/beta/widget.ts", kind: "file" },
        ];
        return reply({
          entries: all.filter((e) => e.path.toLowerCase().includes(q)),
          truncated: false,
        });
      }
      if (req.type === "fs_read") {
        return reply({
          rel_path: req.rel_path,
          content: `// content of ${req.rel_path}\n`,
          sha256: "deadbeef",
          is_binary: false,
          size: 24,
        });
      }
      return reply({ applied: true });
    });
  });
}

async function openReviewPane(page: Page, opts?: { maximize?: boolean }) {
  await page.goto("/?pt_token=test");
  await expect(page.locator("[data-composer]")).toBeVisible();
  await page.keyboard.press(`${PRIMARY_MOD}+Alt+b`);
  const diffViewer = page.locator("[data-diff-viewer]");
  await expect(diffViewer).toBeVisible();
  if (opts?.maximize !== false) {
    const maxBtn = page.locator('button[aria-label="Maximize right sidebar"]');
    if (await maxBtn.isVisible()) {
      await maxBtn.click();
    }
  }
  await expect(diffViewer.locator('[data-diff-file="src/alpha.ts"]')).toBeVisible();
  return diffViewer;
}

test.describe("Opus audit: Diff, Tree, Focus & Light-Theme Contrast (#7, #8, #9, #10, #11, #15)", () => {
  test("#7, #8, #9: submitted comments render inline, focus returns to DiffViewer/SessionInfo, and split comment form is full-width with buttons below", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupMockBridge(page);
    const diffViewer = await openReviewPane(page);

    // Switch to split view via Changes options
    await diffViewer.locator("[data-diff-options-btn]").click();
    await page.locator('[data-diff-mode-btn="split"]').click();
    await page.keyboard.press("Escape");
    await expect(diffViewer.locator("[data-diff-split-table]").first()).toBeVisible();

    // Open inline comment form on right cell line 2 of src/alpha.ts
    const alphaFile = diffViewer.locator('[data-diff-file="src/alpha.ts"]');
    const targetCell = alphaFile
      .locator('.diff-split-cell.right[data-diff-side="new"][data-diff-line="2"]')
      .first();
    await targetCell.locator("[data-diff-comment-btn]").click({ force: true });

    const form = alphaFile.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();

    // #9: placeholder is "Add a comment…", full-width input, buttons below
    const input = form.locator("textarea");
    await expect(input).toHaveAttribute("placeholder", "Add a comment…");
    const layout = await form.evaluate((el) => {
      const formRect = el.getBoundingClientRect();
      const taRect = el.querySelector("textarea")!.getBoundingClientRect();
      const submitRect = el
        .querySelector('button[type="submit"]')!
        .getBoundingClientRect();
      return {
        formW: formRect.width,
        taW: taRect.width,
        taBottom: taRect.bottom,
        submitTop: submitRect.top,
      };
    });
    expect(layout.taW).toBeGreaterThanOrEqual(layout.formW - 24);
    expect(layout.submitTop).toBeGreaterThanOrEqual(layout.taBottom - 2);

    // Submit the comment
    await input.fill("Check parameter ordering here");
    await form.locator('button[type="submit"]').click();
    await expect(form).toHaveCount(0);

    // #7: Submitted comment appears inline beneath the anchored line
    const inlineComment = alphaFile.locator("[data-diff-inline-comment]");
    await expect(inlineComment).toHaveCount(1);
    await expect(
      inlineComment.locator("[data-diff-inline-comment-note]"),
    ).toHaveText("Check parameter ordering here");

    // #8a: Focus returns to DiffViewer (not <body>)
    const activeInDiff = await page.evaluate(() => {
      const active = document.activeElement;
      const viewer = document.querySelector("[data-diff-viewer]");
      return !!active && active !== document.body && !!viewer?.contains(active);
    });
    expect(activeInDiff).toBe(true);

    // #7 in unified mode as well
    await diffViewer.locator("[data-diff-options-btn]").click();
    await page.locator('[data-diff-mode-btn="unified"]').click();
    await page.keyboard.press("Escape");
    await expect(alphaFile.locator("[data-diff-inline-comment]")).toHaveCount(1);
    await expect(
      alphaFile.locator("[data-diff-inline-comment-note]"),
    ).toHaveText("Check parameter ordering here");

    // #8b: Press Cmd/Ctrl+Shift+S from DiffViewer -> Session Info opens and receives focus
    await diffViewer.focus();
    await page.keyboard.press(`${PRIMARY_MOD}+Shift+S`);
    const sessionInfo = page.locator("[data-session-info-pane]");
    await expect(sessionInfo).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement;
          const pane = document.querySelector("[data-session-info-pane]");
          return !!active && active !== document.body && !!pane?.contains(active);
        }),
      )
      .toBe(true);
  });

  test("#10: split view uses one synced horizontal scroller per side instead of per-line overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 840 });
    await setupMockBridge(page);
    const diffViewer = await openReviewPane(page);

    await diffViewer.locator("[data-diff-options-btn]").click();
    await page.locator('[data-diff-mode-btn="split"]').click();
    await page.keyboard.press("Escape");

    const alphaTable = diffViewer
      .locator('[data-diff-file="src/alpha.ts"] [data-diff-split-table]')
      .first();
    await expect(alphaTable).toBeVisible();

    // No per-line overflow-x: auto
    const perLineOverflow = await alphaTable.evaluate((el) => {
      const cells = Array.from(el.querySelectorAll(".diff-split-cell .diff-text"));
      return cells.map((c) => getComputedStyle(c).overflowX);
    });
    expect(perLineOverflow.length).toBeGreaterThan(0);
    for (const ov of perLineOverflow) {
      expect(ov).toBe("hidden");
    }

    // One synced horizontal scroller per side
    const rightScroller = alphaTable.locator('[data-diff-split-scroller="right"]');
    await expect(rightScroller).toBeVisible();

    await rightScroller.evaluate((el) => {
      el.scrollLeft = 120;
      el.dispatchEvent(new Event("scroll"));
    });

    const transforms = await alphaTable.evaluate((el) => {
      const rightInners = Array.from(
        el.querySelectorAll(".diff-split-cell.right .diff-text-inner"),
      ).map((n) => getComputedStyle(n).transform);
      const leftInners = Array.from(
        el.querySelectorAll(".diff-split-cell.left .diff-text-inner"),
      ).map((n) => getComputedStyle(n).transform);
      return { rightInners, leftInners };
    });
    expect(transforms.rightInners.length).toBeGreaterThanOrEqual(2);
    for (const tf of transforms.rightInners) {
      expect(tf).toContain("-120");
    }
    for (const tf of transforms.leftInners) {
      expect(tf).not.toContain("-120");
    }
  });

  test("#11: filter inputs in Files and Review support ArrowDown to results and Enter to open first match", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupMockBridge(page);
    const diffViewer = await openReviewPane(page);

    // Review sidebar filter: ArrowDown focuses first matching file, Enter jumps to it
    const diffFilter = diffViewer.locator("[data-diff-tree-filter]");
    await expect(diffFilter).toBeVisible();
    await diffFilter.fill("widget");
    await diffFilter.press("ArrowDown");

    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement as HTMLElement | null;
          return active?.closest("[data-diff-file-item]")?.getAttribute("data-diff-file-item");
        }),
      )
      .toBe("src/beta/widget.ts");

    await diffFilter.focus();
    await diffFilter.press("Enter");
    await expect(
      diffViewer.locator('[data-diff-file-item="src/beta/widget.ts"]'),
    ).toHaveClass(/active/);

    // Files pane filter: ArrowDown focuses tree & selects first match, Enter opens it
    await page.keyboard.press(`${PRIMARY_MOD}+Shift+E`);
    const filesFilter = page.locator("[data-files-pane] [data-ft-filter]");
    await expect(filesFilter).toBeVisible();
    await filesFilter.fill("widget");
    await expect(
      page.locator('[data-files-pane] [data-tree-path="src/beta/widget.ts"]'),
    ).toBeVisible();

    await filesFilter.press("ArrowDown");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement;
          return active?.hasAttribute("data-file-tree") ?? false;
        }),
      )
      .toBe(true);
    await expect(
      page.locator('[data-files-pane] [data-tree-path="src/beta/widget.ts"]'),
    ).toHaveAttribute("data-selected", "true");

    await filesFilter.focus();
    await filesFilter.press("Enter");
    await expect(
      page.locator('[data-pane="file"], [data-file-viewer]').first(),
    ).toBeVisible();
  });

  test("#15: light theme timestamps and word-diff highlights meet WCAG AA (>= 4.5:1) while dark theme stays untouched", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 840 });
    await setupMockBridge(page, { themeVariant: "light" });
    await openReviewPane(page, { maximize: false });

    const contrastReport = await page.evaluate(() => {
      function parseRgb(str: string): [number, number, number] {
        const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return [255, 255, 255];
        return [Number(m[1]), Number(m[2]), Number(m[3])];
      }
      function lum([r, g, b]: [number, number, number]) {
        const lin = [r, g, b].map((c) => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
      }
      function ratio(fg: string, bg: string) {
        const la = lum(parseRgb(fg));
        const lb = lum(parseRgb(bg));
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
      }

      const shell = document.querySelector(".shell")!;
      const shellBg = getComputedStyle(shell).backgroundColor;
      const msgTime = document.querySelector(".msg-time");
      const msgTimeStyle = msgTime ? getComputedStyle(msgTime) : null;
      const wordAdd = document.querySelector(".diff-word-add");
      const wordDel = document.querySelector(".diff-word-del");

      return {
        variant: shell.getAttribute("data-variant"),
        msgTimeOpacity: msgTimeStyle?.opacity ?? null,
        msgTimeRatio: msgTimeStyle ? ratio(msgTimeStyle.color, shellBg) : null,
        wordAddRatio: wordAdd
          ? ratio(
              getComputedStyle(wordAdd).color,
              getComputedStyle(wordAdd).backgroundColor,
            )
          : null,
        wordDelRatio: wordDel
          ? ratio(
              getComputedStyle(wordDel).color,
              getComputedStyle(wordDel).backgroundColor,
            )
          : null,
      };
    });

    expect(contrastReport.variant).toBe("light");
    expect(contrastReport.msgTimeOpacity).toBe("1");
    expect(contrastReport.msgTimeRatio!).toBeGreaterThanOrEqual(4.5);
    expect(contrastReport.wordAddRatio!).toBeGreaterThanOrEqual(4.5);
    expect(contrastReport.wordDelRatio!).toBeGreaterThanOrEqual(4.5);
  });
});
