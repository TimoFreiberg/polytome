import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";

// Phone PWA (Slice 2) against a mocked pt-remote-host bridge. Runs at an
// iPhone viewport in Chrome and WebKit.
test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  deviceScaleFactor: 2,
});

type Json = Record<string, unknown>;

const HEADER = {
  title: "",
  title_is_manual: false,
  starred: false,
  cwd: "/Users/timo/src/polytome",
  project_cwd: "/Users/timo/src/polytome",
  active_facet: "execute",
  active_model: "anthropic/claude-opus-4",
  model_options: {},
  permission_monitor: "standard",
  notification_autodrain: false,
};

const CATALOG = {
  catalog_revision: "1",
  context_clear_disabled: false,
  facets: [{ name: "execute" }, { name: "plan" }, { name: "ask" }],
  models: [{ locator: "anthropic/claude-opus-4" }, { locator: "openai/gpt-5.4" }],
  model_groups: [],
  skills: [],
  subagents: [],
  mcp_servers: [],
  plugins: [],
};

const PERM_COMMAND =
  "cargo test -p pt-headless-host --test origin_guard -- --nocapture \\\n  && cargo clippy -p pt-headless-host --all-targets -- -D warnings";

const LONG_CODE =
  "function preserveReadingAnchor(scroller: HTMLElement, mutate: () => void) { const anchor = findTopVisibleTurn(scroller); const beforeTop = anchor ? anchor.getBoundingClientRect().top : 0; mutate(); }\nconst second = 2;";

function summary(key: string, o: Json = {}): Json {
  const [host, ...rest] = key.split(":");
  const hostId = host === "ssh" ? `ssh:${rest[0]}` : "local";
  const label = host === "ssh" ? rest[0] : null;
  return {
    session_key: key,
    host_id: hostId,
    remote_host_label: label,
    session_id: rest.at(-1),
    project_path: "/Users/timo/src/polytome",
    project_name: "polytome",
    title: "Session",
    starred: false,
    lifecycle: "live",
    last_active_at_ms: Date.now() - 120_000,
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      active_service_count: 0,
      waiting_interrogative: null,
      unread_completion: false,
      discreet_error: null,
    },
    warm_cache: { state: "unknown_or_cold" },
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    ...o,
  };
}

function activity(o: Json = {}) {
  return {
    turn_in_flight: false,
    active_job_count: 0,
    active_service_count: 0,
    waiting_interrogative: null,
    unread_completion: false,
    discreet_error: null,
    ...o,
  };
}

function turn(id: string, o: Json = {}): Json {
  return {
    kind: "turn",
    turn_id: id,
    prompt_id: "p-" + id,
    generation: 1,
    user_prompt: { text: "Prompt " + id },
    started_at_ms: Date.now() - 60_000,
    ended_at_ms: Date.now() - 6_000,
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: "Done.",
    completion: { state: "completed_collapsed", duration_ms: 54_000 },
    ...o,
  };
}

function snapshot(key: string, o: Json = {}): Json {
  return {
    session_key: key,
    daemon_epoch: "e1",
    cursor: "1",
    has_older_history: false,
    oldest_history_token: null,
    header: HEADER,
    catalog: CATALOG,
    fyi_updates: [],
    queued_inputs: [],
    interrogatives: [],
    transcript: [],
    attached: { jobs: [], flags: [], artifacts: [], surfaces: [], todos: [] },
    ...o,
  };
}

const PERM = "ssh:mac-mini:s-perm";
const ASK = "ssh:mac-mini:s-ask";
const RUN = "ssh:mac-mini:s-run";
const ART = "local:s-art";
const FAIL = "ssh:laptop:s-fail";
const IDLE = "ssh:mac-mini:s-idle";

const PERM_REQ = {
  id: "perm-101",
  kind: "permission",
  payload: {
    question: "Run the origin guard tests?",
    permission_tool_call: {
      tool_name: "shell_exec",
      input: { command: PERM_COMMAND, cwd: "/Users/timo/src/polytome/.workspaces/remote-host" },
    },
    permission_candidate_rule: {
      candidate_rule_raw: "shell_exec(cargo test:*)",
      keep_targets: ["session", "project_local"],
      default_target: "session",
    },
  },
};

const ASK_REQ = {
  id: "ask-204",
  kind: "ask_user_question",
  payload: {
    questions: [
      {
        id: "q1",
        question: "How should a new iPhone pair with pt-remote-host?",
        mode: "single_select",
        context:
          "Tailscale authenticates via the login header, but local processes can forge it.\n\n### Options compared\n\nA one-time pairing link sets an HttpOnly cookie.\n\n" +
          Array.from({ length: 40 }, (_, i) => `Detail paragraph ${i + 1}.`).join("\n\n"),
        options: [
          { id: "qr", label: "One-time pairing link", description: "Sets a persistent cookie." },
          { id: "code", label: "6-digit code", description: "Typed into the phone." },
        ],
      },
      {
        id: "q2",
        question: "Allow new sessions on SSH hosts?",
        mode: "single_select",
        context: "Remote hosts need a warm SSH agent.",
        options: [
          { id: "all", label: "All configured hosts", description: "" },
          { id: "local", label: "Local only", description: "" },
        ],
      },
      {
        id: "q3",
        question: "Anything else?",
        mode: "text",
        context: null,
      },
    ],
  },
};

interface Bridge {
  requests: Json[];
  push: (event: Json) => void;
  setDown: (down: boolean) => void;
  dropAll: () => void;
  state: {
    sessions: Json[];
    snapshots: Record<string, Json>;
    store: Record<string, unknown>;
  };
}

