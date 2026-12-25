import { test, expect, type Page } from "@playwright/test";

// Minimal 1x1 transparent PNG
const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

interface DeferredRpc {
  req: Record<string, unknown>;
  resolve: (data?: unknown) => void;
  reject: (
    error: string,
    opts?: { code?: string; retryable?: boolean },
  ) => void;
}

function makeTurn(opts: {
  turn_id: string;
  prompt_id?: string | null;
  generation?: number | null;
  state: "in_progress" | "completed_collapsed" | "cancelled";
}) {
  return {
    kind: "turn" as const,
    turn_id: opts.turn_id,
    prompt_id: opts.prompt_id ?? null,
    generation: opts.generation ?? null,
    user_prompt: { text: "Run task" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown:
      opts.state === "completed_collapsed" ? "Done." : null,
    completion:
      opts.state === "in_progress"
        ? { state: "in_progress" as const, started_at_ms: Date.now() - 1200 }
        : opts.state === "cancelled"
          ? { state: "cancelled" as const, duration_ms: 1200, reason: "Cancelled by user" }
          : { state: "completed_collapsed" as const, duration_ms: 1200 },
  };
}

async function setupStopHarness(
  page: Page,
  opts?: {
    initialTurnState?: "in_progress" | "completed_collapsed";
    queue?: Array<{
      id: string;
      preview: string;
      queue_revision: number;
      image_count?: number;
    }>;
    holdTypes?: string[];
    holdStoreKeys?: string[];
    failNext?: Record<string, string>;
    failStoreKeys?: Record<string, string>;
    secondSession?: boolean;
    clientStore?: {
      prompt_drafts?: Record<string, unknown>;
    };
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const heldRpcs: DeferredRpc[] = [];
  const holdSet = new Set(opts?.holdTypes ?? []);
  const holdStoreKeySet = new Set(opts?.holdStoreKeys ?? []);
  const failNext = { ...(opts?.failNext ?? {}) };
  const failStoreKeys = { ...(opts?.failStoreKeys ?? {}) };
  const promptDraftsStore: Record<string, unknown> = {
    ...(opts?.clientStore?.prompt_drafts ?? {}),
  };
  let socket: { send: (data: string) => void } | null = null;

  const sessionKey = "local:stop-1";
  const secondSessionKey = "local:stop-2";
  const sessions = [
    {
      session_key: sessionKey,
      host_id: "local",
      session_id: "stop-1",
      title: "Stop Button Session",
      project_path: "/tmp/polytome",
      project_name: "polytome",
      lifecycle: "live",
      activity:
        opts?.initialTurnState === "in_progress" ? "running" : "idle",
      active_model: "anthropic/claude-4",
      active_facet: "execute",
      updated_at: "2026-12-23T00:00:00Z",
      unread: false,
      pinned: false,
      pending_interrogatives: 0,
    },
    ...(opts?.secondSession
      ? [
          {
            session_key: secondSessionKey,
            host_id: "local",
            session_id: "stop-2",
            title: "Other Session",
            project_path: "/tmp/polytome",
            project_name: "polytome",
            lifecycle: "live",
            activity: "idle",
            active_model: "anthropic/claude-4",
            active_facet: "execute",
            updated_at: "2026-12-22T23:00:00Z",
            unread: false,
            pinned: false,
            pending_interrogatives: 0,
          },
        ]
      : []),
  ];

  const makeSnapshot = (
    turnState: "in_progress" | "completed_collapsed" | "cancelled",
    targetKey = sessionKey,
  ) => ({
    session_key: targetKey,
    daemon_epoch: "epoch-1",
    header: {
      title: targetKey === secondSessionKey ? "Other Session" : "Stop Button Session",
      project_cwd: "/tmp/polytome",
      cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: "anthropic/claude-4",
      reasoning_effort: "medium",
      permission_monitor: "standard",
      current_goal: null,
    },
    transcript:
      targetKey === secondSessionKey
        ? []
        : [
            makeTurn({
              turn_id: "t-1",
              prompt_id: "prompt-42",
              generation: 7,
              state: turnState,
            }),
          ],
    attached: {
      todos: [],
      jobs: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    interrogatives: [],
    queued_inputs: targetKey === secondSessionKey ? [] : (opts?.queue ?? []),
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
      slash_commands: [],
    },
    has_older_history: false,
    oldest_history_token: null,
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      const respondOk = (data: unknown) => {
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      };
      const respondErr = (
        message: string,
        errOpts?: { code?: string; retryable?: boolean },
      ) => {
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: false,
              error: {
                code: errOpts?.code ?? "rpc_error",
                message,
                ...(errOpts?.retryable !== undefined
                  ? { retryable: errOpts.retryable }
                  : {}),
              },
            },
          }),
        );
      };

      if (failNext[req.type]) {
        const msg = failNext[req.type];
        delete failNext[req.type];
        respondErr(msg);
        return;
      }

      if (holdSet.has(req.type)) {
        heldRpcs.push({
          req,
          resolve: (data) => respondOk(data ?? { applied: true }),
          reject: (error, errOpts) => respondErr(error, errOpts),
        });
        return;
      }

      if (req.type === "get_bootstrap") {
        respondOk({
          sessions,
          archived_recent: [],
          slash_commands: [{
            canonical: "/daemon-reload",
            aliases: ["/reload"],
            category: "immediate",
            description: "Reload daemon configuration.",
          }],
          hosts: [],
          client_store: {
            prompt_drafts: { ...promptDraftsStore },
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        });
        return;
      }
      if (
        req.type === "put_client_store_entry" &&
        req.namespace === "prompt_drafts" &&
        typeof req.key === "string"
      ) {
        const storeKey = req.key;
        if (failStoreKeys[storeKey]) {
          respondErr(failStoreKeys[storeKey]);
          return;
        }
        const applyStoreWrite = () => {
          if (req.value === null) {
            delete promptDraftsStore[storeKey];
          } else {
            promptDraftsStore[storeKey] = req.value;
          }
        };
        if (holdStoreKeySet.has(storeKey)) {
          heldRpcs.push({
            req,
            resolve: (data) => {
              applyStoreWrite();
              respondOk(data ?? { applied: true });
            },
            reject: (error) => respondErr(error),
          });
          return;
        }
        applyStoreWrite();
        respondOk({ applied: true });
        return;
      }
      if (req.type === "subscribe_session") {
        respondOk(
          makeSnapshot(
            opts?.initialTurnState ?? "in_progress",
            String(req.session_key ?? sessionKey),
          ),
        );
        return;
      }
      if (req.type === "send_prompt") {
        respondOk({ client_draft_id: req.client_draft_id, disposition: "accepted" });
        return;
      }
      respondOk({ applied: true });
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator("[data-composer]")).toBeVisible();

  const pushTurnState = (
    turnState: "in_progress" | "completed_collapsed" | "cancelled",
  ) => {
    if (!socket) throw new Error("WebSocket not connected");
    socket.send(
      JSON.stringify({
        event: {
          type: "session_snapshot_replaced",
          session_key: sessionKey,
          reason: "resync",
          snapshot: makeSnapshot(turnState),
        },
      }),
    );
  };

  const pushQueueUpdate = (
    queuedInputs: Array<{
      id: string;
      preview: string;
      queue_revision: number;
      image_count?: number;
    }>,
  ) => {
    if (!socket) throw new Error("WebSocket not connected");
    socket.send(
      JSON.stringify({
        event: {
          type: "session_queue_updated",
          session_key: sessionKey,
          queued_inputs: queuedInputs,
        },
      }),
    );
  };

  const pushEvent = (event: Record<string, unknown>) => {
    if (!socket) throw new Error("WebSocket not connected");
    socket.send(JSON.stringify({ event }));
  };

  return {
    rpcCalls,
    heldRpcs,
    holdSet,
    promptDraftsStore,
    failStoreKeys,
    makeSnapshot,
    pushEvent,
    pushTurnState,
    pushQueueUpdate,
    callsOf: (type: string) => rpcCalls.filter((c) => c.type === type),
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

test("Stop button appears while a turn is running with an empty draft, shows compact Stop beside Queue with a draft, and disables empty Send when idle", async ({
  page,
}) => {
  const h = await setupStopHarness(page, {
    initialTurnState: "completed_collapsed",
  });

  const stopBtn = page.locator("[data-composer-stop]");
  const compactStopBtn = page.locator("[data-composer-stop-compact]");
  const sendBtn = page.locator("[data-composer-send]");

  // Idle session with empty draft: Send button is visible and disabled, Stop button is hidden.
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toBeDisabled();
  await expect(sendBtn).toHaveAttribute("aria-label", "Send");
  await expect(stopBtn).toHaveCount(0);

  // Typing text while idle enables Send.
  await setComposerText(page, "Hello");
  await expect(sendBtn).toBeEnabled();
  await setComposerText(page, "");
  await expect(sendBtn).toBeDisabled();

  // Turn starts running with empty draft -> primary Stop replaces Send.
  h.pushTurnState("in_progress");
  await expect(stopBtn).toBeVisible();
  await expect(compactStopBtn).toHaveCount(0);
  await expect(stopBtn).toHaveAttribute("aria-label", "Stop");
  await expect(stopBtn).toHaveAttribute("title", "Stop (Esc)");
  await expect(sendBtn).toHaveCount(0);

  // Whitespace-only draft still shows primary Stop.
  await setComposerText(page, "   \n  ");
  await expect(stopBtn).toBeVisible();
  await expect(compactStopBtn).toHaveCount(0);
  await expect(sendBtn).toHaveCount(0);

  // Non-empty text shows compact Stop beside Queue.
  await setComposerText(page, "Follow-up prompt");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toBeEnabled();
  await expect(sendBtn).toHaveAttribute("aria-label", "Queue");
  await expect(sendBtn).toHaveAttribute("title", "Queue");
  await expect(compactStopBtn).toBeVisible();
  await expect(compactStopBtn).toHaveAttribute("aria-label", "Stop");

  // Clicking compact Stop cancels the active turn while keeping the draft intact.
  await compactStopBtn.click();
  await expect.poll(() => h.callsOf("cancel_turn").length).toBe(1);
  await expect(page.locator("[data-composer]")).toHaveText("Follow-up prompt");

  // Clearing text swaps back to primary Stop.
  await setComposerText(page, "");
  await expect(stopBtn).toBeVisible();
  await expect(compactStopBtn).toHaveCount(0);
  await expect(sendBtn).toHaveCount(0);

  // Attaching an image with empty text shows compact Stop beside Queue.
  const fileInput = page.locator('.compose input[type="file"]');
  await fileInput.setInputFiles({
    name: "screenshot.png",
    mimeType: "image/png",
    buffer: ONE_PX_PNG,
  });
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toBeEnabled();
  await expect(sendBtn).toHaveAttribute("aria-label", "Queue");
  await expect(compactStopBtn).toBeVisible();

  // Removing the image swaps back to primary Stop.
  await page.locator("[data-composer-image-remove]").click();
  await expect(page.locator("[data-composer-image]")).toHaveCount(0);
  await expect(stopBtn).toBeVisible();
  await expect(compactStopBtn).toHaveCount(0);
  await expect(sendBtn).toHaveCount(0);

  // Turn finishes -> returns to disabled Send (empty draft).
  h.pushTurnState("completed_collapsed");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toBeDisabled();
  await expect(sendBtn).toHaveAttribute("aria-label", "Send");
  await expect(stopBtn).toHaveCount(0);
});

test("slash commands and ! shell commands advertise Send instead of Queue during an active turn", async ({
  page,
}) => {
  await setupStopHarness(page, {
    initialTurnState: "in_progress",
  });

  const sendBtn = page.locator("[data-composer-send]");
  const compactStopBtn = page.locator("[data-composer-stop-compact]");

  // Slash command executes immediately -> labeled Send, not Queue.
  await setComposerText(page, "/goal Ship composer polish");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toHaveAttribute("aria-label", "Send");
  await expect(sendBtn).toHaveAttribute("title", "Send");
  await expect(compactStopBtn).toBeVisible();

  // Leading whitespace before slash command also executes immediately -> Send.
  await setComposerText(page, "  /help");
  await expect(sendBtn).toHaveAttribute("aria-label", "Send");
  await expect(sendBtn).toHaveAttribute("title", "Send");

  // Shell command (!) executes immediately -> labeled Send, not Queue.
  await setComposerText(page, "!git status");
  await expect(sendBtn).toHaveAttribute("aria-label", "Send");
  await expect(sendBtn).toHaveAttribute("title", "Send");

  // Normal prompt during active turn -> labeled Queue.
  await setComposerText(page, "Please check the tests next");
  await expect(sendBtn).toHaveAttribute("aria-label", "Queue");
  await expect(sendBtn).toHaveAttribute("title", "Queue");
});

test("queued_inputs render as a single unified block in .queued-tray above .compose with Queued label and combined image-count badge", async ({
  page,
}) => {
  await setupStopHarness(page, {
    initialTurnState: "in_progress",
    queue: [
      { id: "q1", preview: "First queued prompt", queue_revision: 5, image_count: 1 },
      { id: "q2", preview: "Second with images", queue_revision: 6, image_count: 2 },
    ],
  });

  const tray = page.locator("[data-queued-tray]");
  const compose = page.locator(".compose");
  await expect(tray).toBeVisible();
  await expect(tray).toContainText("Queued");

  // Framed above .compose (not inside .compose).
  const insideCompose = await tray.evaluate((el) => !!el.closest(".compose"));
  expect(insideCompose).toBe(false);
  const trayBox = (await tray.boundingBox())!;
  const composeBox = (await compose.boundingBox())!;
  expect(trayBox.y + trayBox.height).toBeLessThanOrEqual(composeBox.y + 2);

  // Single combined newline-separated block with no per-item rows.
  await expect(tray.locator("[data-queued-row]")).toHaveCount(0);
  await expect(tray.locator("[data-queued-prompt]")).toHaveText(
    "First queued prompt\nSecond with images",
  );

  // Combined image-count badge reflects all queued entries.
  const badges = tray.locator("[data-queued-image-badge]");
  await expect(badges).toHaveCount(1);
  await expect(badges.first()).toHaveText("3 images");

  // Queued tray shows Edit and Cancel only (no separate Submit now button).
  await expect(tray.locator("[data-submit-queued]")).toHaveCount(0);
  await expect(tray).not.toContainText("Submit now");
  await expect(tray.locator("[data-recall-queued]")).toBeEnabled();
  await expect(tray.locator("[data-recall-queued]")).toContainText("Edit");
  await expect(tray.locator("[data-withdraw-queued]")).toBeEnabled();
  await expect(tray.locator("[data-withdraw-queued]")).toContainText("Cancel");
});

test("running turn transforms Stop into Steer pill when queued and empty, and compact Steer beside Send when typing", async ({
  page,
}) => {
  const { heldRpcs } = await setupStopHarness(page, {
    initialTurnState: "in_progress",
    queue: [{ id: "q1", preview: "Steer target", queue_revision: 1 }],
    holdTypes: ["cancel_turn"],
  });

  const tray = page.locator("[data-queued-tray]");
  const steerPill = page.locator("[data-composer-steer]:not([data-composer-steer-compact])");
  const steerCompact = page.locator("[data-composer-steer-compact]");
  const stopBtn = page.locator("[data-composer-stop]");
  const sendBtn = page.locator("[data-composer-send]");

  // Empty draft + queued prompt -> Steer pill replaces Stop and Send; tray has Edit/Cancel only.
  await expect(tray.locator("[data-submit-queued]")).toHaveCount(0);
  await expect(stopBtn).toHaveCount(0);
  await expect(sendBtn).toHaveCount(0);
  await expect(steerCompact).toHaveCount(0);
  await expect(steerPill).toBeVisible();
  await expect(steerPill).toHaveText("Steer");
  await expect(steerPill).toBeEnabled();

  // Typing a draft while queued -> compact circular Steer icon sits beside Send/Queue.
  await setComposerText(page, "Also check reduced-motion");
  await expect(steerPill).toHaveCount(0);
  await expect(stopBtn).toHaveCount(0);
  await expect(steerCompact).toBeVisible();
  await expect(steerCompact).toBeEnabled();
  await expect(steerCompact).toHaveAttribute("aria-label", "Steer");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toHaveAttribute("aria-label", "Queue");

  // Clearing draft returns to the Steer pill, and clicking it interrupts the running turn.
  await setComposerText(page, "");
  await expect(steerPill).toBeVisible();
  await expect(steerCompact).toHaveCount(0);
  await steerPill.click();
  await expect(steerPill).toBeDisabled();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    type: "cancel_turn",
    generation: 7,
    prompt_id: "prompt-42",
  });
  heldRpcs[0].resolve({ applied: true });
  await expect(steerPill).toBeEnabled();
});

