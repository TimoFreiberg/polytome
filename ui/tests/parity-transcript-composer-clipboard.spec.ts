import { test, expect, type Page } from "@playwright/test";

function makeSessionSummary() {
  return {
    session_key: "local:pcc",
    session_id: "pcc",
    host_id: "local",
    title: "Parity Transcript Composer Clipboard",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

const LONG_PROMPT =
  "Investigate the latency regression across the ingestion pipeline when batch sizes exceed 1000 rows\n" +
  "and compare the memory footprint before and after streaming decompression with tail marker SHOULD_NOT_APPEAR_IN_ARIA_LABEL";

function makeView() {
  return {
    session_key: "local:pcc",
    header: {
      title: "Parity Transcript Composer Clipboard",
      active_model: "Model",
      permission_monitor: "standard",
      active_facet: "execute",
    },
    catalog: {
      models: [{ locator: "Model", provider: "test" }],
      facets: [{ name: "execute", description: "Execute" }],
      mcp_servers: [],
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: LONG_PROMPT },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 400 },
        final_answer_markdown:
          "Updated config and handler.\n\n```ts\nexport const answer = 42;\n```\n\n| Key | Value |\n| --- | --- |\n| mode | fast |\n",
      },
      {
        kind: "turn",
        turn_id: "t-2",
        prompt_id: "p-2",
        generation: 1,
        user_prompt: { text: "Second short prompt" },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 250 },
        final_answer_markdown: "Done.",
      },
    ],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  };
}

function makeEvidence() {
  return {
    session_key: "local:pcc",
    entries: [
      {
        kind: "edit",
        abs_path: "/repo/atlas/src/config.json",
        turn_index: 0,
        prompt_id: "p-1",
        call_id: "c-1",
        diff_preview: {
          summary: "Edited src/config.json",
          added_lines: 3,
          removed_lines: 1,
          omitted_line_count: 0,
          lines: [
            { kind: "hunk", old_start: 1, old_len: 2, new_start: 1, new_len: 4 },
            { kind: "removed", text: '"timeout": 1000' },
            { kind: "added", text: '"timeout": 5000' },
          ],
        },
      },
    ],
  };
}

async function setupMock(
  page: Page,
  opts?: {
    holdFileSearch?: boolean;
    fileSearchEntries?: Array<{ path: string; kind: "file" | "dir" }>;
  },
) {
  const fileSearchCalls: Array<{ query: string; type: string }> = [];
  let releaseFileSearch: (() => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [makeSessionSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return reply(makeView());
      }
      if (req.type === "session_evidence") {
        return reply(makeEvidence());
      }
      if (
        req.type === "search_session_files" ||
        req.type === "search_project_files"
      ) {
        fileSearchCalls.push({ query: String(req.query ?? ""), type: req.type });
        const entries = opts?.fileSearchEntries ?? [
          { path: "src/config.json", kind: "file" },
        ];
        if (opts?.holdFileSearch) {
          releaseFileSearch = () => reply({ entries, truncated: false });
          return;
        }
        return reply({ entries, truncated: false });
      }
      return reply();
    });
  });

  await page.goto("/?pt_token=test");
  await expect(page.getByText("Updated config and handler.")).toBeVisible();

  return {
    fileSearchCalls,
    releaseSearch: () => {
      releaseFileSearch?.();
      releaseFileSearch = null;
    },
  };
}