function baseState() {
  const sessions = [
    summary(PERM, {
      title: "Harden pt-remote-host WS origin checks",
      starred: true,
      last_active_at_ms: Date.now() - 60_000,
      activity: activity({
        waiting_interrogative: { id: "perm-101", kind: "permission", summary: "Run cargo test -p pt-headless-host…" },
      }),
      archive_risk: { requires_double_confirm: true, at_risk_items: ["1 pending request"] },
    }),
    summary(ASK, {
      title: "Session cookie & pairing migration",
      project_path: "/Users/timo/src/api-gateway",
      project_name: "api-gateway",
      last_active_at_ms: Date.now() - 420_000,
      activity: activity({
        waiting_interrogative: { id: "ask-204", kind: "ask_user_question", summary: "3 questions · Choose pairing strategy" },
      }),
    }),
    summary(RUN, {
      title: "Streaming transcript collapse & scroll anchor",
      last_active_at_ms: Date.now() - 5_000,
      activity: activity({ turn_in_flight: true, active_job_count: 1 }),
      archive_risk: { requires_double_confirm: true, at_risk_items: ["active turn"] },
    }),
    summary(ART, {
      title: "Benchmark p99 tail latency",
      project_path: "/Users/timo/src/api-gateway",
      project_name: "api-gateway",
      last_active_at_ms: Date.now() - 840_000,
      activity: activity({ unread_completion: true }),
      latest_fyi: "p99 latency breakdown artifact",
    }),
    summary(FAIL, {
      title: "Upgrade @codemirror/lang-markdown",
      last_active_at_ms: Date.now() - 3_600_000,
      activity: activity({ unread_error: true, discreet_error: "exit 1 in npm run build" }),
    }),
    summary(IDLE, {
      title: "Polytoken Default dark ramp tokens",
      last_active_at_ms: Date.now() - 86_400_000,
      latest_fyi: "Lifted --bg to #181818",
    }),
  ];
  const snapshots: Record<string, Json> = {
    [PERM]: snapshot(PERM, {
      header: { ...HEADER, title: "Harden pt-remote-host WS origin checks" },
      interrogatives: [PERM_REQ],
      attached: {
        jobs: [],
        flags: [],
        artifacts: [],
        surfaces: [],
        todos: [
          { id: "t1", title: "Parse --public-origin flag", status: "done", depends_on: [] },
          { id: "t2", title: "Run integration tests", status: "in_progress", depends_on: [] },
          { id: "t3", title: "Update CSP header", status: "pending", depends_on: [] },
        ],
      },
      transcript: [
        turn("t-perm-1", {
          user_prompt: { text: "Wire up --public-origin and reject non-matching Origin headers." },
          final_answer_markdown:
            "Updated `validate_upgrade_headers` to compare `Host` and `Origin`. See [docs](https://example.com/docs).\n\nReady to run the test suite.",
          activity_groups: [
            {
              group_id: "g1",
              kind: "edit",
              label: "Edited main.rs, origin_guard.rs",
              metric: "+109 -12",
              in_progress: false,
              items: [
                {
                  tool_use_id: "u1",
                  tool_name: "edit",
                  category: "edit",
                  status: "ok",
                  summary_label: "main.rs",
                  input_json: {},
                  diff_preview: { summary: "", new_path: "crates/pt-headless-host/src/main.rs", added_lines: 41, removed_lines: 12, omitted_line_count: 0, lines: [] },
                },
                {
                  tool_use_id: "u2",
                  tool_name: "write",
                  category: "edit",
                  status: "ok",
                  summary_label: "origin_guard.rs",
                  input_json: {},
                  diff_preview: { summary: "", new_path: "crates/pt-headless-host/tests/origin_guard.rs", added_lines: 68, removed_lines: 0, omitted_line_count: 0, lines: [] },
                },
              ],
            },
          ],
        }),
      ],
    }),
    [ASK]: snapshot(ASK, {
      interrogatives: [ASK_REQ],
      transcript: [turn("t-ask-1", { final_answer_markdown: "I have 3 quick design questions." })],
    }),
    [RUN]: snapshot(RUN, {
      header: { ...HEADER, permission_monitor: "bypass" },
      attached: {
        jobs: [{ handle: "j1", job_kind: "shell", status: "running", label: "cargo-test", command_or_model: "cargo test -p pt-headless-host" }],
        flags: [],
        artifacts: [],
        surfaces: [],
        todos: [
          { id: "a", title: "Audit scroll anchor", status: "done", depends_on: [] },
          { id: "b", title: "Fix Jump to latest threshold", status: "done", depends_on: [] },
          { id: "c", title: "Run Playwright mobile tests", status: "in_progress", depends_on: [] },
          { id: "d", title: "Verify reduced motion", status: "pending", depends_on: [] },
          { id: "e", title: "Check visualViewport resize", status: "pending", depends_on: [] },
        ],
      },
      transcript: [
        ...Array.from({ length: 6 }, (_, i) =>
          turn("t-run-old-" + i, {
            user_prompt: { text: "Earlier prompt " + i },
            activity_groups: [
              { group_id: "o" + i, kind: "read", label: "Read files", metric: "3 files", in_progress: false, items: [] },
              { group_id: "s" + i, kind: "shell", label: "npm test", metric: null, in_progress: false, items: [] },
              { group_id: "e" + i, kind: "search", label: "Searched scroll anchor", metric: "7 matches", in_progress: false, items: [] },
            ],
            final_answer_markdown: Array.from({ length: 6 }, (_, k) => `Paragraph ${k} of earlier answer ${i}.`).join("\n\n"),
          }),
        ),
        turn("t-run-live", {
          user_prompt: { text: "Never yank the viewport while I'm reading." },
          ended_at_ms: null,
          pre_answer_prose: ["I pinned the scroll anchor:\n\n```ts\n" + LONG_CODE + "\n```"],
          final_answer_markdown: null,
          activity_groups: [
            { group_id: "r1", kind: "read", label: "Read Transcript.tsx", metric: null, in_progress: false, items: [{ tool_use_id: "x", tool_name: "read", category: "read", status: "ok", summary_label: "", input_json: {} }] },
          ],
          completion: { state: "in_progress", started_at_ms: Date.now() - 38_000 },
        }),
      ],
    }),
    [ART]: snapshot(ART, {
      attached: {
        jobs: [],
        flags: [],
        artifacts: [{ artifact_key: "a1", kind: "html", title: "p99 Latency Breakdown", path: "p99-latency-breakdown.html", source: "scratch" }],
        surfaces: [],
        todos: [],
      },
      transcript: [
        turn("t-art-1", {
          user_prompt: { text: "Plot the /v2/tokens p99 latency breakdown." },
          final_answer_markdown:
            'Most of the tail spike is in cold Redis fallbacks.\n\n<agent-embed src="p99-latency-breakdown.html" title="p99 Latency Breakdown"></agent-embed>\n\nSteady-state hits stayed under 19ms.',
          activity_groups: [
            {
              group_id: "ga",
              kind: "edit",
              label: "Edited token_store.rs",
              metric: "+18 -4",
              in_progress: false,
              items: [
                {
                  tool_use_id: "a1",
                  tool_name: "edit",
                  category: "edit",
                  status: "ok",
                  summary_label: "",
                  input_json: {},
                  diff_preview: { summary: "", new_path: "src/cache/token_store.rs", added_lines: 18, removed_lines: 4, omitted_line_count: 0, lines: [] },
                },
              ],
            },
          ],
        }),
      ],
    }),
    [FAIL]: snapshot(FAIL, {
      transcript: [
        turn("t-fail", {
          final_answer_markdown: null,
          pre_answer_prose: ["Build failed with a TypeScript mismatch."],
          completion: { state: "failed", duration_ms: 24_000, error_message: "exit 1" },
        }),
      ],
    }),
    [IDLE]: snapshot(IDLE, { transcript: [turn("t-idle")] }),
  };
  return { sessions, snapshots, store: {} as Record<string, unknown> };
}

const ARTIFACT_PORT = 5571;

type RequestHook = (
  req: Json,
  reply: { ok: (data: unknown) => void; err: (message: string, code?: string) => void },
) => boolean | Promise<boolean>;