test("clicking Stop cancels the running turn, disables while in-flight, surfaces errors, and allows retry", async ({
  page,
}) => {
  const h = await setupStopHarness(page, {
    initialTurnState: "in_progress",
    holdTypes: ["cancel_turn"],
  });

  const stopBtn = page.locator("[data-composer-stop]");
  const sendBtn = page.locator("[data-composer-send]");
  await expect(stopBtn).toBeVisible();

  // Clicking Stop sends cancel_turn and disables the button while in flight.
  await stopBtn.click();
  await expect(stopBtn).toBeDisabled();
  expect(h.callsOf("cancel_turn")).toEqual([
    {
      type: "cancel_turn",
      session_key: "local:stop-1",
      generation: 7,
      prompt_id: "prompt-42",
    },
  ]);

  // Simulate RPC failure: error notice appears and Stop re-enables for retry.
  h.heldRpcs.shift()!.reject("daemon busy");
  await expect(page.locator(".compose .notice")).toContainText("daemon busy");
  await expect(stopBtn).toBeEnabled();

  // Retry click sends a second cancel_turn, then turn transitions to cancelled.
  await stopBtn.click();
  await expect(stopBtn).toBeDisabled();
  expect(h.callsOf("cancel_turn")).toHaveLength(2);
  h.heldRpcs.shift()!.resolve({ applied: true });
  h.pushTurnState("cancelled");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toHaveAttribute("aria-label", "Send");
  await expect(stopBtn).toHaveCount(0);
});

