import { expect, test, type Page } from "@playwright/test";

const SESSION = {
  session_key: "local:sess-r82",
  session_id: "sess-r82",
  host_id: "local",
  title: "R82 Diff Cache & Terminal Focus",
  project_name: "repo-r82",
  project_path: "/tmp/repo-r82",
  activity: {},
  archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  warm_cache: { state: "unknown_or_cold" },
  lifecycle: "live",
};

function makeHunk(header: string, lines: Array<{ kind: "context" | "add" | "del"; old_line: number | null; new_line: number | null; text: string }>) {
  return { header, lines };
}

function makeTextFile(path: string, startLine: number, addedText: string, extraHunks: ReturnType<typeof makeHunk>[] = []) {
  return {
    path,
    status: "modified" as const,
    mode_changed: false,
    additions: 1 + extraHunks.length,
    deletions: 0,
    hunks: [
      makeHunk(`@@ -${startLine},2 +${startLine},3 @@`, [
        { kind: "context", old_line: startLine, new_line: startLine, text: `// ${path} line ${startLine}` },
        { kind: "add", old_line: null, new_line: startLine + 1, text: addedText },
        { kind: "context", old_line: startLine + 1, new_line: startLine + 2, text: `// ${path} line ${startLine + 2}` },
      ]),
      ...extraHunks,
    ],
  };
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

function baseMockReply(req: { type: string; session_key?: string; rel_path?: string }) {
  if (req.type === "get_bootstrap") {
    return {
      sessions: [SESSION],
      archived_recent: [],
      slash_commands: [],
      hosts: [],
    };
  }
  if (req.type === "subscribe_session") {
    return {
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
      attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
      queued_inputs: [],
      fyi_updates: [],
    };
  }
  if (req.type === "list_vcs_workspaces") return { workspaces: [] };
  if (req.type === "get_vcs_status") return { entries: [] };
  if (req.type === "fs_list") return { entries: [] };
  if (req.type === "fs_read") {
    return {
      path: req.rel_path ?? "README.md",
      content: "# R82\n",
      mtime_ms: 1,
      truncated: false,
      binary: false,
    };
  }
  if (req.type === "get_store" || req.type === "get_store_namespace") {
    return { entries: {}, value: null };
  }
  return { applied: true };
}

test.describe("Astra R82: Diff cache invalidation & terminal tab-close focus", () => {
  test("1. Refreshing during in-flight diff context expansion does not permanently disable expansion", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    const pendingLinesRpc: { release: (() => void) | null } = { release: null };
    let fileLinesCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { req, id } = parsed;
        if (!req || typeof req.type !== "string") return;

        const reply = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_vcs_diff") {
          return reply({
            spec_label: "@",
            resolved_from_commit: "base-1",
            resolved_to_commit: "head-1",
            files: [makeTextFile("src/alpha.ts", 10, "const added = 1;")],
          });
        }
        if (req.type === "get_vcs_file_lines") {
          fileLinesCalls += 1;
          const lines: string[] = [];
          for (let ln = req.start_line; ln <= req.end_line; ln += 1) {
            lines.push(`// fetched line ${ln} (call ${fileLinesCalls})`);
          }
          if (fileLinesCalls === 1) {
            // Hold the first expansion RPC in flight until after refresh!
            pendingLinesRpc.release = () =>
              reply({
                path: req.path,
                start_line: req.start_line,
                end_line: req.end_line,
                lines,
                total_lines: 30,
                truncated: false,
                has_more: false,
              });
            return;
          }
          return reply({
            path: req.path,
            start_line: req.start_line,
            end_line: req.end_line,
            lines,
            total_lines: 30,
            truncated: false,
            has_more: false,
          });
        }
        return reply(baseMockReply(req));
      });
    });

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    const expandBtn = alphaFile
      .locator('[data-diff-expand-all="src/alpha.ts:0"], [data-diff-expand="src/alpha.ts:0"]')
      .first();
    await expect(expandBtn).toBeVisible();

    // Start expansion (RPC #1 stays in flight).
    await expandBtn.click();
    await expect.poll(() => fileLinesCalls).toBe(1);
    await expect(expandBtn).toContainText("Loading context");

    // Refresh while RPC #1 is still in flight.
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();

    // After refresh completes, expander must NOT be stuck in loading state.
    await expect(expandBtn).not.toContainText("Loading context");

    // Resolve stale RPC #1 now (should be dropped by stale-response guard).
    pendingLinesRpc.release?.();

    // Clicking expand again must trigger RPC #2 and render the expanded lines.
    await expandBtn.click();
    await expect.poll(() => fileLinesCalls).toBe(2);
    const expandedBlock = alphaFile.locator(
      '[data-diff-expanded-context="src/alpha.ts:0"]',
    );
    await expect(expandedBlock).toBeVisible();
    await expect(expandedBlock).toContainText("// fetched line 5 (call 2)");
  });

  test("2. Cached expanded context is invalidated when VCS snapshot identity changes and refetches fresh lines", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    let operationId = "op-1";
    let contextVersion = "v1";

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { req, id } = parsed;
        if (!req || typeof req.type !== "string") return;

        const reply = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_vcs_diff") {
          return reply({
            spec_label: "@",
            resolved_from_commit: "base-1",
            resolved_to_commit: "head-1",
            operation_id: operationId,
            files: [makeTextFile("src/alpha.ts", 10, "const added = 1;")],
          });
        }
        if (req.type === "get_vcs_file_lines") {
          const lines: string[] = [];
          for (let ln = req.start_line; ln <= req.end_line; ln += 1) {
            lines.push(`// ${contextVersion} line ${ln}`);
          }
          return reply({
            path: req.path,
            start_line: req.start_line,
            end_line: req.end_line,
            lines,
            total_lines: 30,
            truncated: false,
            has_more: false,
          });
        }
        return reply(baseMockReply(req));
      });
    });

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    const expandBtn = alphaFile
      .locator('[data-diff-expand-all="src/alpha.ts:0"], [data-diff-expand="src/alpha.ts:0"]')
      .first();
    await expandBtn.click();

    const expandedBlock = alphaFile.locator(
      '[data-diff-expanded-context="src/alpha.ts:0"]',
    );
    await expect(expandedBlock).toContainText("// v1 line 5");

    // Simulate working-copy edit outside the diff hunk: hunks stay identical,
    // but operation_id advances and source lines outside the hunk change.
    operationId = "op-2";
    contextVersion = "v2";
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();

    // Obsolete v1 expanded context must be cleared, and expander reappears.
    await expect(expandedBlock).toHaveCount(0);
    await expect(expandBtn).toBeVisible();

    // Expanding again refetches fresh v2 source lines.
    await expandBtn.click();
    await expect(expandedBlock).toContainText("// v2 line 5");
  });

  test("3. Binary and truncated files invalidate viewed state when snapshot changes while unchanged text files stay viewed", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    let resolvedTo = "snap-1";

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { req, id } = parsed;
        if (!req || typeof req.type !== "string") return;

        const reply = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_vcs_diff") {
          return reply({
            spec_label: "@",
            resolved_from_commit: "base-1",
            resolved_to_commit: resolvedTo,
            files: [
              {
                path: "assets/logo.png",
                status: "modified",
                mode_changed: false,
                is_binary: true,
                additions: 0,
                deletions: 0,
                hunks: [],
              },
              {
                path: "src/huge.ts",
                status: "modified",
                mode_changed: false,
                truncated_reason: "Diff exceeds 256 KiB",
                additions: 1,
                deletions: 0,
                hunks: [
                  makeHunk("@@ -1,1 +1,2 @@", [
                    { kind: "context", old_line: 1, new_line: 1, text: "a" },
                    { kind: "add", old_line: null, new_line: 2, text: "b" },
                  ]),
                ],
              },
              makeTextFile("src/normal.ts", 1, "const stable = true;"),
            ],
          });
        }
        return reply(baseMockReply(req));
      });
    });

    const diffPane = await openDiffPane(page);
    const binBox = diffPane.locator('[data-diff-viewed-checkbox="assets/logo.png"]');
    const truncBox = diffPane.locator('[data-diff-viewed-checkbox="src/huge.ts"]');
    const normalBox = diffPane.locator('[data-diff-viewed-checkbox="src/normal.ts"]');

    await binBox.check();
    await truncBox.check();
    await normalBox.check();
    await expect(diffPane.locator("[data-diff-viewed-progress]")).toContainText("3/3 viewed");

    // Refresh with the SAME snapshot: all 3 stay viewed.
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();
    await expect(diffPane.locator("[data-diff-viewed-progress]")).toContainText("3/3 viewed");
    await expect(binBox).toBeChecked();
    await expect(truncBox).toBeChecked();
    await expect(normalBox).toBeChecked();

    // Refresh with a NEW snapshot: binary & truncated files invalidate; unchanged normal text file stays viewed.
    resolvedTo = "snap-2";
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();
    await expect(diffPane.locator("[data-diff-viewed-progress]")).toContainText("1/3 viewed");
    await expect(binBox).not.toBeChecked();
    await expect(truncBox).not.toBeChecked();
    await expect(normalBox).toBeChecked();
  });

  test("4. Closing a terminal via its tab-strip close button while another tab survives recovers focus to composer instead of stranding on body", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1340, height: 870 });

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { req, id } = parsed;
        if (!req || typeof req.type !== "string") return;
        ws.send(JSON.stringify({ id, res: { ok: true, data: baseMockReply(req) } }));
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".session", { hasText: SESSION.title })).toBeVisible();

    // Open a file tab and a terminal tab in the right sidebar so another tab survives.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: "local:sess-r82",
            rel_path: "README.md",
            pin: true,
          },
        }),
      );
    });
    const sidebar = page.locator("[data-right-sidebar]");
    await expect(sidebar.locator('[data-tab-id="fs:README.md"]')).toBeVisible();

    await page.keyboard.press("Meta+KeyJ");
    await expect(sidebar.locator('[data-tab-id="terminal"]')).toBeVisible();

    // Focus and click the terminal tab-strip close button (which lives outside [data-pane]).
    const termCloseBtn = sidebar.locator('[data-tab-close="terminal"]');
    await termCloseBtn.focus();
    await expect(termCloseBtn).toBeFocused();
    await termCloseBtn.click();

    // Terminal tab closes, README.md survives, and focus must NOT be stranded on <body>.
    await expect(sidebar.locator('[data-tab-id="terminal"]')).toHaveCount(0);
    await expect(sidebar.locator('[data-tab-id="fs:README.md"]')).toBeVisible();

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeFocused();
  });

  test("5. Restored active hunk stays pinned to its file when an earlier file gains a hunk and clears if removed", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1280, height: 800 });

    let phase: 1 | 2 | 3 = 1;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { req, id } = parsed;
        if (!req || typeof req.type !== "string") return;

        const reply = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_vcs_diff") {
          const alphaExtra =
            phase >= 2
              ? [
                  makeHunk("@@ -30,2 +31,3 @@", [
                    { kind: "context", old_line: 30, new_line: 31, text: "// a30" },
                    { kind: "add", old_line: null, new_line: 32, text: "const aExtra = 2;" },
                    { kind: "context", old_line: 31, new_line: 33, text: "// a33" },
                  ]),
                ]
              : [];
          const betaFile =
            phase === 3
              ? makeTextFile("src/beta.ts", 1, "const betaRewritten = 999;")
              : makeTextFile("src/beta.ts", 1, "const betaOrig = 1;");
          return reply({
            spec_label: "@",
            resolved_from_commit: "base-1",
            resolved_to_commit: `head-${phase}`,
            files: [
              makeTextFile("src/alpha.ts", 1, "const alpha1 = 1;", alphaExtra),
              betaFile,
            ],
          });
        }
        return reply(baseMockReply(req));
      });
    });

    const diffPane = await openDiffPane(page);
    const hunkCounter = diffPane.locator("[data-diff-hunk-counter]");
    await expect(hunkCounter).toHaveText("2 hunks");

    // Step to hunk 2/2 (src/beta.ts's hunk).
    const nextBtn = diffPane.locator("[data-diff-next-hunk]");
    await nextBtn.click();
    await expect(hunkCounter).toHaveText("1/2");
    await nextBtn.click();
    await expect(hunkCounter).toHaveText("2/2");
    await expect(
      diffPane.locator('[data-diff-file="src/beta.ts"] [data-active-hunk="true"]'),
    ).toHaveCount(1);

    // Phase 2: src/alpha.ts gains a second hunk before src/beta.ts.
    // Active hunk must follow src/beta.ts to 3/3 instead of shifting onto src/alpha.ts (2/3)!
    phase = 2;
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();
    await expect(hunkCounter).toHaveText("3/3");
    await expect(
      diffPane.locator('[data-diff-file="src/beta.ts"] [data-active-hunk="true"]'),
    ).toHaveCount(1);
    await expect(
      diffPane.locator('[data-diff-file="src/alpha.ts"] [data-active-hunk="true"]'),
    ).toHaveCount(0);

    // Phase 3: src/beta.ts's hunk changes so the saved hunk identity no longer matches -> cleared.
    phase = 3;
    await diffPane.locator('[data-diff-compare-bar] button[type="submit"]').click();
    await expect(hunkCounter).toHaveText("3 hunks");
    await expect(diffPane.locator('[data-active-hunk="true"]')).toHaveCount(0);
  });
});
