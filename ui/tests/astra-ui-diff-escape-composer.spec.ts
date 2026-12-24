import { expect, test, type Page } from "@playwright/test";

const SESSION_KEY = "local:astra-ui";

const SESSION = {
  session_key: SESSION_KEY,
  host_id: "local",
  remote_host_label: null,
  session_id: "astra-ui",
  project_path: "/tmp/astra-ui-demo",
  project_name: "astra-ui-demo",
  title: "Astra UI Regression",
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

function makeDiffDoc(workspace?: string) {
  const wsLabel = workspace ? ` (${workspace})` : "";
  return {
    spec_label: `trunk()..@${wsLabel}`,
    resolved_from_commit: "aaa111",
    resolved_to_commit: workspace ? "ccc333" : "bbb222",
    commits: [],
    files: [
      {
        path: workspace ? "src/ws_feature.ts" : "src/root_file.ts",
        status: "modified",
        mode_changed: false,
        additions: 1,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,2 +1,3 @@",
            lines: [
              {
                kind: "context",
                old_line: 1,
                new_line: 1,
                text: "export function demo() {",
              },
              {
                kind: "add",
                old_line: null,
                new_line: 2,
                text: `  return "${workspace ?? "root"}";`,
              },
              {
                kind: "context",
                old_line: 2,
                new_line: 3,
                text: "}",
              },
            ],
          },
        ],
      },
    ],
  };
}

async function setupMockBridge(
  page: Page,
  opts?: {
    workspaces?: string[];
    onListWorkspaces?: (callIndex: number) => {
      ok: boolean;
      workspaces?: string[];
      error?: string;
    };
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  let listWsCalls = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(
          JSON.stringify({ id, res: { ok: false, error: { code, message } } }),
        );

      if (req.type === "get_bootstrap") {
        return reply({
          client_epoch: 1,
          sessions: [SESSION],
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
            title: SESSION.title,
            title_is_manual: false,
            starred: false,
            cwd: SESSION.project_path,
            project_cwd: SESSION.project_path,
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
        listWsCalls += 1;
        if (opts?.onListWorkspaces) {
          const result = opts.onListWorkspaces(listWsCalls);
          if (!result.ok) {
            return fail("vcs_error", result.error ?? "workspace refresh failed");
          }
          return reply(result.workspaces ?? []);
        }
        return reply(opts?.workspaces ?? []);
      }

      if (req.type === "get_vcs_diff") {
        const wsName =
          typeof req.workspace === "string" && req.workspace.length > 0
            ? req.workspace
            : undefined;
        return reply(makeDiffDoc(wsName));
      }

      if (req.type === "send_prompt") {
        return reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
      }

      if (req.type === "get_store" || req.type === "get_store_namespace") {
        return reply({ entries: {}, value: null });
      }

      return reply({ applied: true });
    });
  });

  return {
    rpcCalls,
    callsOf: (type: string) => rpcCalls.filter((c) => c.type === type),
    getListWsCalls: () => listWsCalls,
  };
}

async function openDiffPane(page: Page) {
  await expect(page.locator("[data-composer]")).toBeVisible();
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="review"]').click();
  const diffPane = page.locator('[data-pane="jj"]');
  await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
    timeout: 15_000,
  });
  return diffPane;
}