test("Escape cancellation still cancels the active turn with empty or non-empty draft", async ({
  page,
}) => {
  const h = await setupStopHarness(page, {
    initialTurnState: "in_progress",
  });

  const stopBtn = page.locator("[data-composer-stop]");
  const sendBtn = page.locator("[data-composer-send]");
  await expect(stopBtn).toBeVisible();

  // Escape with empty draft cancels active turn.
  await page.keyboard.press("Escape");
  await expect
    .poll(() => h.callsOf("cancel_turn").length)
    .toBe(1);
  expect(h.callsOf("cancel_turn")[0]).toEqual({
    type: "cancel_turn",
    session_key: "local:stop-1",
    generation: 7,
    prompt_id: "prompt-42",
  });

  // Escape with non-empty draft (when Queue button is shown) also cancels active turn.
  await setComposerText(page, "Queued thought");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toHaveAttribute("aria-label", "Queue");
  await page.keyboard.press("Escape");
  await expect
    .poll(() => h.callsOf("cancel_turn").length)
    .toBe(2);
});

const queued = { id: "q2", preview: "Follow up…", queue_revision: 8 };
const removed = {
  id: queued.id,
  content: "Follow up with the complete prompt",
  images: [
    { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
  ],
};

test("Cancel withdraws all queued entries newest-to-oldest without touching composer draft", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [
      { id: "q1", preview: "First", queue_revision: 8 },
      queued,
    ],
    holdTypes: ["dequeue_newest_prompt"],
  });
  const tray = page.locator("[data-queued-tray]");
  await expect(tray.locator("[data-queued-row]")).toHaveCount(0);
  await expect(tray.locator("[data-queued-prompt]")).toHaveText(
    "First\nFollow up…",
  );
  await expect(page.locator('.prompt-queue [draggable="true"]')).toHaveCount(0);
  await setComposerText(page, "Keep this");
  await tray.getByLabel("Cancel queued prompt").click();

  // First withdraws newest (q2 at rev 8), then oldest (q1 at rev 9).
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    expected_item_id: "q2",
    expected_queue_revision: 8,
    session_key: "local:stop-1",
  });
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });

  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req).toMatchObject({
    expected_item_id: "q1",
    expected_queue_revision: 9,
    session_key: "local:stop-1",
  });
  heldRpcs[1].resolve({
    applied: true,
    dequeued_item: { id: "q1", content: "First full", images: [] },
  });

  await expect(tray.getByLabel("Cancel queued prompt")).toBeEnabled();
  await expect(page.locator("[data-composer]")).toHaveText("Keep this");
  expect(callsOf("send_prompt")).toHaveLength(0);
  expect(callsOf("cancel_turn")).toHaveLength(0);
});

test("ArrowUp recalls the entire multi-entry queued block as one newline-separated prompt", async ({
  page,
}) => {
  const { heldRpcs } = await setupStopHarness(page, {
    queue: [
      { id: "q1", preview: "First queued", queue_revision: 8 },
      queued,
    ],
    holdTypes: ["dequeue_newest_prompt"],
  });
  const composer = page.locator("[data-composer]");
  await composer.click();
  await page.keyboard.press("ArrowUp");

  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    expected_item_id: "q2",
    expected_queue_revision: 8,
  });
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });

  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req).toMatchObject({
    expected_item_id: "q1",
    expected_queue_revision: 9,
  });
  heldRpcs[1].resolve({
    applied: true,
    dequeued_item: { id: "q1", content: "First full prompt", images: [] },
  });

  await expect(composer).toHaveText(
    "First full prompt\n" + removed.content,
  );
  await expect(page.getByTitle("Remove image")).toBeVisible();
});

test("edit restores a foreign queued prompt and stashes the draft", async ({
  page,
}) => {
  const { heldRpcs } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
  });
  await setComposerText(page, "Keep this");
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect(page.locator("[data-composer]")).toHaveText(removed.content);
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();
  await expect(page.getByTitle("Remove image")).toBeVisible();
});

test("Steer interrupts the running turn directly for multi-entry queues without touching composer draft", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [
      { id: "q1", preview: "First queued", queue_revision: 8 },
      queued,
    ],
    holdTypes: ["cancel_turn"],
  });
  await setComposerText(page, "Keep this");
  await page.locator("[data-composer-steer-compact]").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    type: "cancel_turn",
    generation: 7,
    prompt_id: "prompt-42",
  });
  expect(callsOf("dequeue_newest_prompt")).toHaveLength(0);
  expect(callsOf("send_prompt")).toHaveLength(0);
  heldRpcs[0].resolve({ applied: true });
  await expect(page.locator("[data-composer]")).toHaveText("Keep this");
});

test("failed Steer surfaces error and keeps queued prompt intact", async ({
  page,
}) => {
  const { callsOf } = await setupStopHarness(page, {
    queue: [queued],
    failNext: { cancel_turn: "Turn changed" },
  });
  await page.locator("[data-composer-steer]").click();
  await expect(page.locator(".compose .notice")).toContainText("Turn changed");
  await expect(page.locator("[data-queued-tray]")).toBeVisible();
  expect(callsOf("dequeue_newest_prompt")).toHaveLength(0);
  expect(callsOf("send_prompt")).toHaveLength(0);
});

test("partial failure mid-recall restores already-withdrawn entries without losing them", async ({
  page,
}) => {
  const { heldRpcs } = await setupStopHarness(page, {
    queue: [
      { id: "q1", preview: "First queued", queue_revision: 8 },
      queued,
    ],
    holdTypes: ["dequeue_newest_prompt"],
  });
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  heldRpcs[1].reject("queue_revision_conflict");

  await expect(page.locator("[data-composer]")).toHaveText(removed.content);
  await expect(page.locator(".compose .notice")).toContainText(
    "queue_revision_conflict",
  );
  await expect(page.getByTitle("Remove image")).toBeVisible();
});

