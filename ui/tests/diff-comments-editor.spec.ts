import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "Diff Comments Editor Parity Test",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/diff-comments-editor",
  project_cwd: "/tmp/diff-comments-editor",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:dce",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-dce",
    project_path: "/tmp/diff-comments-editor",
    project_name: "diff-comments-editor",
    title: "Diff Comments Editor Parity Test",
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

function makeDiffDoc(specLabel = "@", includeAlpha = true) {
  const files = [];
  if (includeAlpha) {
    files.push({
      path: "src/alpha.ts",
      status: "modified",
      mode_changed: false,
      additions: 3,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,2 +1,5 @@",
          lines: [
            { kind: "context", old_line: 1, new_line: 1, text: "export const a0 = 0;" },
            { kind: "add", old_line: null, new_line: 2, text: "export const a1 = 1;" },
            { kind: "add", old_line: null, new_line: 3, text: "export const a2 = 2;" },
            { kind: "add", old_line: null, new_line: 4, text: "export const a3 = 3;" },
            { kind: "context", old_line: 2, new_line: 5, text: "export const a4 = 4;" },
          ],
        },
      ],
    });
  }
  files.push({
    path: "src/beta.ts",
    status: "modified",
    mode_changed: false,
    additions: 2,
    deletions: 0,
    hunks: [
      {
        header: "@@ -1,2 +1,4 @@",
        lines: [
          { kind: "context", old_line: 1, new_line: 1, text: "export const b0 = 0;" },
          { kind: "add", old_line: null, new_line: 2, text: "export const b1 = 1;" },
          { kind: "add", old_line: null, new_line: 3, text: "export const b2 = 2;" },
          { kind: "context", old_line: 2, new_line: 4, text: "export const b3 = 3;" },
        ],
      },
    ],
  });
  return {
    spec_label: specLabel,
    resolved_from_commit: "aaa111",
    resolved_to_commit: specLabel === "@" ? "bbb222" : "ccc333",
    files,
  };
}

async function setupMock(
  page: Page,
  getDiffDoc: (req: { spec?: { kind?: string; from?: string; to?: string } }) => Record<string, unknown>,
) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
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
          session_key: "local:dce",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            {
              kind: "turn",
              turn_id: "turn-dce-1",
              generation: 1,
              prompt_id: "p-dce-1",
              user_prompt: {
                text: "Check multiline comments and draft preservation",
                images_count: 0,
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.",
              completion: {
                state: "completed_collapsed",
                duration_ms: 120,
              },
              started_at_ms: Date.now() - 2000,
              ended_at_ms: Date.now() - 1880,
            },
          ],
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
        data = { session_key: "local:dce", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_vcs_diff") {
        data = getDiffDoc(req);
      } else if (req.type === "list_vcs_workspaces") {
        data = { workspaces: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

async function openDiffPane(page: Page) {
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="review"]').dblclick();
  const diffPane = page.locator('[data-pane="jj"]');
  await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
    timeout: 15_000,
  });
  return diffPane;
}

async function dispatchImeKey(
  locator: ReturnType<Page["locator"]>,
  key: "Enter" | "Escape",
  mode: "isComposing" | "keyCode229",
) {
  await locator.evaluate(
    (el, { k, m }) => {
      const ev = new KeyboardEvent("keydown", {
        key: k,
        bubbles: true,
        cancelable: true,
        isComposing: m === "isComposing",
      });
      if (m === "keyCode229") {
        Object.defineProperty(ev, "keyCode", { value: 229 });
      }
      el.dispatchEvent(ev);
    },
    { k: key, m: mode },
  );
}

