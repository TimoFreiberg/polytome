import { expect, test } from "@playwright/test";

const SCRATCH_PATH =
  "/Users/timo/.local/share/polytome/sessions-v1/s-copy/scratch/report.md";
const CODE_ABS_PATH = "/repo/.workspaces/a/src/lib.rs:42";

test("rich absolute file links expose a working copy-path button without triggering navigation", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const rpcCalls: string[] = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      rpcCalls.push(req.type);
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:copy",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-copy",
              project_path: "/repo",
              project_name: "repo",
              title: "File Link Copy Test",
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
          session_key: "local:copy",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "File Link Copy Test",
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
              turn_id: "t-1",
              generation: 1,
              prompt_id: "p-1",
              user_prompt: {
                text: "Where is the scratch report?",
                images_count: 0,
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: [
                `Scratch report: ${SCRATCH_PATH}`,
                "",
                `Inline code path: \`${CODE_ABS_PATH}\` and relative \`src/lib.rs\`.`,
              ].join("\n"),
              completion: { state: "completed_collapsed", duration_ms: 420 },
              started_at_ms: Date.now() - 2000,
              completed_at_ms: Date.now() - 1000,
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
        data = { session_key: "local:copy", entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  // Capture clipboard writes reliably across Chromium and WebKit.
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
  });

  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto("/");

  const scratchLink = page.locator(`a[data-file-link="${SCRATCH_PATH}"]`);
  await expect(scratchLink).toBeVisible({ timeout: 10_000 });
  await expect(scratchLink).toHaveText("report.md");

  // Copy button is adjacent inside .file-link-group (not nested inside <a>).
  await expect(scratchLink.locator("[data-file-link-copy]")).toHaveCount(0);
  const scratchCopyBtn = page.locator(
    `.file-link-group > button.file-link-copy[data-file-link-copy="${SCRATCH_PATH}"]`,
  );
  await expect(scratchCopyBtn).toBeVisible();

  // Relative link does not get a copy button.
  const relLink = page.locator('a[data-file-link="src/lib.rs"]');
  await expect(relLink).toBeVisible();
  await expect(
    page.locator('[data-file-link-copy="src/lib.rs"]'),
  ).toHaveCount(0);

  // Clicking the copy button copies the full scratch path, shows .copied feedback, and does not open a file tab.
  const rpcCountBefore = rpcCalls.length;
  await scratchCopyBtn.click();

  await expect(scratchCopyBtn).toHaveClass(/\bcopied\b/);
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ??
          [],
      ),
    )
    .toEqual([SCRATCH_PATH]);

  // No file navigation RPCs (resolve_file_link / fs_read / etc.) were triggered.
  expect(rpcCalls.slice(rpcCountBefore)).toEqual([]);

  // Feedback clears back to default state after ~1.2s.
  await expect(scratchCopyBtn).not.toHaveClass(/\bcopied\b/, {
    timeout: 2500,
  });

  // Also verify inline-code absolute path copy button works.
  const codeCopyBtn = page.locator(
    `.file-link-group > button.file-link-copy[data-file-link-copy="${CODE_ABS_PATH}"]`,
  );
  await expect(codeCopyBtn).toBeVisible();
  await codeCopyBtn.click();
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ??
          [],
      ),
    )
    .toEqual([SCRATCH_PATH, CODE_ABS_PATH]);
});
