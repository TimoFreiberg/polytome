import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "DiffViewer Council B Test",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/council-b-demo",
  project_cwd: "/tmp/council-b-demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:cb",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-cb",
    project_path: "/tmp/council-b-demo",
    project_name: "council-b-demo",
    title: "DiffViewer Council B Test",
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

function makeRichDiffDoc() {
  // Build a >230-line hunk in src/virtualized.ts so virtualization is active
  // (VIRTUALIZE_ROW_THRESHOLD = 200) and a target match sits near line 225.
  const virtLines: Array<{
    kind: "context" | "add" | "del";
    old_line: number | null;
    new_line: number | null;
    text: string;
  }> = [];
  for (let i = 1; i <= 235; i += 1) {
    if (i === 5) {
      virtLines.push({
        kind: "add",
        old_line: null,
        new_line: i,
        text: "const firstTarget = 'needleAlpha';",
      });
    } else if (i === 225) {
      virtLines.push({
        kind: "add",
        old_line: null,
        new_line: i,
        text: "const deepTarget = 'NEEDLEALPHA_DEEP';",
      });
    } else {
      virtLines.push({
        kind: "context",
        old_line: i,
        new_line: i,
        text: `const filler_${i} = ${i};`,
      });
    }
  }

  return {
    spec_label: "trunk()..@",
    resolved_from_commit: "base000",
    resolved_to_commit: "head333",
    commits: [
      {
        commit_id: "c1111111",
        short_id: "c111111",
        change_id: "kmpqrstu",
        author: "Dev A",
        subject: "First commit in range",
      },
      {
        commit_id: "c2222222",
        short_id: "c222222",
        change_id: "vwxyzabc",
        author: "Dev B",
        subject: "Second commit in range",
      },
      {
        commit_id: "c3333333",
        short_id: "c333333",
        change_id: "defghijk",
        author: "Dev C",
        subject: "Third commit in range",
      },
    ],
    files: [
      {
        path: "src/whitespace_mix.ts",
        status: "modified",
        mode_changed: false,
        additions: 4,
        deletions: 3,
        hunks: [
          {
            // Hunk 0: whitespace-only hunk (indentation + trailing space)
            header: "@@ -1,3 +1,3 @@",
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "export function a() {" },
              { kind: "del", old_line: 2, new_line: null, text: "  return 1;" },
              { kind: "add", old_line: null, new_line: 2, text: "    return 1;  " },
              { kind: "context", old_line: 3, new_line: 3, text: "}" },
            ],
          },
          {
            // Hunk 1: mixed hunk (1 whitespace-only change on L21 + 1 real change on L22)
            header: "@@ -20,4 +20,5 @@",
            lines: [
              { kind: "context", old_line: 20, new_line: 20, text: "export function b() {" },
              { kind: "del", old_line: 21, new_line: null, text: "  const indentOnly = 42;" },
              { kind: "add", old_line: null, new_line: 21, text: "    const indentOnly = 42;" },
              { kind: "del", old_line: 22, new_line: null, text: "  return indentOnly;" },
              { kind: "add", old_line: null, new_line: 22, text: "  return indentOnly + 1;" },
              { kind: "add", old_line: null, new_line: 23, text: "  // needleAlpha in mixed hunk" },
              { kind: "context", old_line: 23, new_line: 24, text: "}" },
            ],
          },
        ],
      },
      {
        path: "src/ws_only_file.ts",
        status: "modified",
        mode_changed: false,
        additions: 1,
        deletions: 1,
        hunks: [
          {
            header: "@@ -1,3 +1,3 @@",
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "const x = 1;" },
              { kind: "del", old_line: 2, new_line: null, text: "const y =  2;" },
              { kind: "add", old_line: null, new_line: 2, text: "const y = 2;" },
              { kind: "context", old_line: 3, new_line: 3, text: "const z = 3;" },
            ],
          },
        ],
      },
      {
        path: "src/virtualized.ts",
        status: "modified",
        mode_changed: false,
        additions: 2,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,233 +1,235 @@",
            lines: virtLines,
          },
        ],
      },
    ],
  };
}

