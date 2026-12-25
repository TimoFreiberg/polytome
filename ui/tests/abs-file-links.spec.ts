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
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      if (!req || typeof req.type !== "string") return;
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

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("external Markdown links and images resolve against their containing directory in both Live Preview and Read mode without falling back to project_root", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const REPORT_MD = "/tmp/report/notes.md";
  const SIBLING_MD = "/tmp/report/sibling.md";
  const ABS_OTHER_MD = "/abs/other.md";
  const SIBLING_PNG = "/tmp/report/chart.png";

  const rpcCalls: Array<{ type: string; [k: string]: unknown }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);
      let data: unknown = { applied: true };

      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:s-ext-md",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-ext-md",
              project_path: "/repo",
              project_name: "repo",
              title: "External Markdown Links Test",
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
          session_key: "local:s-ext-md",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "External Markdown Links Test",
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
                text: "Open external report",
                images_count: 0,
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: `Report ready: ${REPORT_MD}`,
              completion: { state: "completed_collapsed", duration_ms: 210 },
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
        data = { session_key: "local:s-ext-md", entries: [] };
      } else if (req.type === "resolve_transcript_paths") {
        const candidates = Array.isArray(req.candidates) ? req.candidates : [];
        const existing = new Set([REPORT_MD, SIBLING_MD, ABS_OTHER_MD]);
        data = {
          matches: candidates.map((candidate: string) => {
            if (existing.has(candidate)) {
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
      } else if (req.type === "fs_read") {
        if (req.rel_path === REPORT_MD) {
          data = {
            rel_path: REPORT_MD,
            content: [
              "# External Report",
              "",
              "![Sibling Chart](./chart.png)",
              "",
              "![Missing Chart](missing.png)",
              "",
              "- [Sibling Doc](./sibling.md)",
              "- [Missing Details](details.md)",
              "- [Absolute Other](/abs/other.md)",
              "",
            ].join("\n"),
            sha256: "sha-report",
            size: 180,
            truncated: false,
            read_only: true,
          };
        } else if (req.rel_path === SIBLING_MD) {
          data = {
            rel_path: SIBLING_MD,
            content: "# External Sibling\n\nLoaded from /tmp/report/sibling.md.\n",
            sha256: "sha-sibling",
            size: 56,
            truncated: false,
            read_only: true,
          };
        } else if (req.rel_path === ABS_OTHER_MD) {
          data = {
            rel_path: ABS_OTHER_MD,
            content: "# Absolute Other\n\nLoaded from /abs/other.md.\n",
            sha256: "sha-abs-other",
            size: 45,
            truncated: false,
            read_only: true,
          };
        } else if (req.rel_path === "details.md") {
          // Writable project-root file with the same name as the missing external sibling.
          data = {
            rel_path: "details.md",
            content: "# Project Root Details (WRONG FILE)\n",
            sha256: "sha-proj-details",
            size: 36,
            truncated: false,
            read_only: false,
          };
        }
      } else if (req.type === "fs_read_image") {
        if (req.rel_path === SIBLING_PNG || req.rel_path === "missing.png") {
          // Project root has `missing.png`, external dir only has `/tmp/report/chart.png`.
          data = {
            rel_path: req.rel_path,
            mime: "image/png",
            data_base64: TINY_PNG_BASE64,
            sha256: "sha-img",
            size: 67,
          };
        } else {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "not_found", message: `not found: ${req.rel_path}` },
              },
            }),
          );
          return;
        }
      } else if (req.type === "fs_list") {
        // Project root has details.md; external doc MUST NEVER query fs_list.
        data = {
          entries: [
            { rel_path: "details.md", name: "details.md", kind: "file", size: 36 },
          ],
        };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");

  // Open /tmp/report/notes.md from transcript.
  const reportLink = page.locator(`a[data-file-link="${REPORT_MD}"]`);
  await expect(reportLink).toBeVisible();
  await reportLink.click();

  const reportViewer = page.locator(
    `[data-file-viewer][data-file-path="${REPORT_MD}"]`,
  );
  await expect(reportViewer).toBeVisible();
  await expect(reportViewer.locator("[data-file-readonly-badge]")).toHaveText("Read-only");

  // --- 1. Live Preview mode (default) ---
  await expect(page.locator('[data-md-mode="live"]')).toHaveAttribute("aria-pressed", "true");
  const liveEditor = reportViewer.locator("[data-cm-editor]");
  await expect(liveEditor).toHaveAttribute("data-cm-md-mode", "live");

  // Sibling image resolves to /tmp/report/chart.png; missing sibling image errors without loading project missing.png.
  await expect(
    liveEditor.locator(`img[data-md-live-image-loaded="${SIBLING_PNG}"]`),
  ).toBeVisible();
  await expect(
    liveEditor.locator('[data-md-live-image="missing.png"][data-md-live-image-error="true"]'),
  ).toBeVisible();

  // Cmd+click missing sibling link (details.md) -> shows not-found toast and NEVER opens project details.md.
  const liveMissingLink = liveEditor.locator('[data-md-live-href="details.md"]');
  await expect(liveMissingLink).toBeVisible();
  await liveMissingLink.click({ modifiers: ["Meta"] });
  await expect(page.locator(".toast")).toContainText("File not found: /tmp/report/details.md");
  await expect(page.locator('[data-file-viewer][data-file-path="details.md"]')).toHaveCount(0);

  // Cmd+click existing sibling link (./sibling.md) -> opens /tmp/report/sibling.md read-only.
  const liveSiblingLink = liveEditor.locator('[data-md-live-href="./sibling.md"]');
  await expect(liveSiblingLink).toBeVisible();
  await liveSiblingLink.click({ modifiers: ["Meta"] });
  const siblingViewer = page.locator(
    `[data-file-viewer][data-file-path="${SIBLING_MD}"]`,
  );
  await expect(siblingViewer).toBeVisible();
  await expect(siblingViewer.locator("[data-file-readonly-badge]")).toHaveText("Read-only");

  // Reopen /tmp/report/notes.md and enter Read mode.
  await reportLink.click();
  await expect(reportViewer).toBeVisible();

  // --- 2. Read mode ---
  await page.locator('[data-md-mode="read"]').click();
  const mdView = reportViewer.locator(
    `[data-markdown-view][data-md-path="${REPORT_MD}"]`,
  );
  await expect(mdView).toBeVisible();

  // Sibling image resolves to /tmp/report/chart.png; missing sibling image errors without loading project missing.png.
  await expect(
    mdView.locator(`img[data-md-image="${SIBLING_PNG}"][data-md-image-loaded="${SIBLING_PNG}"]`),
  ).toBeVisible();
  await expect(
    mdView.locator('img[data-md-image="/tmp/report/missing.png"][data-md-image-error="true"]'),
  ).toHaveCount(1);

  // Dismiss any prior toast, then click missing sibling link (details.md) in Read mode.
  const dismissToast = page.locator(".toast-dismiss");
  if (await dismissToast.isVisible()) await dismissToast.click();
  await mdView.locator('a[data-md-file-link="details.md"]').click();
  await expect(page.locator(".toast")).toContainText("File not found: /tmp/report/details.md");
  await expect(page.locator('[data-file-viewer][data-file-path="details.md"]')).toHaveCount(0);

  // Click leading-slash absolute link (/abs/other.md) -> opens /abs/other.md read-only.
  await mdView.locator(`a[data-md-file-link="${ABS_OTHER_MD}"]`).click();
  const absOtherViewer = page.locator(
    `[data-file-viewer][data-file-path="${ABS_OTHER_MD}"]`,
  );
  await expect(absOtherViewer).toBeVisible();
  await expect(absOtherViewer.locator("[data-file-readonly-badge]")).toHaveText("Read-only");

  // Assert fs_list was never called and fs_read_image was never called with stripped or project-root paths.
  expect(rpcCalls.filter((c) => c.type === "fs_list")).toHaveLength(0);
  const imagePaths = rpcCalls
    .filter((c) => c.type === "fs_read_image")
    .map((c) => c.rel_path);
  expect(imagePaths).toContain(SIBLING_PNG);
  expect(imagePaths).toContain("/tmp/report/missing.png");
  expect(imagePaths).not.toContain("missing.png");
  expect(imagePaths).not.toContain("chart.png");
  expect(imagePaths).not.toContain("tmp/report/chart.png");
  expect(imagePaths).not.toContain("tmp/report/missing.png");
  expect(rpcCalls.filter((c) => c.type === "fs_read" && c.rel_path === "details.md")).toHaveLength(0);
});

