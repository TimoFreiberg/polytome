import { expect, test } from "@playwright/test";

test("completed end-turn agent messages render bottom-left relative timestamp, hover tooltip, and visible copy button", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const now = Date.now();
  const fiveMinAgo = now - 5 * 60_000;
  const twoHoursAgo = now - 2 * 3_600_000;
  const justNow = now - 10_000;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:ts-copy",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-ts-copy",
              project_path: "/repo",
              project_name: "repo",
              title: "End-Turn Timestamp Test",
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
              archive_risk: {
                requires_double_confirm: false,
                at_risk_items: [],
              },
            },
          ],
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
          session_key: "local:ts-copy",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "End-Turn Timestamp Test",
            title_is_manual: false,
            starred: false,
            cwd: "/repo",
            project_cwd: "/repo",
            active_facet: "execute",
            active_model: "gpt-5.4",
            model_options: {},
            permission_monitor: "ask",
            notification_autodrain: false,
          },
          transcript: [
            {
              kind: "turn",
              turn_id: "t-hours",
              generation: 1,
              prompt_id: "p-hours",
              user_prompt: { text: "Earlier prompt", images_count: 0 },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Answer from two hours ago.",
              completion: { state: "completed_collapsed", duration_ms: 1200 },
              started_at_ms: twoHoursAgo - 5000,
              ended_at_ms: twoHoursAgo,
            },
            {
              kind: "turn",
              turn_id: "t-mins",
              generation: 2,
              prompt_id: "p-mins",
              user_prompt: { text: "Recent prompt", images_count: 0 },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Answer from five minutes ago.",
              completion: { state: "completed_collapsed", duration_ms: 900 },
              started_at_ms: fiveMinAgo - 2000,
              ended_at_ms: fiveMinAgo,
            },
            {
              kind: "turn",
              turn_id: "t-now",
              generation: 3,
              prompt_id: "p-now",
              user_prompt: { text: "Latest prompt", images_count: 0 },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: "Brand new answer.",
              completion: { state: "completed_collapsed", duration_ms: 400 },
              started_at_ms: justNow - 1000,
              ended_at_ms: justNow,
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
        data = { session_key: "local:ts-copy", entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/");
  await expect(page.locator("[data-composer]")).toBeVisible({ timeout: 10_000 });

  // Move pointer away from transcript so we measure true resting state.
  await page.mouse.move(4, 4);

  const cases: Array<{ turnId: string; expectedText: string }> = [
    { turnId: "t-hours", expectedText: "2h ago" },
    { turnId: "t-mins", expectedText: "5m ago" },
    { turnId: "t-now", expectedText: "just now" },
  ];

  for (const c of cases) {
    const meta = page.locator(`[data-turn="${c.turnId}"] .answer-meta`);
    const timeEl = meta.locator("time.msg-time");
    const copyBtn = meta.locator('button.msg-action[data-copy-kind="answer"]');

    await expect(timeEl).toBeVisible();
    await expect(timeEl).toHaveText(c.expectedText);

    // Full absolute timestamp in title attribute (hover tooltip) and ISO datetime.
    const title = await timeEl.getAttribute("title");
    expect(title && title.length > 8).toBe(true);
    expect(await timeEl.getAttribute("datetime")).toMatch(
      /^\d{4}-\d{2}-\d{2}T/,
    );

    // Copy button is visibly present at rest (opacity > 0) right next to the timestamp.
    await expect(copyBtn).toBeVisible();
    const restOpacity = await copyBtn.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).opacity),
    );
    expect(restOpacity).toBeGreaterThan(0);

    // Bottom-left alignment: copy button sits immediately to the right of the timestamp.
    const layout = await meta.evaluate((el) => {
      const t = el.querySelector("time.msg-time")!.getBoundingClientRect();
      const b = el
        .querySelector('button[data-copy-kind="answer"]')!
        .getBoundingClientRect();
      const wrap = el.closest(".answer-wrap")!.getBoundingClientRect();
      return {
        timeLeftOffset: Math.abs(t.left - wrap.left),
        btnRightOfTime: b.left >= t.right - 1,
        sameRow: Math.abs(t.top + t.height / 2 - (b.top + b.height / 2)) < 6,
      };
    });
    expect(layout.timeLeftOffset).toBeLessThanOrEqual(4);
    expect(layout.btnRightOfTime).toBe(true);
    expect(layout.sameRow).toBe(true);
  }

  // Resting copy icon must meet WCAG 3:1 non-text contrast in both dark and light themes.
  for (const variant of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: variant });
    await expect(page.locator(".shell")).toHaveAttribute(
      "data-variant",
      variant,
    );

    const contrast = await page
      .locator('[data-turn="t-mins"] .answer-meta button.msg-action[data-copy-kind="answer"]')
      .evaluate((el) => {
        function parseRgba(
          str: string,
        ): [number, number, number, number] {
          const m = str.match(
            /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/,
          );
          if (!m) throw new Error(`Unparseable color: ${str}`);
          return [
            Number(m[1]),
            Number(m[2]),
            Number(m[3]),
            m[4] === undefined ? 1 : Number(m[4]),
          ];
        }
        function relativeLuminance(rgb: readonly [number, number, number]): number {
          const lin = rgb.map((c) => {
            const v = c / 255;
            return v <= 0.04045
              ? v / 12.92
              : Math.pow((v + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
        }
        function contrastRatio(
          a: readonly [number, number, number],
          b: readonly [number, number, number],
        ): number {
          const la = relativeLuminance(a);
          const lb = relativeLuminance(b);
          return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
        }

        // Resolve effective opaque background by walking up ancestors.
        let bg: [number, number, number] = [255, 255, 255];
        for (let cur: Element | null = el; cur; cur = cur.parentElement) {
          const [r, g, b, a] = parseRgba(getComputedStyle(cur).backgroundColor);
          if (a >= 0.999) {
            bg = [r, g, b];
            break;
          }
        }

        const style = getComputedStyle(el);
        const [fr, fg, fb, fa] = parseRgba(style.color);
        const opacity = Number.parseFloat(style.opacity);
        const effectiveAlpha = fa * opacity;
        const composited: [number, number, number] = [
          fr * effectiveAlpha + bg[0] * (1 - effectiveAlpha),
          fg * effectiveAlpha + bg[1] * (1 - effectiveAlpha),
          fb * effectiveAlpha + bg[2] * (1 - effectiveAlpha),
        ];

        return {
          opacity,
          ratio: contrastRatio(composited, bg),
        };
      });

    expect(contrast.opacity).toBeGreaterThan(0);
    expect(contrast.opacity).toBeLessThan(1);
    expect(contrast.ratio).toBeGreaterThanOrEqual(3.0);
  }

  // Hovering the answer raises the copy button to full opacity (1).
  const minsWrap = page.locator('[data-turn="t-mins"] .answer-wrap');
  await minsWrap.hover();
  await expect(
    minsWrap.locator('button.msg-action[data-copy-kind="answer"]'),
  ).toHaveCSS("opacity", "1");
});