test.describe("Transcript / Composer / Clipboard parity regressions", () => {
  test("turn-edits card shows calm Review button and expands to stat rows only (no inline hunk previews)", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await setupMock(page);

    const card = page.locator("[data-turn-edits-card]").first();
    await expect(card).toBeVisible();

    const reviewBtn = card.locator("[data-view-wc-diff]");
    await expect(reviewBtn).toHaveText("Review");

    // Verify calm neutral styling (matches --line border and --bg background, no gold/accent highlight).
    const styleCheck = await reviewBtn.evaluate((el) => {
      const btnStyle = getComputedStyle(el);
      const probe = document.createElement("div");
      probe.style.border = "1px solid var(--line)";
      probe.style.backgroundColor = "var(--bg)";
      el.parentElement!.append(probe);
      const expected = getComputedStyle(probe);
      const result = {
        btnBg: btnStyle.backgroundColor,
        btnBorder: btnStyle.borderTopColor,
        expectedBg: expected.backgroundColor,
        expectedBorder: expected.borderTopColor,
      };
      probe.remove();
      return result;
    });
    expect(styleCheck.btnBg).toBe(styleCheck.expectedBg);
    expect(styleCheck.btnBorder).toBe(styleCheck.expectedBorder);

    // Expanding shows file stat row with badge, path, and +3 −1 counts, but ZERO hunk previews.
    await card.locator("[data-turn-edits-toggle]").click();
    await expect(card).toHaveAttribute("data-turn-edits-expanded", "true");
    const row = card.locator('[data-turn-edit-file="src/config.json"]');
    await expect(row).toBeVisible();
    await expect(row).toContainText("+3");
    await expect(row).toContainText("1");
    await expect(card.locator(".turn-edit-previews")).toHaveCount(0);
    await expect(card.locator("[data-turn-edit-preview]")).toHaveCount(0);
    await expect(card).not.toContainText('"timeout": 5000');
  });

  test("dropping a browser File without native path reads its content instead of attaching same-basename project file", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const { fileSearchCalls } = await setupMock(page, {
      fileSearchEntries: [{ path: "src/config.json", kind: "file" }],
    });

    const composer = page.locator("[data-composer]");
    await composer.click();

    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(['{"externalOnly": true}'], "config.json", {
          type: "application/json",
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

    await expect(composer).toContainText('{"externalOnly": true}');
    await expect(composer).not.toContainText("@src/config.json");
    expect(fileSearchCalls).toHaveLength(0);

    // Dropping a genuine file:// URI inside the project DOES attach @src/config.json.
    await composer.fill("");
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData("text/uri-list", "file:///repo/atlas/src/config.json");
      el.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        }),
      );
    });
    await expect(composer).toContainText("@src/config.json");
  });

  test("composer aria-expanded stays true while Searching files… or No matching files is visible", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const { fileSearchCalls, releaseSearch } = await setupMock(page, {
      holdFileSearch: true,
      fileSearchEntries: [],
    });

    const composer = page.locator("[data-composer]");
    await expect(composer).toHaveAttribute("aria-expanded", "false");

    await composer.click();
    await page.keyboard.insertText("@zzz_missing");

    await expect(page.locator("[data-suggestions-empty]")).toContainText(
      "Searching files…",
    );
    await expect(composer).toHaveAttribute("aria-expanded", "true");

    await expect.poll(() => fileSearchCalls.length).toBe(1);
    releaseSearch();
    await expect(page.locator("[data-suggestions-empty]")).toContainText(
      "No matching files",
    );
    await expect(composer).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("Escape");
    await expect(composer).toHaveAttribute("aria-expanded", "false");
  });

  test("minimap aria-label reuses truncated preview and is capped at 120 chars", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await setupMock(page);

    const firstMinimapBtn = page.locator(".minimap button").first();
    await expect(firstMinimapBtn).toBeVisible();

    const ariaLabel = await firstMinimapBtn.getAttribute("aria-label");
    expect(ariaLabel).toBeTruthy();
    expect(ariaLabel!.startsWith("Jump to ")).toBe(true);
    expect(ariaLabel!.length).toBeLessThanOrEqual(120);
    expect(ariaLabel).not.toContain("SHOULD_NOT_APPEAR_IN_ARIA_LABEL");
    expect(ariaLabel).not.toContain("\n");
  });

  test("clipboard failure surfaces shared accessible notice instead of failing silently", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () => Promise.reject(new Error("Clipboard blocked")),
        },
      });
      document.execCommand = () => false;
    });

    await setupMock(page);

    const notice = page.locator("[data-clipboard-notice]");

    // 1. Transcript prompt/answer copy button.
    const answerCopy = page.locator('[data-copy-kind="answer"]').first();
    await answerCopy.click();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute("role", "status");
    await expect(notice).toHaveAttribute("aria-live", "polite");
    await expect(notice).toHaveText("Couldn't copy to clipboard");
    await expect(answerCopy).not.toHaveClass(/\bcopied\b/);

    // 2. Code block copy button (codeHighlight.ts).
    await notice.evaluate((el) => el.remove());
    const codeCopy = page.locator("[data-copy-code]").first();
    await codeCopy.click();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText("Couldn't copy to clipboard");
    await expect(codeCopy).not.toHaveClass(/\bcopied\b/);

    // 3. Inline table copy button (Transcript.tsx).
    await notice.evaluate((el) => el.remove());
    const tableCopy = page.locator("[data-copy-table]").first();
    await tableCopy.click();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText("Couldn't copy to clipboard");
    await expect(tableCopy).not.toHaveClass(/\bcopied\b/);

    // 4. Expanded table modal copy button (Transcript.tsx).
    await notice.evaluate((el) => el.remove());
    await page.locator("[data-expand-table]").first().click();
    const modalCopy = page.locator("[data-table-modal-copy]");
    await expect(modalCopy).toBeVisible();
    await modalCopy.click();
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText("Couldn't copy to clipboard");
    await expect(modalCopy).not.toHaveClass(/\bcopied\b/);
  });
});
