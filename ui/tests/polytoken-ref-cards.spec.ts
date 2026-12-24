import { expect, test, type Page } from "@playwright/test";

const SESSION = {
  session_key: "local:polytoken-refs",
  host_id: "local",
  remote_host_label: null,
  session_id: "polytoken-refs",
  project_path: "/repo",
  project_name: "repo",
  title: "Polytoken Ref Cards",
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

const HEADER = {
  title: "Polytoken Ref Cards",
  title_is_manual: false,
  starred: false,
  cwd: "/repo",
  project_cwd: "/repo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

async function setupMock(page: Page, transcript: unknown[]) {
  const resolvedCandidates: string[] = [];
  const readPaths: string[] = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [SESSION],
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
          session_key: SESSION.session_key,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: HEADER,
          transcript,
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
      } else if (req.type === "resolve_transcript_paths") {
        const candidates = Array.isArray(req.candidates)
          ? (req.candidates as string[])
          : [];
        resolvedCandidates.push(...candidates);
        data = {
          matches: candidates.map((candidate) => ({
            candidate,
            alternatives: [],
            best: {
              rel_path: candidate,
              abs_path: `/repo/${candidate}`,
              source: "workspace",
            },
          })),
        };
      } else if (req.type === "fs_read") {
        const rel = String(req.rel_path ?? "");
        readPaths.push(rel);
        const content = `// Opened ${rel}\nexport const marker = "${rel}";\n`;
        data = {
          rel_path: rel,
          path: rel,
          content,
          sha256: `sha-${rel}`,
          size: content.length,
          mtime_ms: 1,
          truncated: false,
          binary: false,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: SESSION.session_key, entries: [] };
      } else if (req.type === "fs_list" || req.type === "list_dir") {
        data = { entries: [] };
      } else if (req.type === "diff_summary") {
        data = { vcs: "git", files: [], truncated: false };
      } else if (req.type === "list_vcs_workspaces") {
        data = { workspaces: [] };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return { resolvedCandidates, readPaths };
}

test("renders <polytoken-ref> tags as inline reference cards, formats minimap previews, and opens file refs", async ({
  page,
}) => {
  const longPadding = Array.from(
    { length: 14 },
    (_, i) => `Detail line ${i + 1} describing the change in full.`,
  ).join("\n");

  const transcript = [
    {
      kind: "turn",
      turn_id: "t-refs-1",
      turn_index: 0,
      user_prompt: {
        text: [
          'Inspect <polytoken-ref type="file" name="ui/src/app.tsx" />',
          'with <polytoken-ref type="skill" name="prose" />',
          'and <polytoken-ref type="subagent" name="research">researcher</polytoken-ref>',
          'using <polytoken-ref type="model" name="gpt-5.4" />',
          'in <polytoken-ref type="modelgroup" name="council" />',
          'plus <polytoken-ref type="dataset" name="eval-v1" />',
          'and keep malformed <polytoken-ref type="file" /> verbatim.',
        ].join(" "),
      },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: "Done inspecting all references.",
      completion: { state: "completed_collapsed", duration_ms: 1200 },
    },
    {
      kind: "turn",
      turn_id: "t-refs-2",
      turn_index: 1,
      user_prompt: {
        text: `Also check <polytoken-ref type="file" name="src/folded.ts" />\n${longPadding}`,
      },
      pre_answer_prose: [],
      activity_groups: [],
      final_answer_markdown: "Checked folded prompt file.",
      completion: { state: "completed_collapsed", duration_ms: 800 },
    },
  ];

  const mock = await setupMock(page, transcript);

  await page.goto("/?live=1");
  await page.locator("button.fill", { hasText: "Polytoken Ref Cards" }).click();

  const firstPrompt = page.locator('article[data-turn="t-refs-1"] .operator-text');
  await expect(firstPrompt).toBeVisible();

  // Raw valid XML tags must not be rendered as literal text, while malformed tags remain intact.
  const promptText = await firstPrompt.innerText();
  expect(promptText).not.toContain('name="ui/src/app.tsx"');
  expect(promptText).not.toContain('name="prose"');
  expect(promptText).not.toContain('name="research"');
  expect(promptText).not.toContain('name="gpt-5.4"');
  expect(promptText).toContain('<polytoken-ref type="file" />');

  // Verify each reference card renders with expected attributes and labels.
  const fileChip = firstPrompt.locator(
    'button.pt-ref-chip--file[data-polytoken-ref-type="file"][data-polytoken-ref-name="ui/src/app.tsx"]',
  );
  await expect(fileChip).toBeVisible();
  await expect(fileChip).toHaveAttribute("title", "ui/src/app.tsx");
  await expect(fileChip.locator(".pt-ref-dir")).toHaveText("ui/src/");
  await expect(fileChip.locator(".pt-ref-name")).toHaveText("app.tsx");

  const skillChip = firstPrompt.locator(
    'span.pt-ref-chip--skill[data-polytoken-ref-type="skill"][data-polytoken-ref-name="prose"]',
  );
  await expect(skillChip).toBeVisible();
  await expect(skillChip.locator(".pt-ref-name")).toHaveText("prose");

  const subagentChip = firstPrompt.locator(
    'span.pt-ref-chip--subagent[data-polytoken-ref-type="subagent"][data-polytoken-ref-name="research"]',
  );
  await expect(subagentChip).toBeVisible();
  await expect(subagentChip.locator(".pt-ref-name")).toHaveText("research");

  const modelChip = firstPrompt.locator(
    'span.pt-ref-chip--model[data-polytoken-ref-type="model"][data-polytoken-ref-name="gpt-5.4"]',
  );
  await expect(modelChip).toBeVisible();
  await expect(modelChip.locator(".pt-ref-name")).toHaveText("gpt-5.4");

  const groupChip = firstPrompt.locator(
    'span.pt-ref-chip--modelgroup[data-polytoken-ref-type="modelgroup"][data-polytoken-ref-name="council"]',
  );
  await expect(groupChip).toBeVisible();
  await expect(groupChip.locator(".pt-ref-name")).toHaveText("council");

  const unknownChip = firstPrompt.locator(
    'span.pt-ref-chip--other[data-polytoken-ref-type="dataset"][data-polytoken-ref-name="eval-v1"]',
  );
  await expect(unknownChip).toBeVisible();
  await expect(unknownChip.locator(".pt-ref-name")).toHaveText("eval-v1");

  // Minimap aria-label / tooltip preview should use clean plain-text formatting, not raw XML.
  const minimapBtn = page.locator(".minimap button").first();
  await expect(minimapBtn).toBeVisible();
  const minimapLabel = await minimapBtn.getAttribute("aria-label");
  expect(minimapLabel).toContain("@ui/src/app.tsx");
  expect(minimapLabel).toContain("@skill:prose");
  expect(minimapLabel).not.toContain("<polytoken-ref");

  // Clicking the file ref chip opens the file in the right sidebar.
  await fileChip.click();
  await expect
    .poll(() => mock.resolvedCandidates.includes("ui/src/app.tsx"))
    .toBe(true);
  await expect
    .poll(() => mock.readPaths.includes("ui/src/app.tsx"))
    .toBe(true);
  await expect(page.getByText('export const marker = "ui/src/app.tsx";')).toBeVisible();

  // Clicking a file ref inside a folded long prompt opens the file without expanding the fold.
  const secondTurn = page.locator('article[data-turn="t-refs-2"]');
  const foldToggle = secondTurn.locator(".prompt-toggle");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "false");

  const foldedFileChip = secondTurn.locator(
    'button.pt-ref-chip--file[data-polytoken-ref-name="src/folded.ts"]',
  );
  await expect(foldedFileChip).toBeVisible();
  await foldedFileChip.click();
  await expect
    .poll(() => mock.readPaths.includes("src/folded.ts"))
    .toBe(true);
  await expect(page.getByText('export const marker = "src/folded.ts";')).toBeVisible();
  await expect(foldToggle).toHaveAttribute("aria-expanded", "false");
});
