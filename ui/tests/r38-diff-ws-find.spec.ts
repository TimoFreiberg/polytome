import { expect, test, type Page } from "@playwright/test";

const SESSION_KEY = "local:r38";

const SESSIONS = [
  {
    session_key: SESSION_KEY,
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r38",
    project_path: "/tmp/r38-demo",
    project_name: "r38-demo",
    title: "R38 Regression Test",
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
  },
];

function makeDiffDoc() {
  return {
    spec_label: "trunk()..@",
    resolved_from_commit: "aaa111",
    resolved_to_commit: "bbb222",
    commits: [],
    files: [
      {
        path: "src/r38_demo.ts",
        status: "modified",
        mode_changed: false,
        additions: 2,
        deletions: 2,
        hunks: [
          {
            header: "@@ -1,4 +1,4 @@",
            lines: [
              {
                kind: "context",
                old_line: 1,
                new_line: 1,
                text: "export function demo() {",
              },
              {
                kind: "del",
                old_line: 2,
                new_line: null,
                text: '  const spaced = "old  only";',
              },
              {
                kind: "add",
                old_line: null,
                new_line: 2,
                text: '    const spaced = "old only";',
              },
              {
                kind: "del",
                old_line: 3,
                new_line: null,
                text: "  const oldVal = 1;",
              },
              {
                kind: "add",
                old_line: null,
                new_line: 3,
                text: "  const newVal = 2;",
              },
              {
                kind: "context",
                old_line: 4,
                new_line: 4,
                text: "  return spaced;",
              },
            ],
          },
        ],
      },
    ],
  };
}

async function setupMockBridge(p: Page) {
  await p.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((m) => {
      const parsed = JSON.parse(String(m));
      if (parsed.stream_sub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          client_epoch: 1,
          sessions: SESSIONS,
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
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          header: {
            title: "R38 Regression Test",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/r38-demo",
            project_cwd: "/tmp/r38-demo",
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
      if (req.type === "get_vcs_diff") {
        return reply(makeDiffDoc());
      }
      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }
      return reply({ applied: true });
    });
  });
}

async function openDiffPane(p: Page) {
  await expect(p.locator("[data-composer]")).toBeVisible();
  await p.locator("[data-toggle-drawer]").click();
  await p.locator('[data-rs-action="review"]').click();
  const diffPane = p.locator('[data-pane="jj"]');
  await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
    timeout: 15_000,
  });
  return diffPane;
}

test.describe("R38 DiffViewer ignoreWhitespace multi-line comments and split find", () => {
  test("unified multi-line selection spanning ordinary context and whitespace-collapsed replacement attaches comment", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 860 });
    await page.addInitScript(() => {
      localStorage.setItem("pt.diff.mode", "unified");
      localStorage.setItem("pt.diff.ignoreWhitespace", "true");
    });
    await setupMockBridge(page);
    await page.goto("/");
    const diffPane = await openDiffPane(page);
    await expect(diffPane.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-effective-mode",
      "unified",
    );
    await expect(diffPane.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-ignore-whitespace",
      "true",
    );

    const line1 = diffPane.locator('.diff-line[data-diff-line="1"]');
    const line2 = diffPane.locator('.diff-line[data-diff-line="2"]');
    await expect(line1).toBeVisible();
    await expect(line2).toBeVisible();
    await expect(line1).toHaveAttribute("data-diff-side", "ctx");
    await expect(line2).toHaveAttribute("data-diff-side", "new");

    // Drag across line 1 (ordinary context) and line 2 (whitespace-collapsed replacement).
    const box1 = await line1.locator(".ln-new").boundingBox();
    const box2 = await line2.boundingBox();
    expect(box1).toBeTruthy();
    expect(box2).toBeTruthy();
    await page.mouse.move(box1!.x + box1!.width / 2, box1!.y + box1!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box2!.x + box2!.width / 2, box2!.y + box2!.height / 2, {
      steps: 5,
    });
    await page.mouse.up();

    const form = diffPane.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-diff-selection-lines", "2");

    const input = form.locator("textarea");
    await input.click();
    await input.fill("Spanning context and collapsed whitespace line");
    await form.locator('button[type="submit"]').click();

    await expect(form).toBeHidden();
    const chip = page.locator("[data-composer] .chip").first();
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("src/r38_demo.ts");
    await expect(chip).toContainText("new L1–L2");
    await expect(chip).toContainText("Spanning context and collapsed whitespace line");
  });

  test("split-mode ignoreWhitespace diff search finds and highlights old-only and new-only strings", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1680, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem("pt.diff.mode", "split");
      localStorage.setItem("pt.diff.ignoreWhitespace", "true");
    });
    await setupMockBridge(page);
    await page.goto("/");
    const diffPane = await openDiffPane(page);
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(diffPane.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-effective-mode",
      "split",
    );

    // Open diff find bar.
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          detail: { session_key: sessionKey, pane_id: "jj" },
        }),
      );
    }, SESSION_KEY);

    const findInput = diffPane.locator("[data-diff-find-input]");
    const findCount = diffPane.locator("[data-diff-find-count]");
    const leftCell = diffPane.locator(
      '.diff-split-cell.left[data-diff-side="old"][data-diff-line="2"]',
    );
    const rightCell = diffPane.locator(
      '.diff-split-cell.right[data-diff-side="new"][data-diff-line="2"]',
    );
    await expect(findInput).toBeVisible();

    // 1. Old-only string (double space) must be found and highlighted in left cell.
    await findInput.fill("old  only");
    await expect(findCount).toHaveText("1 / 1");
    await expect(
      leftCell.locator('mark[data-diff-find-current="true"]'),
    ).toHaveText("old  only");
    await expect(rightCell.locator("mark[data-diff-find-hit]")).toHaveCount(0);

    // 2. New-only string (single space) must be found and highlighted in right cell.
    await findInput.fill("old only");
    await expect(findCount).toHaveText("1 / 1");
    await expect(
      rightCell.locator('mark[data-diff-find-current="true"]'),
    ).toHaveText("old only");
    await expect(leftCell.locator("mark[data-diff-find-hit]")).toHaveCount(0);

    // 3. String present on both sides of the collapsed replacement steps left -> right -> line 4.
    await findInput.fill("spaced");
    await expect(findCount).toHaveText("1 / 3");
    await expect(
      leftCell.locator('mark[data-diff-find-current="true"]'),
    ).toHaveText("spaced");
    await expect(
      rightCell.locator('mark[data-diff-find-current="true"]'),
    ).toHaveCount(0);

    await findInput.press("Enter");
    await expect(findCount).toHaveText("2 / 3");
    await expect(
      rightCell.locator('mark[data-diff-find-current="true"]'),
    ).toHaveText("spaced");
    await expect(
      leftCell.locator('mark[data-diff-find-current="true"]'),
    ).toHaveCount(0);
  });
});