test("project Markdown leading-slash images and links stay repo-only and never request host paths in Live Preview or Read mode", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const rpcCalls: Array<{ type: string; [k: string]: unknown }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);
      let data: unknown = { applied: true };

      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:s-proj-root",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-proj-root",
              project_path: "/repo",
              project_name: "repo",
              title: "Project Leading Slash Test",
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
          session_key: "local:s-proj-root",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "Project Leading Slash Test",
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
          transcript: [],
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
        data = { session_key: "local:s-proj-root", entries: [] };
      } else if (req.type === "fs_read") {
        if (req.rel_path === "docs/readme.md") {
          data = {
            rel_path: "docs/readme.md",
            content: [
              "# Project README",
              "",
              "![Host Chart](/tmp/chart.png)",
              "",
              "- [Host Notes](/tmp/report/notes.md)",
              "",
            ].join("\n"),
            sha256: "sha-readme",
            size: 110,
            truncated: false,
          };
        } else if (req.rel_path === "tmp/report/notes.md") {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "not_found", message: "not found: tmp/report/notes.md" },
              },
            }),
          );
          return;
        } else if (req.rel_path === "/tmp/report/notes.md") {
          // Host file exists, but MUST NEVER be requested from a project document.
          data = {
            rel_path: "/tmp/report/notes.md",
            content: "# UNRELATED HOST FILE\n",
            sha256: "sha-host-notes",
            size: 22,
            truncated: false,
            read_only: true,
          };
        }
      } else if (req.type === "fs_read_image") {
        if (req.rel_path === "/tmp/chart.png") {
          // Host image exists, but MUST NEVER be requested from a project document.
          data = {
            rel_path: "/tmp/chart.png",
            mime: "image/png",
            data_base64: TINY_PNG_BASE64,
            sha256: "sha-host-chart",
            size: 67,
          };
        } else {
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "not_found", message: `not found: ${req.rel_path}` },
              },
            }),
          );
          return;
        }
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");

  // Open project document docs/readme.md.
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("pt-open-file", {
        detail: { rel_path: "docs/readme.md", pin: true },
      }),
    );
  });

  const readmeViewer = page.locator('[data-file-viewer][data-file-path="docs/readme.md"]');
  await expect(readmeViewer).toBeVisible();

  // --- 1. Live Preview mode ---
  const liveEditor = readmeViewer.locator("[data-cm-editor]");
  await expect(liveEditor).toHaveAttribute("data-cm-md-mode", "live");
  await expect(
    liveEditor.locator('[data-md-live-image="/tmp/chart.png"][data-md-live-image-error="true"]'),
  ).toBeVisible();

  await liveEditor.locator('[data-md-live-href="/tmp/report/notes.md"]').click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-file-viewer][data-file-path="tmp/report/notes.md"]')).toBeVisible();
  await expect(page.locator('[data-file-viewer][data-file-path="/tmp/report/notes.md"]')).toHaveCount(0);

  // Return to docs/readme.md and switch to Read mode.
  await page.locator('[data-tab-id="fs:docs/readme.md"] .rs-tab-btn').click();
  await expect(readmeViewer).toBeVisible();
  await readmeViewer.locator('[data-md-mode="read"]').click();

  const mdView = readmeViewer.locator('[data-markdown-view][data-md-path="docs/readme.md"]');
  await expect(mdView).toBeVisible();
  await expect(
    mdView.locator('img[data-md-image="tmp/chart.png"][data-md-image-error="true"]'),
  ).toHaveCount(1);

  await mdView.locator('a[data-md-file-link="/tmp/report/notes.md"]').click();
  await expect(page.locator('[data-file-viewer][data-file-path="tmp/report/notes.md"]')).toBeVisible();
  await expect(page.locator('[data-file-viewer][data-file-path="/tmp/report/notes.md"]')).toHaveCount(0);

  // Assert NO host-path RPCs were ever issued.
  const imagePaths = rpcCalls
    .filter((c) => c.type === "fs_read_image")
    .map((c) => c.rel_path);
  expect(imagePaths).toContain("tmp/chart.png");
  expect(imagePaths).not.toContain("/tmp/chart.png");

  const readPaths = rpcCalls
    .filter((c) => c.type === "fs_read")
    .map((c) => c.rel_path);
  expect(readPaths).not.toContain("/tmp/report/notes.md");
  expect(rpcCalls.filter((c) => c.type === "resolve_transcript_paths")).toHaveLength(0);
});

