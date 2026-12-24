import { expect, test, type Page } from "@playwright/test";

const SESSION = {
  session_key: "local:sess-diff-audit",
  session_id: "sess-diff-audit",
  host_id: "local",
  title: "Diff Audit UX Session",
  project_name: "repo-audit",
  project_path: "/tmp/repo-audit",
  activity: {},
  archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  warm_cache: { state: "unknown_or_cold" },
  lifecycle: "live",
};

type MockFileSpec = {
  path: string;
  addedText: string;
  hunks?: Array<{
    header: string;
    lines: Array<{
      kind: "context" | "add" | "del";
      old_line: number | null;
      new_line: number | null;
      text: string;
    }>;
  }>;
};

function makeDiffFile(spec: MockFileSpec) {
  return {
    path: spec.path,
    status: "modified" as const,
    mode_changed: false,
    additions: 1,
    deletions: 0,
    hunks: spec.hunks ?? [
      {
        header: "@@ -1,1 +1,2 @@",
        lines: [
          { kind: "context" as const, old_line: 1, new_line: 1, text: `// ${spec.path}` },
          { kind: "add" as const, old_line: null, new_line: 2, text: spec.addedText },
        ],
      },
    ],
  };
}

async function setupDiffAuditBridge(
  page: Page,
  getDiffForReq: (req: {
    spec: { kind: string; rev?: string; from?: string; to?: string };
    callCount: number;
  }) => unknown,
) {
  let diffCalls = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      if (parsed.stream_sub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [SESSION],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          header: {
            title: SESSION.title,
            starred: false,
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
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
        });
      }
      if (req.type === "list_vcs_workspaces") {
        return reply({ workspaces: [] });
      }
      if (req.type === "get_vcs_status") {
        return reply({ entries: [] });
      }
      if (req.type === "get_vcs_diff") {
        diffCalls += 1;
        return reply(getDiffForReq({ spec: req.spec, callCount: diffCalls }));
      }
      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }
      return reply({ applied: true });
    });
  });
}

async function openDiffPane(page: Page) {
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-right-sidebar] [data-rs-action="review"]').click();
  const diffPane = page.locator('[data-pane="jj"]');
  await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible();
  return diffPane;
}

