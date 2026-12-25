import { test, expect, type Locator, type Page } from "@playwright/test";

function makeSessionSummary() {
  return {
    session_key: "local:at-1",
    host_id: "local",
    remote_host_label: null,
    session_id: "at-1",
    project_path: "/tmp/polytome",
    project_name: "polytome",
    title: "At Reference Completion",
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
    warm_cache: { state: "unknown_or_cold" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  };
}

function makeSnapshot() {
  return {
    session_key: "local:at-1",
    daemon_epoch: "epoch-1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: {
      title: "At Reference Completion",
      title_is_manual: false,
      starred: false,
      cwd: "/tmp/polytome",
      project_cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: "anthropic/claude-4",
      reasoning_effort: "medium",
      model_options: {},
      permission_monitor: "standard",
      notification_autodrain: false,
    },
    catalog: {
      catalog_revision: "1",
      context_clear_disabled: false,
      facets: [{ name: "execute", description: "Execute changes" }],
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "openai/gpt-5.4",
          provider: "openai",
          family: "gpt-5",
          reasoning_efforts: ["low", "medium", "high"],
        },
        {
          locator: "google/gemini-fast",
          provider: "google",
          family: "gemini",
          reasoning_efforts: [],
        },
      ],
      model_groups: [
        {
          name: "fast-tier",
          members: ["google/gemini-fast", "openai/gpt-5.4"],
        },
        {
          name: "review-council",
          members: ["anthropic/claude-4", "openai/gpt-5.4"],
        },
      ],
      skills: [
        {
          name: "review-brief",
          description: "Annotated walkthrough of a change",
        },
        {
          name: "quality-gate",
          description: "Review diff and repair findings",
        },
        {
          name: "fast-check",
          description: "Quick sanity checks",
        },
      ],
      subagents: [
        {
          name: "fast-explorer",
          description: "Quick codebase search delegate",
        },
        {
          name: "plan-reviewer",
          description: "Reviews implementation plans",
        },
      ],
      mcp_servers: [],
      plugins: [],
    },
    fyi_updates: [],
    queued_inputs: [],
    interrogatives: [],
    transcript: [],
    attached: {
      jobs: [],
      flags: [],
      artifacts: [],
      surfaces: [],
      todos: [],
      active_plan: null,
    },
  };
}

const ALL_FILES = [
  { path: "src/fast_path.rs", kind: "file" },
  { path: "src/main.rs", kind: "file" },
  { path: "docs/review.md", kind: "file" },
];

type DeferredSearch = {
  query: string;
  resolve: (entries: Array<{ path: string; kind: string }>) => void;
};

async function setupMock(
  page: Page,
  opts?: { deferFileSearch?: boolean },
) {
  const fileSearchQueries: string[] = [];
  const pendingSearches: DeferredSearch[] = [];
  let emit: (event: Record<string, unknown>) => void = () => {};

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const req = msg.req ?? msg;
      const id = msg.id;
      const reply = (data: unknown = {}) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        reply({
          app_mode: "headless_dev",
          polytoken_binary_version: "0.10.4",
          hosts: [
            {
              host_id: "local",
              label: "Local",
              is_local: true,
              connection_state: "connected",
            },
          ],
          sessions: [makeSessionSummary()],
          archived_recent: [],
          themes: [],
          slash_commands: [
            {
              canonical: "/model",
              aliases: ["/m"],
              category: "choice",
              description: "Switch active model",
            },
            {
              canonical: "/help",
              aliases: ["/h"],
              category: "immediate",
              description: "Show commands",
            },
          ],
          tui_actions: [],
          tools: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        });
        return;
      }

      if (req.type === "subscribe_session") {
        reply(makeSnapshot());
        return;
      }

      if (req.type === "search_session_files") {
        const q = String(req.query ?? "").toLowerCase();
        fileSearchQueries.push(q);
        const entries = q
          ? ALL_FILES.filter((f) => f.path.toLowerCase().includes(q))
          : ALL_FILES;
        if (opts?.deferFileSearch) {
          pendingSearches.push({
            query: q,
            resolve: (customEntries) => reply({ entries: customEntries }),
          });
          return;
        }
        reply({ entries });
        return;
      }

      if (req.type === "get_prompt_history") {
        reply({ entries: [] });
        return;
      }

      reply({});
    });
  });

  await page.goto("/?pt_token=test");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  return { composer, fileSearchQueries, pendingSearches, emit: (ev: Record<string, unknown>) => emit(ev) };
}

test("FR #27: typed @skill:/@s:, @subagent:/@a:, @model:/@m:, @modelgroup:/@mg: completions", async ({
  page,
}) => {
  const { composer, fileSearchQueries } = await setupMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();

  // 1. @skill: and @s: preserve chosen prefix and accept via Tab and Enter
  // Use insertText so typed prefixes arrive atomically without >40ms inter-keystroke
  // pauses triggering intermediate bare-@ mixed file searches under parallel load.
  await page.keyboard.insertText("Run @skill:REV");
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@skill:review-brief",
  );
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "skill",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Run @skill:review-brief ");
  await expect(listbox).toHaveCount(0);

  await page.keyboard.insertText("and @s:qg");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@s:quality-gate",
  );
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText(
    "Run @skill:review-brief and @s:quality-gate ",
  );

  // 2. @subagent: and @a: with ArrowDown + Enter and click
  await page.keyboard.insertText("via @a:");
  await expect(rows).toHaveCount(2);
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "subagent",
  );
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText(
    "Run @skill:review-brief and @s:quality-gate via @a:plan-reviewer ",
  );

  await page.keyboard.insertText("or @subagent:fast");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@subagent:fast-explorer",
  );
  await rows.first().click();
  await expect(composer).toHaveText(
    "Run @skill:review-brief and @s:quality-gate via @a:plan-reviewer or @subagent:fast-explorer ",
  );

  // 3. @model: and @m: fuzzy matching (case-insensitive)
  await composer.fill("");
  await page.keyboard.insertText("Use @m:C4");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@m:anthropic/claude-4",
  );
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "model",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Use @m:anthropic/claude-4 ");

  await page.keyboard.insertText("vs @model:gpt");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@model:openai/gpt-5.4",
  );
  await page.keyboard.press("Enter");
  await expect(composer).toHaveText(
    "Use @m:anthropic/claude-4 vs @model:openai/gpt-5.4 ",
  );

  // 4. @modelgroup: and @mg:
  await page.keyboard.insertText("in @mg:rev");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@mg:review-council",
  );
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "group",
  );
  await expect(rows.first().locator("[data-suggestion-desc]")).toContainText(
    "anthropic/claude-4",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText(
    "Use @m:anthropic/claude-4 vs @model:openai/gpt-5.4 in @mg:review-council ",
  );

  await page.keyboard.insertText("or @modelgroup:fast");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@modelgroup:fast-tier",
  );
  await page.waitForTimeout(100);
  await rows.first().click();
  await expect(composer).toHaveText(
    "Use @m:anthropic/claude-4 vs @model:openai/gpt-5.4 in @mg:review-council or @modelgroup:fast-tier ",
  );

  // Typed prefixes must not trigger unnecessary file-search RPCs
  expect(fileSearchQueries).toHaveLength(0);
});