async function installBridge(
  page: Page,
  mutate?: (s: ReturnType<typeof baseState>) => void,
  onRequest?: RequestHook,
): Promise<Bridge> {
  const state = baseState();
  mutate?.(state);
  const requests: Json[] = [];
  const sockets = new Set<WebSocketRoute>();
  let down = false;

  const send = (ws: WebSocketRoute, id: number, data: unknown) =>
    ws.send(JSON.stringify({ id, res: { ok: true, data } }));
  const sendErr = (ws: WebSocketRoute, id: number, message: string, code = "internal") =>
    ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));
  const broadcast = (event: Json) => {
    for (const ws of sockets) ws.send(JSON.stringify({ event }));
  };
  const sessionsUpdated = () =>
    broadcast({ type: "sessions_updated", sessions: state.sessions, archived_recent: [] });
  const setActivity = (key: string, patch: Json) => {
    state.sessions = state.sessions.map((s) =>
      s.session_key === key ? { ...s, activity: { ...(s.activity as Json), ...patch } } : s,
    );
  };

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    if (down) {
      ws.close({ code: 1011, reason: "down" });
      return;
    }
    sockets.add(ws);
    ws.onClose(() => sockets.delete(ws));
    ws.onMessage(async (raw) => {
      const msg = JSON.parse(String(raw));
      if (typeof msg.ping === "number") {
        ws.send(JSON.stringify({ pong: msg.ping }));
        return;
      }
      const { id, req } = msg;
      if (!req) return;
      requests.push(req);
      if (onRequest) {
        const handled = await onRequest(req, {
          ok: (data) => send(ws, id, data),
          err: (message, code) => sendErr(ws, id, message, code),
        });
        if (handled) return;
      }
      switch (req.type) {
        case "get_bootstrap":
          return send(ws, id, {
            app_mode: "headless_dev",
            polytoken_binary_version: "0.10.5",
            hosts: [
              { host_id: "local", label: "local", is_local: true, connection_state: "connected" },
              { host_id: "ssh:mac-mini", label: "mac-mini", is_local: false, connection_state: "connected" },
              { host_id: "ssh:laptop", label: "laptop", is_local: false, connection_state: "connected" },
            ],
            sessions: state.sessions,
            archived_recent: [],
            themes: [],
            slash_commands: [],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: Object.fromEntries(
                Object.entries(state.store).filter(([, v]) => v !== null),
              ),
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [], pinned_projects: ["ssh:mac-mini:/Users/timo/src/polytome"] },
            },
          });
        case "subscribe_session":
          return send(ws, id, state.snapshots[req.session_key] ?? snapshot(req.session_key));
        case "put_client_store_entry":
          if (req.namespace === "prompt_drafts") state.store[req.key] = req.value;
          return send(ws, id, { saved: true });
        case "session_evidence":
          return send(ws, id, { session_key: req.session_key, entries: [] });
        case "get_prompt_history":
          return send(ws, id, { entries: [], notice: null });
        case "respond_interrogative": {
          send(ws, id, { applied: true });
          const key = req.session_key as string;
          const snap = state.snapshots[key];
          snap.interrogatives = [];
          setActivity(key, { waiting_interrogative: null, turn_in_flight: true });
          broadcast({ type: "session_interrogatives_updated", session_key: key, interrogatives: [] });
          sessionsUpdated();
          return;
        }
        case "send_prompt": {
          const key = req.session_key as string;
          const snap = state.snapshots[key];
          const running = (snap.transcript as Json[]).some(
            (t) => (t.completion as Json)?.state === "in_progress",
          );
          if (running) {
            const queued = [...(snap.queued_inputs as Json[]), { id: "q" + requests.length, preview: req.text, queue_revision: 1 }];
            snap.queued_inputs = queued;
            send(ws, id, { client_draft_id: req.client_draft_id, disposition: "queued", queue_item_id: "q" + requests.length });
            broadcast({ type: "session_queue_updated", session_key: key, queued_inputs: queued });
          } else {
            send(ws, id, { client_draft_id: req.client_draft_id, disposition: "accepted", prompt_id: "np" });
            const t = turn("t-new-" + requests.length, {
              user_prompt: { text: req.text },
              final_answer_markdown: null,
              ended_at_ms: null,
              completion: { state: "in_progress", started_at_ms: Date.now() },
            });
            snap.transcript = [...(snap.transcript as Json[]), t];
            broadcast({ type: "session_transcript_appended", session_key: key, items: [t] });
          }
          return;
        }
        case "dequeue_newest_prompt": {
          const key = req.session_key as string;
          const snap = state.snapshots[key];
          const q = snap.queued_inputs as Json[];
          const item = q.find((x) => x.id === req.expected_item_id);
          snap.queued_inputs = q.filter((x) => x.id !== req.expected_item_id);
          send(ws, id, { applied: true, dequeued_item: item ? { id: item.id, content: item.preview, images: [] } : null });
          broadcast({ type: "session_queue_updated", session_key: key, queued_inputs: snap.queued_inputs });
          return;
        }
        case "cancel_turn":
          return send(ws, id, { applied: true });
        case "archive_session": {
          const key = req.session_key as string;
          const s = state.sessions.find((x) => x.session_key === key)!;
          state.sessions = state.sessions.filter((x) => x.session_key !== key);
          const archived = {
            undo_token: "u-" + key,
            session_key: key,
            host_id: s.host_id,
            session_id: s.session_id,
            project_path: s.project_path,
            project_name: s.project_name,
            title: s.title,
            archived_at_ms: Date.now(),
            stop_outcome: "stopped",
          };
          send(ws, id, { accepted: true, archived, sessions: state.sessions, archived_recent: [archived] });
          return;
        }
        case "list_projects":
          return send(ws, id, {
            roots: ["~/src"],
            projects: [
              { host_id: "ssh:mac-mini", remote_host_label: "mac-mini", project_path: "/Users/timo/src/polytome", project_name: "polytome", source: "active", last_used_at_ms: 3 },
              { host_id: "ssh:laptop", remote_host_label: "laptop", project_path: "/Users/tfreiberg/src/polytome", project_name: "polytome", source: "recent", last_used_at_ms: 2 },
              { host_id: "local", remote_host_label: null, project_path: "/Users/timo/src/api-gateway", project_name: "api-gateway", source: "recent", last_used_at_ms: 1 },
            ],
          });
        case "create_session": {
          const key = `${req.host_id}:s-created`;
          const s = summary(key, {
            host_id: req.host_id,
            remote_host_label: req.host_id === "local" ? null : String(req.host_id).replace(/^ssh:/, ""),
            project_path: req.project_path,
            project_name: String(req.project_path).split("/").pop(),
            title: "New conversation",
          });
          state.sessions = [...state.sessions, s];
          state.snapshots[key] = snapshot(key);
          return send(ws, id, { session: s });
        }
        case "get_vcs_diff":
          return send(ws, id, {
            spec_label: "working copy",
            files: [
              {
                path: "crates/pt-headless-host/src/main.rs",
                status: "modified",
                mode_changed: false,
                additions: 2,
                deletions: 1,
                hunks: [
                  {
                    header: "@@ -10,3 +10,4 @@",
                    lines: [
                      { kind: "context", old_line: 10, new_line: 10, text: "fn validate_upgrade_headers(req: &Request, cfg: &OriginCfg) {" },
                      { kind: "del", old_line: 11, new_line: null, text: '  let ok = host.starts_with("127.0.0.1:");' },
                      { kind: "add", old_line: null, new_line: 11, text: "  let ok = host == cfg.public_host && origin == cfg.public_origin;" },
                      { kind: "add", old_line: null, new_line: 12, text: "  if !ok { return Err(StatusCode::FORBIDDEN); }" },
                    ],
                  },
                ],
              },
            ],
          });
        case "open_artifact_ticket":
          return send(ws, id, {
            sandbox_url: `http://127.0.0.1:${ARTIFACT_PORT}/sandbox/t-${requests.length}/${req.target.path}`,
            frame_nonce: "nonce-1",
            content_kind: "html",
          });
        default:
          return send(ws, id, { applied: true });
      }
    });
  });

  await page.route(`http://127.0.0.1:${ARTIFACT_PORT}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><body style="margin:0;font-family:sans-serif">
<h1 id="art-heading" style="font-size:16px">p99 Latency Breakdown</h1><p>cache miss 184ms</p>
<script>
const ch = new MessageChannel();
parent.postMessage({ kind: "pt_sandbox_ready", frame_nonce: "nonce-1" }, "*", [ch.port2]);
ch.port1.postMessage({ kind: "pt_sandbox_resize", frame_nonce: "nonce-1", height: document.body.scrollHeight });
</script></body></html>`,
    }),
  );

  return {
    requests,
    push: broadcast,
    setDown: (d) => {
      down = d;
    },
    dropAll: () => {
      for (const ws of [...sockets]) ws.close({ code: 1006, reason: "drop" });
      sockets.clear();
    },
    state,
  };
}

async function openApp(
  page: Page,
  mutate?: (s: ReturnType<typeof baseState>) => void,
  onRequest?: RequestHook,
) {
  const bridge = await installBridge(page, mutate, onRequest);
  await page.goto("/mobile.html");
  await expect(page.locator("[data-mobile-app]")).toBeVisible();
  return bridge;
}

async function openThread(page: Page, key: string) {
  await page.locator(`[data-session-row="${key}"] [data-open-session]`).click();
  await expect(page.locator('[data-screen="thread"].active')).toBeVisible();
}

async function drag(page: Page, from: { x: number; y: number }, dx: number, dy = 0) {
  // Let push transitions settle before gesturing.
  await expect
    .poll(() => page.locator(".screen.active").evaluate((el) => getComputedStyle(el).transform))
    .toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx * 0.3, from.y + dy * 0.3, { steps: 4 });
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 8 });
  await page.mouse.up();
}

const active = (page: Page) => page.locator(".screen.active");

// ─── Shell / PWA ────────────────────────────────────────────────────────────

test("PWA entry exposes manifest, iOS meta tags and icons", async ({ page, request }) => {
  await openApp(page);
  const viewport = await page.locator('meta[name="viewport"]').getAttribute("content");
  expect(viewport).toContain("viewport-fit=cover");
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute(
    "content",
    "black-translucent",
  );
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#181818");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("crossorigin", "use-credentials");
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/apple-touch-icon.png");
  const manifest = await (await request.get("/manifest.webmanifest")).json();
  expect(manifest.start_url).toBe("/mobile");
  expect(manifest.display).toBe("standalone");
  expect((await request.get("/apple-touch-icon.png")).status()).toBe(200);
});

