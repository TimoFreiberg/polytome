import { expect, test } from "@playwright/test";

const SCRATCH_HTML =
  "/Users/timo/.local/share/polytoken/sessions-v1/s-abs/scratch/erde-jahreszeiten.html";
const EXTERNAL_MD = "/tmp/external-docs/notes.md";

test("clicking an absolute .html link opens HtmlArtifactPane and external .md opens read-only without fs_watch errors", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const rpcCalls: Array<{ type: string; [k: string]: unknown }> = [];

  await page.route("http://127.0.0.1:41999/sandbox/ticket-abs-html/index.html", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body><h1 id='seasons-heading'>Erde Jahreszeiten</h1></body></html>",
    });
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      rpcCalls.push(req);
      let data: unknown = { applied: true };

      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:s-abs",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-abs",
              project_path: "/repo",
              project_name: "repo",
              title: "Absolute File Links Test",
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
          session_key: "local:s-abs",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "Absolute File Links Test",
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
                text: "Generate the seasons diagram",
                images_count: 0,
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: [
                `Created interactive diagram: ${SCRATCH_HTML}`,
                "",
                `External notes: ${EXTERNAL_MD}`,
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
        data = { session_key: "local:s-abs", entries: [] };
      } else if (req.type === "resolve_transcript_paths") {
        const candidates = Array.isArray(req.candidates) ? req.candidates : [];
        data = {
          matches: candidates.map((candidate: string) => {
            if (candidate === SCRATCH_HTML || candidate === EXTERNAL_MD) {
              return {
                candidate,
                best: {
                  rel_path: candidate,
                  abs_path: candidate,
                  line: null,
                  col: null,
                  source: "explicit",
                  workspace: null,
                },
                alternatives: [],
                fallback_banner: null,
                deleted_workspace: null,
                retained_diff_preview: null,
              };
            }
            return {
              candidate,
              best: null,
              alternatives: [],
              fallback_banner: null,
              deleted_workspace: null,
              retained_diff_preview: null,
            };
          }),
        };
      } else if (req.type === "open_artifact_ticket") {
        data = {
          sandbox_url: "http://127.0.0.1:41999/sandbox/ticket-abs-html/index.html",
          frame_nonce: "nonce-abs-1",
          content_kind: "html",
          raw_text: null,
          resolved_path: SCRATCH_HTML,
          project_rel_path: null,
          is_scratch: true,
        };
      } else if (req.type === "fs_read") {
        if (req.rel_path === SCRATCH_HTML) {
          data = {
            rel_path: SCRATCH_HTML,
            content: "<!doctype html><html><body><h1>Erde Jahreszeiten</h1></body></html>\n",
            sha256: "sha-scratch-html",
            size: 68,
            truncated: false,
          };
        } else if (req.rel_path === EXTERNAL_MD) {
          data = {
            rel_path: EXTERNAL_MD,
            content: "# External Notes\n\nRead-only content.\n",
            sha256: "sha-ext-md",
            size: 37,
            truncated: false,
            read_only: true,
          };
        }
      } else if (req.type === "fs_watch_start") {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: false,
              error: {
                code: "path_outside_root",
                message: "path escapes project root",
              },
            },
          }),
        );
        return;
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");

  // 1. Click absolute scratch .html link -> opens HtmlArtifactPane in right sidebar.
  const htmlLink = page.locator(`a[data-file-link="${SCRATCH_HTML}"]`);
  await expect(htmlLink).toBeVisible();
  await htmlLink.click();

  const artifactViewer = page.locator(
    `[data-artifact-viewer][data-artifact-path="${SCRATCH_HTML}"]`,
  );
  await expect(artifactViewer).toBeVisible();
  const frame = page.frameLocator("iframe[data-artifact-frame]");
  await expect(frame.locator("#seasons-heading")).toHaveText("Erde Jahreszeiten");

  // Toggle View source -> opens FileViewer for the scratch HTML without fs_watch_start.
  const viewSourceBtn = page.locator("[data-artifact-view-source]");
  await expect(viewSourceBtn).toBeVisible();
  await viewSourceBtn.click();

  const htmlSourceViewer = page.locator(
    `[data-file-viewer][data-file-path="${SCRATCH_HTML}"]`,
  );
  await expect(htmlSourceViewer).toBeVisible();
  await expect(htmlSourceViewer).toContainText("Erde Jahreszeiten");
  await expect(page.locator("[data-watch-paused-notice]")).toHaveCount(0);

  // Toggle back to artifact preview.
  await page.locator("[data-artifact-preview]").click();
  await expect(artifactViewer).toBeVisible();

  // 2. Click external non-scratch .md link -> opens read-only in FileViewer.
  const mdLink = page.locator(`a[data-file-link="${EXTERNAL_MD}"]`);
  await expect(mdLink).toBeVisible();
  await mdLink.click();

  const mdViewer = page.locator(
    `[data-file-viewer][data-file-path="${EXTERNAL_MD}"]`,
  );
  await expect(mdViewer).toBeVisible();
  await expect(mdViewer.locator("[data-file-readonly-badge]")).toHaveText("Read-only");
  await expect(page.locator("[data-watch-paused-notice]")).toHaveCount(0);
  // Directory breadcrumbs for external absolute paths are static spans (not clickable FileTree buttons).
  await expect(mdViewer.locator("button[data-file-crumb-dir]")).toHaveCount(0);
  await expect(mdViewer.locator("span[data-file-crumb-dir]")).toHaveCount(2);

  // Verify fs_watch_start and fs_write were never called for absolute paths.
  expect(rpcCalls.filter((c) => c.type === "fs_watch_start")).toHaveLength(0);
  expect(rpcCalls.filter((c) => c.type === "fs_write")).toHaveLength(0);
});
