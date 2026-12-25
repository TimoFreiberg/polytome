import { expect, test, type Page } from "@playwright/test";

const PROJECT_ROOT = "/tmp/file-viewer-polish-repo";

const SAMPLE_GO = [
  "package main",
  "",
  'import "fmt"',
  "",
  "func main() {",
  '    message := "indented line"',
  "    if len(message) > 0 {",
  "        fmt.Println(message)",
  "    }",
  "}",
].join("\n");

const SAMPLE_ENV = [
  "# Service configuration",
  "APP_ENV=production",
  "API_PORT=8080",
  'DATABASE_URL="postgres://localhost:5432/app"',
].join("\n");

const SAMPLE_DOCKERFILE = [
  "FROM rust:1.85-slim AS builder",
  "WORKDIR /app",
  "COPY . .",
  'RUN cargo build --release',
  'CMD ["./target/release/app"]',
].join("\n");

const SAMPLE_PLAIN = [
  "Line one",
  "    Indented plain line",
  "Line three",
].join("\n");

async function setupMock(page: Page) {
  const files: Record<string, { content: string; sha256: string }> = {
    "cmd/main.go": { content: SAMPLE_GO, sha256: "sha-go-1" },
    ".env": { content: SAMPLE_ENV, sha256: "sha-env-1" },
    Dockerfile: { content: SAMPLE_DOCKERFILE, sha256: "sha-docker-1" },
    "notes.unknown": { content: SAMPLE_PLAIN, sha256: "sha-plain-1" },
  };

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      const { id, req } = parsed;
      if (!req) return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [
            {
              session_key: "local:fv",
              host_id: "local",
              remote_host_label: null,
              session_id: "s-fv",
              project_path: PROJECT_ROOT,
              project_name: "file-viewer-polish-repo",
              title: "File Viewer Polish",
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
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: "local:fv",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: {
            title: "File Viewer Polish",
            title_is_manual: false,
            starred: false,
            cwd: PROJECT_ROOT,
            project_cwd: PROJECT_ROOT,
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
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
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
        });
      }
      if (req.type === "session_evidence") {
        return reply({ session_key: "local:fv", entries: [] });
      }
      if (req.type === "put_client_store_entry") {
        return reply({ saved: true });
      }
      if (req.type === "fs_watch_start") {
        return reply({ watch_id: "w-1", stream_name: "fs:watch:w-1" });
      }
      if (req.type === "fs_watch_update" || req.type === "fs_watch_stop") {
        return reply({ ok: true });
      }
      if (req.type === "get_vcs_status") {
        return reply({ files: [] });
      }
      if (req.type === "fs_read") {
        const entry = files[req.rel_path];
        if (!entry) {
          return ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "not_found", message: "missing" } },
            }),
          );
        }
        return reply({
          rel_path: req.rel_path,
          content: entry.content,
          sha256: entry.sha256,
          size: entry.content.length,
          truncated: false,
          is_binary: false,
        });
      }
      return reply();
    });
  });
}

async function openFile(page: Page, relPath: string) {
  await page.evaluate((path) => {
    window.dispatchEvent(
      new CustomEvent("pt-open-file", { detail: { rel_path: path, pin: true } }),
    );
  }, relPath);
  const viewer = page.locator(`[data-file-viewer][data-file-path="${relPath}"]`);
  await expect(viewer).toBeVisible();
  return viewer;
}