// ─── Sessions list ──────────────────────────────────────────────────────────

test("sessions list: summary, Needs you card, filters and project grouping", async ({ page }) => {
  await openApp(page);
  await expect(page.locator("[data-live-summary]")).toHaveText("2 waiting · 1 running · 3 hosts");

  const needs = page.locator("[data-needs-you]");
  await expect(needs).toContainText("Needs you · 2");
  await expect(needs.locator("[data-needs-row]")).toHaveCount(2);
  await expect(needs.locator(`[data-needs-row="${PERM}"]`)).toContainText("polytome · mac-mini");
  await expect(needs.locator(`[data-needs-row="${ASK}"]`)).toContainText("api-gateway · mac-mini");

  // Pinned project first, then alphabetical; host badges on project headers.
  const headers = page.locator(".proj-header");
  await expect(headers.nth(0)).toContainText("polytome");
  await expect(headers.nth(0).locator("[data-host-badge]")).toHaveText("mac-mini");
  await expect(headers.nth(0).locator(".pin-dot")).toBeVisible();
  await expect(headers.nth(1)).toContainText("api-gateway");
  // Starred first within a project.
  const firstRow = page.locator('[data-project-group] >> nth=0').locator("[data-session-row]").first();
  await expect(firstRow).toHaveAttribute("data-session-row", PERM);
  const rowBox = await page.locator(`[data-session-row="${IDLE}"] .sess-row`).boundingBox();
  expect(rowBox!.height).toBeGreaterThanOrEqual(66);

  // Filter chips are temporary views over the same list.
  await page.locator('[data-filter="waiting"]').click();
  await expect(page.locator("[data-needs-you]")).toHaveCount(0);
  await expect(page.locator("[data-session-row]")).toHaveCount(2);
  await page.locator('[data-filter="running"]').click();
  await expect(page.locator("[data-session-row]")).toHaveCount(1);
  await expect(page.locator(`[data-session-row="${RUN}"]`)).toBeVisible();
  await page.locator('[data-filter="unread"]').click();
  await expect(page.locator(`[data-session-row="${ART}"]`)).toBeVisible();
  await page.locator('[data-filter="failed"]').click();
  await expect(page.locator("[data-session-row]")).toHaveCount(1);
  await expect(page.locator(`[data-session-row="${FAIL}"]`)).toContainText("Failed");
  await page.locator('[data-filter="all"]').click();
  await expect(page.locator("[data-session-row]")).toHaveCount(6);

  // Tapping a Needs-you row lands in the thread with context, never approves.
  await page.locator(`[data-needs-row="${PERM}"]`).click();
  await expect(active(page).locator('[data-action-strip="permission"]')).toBeVisible();
  await expect(active(page).locator("[data-inline-permission]")).toContainText("cargo clippy");
});

test("swipe left on a row reveals Archive, which needs a second press", async ({ page }) => {
  const bridge = await openApp(page);
  const row = page.locator(`[data-session-row="${IDLE}"]`);
  const box = (await row.boundingBox())!;
  await drag(page, { x: box.x + box.width - 40, y: box.y + box.height / 2 }, -160);
  const btn = row.locator("[data-swipe-archive]");
  await expect(btn).toHaveText("Archive");
  await expect(row.locator(".sess-row")).toHaveCSS("transform", /matrix\(1, 0, 0, 1, -96/);
  await btn.click();
  await expect(btn).toHaveText("Confirm");
  expect(bridge.requests.some((r) => r.type === "archive_session")).toBe(false);
  await btn.click();
  await expect.poll(() => bridge.requests.find((r) => r.type === "archive_session")?.session_key).toBe(IDLE);
  await expect(page.locator(`[data-session-row="${IDLE}"]`)).toHaveCount(0);
  // Still on Sessions.
  await expect(page.locator('[data-screen="sessions"].active')).toBeVisible();
});

test("＋ New opens the project picker and a draft that keeps text when retargeted", async ({ page }) => {
  const bridge = await openApp(page);
  await page.locator("[data-new-session]").click();
  await expect(page.locator('[data-sheet="new-session"]')).toBeVisible();
  await page.locator('[data-pick-host="ssh:laptop"]').click();
  await expect(active(page).locator("[data-new-draft]")).toBeVisible();
  await expect(active(page).locator("[data-thread-sub]")).toContainText("polytome · laptop");
  const composer = active(page).locator("[data-mobile-composer]");
  await composer.fill("Check p99 latency spikes");
  await active(page).locator("[data-retarget]").click();
  await page.locator('[data-pick-host="local"]').click();
  await expect(active(page).locator("[data-thread-sub]")).toContainText("api-gateway · local");
  await expect(composer).toHaveValue("Check p99 latency spikes");
  expect(bridge.requests.some((r) => r.type === "create_session")).toBe(false);
  // Daemon starts on first send.
  await active(page).locator("[data-send]").click();
  await expect.poll(() => bridge.requests.find((r) => r.type === "create_session")?.project_path).toBe(
    "/Users/timo/src/api-gateway",
  );
  await expect.poll(() => bridge.requests.find((r) => r.type === "send_prompt")?.text).toBe("Check p99 latency spikes");
  await expect(active(page).locator("[data-user-bubble]").last()).toHaveText("Check p99 latency spikes");
});

test("pending first draft send preserves follow-up text and does not yank navigation back", async ({ page }) => {
  let releaseSend!: () => void;
  let releaseCreate!: () => void;
  let createCalls = 0;

  await openApp(page, undefined, async (req) => {
    if (req.type === "send_prompt" && req.text === "First prompt") {
      await new Promise<void>((r) => {
        releaseSend = r;
      });
    }
    if (req.type === "create_session" && ++createCalls === 2) {
      await new Promise<void>((r) => {
        releaseCreate = r;
      });
    }
    return false;
  });

  // Case 1: Type a follow-up while send_prompt is awaiting acknowledgement.
  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="local"]').click();
  await active(page).locator("[data-mobile-composer]").fill("First prompt");
  await active(page).locator("[data-send]").click();
  // Wait for draft promotion so we are on the real session thread while send_prompt is still pending.
  await expect(active(page).locator("[data-new-draft]")).toHaveCount(0);
  await active(page).locator("[data-mobile-composer]").fill("Follow-up typed while pending");
  releaseSend();
  await expect(active(page).locator("[data-user-bubble]").last()).toHaveText("First prompt");
  await expect(active(page).locator("[data-mobile-composer]")).toHaveValue("Follow-up typed while pending");

  // Case 2: Switch to another thread while create_session is pending; must not yank back.
  await active(page).locator("[data-back]").click();
  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="ssh:laptop"]').click();
  await active(page).locator("[data-mobile-composer]").fill("Second draft prompt");
  await active(page).locator("[data-send]").click();
  await expect.poll(() => typeof releaseCreate).toBe("function");
  await active(page).locator("[data-back]").click();
  await openThread(page, IDLE);
  await expect(active(page).locator("[data-thread-title]")).toHaveText("Polytoken Default dark ramp tokens");
  releaseCreate();
  await page.waitForTimeout(200);
  await expect(active(page).locator("[data-thread-title]")).toHaveText("Polytoken Default dark ramp tokens");
});

test("first-send failure after draft promotion displays error in promoted thread and can be dismissed or cleared", async ({
  page,
}) => {
  let failNextSend = true;
  await openApp(page, undefined, (req, reply) => {
    if (req.type === "send_prompt" && failNextSend) {
      failNextSend = false;
      reply.ok({ client_draft_id: "mismatched-id", disposition: "accepted" });
      return true;
    }
    return false;
  });

  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="local"]').click();
  await active(page).locator("[data-mobile-composer]").fill("Uncertain first prompt");
  await active(page).locator("[data-send]").click();

  // Draft promoted to real session, and error is visible on the promoted thread.
  await expect(active(page).locator("[data-new-draft]")).toHaveCount(0);
  const err = active(page).locator("[data-composer-error]");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Check the session before retrying");
  // Restored prompt text is available in the promoted composer.
  await expect(active(page).locator("[data-mobile-composer]")).toHaveValue("Uncertain first prompt");

  // Explicit dismiss clears the error.
  await active(page).locator("[data-dismiss-send-error]").click();
  await expect(err).toHaveCount(0);

  // Trigger a second failure, then verify next successful send clears it.
  failNextSend = true;
  await active(page).locator("[data-send]").click();
  await expect(err).toBeVisible();
  await active(page).locator("[data-send]").click();
  await expect(err).toHaveCount(0);
  await expect(active(page).locator("[data-user-bubble]").last()).toHaveText("Uncertain first prompt");
});

