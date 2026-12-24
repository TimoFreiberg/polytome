import { expect, test, type Page } from "@playwright/test";

const SESSION_KEY = "local:r39";

const SESSIONS = [
  {
    session_key: SESSION_KEY,
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r39",
    project_path: "/tmp/r39-demo",
    project_name: "r39-demo",
    title: "R39 Regression Test",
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
        path: "src/r39_demo.ts",
        status: "modified",
        mode_changed: false,
        additions: 1,
        deletions: 2,
        hunks: [
          {
            header: "@@ -1,4 +1,3 @@",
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
                text: "  const removedOnly = 42;",
              },
              {
                kind: "context",
                old_line: 4,
                new_line: 3,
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
  const sentPrompts: Array<Record<string, unknown>> = [];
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
            title: "R39 Regression Test",
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/r39-demo",
            project_cwd: "/tmp/r39-demo",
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
      if (req.type === "fs_read") {
        const rel = String(req.rel_path ?? "src/r39_demo.ts");
        const content = 'export function demo() {\n  const spaced = "old only";\n  return spaced;\n}\n';
        return reply({
          rel_path: rel,
          path: rel,
          content,
          sha256: "sha-r39",
          size: content.length,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        });
      }
      if (req.type === "terminal_list") {
        return reply({ terminals: [] });
      }
      if (req.type === "terminal_create") {
        return reply({
          terminal_id: "term-r39",
          cwd: "/tmp/r39-demo",
          cols: Number(req.cols ?? 80),
          rows: Number(req.rows ?? 24),
          stream_name: "terminal:term-r39",
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        return reply({
          terminal: {
            terminal_id: String(req.terminal_id ?? "term-r39"),
            cwd: "/tmp/r39-demo",
            cols: 80,
            rows: 24,
            stream_name: `terminal:${String(req.terminal_id ?? "term-r39")}`,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        });
      }
      if (
        req.type === "terminal_resize" ||
        req.type === "terminal_write" ||
        req.type === "terminal_close"
      ) {
        return reply({ applied: true });
      }
      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }
      if (
        req.type === "send_prompt" ||
        req.type === "submit_prompt" ||
        req.type === "submit_turn" ||
        req.type === "send_turn" ||
        req.type === "start_turn"
      ) {
        sentPrompts.push(req);
        return reply({ accepted: true });
      }
      return reply({ applied: true });
    });
  });
  return { sentPrompts };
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

test.describe("R39 DiffViewer unified deletion quote and explicit pane find routing", () => {
  test("unified selection spanning paired whitespace-collapsed replacement and real deletion chooses old side and preserves deletion in quote", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1400, height: 860 });
    await page.addInitScript(() => {
      localStorage.setItem("pt.diff.mode", "unified");
      localStorage.setItem("pt.diff.ignoreWhitespace", "true");
    });
    const { sentPrompts } = await setupMockBridge(page);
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

    const pairedLine = diffPane.locator('.diff-line[data-diff-line="2"]');
    const deletedLine = diffPane.locator('.diff-line.del[data-diff-line="3"]');
    await expect(pairedLine).toBeVisible();
    await expect(deletedLine).toBeVisible();

    // Drag across line 2 (paired whitespace-collapsed replacement) and line 3 (real deletion).
    const box2 = await pairedLine.locator(".ln-old").boundingBox();
    const box3 = await deletedLine.boundingBox();
    expect(box2).toBeTruthy();
    expect(box3).toBeTruthy();
    await page.mouse.move(box2!.x + box2!.width / 2, box2!.y + box2!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box3!.x + box3!.width / 2, box3!.y + box3!.height / 2, {
      steps: 5,
    });
    await page.mouse.up();

    const form = diffPane.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-diff-selection-lines", "2");
    await expect(form.locator("[data-diff-range-badge]")).toContainText("old L2–L3");

    // Both the paired whitespace-collapsed row and the real deletion row must remain highlighted after drag release.
    await expect(pairedLine).toHaveAttribute("data-diff-selected", "true");
    await expect(pairedLine).toHaveClass(/diff-line-selected/);
    await expect(deletedLine).toHaveAttribute("data-diff-selected", "true");
    await expect(deletedLine).toHaveClass(/diff-line-selected/);

    const input = form.locator("textarea");
    await input.click();
    await input.fill("Keep the deleted line in this comment");
    await form.locator('button[type="submit"]').click();

    await expect(form).toBeHidden();
    const chip = page.locator("[data-composer] .chip").first();
    await expect(chip).toBeVisible();
    await expect(chip).toContainText("src/r39_demo.ts");
    await expect(chip).toContainText("old L2–L3");
    await expect(chip).toContainText("Keep the deleted line in this comment");

    // Submit prompt and verify the serialized quote preserves both the paired old-side text and the real deletion.
    const composer = page.locator("[data-composer]");
    await composer.click();
    await page.keyboard.type("Please review this deletion.");
    await page.keyboard.press("Enter");

    await expect.poll(() => sentPrompts.length).toBe(1);
    const serialized = JSON.stringify(sentPrompts[0]);
    expect(serialized).toContain('const spaced = \\"old  only\\";');
    expect(serialized).toContain("const removedOnly = 42;");

    expect(pageErrors).toEqual([]);
  });

  test("with DiffViewer focused in split layout, explicit { pane: 'chat' } pt-pane-find opens only Transcript find bar", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 870 });
    await setupMockBridge(page);
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(page.locator('[data-pane="chat"]')).toBeVisible();

    // Focus inside DiffViewer.
    await diffViewer.click();

    // Dispatch an explicit { pane: "chat" } pt-pane-find event on window.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "chat" },
        }),
      );
    });

    // Only Transcript's find bar should open; DiffViewer's find bar must stay closed.
    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toBeVisible();
    await expect(diffPane.locator("[data-diff-find-bar]")).toHaveCount(0);

    // Close Transcript's find bar, re-focus DiffViewer, and also verify { pane: "transcript" }.
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toHaveCount(0);
    await diffViewer.click();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "transcript" },
        }),
      );
    });

    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toBeVisible();
    await expect(diffPane.locator("[data-diff-find-bar]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("with CodeEditor or Terminal focused, bubbling { pane: 'chat' } pt-pane-find opens only Transcript find bar", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 870 });
    await setupMockBridge(page);
    await page.goto("/");

    await expect(page.locator("[data-composer]")).toBeVisible();
    await page.locator("[data-toggle-drawer]").click();
    const sidebar = page.locator("[data-right-sidebar]");

    // 1. Open a file in CodeEditor and focus inside it.
    await page.evaluate((sessionKey) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: sessionKey,
            rel_path: "src/r39_demo.ts",
            pin: true,
          },
        }),
      );
    }, SESSION_KEY);

    const codePane = sidebar.locator('[data-pane="fs:src/r39_demo.ts"]');
    const cmContent = codePane.locator(".cm-content");
    await expect(cmContent).toBeVisible({ timeout: 15_000 });
    await cmContent.click();

    // Dispatch a bubbling { pane: "chat" } pt-pane-find from inside CodeEditor.
    await cmContent.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "chat" },
        }),
      );
    });

    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toBeVisible();
    await expect(codePane.locator(".cm-search")).toHaveCount(0);

    // Close Transcript's find bar before testing TerminalPane.
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toHaveCount(0);

    // 2. Open TerminalPane and focus inside it.
    await sidebar.locator("[data-rs-new-tab]").click();
    await sidebar.locator('[data-rs-action="terminal"]').click();
    const termPane = sidebar.locator("[data-terminal-pane]");
    await expect(termPane).toBeVisible({ timeout: 15_000 });
    await termPane.click();

    // Dispatch a bubbling { pane: "chat" } pt-pane-find from inside TerminalPane.
    await termPane.evaluate((el) => {
      el.dispatchEvent(
        new CustomEvent("pt-pane-find", {
          bubbles: true,
          cancelable: true,
          detail: { pane: "chat" },
        }),
      );
    });

    await expect(page.locator('[data-pane="chat"] [data-find-bar]')).toBeVisible();
    await expect(sidebar.locator("[data-terminal-find-bar]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
