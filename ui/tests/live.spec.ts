import { test, expect, type Page } from "@playwright/test";
const turn = {
  kind: "turn",
  turn_id: "t1",
  user_prompt: { text: "What changed?" },
  pre_answer_prose: ["Checking files"],
  activity_groups: [
    {
      group_id: "g",
      kind: "read",
      label: "Read 2 files",
      items: [
        {
          tool_name: "file_read",
          tool_use_id: "1",
          input_json: { path: "a.rs" },
          summary_label: "Read a.rs",
          status: "ok",
        },
      ],
    },
  ],
  completion: { state: "completed_collapsed", duration_ms: 23000 },
  final_answer_markdown:
    "**Fixed** the file reader. <img src=x onerror=alert(1)>",
};
const session = {
  session_key: "local:a",
  session_id: "a",
  host_id: "local",
  title: "Reader",
  project_name: "atlas",
  activity: {},
  archive_risk: { requires_double_confirm: false, at_risk_items: [] },
  warm_cache: { state: "unknown_or_cold" },
  lifecycle: "live",
};
const view = {
  session_key: "local:a",
  header: {
    active_model: "Model",
    permission_monitor: "ask",
    active_facet: "execute",
  },
  catalog: { models: [], facets: [], mcp_servers: [] },
  transcript: [turn],
  interrogatives: [],
  attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
  queued_inputs: [],
  fyi_updates: [],
};
async function host(page: Page, questions = false) {
  const requests: Record<string, unknown>[] = [];
  let emit = (event: unknown) => {};
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    emit = (event) => ws.send(JSON.stringify({ event }));
    ws.onMessage((m) => {
      const { req, id } = JSON.parse(String(m));
      requests.push(req);
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap")
        data = {
          sessions: [session],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          dev_ui_feedback_enabled: true,
        };
      if (req.type === "subscribe_session")
        data = {
          ...view,
          interrogatives: questions
            ? [
                {
                  kind: "ask_user_question",
                  id: "q",
                  payload: {
                    questions: [
                      {
                        id: "a",
                        mode: "single_select",
                        question: "Pick one",
                        options: [{ label: "Blue", id: "b" }],
                      },
                      { id: "b", mode: "text", question: "Why?" },
                    ],
                  },
                },
              ]
            : [],
        };
      if (req.type === "send_prompt")
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
  await page.goto("/?pt_token=test");
  return { requests, emit: (event: unknown) => emit(event) };
}
test("real adapter renders, expands, annotates, persists and serializes", async ({
  page: p,
}) => {
  const { requests } = await host(p);
  await expect(p.locator(".duration")).toContainText("23s");
  await expect(p.locator(".markdown img")).toHaveCount(0);
  await p.locator(".duration").click();
  await expect(p.getByText("Read 2 files")).toBeVisible();
  await p.getByTitle("Point and comment").click();
  await p.locator(".markdown strong").click();
  await p.getByLabel("Reference comment").fill("Check again");
  await p.getByText("Add to draft").click();
  await expect(p.locator(".chip")).toContainText("Check again");
  await p.reload();
  await expect(p.locator(".chip")).toContainText("Check again");
  await p.getByTitle("Send", { exact: true }).click();
  await expect(p.locator(".chip")).toHaveCount(0);
  expect(requests.find((x) => x.type === "send_prompt")?.text).toContain(
    "Check again",
  );
});
test("restores partial interview, reviews, suppresses held Enter", async ({
  page: p,
}) => {
  const { requests } = await host(p, true);
  await p.getByText("Blue").click();
  await p.getByText("Next", { exact: true }).click();
  await p.getByLabel("Your answer").fill("Easier to read");
  await p.reload();
  await expect(p.getByLabel("Your answer")).toHaveValue("Easier to read");
  await p.getByText("Review answers").focus();
  await p.keyboard.down("Enter");
  await p.keyboard.down("Enter");
  await p.keyboard.up("Enter");
  await expect(p.getByText("Submit answers")).toBeVisible();
  expect(
    requests.filter((x) => x.type === "respond_interrogative"),
  ).toHaveLength(0);
  await p.getByText("Submit answers").click();
  await expect
    .poll(
      () => requests.filter((x) => x.type === "respond_interrogative").length,
    )
    .toBe(1);
});
test("live stream collapses at completion and surfaces diagnostics", async ({
  page: p,
}) => {
  const { emit } = await host(p);
  await expect(p.locator(".duration")).toBeVisible();
  const delta = {
    type: "session_turn_delta",
    session_key: "local:a",
    fyi_updates: [],
    queued_inputs: [],
  };
  emit({
    ...delta,
    turn: {
      ...turn,
      turn_id: "t2",
      completion: { state: "in_progress", started_at_ms: 1 },
      final_answer_markdown: null,
    },
  });
  await expect(p.getByText("Checking files")).toBeVisible();
  emit({ ...delta, turn: { ...turn, turn_id: "t2" } });
  await expect(p.locator(".duration")).toHaveCount(2);
  await expect(p.getByText("Checking files")).toHaveCount(0);
  emit({
    type: "session_unknown_wire",
    session_key: "local:a",
    diagnostic: { id: "e", reason: "unknown_variant", raw_json: "{}" },
  });
  await expect(p.getByText("Unhandled wire message / field")).toBeVisible();
});
test("developer annotation pairs two comments with source and content", async ({
  page: p,
}) => {
  const { requests } = await host(p);
  await p.getByTitle("Point and comment").click();
  await p.getByRole("button", { name: "New session" }).click();
  await p.getByLabel("Reference comment").fill("Change the inset");
  await p.getByText("Add to draft").click();
  await p.getByTitle("Point and comment").click();
  await p.locator(".operator").click();
  await p.getByLabel("Reference comment").fill("Keep this aligned");
  await p.getByText("Add to draft").click();
  await expect(p.locator(".chip")).toHaveCount(2);
  await p.getByTitle("Send", { exact: true }).click();
  await expect
    .poll(() => String(requests.find((x) => x.type === "send_prompt")?.text))
    .toMatch(
      /Shell.tsx:\d+[\s\S]*Change the inset[\s\S]*What changed[\s\S]*Keep this aligned/,
    );
});
test("concurrent fleet updates preserve composer and avoid resubscription", async ({
  page: p,
}) => {
  const { requests, emit } = await host(p);
  const field = p.locator("[data-composer]");
  await field.fill("Keep this draft");
  emit({
    type: "sessions_updated",
    sessions: [{ ...session, title: "After refresh" }],
    archived_recent: [],
  });
  await expect(p.locator(".session")).toContainText("After refresh");
  await expect(field).toHaveText("Keep this draft");
  expect(requests.filter((x) => x.type === "subscribe_session").length).toBe(1);
});
