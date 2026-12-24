import { expect, test, type Page } from "@playwright/test";

const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

const SESSION_A = {
  session_key: "local:ui2-alpha",
  host_id: "local",
  remote_host_label: null,
  session_id: "ui2-alpha",
  project_path: "/tmp/polytome-ui2",
  project_name: "polytome-ui2",
  title: "UI2 Alpha",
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

const SESSION_B = {
  ...SESSION_A,
  session_key: "local:ui2-beta",
  session_id: "ui2-beta",
  title: "UI2 Beta",
};

type TurnSpec = {
  turn_id: string;
  prompt_id: string;
  prompt: string;
  answer: string;
};

function makeSnapshot(
  session: typeof SESSION_A,
  turns: TurnSpec[],
  opts?: { hasOlderHistory?: boolean; oldestToken?: string | null },
) {
  return {
    session_key: session.session_key,
    daemon_epoch: "epoch-ui2",
    cursor: String(turns.length),
    header: {
      title: session.title,
      title_is_manual: false,
      starred: false,
      cwd: session.project_path,
      project_cwd: session.project_path,
      active_model: "anthropic/claude-4",
      permission_monitor: "ask",
      active_facet: "execute",
    },
    catalog: {
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      facets: [{ name: "execute", description: "Execute" }],
      mcp_servers: [],
      slash_commands: [],
    },
    transcript: turns.map((t, idx) => ({
      kind: "turn",
      turn_id: t.turn_id,
      prompt_id: t.prompt_id,
      generation: idx + 1,
      user_prompt: { text: t.prompt },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: t.answer,
      completion: { state: "completed_collapsed", duration_ms: 250 },
    })),
    interrogatives: [],
    attached: {
      jobs: [],
      todos: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    queued_inputs: [],
    queue_revision: 0,
    fyi_updates: [],
    has_older_history: opts?.hasOlderHistory ?? false,
    oldest_history_token: opts?.oldestToken ?? null,
  };
}

function makePrototypeCollisionDiffDoc() {
  const names = ["constructor", "toString", "__proto__"];
  return {
    spec_label: "trunk()..@",
    resolved_from_commit: "aaa111",
    resolved_to_commit: "bbb222",
    commits: [],
    files: names.map((name, idx) => ({
      path: name,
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
              text: `// file ${name}`,
            },
            {
              kind: "add",
              old_line: null,
              new_line: 2,
              text: `export const marker_${idx} = "${name}";`,
            },
            {
              kind: "context",
              old_line: 2,
              new_line: 3,
              text: "// end",
            },
          ],
        },
      ],
    })),
  };
}