test("queue recovery reads live mounted editor when localStorage persistence fails (quota exceeded)", async ({
  page,
}) => {
  const { heldRpcs } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
  });

  // Simulate QuotaExceededError whenever persisting draft payloads to localStorage.
  await page.evaluate(() => {
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (this === window.localStorage && key.startsWith("pt:draft:")) {
        throw new DOMException("QuotaExceededError", "QuotaExceededError");
      }
      return origSetItem.call(this, key, value);
    };
  });

  // Type a newer draft that fails to persist to localStorage (only exists in the live mounted editor).
  await setComposerText(page, "Unsaved live editor draft");
  await expect(page.locator("[data-composer]")).toHaveText("Unsaved live editor draft");

  // Confirm localStorage does NOT have the newer draft.
  const storedRaw = await page.evaluate(() =>
    window.localStorage.getItem("pt:draft:local:stop-1"),
  );
  expect(storedRaw ?? "").not.toContain("Unsaved live editor draft");

  // Withdraw queued prompt via Edit queued prompt.
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });

  // Editor shows the withdrawn prompt, and the live unsaved draft is preserved in recall stash.
  await expect(page.locator("[data-composer]")).toHaveText(removed.content);
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();

  // Restoring the stashed draft recovers the newer draft that never reached localStorage.
  await page.locator("[data-restore-stashed-draft]").click();
  await expect(page.locator("[data-composer]")).toHaveText("Unsaved live editor draft");
});

test("Escape inside right sidebar, left sidebar, CodeMirror contenteditable, diff-comment-form, rewind-confirm, or reload-status popover never aborts a running turn", async ({
  page,
}) => {
  const { callsOf } = await setupStopHarness(page, {
    initialTurnState: "in_progress",
  });
  await expect(page.locator("[data-composer]")).toBeVisible();

  // 1. Left sidebar focus
  const sidebarBtn = page.locator("aside.sidebar button").first();
  await expect(sidebarBtn).toBeVisible();
  await sidebarBtn.focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(80);
  expect(callsOf("cancel_turn")).toHaveLength(0);

  // 2. Synthetic guarded surfaces (right sidebar, non-composer contenteditable / CodeMirror,
  //    diff-comment-form, rewind-confirm, reload-status popover)
  const guardCases = [
    { attr: "data-right-sidebar", cls: "", ce: false },
    { attr: "", cls: "cm-content", ce: true },
    { attr: "", cls: "diff-comment-form", ce: false },
    { attr: "data-rewind-confirm", cls: "", ce: false },
    { attr: "data-reload-status-popover", cls: "", ce: false },
  ];

  for (const gc of guardCases) {
    await page.evaluate(({ attr, cls, ce }) => {
      const container = document.createElement("div");
      container.id = "pt-escape-guard-test";
      if (attr) container.setAttribute(attr, "");
      if (cls) container.className = cls;
      if (ce) {
        container.setAttribute("contenteditable", "true");
        container.tabIndex = 0;
        document.body.appendChild(container);
        container.focus();
      } else {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Guard Target";
        container.appendChild(btn);
        document.body.appendChild(container);
        btn.focus();
      }
    }, gc);

    await page.keyboard.press("Escape");
    await page.waitForTimeout(50);
    expect(callsOf("cancel_turn")).toHaveLength(0);

    await page.evaluate(() => {
      document.getElementById("pt-escape-guard-test")?.remove();
    });
  }

  // 3. Sanity check: Escape in the composer itself DOES cancel the running turn.
  await page.locator("[data-composer]").focus();
  await page.keyboard.press("Escape");
  await expect.poll(() => callsOf("cancel_turn").length).toBe(1);
});

test("Enter during a delayed cancellation is blocked from appending an existing draft into the draining queue", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["cancel_turn"],
  });

  await setComposerText(page, "Do not send during cancellation");
  const sendBtn = page.locator("[data-composer-send]");
  await expect(sendBtn).toBeEnabled();

  // Trigger Steer -> cancel_turn is held in flight (cancelling() === true).
  await page.locator("[data-composer-steer-compact]").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({ type: "cancel_turn" });

  // Send/Queue button is disabled and pressing Enter in the composer must NOT send.
  await expect(sendBtn).toBeDisabled();
  await page.locator("[data-composer]").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(80);
  expect(callsOf("send_prompt")).toHaveLength(0);
  await expect(page.locator("[data-composer]")).toHaveText(
    "Do not send during cancellation",
  );

  // Once cancellation resolves, submission is unblocked again.
  heldRpcs[0].resolve({ applied: true });
  await expect(sendBtn).toBeEnabled();
  await page.locator("[data-composer]").focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => callsOf("send_prompt").length).toBe(1);
});

test("multi-item recall persists incremental recovery before deleting cached queued entries and recovers on reload mid-recall", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [{ media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") }],
  };
  const cachedQ1Payload = {
    parts: ["Full rich Q1 prompt"],
    images: [],
  };

  const { heldRpcs, rpcCalls, promptDraftsStore } = await setupStopHarness(
    page,
    {
      queue: [
        { id: "q1", preview: "First queued", queue_revision: 8 },
        queued,
      ],
      holdTypes: ["dequeue_newest_prompt"],
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q1: { payload: cachedQ1Payload, seen_in_queue: true, saved_at_ms: 1 },
            q2: { payload: cachedQ2Payload, seen_in_queue: true, saved_at_ms: 2 },
          },
        },
      },
    },
  );

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({ expected_item_id: "q2" });

  // Resolve q2 dequeue; q1 dequeue is now held in flight.
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req).toMatchObject({ expected_item_id: "q1" });

  // Verify incremental recovery payload was written BEFORE q2 was removed from __queued__.
  const storeWrites = rpcCalls.filter(
    (c) =>
      c.type === "put_client_store_entry" && c.namespace === "prompt_drafts",
  );
  const recoveryIdx = storeWrites.findIndex(
    (c) =>
      c.key === "__recall_recovery__:local:stop-1" && c.value !== null,
  );
  const queuedRemovalIdx = storeWrites.findIndex(
    (c) => c.key === "__queued__:local:stop-1",
  );
  expect(recoveryIdx).toBeGreaterThanOrEqual(0);
  expect(queuedRemovalIdx).toBeGreaterThan(recoveryIdx);
  expect(promptDraftsStore["__recall_recovery__:local:stop-1"]).toEqual(
    cachedQ2Payload,
  );

  // Simulate reloading the page mid-recall before q1 finishes!
  await page.reload();
  await expect(page.locator("[data-composer]")).toBeVisible();

  // The already-withdrawn q2 prompt and its image are recovered into the composer,
  // persisted as the session draft, and the temporary recovery key is cleared.
  await expect(page.locator("[data-composer]")).toHaveText(
    "Full rich Q2 prompt",
  );
  await expect(page.getByTitle("Remove image")).toBeVisible();
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toBeUndefined();
  expect(promptDraftsStore["local:stop-1"]).toMatchObject({
    parts: ["Full rich Q2 prompt"],
  });
});

test("early QueueItemRemoved before dequeue response and during delayed recovery write does not prune cached queued payload", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };
  const cachedQ1Payload = {
    parts: ["Full rich Q1 prompt"],
    images: [],
  };
  const q1 = { id: "q1", preview: "First queued", queue_revision: 8 };

  const { heldRpcs, rpcCalls, promptDraftsStore, pushQueueUpdate } =
    await setupStopHarness(page, {
      queue: [q1, queued],
      holdTypes: ["dequeue_newest_prompt"],
      holdStoreKeys: ["__recall_recovery__:local:stop-1"],
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q1: { payload: cachedQ1Payload, seen_in_queue: true, saved_at_ms: 1 },
            q2: { payload: cachedQ2Payload, seen_in_queue: true, saved_at_ms: 2 },
          },
        },
      },
    });

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    type: "dequeue_newest_prompt",
    expected_item_id: "q2",
  });

  // QueueItemRemoved arrives BEFORE dequeue_newest_prompt resolves!
  pushQueueUpdate([q1]);
  await expect(page.locator("[data-queued-tray]")).not.toContainText(
    queued.preview,
  );
  await page.waitForTimeout(80);

  // Reactive pruning must NOT have deleted q2 from the durable queued payload cache.
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);

  // Resolve q2 dequeue; saveRecallRecoveryPayload is now held in flight.
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req).toMatchObject({
    type: "put_client_store_entry",
    key: "__recall_recovery__:local:stop-1",
  });

  // Even if another queue update arrives while recovery write is pending, q2 stays intact.
  pushQueueUpdate([q1]);
  await page.waitForTimeout(80);
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);

  // Once the recovery write is durably acknowledged, q2 is removed from __queued__
  // and recall proceeds to q1.
  heldRpcs[1].resolve({ applied: true });
  await expect
    .poll(
      () =>
        (
          promptDraftsStore["__queued__:local:stop-1"] as
            | Record<string, unknown>
            | undefined
        )?.q2,
    )
    .toBeUndefined();
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q1,
  ).toBeDefined();
  await expect.poll(() => heldRpcs.length).toBe(3);
  expect(heldRpcs[2].req).toMatchObject({
    type: "dequeue_newest_prompt",
    expected_item_id: "q1",
  });
});