test("follow-up typed before first-send failure preserves failed_prompt across edits and lets user restore without losing follow-up", async ({
  page,
}) => {
  let rejectFirstSend!: () => void;
  await openApp(page, undefined, async (req, reply) => {
    if (req.type === "send_prompt" && req.text === "Original first prompt") {
      await new Promise<void>((r) => {
        rejectFirstSend = r;
      });
      reply.err("Daemon rejected first prompt");
      return true;
    }
    return false;
  });

  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="local"]').click();
  await active(page).locator("[data-mobile-composer]").fill("Original first prompt");
  await active(page).locator("[data-send]").click();

  // Wait for draft promotion while first send is still pending, then type a follow-up.
  await expect(active(page).locator("[data-new-draft]")).toHaveCount(0);
  const composer = active(page).locator("[data-mobile-composer]");
  await composer.fill("Follow-up in progress");

  // First send fails: follow-up stays in composer, original appears in recovery card.
  rejectFirstSend();
  const card = active(page).locator("[data-failed-prompt]");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-text]")).toHaveText("Original first prompt");
  await expect(composer).toHaveValue("Follow-up in progress");

  // Editing the follow-up preserves failed_prompt.
  await composer.fill("Follow-up edited");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-text]")).toHaveText("Original first prompt");

  // Copying does not clear failed_prompt or touch the follow-up.
  await card.locator("[data-copy-failed-prompt]").click();
  await expect(page.locator("[data-toast]")).toHaveText(/Copied|Couldn't copy/);
  await expect(card).toBeVisible();
  await expect(composer).toHaveValue("Follow-up edited");

  // Sending the follow-up clears composer text, yet failed_prompt remains available.
  await active(page).locator("[data-send]").click();
  await expect(composer).toHaveValue("");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-text]")).toHaveText("Original first prompt");

  // Typing another note and tapping Restore preserves BOTH without overwriting the follow-up.
  await composer.fill("Second note");
  await card.locator("[data-restore-failed-prompt]").click();
  await expect(card).toHaveCount(0);
  await expect(composer).toHaveValue("Original first prompt\n\nSecond note");
});

test("late first-send success does not clear a newer follow-up send error", async ({ page }) => {
  let resolveFirstSend!: () => void;
  let failFollowUp = true;

  await openApp(page, undefined, async (req, reply) => {
    if (req.type === "send_prompt" && req.text === "Slow first prompt") {
      await new Promise<void>((r) => {
        resolveFirstSend = r;
      });
      return false;
    }
    if (req.type === "send_prompt" && req.text === "Failing follow-up" && failFollowUp) {
      failFollowUp = false;
      reply.err("Follow-up rejected");
      return true;
    }
    return false;
  });

  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="local"]').click();
  await active(page).locator("[data-mobile-composer]").fill("Slow first prompt");
  await active(page).locator("[data-send]").click();

  // Wait for draft promotion while first send is still awaiting ack.
  await expect(active(page).locator("[data-new-draft]")).toHaveCount(0);

  // Send a follow-up that fails immediately.
  const composer = active(page).locator("[data-mobile-composer]");
  await composer.fill("Failing follow-up");
  await active(page).locator("[data-send]").click();
  const err = active(page).locator("[data-composer-error]");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Follow-up rejected");

  // Now the older first send resolves; it must NOT clear the newer follow-up error.
  resolveFirstSend();
  await expect(active(page).locator("[data-user-bubble]").last()).toHaveText("Slow first prompt");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Follow-up rejected");

  // A subsequent successful send DOES clear the error.
  await active(page).locator("[data-send]").click();
  await expect(err).toHaveCount(0);
});

test("late first-send failure does not overwrite a newer follow-up send error", async ({ page }) => {
  let rejectFirstSend!: () => void;

  await openApp(page, undefined, async (req, reply) => {
    if (req.type === "send_prompt" && req.text === "Slow failing first prompt") {
      await new Promise<void>((r) => {
        rejectFirstSend = r;
      });
      reply.err("Older first prompt rejected");
      return true;
    }
    if (req.type === "send_prompt" && req.text === "Newer failing follow-up") {
      reply.err("Newer follow-up rejected");
      return true;
    }
    return false;
  });

  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="local"]').click();
  await active(page).locator("[data-mobile-composer]").fill("Slow failing first prompt");
  await active(page).locator("[data-send]").click();

  // Wait for draft promotion while first send (attempt 1) is still pending.
  await expect(active(page).locator("[data-new-draft]")).toHaveCount(0);

  // Send follow-up (attempt 2) which fails immediately.
  const composer = active(page).locator("[data-mobile-composer]");
  await composer.fill("Newer failing follow-up");
  await active(page).locator("[data-send]").click();
  const err = active(page).locator("[data-composer-error]");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Newer follow-up rejected");

  // Now older attempt 1 fails; it must NOT overwrite attempt 2's error,
  // while still saving attempt 1 in the recovery card.
  rejectFirstSend();
  const card = active(page).locator("[data-failed-prompt]");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-text]")).toHaveText("Slow failing first prompt");
  await expect(err).toBeVisible();
  await expect(err).toContainText("Newer follow-up rejected");
});

test("uncertain first-send delivery with follow-up uses neutral label and keeps check-before-retrying guidance after banner dismissal", async ({
  page,
}) => {
  let finishFirstSend!: () => void;

  await openApp(page, undefined, async (req, reply) => {
    if (req.type === "send_prompt" && req.text === "Uncertain first prompt") {
      await new Promise<void>((r) => {
        finishFirstSend = r;
      });
      // Mismatched acknowledgement: delivery is uncertain (host may have accepted it).
      reply.ok({ client_draft_id: "mismatched-id", disposition: "accepted" });
      return true;
    }
    return false;
  });

  await page.locator("[data-new-session]").click();
  await page.locator('[data-pick-host="local"]').click();
  await active(page).locator("[data-mobile-composer]").fill("Uncertain first prompt");
  await active(page).locator("[data-send]").click();

  // Wait for draft promotion while first send is still pending, then type a follow-up.
  await expect(active(page).locator("[data-new-draft]")).toHaveCount(0);
  const composer = active(page).locator("[data-mobile-composer]");
  await composer.fill("Follow-up before unconfirmed ack");

  // First send completes with unconfirmed ack.
  finishFirstSend();
  const err = active(page).locator("[data-composer-error]");
  const card = active(page).locator("[data-failed-prompt]");
  await expect(err).toBeVisible();
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-title]")).toHaveText("Saved first prompt");
  await expect(card).not.toContainText("Unsent first prompt");
  await expect(card.locator("[data-failed-prompt-note]")).toContainText(
    "Check the session before retrying",
  );
  await expect(card.locator("[data-failed-prompt-text]")).toHaveText("Uncertain first prompt");

  // Dismissing the transient error banner retains the neutral title and guidance on the card.
  await active(page).locator("[data-dismiss-send-error]").click();
  await expect(err).toHaveCount(0);
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-title]")).toHaveText("Saved first prompt");
  await expect(card).not.toContainText("Unsent first prompt");
  await expect(card.locator("[data-failed-prompt-note]")).toContainText(
    "Check the session before retrying",
  );

  // Sending the follow-up also retains the neutral card and guidance.
  await active(page).locator("[data-send]").click();
  await expect(composer).toHaveValue("");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-title]")).toHaveText("Saved first prompt");
  await expect(card.locator("[data-failed-prompt-note]")).toContainText(
    "Check the session before retrying",
  );
});