test("FR #27: bare @<query> cross-category fuzzy matching, mid-text replacement, and existing @file / /slash", async ({
  page,
}) => {
  const { composer } = await setupMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();

  // Bare @FAST matches across all 5 categories with clear badges
  await page.keyboard.type("Check @FAST");
  await expect(listbox).toBeVisible();
  await expect
    .poll(async () => {
      const badges = await rows
        .locator("[data-suggestion-badge]")
        .allTextContents();
      return badges.sort();
    })
    .toEqual(["file", "group", "model", "skill", "subagent"]);

  // Select the model group item by click
  await rows.filter({ hasText: "@modelgroup:fast-tier" }).click();
  await expect(composer).toHaveText("Check @modelgroup:fast-tier ");
  await expect(listbox).toHaveCount(0);

  // Mid-text replacement preserves surrounding text before and after caret
  await composer.fill("Before @s:rev after");
  await composer.evaluate((el) => {
    const tn = el.querySelector(".composer-ref")!.firstChild as Text;
    const idx = tn.data.indexOf("@s:rev") + "@s:rev".length;
    const r = document.createRange();
    r.setStart(tn, idx);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await composer.dispatchEvent("keyup");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".suggestion-name")).toHaveText(
    "@s:review-brief",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Before @s:review-brief  after");

  // Existing bare @ file completion and /slash completion continue working
  await composer.fill("");
  await page.keyboard.type("@main");
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator("[data-suggestion-badge]")).toHaveText(
    "file",
  );
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("@src/main.rs ");

  await composer.fill("/mo");
  await expect(rows.first()).toContainText("/model");
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("/model ");
});

test("FR #27: delayed results after Escape do not reopen picker and last catalog match disappearing clears immediately", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupMock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();

  // 1. Type @fast -> catalog matches appear immediately while file search is in-flight.
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();
  await expect.poll(() => pendingSearches.length).toBe(1);
  expect(pendingSearches[0].query).toBe("fast");

  // Press Escape to dismiss while the file search is still pending.
  await page.keyboard.press("Escape");
  await expect(listbox).toHaveCount(0);

  // Now resolve the delayed file search -> must NOT reopen the picker.
  pendingSearches[0].resolve([{ path: "src/fast_path.rs", kind: "file" }]);
  await page.waitForTimeout(80);
  await expect(listbox).toHaveCount(0);
  await expect(composer).toHaveText("@fast");

  // 2. Last catalog match disappearing: typing 'z' (@fastz) clears stale catalog rows immediately
  // before the async file search resolves.
  await page.keyboard.insertText("z");
  await expect(listbox.locator(".suggestion-row")).toHaveCount(0);
  await expect(page.locator("[data-suggestions-empty]")).toContainText(
    "Searching files…",
  );
  await expect.poll(() => pendingSearches.length).toBe(2);
  expect(pendingSearches[1].query).toBe("fastz");
  // Resolve with no files -> still empty.
  pendingSearches[1].resolve([]);
  await page.waitForTimeout(50);
  await expect(listbox.locator(".suggestion-row")).toHaveCount(0);
  await expect(page.locator("[data-suggestions-empty]")).toContainText(
    "No matching files",
  );
});

test("FR #27: explicit arrow selection survives async file merge by stable row identity", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupMock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();
  await expect.poll(() => pendingSearches.length).toBe(1);
  expect(pendingSearches[0].query).toBe("fast");

  // Move explicit arrow selection to the second catalog row.
  await page.keyboard.press("ArrowDown");
  const chosenBefore = await rows
    .locator('[aria-selected="true"] .suggestion-name')
    .or(listbox.locator('.suggestion-row[aria-selected="true"] .suggestion-name'))
    .first()
    .textContent();
  expect(chosenBefore).toBeTruthy();

  // Resolve file search with an exact-name file "fast" (score 1000) that sorts to index 0,
  // shifting all catalog items down.
  pendingSearches[0].resolve([
    { path: "fast", kind: "file" },
    { path: "fast", kind: "file" }, // duplicate should merge cleanly by identity
  ]);

  await expect(rows.first().locator(".suggestion-name")).toHaveText("@fast");
  // The previously arrow-selected catalog row must still be selected after merge.
  const chosenAfter = await listbox
    .locator('.suggestion-row[aria-selected="true"] .suggestion-name')
    .textContent();
  expect(chosenAfter).toBe(chosenBefore);

  // Accepting inserts the preserved arrow-selected row, not the newly prepended index 0 file.
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText(`${chosenBefore} `);
});

test("FR #27: ArrowLeft/ArrowRight within unchanged @xyz token preserves file results and explicit ArrowDown selection", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupMock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();
  await page.keyboard.insertText("@xyz");
  await expect.poll(() => pendingSearches.length).toBe(1);
  expect(pendingSearches[0].query).toBe("xyz");
  pendingSearches[0].resolve([
    { path: "xyz1", kind: "file" },
    { path: "xyz2", kind: "file" },
  ]);

  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator(".suggestion-name")).toHaveText("@xyz1");
  await expect(rows.nth(1).locator(".suggestion-name")).toHaveText("@xyz2");

  // Select xyz2 via ArrowDown, then move caret inside the unchanged @xyz token with ArrowLeft.
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(80);
  // If any additional search was queued, resolve it with identical results.
  for (let i = 1; i < pendingSearches.length; i += 1) {
    pendingSearches[i].resolve([
      { path: "xyz1", kind: "file" },
      { path: "xyz2", kind: "file" },
    ]);
  }

  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(
    listbox.locator('.suggestion-row[aria-selected="true"] .suggestion-name'),
  ).toHaveText("@xyz2");

  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("@xyz2 ");
});