test("failed recovery and draft writes keep cached queued payload protected until retry succeeds and prunes it", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };

  const {
    heldRpcs,
    rpcCalls,
    promptDraftsStore,
    failStoreKeys,
    pushQueueUpdate,
  } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
    failStoreKeys: {
      "__recall_recovery__:local:stop-1": "recovery write failed",
      "local:stop-1": "draft write failed",
    },
    clientStore: {
      prompt_drafts: {
        "__queued__:local:stop-1": {
          q2: { payload: cachedQ2Payload, seen_in_queue: true, saved_at_ms: 2 },
        },
      },
    },
  });

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);

  // QueueItemRemoved arrives before dequeue response.
  pushQueueUpdate([]);
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);

  // Resolve dequeue; both recovery write and draft write will fail.
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect(page.locator("[data-composer]")).toHaveText(
    "Full rich Q2 prompt",
  );
  await expect(page.locator("[data-draft-save-error]")).toBeVisible();

  // Push another empty queue update after recall finishes with failed persistence.
  pushQueueUpdate([]);
  await page.waitForTimeout(80);

  // Because neither recovery nor draft persistence succeeded, q2 must remain intact
  // in __queued__:local:stop-1 instead of being pruned.
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);

  // Once storage recovers and the user retries saving the draft, protection is
  // released and the cached queued payload + recovery entry are cleaned up.
  delete failStoreKeys["local:stop-1"];
  delete failStoreKeys["__recall_recovery__:local:stop-1"];
  await page.locator("[data-retry-draft-save]").click();

  await expect(page.locator("[data-draft-save-error]")).toHaveCount(0);
  await expect
    .poll(() => promptDraftsStore["__queued__:local:stop-1"])
    .toBeUndefined();
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toBeUndefined();
  expect(promptDraftsStore["local:stop-1"]).toMatchObject({
    parts: ["Full rich Q2 prompt"],
  });

  // Subsequent queue updates remain clean with no leaked payload.
  pushQueueUpdate([]);
  await page.waitForTimeout(60);
  expect(promptDraftsStore["__queued__:local:stop-1"]).toBeUndefined();
});

test("early QueueItemRemoved followed by ambiguous RPC timeout retains cached queued payload instead of pruning", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };

  const { heldRpcs, rpcCalls, promptDraftsStore, pushQueueUpdate } =
    await setupStopHarness(page, {
      queue: [queued],
      holdTypes: ["dequeue_newest_prompt"],
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q2: {
              payload: cachedQ2Payload,
              seen_in_queue: true,
              saved_at_ms: 2,
            },
          },
        },
      },
    });

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);

  // QueueItemRemoved arrives before dequeue_newest_prompt settles.
  pushQueueUpdate([]);
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);

  // Dequeue acknowledgement is lost (timeout / ambiguous failure).
  heldRpcs[0].reject("Request timed out", { code: "timeout", retryable: true });
  await expect(page.locator(".notice")).toContainText(
    "Could not withdraw queued prompt.",
  );

  // Subsequent empty queue updates must NOT prune q2's cached payload.
  pushQueueUpdate([]);
  await page.waitForTimeout(80);
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);
});

test("confirmed dequeue rejection while item remains queued releases protection so later completion prunes it", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [],
  };

  const { heldRpcs, promptDraftsStore, pushQueueUpdate } =
    await setupStopHarness(page, {
      queue: [queued],
      holdTypes: ["dequeue_newest_prompt"],
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q2: {
              payload: cachedQ2Payload,
              seen_in_queue: true,
              saved_at_ms: 2,
            },
          },
        },
      },
    });

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);

  // Confirmed non-ambiguous rejection while q2 is still in queued_inputs.
  heldRpcs[0].reject("Stale queue revision", {
    code: "queue_revision_mismatch",
    retryable: false,
  });
  await expect(page.locator(".notice")).toContainText(
    "Could not withdraw queued prompt.",
  );

  // When q2 later leaves the queue normally, reactive pruning cleans it up.
  pushQueueUpdate([]);
  await expect
    .poll(() => promptDraftsStore["__queued__:local:stop-1"])
    .toBeUndefined();
});

test("in-flight recall persists session lock and protection across session switch unmount and remount", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };

  const { heldRpcs, rpcCalls, promptDraftsStore, pushQueueUpdate } =
    await setupStopHarness(page, {
      secondSession: true,
      queue: [queued],
      holdTypes: ["dequeue_newest_prompt"],
      holdStoreKeys: ["__recall_recovery__:local:stop-1"],
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q2: {
              payload: cachedQ2Payload,
              seen_in_queue: true,
              saved_at_ms: 2,
            },
          },
        },
      },
    });

  // Start recall in Stop Button Session.
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    type: "dequeue_newest_prompt",
    expected_item_id: "q2",
  });

  // Switch away to Other Session (unmounts Composer) and switch back (remounts Composer).
  await page.getByText("Other Session").click();
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);
  await page.getByText("Stop Button Session").click();
  await expect(page.locator("[data-queued-tray]")).toBeVisible();

  // The remounted Composer must still reflect the in-flight session recall lock,
  // preventing a second overlapping dequeue_newest_prompt.
  await expect(page.getByLabel("Edit queued prompt")).toBeDisabled();
  expect(
    rpcCalls.filter((c) => c.type === "dequeue_newest_prompt"),
  ).toHaveLength(1);

  // Early QueueItemRemoved arrives and dequeue resolves while recovery write is held.
  pushQueueUpdate([]);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req).toMatchObject({
    type: "put_client_store_entry",
    key: "__recall_recovery__:local:stop-1",
  });

  // Cached payload stays protected while recovery write is still pending.
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();

  // Completing the recovery write restores the prompt into the remounted Composer
  // and cleans up __queued__:local:stop-1.
  heldRpcs[1].resolve({ applied: true });
  await expect(page.locator("[data-composer]")).toHaveText(
    "Full rich Q2 prompt",
  );
  await expect(page.getByTitle("Remove image")).toBeVisible();
  await expect
    .poll(() => promptDraftsStore["__queued__:local:stop-1"])
    .toBeUndefined();
});