test("desktop composer edit preserves failed_prompt.uncertain across round-trip back to mobile", async ({
  page,
}) => {
  const bridge = await installBridge(page, (s) => {
    s.store[RUN] = {
      parts: ["Follow-up draft"],
      images: [],
      recall_stash: null,
      failed_prompt: {
        payload: { parts: ["Uncertain first prompt"], images: [] },
        error: "Delivery could not be confirmed",
        uncertain: true,
      },
    };
  });

  // Load and edit the follow-up in the desktop composer.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  const row = page.locator(`aside.sidebar [data-session-id="${RUN}"] > button.fill`);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();

  const rejectedBar = page.locator("[data-rejected-first-prompt]");
  await expect(rejectedBar).toBeVisible();
  const desktopComposer = page.locator("[data-composer]");
  await expect(desktopComposer).toContainText("Follow-up draft");
  await desktopComposer.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" edited on desktop");

  await expect
    .poll(() => {
      const saved = bridge.state.store[RUN] as
        | { parts?: unknown[]; failed_prompt?: { uncertain?: boolean } | null }
        | undefined;
      return saved?.parts?.join("") ?? "";
    })
    .toContain("edited on desktop");

  const savedAfterDesktop = bridge.state.store[RUN] as {
    failed_prompt?: { uncertain?: boolean; payload?: { parts?: unknown[] } } | null;
  };
  expect(savedAfterDesktop.failed_prompt?.uncertain).toBe(true);
  expect(savedAfterDesktop.failed_prompt?.payload?.parts).toEqual(["Uncertain first prompt"]);

  // Reopen on mobile and confirm the neutral heading and check-before-retrying warning remain.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/mobile.html");
  await expect(page.locator("[data-mobile-app]")).toBeVisible();
  await openThread(page, RUN);

  const card = active(page).locator("[data-failed-prompt]");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-failed-prompt-title]")).toHaveText("Saved first prompt");
  await expect(card).not.toContainText("Unsent first prompt");
  await expect(card.locator("[data-failed-prompt-note]")).toContainText(
    "Check the session before retrying",
  );
  await expect(card.locator("[data-failed-prompt-text]")).toHaveText("Uncertain first prompt");
  await expect(active(page).locator("[data-mobile-composer]")).toHaveValue(
    /Follow-up draft.*edited on desktop|edited on desktop.*Follow-up draft/,
  );
});

// ─── Thread ─────────────────────────────────────────────────────────────────

test("thread shows host once, bubbles, edited card, inline artifact and Overview tabs", async ({ page }) => {
  await openApp(page);
  await openThread(page, PERM);
  const thread = active(page);
  await expect(thread.locator("[data-thread-title]")).toHaveText("Harden pt-remote-host WS origin checks");
  await expect(thread.locator("[data-thread-sub]")).toHaveText("polytome · mac-mini");
  // Host appears only in the top bar.
  const hostHits = await thread.evaluate((el) => (el.textContent ?? "").split("mac-mini").length - 1);
  expect(hostHits).toBe(1);
  await expect(thread.locator("[data-composer-wrap]")).not.toContainText("mac-mini");
  await expect(thread.locator("[data-mobile-composer]")).toHaveAttribute("placeholder", "Message…");

  const bubble = thread.locator("[data-user-bubble]").first();
  const bb = (await bubble.boundingBox())!;
  expect(bb.x + bb.width).toBeGreaterThan(360);
  await expect(thread.locator("[data-edited-card]")).toHaveText(/Edited 2 files\s*\+109\s*-12/);
  await expect(thread.locator("[data-edited-card]")).not.toContainText(/via tools|read-only/);
  const link = thread.locator('.md a[href="https://example.com/docs"]');
  await expect(link).toHaveAttribute("target", "_blank");

  // Edited card opens Overview → Changes (read-only).
  await thread.locator("[data-edited-card]").click();
  const sheet = page.locator('[data-sheet="overview"]');
  await expect(sheet.locator('[data-overview-tab="changes"]')).toHaveAttribute("aria-selected", "true");
  await expect(sheet.locator("[data-diff-file]")).toContainText("cfg.public_origin");
  await sheet.locator('[data-overview-tab="jobs"]').click();
  await expect(sheet).toContainText("No jobs.");
  await sheet.locator('[data-overview-tab="artifacts"]').click();
  await expect(sheet).toContainText("No artifacts.");
  await page.locator("[data-sheet-close]").click();

  // Artifact session: inline card + Expand + Overview → Artifacts.
  await thread.locator("[data-back]").click();
  await openThread(page, ART);
  const card = active(page).locator("[data-artifact-card]");
  await expect(card).toContainText("p99 Latency Breakdown");
  await expect(
    card.frameLocator("iframe").locator("#art-heading"),
  ).toHaveText("p99 Latency Breakdown");
  await expect(active(page).locator("[data-overview-badge]")).toHaveText("1");
  await card.locator("[data-artifact-expand]").click();
  await expect(page.locator('[data-screen="artifact"].active')).toBeVisible();
  await expect(active(page).locator("[data-artifact-title]")).toHaveText("p99 Latency Breakdown");
  await expect(active(page).frameLocator("iframe").locator("#art-heading")).toBeVisible();
  await active(page).locator("[data-back]").click();
  await active(page).locator("[data-overview-btn]").click();
  await page.locator('[data-overview-tab="artifacts"]').click();
  await page.locator('[data-overview-artifact="p99-latency-breakdown.html"]').click();
  await expect(page.locator('[data-screen="artifact"].active')).toBeVisible();
});

test("code blocks scroll horizontally with Wrap and Copy; swipe-back ignores them", async ({ page }) => {
  await openApp(page);
  await openThread(page, RUN);
  const thread = active(page);
  const card = thread.locator(".code-card").first();
  const pre = card.locator("pre");
  await pre.scrollIntoViewIfNeeded();
  const scrollable = await pre.evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(scrollable).toBe(true);

  // A horizontal drag that starts inside the code block must not navigate back.
  const box = (await pre.boundingBox())!;
  await drag(page, { x: box.x + 40, y: box.y + box.height / 2 }, 220);
  await expect(page.locator('[data-screen="thread"].active')).toBeVisible();

  await card.locator("[data-code-wrap]").click();
  await expect(card).toHaveClass(/wrapped/);
  await expect(card.locator("[data-code-wrap]")).toHaveText("Unwrap");
  await card.locator("[data-code-copy]").click();
  await expect(page.locator("[data-toast]")).toHaveText(/Copied|Couldn't copy/);

  // Swiping right on regular content goes back to Sessions.
  const bubble = (await thread.locator("[data-user-bubble]").last().boundingBox())!;
  await drag(page, { x: 30, y: bubble.y + 4 }, 240);
  await expect(page.locator('[data-screen="sessions"].active')).toBeVisible();
});

test("scrolling up shows Jump to latest and stops following", async ({ page }) => {
  await openApp(page);
  await openThread(page, RUN);
  const scroller = active(page).locator("[data-transcript]");
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
  await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
  await expect(page.locator("[data-jump-latest]")).toBeVisible();
  // Expanding activity above the viewport keeps the reading anchor in place.
  const anchorTurn = active(page).locator('[data-turn="t-run-old-3"]');
  await anchorTurn.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const topBefore = (await anchorTurn.boundingBox())!.y;
  await active(page)
    .locator('[data-turn="t-run-old-0"] [data-elapsed-rule]')
    .evaluate((el) => (el as HTMLElement).click());
  await expect(active(page).locator('[data-turn="t-run-old-0"] [data-activity]')).toBeVisible();
  await page.waitForTimeout(150);
  expect(Math.abs((await anchorTurn.boundingBox())!.y - topBefore)).toBeLessThan(2);
  await page.locator("[data-jump-latest]").click();
  await expect(page.locator("[data-jump-latest]")).toHaveCount(0);
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThan(40);
});

// ─── Permissions ────────────────────────────────────────────────────────────

test("permission sheet shows the full command and needs a second step for scope", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, PERM);
  await active(page).locator("[data-review-permission]").click();
  const sheet = page.locator('[data-sheet="permission"]');
  await expect(sheet.locator("[data-perm-tool]")).toHaveText("shell_exec");
  await expect(sheet.locator("[data-perm-cwd]")).toHaveText("/Users/timo/src/polytome/.workspaces/remote-host");
  await expect(sheet.locator("[data-perm-command]")).toHaveText(PERM_COMMAND);
  await expect(sheet).not.toContainText("mac-mini");
  await expect(sheet.locator("[data-perm-deny]")).toBeVisible();
  await expect(sheet.locator("[data-perm-allow-once]")).toBeVisible();

  await sheet.locator("[data-perm-scope]").click();
  const scope = page.locator('[data-sheet="permission-scope"]');
  await expect(scope.locator("[data-scope-grant]")).toContainText("Allow shell_exec(cargo test:*)");
  await expect(scope.locator("[data-scope-duration]")).toHaveText("This session · Until this session ends");
  expect(bridge.requests.some((r) => r.type === "respond_interrogative")).toBe(false);
  await scope.locator('[data-scope="project_local"]').click();
  await expect(scope.locator("[data-scope-duration]")).toContainText("Project (local)");
  await scope.locator("[data-perm-back]").click();
  await page.locator('[data-sheet="permission"] [data-perm-scope]').click();
  await page.locator("[data-perm-confirm-scope]").click();
  await expect
    .poll(() => bridge.requests.find((r) => r.type === "respond_interrogative")?.response)
    .toEqual({ kind: "permission_answer", granted: true, persistence_target: "session" });

  // History card replaces the live controls; Next waiting pill appears.
  await expect(active(page).locator('[data-history-card="permission"]')).toContainText("Allowed");
  await expect(active(page).locator('[data-action-strip="permission"]')).toHaveCount(0);
  const next = page.locator("[data-next-waiting]");
  await expect(next).toHaveText("Next waiting · 1 ›");
  await next.click();
  await expect(active(page).locator("[data-thread-title]")).toHaveText("Session cookie & pairing migration");
});