test("FR #27: session_catalog_updated removing a match while file search is pending is not resurrected on merge", async ({
  page,
}) => {
  const { composer, pendingSearches, emit } = await setupMock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();
  await expect(rows.filter({ hasText: "@skill:fast-check" })).toHaveCount(1);
  await expect.poll(() => pendingSearches.length).toBe(1);
  expect(pendingSearches[0].query).toBe("fast");

  // While the file search is still pending, remove fast-check via live session_catalog_updated.
  const updatedCatalog = makeSnapshot().catalog;
  updatedCatalog.catalog_revision = "2";
  updatedCatalog.skills = updatedCatalog.skills.filter(
    (s) => s.name !== "fast-check",
  );
  emit({
    type: "session_catalog_updated",
    session_key: "local:at-1",
    catalog: updatedCatalog,
  });

  await expect(rows.filter({ hasText: "@skill:fast-check" })).toHaveCount(0);

  // Now resolve the pending file search -> merged list must include the file and NOT resurrect @skill:fast-check.
  pendingSearches[0].resolve([{ path: "src/fast_path.rs", kind: "file" }]);

  await expect(rows.filter({ hasText: "@src/fast_path.rs" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@skill:fast-check" })).toHaveCount(0);
});

test("FR #27: Escape dismissal stays closed across live session_catalog_updated without extra file searches", async ({
  page,
}) => {
  const { composer, fileSearchQueries, emit } = await setupMock(page);
  const listbox = page.locator(".suggestions");

  await composer.click();
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();
  await expect.poll(() => fileSearchQueries.length).toBe(1);

  await page.keyboard.press("Escape");
  await expect(listbox).toHaveCount(0);
  const searchesAtEscape = fileSearchQueries.length;

  // Emit a live session_catalog_updated while the caret remains on @fast.
  const updatedCatalog = makeSnapshot().catalog;
  updatedCatalog.catalog_revision = "3";
  updatedCatalog.skills = [
    ...updatedCatalog.skills,
    { name: "fast-extra", description: "Newly added skill" },
  ];
  emit({
    type: "session_catalog_updated",
    session_key: "local:at-1",
    catalog: updatedCatalog,
  });

  await page.waitForTimeout(100);
  await expect(listbox).toHaveCount(0);
  expect(fileSearchQueries.length).toBe(searchesAtEscape);
});

test("FR #27: Escape dismissal tracks token occurrence identity across identical @fast occurrences", async ({
  page,
}) => {
  const { composer, fileSearchQueries, emit } = await setupMock(page);
  const listbox = page.locator(".suggestions");

  await composer.click();
  await page.keyboard.insertText("@fast @fast");
  await expect(listbox).toBeVisible();
  await expect.poll(() => fileSearchQueries.length).toBe(1);

  // Dismiss the second @fast occurrence with Escape.
  await page.keyboard.press("Escape");
  await expect(listbox).toHaveCount(0);
  const searchesAtEscape = fileSearchQueries.length;

  // Live catalog update AND ArrowLeft within the second @fast occurrence keep it dismissed.
  const updatedCatalog = makeSnapshot().catalog;
  updatedCatalog.catalog_revision = "4";
  updatedCatalog.skills = [
    ...updatedCatalog.skills,
    { name: "fast-again", description: "Another fast skill" },
  ];
  emit({
    type: "session_catalog_updated",
    session_key: "local:at-1",
    catalog: updatedCatalog,
  });
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(100);
  await expect(listbox).toHaveCount(0);
  expect(fileSearchQueries.length).toBe(searchesAtEscape);

  // Moving/clicking into the FIRST @fast occurrence opens completion cleanly.
  await composer.evaluate((el) => {
    const tn = el.querySelector(".composer-ref")!.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, 3); // inside first "@fast" (indices 0..5)
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await expect(listbox).toBeVisible();
  await expect.poll(() => fileSearchQueries.length).toBe(searchesAtEscape + 1);
});

test("FR #27: selecting text outside the composer cancels pending @ search and prevents stale picker", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupMock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");

  await composer.click();
  await page.keyboard.insertText("@xyz");
  await expect.poll(() => pendingSearches.length).toBe(1);
  expect(pendingSearches[0].query).toBe("xyz");

  // Double-click the session title outside the composer to move selection outside.
  const titleEl = page.getByText("At Reference Completion").first();
  await expect(titleEl).toBeVisible();
  await titleEl.dblclick();

  // Resolve the deferred search after selection left the composer -> picker must stay closed.
  pendingSearches[0].resolve([{ path: "xyz.rs", kind: "file" }]);
  await page.waitForTimeout(100);
  await expect(listbox).toHaveCount(0);
});

test("FR #27: empty selection followed by session_catalog_updated does not resurrect @ picker", async ({
  page,
}) => {
  const { composer, emit } = await setupMock(page);
  const listbox = page.locator(".suggestions");

  await composer.click();
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();

  // Clear selection completely (rangeCount === 0).
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
  });
  await expect(listbox).toHaveCount(0);

  // Emit a live session_catalog_updated with a new matching skill -> picker must stay closed.
  const updatedCatalog = makeSnapshot().catalog;
  updatedCatalog.catalog_revision = "5";
  updatedCatalog.skills = [
    ...updatedCatalog.skills,
    { name: "fast-resurrect-check", description: "Should not reopen picker" },
  ];
  emit({
    type: "session_catalog_updated",
    session_key: "local:at-1",
    catalog: updatedCatalog,
  });

  await page.waitForTimeout(100);
  await expect(listbox).toHaveCount(0);
});

test("FR #27: range selection and chip-caret reject both keyboard and pointer completion insertion", async ({
  page,
}) => {
  const { composer } = await setupMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");

  await composer.click();
  await page.keyboard.type("Check @s:rev");
  await expect(rows).toHaveCount(1);

  // 1a. Non-collapsed range selection rejects keyboard (Tab) insertion.
  await composer.evaluate((el) => {
    const tn = el.querySelector(".composer-ref")!.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, 0);
    r.setEnd(tn, tn.data.length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await page.keyboard.press("Tab");
  await expect(composer).toHaveText("Check @s:rev");
  await expect(listbox).toHaveCount(0);

  // 1b. Non-collapsed range selection rejects pointer click insertion.
  await composer.evaluate((el) => {
    const tn = el.querySelector(".composer-ref")!.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, tn.data.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await composer.dispatchEvent("keyup");
  await expect(rows).toHaveCount(1);
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>("[data-composer]")!;
    const tn = el.querySelector(".composer-ref")!.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, 0);
    r.setEnd(tn, tn.data.length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    // Synchronously click the suggestion button before selectionchange clears it.
    document.querySelector<HTMLButtonElement>(".suggestion-row")?.click();
  });
  await expect(composer).toHaveText("Check @s:rev");
  await expect(listbox).toHaveCount(0);

  // 2. Chip-caret rejects both keyboard and pointer insertion.
  await composer.evaluate((el) => {
    el.textContent = "";
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.contentEditable = "false";
    const btn = document.createElement("button");
    btn.textContent = "@s:rev";
    chip.append(btn);
    const after = document.createTextNode(" @s:rev");
    el.append(chip, after);
    const r = document.createRange();
    r.setStart(after, after.data.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await expect(rows).toHaveCount(1);

  // 2a. Move collapsed caret inside the chip's text node and press Tab -> rejected.
  await page.evaluate(() => {
    const chipBtn = document.querySelector<HTMLElement>(
      "[data-composer] .chip button",
    )!;
    const tn = chipBtn.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, tn.data.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await page.keyboard.press("Tab");
  await expect(composer.locator(".chip button")).toHaveText("@s:rev");
  await expect(composer).toContainText(" @s:rev");
  await expect(composer).not.toContainText("@s:review-brief");

  // 2b. Reopen suggestions on trailing text, move caret into chip, and click suggestion -> rejected.
  await composer.evaluate((el) => {
    const after = el.querySelector(".composer-ref")!.firstChild as Text;
    const r = document.createRange();
    r.setStart(after, after.data.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  });
  await composer.dispatchEvent("keyup");
  await expect(rows).toHaveCount(1);
  await page.evaluate(() => {
    const chipBtn = document.querySelector<HTMLElement>(
      "[data-composer] .chip button",
    )!;
    const tn = chipBtn.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, tn.data.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    document.querySelector<HTMLButtonElement>(".suggestion-row")?.click();
  });
  await expect(composer.locator(".chip button")).toHaveText("@s:rev");
  await expect(composer).not.toContainText("@s:review-brief");
  await expect(listbox).toHaveCount(0);
});

const TRACKED_FILES = [
  { path: "src/fast_path.rs", kind: "file" },
  { path: "src/main.rs", kind: "file" },
  { path: "docs/review.md", kind: "file" },
];

const IGNORED_FILES = [
  { path: "sub/ignored.txt", kind: "file" },
  { path: "dist/bundle.js", kind: "file" },
  { path: ".env", kind: "file" },
  { path: ".env.local", kind: "file" },
];

type RecordedFileSearch = {
  type: "search_session_files" | "search_project_files";
  query: string;
  include_ignored: boolean | undefined;
  host_id?: string;
  project_path?: string;
};

type DeferredIgnoredSearch = RecordedFileSearch & {
  resolve: (entries?: Array<{ path: string; kind: string }>) => void;
};

async function setupIgnoredMock(
  page: Page,
  opts?: { deferFileSearch?: boolean; remote?: boolean },
) {
  const summary = makeSessionSummary();
  const snapshot = makeSnapshot();
  if (opts?.remote) {
    Object.assign(summary, {
      host_id: "ssh:devbox",
      remote_host_label: "devbox",
      session_key: "ssh:devbox:at-1",
      project_path: "/srv/remote-app",
      project_name: "remote-app",
    });
    snapshot.session_key = summary.session_key;
    snapshot.header.cwd = snapshot.header.project_cwd = summary.project_path;
  }
  const fileSearches: RecordedFileSearch[] = [];
  const pendingSearches: DeferredIgnoredSearch[] = [];
  const sentPrompts: Array<{ text: string }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const req = msg.req ?? msg;
      const id = msg.id;
      const reply = (data: unknown = {}) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        reply({
          app_mode: "headless_dev",
          polytoken_binary_version: "0.10.4",
          hosts: [
            {
              host_id: "local",
              label: "Local",
              is_local: true,
              connection_state: "connected",
            },
            {
              host_id: "ssh:devbox",
              label: "devbox",
              is_local: false,
              connection_state: "connected",
            },
          ],
          sessions: [summary],
          archived_recent: [],
          themes: [],
          slash_commands: [
            {
              canonical: "/model",
              aliases: ["/m"],
              category: "choice",
              description: "Switch active model",
            },
            {
              canonical: "/help",
              aliases: ["/h"],
              category: "immediate",
              description: "Show commands",
            },
          ],
          tui_actions: [],
          tools: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        });
        return;
      }

      if (req.type === "subscribe_session") {
        reply(snapshot);
        return;
      }

      if (req.type === "list_projects") {
        reply({
          projects: [
            {
              host_id: "local",
              remote_host_label: null,
              project_path: "/tmp/polytome",
              project_name: "polytome",
              source: "recent",
            },
            {
              host_id: "ssh:devbox",
              remote_host_label: "devbox",
              project_path: "/srv/remote-app",
              project_name: "remote-app",
              source: "recent",
            },
          ],
        });
        return;
      }

      if (
        req.type === "search_session_files" ||
        req.type === "search_project_files"
      ) {
        const q = String(req.query ?? "").toLowerCase();
        const includeIgnored = req.include_ignored;
        const pool = includeIgnored
          ? [...TRACKED_FILES, ...IGNORED_FILES]
          : TRACKED_FILES;
        const matched = q
          ? pool.filter((f) => f.path.toLowerCase().includes(q))
          : pool;
        const record: RecordedFileSearch = {
          type: req.type,
          query: q,
          include_ignored: includeIgnored,
          host_id: req.host_id,
          project_path: req.project_path,
        };
        fileSearches.push(record);
        if (opts?.deferFileSearch) {
          pendingSearches.push({
            ...record,
            resolve: (customEntries) =>
              reply({ entries: customEntries ?? matched }),
          });
          return;
        }
        reply({ entries: matched });
        return;
      }

      if (req.type === "send_prompt") {
        sentPrompts.push({ text: String(req.text ?? "") });
        reply({
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        });
        return;
      }

      if (req.type === "get_prompt_history") {
        reply({ entries: [] });
        return;
      }

      reply({});
    });
  });

  await page.goto("/?pt_token=test");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  return { composer, fileSearches, pendingSearches, sentPrompts };
}

test("§1: include-ignored toggle, Shift+Tab shortcut, defaults off on reopen, catalog intact, live & local draft", async ({
  page,
}) => {
  const { composer, fileSearches } = await setupIgnoredMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");
  const toggle = page.locator("[data-include-ignored-toggle]");

  await composer.click();

  // 1. Live session: open @ picker -> toggle defaults off (aria-pressed="false").
  await page.keyboard.insertText("@");
  await expect(listbox).toBeVisible();
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toBeEnabled();
  await expect(rows.filter({ hasText: "@src/main.rs" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@sub/ignored.txt" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "@dist/bundle.js" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "@.env" })).toHaveCount(0);

  // Click toggle -> keeps composer focus, reissues search with include_ignored: true, shows nested ignored, build output, dotfiles & tracked.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(composer).toBeFocused();
  await expect(rows.filter({ hasText: "@src/main.rs" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@sub/ignored.txt" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@dist/bundle.js" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@.env" })).toHaveCount(2); // .env and .env.local
  expect(fileSearches.at(-1)).toMatchObject({
    type: "search_session_files",
    include_ignored: true,
  });

  // Picker-scoped Shift+Tab toggles back off while preserving focus & query.
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(composer).toBeFocused();
  await expect(rows.filter({ hasText: "@sub/ignored.txt" })).toHaveCount(0);
  expect(fileSearches.at(-1)).toMatchObject({
    type: "search_session_files",
    include_ignored: false,
  });

  // Toggle back on, then close with Escape -> reopening defaults back to off!
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(listbox).toHaveCount(0);

  await composer.fill("");
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  // Catalog rows stay intact when toggling in mixed mode.
  await expect(rows.filter({ hasText: "@skill:fast-check" })).toHaveCount(1);
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(rows.filter({ hasText: "@skill:fast-check" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@src/fast_path.rs" })).toHaveCount(1);

  // Typed @skill: and /slash modes must NOT show the ignored-files toggle.
  await composer.fill("");
  await page.keyboard.insertText("@skill:rev");
  await expect(listbox).toBeVisible();
  await expect(toggle).toHaveCount(0);

  await composer.fill("");
  await page.keyboard.insertText("/mo");
  await expect(listbox).toBeVisible();
  await expect(toggle).toHaveCount(0);

  // 2. Local draft session (Cmd+N): uses search_project_files with include_ignored: false -> true.
  await composer.fill("");
  await page.keyboard.press("Meta+KeyN");
  await expect(page.locator("[data-composer-project]")).toHaveText("polytome");
  await composer.click();
  await page.keyboard.insertText("@");
  await expect(listbox).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(rows.filter({ hasText: "@src/main.rs" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@sub/ignored.txt" })).toHaveCount(0);
  expect(fileSearches.at(-1)).toMatchObject({
    type: "search_project_files",
    host_id: "local",
    include_ignored: false,
  });

  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(rows.filter({ hasText: "@sub/ignored.txt" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@dist/bundle.js" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "@.env" })).toHaveCount(2);
  expect(fileSearches.at(-1)).toMatchObject({
    type: "search_project_files",
    host_id: "local",
    include_ignored: true,
  });
});

test("§1: rapid toggling cancels stale requests without race", async ({
  page,
}) => {
  const { composer, pendingSearches } = await setupIgnoredMock(page, {
    deferFileSearch: true,
  });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");
  const toggle = page.locator("[data-include-ignored-toggle]");

  await composer.click();
  await page.keyboard.insertText("@");
  await expect.poll(() => pendingSearches.length).toBe(1);
  expect(pendingSearches[0].include_ignored).toBe(false);
  pendingSearches[0].resolve();
  await expect(rows).toHaveCount(TRACKED_FILES.length);

  // Rapidly toggle ON then OFF before either resolves.
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => pendingSearches.length).toBe(2);
  expect(pendingSearches[1].include_ignored).toBe(true);

  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => pendingSearches.length).toBe(3);
  expect(pendingSearches[2].include_ignored).toBe(false);

  // Resolve latest (tracked-only) first, then resolve stale (ignored) late.
  pendingSearches[2].resolve();
  await expect(rows).toHaveCount(TRACKED_FILES.length);

  pendingSearches[1].resolve();
  await page.waitForTimeout(80);
  // Stale ignored results must NOT overwrite the latest tracked-only list.
  await expect(rows).toHaveCount(TRACKED_FILES.length);
  await expect(rows.filter({ hasText: "@.env" })).toHaveCount(0);
});

test("§1: remote draft disables include-ignored toggle and never searches local disk", async ({
  page,
}) => {
  const { composer, fileSearches } = await setupIgnoredMock(page, { remote: true });
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");
  const toggle = page.locator("[data-include-ignored-toggle]");

  // Drafts inherit the catalog only from sessions on the same host and path.
  await composer.click();
  await page.keyboard.press("Meta+KeyN");
  await expect(page.locator("[data-composer-project]")).toHaveText(
    "remote-app · devbox",
  );

  const searchesBefore = fileSearches.length;
  // Type @fast so seeded catalog rows open the mixed picker while file search is unavailable.
  await composer.click();
  await page.keyboard.insertText("@fast");
  await expect(listbox).toBeVisible();
  await expect(rows.filter({ hasText: "@skill:fast-check" })).toHaveCount(1);
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  // Pressing Shift+Tab must NOT enable it or trigger any file search.
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await page.waitForTimeout(80);
  expect(fileSearches.length).toBe(searchesBefore);
});

test("§1: secret reference insertion (.env / .env.local) via keyboard and pointer shows polite notice, allows uninterrupted typing/sending, and dismisses on removal or timeout", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");
  const notice = page.locator("[data-secret-notice]");

  await composer.click();

  // 1. Keyboard insertion of @.env: immediate insertion, notice directly above reference, uninterrupted typing & sending.
  await page.keyboard.insertText("@");
  await expect(listbox).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.insertText(".env");
  await expect(rows.filter({ hasText: "@.env" })).toHaveCount(2);
  // First match is exact "@.env"
  await expect(rows.first().locator(".suggestion-name")).toHaveText("@.env");
  await page.keyboard.press("Tab");

  await expect(composer).toHaveText("@.env ");
  await expect(composer).toBeFocused();
  await expect(notice).toBeVisible();
  await expect(notice).toHaveText("May contain secrets");
  await expect(notice).toHaveAttribute("role", "status");
  await expect(notice).toHaveAttribute("aria-live", "polite");

  // Verify notice is positioned directly above the reference / composer text.
  const aboveCheck = await page.evaluate(() => {
    const n = document.querySelector<HTMLElement>("[data-secret-notice]");
    const c = document.querySelector<HTMLElement>("[data-composer]");
    if (!n || !c || !c.firstChild) return false;
    const nr = n.getBoundingClientRect();
    const r = document.createRange();
    r.selectNodeContents(c.querySelector(".composer-ref")!);
    const rr = r.getBoundingClientRect();
    return nr.bottom <= rr.top + 2;
  });
  expect(aboveCheck).toBe(true);

  // Uninterrupted typing while notice is visible, then send immediately without confirmation.
  await page.keyboard.type("check key");
  await expect(composer).toHaveText("@.env check key");
  await expect(notice).toBeVisible();
  await page.keyboard.press("Enter");
  await expect.poll(() => sentPrompts.length).toBe(1);
  expect(sentPrompts[0].text).toBe("@.env check key");
  await expect(notice).toHaveCount(0);

  // 2. Pointer insertion of @.env.local + dismissal on reference removal.
  await composer.click();
  await page.keyboard.insertText("@");
  await expect(listbox).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await rows.filter({ hasText: "@.env.local" }).click();
  await expect(composer).toHaveText("@.env.local ");
  await expect(composer).toBeFocused();
  await expect(notice).toBeVisible();
  await expect(notice).toHaveText("May contain secrets");

  // Backspace twice (space + 'l') removes intact @.env.local reference -> notice dismisses immediately.
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect(notice).toHaveCount(0);

  // 3. Timeout dismissal while reference remains in composer.
  await composer.fill("");
  await page.keyboard.insertText("@");
  await expect(listbox).toBeVisible();
  await page.keyboard.press("Shift+Tab");
  await rows.filter({ hasText: /^@\.envfile$/ }).or(rows.filter({ hasText: "@.env" }).first()).click();
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCount(0, { timeout: 6000 });
  await expect(composer).toContainText("@.env");
});

test("§1: browser File drop without native path reads content instead of searching project by basename", async ({
  page,
}) => {
  const { composer, fileSearches } = await setupIgnoredMock(page);
  await composer.click();

  await composer.evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(["fn main() {}"], "main.rs", { type: "text/plain" }));
    const ev = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    el.dispatchEvent(ev);
  });

  await expect(composer).toContainText("fn main() {}");
  await expect(composer).not.toContainText("@src/main.rs");
  expect(fileSearches).toHaveLength(0);
});

test("§1: typing @.env directly with zero tracked matches exposes toggle & Shift+Tab and reveals ignored files", async ({
  page,
}) => {
  const { composer, fileSearches } = await setupIgnoredMock(page);
  const popover = page.locator(".suggestions-popover");
  const listbox = page.locator(".suggestions");
  const rows = listbox.locator(".suggestion-row");
  const toggle = page.locator("[data-include-ignored-toggle]");

  await composer.click();
  // Type @.env directly (zero tracked matches, zero catalog matches).
  await page.keyboard.insertText("@.env");
  await expect(popover).toBeVisible();
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(0);
  await expect(page.locator("[data-suggestions-empty]")).toHaveText(
    "No matching files",
  );
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(fileSearches.at(-1)).toMatchObject({
    type: "search_session_files",
    query: ".env",
    include_ignored: false,
  });

  // Enable ignored files via Shift+Tab -> .env and .env.local appear immediately.
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(listbox).toBeVisible();
  await expect(rows.filter({ hasText: "@.env" })).toHaveCount(2);
  expect(fileSearches.at(-1)).toMatchObject({
    type: "search_session_files",
    query: ".env",
    include_ignored: true,
  });

  // Toggle back off via click -> empty state stays open with toggle reachable.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(composer).toBeFocused();
  await expect(popover).toBeVisible();
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(0);

  // Escape dismisses the empty picker cleanly.
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
});

test("source highlighting keeps syntax, native editing and the sent prompt intact", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const source =
    "# Heading\n**bold** *italic* `code` ~~strike~~\n@skill:pr-review @model:astra-copilot @src/main.rs";
  await composer.click();
  await page.keyboard.insertText(source);
  await expect(composer).toBeVisible();
  await expect(composer.locator(".composer-ref")).toHaveText([
    "@skill:pr-review",
    "@model:astra-copilot",
    "@src/main.rs",
  ]);
  for (const ref of await composer.locator(".composer-ref").all()) {
    await expect(ref).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  }
  await expect(
    composer.locator(".cm-md-h1").filter({ hasText: "Heading" }),
  ).toHaveCSS("font-weight", "700");
  await expect(
    composer.locator(".cm-md-strong").filter({ hasText: "bold" }),
  ).toHaveCSS("font-weight", "700");
  await expect(
    composer.locator(".cm-md-em").filter({ hasText: "italic" }),
  ).toHaveCSS("font-style", "italic");
  await expect(
    composer.locator(".cm-md-inline-code").filter({ hasText: "code" }),
  ).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(
    composer.locator(".cm-md-strike").filter({ hasText: "strike" }),
  ).toHaveCSS("text-decoration-line", "line-through");
  await expect(composer.locator(".cm-md-mark")).toHaveText([
    "#",
    "**",
    "**",
    "*",
    "*",
    "`",
    "`",
    "~~",
    "~~",
  ]);
  await expect(composer).toHaveText(source, { useInnerText: true });
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
  await expect(composer.locator(".composer-ref").last()).toHaveText(
    "@src/main.s",
  );
  await page.keyboard.type("r");
  await expect(composer.locator(".composer-ref").last()).toHaveText(
    "@src/main.rs",
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect.poll(() => sentPrompts).toEqual([{ text: source }]);
});

test("source decorations leave composition and native undo intact", async ({
  page,
}) => {
  const { composer } = await setupIgnoredMock(page);
  await composer.click();
  await page.keyboard.type("**one**");
  await expect(composer.locator(".cm-md-strong")).toBeVisible();
  await composer.dispatchEvent("compositionstart");
  await expect(composer.locator(".cm-md-strong")).toHaveCount(0);
  await expect(composer).toHaveText("**one**");
  await composer.dispatchEvent("compositionend");
  await expect(composer.locator(".cm-md-strong")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+z");
  // Browsers group typed punctuation into different undo units.
  await expect(composer).not.toHaveText("**one**");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(composer).toHaveText("**one**");
});

test("mixed fonts keep source selection and insertion aligned after wrapping", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const source = "**bold** Wiwi `iiii` ".repeat(80) + "@src/main.rs";
  await composer.click();
  await page.keyboard.insertText(source);
  await composer.evaluate((el) => {
    el.parentElement!.style.width = "317.4px";
    el.scrollTop = el.scrollHeight;
  });
  const ref = composer.locator(".composer-ref");
  await expect(ref).toBeInViewport();
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.fonts.ready);
  const point = await composer
    .locator(".cm-md-inline-code")
    .last()
    .evaluate((code) => {
      const text = code.childNodes[1];
      const range = document.createRange();
      range.setStart(text, 2);
      range.setEnd(text, 3);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width * 0.2, y: rect.y + rect.height / 2 };
    });
  await page.mouse.click(point.x, point.y);
  await page.keyboard.press("Shift+ArrowRight");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("i");
  await page.keyboard.type("X");
  const edited = source.replace("iiii` @", "iiXi` @");
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(edited);
  await page.keyboard.press("Enter");
  await expect.poll(() => sentPrompts).toEqual([{ text: edited }]);
});

test("prose and references use sans while inline and fenced source use mono", async ({
  page,
}) => {
  const { composer } = await setupIgnoredMock(page);
  await composer.fill("Wiwi `iiii` @s:test\n```ts\nconst x = 1\n```");
  const fonts = await composer.evaluate((el) => {
    const probe = document.createElement("span");
    el.parentElement!.append(probe);
    const font = (name: string) => {
      probe.style.fontFamily = `var(--${name})`;
      return getComputedStyle(probe).fontFamily;
    };
    const result = { sans: font("sans"), mono: font("mono") };
    probe.remove();
    return result;
  });
  expect(fonts.sans).not.toEqual(fonts.mono);
  await expect(composer).toHaveCSS("font-family", fonts.sans);
  await expect(composer.locator(".composer-ref")).toHaveCSS(
    "font-family",
    fonts.sans,
  );
  await expect(composer.locator(".cm-md-inline-code")).toHaveCSS(
    "font-family",
    fonts.mono,
  );
  await expect(
    composer.locator(".cm-md-code-block").filter({ hasText: "const" }),
  ).toHaveCSS("font-family", fonts.mono);
});

async function pasteText(composer: Locator, value: string) {
  await composer.evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, value);
}

test("moving a folded paste preserves rich prose, widget controls and prompt order", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const prose = "Review `main` ";
  const first = "A".repeat(900);
  const second = "B".repeat(900);
  await composer.click();
  await page.keyboard.insertText(prose);
  for (const value of [first, second]) {
    await pasteText(composer, value);
  }
  const chips = composer.locator("[data-paste-chip]");
  await expect(chips).toHaveCount(2);
  await chips.last().dragTo(chips.first(), { targetPosition: { x: 5, y: 8 } });
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(chips.first().locator("textarea")).toHaveValue(second);
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(composer.locator(".cm-md-inline-code")).toHaveText("`main`");
  await composer.press("Enter");
  await expect
    .poll(() => sentPrompts)
    .toEqual([{ text: prose + second + first }]);
});

test("zoom and IME preserve a rich draft and completion at the caret", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const wb = page.locator("[data-workbench]");
  await page.keyboard.press("ControlOrMeta+Shift+KeyB");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  await composer.fill("Draft `line` ");
  await expect(composer.locator(".cm-md-inline-code")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await expect(wb).toHaveAttribute("data-workbench-layout", "full");
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await expect(wb).toHaveAttribute("data-workbench-layout", "split");
  expect(await composer.innerText()).toBe("Draft `line` ");
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+ArrowRight");
  await composer.dispatchEvent("compositionstart");
  await page.keyboard.insertText("原稿");
  await composer.dispatchEvent("compositionend");
  await expect(composer.locator(".cm-md-inline-code")).toBeVisible();
  await page.keyboard.type(" @s:rev");
  await expect(page.locator(".suggestion-row")).toHaveCount(1);
  await page.keyboard.press("Tab");
  await expect(composer.locator(".composer-ref")).toHaveText("@s:review-brief");
  expect(await composer.innerText()).toBe("Draft `line` 原稿 @s:review-brief ");
  expect(sentPrompts).toEqual([]);
});

test("Backspace and Delete remove adjacent chips without consuming styled text", async ({
  page,
}) => {
  const { composer } = await setupIgnoredMock(page);
  const prose = "Review `code`";
  await composer.fill(prose);
  await expect(composer.locator(".cm-md-inline-code")).toBeVisible();
  for (const key of ["Backspace", "Delete"]) {
    await pasteText(composer, "x".repeat(900));
    const chip = composer.locator("[data-paste-chip]");
    await expect(chip).toBeVisible();
    if (key === "Delete") {
      await chip.evaluate((widget) => {
        const caret = document.createRange();
        caret.setStartBefore(widget);
        caret.collapse(true);
        const sel = getSelection()!;
        sel.removeAllRanges();
        sel.addRange(caret);
      });
    }
    await page.keyboard.press(key);
    await expect(chip).toHaveCount(0);
    await expect(composer).toHaveText(prose);
  }
});

test("undoing a drag-moved folded paste reverses the move and preserves preceding paste undo", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const prose = "Lead `keep` ";
  const first = "A".repeat(900);
  const second = "B".repeat(900);
  await composer.click();
  await page.keyboard.insertText(prose);
  await pasteText(composer, first);
  await pasteText(composer, second);
  const chips = composer.locator("[data-paste-chip]");
  await expect(chips).toHaveCount(2);

  // Drag the second folded paste before the first.
  await chips.last().dragTo(chips.first(), { targetPosition: { x: 5, y: 8 } });
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(chips.first().locator("textarea")).toHaveValue(second);
  await chips.first().locator("[data-paste-toggle]").click();

  // First Undo reverses only the drag move (restoring [first, second]).
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(chips).toHaveCount(2);
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(chips.first().locator("textarea")).toHaveValue(first);
  await chips.first().locator("[data-paste-toggle]").click();

  // Second Undo reverses the preceding second paste (leaving prose + first intact).
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(chips).toHaveCount(1);
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(chips.first().locator("textarea")).toHaveValue(first);
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(composer.locator(".cm-md-inline-code")).toHaveText("`keep`");

  // Redo restores the second paste and then the drag move.
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(chips).toHaveCount(2);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(chips).toHaveCount(2);
  await composer.press("Enter");
  await expect
    .poll(() => sentPrompts)
    .toEqual([{ text: prose + second + first }]);
});

test("IME composition inside a nested textarea does not wedge outer composer highlighting", async ({
  page,
}) => {
  let releaseHighlight!: () => void;
  const highlightGate = new Promise<void>((resolve) => {
    releaseHighlight = resolve;
  });
  let highlightRequested!: () => void;
  const highlightRequestedPromise = new Promise<void>((resolve) => {
    highlightRequested = resolve;
  });
  await page.route("**/composerHighlight*", async (route) => {
    highlightRequested();
    await highlightGate;
    await route.continue();
  });

  const { composer } = await setupIgnoredMock(page);
  await highlightRequestedPromise;
  await composer.click();
  await page.keyboard.insertText("Intro ");
  await pasteText(composer, "P".repeat(900));
  const chip = composer.locator("[data-paste-chip]");
  await expect(chip).toHaveCount(1);

  // Expand the folded paste and start IME composition inside its nested textarea
  // BEFORE the lazy composerHighlight module resolves.
  await chip.locator("[data-paste-toggle]").click();
  const ta = chip.locator("textarea[data-paste-editor]");
  await expect(ta).toBeVisible();
  await ta.focus();
  await ta.dispatchEvent("compositionstart");

  // Resolve the lazy highlight import while the nested textarea is composing.
  releaseHighlight();
  await ta.dispatchEvent("compositionend");

  // Collapse and place caret at the end of the outer composer, then type rich Markdown + ref.
  await chip.locator("[data-paste-toggle]").click();
  await composer.evaluate((el) => {
    el.focus();
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
  });
  await page.keyboard.insertText(" **bold** @src/main.rs");
  await expect(composer.locator(".cm-md-strong")).toHaveText("**bold**");
  await expect(composer.locator(".composer-ref")).toHaveText("@src/main.rs");
});

test("consecutive chip drag moves across prose undo and redo cleanly in both directions", async ({
  page,
}) => {
  const { composer, sentPrompts } = await setupIgnoredMock(page);
  const pasted = "P".repeat(900);
  await composer.click();
  await page.keyboard.insertText("ab");
  await pasteText(composer, pasted);
  await page.keyboard.insertText("cd");

  const chip = composer.locator("[data-paste-chip]");
  await expect(chip).toHaveCount(1);

  const readLayout = () =>
    composer.evaluate((el) =>
      Array.from(el.childNodes)
        .map((n) =>
          n instanceof HTMLElement && n.matches("[data-paste-chip]")
            ? "[chip]"
            : n.textContent || "",
        )
        .join(""),
    );

  await expect.poll(readLayout).toBe("ab[chip]cd");

  const box = (await composer.boundingBox())!;
  const endPos = await composer.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el.lastChild!);
    const rect = r.getBoundingClientRect();
    return { x: rect.right + 12, y: rect.top + rect.height / 2 };
  });
  await chip.dragTo(composer, {
    targetPosition: {
      x: Math.min(box.width - 4, endPos.x - box.x),
      y: endPos.y - box.y,
    },
  });
  await expect.poll(readLayout).toBe("abcd[chip]");

  const startPos = await composer.evaluate((el) => {
    const firstText = el.firstChild as Text;
    const r = document.createRange();
    r.setStart(firstText, 0);
    r.setEnd(firstText, 1);
    const rect = r.getBoundingClientRect();
    return { x: rect.left + rect.width * 0.1, y: rect.top + rect.height / 2 };
  });
  await chip.dragTo(composer, {
    targetPosition: {
      x: Math.max(1, startPos.x - box.x),
      y: startPos.y - box.y,
    },
  });
  await expect.poll(readLayout).toBe("[chip]abcd");

  // Undo twice: [chip]abcd -> abcd[chip] -> ab[chip]cd.
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(readLayout).toBe("abcd[chip]");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(readLayout).toBe("ab[chip]cd");

  // Redo twice: ab[chip]cd -> abcd[chip] -> [chip]abcd.
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(readLayout).toBe("abcd[chip]");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(readLayout).toBe("[chip]abcd");

  await composer.press("Enter");
  await expect.poll(() => sentPrompts).toEqual([{ text: pasted + "abcd" }]);
});

test("undoing a chip drag-move restores a selection inside decorated Markdown text", async ({
  page,
}) => {
  const { composer } = await setupIgnoredMock(page);
  const first = "A".repeat(900);
  const second = "B".repeat(900);
  await composer.click();
  await page.keyboard.insertText("Check **bold** ");
  await pasteText(composer, first);
  await pasteText(composer, second);

  const chips = composer.locator("[data-paste-chip]");
  await expect(chips).toHaveCount(2);
  await expect(composer.locator(".cm-md-strong")).toHaveText("**bold**");

  // Select "ol" inside the decorated **bold** run before dragging the chip.
  const selectedInRun = await composer.evaluate((el) => {
    const strong = el.querySelector(".cm-md-strong")!;
    const walker = document.createTreeWalker(strong, NodeFilter.SHOW_TEXT);
    let boldText: Text | null = null;
    for (
      let n = walker.nextNode() as Text | null;
      n;
      n = walker.nextNode() as Text | null
    ) {
      if (n.data === "bold") {
        boldText = n;
        break;
      }
    }
    if (!boldText) return false;
    const r = document.createRange();
    r.setStart(boldText, 1);
    r.setEnd(boldText, 3);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    return (
      sel.toString() === "ol" &&
      !!boldText.parentElement?.closest("[data-composer-run]")
    );
  });
  expect(selectedInRun).toBe(true);
  await composer.dispatchEvent("keyup");

  // Drag the second folded paste before the first.
  await chips.last().dragTo(chips.first(), { targetPosition: { x: 5, y: 8 } });
  await chips.first().locator("[data-paste-toggle]").click();
  await expect(chips.first().locator("textarea")).toHaveValue(second);
  await chips.first().locator("[data-paste-toggle]").click();

  // Undo the drag move and verify the selection inside **bold** is restored
  // rather than collapsing to the end of the composer.
  await composer.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(chips).toHaveCount(2);
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toBe("ol");

  // Typing replaces the restored "ol" selection inside **bold**.
  await page.keyboard.type("X");
  await expect(composer.locator(".cm-md-strong")).toHaveText("**bXd**");
});