test("later recall recovery write does not discard earlier recall's pending cached payload", async ({
  page,
}) => {
  const cachedQ1Payload = {
    parts: ["Recall A prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };
  const cachedQ2Payload = {
    parts: ["Recall B prompt"],
    images: [],
  };

  const {
    heldRpcs,
    promptDraftsStore,
    failStoreKeys,
    pushQueueUpdate,
  } = await setupStopHarness(page, {
    queue: [{ id: "q1", preview: "Recall A prompt", queue_revision: 3 }],
    holdTypes: ["dequeue_newest_prompt"],
    failStoreKeys: {
      "__recall_recovery__:local:stop-1": "recovery disk full",
      "local:stop-1": "draft disk full",
    },
    clientStore: {
      prompt_drafts: {
        "__queued__:local:stop-1": {
          q1: { payload: cachedQ1Payload, seen_in_queue: true, saved_at_ms: 1 },
          q2: {
            payload: cachedQ2Payload,
            seen_in_queue: false,
            saved_at_ms: Date.now(),
          },
        },
      },
    },
  });

  // Recall A fails both recovery and draft persistence; q1 remains pending & protected.
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  pushQueueUpdate([]);
  heldRpcs[0].resolve({
    applied: true,
    dequeued_item: { id: "q1", content: "Recall A prompt", images: [] },
  });
  await expect(page.locator("[data-composer]")).toHaveText("Recall A prompt");
  await expect(page.locator("[data-draft-save-error]")).toBeVisible();
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q1,
  ).toBeDefined();

  // Now Recall B queues q2 (confirming q2 is cached and seen before Recall B starts),
  // then withdraws q2 and succeeds in persisting its recovery payload while draft
  // persistence still fails.
  delete failStoreKeys["__recall_recovery__:local:stop-1"];
  pushQueueUpdate([{ id: "q2", preview: "Recall B prompt", queue_revision: 4 }]);
  await expect(page.locator("[data-queued-tray]")).toBeVisible();
  await expect
    .poll(
      () =>
        (
          promptDraftsStore["__queued__:local:stop-1"] as
            | Record<string, { seen_in_queue?: boolean }>
            | undefined
        )?.q2?.seen_in_queue,
    )
    .toBe(true);

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(2);
  pushQueueUpdate([]);
  heldRpcs[1].resolve({
    applied: true,
    dequeued_item: { id: "q2", content: "Recall B prompt", images: [] },
  });

  // Explicitly await persistence of Recall B's recovery payload and deletion of q2.
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toBeDefined();
  await expect
    .poll(
      () =>
        (
          promptDraftsStore["__queued__:local:stop-1"] as
            | Record<string, unknown>
            | undefined
        )?.q2,
    )
    .toBeUndefined();

  // Recall A's cached payload q1 MUST still be preserved on disk because Recall A's
  // recovery write failed and its queued payload cleanup is keyed to Recall A's op.
  pushQueueUpdate([]);
  await page.waitForTimeout(80);
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q1,
  ).toBeDefined();
});

test("sequential recalls with broken draft persistence preserve both payloads in recovery record and across restart", async ({
  page,
}) => {
  const cachedQ1Payload = {
    parts: ["Recall A prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };
  const cachedQ2Payload = {
    parts: ["Recall B prompt"],
    images: [],
  };

  const { heldRpcs, promptDraftsStore, pushQueueUpdate } =
    await setupStopHarness(page, {
      queue: [{ id: "q1", preview: "Recall A prompt", queue_revision: 3 }],
      holdTypes: ["dequeue_newest_prompt"],
      failStoreKeys: {
        "local:stop-1": "draft disk full",
      },
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q1: { payload: cachedQ1Payload, seen_in_queue: true, saved_at_ms: 1 },
            q2: {
              payload: cachedQ2Payload,
              seen_in_queue: false,
              saved_at_ms: Date.now(),
            },
          },
        },
      },
    });

  // Recall A succeeds in persisting recovery (deleting q1 from __queued__), while draft fails.
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  pushQueueUpdate([]);
  heldRpcs[0].resolve({
    applied: true,
    dequeued_item: { id: "q1", content: "Recall A prompt", images: [] },
  });
  await expect(page.locator("[data-composer]")).toHaveText("Recall A prompt");
  await expect(page.locator("[data-draft-save-error]")).toBeVisible();
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toEqual(cachedQ1Payload);
  await expect
    .poll(
      () =>
        (
          promptDraftsStore["__queued__:local:stop-1"] as
            | Record<string, unknown>
            | undefined
        )?.q1,
    )
    .toBeUndefined();

  // Recall B runs while draft persistence is STILL broken.
  pushQueueUpdate([{ id: "q2", preview: "Recall B prompt", queue_revision: 4 }]);
  await expect(page.locator("[data-queued-tray]")).toBeVisible();
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(2);
  pushQueueUpdate([]);
  heldRpcs[1].resolve({
    applied: true,
    dequeued_item: { id: "q2", content: "Recall B prompt", images: [] },
  });

  // Recovery record on disk MUST preserve BOTH Recall A (with image) and Recall B.
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toEqual({
      parts: ["Recall A prompt", "\n", "Recall B prompt"],
      images: cachedQ1Payload.images,
    });
  expect(promptDraftsStore["local:stop-1"]).toBeUndefined();

  // Simulated restart with the persisted store recovers BOTH Recall A and Recall B.
  const persistedOnDisk = JSON.parse(JSON.stringify(promptDraftsStore)) as Record<
    string,
    unknown
  >;
  await setupStopHarness(page, {
    queue: [],
    clientStore: {
      prompt_drafts: persistedOnDisk,
    },
  });
  await expect(page.locator("[data-composer]")).toContainText("Recall A prompt");
  await expect(page.locator("[data-composer]")).toContainText("Recall B prompt");
  await expect(page.getByTitle("Remove image")).toBeVisible();
});

test("recovery-first persistence clears stale recovery record once draft retry succeeds", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [],
  };

  const {
    heldRpcs,
    promptDraftsStore,
    failStoreKeys,
    pushQueueUpdate,
  } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
    failStoreKeys: {
      "local:stop-1": "draft write failed",
    },
    clientStore: {
      prompt_drafts: {
        "__queued__:local:stop-1": {
          q2: { payload: cachedQ2Payload, seen_in_queue: true, saved_at_ms: 2 },
        },
      },
    },
  });

  // Dequeue succeeds: recovery write succeeds immediately, draft write fails.
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  pushQueueUpdate([]);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });

  await expect(page.locator("[data-composer]")).toHaveText(
    "Full rich Q2 prompt",
  );
  await expect(page.locator("[data-draft-save-error]")).toBeVisible();
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toBeDefined();
  await expect
    .poll(() => promptDraftsStore["__queued__:local:stop-1"])
    .toBeUndefined();

  // Once draft storage recovers and retry succeeds, the recovery record MUST be cleared.
  delete failStoreKeys["local:stop-1"];
  await page.locator("[data-retry-draft-save]").click();

  await expect(page.locator("[data-draft-save-error]")).toHaveCount(0);
  await expect
    .poll(() => promptDraftsStore["__recall_recovery__:local:stop-1"])
    .toBeUndefined();
  expect(promptDraftsStore["local:stop-1"]).toMatchObject({
    parts: ["Full rich Q2 prompt"],
  });
});

test("unconfirmed dequeue response while item is still in queue retains cached payload after QueueItemRemoved", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };

  const { heldRpcs, rpcCalls, promptDraftsStore, pushQueueUpdate } =
    await setupStopHarness(page, {
      queue: [queued],
      holdTypes: ["dequeue_newest_prompt"],
      clientStore: {
        prompt_drafts: {
          "__queued__:local:stop-1": {
            q2: {
              payload: cachedQ2Payload,
              seen_in_queue: true,
              saved_at_ms: 2,
            },
          },
        },
      },
    });

  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);

  // Dequeue RPC succeeds with dequeued_item: null while q2 is STILL visible in queue.
  heldRpcs[0].resolve({ applied: true, dequeued_item: null });
  await expect(page.locator(".notice")).toContainText(
    "Withdrawal unconfirmed. Check the queue.",
  );

  // QueueItemRemoved arrives afterward; q2's cached payload MUST remain protected.
  pushQueueUpdate([]);
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);
  await page.waitForTimeout(80);

  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);
});

test("stale snapshot replay with buffered QueueItemRemoved does not prematurely release ambiguous protection", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };

  const {
    heldRpcs,
    holdSet,
    rpcCalls,
    promptDraftsStore,
    makeSnapshot,
    pushEvent,
    pushQueueUpdate,
  } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
    clientStore: {
      prompt_drafts: {
        "__queued__:local:stop-1": {
          q2: {
            payload: cachedQ2Payload,
            seen_in_queue: true,
            saved_at_ms: 2,
          },
        },
      },
    },
  });

  // Trigger an in-flight subscribe_session BEFORE dequeue becomes ambiguous.
  holdSet.add("subscribe_session");
  pushEvent({ type: "bridge_lagged", dropped: 1 });
  await expect
    .poll(() => heldRpcs.some((r) => r.req.type === "subscribe_session"))
    .toBe(true);
  const subRpc = heldRpcs.find((r) => r.req.type === "subscribe_session")!;

  // Start dequeue and fail ambiguously while subscribe_session is still in flight.
  await page.getByLabel("Edit queued prompt").click();
  await expect
    .poll(() => heldRpcs.some((r) => r.req.type === "dequeue_newest_prompt"))
    .toBe(true);
  const deqRpc = heldRpcs.find((r) => r.req.type === "dequeue_newest_prompt")!;
  deqRpc.reject("Request timed out", { code: "timeout", retryable: true });
  await expect(page.locator(".notice")).toContainText(
    "Could not withdraw queued prompt.",
  );

  // QueueItemRemoved arrives into the in-flight snapshot buffer.
  pushQueueUpdate([]);

  // Resolve subscribe_session with a stale pre-dequeue snapshot still containing q2.
  subRpc.resolve(makeSnapshot("in_progress"));
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);
  await page.waitForTimeout(80);

  // Ambiguous protection MUST survive the stale snapshot + buffered removal.
  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);
});