test.describe("DiffViewer comment drafts & unified multiline CommentEditor", () => {
  test("preserves unsubmitted diff comment drafts across line switches, query changes, and refreshes, and clears only on explicit cancel or submit", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let includeAlpha = true;
    await setupMock(page, (req) => {
      const isRange = req.spec?.kind === "range";
      return makeDiffDoc(isRange ? "@-..@" : "@", includeAlpha);
    });
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    const betaFile = diffPane.locator('[data-diff-file="src/beta.ts"]');
    await expect(alphaFile).toBeVisible();
    await expect(betaFile).toBeVisible();

    const alphaLine2Btn = alphaFile
      .locator('.diff-line[data-diff-line="2"] [data-diff-comment-btn]')
      .first();
    const betaLine2Btn = betaFile
      .locator('.diff-line[data-diff-line="2"] [data-diff-comment-btn]')
      .first();

    // 1. Type an unsubmitted draft on src/alpha.ts L2, then switch to src/beta.ts L2.
    await alphaLine2Btn.click({ force: true });
    const alphaForm = alphaFile.locator("[data-diff-comment-form]");
    await expect(alphaForm).toBeVisible();
    await alphaForm.locator("textarea").fill("Alpha line 2 unfinished draft");

    await betaLine2Btn.click({ force: true });
    const betaForm = betaFile.locator("[data-diff-comment-form]");
    await expect(betaForm).toBeVisible();
    await expect(betaForm.locator("textarea")).toHaveValue("");
    await betaForm.locator("textarea").fill("Beta line 2 draft");

    // 2. Return to src/alpha.ts L2 -> draft is restored.
    await alphaLine2Btn.click({ force: true });
    await expect(alphaForm).toBeVisible();
    await expect(alphaForm.locator("textarea")).toHaveValue(
      "Alpha line 2 unfinished draft",
    );

    // 3. Toggle off src/alpha.ts L2 and re-open -> draft is still restored.
    await alphaLine2Btn.click({ force: true });
    await expect(alphaForm).toHaveCount(0);
    await alphaLine2Btn.click({ force: true });
    await expect(alphaForm.locator("textarea")).toHaveValue(
      "Alpha line 2 unfinished draft",
    );

    // 4. Refresh diff while form is open (matched refresh) -> form stays open and draft intact.
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    await expect(alphaForm).toBeVisible();
    await expect(alphaForm.locator("textarea")).toHaveValue(
      "Alpha line 2 unfinished draft",
    );

    // 5. Refresh diff where src/alpha.ts disappears (unmatched refresh) -> form closes, draft retained.
    includeAlpha = false;
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    await expect(alphaFile).toHaveCount(0);
    await expect(alphaForm).toHaveCount(0);

    // Refresh again restoring src/alpha.ts -> re-opening L2 restores the retained draft!
    includeAlpha = true;
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    await expect(alphaFile).toBeVisible();
    await alphaLine2Btn.click({ force: true });
    await expect(alphaForm.locator("textarea")).toHaveValue(
      "Alpha line 2 unfinished draft",
    );

    // 6. Switch diff query to @-..@ and back to @ -> drafts for @ are still preserved.
    await diffPane.locator("[data-diff-preset]").click();
    await page.getByRole("option", { name: /Parent\.\.@/ }).click();
    await expect(alphaForm).toHaveCount(0);

    await diffPane.locator("[data-diff-preset]").click();
    await page.getByRole("option", { name: /Working copy/ }).click();
    await expect(alphaFile).toBeVisible();

    await alphaLine2Btn.click({ force: true });
    await expect(alphaForm.locator("textarea")).toHaveValue(
      "Alpha line 2 unfinished draft",
    );

    // 7. Explicit Escape clears alpha's draft, leaving beta's draft untouched.
    await alphaForm.locator("textarea").press("Escape");
    await expect(alphaForm).toHaveCount(0);
    await alphaLine2Btn.click({ force: true });
    await expect(alphaForm.locator("textarea")).toHaveValue("");

    await betaLine2Btn.click({ force: true });
    await expect(betaForm.locator("textarea")).toHaveValue("Beta line 2 draft");

    // 8. Explicit Cancel button clears beta's draft.
    await betaForm.getByRole("button", { name: "Cancel" }).click();
    await expect(betaForm).toHaveCount(0);
    await betaLine2Btn.click({ force: true });
    await expect(betaForm.locator("textarea")).toHaveValue("");

    // 9. Successful submit clears draft on re-open.
    await betaForm.locator("textarea").fill("Submit and clear");
    await betaForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(betaForm).toHaveCount(0);
    await betaLine2Btn.click({ force: true });
    await expect(betaForm.locator("textarea")).toHaveValue("");
  });

  test("shared multiline CommentEditor works in Pointing, Inline Diff, and Review Tray with Shift+Enter, autosize, and IME guards", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await setupMock(page, () => makeDiffDoc("@", true));
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // --- 1. Pointing (.pin) ---
    const para = page.locator(".pane .markdown p").first();
    await expect(para).toBeVisible();
    const box = await para.boundingBox();
    if (!box) throw new Error("Missing paragraph box");
    await page.mouse.dblclick(box.x + 20, box.y + box.height / 2);

    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).click();

    const pinEditor = pin.locator("textarea[data-comment-editor]");
    await expect(pinEditor).toBeVisible();
    await expect(pinEditor).toBeFocused();
    await pinEditor.pressSequentially("Point line 1");
    await pinEditor.press("Shift+Enter");
    await pinEditor.pressSequentially("Point line 2");
    await expect(pinEditor).toHaveValue("Point line 1\nPoint line 2");

    // IME guards on Enter & Escape must NOT submit or dismiss .pin.
    await dispatchImeKey(pinEditor, "Enter", "isComposing");
    await dispatchImeKey(pinEditor, "Enter", "keyCode229");
    await dispatchImeKey(pinEditor, "Escape", "isComposing");
    await dispatchImeKey(pinEditor, "Escape", "keyCode229");
    await expect(pin).toBeVisible();
    await expect(pinEditor).toHaveValue("Point line 1\nPoint line 2");

    // Non-IME Enter submits.
    await pinEditor.press("Enter");
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);

    // --- 2. Inline Diff Comment ---
    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    await expect(alphaFile).toBeVisible();

    await alphaFile
      .locator('.diff-line[data-diff-line="2"] [data-diff-comment-btn]')
      .first()
      .click({ force: true });

    const diffForm = alphaFile.locator("[data-diff-comment-form]");
    await expect(diffForm).toBeVisible();
    await expect(diffForm.locator("input")).toHaveCount(0);
    const diffEditor = diffForm.locator("textarea[data-comment-editor]");
    await expect(diffEditor).toBeVisible();
    await expect(diffEditor).toBeFocused();

    const initialHeight = await diffEditor.evaluate(
      (el) => el.getBoundingClientRect().height,
    );

    await diffEditor.pressSequentially("Diff line 1");
    await diffEditor.press("Shift+Enter");
    await diffEditor.pressSequentially("Diff line 2");
    await diffEditor.press("Shift+Enter");
    await diffEditor.pressSequentially("Diff line 3");
    await expect(diffEditor).toHaveValue("Diff line 1\nDiff line 2\nDiff line 3");

    const grownHeight = await diffEditor.evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    expect(grownHeight).toBeGreaterThan(initialHeight);

    // IME guards on Enter & Escape must NOT submit or cancel inline diff comment.
    await dispatchImeKey(diffEditor, "Enter", "isComposing");
    await dispatchImeKey(diffEditor, "Enter", "keyCode229");
    await dispatchImeKey(diffEditor, "Escape", "isComposing");
    await dispatchImeKey(diffEditor, "Escape", "keyCode229");
    await expect(diffForm).toBeVisible();
    await expect(diffEditor).toHaveValue("Diff line 1\nDiff line 2\nDiff line 3");

    // Non-IME Enter submits.
    await diffEditor.press("Enter");
    await expect(diffForm).toHaveCount(0);

    // --- 3. Review Tray inline edit ---
    const tray = diffPane.locator("[data-diff-review-tray]");
    await expect(tray).toBeVisible();
    const diffTrayItem = tray.locator("[data-review-tray-item]").nth(1);
    await expect(diffTrayItem.locator("[data-review-tray-note]")).toHaveText(
      "Diff line 1\nDiff line 2\nDiff line 3",
    );

    await diffTrayItem.locator("[data-review-tray-edit]").click();
    const trayEditor = diffTrayItem.locator(
      "textarea[data-comment-editor][data-review-tray-edit-input]",
    );
    await expect(trayEditor).toBeVisible();
    await expect(trayEditor).toBeFocused();
    await expect(trayEditor).toHaveValue("Diff line 1\nDiff line 2\nDiff line 3");

    await trayEditor.press("Shift+Enter");
    await trayEditor.pressSequentially("Diff line 4");
    await expect(trayEditor).toHaveValue(
      "Diff line 1\nDiff line 2\nDiff line 3\nDiff line 4",
    );

    // IME guards on Enter & Escape must NOT save or cancel Review Tray edit.
    await dispatchImeKey(trayEditor, "Enter", "isComposing");
    await dispatchImeKey(trayEditor, "Enter", "keyCode229");
    await dispatchImeKey(trayEditor, "Escape", "isComposing");
    await dispatchImeKey(trayEditor, "Escape", "keyCode229");
    await expect(trayEditor).toBeVisible();

    // Non-IME Enter saves with all newlines intact.
    await trayEditor.press("Enter");
    await expect(trayEditor).toHaveCount(0);
    await expect(diffTrayItem.locator("[data-review-tray-note]")).toHaveText(
      "Diff line 1\nDiff line 2\nDiff line 3\nDiff line 4",
    );

    // Real Escape cancels edit without mutating the saved note.
    await diffTrayItem.locator("[data-review-tray-edit]").click();
    await expect(trayEditor).toBeVisible();
    await trayEditor.pressSequentially(" unsaved");
    await trayEditor.press("Escape");
    await expect(trayEditor).toHaveCount(0);
    await expect(diffTrayItem.locator("[data-review-tray-note]")).toHaveText(
      "Diff line 1\nDiff line 2\nDiff line 3\nDiff line 4",
    );
  });
});
