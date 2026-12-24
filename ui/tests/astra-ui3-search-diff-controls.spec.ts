import { expect, test } from "@playwright/test";

const ONE_PX_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const SESSION_A = {
  session_key: "local:ui3-alpha",
  host_id: "local",
  remote_host_label: null,
  session_id: "ui3-alpha",
  project_path: "/tmp/polytome-ui3",
  project_name: "polytome-ui3",
  title: "UI3 Alpha",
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

function makeHeader(overrides?: Record<string, unknown>) {
  return {
    title: SESSION_A.title,
    title_is_manual: false,
    starred: false,
    cwd: SESSION_A.project_path,
    project_cwd: SESSION_A.project_path,
    active_model: "anthropic/claude-4",
    permission_monitor: "ask",
    active_facet: "execute",
    ...overrides,
  };
}

function makeTurn(turn_id: string, prompt: string, answer: string, idx: number) {
  return {
    kind: "turn",
    turn_id,
    prompt_id: `prompt-${turn_id}`,
    generation: idx + 1,
    user_prompt: { text: prompt },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: answer,
    completion: { state: "completed_collapsed", duration_ms: 150 },
  };
}

function makeSnapshot(
  transcript: unknown[],
  opts?: {
    hasOlderHistory?: boolean;
    oldestToken?: string | null;
    header?: Record<string, unknown>;
  },
) {
  return {
    session_key: SESSION_A.session_key,
    daemon_epoch: "epoch-ui3",
    cursor: String(transcript.length),
    header: makeHeader(opts?.header),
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
    transcript,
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

function makeBootstrap(sessions = [SESSION_A]) {
  return {
    client_epoch: 1,
    sessions,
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
}

test.describe("Astra Frontend Audit #3 regressions (M8, M9, M13, M14, L1)", () => {
  test("M8 + M9: search jump without promptId loads past lifecycle-only history pages and never clamps to unrelated turns", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const olderTokensRequested: string[] = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply(makeBootstrap());
        }
        if (req.type === "subscribe_session") {
          // Recent window has 2 turns, but older history exists.
          return reply(
            makeSnapshot(
              [
                makeTurn("t-recent-0", "Recent turn zero", "Recent answer zero", 10),
                makeTurn("t-recent-1", "Recent turn one", "Recent answer one", 11),
              ],
              { hasOlderHistory: true, oldestToken: "tok-lifecycle-page" },
            ),
          );
        }
        if (req.type === "load_older_history") {
          olderTokensRequested.push(req.before_token);
          if (req.before_token === "tok-lifecycle-page") {
            // Page 1: only a lifecycle marker (0 new turns!), advancing token to tok-ancient-page.
            return reply({
              prepended_items: [
                {
                  kind: "lifecycle_marker",
                  id: "marker-compact-1",
                  marker_type: "compaction",
                  label: "History compacted",
                },
              ],
              has_older_history: true,
              oldest_history_token: "tok-ancient-page",
            });
          }
          if (req.before_token === "tok-ancient-page") {
            // Page 2: actual turn 0 from conversation origin.
            return reply({
              prepended_items: [
                makeTurn(
                  "t-origin-0",
                  "Original prompt with ancient_needle_xyz",
                  "Original answer",
                  0,
                ),
              ],
              has_older_history: false,
              oldest_history_token: null,
            });
          }
          return reply({
            prepended_items: [],
            has_older_history: false,
            oldest_history_token: null,
          });
        }
        if (req.type === "search_conversations") {
          const q = String(req.query ?? "");
          if (q.includes("ancient_needle_xyz")) {
            return reply({
              hits: [
                {
                  session_id: SESSION_A.session_id,
                  session_key: SESSION_A.session_key,
                  title: SESSION_A.title,
                  project_cwd: SESSION_A.project_path,
                  turn_index: 0,
                  // No prompt_id! Must NOT match t-recent-0 while has_older_history is true.
                  role: "user",
                  snippet: "Original prompt with ancient_needle_xyz",
                  matched_text: "ancient_needle_xyz",
                },
              ],
              warnings: [],
            });
          }
          if (q.includes("missing_ghost_hit")) {
            return reply({
              hits: [
                {
                  session_id: SESSION_A.session_id,
                  session_key: SESSION_A.session_key,
                  title: SESSION_A.title,
                  project_cwd: SESSION_A.project_path,
                  turn_index: 99,
                  role: "user",
                  snippet: "missing_ghost_hit",
                  matched_text: "missing_ghost_hit",
                },
              ],
              warnings: [],
            });
          }
          return reply({ hits: [], warnings: [] });
        }
        if (req.type === "list_historical_sessions") {
          return reply({ sessions: [] });
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    await expect(page.locator('article[data-turn="t-recent-0"]')).toBeVisible();

    // Open Cmd+K and jump to the ancient hit without prompt_id.
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+KeyK" : "Control+KeyK",
    );
    const palette = page.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search" }).fill("ancient_needle_xyz");
    const hit = palette.locator('[data-palette-section="text"] .palette-item').first();
    await expect(hit).toBeVisible();
    await hit.click();

    // Must load past the lifecycle-only page and highlight t-origin-0, NOT t-recent-0.
    await expect(
      page.locator('article[data-turn="t-origin-0"][data-search-highlight="true"]'),
    ).toBeVisible();
    await expect(
      page.locator('article[data-turn="t-recent-0"][data-search-highlight="true"]'),
    ).toHaveCount(0);
    expect(olderTokensRequested).toEqual([
      "tok-lifecycle-page",
      "tok-ancient-page",
    ]);

    // Now test an unmatched out-of-range hit (turn_index: 99) after full history is loaded:
    // it must clear cleanly without clamping to t-recent-1.
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+KeyK" : "Control+KeyK",
    );
    await expect(palette).toBeVisible();
    await palette.getByRole("combobox", { name: "Search" }).fill("missing_ghost_hit");
    const ghostHit = palette.locator('[data-palette-section="text"] .palette-item').first();
    await expect(ghostHit).toBeVisible();
    await ghostHit.click();

    await page.waitForTimeout(150);
    await expect(
      page.locator('article[data-turn="t-recent-1"][data-search-highlight="true"]'),
    ).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("M13: Controls Pin/Unpin button resets when header.starred changes externally", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let sendEvent: ((evt: unknown) => void) | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      sendEvent = (evt: unknown) => {
        ws.send(JSON.stringify({ event: evt }));
      };
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply(makeBootstrap());
        }
        if (req.type === "subscribe_session") {
          return reply(makeSnapshot([]));
        }
        if (req.type === "toggle_star") {
          return reply({ starred: true });
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open session settings popup.
    await page.getByTitle("Open Session settings").click();
    const controls = page.locator("[data-settings-popover]");
    await expect(controls).toBeVisible();

    const pinBtn = controls.getByRole("button", { name: /^(Pin|Unpin)$/ });
    await expect(pinBtn).toHaveText("Pin");

    // Click Pin inside Controls -> optimistic/resolved override shows Unpin.
    await pinBtn.click();
    await expect(pinBtn).toHaveText("Unpin");

    // Simulate authoritative header update: first starred=true, then externally unpinned to starred=false.
    sendEvent!({
      type: "session_header_updated",
      session_key: SESSION_A.session_key,
      header: makeHeader({ starred: true }),
    });
    await expect(pinBtn).toHaveText("Unpin");

    sendEvent!({
      type: "session_header_updated",
      session_key: SESSION_A.session_key,
      header: makeHeader({ starred: false }),
    });
    await expect(pinBtn).toHaveText("Pin");

    expect(pageErrors).toEqual([]);
  });

  test("M14: MarkdownView deduplicates repeated image paths and bounds concurrent fs_read_image RPCs", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const requestedPaths: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const mdContent = [
      "# Images",
      "![dup1](img/dup.png)",
      "![dup2](img/dup.png)",
      "![dup3](img/dup.png)",
      ...Array.from({ length: 7 }, (_, i) => `![u${i}](img/u${i}.png)`),
    ].join("\n\n");

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply(makeBootstrap());
        }
        if (req.type === "subscribe_session") {
          return reply(makeSnapshot([]));
        }
        if (req.type === "fs_list") {
          return reply({
            entries: [
              {
                name: "README.md",
                rel_path: "README.md",
                kind: "file",
                size: mdContent.length,
              },
            ],
          });
        }
        if (req.type === "fs_read") {
          return reply({
            rel_path: req.rel_path,
            content: mdContent,
            truncated: false,
            size: mdContent.length,
          });
        }
        if (req.type === "fs_read_image") {
          requestedPaths.push(req.rel_path);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          setTimeout(() => {
            inFlight -= 1;
            reply({ mime: "image/png", data_base64: ONE_PX_PNG_B64 });
          }, 30);
          return;
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open README.md and switch to Read mode to mount MarkdownView.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "README.md", pin: true },
        }),
      );
    });
    const readBtn = page.locator('[data-md-mode="read"]');
    await expect(readBtn).toBeVisible();
    // Wait for Live-mode preview to finish its initial image fetches, then
    // reset counters so we assert strictly on MarkdownView's Read pass.
    await expect
      .poll(() => requestedPaths.length >= 10 && inFlight === 0)
      .toBe(true);
    requestedPaths.length = 0;
    maxInFlight = 0;
    await readBtn.click();

    // All 10 <img> elements should finish loading.
    const mdView = page.locator('[data-markdown-view][data-md-path="README.md"]');
    await expect(mdView).toBeVisible();
    await expect(mdView.locator("img[data-md-image-loaded]")).toHaveCount(10);

    // img/dup.png must only be fetched once, and concurrency must stay <= 4.
    const dupCount = requestedPaths.filter((p) => p === "img/dup.png").length;
    expect(dupCount).toBe(1);
    expect(requestedPaths.length).toBe(8);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);

    expect(pageErrors).toEqual([]);
  });

  test("L1: CommandPalette discards stale history response landing during debounce window", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    let releaseInitialHistory: (() => void) | null = null;
    let releaseFooHistory: (() => void) | null = null;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.stream_sub) return;
        const { id, req } = parsed;
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return reply(makeBootstrap());
        }
        if (req.type === "subscribe_session") {
          return reply(makeSnapshot([]));
        }
        if (req.type === "list_historical_sessions") {
          const q = String(req.query ?? "");
          if (q === "") {
            releaseInitialHistory = () =>
              reply({
                entries: [
                  {
                    host_id: "local",
                    session_id: "hist-stale",
                    project_path: "/tmp/polytome-ui3",
                    project_name: "polytome-ui3",
                    title: "Stale Pre-Debounce Session",
                    updated_at: "2026-12-24T00:00:00Z",
                  },
                ],
              });
            return;
          }
          if (q === "foo") {
            releaseFooHistory = () =>
              reply({
                entries: [
                  {
                    host_id: "local",
                    session_id: "hist-foo",
                    project_path: "/tmp/polytome-ui3",
                    project_name: "polytome-ui3",
                    title: "Fresh Foo Session",
                    updated_at: "2026-12-24T00:00:00Z",
                  },
                ],
              });
            return;
          }
          return reply({ entries: [] });
        }
        if (req.type === "search_conversations") {
          return reply({ hits: [], warnings: [] });
        }
        if (req.type === "fs_catalog") {
          return reply({ files: [] });
        }
        if (req.type === "session_evidence") {
          return reply({ session_key: req.session_key, entries: [] });
        }
        return reply({ applied: true });
      });
    });

    await page.goto("/?live=1");
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+KeyK" : "Control+KeyK",
    );
    const palette = page.locator("[data-command-palette]");
    await expect(palette).toBeVisible();
    await expect.poll(() => releaseInitialHistory !== null).toBe(true);

    // Type "foo" to start the 90ms debounce window, and immediately resolve the
    // stale "" history response BEFORE the 90ms debounce fires.
    const input = palette.getByRole("combobox", { name: "Search" });
    await input.fill("foo");
    releaseInitialHistory!();

    // Wait briefly (still inside/around debounce): stale session must NEVER appear.
    await page.waitForTimeout(40);
    await expect(palette).not.toContainText("Stale Pre-Debounce Session");

    // Once the debounced "foo" request fires and resolves, fresh result appears.
    await expect.poll(() => releaseFooHistory !== null).toBe(true);
    releaseFooHistory!();
    await expect(palette).toContainText("Fresh Foo Session");
    await expect(palette).not.toContainText("Stale Pre-Debounce Session");

    expect(pageErrors).toEqual([]);
  });
});
