import { test, expect, type Page } from "@playwright/test";

const SESSION_COUNT = 35;

function makeSummary(index: number) {
  const num = String(index).padStart(2, "0");
  return {
    session_key: `local:s-${num}`,
    host_id: "local",
    remote_host_label: null,
    session_id: `s-${num}`,
    project_path: "/tmp/sidebar-geom-proj",
    project_name: "sidebar-geom-proj",
    title: `Session ${num} — geometry check`,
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

function makeTranscript(sessionKey: string) {
  const turns = [];
  for (let i = 1; i <= 10; i += 1) {
    turns.push({
      kind: "turn",
      turn_id: `turn-${sessionKey}-${i}`,
      generation: i,
      prompt_id: `p-${sessionKey}-${i}`,
      user_prompt: {
        text: `Prompt ${i} for ${sessionKey}`,
        images_count: 0,
        attachments: [],
      },
      activity_groups: [],
      pre_answer_prose: [],
      final_answer_markdown:
        `Turn ${i} paragraph one: Alpha beta gamma delta epsilon zeta.\n\n` +
        `Turn ${i} paragraph two: Quoting distinct phrase-${i}-geom for comment chip testing.`,
      completion: {
        state: "completed_collapsed",
        duration_ms: 120,
      },
      started_at_ms: Date.now() - (12 - i) * 5000,
      ended_at_ms: Date.now() - (12 - i) * 5000 + 120,
    });
  }
  return turns;
}

async function setupMock(page: Page) {
  const summaries = Array.from({ length: SESSION_COUNT }, (_, i) =>
    makeSummary(i + 1),
  );
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: summaries,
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
        const key = String(req.session_key || "local:s-01");
        data = {
          session_key: key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: `Title for ${key}`,
            title_is_manual: false,
            starred: false,
            cwd: "/tmp/sidebar-geom-proj",
            project_cwd: "/tmp/sidebar-geom-proj",
            active_facet: "execute",
            active_model: "gpt-5.4",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          transcript: makeTranscript(key),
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
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

async function selectTranscriptParagraph(page: Page, paragraphIndex: number) {
  const para = page.locator(".pane .markdown p").nth(paragraphIndex);
  await expect(para).toBeVisible();
  const box = await para.boundingBox();
  if (!box) throw new Error("Paragraph has no bounding box");
  await page.mouse.dblclick(box.x + 24, box.y + box.height / 2);
}

test.describe("Sidebar scroll geometry and hit-testing", () => {
  test("bottom sidebar rows preserve scroll offset and exact click targets across long drafts, comment chips, and hover previews", async ({
    page,
  }) => {
    await setupMock(page);
    await page.goto("/");
    await expect(page.locator(".sidebar .session.row")).toHaveCount(
      SESSION_COUNT,
    );
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Non-scroll ancestors must use overflow: clip (never scroll containers)
    const initialDiag = await page.evaluate(() =>
      window.__ptSidebarDiagnostics?.(),
    );
    expect(initialDiag).toBeTruthy();
    expect(initialDiag!.body?.overflowX).toBe("clip");
    expect(initialDiag!.body?.overflowY).toBe("clip");
    expect(initialDiag!.shell?.overflowX).toBe("clip");
    expect(initialDiag!.shell?.overflowY).toBe("clip");
    expect(initialDiag!.sidebar?.overflowX).toBe("clip");
    expect(initialDiag!.sidebar?.overflowY).toBe("clip");
    expect(initialDiag!.hitMismatches).toEqual([]);

    // Scroll sidebar near the bottom while keeping local:s-01 active
    const targetScrollTop = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>("aside.sidebar > .scroll")!;
      sc.scrollTop = sc.scrollHeight - sc.clientHeight;
      return sc.scrollTop;
    });
    expect(targetScrollTop).toBeGreaterThan(200);

    // 1. Type a long draft that grows the composer past its 40dvh height cap
    const longDraft = Array.from(
      { length: 28 },
      (_, i) => `Draft line ${i + 1}: testing composer growth past 40dvh cap`,
    ).join("\n");
    await page.evaluate((text) => {
      const el = document.querySelector<HTMLElement>("[data-composer]")!;
      el.focus({ preventScroll: true });
      document.execCommand("insertText", false, text);
    }, longDraft);
    await page.waitForTimeout(100);

    // 2. Trigger hover preview on a bottom row
    const row33 = page.locator(
      'aside.sidebar .session.row[data-session-id="local:s-33"]',
    );
    const row33Box = await row33.boundingBox();
    expect(row33Box).toBeTruthy();
    await page.mouse.move(
      row33Box!.x + 60,
      row33Box!.y + row33Box!.height / 2,
    );
    await page.waitForTimeout(500);

    // 3. Select transcript text and add multiple comment chips (first-chip 28px padding + subsequent)
    for (const idx of [17, 18, 19]) {
      await selectTranscriptParagraph(page, idx);
      const pinBtn = page.locator(".pin .pin-comment");
      await expect(pinBtn).toBeVisible();
      await pinBtn.click();
      await page.locator(".pin textarea").fill(`Note ${idx}`);
      await page.locator(".pin .pin-submit").click();
      await page.waitForTimeout(60);
    }

    // Verify zero ancestor scroll, preserved sidebar scrollTop, and zero hit mismatches
    const afterDiag = await page.evaluate(() =>
      window.__ptSidebarDiagnostics?.(),
    );
    expect(afterDiag).toBeTruthy();
    expect(afterDiag!.windowScrollY).toBe(0);
    expect(afterDiag!.documentElement?.scrollTop).toBe(0);
    expect(afterDiag!.body?.scrollTop).toBe(0);
    expect(afterDiag!.shell?.scrollTop).toBe(0);
    expect(afterDiag!.sidebar?.scrollTop).toBe(0);
    expect(afterDiag!.sidebarScroll?.scrollTop).toBeCloseTo(targetScrollTop, 0);
    expect(afterDiag!.hitMismatches).toEqual([]);

    // Verify real capture-phase pointerdown/click at fixed viewport coordinates hits the bottom row
    const clickSetup = await page.evaluate(() => {
      const rows = Array.from(
        document.querySelectorAll<HTMLElement>("aside.sidebar .session.row"),
      );
      const target = rows[rows.length - 2]!; // local:s-34
      const r = target.getBoundingClientRect();
      const events: Array<{ type: string; sessionId: string | null }> = [];
      const record = (e: Event) => {
        const row = (e.target as Element | null)?.closest<HTMLElement>(
          ".session.row",
        );
        events.push({
          type: e.type,
          sessionId: row?.dataset.sessionId ?? null,
        });
      };
      window.addEventListener("pointerdown", record, true);
      window.addEventListener("click", record, true);
      (window as unknown as Record<string, unknown>).__ptClickEvents = events;
      (window as unknown as Record<string, unknown>).__ptCleanupClick = () => {
        window.removeEventListener("pointerdown", record, true);
        window.removeEventListener("click", record, true);
      };
      return {
        expectedId: target.dataset.sessionId!,
        x: Math.round(r.left + 80),
        y: Math.round((r.top + r.bottom) / 2),
      };
    });

    await page.mouse.click(clickSetup.x, clickSetup.y);
    const clickEvents = await page.evaluate(() => {
      const ev = (window as unknown as Record<string, unknown>)
        .__ptClickEvents as Array<{ type: string; sessionId: string | null }>;
      (
        (window as unknown as Record<string, unknown>).__ptCleanupClick as () => void
      )();
      return ev;
    });
    expect(clickEvents).toEqual([
      { type: "pointerdown", sessionId: clickSetup.expectedId },
      { type: "click", sessionId: clickSetup.expectedId },
    ]);
  });

  test("keyboard session reveal scrolls only aside.sidebar > .scroll without scrolling ancestors", async ({
    page,
  }) => {
    await setupMock(page);
    await page.goto("/");
    await expect(page.locator(".sidebar .session.row")).toHaveCount(
      SESSION_COUNT,
    );

    // Scroll sidebar to the bottom while local:s-01 is active
    await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>("aside.sidebar > .scroll")!;
      sc.scrollTop = sc.scrollHeight;
    });

    // Blur composer and trigger next session via keyboard (Alt+ArrowDown / next session)
    // Click local:s-35 then switch back to local:s-02 via Alt+ArrowDown or history back
    await page
      .locator('aside.sidebar .session.row[data-session-id="local:s-35"] > button.fill')
      .click();
    await expect(
      page.locator('aside.sidebar .session.row[data-session-id="local:s-35"]'),
    ).toHaveClass(/chosen/);

    // Scroll back to top so local:s-35 is offscreen below, then navigate back to local:s-01 (offscreen above) or s-35
    await page.locator("[data-nav-back]").click();
    await expect(
      page.locator('aside.sidebar .session.row[data-session-id="local:s-01"]'),
    ).toHaveClass(/chosen/);

    // Wait for rAF revealRowInSidebar to scroll local:s-01 into view
    await expect
      .poll(async () => {
        return page.evaluate(() => {
          const sc = document.querySelector<HTMLElement>(
            "aside.sidebar > .scroll",
          )!;
          const row = document.querySelector<HTMLElement>(
            'aside.sidebar .session.row[data-session-id="local:s-01"]',
          )!;
          const sr = sc.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          return rr.top >= sr.top - 1 && rr.bottom <= sr.bottom + 1;
        });
      })
      .toBe(true);

    const diag = await page.evaluate(() => window.__ptSidebarDiagnostics?.());
    expect(diag!.windowScrollY).toBe(0);
    expect(diag!.documentElement?.scrollTop).toBe(0);
    expect(diag!.body?.scrollTop).toBe(0);
    expect(diag!.shell?.scrollTop).toBe(0);
    expect(diag!.sidebar?.scrollTop).toBe(0);
    expect(diag!.hitMismatches).toEqual([]);
  });
});