test.describe("Astra UI audit regressions (UI #5, UI #9, UI #10)", () => {
  test("UI #5: failed list_vcs_workspaces refresh preserves selected workspace, avoids root diff request, and offers retry", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let mode: "initial" | "fail" | "recover" | "removed" = "initial";
    const mock = await setupMockBridge(page, {
      onListWorkspaces: () => {
        if (mode === "fail") {
          return { ok: false, error: "jj workspace list timed out" };
        }
        if (mode === "removed") {
          return { ok: true, workspaces: [".workspaces/other"] };
        }
        return {
          ok: true,
          workspaces: [".workspaces/feature-a", ".workspaces/other"],
        };
      },
    });

    await page.goto("/?live=1");
    const diffPane = await openDiffPane(page);

    const wsTrigger = diffPane.locator("[data-diff-workspace]");
    await expect(wsTrigger).toBeVisible();

    // Select secondary workspace ".workspaces/feature-a".
    await wsTrigger.click();
    await page
      .locator('[data-pt-select-menu] [data-select-value=".workspaces/feature-a"]')
      .click();
    await expect(wsTrigger).toHaveAttribute(
      "data-value",
      ".workspaces/feature-a",
    );
    await expect(diffPane.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-loaded-workspace",
      ".workspaces/feature-a",
    );

    const diffCountBeforeFail = mock.callsOf("get_vcs_diff").length;

    // Now fail workspace discovery on refresh (re-opening the workspace selector triggers refreshWorkspaces).
    mode = "fail";
    await wsTrigger.click();

    // Discovery error banner is shown with a Retry button.
    const errBanner = diffPane.locator("[data-diff-workspace-error]");
    await expect(errBanner).toBeVisible();
    await expect(errBanner).toContainText("jj workspace list timed out");

    // Selected workspace and workspace list are preserved; no root diff request occurred.
    await expect(wsTrigger).toHaveAttribute(
      "data-value",
      ".workspaces/feature-a",
    );
    await expect(
      page.locator(
        '[data-pt-select-menu] [data-select-value=".workspaces/feature-a"]',
      ),
    ).toBeVisible();

    // Close menu and verify no extra get_vcs_diff requests (especially none for root).
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const diffCallsAfterFail = mock
      .callsOf("get_vcs_diff")
      .slice(diffCountBeforeFail);
    expect(diffCallsAfterFail).toEqual([]);

    // Retry succeeds and clears the error while keeping the selected workspace.
    mode = "recover";
    await diffPane.locator("[data-diff-workspace-retry]").click();
    await expect(errBanner).toHaveCount(0);
    await expect(wsTrigger).toHaveAttribute(
      "data-value",
      ".workspaces/feature-a",
    );

    // Only when a *successful* discovery proves the workspace disappeared does it reset to root.
    mode = "removed";
    await wsTrigger.click();
    await expect(wsTrigger).toHaveAttribute("data-value", "");
    await expect(diffPane.locator("[data-diff-viewer]")).toHaveAttribute(
      "data-diff-loaded-workspace",
      "",
    );
    const lastDiffCall = mock.callsOf("get_vcs_diff").at(-1);
    expect(lastDiffCall?.workspace).toBeUndefined();

    expect(pageErrors).toEqual([]);
  });

  test("UI #9: successive Escape presses dismiss Select -> CommentEditor -> Diff Find in exact order", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 900 });
    await setupMockBridge(page, {
      workspaces: [".workspaces/feature-a"],
    });
    await page.goto("/?live=1");

    const diffPane = await openDiffPane(page);

    // 1. Open Diff Find bar ("pane" layer).
    await diffPane.evaluate((el) => {
      el.dispatchEvent(new CustomEvent("pt-pane-find"));
    });
    const findBar = diffPane.locator("[data-diff-find-bar]");
    await expect(findBar).toBeVisible();

    // 2. Open inline CommentEditor ("editor" layer) by clicking a diff line.
    const addLine = diffPane.locator('.diff-line.add[data-diff-line="2"]');
    await expect(addLine).toBeVisible();
    await addLine.locator(".ln-new").click();

    const commentForm = diffPane.locator("[data-diff-comment-form]");
    const commentInput = diffPane.locator("[data-diff-comment-input]");
    await expect(commentForm).toBeVisible();
    await expect(commentInput).toBeFocused();

    // 3. Open the preset Select menu ("transient" layer) and restore focus to CommentEditor
    // so all three scopes (transient Select, focused editor CommentEditor, pane Diff Find) are active together.
    await diffPane.locator("[data-diff-preset]").click();
    const selectMenu = page.locator("[data-pt-select-menu]");
    await expect(selectMenu).toBeVisible();
    await commentInput.focus();
    await expect(commentInput).toBeFocused();

    // Escape #1: dismisses Select only; CommentEditor and Diff Find stay open.
    await page.keyboard.press("Escape");
    await expect(selectMenu).toHaveCount(0);
    await expect(commentForm).toBeVisible();
    await expect(commentInput).toBeFocused();
    await expect(findBar).toBeVisible();

    // Escape #2: dismisses CommentEditor only; Diff Find stays open.
    await page.keyboard.press("Escape");
    await expect(commentForm).toHaveCount(0);
    await expect(findBar).toBeVisible();

    // Escape #3: dismisses Diff Find.
    await page.keyboard.press("Escape");
    await expect(findBar).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("UI #10: deferred text-file import blocks Enter and Send until File.text() completes", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.addInitScript(() => {
      const origText = Blob.prototype.text;
      const waiters: Array<() => void> = [];
      (window as unknown as Record<string, unknown>).__holdFileText = true;
      (window as unknown as Record<string, unknown>).__releaseFileText = () => {
        (window as unknown as Record<string, unknown>).__holdFileText = false;
        while (waiters.length) {
          waiters.shift()?.();
        }
      };
      Blob.prototype.text = async function () {
        if (
          this instanceof File &&
          (window as unknown as Record<string, unknown>).__holdFileText
        ) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        }
        return origText.call(this);
      };
    });

    const mock = await setupMockBridge(page);
    await page.goto("/?live=1");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Type initial prompt text so canSubmit() would otherwise be true.
    await composer.click();
    await page.keyboard.type("Review this file:");
    const sendBtn = page.locator("[data-composer-send]");
    await expect(sendBtn).toBeEnabled();

    // Drop a text file onto the composer while File.text() is deferred.
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(["const answer = 42;"], "snippet.txt", {
          type: "text/plain",
        }),
      );
      const ev = new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      el.dispatchEvent(ev);
    });

    // Submission must be blocked while File.text() is pending.
    await expect(sendBtn).toBeDisabled();
    await expect(sendBtn).toHaveAttribute("data-importing-files", "true");
    await expect(sendBtn).toHaveAttribute("aria-label", "Importing file…");

    // Attempt submission via Enter and via Send button click.
    await composer.click();
    await page.keyboard.press("Enter");
    await sendBtn.click({ force: true });
    await page.waitForTimeout(150);
    expect(mock.callsOf("send_prompt")).toHaveLength(0);

    // Release deferred File.text(); imported text appears and Send unblocks.
    await page.evaluate(() => {
      (
        window as unknown as { __releaseFileText: () => void }
      ).__releaseFileText();
    });

    await expect(sendBtn).toBeEnabled();
    await expect(sendBtn).not.toHaveAttribute("data-importing-files", "true");
    await expect(composer).toContainText("const answer = 42;");

    // Now Enter submits the prompt with both original text and imported file content.
    await composer.click();
    await page.keyboard.press("Enter");
    await expect.poll(() => mock.callsOf("send_prompt").length).toBe(1);
    const sent = mock.callsOf("send_prompt")[0];
    expect(String(sent.text)).toContain("Review this file:");
    expect(String(sent.text)).toContain("const answer = 42;");

    expect(pageErrors).toEqual([]);
  });
});
