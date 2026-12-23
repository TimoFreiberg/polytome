import { test, expect, type Page } from "@playwright/test";

function makeSession() {
  return {
    session_key: "local:sess-md-mermaid",
    host_id: "local",
    session_id: "sess-md-mermaid",
    title: "Mermaid Read Mode Session",
    project_path: "/tmp/atlas",
    lifecycle: "live",
    activity: "idle",
    active_model: "Model",
    active_facet: "execute",
    updated_at: "2026-12-23T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
  };
}

const MERMAID_MD = `# Architecture Diagram

\`\`\`mermaid
graph LR
  A[Client] --> B[Bridge]
  B --> C[Core]
\`\`\`
`;

async function setupMockBridge(page: Page) {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSession()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/atlas",
            cwd: "/tmp/atlas",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: {
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "session_evidence") {
        data = { entries: [] };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          path: req.rel_path ?? "docs/diagram.md",
          content: MERMAID_MD,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        };
      } else if (req.type === "diff_summary") {
        data = { vcs: "git", files: [], truncated: false };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

test("Markdown Read mode renders fenced mermaid blocks as SVG diagrams", async ({
  page,
}) => {
  page.on("pageerror", (err) => {
    throw err;
  });

  await setupMockBridge(page);
  await page.goto("/");
  await expect(page.locator("[data-composer]")).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("pt-open-file", {
        detail: { rel_path: "docs/diagram.md", pin: true },
      }),
    );
  });

  const readBtn = page.locator('[data-md-mode="read"]');
  await expect(readBtn).toBeVisible();
  await readBtn.click();
  await expect(readBtn).toHaveAttribute("aria-pressed", "true");

  const mdView = page.locator('[data-markdown-view][data-md-path="docs/diagram.md"]');
  await expect(mdView).toBeVisible();

  const mermaidBlock = mdView.locator(".mermaid-block");
  await expect(mermaidBlock).toHaveCount(1);
  await expect(mermaidBlock).toHaveAttribute("data-mermaid-state", "rendered", {
    timeout: 15_000,
  });

  const diagramWrap = mermaidBlock.locator("[data-mermaid-diagram]");
  const sourcePre = mermaidBlock.locator("pre");
  const toggleBtn = mermaidBlock.locator("[data-mermaid-toggle]");

  await expect(diagramWrap).toBeVisible();
  await expect(diagramWrap.locator("svg")).toBeVisible();
  await expect(sourcePre).toBeHidden();

  // Verify Source/Diagram toggle works in Markdown Read mode.
  await toggleBtn.click();
  await expect(diagramWrap).toBeHidden();
  await expect(sourcePre).toBeVisible();
  await expect(toggleBtn).toHaveText("Diagram");

  await toggleBtn.click();
  await expect(diagramWrap).toBeVisible();
  await expect(sourcePre).toBeHidden();
  await expect(toggleBtn).toHaveText("Source");
});
