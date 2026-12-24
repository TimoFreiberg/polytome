import { test, expect, type Page } from "@playwright/test";

function makeSession(id: string, title: string) {
  return {
    session_key: `local:${id}`,
    host_id: "local",
    session_id: id,
    title,
    project_path: "/tmp/polytome",
    project_name: "polytome",
    lifecycle: "live",
    activity: "idle",
    active_model: "anthropic/claude-4",
    active_facet: "execute",
    updated_at: "2026-12-20T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
  };
}

const SLASH_COMMANDS = [
  {
    canonical: "/export-session",
    aliases: [],
    category: "choice",
    description:
      "Exports the current session. Choose `html` for a standalone HTML transcript or `tar` for a gzip tar archive.",
  },
  {
    canonical: "/help",
    aliases: [],
    category: "immediate",
    description: "Opens the help overlay.",
  },
];

async function setupExportHarness(page: Page) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const sessions = [makeSession("sess-1", "Primary Session")];

  const makeSnapshot = (sessionKey: string) => ({
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: {
      title: "Primary Session",
      project_cwd: "/tmp/polytome",
      cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: "anthropic/claude-4",
      reasoning_effort: "medium",
      permission_monitor: "standard",
      current_goal: null,
      model_options: {},
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        user_prompt: { text: "Hello" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: "Hi there.",
        completion: { state: "completed_collapsed" },
      },
    ],
    attached: {
      todos: [],
      jobs: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    interrogatives: [],
    queued_inputs: [],
    queue_revision: 0,
    fyi_updates: [],
    catalog: {
      facets: [{ name: "execute", description: "Execute changes" }],
      models: [
        {
          locator: "anthropic/claude-4",
          provider: "anthropic",
          family: "claude-4",
          reasoning_efforts: ["low", "medium", "high"],
        },
      ],
      mcp_servers: [],
      plugins: [],
      slash_commands: SLASH_COMMANDS,
    },
    has_older_history: false,
    oldest_history_token: null,
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      const respondOk = (data: unknown) => {
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      };

      if (req.type === "get_bootstrap") {
        respondOk({
          sessions,
          archived_recent: [],
          slash_commands: SLASH_COMMANDS,
          hosts: [],
        });
        return;
      }
      if (req.type === "subscribe_session") {
        respondOk(makeSnapshot(String(req.session_key)));
        return;
      }
      if (req.type === "export_session") {
        const format = req.format === "tar" ? "tar" : "html";
        respondOk({
          saved_path:
            format === "tar"
              ? "/tmp/exports/sess-1.tar.gz"
              : "/tmp/exports/sess-1.html",
          format,
        });
        return;
      }
      respondOk({ applied: true });
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator("[data-composer]")).toBeVisible();

  return {
    rpcCalls,
    exportCalls: () => rpcCalls.filter((c) => c.type === "export_session"),
  };
}

async function setComposerText(page: Page, text: string) {
  const composer = page.locator("[data-composer]");
  await composer.click();
  await composer.evaluate((el, value) => {
    el.textContent = value;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  }, text);
}

test("Composer /export-session offers html and tar choices and submits export_session RPC", async ({
  page,
}) => {
  const h = await setupExportHarness(page);
  const composer = page.locator("[data-composer]");
  const options = page.locator('[role="listbox"] [role="option"]');

  // 1. Typing /exp shows /export-session; pressing Enter completes and opens html/tar choice picker
  await setComposerText(page, "/exp");
  await expect(options.first()).toContainText("/export-session");
  await composer.press("Enter");

  await expect(composer).toHaveText("/export-session ");
  await expect(options).toHaveCount(2);
  await expect(options.nth(0)).toContainText("html");
  await expect(options.nth(1)).toContainText("tar");

  // 2. Select tar via ArrowDown + Enter, then press Enter to submit
  await composer.press("ArrowDown");
  await composer.press("Enter");
  await expect(composer).toHaveText("/export-session tar");
  await expect(options).toHaveCount(0);

  await composer.press("Enter");
  await expect.poll(() => h.exportCalls().length).toBe(1);
  expect(h.exportCalls()[0]).toEqual({
    type: "export_session",
    session_key: "local:sess-1",
    format: "tar",
  });
  await expect(page.locator(".compose")).toContainText(
    "Exported session archive to /tmp/exports/sess-1.tar.gz",
  );

  // 3. Direct /export-session html submits immediately
  await setComposerText(page, "/export-session html");
  await composer.press("Enter");
  await expect.poll(() => h.exportCalls().length).toBe(2);
  expect(h.exportCalls()[1]).toEqual({
    type: "export_session",
    session_key: "local:sess-1",
    format: "html",
  });
  await expect(page.locator(".compose")).toContainText(
    "Exported HTML transcript to /tmp/exports/sess-1.html",
  );

  // 4. Bare /export-session + Enter opens choice picker without issuing RPC
  await setComposerText(page, "/export-session");
  await composer.press("Enter");
  await expect(composer).toHaveText("/export-session ");
  await expect(options).toHaveCount(2);
  expect(h.exportCalls().length).toBe(2);

  // 5. Invalid format shows guidance without issuing RPC
  await setComposerText(page, "/export-session pdf");
  await composer.press("Enter");
  await expect(page.locator(".compose")).toContainText(
    "Choose a format: /export-session html or /export-session tar",
  );
  expect(h.exportCalls().length).toBe(2);
});

test("Controls export buttons dispatch HTML and tar export_session RPCs", async ({
  page,
}) => {
  const h = await setupExportHarness(page);

  await page.locator('[data-popup-trigger="settings"]').click();
  const pop = page.locator("[data-settings-popover]");
  await expect(pop).toBeVisible();

  await pop.getByRole("button", { name: "Advanced" }).click();
  // Open Extensions & diagnostics
  await pop.locator("summary", { hasText: "Extensions & diagnostics" }).click();

  const htmlBtn = pop.locator('[data-export-session="html"]');
  const tarBtn = pop.locator('[data-export-session="tar"]');
  await expect(htmlBtn).toBeVisible();
  await expect(tarBtn).toBeVisible();

  await htmlBtn.click();
  await expect.poll(() => h.exportCalls().length).toBe(1);
  expect(h.exportCalls()[0]).toEqual({
    type: "export_session",
    session_key: "local:sess-1",
    format: "html",
  });
  await expect(pop).toContainText(
    "Exported HTML transcript to /tmp/exports/sess-1.html",
  );

  await tarBtn.click();
  await expect.poll(() => h.exportCalls().length).toBe(2);
  expect(h.exportCalls()[1]).toEqual({
    type: "export_session",
    session_key: "local:sess-1",
    format: "tar",
  });
  await expect(pop).toContainText(
    "Exported session archive to /tmp/exports/sess-1.tar.gz",
  );
});
