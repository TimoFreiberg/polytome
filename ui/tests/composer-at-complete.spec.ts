import { test, expect, type Page } from "@playwright/test";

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
          dev_ui_feedback_enabled: false,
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
    const tn = el.firstChild as Text;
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
  await expect(listbox).toHaveCount(0);
  await expect.poll(() => pendingSearches.length).toBe(2);
  expect(pendingSearches[1].query).toBe("fastz");
  // Resolve with no files -> still empty.
  pendingSearches[1].resolve([]);
  await page.waitForTimeout(50);
  await expect(listbox).toHaveCount(0);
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
    const tn = el.firstChild as Text;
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
    const tn = el.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, 6);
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
    const tn = el.firstChild as Text;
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
    const tn = el.firstChild as Text;
    const r = document.createRange();
    r.setStart(tn, 6);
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
    const after = el.lastChild as Text;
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