async function setupMock(
  page: Page,
  getDiffDoc: (spec?: Record<string, unknown>) => Record<string, unknown>,
) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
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
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:cb",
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
        data = { session_key: "local:cb", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_vcs_diff") {
        data = getDiffDoc(req.spec);
      } else if (req.type === "list_vcs_workspaces") {
        data = { workspaces: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");
  await expect(page.locator("[data-composer]")).toBeVisible();
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="review"]').dblclick();
  const diffPane = page.locator('[data-pane="jj"]');
  await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
    timeout: 15_000,
  });
  return diffPane;
}

test.describe("Track B: DiffViewer content search, Changes options + ignoreWhitespace, resizer & commit tabs", () => {
  test("pane-scoped Cmd+F & pt-pane-find search reveals collapsed files and virtualized hunks", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const diffPane = await setupMock(page, () => makeRichDiffDoc());
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await page.locator("[data-right-sidebar-zoom]").click();

    // Collapse src/virtualized.ts so matches inside it must auto-expand the file AND scroll virtualized rows.
    const virtSection = diffPane.locator('[data-diff-file="src/virtualized.ts"]');
    await virtSection.locator('[data-diff-file-toggle="src/virtualized.ts"]').click();
    await expect(virtSection).toHaveAttribute("data-collapsed", "true");

    // Focus inside DiffViewer and press Cmd+F.
    await diffViewer.focus();
    await page.keyboard.press("Meta+f");

    const findBar = diffPane.locator("[data-diff-find-bar]");
    const findInput = diffPane.locator("[data-diff-find-input]");
    const findCount = diffPane.locator("[data-diff-find-count]");
    await expect(findBar).toBeVisible();
    await expect(findInput).toBeFocused();

    // Unmatched query displays 0 / 0 and unmatched state.
    await findInput.fill("noSuchTokenAnywhere");
    await expect(findCount).toHaveText("0 / 0");
    await expect(findCount).toHaveAttribute("data-find-unmatched", "true");

    // Case-insensitive search finds 3 matches:
    // 1) src/whitespace_mix.ts (needleAlpha)
    // 2) src/virtualized.ts line 5 (needleAlpha) [collapsed file]
    // 3) src/virtualized.ts line 225 (NEEDLEALPHA_DEEP) [virtualized hunk]
    await findInput.fill("needleAlpha");
    await expect(findCount).toHaveText("1 / 3");
    await expect(diffPane.locator('[data-diff-find-current="true"]')).toHaveCount(1);

    // Step with Enter -> reveals match 2 inside collapsed src/virtualized.ts!
    await page.keyboard.press("Enter");
    await expect(findCount).toHaveText("2 / 3");
    await expect(virtSection).toHaveAttribute("data-collapsed", "false");
    await expect(virtSection.locator('[data-diff-find-current="true"]')).toBeVisible();

    // Step with Meta+g -> scrolls virtualized hunk to line 225 and highlights NEEDLEALPHA_DEEP!
    await page.keyboard.press("Meta+g");
    await expect(findCount).toHaveText("3 / 3");
    await expect(
      virtSection.locator('[data-diff-find-current="true"]'),
    ).toContainText("NEEDLEALPHA", { timeout: 5_000 });

    // Step backwards with Shift+Meta+g -> back to 2 / 3.
    await page.keyboard.press("Shift+Meta+g");
    await expect(findCount).toHaveText("2 / 3");

    // Toggle case sensitivity (Aa) -> only 2 exact-case matches remain (line 225 is uppercase).
    await diffPane.locator("[data-diff-find-case]").click();
    await expect(diffPane.locator("[data-diff-find-case]")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(findCount).toHaveText("1 / 2");

    // Filename filter in sidebar remains completely separate from content search.
    const treeFilter = diffPane.locator("[data-diff-tree-filter]");
    await treeFilter.fill("virtualized");
    await expect(diffPane.locator("[data-diff-file-item]")).toHaveCount(1);
    await expect(findCount).toHaveText("1 / 2");
    await treeFilter.fill("");

    // Escape dismisses the find bar.
    await findInput.focus();
    await page.keyboard.press("Escape");
    await expect(findBar).toHaveCount(0);

    // Custom event `pt-pane-find` also opens the diff find bar with optional query.
    await diffViewer.focus();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", { detail: { query: "indentOnly" } }),
      );
    });
    await expect(findBar).toBeVisible();
    await expect(findInput).toHaveValue("indentOnly");
    await expect(findCount).toHaveText("1 / 4");
  });

  test("Changes options popover de-clutters toolbar and ignoreWhitespace preserves source line numbers for commenting", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const diffPane = await setupMock(page, () => makeRichDiffDoc());
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await page.locator("[data-right-sidebar-zoom]").click();
    const toolbar = diffPane.locator("[data-diff-toolbar]");

    // Toolbar keeps sidebar toggle, hunk nav, and Changes options visible without <kbd> clutter.
    await expect(toolbar.locator("[data-diff-sidebar-toggle]")).toBeVisible();
    await expect(toolbar.locator("[data-diff-prev-hunk]")).toBeVisible();
    await expect(toolbar.locator("[data-diff-next-hunk]")).toBeVisible();
    await expect(toolbar.locator("[data-diff-options-btn]")).toBeVisible();
    await expect(toolbar.locator("kbd")).toHaveCount(0);
    // Moved controls are hidden until Changes options popover is opened.
    await expect(page.locator("[data-diff-options-menu]")).toHaveCount(0);
    await expect(toolbar.locator("[data-diff-mode-toggle]")).toHaveCount(0);

    // Initially 4 hunks total (2 in whitespace_mix, 1 in ws_only_file, 1 in virtualized).
    await expect(toolbar.locator("[data-diff-hunk-counter]")).toHaveText("4 hunks");

    // Open Changes options popover and toggle options.
    await toolbar.locator("[data-diff-options-btn]").click();
    const menu = page.locator("[data-diff-options-menu]");
    await expect(menu).toBeVisible();

    const widths = await menu.locator("[data-diff-mode-btn]").evaluateAll(
      (buttons) => buttons.map((button) => button.getBoundingClientRect().width),
    );
    expect(widths).toHaveLength(3);
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1);
    await menu.locator('[data-diff-mode-btn="unified"]').click();
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");

    await menu.locator("[data-diff-wrap-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-wrap", "true");
    await menu.locator("[data-diff-wrap-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-wrap", "false");

    await menu.locator("[data-diff-word-diff-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-word-diffs", "false");
    await menu.locator("[data-diff-word-diff-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-word-diffs", "true");

    // Show whitespace (character visualization) is distinct from Ignore whitespace.
    await menu.locator("[data-diff-whitespace-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-whitespace", "true");
    await expect(diffPane.locator(".diff-ws").first()).toBeVisible();
    await menu.locator("[data-diff-whitespace-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-whitespace", "false");

    // Enable read-only Ignore whitespace.
    await menu.locator("[data-diff-ignore-whitespace-toggle]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-ignore-whitespace", "true");

    // Close menu via Escape.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Hunk count drops from 4 to 2 (hunk 0 of whitespace_mix and hunk 0 of ws_only_file are hidden).
    await expect(toolbar.locator("[data-diff-hunk-counter]")).toHaveText("2 hunks");

    const wsOnlyFile = diffPane.locator('[data-diff-file="src/ws_only_file.ts"]');
    await expect(
      wsOnlyFile.locator('[data-diff-ws-hidden-notice="src/ws_only_file.ts"]'),
    ).toContainText("Whitespace-only changes hidden");
    await expect(wsOnlyFile.locator("[data-diff-hunk-id]")).toHaveCount(0);

    const mixFile = diffPane.locator('[data-diff-file="src/whitespace_mix.ts"]');
    await expect(
      mixFile.locator('[data-diff-ws-hidden-notice="src/whitespace_mix.ts"]'),
    ).toContainText("1 whitespace-only hunk hidden");
    await expect(mixFile.locator("[data-diff-hunk-id]")).toHaveCount(1);

    // In the mixed hunk, line 21 (indent-only change) is rendered as unchanged context (.ctx)
    // WITH original old_line=21 and new_line=21 preserved!
    const line21 = mixFile.locator('.diff-line.ctx[data-diff-line="21"]');
    await expect(line21).toBeVisible();
    await expect(line21.locator("[data-diff-old-line]")).toHaveText("21");
    await expect(line21.locator("[data-diff-new-line]")).toHaveText("21");

    // Real added line 22 still renders as .add with new_line=22, and commenting works with intact line numbers.
    const line22 = mixFile.locator('.diff-line.add[data-diff-line="22"]');
    await expect(line22).toBeVisible();
    await line22.locator("[data-diff-comment-btn]").click({ force: true });
    const commentForm = diffPane.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Check line 22 under ignore-whitespace");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // Commenting on the whitespace-collapsed line 21 also succeeds and is NOT stale!
    await line21.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Comment on whitespace-collapsed L21");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const reviewTray = diffPane.locator("[data-diff-review-tray]");
    await expect(reviewTray).toBeVisible();
    await expect(reviewTray.locator("[data-review-tray-item]")).toHaveCount(2);
    await expect(reviewTray.locator('[data-review-tray-stale="true"]')).toHaveCount(0);
    await expect(reviewTray).toContainText("new L22");
    await expect(reviewTray).toContainText("new L21");

    // Collapse all from Changes options menu collapses all files and closes the menu.
    await toolbar.locator("[data-diff-options-btn]").click();
    await page.locator("[data-diff-collapse-all]").click();
    await expect(page.locator("[data-diff-options-menu]")).toHaveCount(0);
    await expect(mixFile).toHaveAttribute("data-collapsed", "true");
  });

  test("file-tree resizer keyboard/double-click reset and commit tabs roving-tabindex navigation", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const fullDoc = makeRichDiffDoc();
    const diffPane = await setupMock(page, (spec) => {
      if (spec?.kind === "revision" && typeof spec.rev === "string") {
        return {
          ...fullDoc,
          spec_label: spec.rev,
        };
      }
      return fullDoc;
    });
    const diffViewer = diffPane.locator("[data-diff-viewer]");

    // Maximize right sidebar so file-tree sidebar is side-by-side (non-stacked) with its resizer visible.
    await page.locator("[data-right-sidebar-zoom]").click();

    const resizer = diffPane.locator("[data-diff-sidebar-resizer]");
    await expect(resizer).toBeVisible();
    await expect(resizer).toHaveAttribute("tabindex", "0");
    await expect(resizer).toHaveAttribute("aria-valuenow", "224");

    await resizer.focus();
    await page.keyboard.press("ArrowRight");
    await expect(resizer).toHaveAttribute("aria-valuenow", "244");
    await page.keyboard.press("ArrowLeft");
    await expect(resizer).toHaveAttribute("aria-valuenow", "224");
    await page.keyboard.press("End");
    await expect(resizer).toHaveAttribute("aria-valuenow", "420");
    await page.keyboard.press("Home");
    await expect(resizer).toHaveAttribute("aria-valuenow", "160");

    // Double-click resets width back to default 224.
    await resizer.dblclick();
    await expect(resizer).toHaveAttribute("aria-valuenow", "224");
    await expect
      .poll(() =>
        diffViewer.evaluate((el) =>
          getComputedStyle(el).getPropertyValue("--diff-sidebar-width").trim(),
        ),
      )
      .toBe("224px");

    // Commit tabs roving-tabindex & arrow-key navigation.
    const commitTabs = diffPane.locator("[data-diff-commit-tabs]");
    await expect(commitTabs).toBeVisible();
    const allTab = commitTabs.locator('[data-diff-commit-tab="all"]');
    const c1Tab = commitTabs.locator('[data-diff-commit-tab="c1111111"]');
    const c2Tab = commitTabs.locator('[data-diff-commit-tab="c2222222"]');
    const c3Tab = commitTabs.locator('[data-diff-commit-tab="c3333333"]');

    await expect(allTab).toHaveAttribute("tabindex", "0");
    await expect(c1Tab).toHaveAttribute("tabindex", "-1");
    await expect(c2Tab).toHaveAttribute("tabindex", "-1");
    await expect(c3Tab).toHaveAttribute("tabindex", "-1");

    await allTab.focus();
    await page.keyboard.press("ArrowRight");
    await expect(c1Tab).toHaveAttribute("aria-selected", "true");
    await expect(c1Tab).toHaveAttribute("tabindex", "0");
    await expect(allTab).toHaveAttribute("tabindex", "-1");
    await expect(c1Tab).toBeFocused();

    await page.keyboard.press("End");
    await expect(c3Tab).toHaveAttribute("aria-selected", "true");
    await expect(c3Tab).toHaveAttribute("tabindex", "0");
    await expect(c3Tab).toBeFocused();

    await page.keyboard.press("ArrowLeft");
    await expect(c2Tab).toHaveAttribute("aria-selected", "true");
    await expect(c2Tab).toHaveAttribute("tabindex", "0");
    await expect(c2Tab).toBeFocused();

    await page.keyboard.press("Home");
    await expect(allTab).toHaveAttribute("aria-selected", "true");
    await expect(allTab).toHaveAttribute("tabindex", "0");
    await expect(allTab).toBeFocused();
  });
});