test("File viewer: indentation, overscroll containment, gutter, language pill, legacy modes, and overflow menu", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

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

  await setupMock(page);
  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");

  // 1. Go file: indentation preservation, overscroll-behavior-x, gutter + active line gutter, Go pill & tokens
  const goViewer = await openFile(page, "cmd/main.go");
  const goHost = goViewer.locator("[data-cm-editor]");
  await expect(goHost).toHaveAttribute("data-cm-lang", "go");
  await expect(goViewer.locator("[data-file-lang-pill]")).toHaveText("Go");

  await expect(goHost.locator(".cm-content")).toHaveCSS("white-space", "pre");
  await expect(goHost.locator(".cm-scroller")).toHaveCSS(
    "overscroll-behavior-x",
    "contain",
  );

  // Leading whitespace is preserved in indented lines
  const indentedLine = goHost.locator('.cm-line[data-file-line="8"]');
  await expect(indentedLine).toBeVisible();
  expect(await indentedLine.textContent()).toBe("        fmt.Println(message)");

  // Line-number gutter & active line gutter (skip CodeMirror's hidden width-sizer element)
  const gutters = goHost.locator(".cm-gutters");
  await expect(gutters).toBeVisible();
  await expect(
    gutters.locator(".cm-lineNumbers .cm-gutterElement", { hasText: /^1$/ }),
  ).toBeVisible();
  await expect(gutters.locator(".cm-activeLineGutter")).toHaveCount(1);

  // Syntax tokens rendered for Go
  await expect
    .poll(async () => goHost.locator(".cm-content .cm-line span[class]").count())
    .toBeGreaterThan(3);

  // 2. Overflow menu at full width: Find in file + Copy file contents
  const overflowBtn = goViewer.locator("[data-file-toolbar-overflow]");
  await expect(overflowBtn).toBeVisible();
  await expect(goViewer.locator(".file-bar [data-file-word-wrap]")).toHaveCount(0);
  await expect(goViewer.locator(".file-bar [data-copy-file-path]")).toHaveCount(0);

  await overflowBtn.click();
  const menu = page.locator("[data-file-toolbar-overflow-menu]");
  await expect(menu).toBeVisible();
  await expect(menu.locator("[data-file-find]")).toBeVisible();
  await expect(menu.locator("[data-file-word-wrap]")).toBeVisible();
  await expect(menu.locator("[data-file-copy-contents]")).toBeVisible();
  await expect(menu.locator("[data-copy-file-path]")).toBeVisible();
  await expect(menu.locator("[data-open-in-editor]")).toBeVisible();

  await menu.locator("[data-file-copy-contents]").click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? []),
    )
    .toContain(SAMPLE_GO);

  await overflowBtn.click();
  await page.locator("[data-file-toolbar-overflow-menu] [data-file-find]").click();
  await expect(goHost.locator(".cm-panel.cm-search")).toBeVisible();

  // 3. Dotfile (.env): basename detection -> properties mode + "Properties / Env" pill + syntax tokens
  const envViewer = await openFile(page, ".env");
  const envHost = envViewer.locator("[data-cm-editor]");
  await expect(envHost).toHaveAttribute("data-cm-lang", "properties");
  await expect(envViewer.locator("[data-file-lang-pill]")).toHaveText("Properties / Env");
  await expect
    .poll(async () => envHost.locator(".cm-content .cm-line span[class]").count())
    .toBeGreaterThan(2);

  // 4. Dockerfile: basename detection -> dockerfile mode + "Dockerfile" pill + syntax tokens
  const dockerViewer = await openFile(page, "Dockerfile");
  const dockerHost = dockerViewer.locator("[data-cm-editor]");
  await expect(dockerHost).toHaveAttribute("data-cm-lang", "dockerfile");
  await expect(dockerViewer.locator("[data-file-lang-pill]")).toHaveText("Dockerfile");
  await expect
    .poll(async () => dockerHost.locator(".cm-content .cm-line span[class]").count())
    .toBeGreaterThan(2);

  // 5. Unknown extension -> "Plain text" pill
  const plainViewer = await openFile(page, "notes.unknown");
  await expect(plainViewer.locator("[data-cm-editor]")).toHaveAttribute("data-cm-lang", "plain");
  await expect(plainViewer.locator("[data-file-lang-pill]")).toHaveText("Plain text");

  expect(pageErrors).toEqual([]);
});