test.describe("Astra DiffViewer UX Audit (#2, #4, #5, #6, #7, #8)", () => {
  test("#2: preserves review progress across commit tab switches and invalidates only changed files on refresh", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    let alphaText = "const alpha = 1;";
    let betaText = "const beta = 1;";

    const commits = [
      {
        commit_id: "commit-111",
        change_id: "chg111",
        summary: "First commit",
        author: "Timo",
        timestamp: "2026-12-24T10:00:00Z",
      },
      {
        commit_id: "commit-222",
        change_id: "chg222",
        summary: "Second commit",
        author: "Timo",
        timestamp: "2026-12-24T10:05:00Z",
      },
    ];

    await setupDiffAuditBridge(page, ({ spec }) => {
      if (spec.kind === "revision" && spec.rev === "commit-111") {
        return {
          spec_label: "commit-111",
          resolved_from_commit: "base000",
          resolved_to_commit: "commit-111",
          files: [
            makeDiffFile({ path: "src/c1.ts", addedText: "const c1 = 1;" }),
          ],
        };
      }
      if (spec.kind === "revision" && spec.rev === "commit-222") {
        return {
          spec_label: "commit-222",
          resolved_from_commit: "commit-111",
          resolved_to_commit: "commit-222",
          files: [
            makeDiffFile({ path: "src/c2.ts", addedText: "const c2 = 2;" }),
          ],
        };
      }
      return {
        spec_label: "@",
        resolved_from_commit: "base000",
        resolved_to_commit: "commit-222",
        commits,
        files: [
          makeDiffFile({ path: "src/alpha.ts", addedText: alphaText }),
          makeDiffFile({ path: "src/beta.ts", addedText: betaText }),
        ],
      };
    });

    const diffPane = await openDiffPane(page);
    await expect(diffPane.locator('[data-diff-commit-tab="commit-111"]')).toBeVisible();

    // Mark both src/alpha.ts and src/beta.ts as viewed on the range tab.
    await diffPane.locator('[data-diff-viewed-checkbox="src/alpha.ts"]').check();
    await diffPane.locator('[data-diff-viewed-checkbox="src/beta.ts"]').check();
    await expect(diffPane.locator("[data-diff-viewed-progress]")).toContainText("2/2 viewed");

    // Switch to commit-111 tab and mark src/c1.ts viewed.
    await diffPane.locator('[data-diff-commit-tab="commit-111"]').click();
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/c1.ts"]')).toBeVisible();
    await diffPane.locator('[data-diff-viewed-checkbox="src/c1.ts"]').check();
    await expect(diffPane.locator("[data-diff-viewed-progress]")).toContainText("1/1 viewed");

    // Switch to commit-222 tab (fresh, unviewed).
    await diffPane.locator('[data-diff-commit-tab="commit-222"]').click();
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/c2.ts"]')).not.toBeChecked();

    // Switch back to commit-111: src/c1.ts should still be viewed!
    await diffPane.locator('[data-diff-commit-tab="commit-111"]').click();
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/c1.ts"]')).toBeChecked();

    // Switch back to All changes: both src/alpha.ts and src/beta.ts should still be viewed!
    await diffPane.locator('[data-diff-commit-tab="all"]').click();
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/alpha.ts"]')).toBeChecked();
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/beta.ts"]')).toBeChecked();

    // Now mutate ONLY src/beta.ts and refresh the comparison via Compare submit.
    betaText = "const beta = 999;";
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();

    // src/alpha.ts stays viewed; src/beta.ts is invalidated and uncollapsed!
    await expect(diffPane.locator("[data-diff-viewed-progress]")).toContainText("1/2 viewed");
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/alpha.ts"]')).toBeChecked();
    await expect(diffPane.locator('[data-diff-viewed-checkbox="src/beta.ts"]')).not.toBeChecked();
  });

  test("#4 & #5: roving keyboard tree navigation and temporary ancestor expansion on filter + Escape/Clear", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    await setupDiffAuditBridge(page, () => ({
      spec_label: "@",
      files: [
        makeDiffFile({ path: "src/nested/deep.ts", addedText: "const deep = 1;" }),
        makeDiffFile({ path: "src/sibling.ts", addedText: "const sib = 2;" }),
        makeDiffFile({ path: "src/extra-1.ts", addedText: "const e1 = 1;" }),
        makeDiffFile({ path: "src/extra-2.ts", addedText: "const e2 = 2;" }),
        makeDiffFile({ path: "src/extra-3.ts", addedText: "const e3 = 3;" }),
        makeDiffFile({ path: "README.md", addedText: "hello" }),
      ],
    }));

    const diffPane = await openDiffPane(page);
    const fileList = diffPane.locator("[data-diff-file-list]");
    await expect(fileList).toHaveAttribute("role", "tree");

    // Strictly single Tab stop inside the changed-files tree.
    const tabbableCount = await fileList.evaluate(
      (el) => el.querySelectorAll('button[tabindex="0"]').length,
    );
    expect(tabbableCount).toBe(1);

    // Focus the roving item (src dir) and test ArrowLeft/ArrowRight/ArrowDown/End/Home/Enter.
    const srcDirBtn = fileList.locator('[data-diff-tree-dir="src"] > button');
    await srcDirBtn.focus();
    await expect(srcDirBtn).toHaveAttribute("aria-expanded", "true");

    // ArrowLeft collapses src dir.
    await page.keyboard.press("ArrowLeft");
    await expect(srcDirBtn).toHaveAttribute("aria-expanded", "false");
    await expect(fileList.locator('[data-diff-file-item="src/nested/deep.ts"]')).toHaveCount(0);

    // #5: Filtering while src is collapsed temporarily expands matching ancestors!
    const filterInput = diffPane.locator("[data-diff-tree-filter]");
    await filterInput.fill("deep");
    await expect(fileList.locator('[data-diff-file-item="src/nested/deep.ts"]')).toBeVisible();
    await expect(diffPane.locator("[data-diff-tree-filter-clear]")).toBeVisible();

    // Pressing Escape clears the filter and restores the pre-filter collapsed dir!
    await filterInput.focus();
    await page.keyboard.press("Escape");
    await expect(filterInput).toHaveValue("");
    await expect(srcDirBtn).toHaveAttribute("aria-expanded", "false");
    await expect(fileList.locator('[data-diff-file-item="src/nested/deep.ts"]')).toHaveCount(0);

    // Clear button also works and restores focus to filter input.
    await filterInput.fill("deep");
    await expect(fileList.locator('[data-diff-file-item="src/nested/deep.ts"]')).toBeVisible();
    await diffPane.locator("[data-diff-tree-filter-clear]").click();
    await expect(filterInput).toHaveValue("");
    await expect(filterInput).toBeFocused();
    await expect(srcDirBtn).toHaveAttribute("aria-expanded", "false");

    // #4 continued: ArrowRight expands src dir, second ArrowRight enters first child (src/nested).
    await srcDirBtn.focus();
    await page.keyboard.press("ArrowRight");
    await expect(srcDirBtn).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowRight");
    await expect(fileList.locator('[data-diff-tree-dir="src/nested"] > button')).toBeFocused();

    // End jumps to README.md; Home jumps back to src.
    await page.keyboard.press("End");
    await expect(fileList.locator('[data-diff-file-item="README.md"] button')).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(fileList.locator('[data-diff-file-item="README.md"]')).toHaveClass(/active/);
    await page.keyboard.press("Home");
    await expect(srcDirBtn).toBeFocused();
  });

  test("#6: active-file navigation reveals collapsed ancestors and scrolls file list without stealing focus", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 640 });

    const manyFiles = Array.from({ length: 28 }, (_, i) => {
      const idx = String(i + 1).padStart(2, "0");
      return makeDiffFile({
        path: i === 27 ? `zzz/deep/file-${idx}.ts` : `pkg/file-${idx}.ts`,
        addedText: `export const v${idx} = ${i};`,
      });
    });

    await setupDiffAuditBridge(page, () => ({
      spec_label: "@",
      files: manyFiles,
    }));

    const diffPane = await openDiffPane(page);
    const fileList = diffPane.locator("[data-diff-file-list]");

    // Collapse zzz/deep directory first.
    const zzzDirBtn = fileList.locator('[data-diff-tree-dir="zzz/deep"] > button');
    await zzzDirBtn.click();
    await expect(zzzDirBtn).toHaveAttribute("aria-expanded", "false");

    // Scroll file list to top and focus the diff viewer root.
    await fileList.evaluate((el) => {
      el.scrollTop = 0;
    });
    const viewer = diffPane.locator("[data-diff-viewer]");
    await viewer.focus();

    // Press `[` (previous file from none -> wraps to last file `zzz/deep/file-28.ts`).
    await page.keyboard.press("[");

    // Ancestor dir is revealed, active item is visible inside fileList bounds, and focus stays on viewer!
    await expect(zzzDirBtn).toHaveAttribute("aria-expanded", "true");
    const lastRow = fileList.locator('[data-diff-file-item="zzz/deep/file-28.ts"]');
    await expect(lastRow).toBeVisible();
    await expect(lastRow).toHaveClass(/active/);
    await expect(viewer).toBeFocused();

    await expect
      .poll(async () => {
        return fileList.evaluate((list) => {
          const row = list.querySelector<HTMLElement>(
            '[data-diff-file-item="zzz/deep/file-28.ts"]',
          );
          if (!row) return false;
          const lr = list.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          return rr.top >= lr.top - 1 && rr.bottom <= lr.bottom + 1;
        });
      })
      .toBe(true);
  });

  test("#7: per-line + buttons are removed from Tab order while pointer click and `c` keyboard commenting work", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    await setupDiffAuditBridge(page, () => ({
      spec_label: "@",
      files: [
        makeDiffFile({ path: "src/app.ts", addedText: "const addedLine = 42;" }),
      ],
    }));

    const diffPane = await openDiffPane(page);
    const commentBtns = diffPane.locator("[data-diff-comment-btn]");
    await expect(commentBtns.first()).toBeAttached();

    // Every per-line + button must have tabindex="-1" so it doesn't add a Tab stop.
    const nonNegativeTabIndexCount = await diffPane.evaluate(
      (el) =>
        Array.from(el.querySelectorAll<HTMLElement>("[data-diff-comment-btn]")).filter(
          (b) => b.tabIndex >= 0,
        ).length,
    );
    expect(nonNegativeTabIndexCount).toBe(0);

    // Focus diff viewer, navigate to first hunk with `j`, and press `c` to open comment form.
    const viewer = diffPane.locator("[data-diff-viewer]");
    await viewer.focus();
    await page.keyboard.press("j");
    await page.keyboard.press("c");

    const commentForm = diffPane.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await expect(commentForm.locator("[data-diff-comment-input]")).toBeFocused();

    // Cancel keyboard comment, then verify pointer + click still opens comment form.
    await commentForm.locator("button", { hasText: "Cancel" }).click();
    await expect(commentForm).toHaveCount(0);

    await diffPane.locator(".diff-line.add [data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
  });

  test("#8: Changes options menu scrolls focused item into view and restores focus on Tab and Escape", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 900, height: 320 });

    await setupDiffAuditBridge(page, () => ({
      spec_label: "@",
      files: [
        makeDiffFile({ path: "src/app.ts", addedText: "const y = 2;" }),
      ],
    }));

    const diffPane = await openDiffPane(page);
    const optionsBtn = diffPane.locator("[data-diff-options-btn]");
    await optionsBtn.click();

    const menu = page.locator("[data-diff-options-menu]");
    await expect(menu).toBeVisible();

    // Constrain menu height if needed so scrolling is required to reach the last item.
    await menu.evaluate((el) => {
      el.style.maxHeight = "120px";
      el.scrollTop = 0;
    });

    await optionsBtn.focus();
    await page.keyboard.press("ArrowDown");
    await expect(menu.locator('[data-diff-mode-btn="auto"]')).toBeFocused();

    // Jump to last item (`Collapse all`) with End and verify it scrolled into view inside the menu.
    await page.keyboard.press("End");
    const collapseAllBtn = menu.locator("[data-diff-collapse-all]");
    await expect(collapseAllBtn).toBeFocused();

    const inView = await menu.evaluate((m) => {
      const target = m.querySelector<HTMLElement>("[data-diff-collapse-all]");
      if (!target) return false;
      const mr = m.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      return m.scrollTop > 0 && tr.top >= mr.top - 1 && tr.bottom <= mr.bottom + 1;
    });
    expect(inView).toBe(true);

    // Pressing Tab closes the menu and restores focus to the Changes options button.
    await page.keyboard.press("Tab");
    await expect(menu).toHaveCount(0);
    await expect(optionsBtn).toBeFocused();

    // Reopen and verify Escape also closes and restores focus to the trigger button.
    await optionsBtn.click();
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(optionsBtn).toBeFocused();
  });
});