test("buffered and unsolicited stale session_snapshot_replaced events do not prematurely release ambiguous protection", async ({
  page,
}) => {
  const cachedQ2Payload = {
    parts: ["Full rich Q2 prompt"],
    images: [
      { media_type: "image/png", data_base64: ONE_PX_PNG.toString("base64") },
    ],
  };

  const {
    heldRpcs,
    holdSet,
    rpcCalls,
    promptDraftsStore,
    makeSnapshot,
    pushEvent,
    pushQueueUpdate,
  } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
    clientStore: {
      prompt_drafts: {
        "__queued__:local:stop-1": {
          q2: {
            payload: cachedQ2Payload,
            seen_in_queue: true,
            saved_at_ms: 2,
          },
        },
      },
    },
  });

  // Trigger an in-flight subscribe_session BEFORE dequeue becomes ambiguous.
  holdSet.add("subscribe_session");
  pushEvent({ type: "bridge_lagged", dropped: 1 });
  await expect
    .poll(() => heldRpcs.some((r) => r.req.type === "subscribe_session"))
    .toBe(true);
  const subRpc = heldRpcs.find((r) => r.req.type === "subscribe_session")!;

  // Start dequeue and fail ambiguously while subscribe_session is still in flight.
  await page.getByLabel("Edit queued prompt").click();
  await expect
    .poll(() => heldRpcs.some((r) => r.req.type === "dequeue_newest_prompt"))
    .toBe(true);
  const deqRpc = heldRpcs.find((r) => r.req.type === "dequeue_newest_prompt")!;
  deqRpc.reject("Request timed out", { code: "timeout", retryable: true });
  await expect(page.locator(".notice")).toContainText(
    "Could not withdraw queued prompt.",
  );

  // Buffered session_snapshot_replaced arrives containing q2 while subscribe_session is in flight,
  // followed by queue removal.
  pushEvent({
    type: "session_snapshot_replaced",
    session_key: "local:stop-1",
    reason: "resync",
    snapshot: makeSnapshot("in_progress"),
  });
  pushQueueUpdate([]);

  // Resolve subscribe_session with stale snapshot -> post-replay queue is empty.
  subRpc.resolve(makeSnapshot("in_progress"));
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);

  // Unsolicited session_snapshot_replaced at the same revision (no freshness evidence),
  // followed by queue removal, must ALSO leave q2 protected.
  pushEvent({
    type: "session_snapshot_replaced",
    session_key: "local:stop-1",
    reason: "resync",
    snapshot: makeSnapshot("in_progress"),
  });
  pushQueueUpdate([]);
  await page.waitForTimeout(80);

  expect(
    (promptDraftsStore["__queued__:local:stop-1"] as Record<string, unknown>)
      ?.q2,
  ).toBeDefined();
  expect(
    rpcCalls.filter(
      (c) =>
        c.type === "put_client_store_entry" &&
        c.key === "__queued__:local:stop-1",
    ),
  ).toHaveLength(0);
});

for (const mode of ["history", "queue"] as const) {
  test(`${mode} recall keeps referenced text exclusively in the stash`, async ({ page }) => {
    const session = "local:stop-1";
    const ref = {
      uid: "stash-ref", sessionKey: session, source: "transcript", title: "Turn",
      text: "quoted", note: "review", pane: "chat", createdAt: 1, updatedAt: 1,
    };
    const h = await setupStopHarness(page, {
      queue: mode === "queue" ? [queued] : [],
      holdTypes: ["dequeue_newest_prompt"],
      clientStore: { prompt_drafts: { [session]: { parts: ["original ", ref], images: [] } } },
    });
    const editor = page.locator("[data-composer]");
    const chip = editor.locator(".chip[data-uid=stash-ref]");
    await expect(chip).toHaveCount(1);
    await editor.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    if (mode === "queue") {
      await expect.poll(() => h.heldRpcs.length).toBe(1);
      h.heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
    }
    await expect(editor).toHaveText(mode === "queue" ? removed.content : "Run task");
    await page.keyboard.type("!");
    await expect(chip).toHaveCount(0);
    await expect.poll(() => h.promptDraftsStore[session]).toMatchObject({
      recall_stash: { parts: ["original ", expect.objectContaining({ uid: ref.uid })] },
    });
    await page.locator("[data-restore-stashed-draft]").click();
    await expect(chip).toHaveCount(1);
  });
}

test("journals the first withdrawal before dispatch and offers explicit recovery after restart", async ({ page }) => {
  const session = "local:stop-1";
  const journal = '__queue_withdrawal__:["local:stop-1","q2"]';
  const payload = { parts: ["complete queued text"], images: [] };
  const h = await setupStopHarness(page, {
    queue: [queued],
    holdStoreKeys: [journal],
    holdTypes: ["dequeue_newest_prompt"],
    clientStore: { prompt_drafts: {
      ["__queued__:" + session]: { q2: { payload, seen_in_queue: true, saved_at_ms: 1 } },
    } },
  });
  await setComposerText(page, "original");
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => h.heldRpcs.length).toBe(1);
  expect(h.heldRpcs[0].req).toMatchObject({
    key: journal, value: { original: { parts: ["original"] }, items: [{ id: "q2", payload }] },
  });
  expect(h.callsOf("dequeue_newest_prompt")).toHaveLength(0);
  h.heldRpcs[0].resolve();
  await expect.poll(() => h.callsOf("dequeue_newest_prompt").length).toBe(1);
  await page.reload();
  await expect(page.locator("[data-composer]")).toHaveText("original");
  await expect(page.locator("[data-rejected-first-prompt]")).toContainText("Withdrawal unconfirmed");
  await page.locator("[data-restore-rejected-prompt]").click();
  await expect(page.locator("[data-composer]")).toHaveText("complete queued text");
  expect(h.callsOf("send_prompt")).toHaveLength(0);
  expect(h.callsOf("dequeue_newest_prompt")).toHaveLength(1);
});

test("reload retains the command on transport failure and missing confirmation", async ({ page }) => {
  const h = await setupStopHarness(page, {
    initialTurnState: "completed_collapsed", holdTypes: ["reload_daemon"],
  });
  await setComposerText(page, "/reload");
  const editor = page.locator("[data-composer]");
  await page.keyboard.press("Enter");
  await expect.poll(() => h.heldRpcs.length).toBe(1);
  h.heldRpcs[0].reject("connection lost", { code: "transport_error" });
  await expect(page.locator(".compose .notice")).toContainText("connection lost");
  await expect(editor).toHaveText("/reload");
  await editor.press("Enter");
  await expect.poll(() => h.heldRpcs.length).toBe(2);
  h.heldRpcs[1].resolve({ applied: true });
  await expect(page.locator(".compose .notice")).toContainText("Reload unconfirmed");
  await expect(editor).toHaveText("/reload");
  await editor.press("Enter");
  await expect.poll(() => h.heldRpcs.length).toBe(3);
  h.heldRpcs[2].resolve({ queued: false, failed: ["hooks"] });
  await expect(editor).toBeEmpty();
});

