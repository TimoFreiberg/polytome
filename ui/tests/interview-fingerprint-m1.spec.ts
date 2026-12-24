import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

const BASE_HEADER = {
  title: "Interview Fingerprint M1",
  title_is_manual: false,
  starred: false,
  cwd: "/repo/demo",
  project_cwd: "/repo/demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

const EMPTY_CATALOG = {
  catalog_revision: "1",
  context_clear_disabled: false,
  models: [],
  model_groups: [],
  facets: [],
  skills: [],
  subagents: [],
  mcp_servers: [],
  plugins: [],
};

function makeSummary(sessionKey: string) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionKey.split(":")[1] || "m1",
    project_path: "/repo/demo",
    project_name: "demo",
    title: "Interview Fingerprint M1",
    starred: false,
    lifecycle: "live",
    activity: {
      turn_in_flight: true,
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

function makeTurn(index: number) {
  return {
    kind: "turn",
    turn_id: `turn-${index}`,
    generation: 1,
    prompt_id: `prompt-${index}`,
    user_prompt: {
      text: `Prompt ${index}`,
      images_count: 0,
      attachments: [],
    },
    activity_groups: [],
    pre_answer_prose: [],
    final_answer_markdown: "Working...",
    completion: { state: "in_progress" },
    started_at_ms: Date.now() - 5000,
    ended_at_ms: null,
  };
}

async function mountSession(
  page: Page,
  opts: {
    sessionKey: string;
    interrogatives: unknown[];
  },
) {
  let activeWs: WebSocketRoute | null = null;
  const submitted: { interrogative_id: string; response: unknown }[] = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(opts.sessionKey)],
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
          session_key: opts.sessionKey,
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [makeTurn(1)],
          has_older_history: false,
          oldest_history_token: null,
          interrogatives: opts.interrogatives,
          fyi_updates: [],
          queued_inputs: [],
          attached: {
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          catalog: EMPTY_CATALOG,
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: opts.sessionKey, entries: [] };
      } else if (req.type === "respond_interrogative") {
        submitted.push({
          interrogative_id: req.interrogative_id,
          response: req.response,
        });
        data = { applied: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [], notice: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  await expect(page.locator("[data-interview-expanded]")).toBeVisible();

  return {
    submitted,
    sendInterrogatives(interrogatives: unknown[]) {
      expect(activeWs).not.toBeNull();
      activeWs!.send(
        JSON.stringify({
          event: {
            type: "session_interrogatives_updated",
            session_key: opts.sessionKey,
            interrogatives,
          },
        }),
      );
    },
  };
}

test("M1: permission approval remounts and resets scope when command or rule changes under same ID and question", async ({
  page,
}) => {
  const sessionKey = "local:m1-perm";
  const initial = {
    id: "perm-1",
    kind: "permission",
    question: "Run shell command?",
    payload: {
      question: "Run shell command?",
      permission_tool_call: {
        tool_use_id: "tu-1",
        tool_name: "Bash",
        input: { command: "echo FIRST" },
      },
      permission_candidate_rule: {
        candidate_rule_raw: "Bash(echo FIRST)",
        keep_targets: ["session", "project_local"],
      },
    },
  };

  const harness = await mountSession(page, {
    sessionKey,
    interrogatives: [initial],
  });

  const toolCall = page.locator("[data-permission-tool-call]");
  const rule = page.locator("[data-permission-candidate-rule]");
  const allowBtn = page.locator("[data-permission-allow]");

  await expect(toolCall).toContainText("echo FIRST");
  await expect(rule).toContainText("Bash(echo FIRST)");

  // Choose a persistent scope before the updated command arrives.
  await page.locator("[data-permission-scope-toggle]").click();
  await page.locator('[data-permission-scope="session"]').click();
  await expect(allowBtn).toContainText("Allow · This session");

  // Push an updated permission payload with the SAME id and question text,
  // but a different command (`echo SECOND`) and rule.
  harness.sendInterrogatives([
    {
      id: "perm-1",
      kind: "permission",
      question: "Run shell command?",
      payload: {
        question: "Run shell command?",
        permission_tool_call: {
          tool_use_id: "tu-2",
          tool_name: "Bash",
          input: { command: "echo SECOND" },
        },
        permission_candidate_rule: {
          candidate_rule_raw: "Bash(echo SECOND)",
          keep_targets: ["session"],
        },
      },
    },
  ]);

  // Interview must remount to show the new command & rule and reset approval scope.
  await expect(toolCall).toContainText("echo SECOND");
  await expect(toolCall).not.toContainText("echo FIRST");
  await expect(rule).toContainText("Bash(echo SECOND)");
  await expect(allowBtn).not.toContainText("This session");

  await allowBtn.click();
  await expect.poll(() => harness.submitted.length).toBe(1);
  expect(harness.submitted[0]).toEqual({
    interrogative_id: "perm-1",
    response: {
      kind: "permission_answer",
      granted: true,
      persistence_target: null,
    },
  });
});

test("M1: unknown interrogative remounts when raw_event payload changes under same ID and question", async ({
  page,
}) => {
  const sessionKey = "local:m1-unknown";
  const harness = await mountSession(page, {
    sessionKey,
    interrogatives: [
      {
        id: "unk-1",
        kind: "unknown",
        question: "Approve custom action?",
        payload: {
          interrogative_type: "budget_approval",
          question: "Approve custom action?",
          raw_event: { type: "interrogative", amount_usd: 10 },
        },
      },
    ],
  });

  const details = page.locator("[data-unknown-payload-details]");
  await details.locator("summary").click();
  await expect(details).toContainText('"amount_usd": 10');

  harness.sendInterrogatives([
    {
      id: "unk-1",
      kind: "unknown",
      question: "Approve custom action?",
      payload: {
        interrogative_type: "budget_approval",
        question: "Approve custom action?",
        raw_event: { type: "interrogative", amount_usd: 250 },
      },
    },
  ]);

  await expect(details).toBeVisible();
  await details.locator("summary").click();
  await expect(details).toContainText('"amount_usd": 250');
  await expect(details).not.toContainText('"amount_usd": 10');
});