test("Allow once and Deny answer the request; desktop answers replace controls", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, PERM);
  await active(page).locator("[data-review-permission]").click();
  // Desktop answers first.
  bridge.state.snapshots[PERM].interrogatives = [];
  bridge.push({ type: "session_interrogatives_updated", session_key: PERM, interrogatives: [] });
  const sheet = page.locator('[data-sheet="permission"]');
  await expect(sheet.locator("[data-already-answered]")).toBeVisible();
  await expect(sheet.locator("[data-perm-allow-once]")).toHaveCount(0);
  await page.locator("[data-sheet-close]").click();

  // A new request arrives and gets allowed once.
  bridge.state.snapshots[PERM].interrogatives = [{ ...PERM_REQ, id: "perm-102" }];
  bridge.push({ type: "session_interrogatives_updated", session_key: PERM, interrogatives: [{ ...PERM_REQ, id: "perm-102" }] });
  await active(page).locator("[data-review-permission]").click();
  await page.locator("[data-perm-allow-once]").click();
  await expect
    .poll(() => bridge.requests.find((r) => r.type === "respond_interrogative")?.interrogative_id)
    .toBe("perm-102");
  expect(bridge.requests.find((r) => r.type === "respond_interrogative")?.response).toEqual({
    kind: "permission_answer",
    granted: true,
    persistence_target: null,
  });
});

// ─── Interviews ─────────────────────────────────────────────────────────────

test("interview: one question at a time, full context reader, review and submit", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, ASK);
  await active(page).locator("[data-answer-interview]").click();
  const iv = page.locator('[data-screen="interview"].active');
  await expect(iv.locator("[data-interview-title]")).toHaveText("Question 1 of 3");
  await expect(iv.locator("[data-question]")).toHaveCount(1);
  await expect(iv.locator("[data-context-snippet]")).toContainText("Tailscale authenticates");
  await expect(iv.locator("[data-context-snippet]")).not.toContainText("Detail paragraph");
  await expect(iv.locator("[data-custom-answer]")).toHaveCSS("font-size", "16px");

  // Full context reader with sticky back; scroll positions survive.
  await iv.locator("[data-read-context]").click();
  const reader = page.locator('[data-screen="context"].active');
  await expect(reader).toContainText("Detail paragraph 40.");
  await reader.locator("[data-context-reader]").evaluate((el) => (el.scrollTop = 600));
  await expect(reader.locator("[data-back]")).toBeInViewport();
  await reader.locator("[data-back]").click();
  await expect(iv).toBeVisible();
  await iv.locator("[data-read-context]").click();
  await expect
    .poll(() => page.locator('[data-screen="context"].active [data-context-reader]').evaluate((el) => el.scrollTop))
    .toBeGreaterThan(500);
  // Swipe right goes back to the question.
  await drag(page, { x: 30, y: 400 }, 240);
  await expect(page.locator('[data-screen="interview"].active')).toBeVisible();

  // No auto-advance: selecting stays on the question.
  await iv.locator('[data-option="qr"]').click();
  await expect(iv.locator("[data-interview-title]")).toHaveText("Question 1 of 3");
  await iv.locator("[data-iv-next]").click();
  await iv.locator('[data-option="all"]').click();
  await iv.locator("[data-iv-next]").click();
  await expect(iv.locator("[data-iv-next]")).toHaveText("Review answers");
  await iv.locator("[data-custom-answer]").fill("Keep the cookie scoped");

  // Backing out preserves progress locally.
  await iv.locator("[data-back]").click();
  await expect(active(page).locator("[data-answer-interview]")).toHaveText("Resume");
  await active(page).locator("[data-answer-interview]").click();
  await expect(iv.locator("[data-interview-title]")).toHaveText("Question 3 of 3");
  await expect(iv.locator("[data-custom-answer]")).toHaveValue("Keep the cookie scoped");

  await iv.locator("[data-iv-next]").click();
  await expect(iv.locator("[data-interview-title]")).toHaveText("Review answers");
  await expect(iv.locator("[data-review-item]")).toHaveCount(3);
  await iv.locator("[data-iv-submit]").click();
  await expect
    .poll(() => bridge.requests.find((r) => r.type === "respond_interrogative")?.response)
    .toEqual({
      kind: "ask_user_question_answers",
      answers: [
        { question_id: "q1", selected_option_ids: ["qr"], free_text: null },
        { question_id: "q2", selected_option_ids: ["all"], free_text: null },
        { question_id: "q3", free_text: "Keep the cookie scoped" },
      ],
    });
  await expect(page.locator('[data-screen="thread"].active')).toBeVisible();
  await expect(active(page).locator('[data-history-card="interview"]')).toContainText("Submitted 3 answers");
  await expect(page.locator("[data-next-waiting]")).toHaveText("Next waiting · 1 ›");
});

test("interview answered on desktop shows Already answered and keeps the local draft", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, ASK);
  await active(page).locator("[data-answer-interview]").click();
  const iv = page.locator('[data-screen="interview"].active');
  await iv.locator('[data-option="code"]').click();
  // Desktop answers, then a replacement request appears.
  const replacement = { ...ASK_REQ, id: "ask-205" };
  bridge.state.snapshots[ASK].interrogatives = [replacement];
  bridge.push({ type: "session_interrogatives_updated", session_key: ASK, interrogatives: [replacement] });
  await expect(iv.locator("[data-already-answered]")).toBeVisible();
  await expect(iv.locator("[data-interview-title]")).toHaveText("Already answered");
  await expect(iv.locator("[data-local-draft]")).toContainText("6-digit code");
  await expect(iv.locator("[data-iv-submit]")).toHaveCount(0);
  await expect(iv.locator("[data-copy-draft]")).toBeVisible();
  expect(bridge.requests.some((r) => r.type === "respond_interrogative")).toBe(false);
  // The replacement request starts fresh.
  await iv.locator("[data-back]").click();
  await expect(active(page).locator("[data-answer-interview]")).toHaveText("Answer");
  await active(page).locator("[data-answer-interview]").click();
  await expect(page.locator('[data-screen="interview"].active [data-option="code"]')).toHaveAttribute(
    "aria-checked",
    "false",
  );
});

// ─── Composer, queue, steer, controls ───────────────────────────────────────

