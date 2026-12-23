import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "Unified Review Comments Test",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/unified-review-demo",
  project_cwd: "/tmp/unified-review-demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:urev",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-urev",
    project_path: "/tmp/unified-review-demo",
    project_name: "unified-review-demo",
    title: "Unified Review Comments Test",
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

function makeDiffDocV1() {
  return {
    spec_label: "@",
    resolved_from_commit: "aaa111",
    resolved_to_commit: "bbb222",
    files: [
      {
        path: "src/alpha.ts",
        status: "modified",
        mode_changed: false,
        additions: 4,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,3 +1,7 @@",
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "export const header = true;" },
              { kind: "add", old_line: null, new_line: 2, text: "export function compute(x: number) {" },
              { kind: "add", old_line: null, new_line: 3, text: "  const doubled = x * 2;" },
              { kind: "add", old_line: null, new_line: 4, text: "  return doubled + 1;" },
              { kind: "add", old_line: null, new_line: 5, text: "}" },
              { kind: "context", old_line: 2, new_line: 6, text: "export const footer = true;" },
            ],
          },
        ],
      },
      {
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
      },
    ],
  };
}

// V2 shifts lines in src/alpha.ts down by +5 lines (preserving quote + before/after context)
// and removes src/beta.ts's b1/b2 lines so any comment on b1/b2 becomes Stale.
function makeDiffDocV2() {
  return {
    spec_label: "@",
    resolved_from_commit: "aaa111",
    resolved_to_commit: "ccc333",
    files: [
      {
        path: "src/alpha.ts",
        status: "modified",
        mode_changed: false,
        additions: 9,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,3 +1,12 @@",
            lines: [
              { kind: "add", old_line: null, new_line: 1, text: "// banner 1" },
              { kind: "add", old_line: null, new_line: 2, text: "// banner 2" },
              { kind: "add", old_line: null, new_line: 3, text: "// banner 3" },
              { kind: "add", old_line: null, new_line: 4, text: "// banner 4" },
              { kind: "add", old_line: null, new_line: 5, text: "// banner 5" },
              { kind: "context", old_line: 1, new_line: 6, text: "export const header = true;" },
              { kind: "add", old_line: null, new_line: 7, text: "export function compute(x: number) {" },
              { kind: "add", old_line: null, new_line: 8, text: "  const doubled = x * 2;" },
              { kind: "add", old_line: null, new_line: 9, text: "  return doubled + 1;" },
              { kind: "add", old_line: null, new_line: 10, text: "}" },
              { kind: "context", old_line: 2, new_line: 11, text: "export const footer = true;" },
            ],
          },
        ],
      },
      {
        path: "src/beta.ts",
        status: "modified",
        mode_changed: false,
        additions: 1,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,2 +1,3 @@",
            lines: [
              { kind: "context", old_line: 1, new_line: 1, text: "export const b0 = 0;" },
              { kind: "add", old_line: null, new_line: 2, text: "export const completelyDifferent = 99;" },
              { kind: "context", old_line: 2, new_line: 3, text: "export const b3 = 3;" },
            ],
          },
        ],
      },
    ],
  };
}

function makeEmptyDiffDoc() {
  return {
    spec_label: "@",
    resolved_from_commit: "ddd444",
    resolved_to_commit: "ddd444",
    files: [],
  };
}