test.describe("Astra Frontend Audit #2 regressions (UI2 #3, #9, #11)", () => {
  test("UI2 #3: pending image prep guards prompt history navigation and preserves draft and attachment", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.addInitScript((sessionKey) => {
      localStorage.setItem(
        "pt:prompt-history:" + sessionKey,
        JSON.stringify(["previous prompt one", "previous prompt two"]),
      );
      const origArrayBuffer = Blob.prototype.arrayBuffer;
      const waiters: Array<() => void> = [];
      (window as unknown as Record<string, unknown>).__holdImagePrep = true;
      (window as unknown as Record<string, unknown>).__releaseImagePrep =
        () => {
          (window as unknown as Record<string, unknown>).__holdImagePrep =
            false;
          while (waiters.length) waiters.shift()?.();
        };
      Blob.prototype.arrayBuffer = async function () {
        if (
          this instanceof File &&
          this.type.startsWith("image/") &&
          (window as unknown as Record<string, unknown>).__holdImagePrep
        ) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        return origArrayBuffer.call(this);
      };
    }, SESSION_A.session_key);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            client_epoch: 1,
            sessions: [SESSION_A],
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
          return reply(makeSnapshot(SESSION_A, []));
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await page.keyboard.type("draft with pending image");

    // Start deferred image preparation.
    await page.locator('input[type="file"]').setInputFiles({
      name: "diagram.png",
      mimeType: "image/png",
      buffer: ONE_PX_PNG,
    });
    await expect(page.locator("[data-composer-image-pending]")).toHaveCount(1);

    // Attempt prompt history navigation (ArrowUp and Ctrl+R) while image prep is pending.
    await composer.click();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Control+r");
    await expect(composer).toHaveText("draft with pending image");
    await expect(page.locator("[data-prompt-history-search]")).toHaveCount(0);

    // Resolve deferred image preparation; both original draft text and image must be intact.
    await page.evaluate(() => {
      (
        window as unknown as { __releaseImagePrep: () => void }
      ).__releaseImagePrep();
    });
    await expect(page.locator("[data-composer-image-pending]")).toHaveCount(0);
    await expect(page.locator("[data-composer-image]")).toHaveCount(1);
    await expect(composer).toHaveText("draft with pending image");

    // History navigation now works cleanly and ArrowDown restores both draft text and image.
    await composer.click();
    await page.keyboard.press("ArrowUp");
    await expect(composer).toHaveText("previous prompt two");
    await expect(page.locator("[data-composer-image]")).toHaveCount(0);

    await page.keyboard.press("ArrowDown");
    await expect(composer).toHaveText("draft with pending image");
    await expect(page.locator("[data-composer-image]")).toHaveCount(1);

    expect(pageErrors).toEqual([]);
  });

  test("UI2 #3: pending File.text() import guards prompt history navigation and preserves draft and imported text", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.addInitScript((sessionKey) => {
      localStorage.setItem(
        "pt:prompt-history:" + sessionKey,
        JSON.stringify(["earlier prompt"]),
      );
      const origText = Blob.prototype.text;
      const waiters: Array<() => void> = [];
      (window as unknown as Record<string, unknown>).__holdFileText = true;
      (window as unknown as Record<string, unknown>).__releaseFileText = () => {
        (window as unknown as Record<string, unknown>).__holdFileText = false;
        while (waiters.length) waiters.shift()?.();
      };
      Blob.prototype.text = async function () {
        if (
          this instanceof File &&
          (window as unknown as Record<string, unknown>).__holdFileText
        ) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        return origText.call(this);
      };
    }, SESSION_A.session_key);

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            client_epoch: 1,
            sessions: [SESSION_A],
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
          return reply(makeSnapshot(SESSION_A, []));
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await page.keyboard.type("draft before drop: ");

    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(["imported_payload_xyz"], "notes.txt", {
          type: "text/plain",
        }),
      );
      el.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        }),
      );
    });

    const sendBtn = page.locator("[data-composer-send]");
    await expect(sendBtn).toHaveAttribute("data-importing-files", "true");

    // Attempt ArrowUp while File.text() is still in flight.
    await composer.click();
    await page.keyboard.press("ArrowUp");
    await expect(composer).toHaveText("draft before drop: ");

    // Release File.text(); both original draft and imported text are present.
    await page.evaluate(() => {
      (
        window as unknown as { __releaseFileText: () => void }
      ).__releaseFileText();
    });
    await expect(sendBtn).not.toHaveAttribute("data-importing-files", "true");
    await expect(composer).toContainText("draft before drop:");
    await expect(composer).toContainText("imported_payload_xyz");

    // History navigation then works and restores the full merged draft.
    await composer.click();
    await page.keyboard.press("ArrowUp");
    await expect(composer).toHaveText("earlier prompt");
    await page.keyboard.press("ArrowDown");
    await expect(composer).toContainText("draft before drop:");
    await expect(composer).toContainText("imported_payload_xyz");

    expect(pageErrors).toEqual([]);
  });

  test("UI2 #9: search jump waits for subscriptionReady and highlights fresh target turn instead of stale cached turn", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let betaSubCount = 0;
    let releaseBetaFreshSub: (() => void) | null = null;

    const betaStaleTurns: TurnSpec[] = [
      {
        turn_id: "t-beta-1",
        prompt_id: "prompt-beta-1",
        prompt: "Initial stale turn in beta",
        answer: "Stale cached answer",
      },
    ];
    const betaFreshTurns: TurnSpec[] = [
      ...betaStaleTurns,
      {
        turn_id: "t-beta-2",
        prompt_id: "prompt-beta-2",
        prompt: "Inspect fresh_target_sentinel_99",
        answer: "Fresh answer with fresh_target_sentinel_99",
      },
    ];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            client_epoch: 1,
            sessions: [SESSION_A, SESSION_B],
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
          if (req.session_key === SESSION_A.session_key) {
            return reply(
              makeSnapshot(SESSION_A, [
                {
                  turn_id: "t-alpha-1",
                  prompt_id: "prompt-alpha-1",
                  prompt: "Alpha turn",
                  answer: "Alpha reply",
                },
              ]),
            );
          }
          if (req.session_key === SESSION_B.session_key) {
            betaSubCount += 1;
            if (betaSubCount === 1) {
              return reply(makeSnapshot(SESSION_B, betaStaleTurns));
            }
            // Hold the second subscribe_session so Beta renders its stale cached view first.
            releaseBetaFreshSub = () => {
              reply(makeSnapshot(SESSION_B, betaFreshTurns));
            };
            return;
          }
        }
        if (req.type === "search_conversations") {
          return reply({
            hits: [
              {
                session_id: SESSION_B.session_id,
                session_key: SESSION_B.session_key,
                title: SESSION_B.title,
                project_cwd: SESSION_B.project_path,
                turn_index: 1,
                prompt_id: "prompt-beta-2",
                role: "user",
                snippet: "Inspect fresh_target_sentinel_99",
                matched_text: "fresh_target_sentinel_99",
              },
            ],
            warnings: [],
          });
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");

    // 1. Open Beta first so its stale 1-turn snapshot is cached in client views.
    const rowAlpha = page.locator(".session", { hasText: "UI2 Alpha" });
    const rowBeta = page.locator(".session", { hasText: "UI2 Beta" });
    await expect(rowAlpha).toBeVisible();
    await expect(rowBeta).toBeVisible();

    await rowBeta.click();
    await expect(page.locator('article[data-turn="t-beta-1"]')).toBeVisible();

    // 2. Switch back to Alpha so Beta is cached in the background.
    await rowAlpha.click();
    await expect(page.locator('article[data-turn="t-alpha-1"]')).toBeVisible();

    // 3. Search in Cmd+K and jump to prompt-beta-2 in Beta.
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+KeyK" : "Control+KeyK",
    );
    const palette = page.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    const input = palette.getByRole("combobox", { name: "Search" });
    await input.fill("fresh_target_sentinel_99");

    const textSection = palette.locator('[data-palette-section="text"]');
    await expect(textSection).toBeVisible();
    const hitRow = textSection.locator(".palette-item").first();
    await expect(hitRow).toContainText("UI2 Beta");
    await hitRow.click();

    // 4. Beta's cached turn t-beta-1 is visible while fresh subscribe_session is still pending.
    //    The stale cached turn must NOT be highlighted and the jump must stay pending.
    await expect(page.locator('article[data-turn="t-beta-1"]')).toBeVisible();
    await expect.poll(() => releaseBetaFreshSub !== null).toBe(true);
    await page.waitForTimeout(150);
    await expect(
      page.locator('article[data-turn][data-search-highlight="true"]'),
    ).toHaveCount(0);

    // 5. Deliver the fresh snapshot containing t-beta-2 (prompt-beta-2).
    releaseBetaFreshSub!();

    // 6. Now t-beta-2 must be highlighted (and t-beta-1 must NOT be highlighted).
    await expect(
      page.locator(
        'article[data-turn="t-beta-2"][data-search-highlight="true"]',
      ),
    ).toBeVisible();
    await expect(
      page.locator(
        'article[data-turn="t-beta-1"][data-search-highlight="true"]',
      ),
    ).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("UI2 #11: diff expansion and mark-as-viewed work for files named constructor, toString, and __proto__", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    let diffCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply({
            client_epoch: 1,
            sessions: [SESSION_A],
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
          return reply(makeSnapshot(SESSION_A, []));
        }
        if (req.type === "list_vcs_workspaces") {
          return reply([]);
        }
        if (req.type === "get_vcs_diff") {
          diffCalls += 1;
          return reply(makePrototypeCollisionDiffDoc());
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open Review / Diff pane.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').click();
    const diffPane = page.locator('[data-pane="jj"]');
    await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
      timeout: 15_000,
    });

    const protoNames = ["constructor", "toString", "__proto__"];

    // All three files should start expanded and unviewed (not colliding with Object.prototype).
    await expect(
      diffPane.locator("[data-diff-viewed-progress]"),
    ).toHaveCount(0);

    for (const name of protoNames) {
      const card = diffPane.locator(`[data-diff-file="${name}"]`);
      const toggle = diffPane.locator(`[data-diff-file-toggle="${name}"]`);
      const checkbox = diffPane.locator(
        `[data-diff-viewed-checkbox="${name}"]`,
      );

      await expect(card).toBeVisible();
      await expect(card).toHaveAttribute("data-viewed", "false");
      await expect(checkbox).not.toBeChecked();
      await expect(card.locator(".diff-line.add")).toBeVisible();

      // Collapse and re-expand via the file toggle button.
      await toggle.click();
      await expect(card.locator(".diff-line.add")).toHaveCount(0);
      await toggle.click();
      await expect(card.locator(".diff-line.add")).toBeVisible();
    }

    // Mark each file as viewed and verify progress increments cleanly.
    for (let i = 0; i < protoNames.length; i += 1) {
      const name = protoNames[i];
      const card = diffPane.locator(`[data-diff-file="${name}"]`);
      const checkbox = diffPane.locator(
        `[data-diff-viewed-checkbox="${name}"]`,
      );
      await checkbox.check();
      await expect(checkbox).toBeChecked();
      await expect(card).toHaveAttribute("data-viewed", "true");
      await expect(card.locator(".diff-line.add")).toHaveCount(0);
      await expect(
        diffPane.locator("[data-diff-viewed-progress]"),
      ).toHaveText(`${i + 1}/3 viewed`);
    }

    // Close and reopen the Review/Diff pane so state is reconciled from diffReviewStateCache.
    const diffCallsBeforeReopen = diffCalls;
    await page.locator('[data-tab-close="jj"]').click();
    await expect(diffPane.locator("[data-diff-viewer]")).toHaveCount(0);
    if (!(await page.locator('[data-rs-action="review"]').isVisible())) {
      await page.locator("[data-toggle-drawer]").click();
    }
    await page.locator('[data-rs-action="review"]').click();
    await expect(diffPane.locator("[data-diff-viewer]")).toBeVisible({
      timeout: 15_000,
    });
    await expect.poll(() => diffCalls).toBeGreaterThan(diffCallsBeforeReopen);

    await expect(
      diffPane.locator("[data-diff-viewed-progress]"),
    ).toHaveText("3/3 viewed");
    for (const name of protoNames) {
      const card = diffPane.locator(`[data-diff-file="${name}"]`);
      const checkbox = diffPane.locator(
        `[data-diff-viewed-checkbox="${name}"]`,
      );
      await expect(checkbox).toBeChecked();
      await expect(card).toHaveAttribute("data-viewed", "true");
      await expect(card.locator(".diff-line.add")).toHaveCount(0);
    }

    // Also refresh the diff in place (Compare) and verify __proto__ viewed state still survives.
    const diffCallsBeforeRefresh = diffCalls;
    await diffPane.locator("[data-diff-compare-bar] button[type='submit']").click();
    await expect.poll(() => diffCalls).toBeGreaterThan(diffCallsBeforeRefresh);
    await expect(
      diffPane.locator("[data-diff-viewed-progress]"),
    ).toHaveText("3/3 viewed");
    for (const name of protoNames) {
      const card = diffPane.locator(`[data-diff-file="${name}"]`);
      const checkbox = diffPane.locator(
        `[data-diff-viewed-checkbox="${name}"]`,
      );
      await expect(checkbox).toBeChecked();
      await expect(card).toHaveAttribute("data-viewed", "true");
      await expect(card.locator(".diff-line.add")).toHaveCount(0);
    }

    // Unmark each file as viewed and verify it expands back cleanly.
    for (let i = protoNames.length - 1; i >= 0; i -= 1) {
      const name = protoNames[i];
      const card = diffPane.locator(`[data-diff-file="${name}"]`);
      const checkbox = diffPane.locator(
        `[data-diff-viewed-checkbox="${name}"]`,
      );
      await checkbox.uncheck();
      await expect(checkbox).not.toBeChecked();
      await expect(card).toHaveAttribute("data-viewed", "false");
      await expect(card.locator(".diff-line.add")).toBeVisible();
    }
    await expect(
      diffPane.locator("[data-diff-viewed-progress]"),
    ).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });
});