test("todo bar, queue bar, Stop → Steer and the controls sheet", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, RUN);
  const thread = active(page);
  await expect(thread.locator("[data-todo-bar]")).toContainText("2/5 · Run Playwright mobile tests");
  await thread.locator("[data-todo-bar] button").click();
  await expect(thread.locator("[data-todo-list] .todo-item")).toHaveCount(5);

  await expect(thread.locator("[data-permissive-warning]")).toHaveText("⚠ Permissive mode");
  await expect(thread.locator("[data-stop]")).toBeVisible();
  await expect(thread.locator("[data-steer]")).toHaveCount(0);
  const composer = thread.locator("[data-mobile-composer]");
  await expect(composer).toHaveCSS("font-size", "16px");
  await expect(composer).toHaveAttribute("placeholder", "Queue a follow-up…");
  await composer.fill("Also check reduced motion\nand Safari");
  await thread.locator("[data-send]").click();
  await expect(thread.locator("[data-queue-bar]")).toContainText("Queued (1)");
  await expect(composer).toHaveValue("");
  await expect(thread.locator("[data-steer]")).toBeVisible();
  await expect(thread.locator("[data-stop]")).toHaveCount(0);

  await thread.locator("[data-queue-bar] .queue-head").click();
  await expect(thread.locator("[data-queue-edit]")).toBeVisible();
  await expect(thread.locator("[data-queue-cancel]")).toBeVisible();
  await expect(thread.locator("[data-queue-bar]")).not.toContainText("Submit now");
  await thread.locator("[data-queue-edit]").click();
  await expect(composer).toHaveValue("Also check reduced motion\nand Safari");
  await expect(thread.locator("[data-queue-bar]")).toHaveCount(0);

  await thread.locator("[data-send]").click();
  await expect(thread.locator("[data-steer]")).toBeVisible();
  await thread.locator("[data-steer]").click();
  await expect.poll(() => bridge.requests.find((r) => r.type === "cancel_turn")).toMatchObject({
    session_key: RUN,
    prompt_id: "p-t-run-live",
  });

  await thread.locator("[data-controls-btn]").click();
  const sheet = page.locator('[data-sheet="controls"]');
  await expect(sheet.locator("[data-controls-facets]")).toContainText("execute");
  await expect(sheet.locator("[data-controls-models]")).toContainText("claude-opus-4");
  await sheet.locator('[data-permission-mode="standard"]').click();
  await expect
    .poll(() => bridge.requests.find((r) => r.type === "set_permission_monitor")?.mode)
    .toBe("standard");
});

test("Stop cancels a running turn", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, RUN);
  await active(page).locator("[data-stop]").click();
  await expect.poll(() => bridge.requests.some((r) => r.type === "cancel_turn")).toBe(true);
});

test("reconnecting keeps transcript and drafts but disables mutations", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, PERM);
  const thread = active(page);
  await thread.locator("[data-mobile-composer]").fill("draft while offline");
  bridge.setDown(true);
  bridge.dropAll();
  const banner = thread.locator("[data-reconnect-banner]");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/Reconnecting · last updated (just now|\d+m ago)/);
  await expect(thread.locator("[data-user-bubble]").first()).toBeVisible();
  await expect(thread.locator("[data-review-permission]")).toBeDisabled();
  await expect(thread.locator("[data-send]")).toBeDisabled();
  const composer = thread.locator("[data-mobile-composer]");
  await composer.fill("still drafting");
  await expect(composer).toHaveValue("still drafting");
  const sends = bridge.requests.filter((r) => r.type === "send_prompt").length;

  bridge.setDown(false);
  await banner.locator("[data-reconnect-retry]").click();
  await expect(banner).toHaveCount(0, { timeout: 15_000 });
  await expect(thread.locator("[data-review-permission]")).toBeEnabled();
  await expect(thread.locator("[data-send]")).toBeEnabled();
  // Nothing was replayed.
  expect(bridge.requests.filter((r) => r.type === "send_prompt").length).toBe(sends);
});

test("thread menu archive names the active work and needs two presses", async ({ page }) => {
  const bridge = await openApp(page);
  await openThread(page, RUN);
  await active(page).locator("[data-thread-menu]").click();
  await page.locator("[data-manage-session]").click();
  await page.locator("[data-open-archive]").click();
  const sheet = page.locator('[data-sheet="archive-confirm"]');
  await expect(sheet.locator("[data-archive-risk]")).toContainText("interrupting active turn");
  await sheet.locator("[data-confirm-archive]").click();
  await expect(sheet.locator("[data-confirm-archive]")).toHaveText("Confirm archive");
  expect(bridge.requests.some((r) => r.type === "archive_session")).toBe(false);
  await sheet.locator("[data-confirm-archive]").click();
  await expect.poll(() => bridge.requests.find((r) => r.type === "archive_session")?.session_key).toBe(RUN);
  await expect(page.locator('[data-screen="sessions"].active')).toBeVisible();
});

test("resume restores the thread, sheet, draft and scroll position", async ({ page }) => {
  await openApp(page);
  await openThread(page, RUN);
  const scroller = active(page).locator("[data-transcript]");
  await scroller.evaluate((el) => el.scrollTo({ top: 200 }));
  await active(page).locator("[data-mobile-composer]").fill("half-written thought");
  await active(page).locator("[data-overview-btn]").click();
  await page.locator('[data-overview-tab="jobs"]').click();
  await expect(page.locator('[data-job="j1"]')).toBeVisible();
  await page.waitForTimeout(400);
  await page.reload();
  await expect(page.locator('[data-screen="thread"].active')).toBeVisible();
  await expect(page.locator('[data-sheet="overview"] [data-overview-tab="jobs"]')).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.locator("[data-sheet-close]").click();
  await expect(active(page).locator("[data-mobile-composer]")).toHaveValue("half-written thought");
  await expect
    .poll(() => active(page).locator("[data-transcript]").evaluate((el) => Math.round(el.scrollTop)))
    .toBe(200);
});

test("swipe right from the artifact viewer and interview goes back", async ({ page }) => {
  await openApp(page);
  await openThread(page, ART);
  await active(page).locator("[data-artifact-expand]").click();
  await expect(page.locator('[data-screen="artifact"].active')).toBeVisible();
  // Edge swipe works even over the sandbox frame.
  await drag(page, { x: 5, y: 500 }, 260);
  await expect(page.locator('[data-screen="thread"].active')).toBeVisible();
  await active(page).locator("[data-back]").click();
  await openThread(page, ASK);
  await active(page).locator("[data-answer-interview]").click();
  await expect(page.locator('[data-screen="interview"].active')).toBeVisible();
  await drag(page, { x: 30, y: 300 }, 260);
  await expect(page.locator('[data-screen="thread"].active')).toBeVisible();
});

test("sheets set background inert, trap focus, close on Escape, and restore focus", async ({ page }) => {
  await openApp(page);
  await openThread(page, RUN);
  const viewport = page.locator(".app-viewport");
  const trigger = active(page).locator("[data-controls-btn]");

  await trigger.focus();
  await page.keyboard.press("Enter");

  const sheet = page.locator('[data-sheet="controls"] .sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute("aria-modal", "true");
  await expect(viewport).toHaveAttribute("aria-hidden", "true");
  await expect(viewport).toHaveJSProperty("inert", true);

  // Focus moved inside the sheet.
  await expect
    .poll(() => sheet.evaluate((el) => el.contains(document.activeElement)))
    .toBe(true);

  // Tab and Shift+Tab keep focus strictly inside the sheet.
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    const inside = await sheet.evaluate((el) => el.contains(document.activeElement));
    expect(inside).toBe(true);
  }
  await page.keyboard.press("Shift+Tab");
  expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);

  // Escape dismisses the sheet, clears inert, and restores focus to the trigger.
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-sheet="controls"]')).toHaveCount(0);
  await expect(viewport).not.toHaveAttribute("aria-hidden", "true");
  await expect(viewport).toHaveJSProperty("inert", false);
  await expect
    .poll(() => trigger.evaluate((el) => document.activeElement === el))
    .toBe(true);
});
