import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "R16 Diff & Live Regressions",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/r16-diff-live",
  project_cwd: "/tmp/r16-diff-live",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:r16",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-r16",
    project_path: "/tmp/r16-diff-live",
    project_name: "r16-diff-live",
    title: "R16 Diff & Live Regressions",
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

function makeSubscribeView() {
  return {
    session_key: "local:r16",
    daemon_epoch: "epoch-1",
    cursor: "1",
    header: BASE_HEADER,
    transcript: [
      {
        kind: "turn",
        turn_id: "turn-r16-1",
        generation: 1,
        prompt_id: "p-r16-1",
        user_prompt: {
          text: "Verify R16 diff and live fixes",
          images_count: 0,
          attachments: [],
        },
        activity_groups: [],
        pre_answer_prose: [],
        final_answer_markdown: "Ready.",
        completion: { state: "completed_collapsed", duration_ms: 80 },
        started_at_ms: Date.now() - 1000,
        ended_at_ms: Date.now() - 920,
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
}

async function setupDiffMock(
  page: Page,
  handlers: {
    getDiffDoc: () => Record<string, unknown>;
    getFileLines?: (req: {
      path: string;
      start_line: number;
      end_line: number;
    }) => { lines: string[] };
  },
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
        data = makeSubscribeView();
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:r16", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_vcs_diff") {
        data = handlers.getDiffDoc();
      } else if (req.type === "get_vcs_file_lines") {
        data = handlers.getFileLines
          ? handlers.getFileLines(req)
          : { lines: [] };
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

test.describe("R16 DiffViewer, CommentEditor, and live.ts regressions", () => {
  test("selecting, cancelling, and submitting a diff comment preserves viewed files, collapsed files, and expanded context", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await setupDiffMock(page, {
      getDiffDoc: () => ({
        spec_label: "@",
        resolved_from_commit: "aaa111",
        resolved_to_commit: "bbb222",
        files: [
          {
            path: "src/alpha.ts",
            status: "modified",
            mode_changed: false,
            additions: 1,
            deletions: 0,
            hunks: [
              {
                header: "@@ -10,2 +10,3 @@",
                lines: [
                  {
                    kind: "context",
                    old_line: 10,
                    new_line: 10,
                    text: "export const a10 = 10;",
                  },
                  {
                    kind: "add",
                    old_line: null,
                    new_line: 11,
                    text: "export const a11 = 11;",
                  },
                  {
                    kind: "context",
                    old_line: 11,
                    new_line: 12,
                    text: "export const a12 = 12;",
                  },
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
                  {
                    kind: "context",
                    old_line: 1,
                    new_line: 1,
                    text: "export const b1 = 1;",
                  },
                  {
                    kind: "add",
                    old_line: null,
                    new_line: 2,
                    text: "export const b2 = 2;",
                  },
                  {
                    kind: "context",
                    old_line: 2,
                    new_line: 3,
                    text: "export const b3 = 3;",
                  },
                ],
              },
            ],
          },
        ],
      }),
      getFileLines: (req) => {
        const lines: string[] = [];
        for (let ln = req.start_line; ln <= req.end_line; ln += 1) {
          lines.push(`// expanded line ${ln}`);
        }
        return { lines };
      },
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    const betaFile = diffPane.locator('[data-diff-file="src/beta.ts"]');
    await expect(alphaFile).toBeVisible();
    await expect(betaFile).toBeVisible();

    // Mark src/beta.ts as viewed (which also collapses it).
    const betaViewed = betaFile.locator(
      'input[data-diff-viewed-checkbox="src/beta.ts"]',
    );
    await betaViewed.check();
    await expect(betaViewed).toBeChecked();
    await expect(
      betaFile.locator('[data-diff-file-body="src/beta.ts"]'),
    ).toHaveCount(0);

    // Expand context above hunk 0 in src/alpha.ts.
    const expandBtn = alphaFile
      .locator('[data-diff-expand-all="src/alpha.ts:0"], [data-diff-expand="src/alpha.ts:0"]')
      .first();
    await expect(expandBtn).toBeVisible();
    await expandBtn.click();
    const expandedBlock = alphaFile.locator(
      '[data-diff-expanded-context="src/alpha.ts:0"]',
    );
    await expect(expandedBlock).toBeVisible();
    await expect(expandedBlock).toContainText("// expanded line 5");

    // 1. Select an expanded context line -> viewed, collapsed, and expanded context must persist!
    const expandedLineBtn = expandedBlock
      .locator('.diff-line[data-diff-line="5"] [data-diff-comment-btn]')
      .first();
    await expandedLineBtn.click({ force: true });

    const commentForm = alphaFile.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await expect(betaViewed).toBeChecked();
    await expect(
      betaFile.locator('[data-diff-file-body="src/beta.ts"]'),
    ).toHaveCount(0);
    await expect(expandedBlock).toBeVisible();

    // 2. Cancel the comment -> viewed, collapsed, and expanded context must persist!
    await commentForm.getByRole("button", { name: "Cancel" }).click();
    await expect(commentForm).toHaveCount(0);
    await expect(betaViewed).toBeChecked();
    await expect(
      betaFile.locator('[data-diff-file-body="src/beta.ts"]'),
    ).toHaveCount(0);
    await expect(expandedBlock).toBeVisible();

    // 3. Re-select expanded context line and submit -> viewed, collapsed, expanded context persist & comment is added!
    await expandedLineBtn.click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Comment on expanded context");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    await expect(betaViewed).toBeChecked();
    await expect(
      betaFile.locator('[data-diff-file-body="src/beta.ts"]'),
    ).toHaveCount(0);
    await expect(expandedBlock).toBeVisible();
    await expect(
      diffPane.locator("[data-review-tray-note]", {
        hasText: "Comment on expanded context",
      }),
    ).toBeVisible();
  });

  test("refreshed diff changing line text or removing start of multiline selection closes mismatched selection while retaining unsent note", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    type DocVariant = "initial" | "start_removed" | "text_changed";
    let variant: DocVariant = "initial";

    const buildDoc = () => {
      if (variant === "start_removed") {
        // Line 4 (ending line) still exists with the same line number and text,
        // but line 2 (start of multiline 2..4 selection) is no longer in the hunk.
        return {
          spec_label: "@",
          resolved_from_commit: "aaa111",
          resolved_to_commit: "bbb333",
          files: [
            {
              path: "src/alpha.ts",
              status: "modified",
              mode_changed: false,
              additions: 2,
              deletions: 0,
              hunks: [
                {
                  header: "@@ -2,2 +3,3 @@",
                  lines: [
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 3,
                      text: "export const a2 = 2;",
                    },
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 4,
                      text: "export const a3 = 3;",
                    },
                    {
                      kind: "context",
                      old_line: 3,
                      new_line: 5,
                      text: "export const a4 = 4;",
                    },
                  ],
                },
              ],
            },
          ],
        };
      }
      if (variant === "text_changed") {
        // Line 3 keeps the same line number, but its text changed.
        return {
          spec_label: "@",
          resolved_from_commit: "aaa111",
          resolved_to_commit: "bbb444",
          files: [
            {
              path: "src/alpha.ts",
              status: "modified",
              mode_changed: false,
              additions: 3,
              deletions: 0,
              hunks: [
                {
                  header: "@@ -1,2 +1,5 @@",
                  lines: [
                    {
                      kind: "context",
                      old_line: 1,
                      new_line: 1,
                      text: "export const a0 = 0;",
                    },
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 2,
                      text: "export const a1 = 1;",
                    },
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 3,
                      text: "export const a2 = 999;",
                    },
                    {
                      kind: "add",
                      old_line: null,
                      new_line: 4,
                      text: "export const a3 = 3;",
                    },
                    {
                      kind: "context",
                      old_line: 2,
                      new_line: 5,
                      text: "export const a4 = 4;",
                    },
                  ],
                },
              ],
            },
          ],
        };
      }
      return {
        spec_label: "@",
        resolved_from_commit: "aaa111",
        resolved_to_commit: "bbb222",
        files: [
          {
            path: "src/alpha.ts",
            status: "modified",
            mode_changed: false,
            additions: 3,
            deletions: 0,
            hunks: [
              {
                header: "@@ -1,2 +1,5 @@",
                lines: [
                  {
                    kind: "context",
                    old_line: 1,
                    new_line: 1,
                    text: "export const a0 = 0;",
                  },
                  {
                    kind: "add",
                    old_line: null,
                    new_line: 2,
                    text: "export const a1 = 1;",
                  },
                  {
                    kind: "add",
                    old_line: null,
                    new_line: 3,
                    text: "export const a2 = 2;",
                  },
                  {
                    kind: "add",
                    old_line: null,
                    new_line: 4,
                    text: "export const a3 = 3;",
                  },
                  {
                    kind: "context",
                    old_line: 2,
                    new_line: 5,
                    text: "export const a4 = 4;",
                  },
                ],
              },
            ],
          },
        ],
      };
    };

    await setupDiffMock(page, { getDiffDoc: buildDoc });
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const alphaFile = diffPane.locator('[data-diff-file="src/alpha.ts"]');
    await expect(alphaFile).toBeVisible();

    const triggerRefresh = async () => {
      await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
        (f as HTMLFormElement).requestSubmit();
      });
    };

    const dragLines2To4 = async () => {
      const line2 = alphaFile
        .locator('.diff-line[data-diff-line="2"] .ln-new')
        .first();
      const line4 = alphaFile
        .locator('.diff-line[data-diff-line="4"] .ln-new')
        .first();
      const b2 = await line2.boundingBox();
      const b4 = await line4.boundingBox();
      if (!b2 || !b4) throw new Error("Missing line bounding boxes");
      await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
      await page.mouse.down();
      await page.mouse.move(b4.x + b4.width / 2, b4.y + b4.height / 2, {
        steps: 4,
      });
      await page.mouse.up();
    };

    // Part A: Multiline selection 2..4, then refresh removes start line 2 while retaining end line 4.
    await dragLines2To4();
    const form = alphaFile.locator("[data-diff-comment-form]");
    await expect(form).toBeVisible();
    await expect(form).toHaveAttribute("data-diff-selection-lines", "3");
    await form.locator("textarea").fill("Unsent multiline note");

    variant = "start_removed";
    await triggerRefresh();
    await expect(form).toHaveCount(0);

    // Restoring the original hunk and re-selecting 2..4 restores the retained unsent note.
    variant = "initial";
    await triggerRefresh();
    await expect(
      alphaFile.locator('.diff-line[data-diff-line="2"]'),
    ).toBeVisible();
    await dragLines2To4();
    await expect(form).toBeVisible();
    await expect(form.locator("textarea")).toHaveValue("Unsent multiline note");
    await form.getByRole("button", { name: "Cancel" }).click();
    await expect(form).toHaveCount(0);

    // Part B: Single-line selection on line 3, then refresh changes line 3's text at same line number.
    const line3Btn = alphaFile
      .locator('.diff-line[data-diff-line="3"] [data-diff-comment-btn]')
      .first();
    await line3Btn.click({ force: true });
    await expect(form).toBeVisible();
    await form.locator("textarea").fill("Unsent single-line note");

    variant = "text_changed";
    await triggerRefresh();
    await expect(alphaFile).toContainText("export const a2 = 999;");
    await expect(form).toHaveCount(0);

    // Restoring original line 3 text and reopening line 3 restores the retained note.
    variant = "initial";
    await triggerRefresh();
    await expect(alphaFile).toContainText("export const a2 = 2;");
    await line3Btn.click({ force: true });
    await expect(form).toBeVisible();
    await expect(form.locator("textarea")).toHaveValue(
      "Unsent single-line note",
    );
  });

  test("CommentEditor does not steal focus or jump caret on refresh or virtualized scroll remount", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const bigLines = Array.from({ length: 260 }, (_, idx) => ({
      kind: idx % 5 === 0 ? "add" : "context",
      old_line: idx % 5 === 0 ? null : idx + 1,
      new_line: idx + 1,
      text: `export const line_${idx + 1} = ${idx + 1};`,
    }));

    await setupDiffMock(page, {
      getDiffDoc: () => ({
        spec_label: "@",
        resolved_from_commit: "aaa111",
        resolved_to_commit: "bbb222",
        files: [
          {
            path: "src/big.ts",
            status: "modified",
            mode_changed: false,
            additions: 52,
            deletions: 0,
            hunks: [
              {
                header: "@@ -1,208 +1,260 @@",
                lines: bigLines,
              },
            ],
          },
        ],
      }),
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto("/");

    const diffPane = await openDiffPane(page);
    const bigFile = diffPane.locator('[data-diff-file="src/big.ts"]');
    await expect(bigFile).toBeVisible();
    await expect(
      bigFile.locator('[data-diff-virtualized="true"]'),
    ).toBeVisible();

    // Open comment on line 10 (explicit activation -> autofocuses).
    const line10Btn = bigFile
      .locator('.diff-line[data-diff-line="10"] [data-diff-comment-btn]')
      .first();
    await line10Btn.click({ force: true });

    const editor = bigFile.locator("textarea[data-diff-comment-input]");
    await expect(editor).toBeVisible();
    await expect(editor).toBeFocused();
    await editor.fill("hello world");

    // Place caret at index 5 ("hello| world").
    await editor.evaluate((el) => {
      (el as HTMLTextAreaElement).setSelectionRange(5, 5);
    });

    // 1. Small scroll within virtual window: row identity stays stable, focus & caret stay at 5.
    const scroller = diffPane.locator(".diff-main");
    await scroller.evaluate((el) => {
      el.scrollTop = 66;
      el.dispatchEvent(new Event("scroll"));
    });
    await page.waitForTimeout(80);
    await expect(editor).toBeFocused();
    const caretAfterSmallScroll = await editor.evaluate((el) => ({
      start: (el as HTMLTextAreaElement).selectionStart,
      end: (el as HTMLTextAreaElement).selectionEnd,
    }));
    expect(caretAfterSmallScroll).toEqual({ start: 5, end: 5 });

    // 2. Move focus to another control (e.g. diff preset button), then refresh diff:
    //    preserved CommentEditor must NOT steal focus!
    const otherFocusTarget = diffPane.locator("[data-diff-preset]");
    await otherFocusTarget.focus();
    await expect(otherFocusTarget).toBeFocused();

    await diffPane.locator("[data-diff-compare-bar]").evaluate((f) => {
      (f as HTMLFormElement).requestSubmit();
    });
    await expect(editor).toBeVisible();
    await page.waitForTimeout(80);
    await expect(otherFocusTarget).toBeFocused();
    await expect(editor).not.toBeFocused();

    // 3. Scroll far down so line 10 unmounts from virtual window, then scroll back to top
    //    so line 10 & CommentEditor remount: focus must NOT be stolen!
    await scroller.evaluate((el) => {
      el.scrollTop = 4500;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(editor).toHaveCount(0);

    await otherFocusTarget.focus();
    await expect(otherFocusTarget).toBeFocused();

    await scroller.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue("hello world");
    await page.waitForTimeout(80);
    await expect(otherFocusTarget).toBeFocused();
    await expect(editor).not.toBeFocused();
  });

  test("delayed initial bootstrap respects disposal & hosts_updated epoch, and savePrefs rolls back on failure unless superseded", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    // Navigate to app shell with a trivial mock so Vite serves ES modules on the same origin.
    await setupDiffMock(page, {
      getDiffDoc: () => ({
        spec_label: "@",
        resolved_from_commit: "a",
        resolved_to_commit: "b",
        files: [],
      }),
    });
    await page.goto("/");

    const result = await page.evaluate(async () => {
      // Install a controlled mock Tauri bridge so we can deterministically control
      // multiple overlapping live() calls, disposal, events, and save_preferences failures.
      type ListenerFn = (ev: { payload: unknown }) => void;
      const listeners = new Map<number, ListenerFn>();
      let nextListenerId = 1;
      let bootCallIndex = 0;

      const deferredBoots: Array<{
        resolve: (v: unknown) => void;
        reject: (e: unknown) => void;
      }> = [];
      const deferredPrefSaves: Array<{
        patch: Record<string, unknown>;
        resolve: (v: unknown) => void;
        reject: (e: unknown) => void;
      }> = [];
      const keySyncRpcCalls: Array<{
        bootOwner: number;
        patch: Record<string, unknown>;
      }> = [];

      const emitBridgeEvent = (payload: unknown) => {
        for (const fn of [...listeners.values()]) {
          fn({ payload });
        }
      };

      const win = window as unknown as Record<string, unknown>;
      const prevTauriInternals = win.__TAURI_INTERNALS__;
      const prevTauriEventInternals = win.__TAURI_EVENT_PLUGIN_INTERNALS__;

      win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener: (_event: string, id: number) => {
          listeners.delete(id);
        },
      };
      win.__TAURI_INTERNALS__ = {
        transformCallback: (cb: ListenerFn) => {
          const id = nextListenerId++;
          listeners.set(id, cb);
          return id;
        },
        unregisterCallback: (id: number) => {
          listeners.delete(id);
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          if (cmd === "plugin:event|listen") {
            return args.handler as number;
          }
          if (cmd === "plugin:event|unlisten") {
            listeners.delete(args.eventId as number);
            return null;
          }
          if (cmd === "pt_rpc") {
            const req = args.req as Record<string, unknown>;
            if (req.type === "get_bootstrap") {
              bootCallIndex += 1;
              const owner = bootCallIndex;
              return new Promise((resolve, reject) => {
                deferredBoots.push({
                  resolve: (data) => resolve({ ok: true, data }),
                  reject,
                });
                void owner;
              });
            }
            if (req.type === "save_preferences") {
              const patch = (req.preferences ?? {}) as Record<string, unknown>;
              if ("keymap_overrides" in patch) {
                keySyncRpcCalls.push({ bootOwner: bootCallIndex, patch });
                return { ok: true, data: { saved: true } };
              }
              return new Promise((resolve, reject) => {
                deferredPrefSaves.push({
                  patch,
                  resolve: () => resolve({ ok: true, data: { saved: true } }),
                  reject: (msg) =>
                    resolve({
                      ok: false,
                      error: { code: "io_error", message: String(msg) },
                    }),
                });
              });
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };

      try {
        const livePath = "/src/live.ts";
        const keysPath = "/src/keys.ts";
        const { live } = (await import(/* @vite-ignore */ livePath)) as typeof import("../src/live");
        const { rebind, keyOverrides } = (await import(/* @vite-ignore */ keysPath)) as typeof import("../src/keys");

        // --- Scenario A: Delayed initial bootstrap after disposal ---
        const p1 = live();
        // Wait for Client 1's get_bootstrap to be in flight.
        while (deferredBoots.length < 1) {
          await new Promise((r) => setTimeout(r, 5));
        }

        // Start Client 2, which disposes Client 1 before Client 1's bootstrap resolves.
        const p2 = live();
        while (deferredBoots.length < 2) {
          await new Promise((r) => setTimeout(r, 5));
        }

        // Emit an intervening hosts_updated event while Client 2's initial bootstrap is in flight!
        emitBridgeEvent({
          type: "hosts_updated",
          hosts: [
            {
              host_id: "ssh:fresh",
              label: "fresh",
              is_local: false,
              ssh_target: "fresh",
              connection_state: "connected",
              last_error: null,
            },
          ],
        });

        // Resolve Client 2's bootstrap with stale host list & Client 2 preferences.
        deferredBoots[1]!.resolve({
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "ssh:stale",
              label: "stale",
              is_local: false,
              ssh_target: "stale",
              connection_state: "connected",
              last_error: null,
            },
          ],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: {
              theme_id: "dark",
              font_size_px: 13,
              keymap_overrides: { zoom: ["Ctrl+Shift+KeyJ"] },
              ssh_hosts: [],
            },
          },
        });
        const client2 = await p2;

        // Verify intervening hosts_updated was NOT overwritten by Client 2's stale initial bootstrap.
        const hostsAfterBoot2 = (client2.hosts?.() ?? []).map((h) => h.host_id);

        // Now resolve Client 1's delayed bootstrap with conflicting stale keymap_overrides!
        deferredBoots[0]!.resolve({
          sessions: [],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: {
              theme_id: "stale-client1-theme",
              keymap_overrides: { zoom: ["Ctrl+Shift+KeyX"] },
              ssh_hosts: [],
            },
          },
        });

        let p1Error: string | null = null;
        try {
          await p1;
        } catch (err) {
          p1Error = String(err);
        }

        // Verify Client 1 did NOT overwrite shared keyOverrides!
        const overridesAfterDisposedBoot1 = { ...keyOverrides() };

        // Trigger keySync and verify it still works (Client 2's callback wasn't clobbered).
        rebind("zoom", "Ctrl+Shift+KeyK");

        // --- Scenario B: savePrefs rollback & error propagation ---
        // 1. Single failing savePrefs rolls back and rejects.
        const failSave1 = client2.savePrefs({ font_size_px: 16 });
        const optimisticFontSize = client2.preferences?.().font_size_px;
        while (deferredPrefSaves.length < 1) {
          await new Promise((r) => setTimeout(r, 5));
        }
        deferredPrefSaves[0]!.reject("disk full");

        let save1Error: string | null = null;
        try {
          await failSave1;
        } catch (err) {
          save1Error = String(err);
        }
        const rolledBackFontSize = client2.preferences?.().font_size_px;

        // 2. Concurrent edits: Call 1 sets { theme_id: "light", font_size_px: 18 },
        //    Call 2 supersedes theme_id with { theme_id: "solarized" } and succeeds,
        //    then Call 1 fails -> theme_id stays "solarized", font_size_px rolls back to 13!
        const concurrent1 = client2.savePrefs({
          theme_id: "light",
          font_size_px: 18,
        });
        while (deferredPrefSaves.length < 2) {
          await new Promise((r) => setTimeout(r, 5));
        }
        const concurrent2 = client2.savePrefs({ theme_id: "solarized" });
        while (deferredPrefSaves.length < 3) {
          await new Promise((r) => setTimeout(r, 5));
        }
        deferredPrefSaves[2]!.resolve({});
        await concurrent2;

        deferredPrefSaves[1]!.reject("permission denied");
        let concurrent1Error: string | null = null;
        try {
          await concurrent1;
        } catch (err) {
          concurrent1Error = String(err);
        }

        const finalPrefs = { ...client2.preferences?.() };

        return {
          hostsAfterBoot2,
          p1Error,
          overridesAfterDisposedBoot1,
          keySyncCount: keySyncRpcCalls.length,
          optimisticFontSize,
          save1Error,
          rolledBackFontSize,
          concurrent1Error,
          finalPrefs,
        };
      } finally {
        if (prevTauriInternals === undefined) {
          delete win.__TAURI_INTERNALS__;
        } else {
          win.__TAURI_INTERNALS__ = prevTauriInternals;
        }
        if (prevTauriEventInternals === undefined) {
          delete win.__TAURI_EVENT_PLUGIN_INTERNALS__;
        } else {
          win.__TAURI_EVENT_PLUGIN_INTERNALS__ = prevTauriEventInternals;
        }
      }
    });

    expect(result.hostsAfterBoot2).toEqual(["ssh:fresh"]);
    expect(result.p1Error).toContain("disposed");
    expect(result.overridesAfterDisposedBoot1).toEqual({
      zoom: ["Ctrl+Shift+KeyJ"],
    });
    expect(result.keySyncCount).toBeGreaterThanOrEqual(1);

    expect(result.optimisticFontSize).toBe(16);
    expect(result.save1Error).toContain("disk full");
    expect(result.rolledBackFontSize).toBe(13);

    expect(result.concurrent1Error).toContain("permission denied");
    expect(result.finalPrefs.theme_id).toBe("solarized");
    expect(result.finalPrefs.font_size_px).toBe(13);
  });
});