async function setupMock(
  page: Page,
  getDiffDoc: () => Record<string, unknown>,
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
          session_key: "local:urev",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            {
              kind: "turn",
              turn_id: "turn-urev-1",
              generation: 1,
              prompt_id: "p-urev-1",
              user_prompt: {
                text: "Review the diff changes",
                images_count: 0,
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "Transcript paragraph outside the diff viewer for focus scoping checks.",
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
        data = { session_key: "local:urev", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_vcs_diff") {
        data = getDiffDoc();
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

test.describe("P1: Unified Review Comments & DiffViewer Clean-Sweep", () => {
  test("drag-selected multi-line comment & quote, live-synced composer chips, Review Tray jump/edit/delete, fuzzy re-anchor & Stale badge", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let currentDiff: Record<string, unknown> = makeDiffDocV1();
    await setupMock(page, () => currentDiff);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    const betaFile = diffPane.locator('[data-diff-file="src/beta.ts"]');
    await expect(alphaFile).toBeVisible();
    await expect(betaFile).toBeVisible();

    // 1. Drag-select multi-line range L2..L4 on src/alpha.ts via line numbers.
    const line2Num = alphaFile
      .locator('.diff-line[data-diff-line="2"] .ln-new')
      .first();
    const line4Num = alphaFile
      .locator('.diff-line[data-diff-line="4"] .ln-new')
      .first();
    const box2 = await line2Num.boundingBox();
    const box4 = await line4Num.boundingBox();
    if (!box2 || !box4) throw new Error("Missing line number boxes");

    await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await page.mouse.down();
    await page.mouse.move(box4.x + box4.width / 2, box4.y + box4.height / 2, {
      steps: 5,
    });
    await page.mouse.up();

    const form = alphaFile.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await expect(form.locator("[data-diff-range-badge]")).toContainText(
      "new L2–L4",
    );
    await expect(form.locator("[data-diff-range-badge]")).toContainText(
      "3 lines",
    );

    await form.locator("textarea").fill("Consider guarding against NaN");
    await form.getByRole("button", { name: "Add to prompt" }).click();
    await expect(form).toHaveCount(0);

    // Immediately attached to composer as a live-synced chip AND visible in Review Tray.
    const tray = diffPane.locator("[data-diff-review-tray]");
    await expect(tray).toBeVisible();
    await expect(tray.locator("[data-review-tray-item]")).toHaveCount(1);
    await expect(tray.locator("[data-review-tray-location]").first()).toContainText(
      "src/alpha.ts · new L2–L4",
    );
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer.locator(".chip").first()).toContainText(
      "src/alpha.ts (new L2–L4 · @)",
    );
    await expect(composer.locator(".chip").first()).toContainText(
      "Consider guarding against NaN",
    );

    // 2. Add a second item on src/beta.ts L2 as a pure Quote (no note).
    const betaLine2 = betaFile.locator('.diff-line[data-diff-line="2"]').first();
    await betaLine2.locator("[data-diff-comment-btn]").click({ force: true });
    const betaForm = betaFile.locator("[data-diff-comment-form]");
    await expect(betaForm).toBeVisible();
    await betaForm.locator("[data-diff-quote-btn]").click();
    await expect(betaForm).toHaveCount(0);

    await expect(tray.locator("[data-review-tray-item]")).toHaveCount(2);
    await expect(composer.locator(".chip")).toHaveCount(2);

    // 3. Edit the first comment in the Review Tray -> Composer chip updates LIVE.
    const alphaTrayItem = tray.locator("[data-review-tray-item]").first();
    await alphaTrayItem.locator("[data-review-tray-edit]").click();
    const editInput = alphaTrayItem.locator("[data-review-tray-edit-input]");
    await expect(editInput).toBeVisible();
    await editInput.fill("Guard NaN and Infinity");
    await alphaTrayItem.locator("[data-review-tray-save]").click();

    await expect(alphaTrayItem.locator("[data-review-tray-note]")).toHaveText(
      "Guard NaN and Infinity",
    );
    await expect(composer.locator(".chip").first()).toContainText(
      "Guard NaN and Infinity",
    );

    // 4. Collapse src/alpha.ts, click Jump in Review Tray -> uncollapses & highlights line.
    await diffPane.locator('[data-diff-file-toggle="src/alpha.ts"]').click();
    await expect(alphaFile).toHaveAttribute("data-collapsed", "true");
    await alphaTrayItem.locator("[data-review-tray-jump]").click();
    await expect(alphaFile).toHaveAttribute("data-collapsed", "false");

    // 5. Re-diff with V2 (alpha shifted +5 lines -> fuzzy re-anchors to L7–L9; beta line changed -> Stale).
    currentDiff = makeDiffDocV2();
    // Trigger a re-fetch by clicking the Refresh/preset or submitting compare bar.
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });

    // Alpha should fuzzy re-anchor from L2–L4 to L7–L9 with NO Stale badge.
    await expect(alphaTrayItem.locator("[data-review-tray-location]")).toContainText(
      "src/alpha.ts · new L7–L9",
      { timeout: 10_000 },
    );
    await expect(alphaTrayItem.locator("[data-diff-ref-stale]")).toHaveCount(0);
    await expect(composer.locator(".chip").first()).toContainText(
      "src/alpha.ts (new L7–L9 · @)",
    );

    // Beta should be marked Stale in both Review Tray AND Composer chip.
    const betaTrayItem = tray.locator("[data-review-tray-item]").nth(1);
    await expect(betaTrayItem.locator("[data-diff-ref-stale]")).toBeVisible();
    await expect(betaTrayItem.locator("[data-diff-ref-stale]")).toHaveText(
      "Stale",
    );
    await expect(
      composer.locator(".chip").nth(1).locator("[data-chip-stale-badge]"),
    ).toHaveText("Stale");

    // 6. Delete beta item from Review Tray -> Composer chip disappears immediately.
    await betaTrayItem.locator("[data-review-tray-delete]").click();
    await expect(tray.locator("[data-review-tray-item]")).toHaveCount(1);
    await expect(composer.locator(".chip")).toHaveCount(1);

    // 7. Remove remaining chip from Composer -> Review Tray disappears immediately.
    await composer
      .locator('.chip button[title="Remove reference"]')
      .first()
      .click();
    await expect(composer.locator(".chip")).toHaveCount(0);
    await expect(tray).toHaveCount(0);
  });

  test("DiffViewer Clean-Sweep: scoped j/k/n/p/[/] nav, per-file Copy Path, centered empty state", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let currentDiff: Record<string, unknown> = makeDiffDocV1();
    await setupMock(page, () => currentDiff);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const hunkCounter = diffPane.locator("[data-diff-hunk-counter]");
    await expect(hunkCounter).toHaveText("2 hunks");

    // 1. Focus transcript OUTSIDE .right-sidebar / .diff-viewer: j/k/n/p/[/] must NOT hijack.
    const transcriptPara = page.locator(".pane .markdown p").first();
    await transcriptPara.click();
    await page.keyboard.press("j");
    await page.keyboard.press("n");
    await page.keyboard.press("]");
    await expect(hunkCounter).toHaveText("2 hunks");
    await expect(diffPane.locator('[data-active-hunk="true"]')).toHaveCount(0);

    // 2. Focus inside .diff-viewer: j/n, k/p navigate hunks and ]/[ navigate files.
    await diffPane.locator(".diff-spec-label").click();
    await page.keyboard.press("j");
    await expect(hunkCounter).toHaveText("1/2");
    await page.keyboard.press("j");
    await expect(hunkCounter).toHaveText("2/2");
    await page.keyboard.press("k");
    await expect(hunkCounter).toHaveText("1/2");

    await page.keyboard.press("]");
    await expect(
      diffPane.locator('[data-diff-file-item="src/beta.ts"]'),
    ).toHaveClass(/active/);
    await page.keyboard.press("[");
    await expect(
      diffPane.locator('[data-diff-file-item="src/alpha.ts"]'),
    ).toHaveClass(/active/);

    // 3. Per-file Copy Path icon button on .diff-file-head.
    const copyBtn = diffPane.locator('[data-diff-copy-file-path="src/alpha.ts"]');
    await expect(copyBtn).toBeVisible();
    await copyBtn.click();
    await expect(copyBtn).toHaveAttribute("data-copied", "true");

    // 4. Empty diff renders centered .diff-empty-state.
    currentDiff = makeEmptyDiffDoc();
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    const emptyState = diffPane.locator("[data-diff-empty-state]");
    await expect(emptyState).toBeVisible({ timeout: 10_000 });
    await expect(emptyState).toContainText("No differences");
  });

  test("draft hydration preserves saved prose and does not duplicate persisted reference chips", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const refUid = "ref-hydrate-1";
    const refItem = {
      uid: refUid,
      sessionKey: "local:urev",
      source: "diff",
      title: "src/alpha.ts (new L2 · @)",
      text: "export function compute(x: number) {",
      note: "Check edge cases",
      pane: "jj",
      anchor: "@ · src/alpha.ts new L2",
      diff: {
        filePath: "src/alpha.ts",
        side: "new",
        startLine: 2,
        endLine: 2,
        revLabel: "@",
        workspace: null,
        resolvedFromCommit: "aaa111",
        resolvedToCommit: "bbb222",
        quote: "export function compute(x: number) {",
        beforeText: "export const header = true;",
        afterText: "  const doubled = x * 2;",
      },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };

    await page.addInitScript(
      ({ item }) => {
        localStorage.setItem(
          "pt:references:local:urev",
          JSON.stringify([item]),
        );
        localStorage.setItem(
          "pt:draft:local:urev",
          JSON.stringify({
            parts: ["Keep this prose intact ", item],
            images: [],
          }),
        );
      },
      { item: refItem },
    );

    const currentDiff: Record<string, unknown> = makeDiffDocV1();
    await setupMock(page, () => currentDiff);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();
    await expect(composer).toContainText("Keep this prose intact");
    await expect(composer.locator(".chip")).toHaveCount(1);

    const storedDraft = await page.evaluate(() =>
      localStorage.getItem("pt:draft:local:urev"),
    );
    expect(storedDraft).toContain("Keep this prose intact");
  });

  test("mixed deletion/addition selection derives exclusively from effective side and does not go stale", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const mixedDoc = {
      spec_label: "@",
      resolved_from_commit: "aaa111",
      resolved_to_commit: "bbb222",
      files: [
        {
          path: "src/mixed.ts",
          status: "modified",
          mode_changed: false,
          additions: 2,
          deletions: 1,
          hunks: [
            {
              header: "@@ -1,3 +1,4 @@",
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: "const start = 0;" },
                { kind: "del", old_line: 2, new_line: null, text: "const oldVal = 1;" },
                { kind: "add", old_line: null, new_line: 2, text: "const newVal = 2;" },
                { kind: "add", old_line: null, new_line: 3, text: "const extraVal = 3;" },
                { kind: "context", old_line: 3, new_line: 4, text: "const end = 9;" },
              ],
            },
          ],
        },
      ],
    };

    await setupMock(page, () => mixedDoc);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const mixedFile = diffPane.locator('[data-diff-file="src/mixed.ts"]');
    await expect(mixedFile).toBeVisible();

    const delLineNum = mixedFile
      .locator('.diff-line.del[data-diff-line="2"] .ln-old')
      .first();
    const addLine3Num = mixedFile
      .locator('.diff-line.add[data-diff-line="3"] .ln-new')
      .first();
    const boxDel = await delLineNum.boundingBox();
    const boxAdd = await addLine3Num.boundingBox();
    if (!boxDel || !boxAdd) throw new Error("Missing mixed line boxes");

    await page.mouse.move(boxDel.x + boxDel.width / 2, boxDel.y + boxDel.height / 2);
    await page.mouse.down();
    await page.mouse.move(boxAdd.x + boxAdd.width / 2, boxAdd.y + boxAdd.height / 2, {
      steps: 5,
    });
    await page.mouse.up();

    const form = mixedFile.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await expect(form.locator("[data-diff-range-badge]")).toContainText("new L2–L3");
    await expect(form.locator("[data-diff-range-badge]")).toContainText("2 lines");

    await form.locator("textarea").fill("Verify new values");
    await form.getByRole("button", { name: "Add to prompt" }).click();
    await expect(form).toHaveCount(0);

    // Re-run diff fetch to trigger reanchorDiffReferences.
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });

    const tray = diffPane.locator("[data-diff-review-tray]");
    const item = tray.locator("[data-review-tray-item]").first();
    await expect(item).toBeVisible();
    await expect(item.locator("[data-review-tray-location]")).toContainText(
      "src/mixed.ts · new L2–L3",
    );
    await expect(item.locator("[data-diff-ref-stale]")).toHaveCount(0);

    const storedRefs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("pt:references:local:urev") || "[]"),
    );
    expect(storedRefs).toHaveLength(1);
    expect(storedRefs[0].diff.quote).toBe("const newVal = 2;\nconst extraVal = 3;");
    expect(storedRefs[0].diff.quote).not.toContain("oldVal");
    expect(storedRefs[0].stale).toBeFalsy();
  });

  test("cross-hunk drag stays constrained to starting hunk and contiguous-only re-anchoring rejects cross-gap quotes", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const twoHunkDoc = {
      spec_label: "@",
      resolved_from_commit: "aaa111",
      resolved_to_commit: "bbb222",
      files: [
        {
          path: "src/gapped.ts",
          status: "modified",
          mode_changed: false,
          additions: 2,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,2 +1,3 @@",
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: "const h1a = 1;" },
                { kind: "add", old_line: null, new_line: 2, text: "const h1b = 2;" },
                { kind: "context", old_line: 2, new_line: 3, text: "const h1End = 3;" },
              ],
            },
            {
              header: "@@ -50,2 +51,3 @@",
              lines: [
                { kind: "context", old_line: 50, new_line: 51, text: "const h2Start = 51;" },
                { kind: "add", old_line: null, new_line: 52, text: "const h2b = 52;" },
                { kind: "context", old_line: 51, new_line: 53, text: "const h2c = 53;" },
              ],
            },
          ],
        },
      ],
    };

    // Seed a reference whose quote spans across the omitted gap between hunk 0 L3 and hunk 1 L51.
    await page.addInitScript(() => {
      localStorage.setItem(
        "pt:references:local:urev",
        JSON.stringify([
          {
            uid: "ref-cross-gap",
            sessionKey: "local:urev",
            source: "diff",
            title: "src/gapped.ts (new L3–L51 · @)",
            text: "const h1End = 3;\nconst h2Start = 51;",
            note: "Should be stale across gap",
            pane: "jj",
            anchor: "@ · src/gapped.ts new L3–L51",
            diff: {
              filePath: "src/gapped.ts",
              side: "new",
              startLine: 3,
              endLine: 51,
              revLabel: "@",
              workspace: null,
              resolvedFromCommit: "aaa111",
              resolvedToCommit: "bbb222",
              quote: "const h1End = 3;\nconst h2Start = 51;",
            },
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
        ]),
      );
    });

    await setupMock(page, () => twoHunkDoc);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const gappedFile = diffPane.locator('[data-diff-file="src/gapped.ts"]');
    await expect(gappedFile).toBeVisible();

    // Contiguous-only re-anchoring must mark the cross-gap quote Stale.
    const tray = diffPane.locator("[data-diff-review-tray]");
    await expect(
      tray.locator("[data-review-tray-item]").first().locator("[data-diff-ref-stale]"),
    ).toBeVisible();

    // Drag from hunk 0 L2 down to hunk 1 L51 (idx 0 in hunk 1).
    const h0Line2 = gappedFile.locator('.diff-line[data-diff-line="2"] .ln-new').first();
    const h1Line51 = gappedFile.locator('.diff-line[data-diff-line="51"] .ln-new').first();
    const b0 = await h0Line2.boundingBox();
    const b1 = await h1Line51.boundingBox();
    if (!b0 || !b1) throw new Error("Missing hunk line boxes");

    await page.mouse.move(b0.x + b0.width / 2, b0.y + b0.height / 2);
    await page.mouse.down();
    await page.mouse.move(b1.x + b1.width / 2, b1.y + b1.height / 2, { steps: 6 });
    await page.mouse.up();

    const form = gappedFile.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    // Should NOT have jumped to hunk 0 idx 0 (L1..L2); stays constrained to L2..L3 (or L2).
    await form.locator("[data-diff-quote-btn]").click();
    await expect(form).toHaveCount(0);

    const refs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("pt:references:local:urev") || "[]"),
    );
    const added = refs.find((r: { uid: string }) => r.uid !== "ref-cross-gap");
    expect(added).toBeTruthy();
    // Line 1 (h1a) must NOT be quoted when dragging downward from L2 into hunk 1.
    expect(added.diff.quote).not.toContain("h1a");
    expect(added.diff.quote).not.toContain("h2Start");
  });

  test("point-and-comment inside DiffViewer produces structured DiffAnchor integrated with Review Tray", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const currentDiff: Record<string, unknown> = makeDiffDocV1();
    await setupMock(page, () => currentDiff);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    await expect(alphaFile).toBeVisible();

    // Activate point-and-comment mode and click line 2 in src/alpha.ts.
    await page.evaluate(() => window.dispatchEvent(new Event("pt-point")));
    const line2Text = alphaFile.locator('.diff-line[data-diff-line="2"] .diff-text').first();
    await line2Text.click();

    const pin = page.locator(".pin.pin-editing");
    await expect(pin).toBeVisible();
    await pin.getByLabel("Reference comment").fill("Pointed diff comment");
    await pin.getByRole("button", { name: "Add to draft" }).click();
    await expect(pin).toHaveCount(0);

    // Must appear in Review Tray with structured location and in localStorage with DiffAnchor.
    const tray = diffPane.locator("[data-diff-review-tray]");
    await expect(tray).toBeVisible();
    await expect(tray.locator("[data-review-tray-item]")).toHaveCount(1);
    await expect(tray.locator("[data-review-tray-location]").first()).toContainText(
      "src/alpha.ts · new L2",
    );

    const refs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("pt:references:local:urev") || "[]"),
    );
    expect(refs).toHaveLength(1);
    expect(refs[0].source).toBe("diff");
    expect(refs[0].diff).toMatchObject({
      filePath: "src/alpha.ts",
      side: "new",
      startLine: 2,
      endLine: 2,
      revLabel: "@",
    });
  });

  test("ctx re-anchoring does not collide with del lines sharing the same line number", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    // Construct a diff where a deletion has old_line === 3 and a context line has new_line === 3.
    const diffWithDelCtxOverlap = () => ({
      vcs: "jj",
      spec_label: "@",
      resolved_from_commit: "aaa11111",
      resolved_to_commit: "bbb22222",
      commits: [],
      files: [
        {
          path: "src/overlap.ts",
          old_path: null,
          status: "modified",
          is_binary: false,
          too_large: false,
          additions: 0,
          deletions: 2,
          hunks: [
            {
              header: "@@ -1,5 +1,3 @@",
              old_start: 1,
              old_count: 5,
              new_start: 1,
              new_count: 3,
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: "const header = 1;" },
                { kind: "del", old_line: 2, new_line: null, text: "const removedA = 2;" },
                { kind: "del", old_line: 3, new_line: null, text: "const removedB = 3;" },
                { kind: "context", old_line: 4, new_line: 2, text: "const mid = 2;" },
                { kind: "context", old_line: 5, new_line: 3, text: "const targetCtx = 3;" },
              ],
            },
          ],
        },
      ],
    });

    let currentDiff: Record<string, unknown> = diffWithDelCtxOverlap();
    await setupMock(page, () => currentDiff);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const file = diffPane.locator('[data-diff-file="src/overlap.ts"]');
    await expect(file).toBeVisible();

    // Comment on context line new_line === 3 (old_line === 5), which shares line number 3 with del old_line === 3.
    const ctxLine3 = file.locator('.diff-line[data-diff-side="ctx"][data-diff-line="3"]');
    await expect(ctxLine3).toBeVisible();
    await ctxLine3.locator("[data-diff-comment-btn]").click({ force: true });
    const form = file.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await form.locator("textarea").fill("Keep ctx L3 anchored");
    await form.getByRole("button", { name: "Add to prompt" }).click();
    await expect(form).toHaveCount(0);

    const tray = diffPane.locator("[data-diff-review-tray]");
    await expect(tray.locator("[data-review-tray-item]")).toHaveCount(1);

    // Trigger a refresh so reanchorDiffReferences runs against the same diff.
    currentDiff = diffWithDelCtxOverlap();
    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    await expect(tray.locator("[data-review-tray-item]")).toHaveCount(1);
    await expect(tray.locator("[data-diff-ref-stale]")).toHaveCount(0);
    await expect(tray.locator("[data-review-tray-location]").first()).toContainText(
      "src/overlap.ts · ctx L3",
    );
  });

  test("point-and-comment multi-row mixed-side selection in DiffViewer uses side-filtered quote for text", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const currentDiff: Record<string, unknown> = {
      spec_label: "@",
      resolved_from_commit: "aaa111",
      resolved_to_commit: "bbb222",
      files: [
        {
          path: "src/mixed.ts",
          status: "modified",
          mode_changed: false,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "@@ -1,3 +1,3 @@",
              lines: [
                { kind: "context", old_line: 1, new_line: 1, text: "export const header = true;" },
                { kind: "del", old_line: 2, new_line: null, text: "const a = 1;" },
                { kind: "add", old_line: null, new_line: 2, text: "const a = 2;" },
                { kind: "context", old_line: 3, new_line: 3, text: "export const footer = true;" },
              ],
            },
          ],
        },
      ],
    };
    await setupMock(page, () => currentDiff);
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const mixedFile = diffPane.locator('[data-diff-file="src/mixed.ts"]');
    await expect(mixedFile).toBeVisible();

    // Programmatically create a browser selection spanning a deleted row (old L2) and an added row (new L2).
    await mixedFile.evaluate((el) => {
      const delText = el.querySelector('.diff-line[data-diff-side="old"][data-diff-line="2"] .diff-text');
      const addText = el.querySelector('.diff-line[data-diff-side="new"][data-diff-line="2"] .diff-text');
      if (!delText || !addText) throw new Error("Missing del/add rows");
      const range = document.createRange();
      range.setStart(delText, 0);
      range.setEnd(addText, addText.childNodes.length);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const rect = addText.getBoundingClientRect();
      addText.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          clientX: rect.left + 10,
          clientY: rect.top + 5,
        }),
      );
    });

    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).click();
    await pin.getByLabel("Reference comment").fill("Side-filtered selection");
    await pin.getByRole("button", { name: "Add to draft" }).click();
    await expect(pin).toHaveCount(0);

    const refs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("pt:references:local:urev") || "[]"),
    );
    expect(refs).toHaveLength(1);
    expect(refs[0].diff.side).toBe("new");
    // Must match the side-filtered DiffAnchor.quote and NOT contain the deleted line text.
    expect(refs[0].text).toBe(refs[0].diff.quote);
    expect(refs[0].text).toContain("const a = 2;");
    expect(refs[0].text).not.toContain("const a = 1;");
  });
});