test("R77 #10: authoritative reconciliation clears ambiguous withdrawal journal so reload does not resurrect stale draft", async ({
  page,
}) => {
  const session = "local:stop-1";
  const journal = '__queue_withdrawal__:["local:stop-1","q2"]';
  const payload = { parts: ["queued prompt body"], images: [] };
  const h = await setupStopHarness(page, {
    initialTurnState: "in_progress",
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
    clientStore: {
      prompt_drafts: {
        ["__queued__:" + session]: {
          q2: { payload, seen_in_queue: true, saved_at_ms: 1 },
        },
      },
    },
  });

  await page.getByLabel("Edit queued prompt").click();
  await expect
    .poll(() => h.heldRpcs.some((r) => r.req.type === "dequeue_newest_prompt"))
    .toBe(true);
  expect(h.promptDraftsStore[journal]).toBeDefined();

  // Fail ambiguously so the item remains protected with its withdrawal journal.
  const deqRpc = h.heldRpcs.find((r) => r.req.type === "dequeue_newest_prompt")!;
  deqRpc.reject("Request timed out", { code: "timeout", retryable: true });
  await expect(page.locator(".notice")).toContainText(
    "Could not withdraw queued prompt.",
  );
  expect(h.promptDraftsStore[journal]).toBeDefined();

  // Authoritative resync confirms q2 remained queued -> releases protection AND clears the durable journal.
  h.pushEvent({ type: "bridge_lagged", dropped: 1 });
  await expect.poll(() => h.promptDraftsStore[journal]).toBeUndefined();

  // User later cancels q2 normally; reloading must NOT resurrect the obsolete withdrawal journal.
  h.holdSet.delete("dequeue_newest_prompt");
  h.pushQueueUpdate([]);
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);

  await page.reload();
  await expect(page.locator("[data-composer]")).toBeVisible();
  await expect(page.locator("[data-composer]")).toBeEmpty();
  await expect(page.locator("[data-rejected-first-prompt]")).toHaveCount(0);
});

test("Opus WebKit Polish #18: Load older history bar is centered and auto-loads near top without losing scroll position", async ({
  page,
}) => {
  const sessionKey = "local:older-1";
  let loadOlderCalls = 0;
  const makeVerboseTurn = (id: string, text: string) => ({
    kind: "turn" as const,
    turn_id: id,
    prompt_id: `p-${id}`,
    generation: 1,
    user_prompt: { text },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: Array.from(
      { length: 8 },
      (_, i) => `Paragraph ${i + 1} for ${id}: ${text}`,
    ).join("\n\n"),
    completion: { state: "completed_collapsed" as const, duration_ms: 500 },
  });

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { req, id } = JSON.parse(String(raw));
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      switch (req.type) {
        case "get_bootstrap":
          return reply({
            protocol_version: "1",
            hosts: [
              { host_id: "local", label: "Local", connection_state: "connected" },
            ],
            sessions: [
              {
                session_key: sessionKey,
                session_id: "older-1",
                host_id: "local",
                project_name: "polytome",
                project_path: "/tmp/polytome",
                title: "Older History Session",
                lifecycle: "live",
                starred: false,
                started_at: "2026-12-24T10:00:00Z",
                activity: {
                  turn_in_flight: false,
                  waiting_interrogative: false,
                  unread_completion: false,
                },
              },
            ],
            archived_recent: [],
            slash_commands: [],
            themes: [],
            client_store: {
              preferences: {},
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              workbench_tabs: {},
            },
          });
        case "subscribe_session":
          return reply({
            session_key: sessionKey,
            daemon_epoch: "epoch-older",
            header: {
              title: "Older History Session",
              project_cwd: "/tmp/polytome",
              cwd: "/tmp/polytome",
              active_facet: "execute",
              active_model: "anthropic/claude-4",
              reasoning_effort: "medium",
              permission_monitor: "standard",
              current_goal: null,
            },
            transcript: [
              makeVerboseTurn("t-3", "Third turn"),
              makeVerboseTurn("t-4", "Fourth turn"),
              makeVerboseTurn("t-5", "Fifth turn"),
            ],
            has_older_history: true,
            oldest_history_token: "cursor-1",
            queued_inputs: [],
            interrogatives: [],
            fyi_updates: [],
            attached: {
              jobs: [],
              services: [],
              todos: [],
              active_plan: null,
              artifacts: [],
              surfaces: [],
            },
            catalog: {
              facets: [{ name: "execute", description: "Execute" }],
              models: [
                {
                  locator: "anthropic/claude-4",
                  provider: "anthropic",
                  reasoning_efforts: ["low", "medium", "high"],
                },
              ],
              mcp_servers: [],
              slash_commands: [],
            },
          });
        case "load_older_history":
          loadOlderCalls += 1;
          return reply({
            prepended_items: [
              makeVerboseTurn("t-1", "First older turn"),
              makeVerboseTurn("t-2", "Second older turn"),
            ],
            has_older_history: false,
            oldest_history_token: null,
          });
        default:
          return reply({ applied: true });
      }
    });
  });

  await page.goto("/?live=1");
  const thread = page.locator(".thread");
  const bar = page.locator("[data-load-older-bar]");
  await expect(bar).toBeVisible({ timeout: 15_000 });

  // Fallback button bar is centered cleanly.
  const justify = await bar.evaluate(
    (el) => getComputedStyle(el).justifyContent,
  );
  expect(justify).toBe("center");
  expect(loadOlderCalls).toBe(0);

  // Scroll near the top via user keyboard input -> automatically triggers load_older_history and preserves scroll position.
  await thread.click({ position: { x: 40, y: 40 } });
  await page.keyboard.press("Home");

  await expect.poll(() => loadOlderCalls).toBe(1);
  await expect(page.locator('[data-turn="t-1"]')).toBeVisible();
  const scrollTopAfter = await thread.evaluate((el) => el.scrollTop);
  expect(scrollTopAfter).toBeGreaterThan(100);
});

test("compact Steer stays enabled during in-flight draft image upload and preserves pending attachment and draft", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const origArrayBuffer = Blob.prototype.arrayBuffer;
    const waiters: Array<() => void> = [];
    (window as unknown as Record<string, unknown>).__holdImagePrep = true;
    (window as unknown as Record<string, unknown>).__releaseImagePrep = () => {
      (window as unknown as Record<string, unknown>).__holdImagePrep = false;
      while (waiters.length) {
        waiters.shift()?.();
      }
    };
    Blob.prototype.arrayBuffer = async function () {
      if (
        this instanceof File &&
        this.type.startsWith("image/") &&
        (window as unknown as Record<string, unknown>).__holdImagePrep
      ) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      return origArrayBuffer.call(this);
    };
  });

  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    initialTurnState: "in_progress",
    queue: [{ id: "q1", preview: "Queued follow-up", queue_revision: 1 }],
    holdTypes: ["cancel_turn"],
  });

  const composer = page.locator("[data-composer]");
  const sendBtn = page.locator("[data-composer-send]");
  const steerCompact = page.locator("[data-composer-steer-compact]");

  // Type a draft for the next prompt and start an image upload that stays in flight.
  await setComposerText(page, "Next draft with screenshot");
  await page.locator('.compose input[type="file"]').setInputFiles({
    name: "screenshot.png",
    mimeType: "image/png",
    buffer: ONE_PX_PNG,
  });

  await expect(page.locator("[data-composer-image-pending]")).toHaveCount(1);
  await expect(sendBtn).toBeDisabled();
  await expect(sendBtn).toHaveAttribute("data-preparing-images", "true");

  // Compact Steer remains enabled despite the unrelated in-flight draft upload.
  await expect(steerCompact).toBeVisible();
  await expect(steerCompact).toBeEnabled();

  // Clicking compact Steer interrupts the active turn and disables only while cancel_turn is in flight.
  await steerCompact.click();
  await expect(steerCompact).toBeDisabled();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    type: "cancel_turn",
    generation: 7,
    prompt_id: "prompt-42",
  });
  expect(callsOf("send_prompt")).toHaveLength(0);
  heldRpcs[0].resolve({ applied: true });
  await expect(steerCompact).toBeEnabled();

  // Pending attachment and draft text remain intact and finish preparing cleanly.
  await expect(page.locator("[data-composer-image-pending]")).toHaveCount(1);
  await expect(composer).toHaveText("Next draft with screenshot");

  await page.evaluate(() => {
    (
      window as unknown as { __releaseImagePrep: () => void }
    ).__releaseImagePrep();
  });

  await expect(page.locator("[data-composer-image-pending]")).toHaveCount(0);
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);
  await expect(composer).toHaveText("Next draft with screenshot");
  await expect(sendBtn).toBeEnabled();
});