test("external Markdown percent-encoded colon filenames resolve literally without re-parsing :line", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  const NOTES_MD = "/tmp/report/notes.md";
  const REPORT_PLAIN = "/tmp/report/report.md";
  const REPORT_COLON = "/tmp/report/report.md:12";

  const existingFiles = new Set<string>([NOTES_MD, REPORT_PLAIN, REPORT_COLON]);
  const resolveCalls: Array<{ candidates: unknown; literal: unknown }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      const { id, req } = msg;
      if (!req || typeof req.type !== "string") return;
      let data: unknown = { applied: true };

      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:s-lit",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-lit",
              project_path: "/repo",
              project_name: "repo",
              title: "Literal Path Test",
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
          session_key: "local:s-lit",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "Literal Path Test",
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
              user_prompt: { text: "Open notes", images_count: 0 },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown: `Notes: ${NOTES_MD}`,
              completion: { state: "completed_collapsed", duration_ms: 100 },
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
        data = { session_key: "local:s-lit", entries: [] };
      } else if (req.type === "resolve_transcript_paths") {
        const candidates = Array.isArray(req.candidates) ? req.candidates : [];
        resolveCalls.push({ candidates, literal: req.literal });
        data = {
          matches: candidates.map((candidate: string) => {
            if (req.literal) {
              if (existingFiles.has(candidate)) {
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
            }
            const m = candidate.match(/^(.*):(\d+)$/);
            if (m && existingFiles.has(m[1])) {
              return {
                candidate,
                best: {
                  rel_path: m[1],
                  abs_path: m[1],
                  line: Number(m[2]),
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
            if (existingFiles.has(candidate)) {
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
      } else if (req.type === "fs_read") {
        if (req.rel_path === NOTES_MD) {
          data = {
            rel_path: NOTES_MD,
            content: "# Notes\n\n- [snapshot](report.md%3A12)\n",
            sha256: "sha-notes",
            size: 38,
            truncated: false,
            read_only: true,
          };
        } else if (req.rel_path === REPORT_COLON) {
          data = {
            rel_path: REPORT_COLON,
            content: "# Literal Colon File\n",
            sha256: "sha-colon",
            size: 21,
            truncated: false,
            read_only: true,
          };
        } else if (req.rel_path === REPORT_PLAIN) {
          data = {
            rel_path: REPORT_PLAIN,
            content: "# Plain Report (WRONG FILE)\n",
            sha256: "sha-plain",
            size: 28,
            truncated: false,
            read_only: true,
          };
        }
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");

  // Open /tmp/report/notes.md and switch to Read mode.
  const notesLink = page.locator(`a[data-file-link="${NOTES_MD}"]`);
  await expect(notesLink).toBeVisible();
  await notesLink.click();

  const notesViewer = page.locator(`[data-file-viewer][data-file-path="${NOTES_MD}"]`);
  await expect(notesViewer).toBeVisible();
  await page.locator('[data-md-mode="read"]').click();
  const mdView = notesViewer.locator(`[data-markdown-view][data-md-path="${NOTES_MD}"]`);
  await expect(mdView).toBeVisible();

  // Case 1: Both report.md and report.md:12 exist -> opens report.md:12, NOT report.md.
  await mdView.locator('a[data-md-file-link="report.md%3A12"]').click();
  await expect(page.locator(`[data-file-viewer][data-file-path="${REPORT_COLON}"]`)).toBeVisible();
  await expect(page.locator(`[data-file-viewer][data-file-path="${REPORT_PLAIN}"]`)).toHaveCount(0);

  // Case 2: Only report.md:12 exists -> still opens report.md:12.
  existingFiles.delete(REPORT_PLAIN);
  await notesLink.click();
  await expect(notesViewer).toBeVisible();
  if ((await page.locator('[data-md-mode="read"]').getAttribute("aria-pressed")) !== "true") {
    await page.locator('[data-md-mode="read"]').click();
  }
  await expect(mdView).toBeVisible();
  await mdView.locator('a[data-md-file-link="report.md%3A12"]').click();
  await expect(page.locator(`[data-file-viewer][data-file-path="${REPORT_COLON}"]`)).toBeVisible();

  // Case 3: Only report.md exists -> reports not found instead of opening report.md at line 12.
  existingFiles.add(REPORT_PLAIN);
  existingFiles.delete(REPORT_COLON);
  await notesLink.click();
  await expect(notesViewer).toBeVisible();
  if ((await page.locator('[data-md-mode="read"]').getAttribute("aria-pressed")) !== "true") {
    await page.locator('[data-md-mode="read"]').click();
  }
  await expect(mdView).toBeVisible();
  await mdView.locator('a[data-md-file-link="report.md%3A12"]').click();
  await expect(page.locator(".toast")).toContainText(`File not found: ${REPORT_COLON}`);
  await expect(page.locator(`[data-file-viewer][data-file-path="${REPORT_PLAIN}"]`)).toHaveCount(0);

  // Verify literal: true was passed for all Markdown link lookups.
  const colonLookups = resolveCalls.filter(
    (c) => Array.isArray(c.candidates) && c.candidates.includes(REPORT_COLON),
  );
  expect(colonLookups.length).toBeGreaterThanOrEqual(3);
  for (const call of colonLookups) {
    expect(call.literal).toBe(true);
  }
});
