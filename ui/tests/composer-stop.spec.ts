import { test, expect, type Page } from "@playwright/test";

// Minimal 1x1 transparent PNG
const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

interface DeferredRpc {
  req: Record<string, unknown>;
  resolve: (data?: unknown) => void;
  reject: (error: string) => void;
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
    failNext?: Record<string, string>;
    secondSession?: boolean;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const heldRpcs: DeferredRpc[] = [];
  const holdSet = new Set(opts?.holdTypes ?? []);
  const failNext = { ...(opts?.failNext ?? {}) };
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
      const respondErr = (message: string) => {
        ws.send(
          JSON.stringify({
            id,
            res: { ok: false, error: { code: "rpc_error", message } },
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
          reject: (error) => respondErr(error),
        });
        return;
      }

      if (req.type === "get_bootstrap") {
        respondOk({
          sessions,
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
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

  return {
    rpcCalls,
    heldRpcs,
    pushTurnState,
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

test("queued_inputs render in a framed .queued-tray above .compose with Queued label and image-count badge", async ({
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

  // Image-count badges render per queued item.
  const badges = tray.locator("[data-queued-image-badge]");
  await expect(badges).toHaveCount(2);
  await expect(badges.nth(0)).toHaveText("1 image");
  await expect(badges.nth(1)).toHaveText("2 images");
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

test("only the newest prompt can be deleted, with no queue reordering", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [{ ...queued, id: "q1", preview: "First" }, queued],
    holdTypes: ["dequeue_newest_prompt"],
  });
  const rows = page.locator("[data-queued-row]");
  await expect(rows).toHaveCount(2);
  await expect(rows.first().getByRole("button")).toHaveCount(0);
  await expect(rows.last().getByRole("button")).toHaveCount(3);
  await expect(rows.last().getByText("Send now")).toBeDisabled();
  await expect(page.locator('.prompt-queue [draggable="true"]')).toHaveCount(0);
  await setComposerText(page, "Keep this");
  await rows.last().getByLabel("Delete queued prompt").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req).toMatchObject({
    expected_item_id: "q2",
    expected_queue_revision: 8,
    session_key: "local:stop-1",
  });
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect(rows.last().getByLabel("Delete queued prompt")).toBeEnabled();
  await expect(page.locator("[data-composer]")).toHaveText("Keep this");
  expect(callsOf("send_prompt")).toHaveLength(0);
  expect(callsOf("cancel_turn")).toHaveLength(0);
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

test("send now confirms, withdraws, stops the targeted turn and submits full input", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt", "cancel_turn"],
  });
  await setComposerText(page, "Keep this");
  await page.getByText("Send now", { exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(heldRpcs).toHaveLength(0);
  await page.getByText("Send now", { exact: true }).click();
  await page.getByText("Stop and send").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req.type).toBe("dequeue_newest_prompt");
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req).toMatchObject({
    type: "cancel_turn",
    generation: 7,
    prompt_id: "prompt-42",
  });
  expect(callsOf("send_prompt")).toHaveLength(0);
  heldRpcs[1].resolve();
  await expect
    .poll(() => callsOf("send_prompt"))
    .toEqual([
      expect.objectContaining({
        text: removed.content,
        images: removed.images,
      }),
    ]);
  await expect(page.locator("[data-composer]")).toHaveText("Keep this");
});

test("failed cancellation recovers the withdrawn prompt without sending", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt"],
    failNext: { cancel_turn: "Turn changed" },
  });
  await page.getByText("Send now", { exact: true }).click();
  await page.getByText("Stop and send").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect(page.locator("[data-composer]")).toHaveText(removed.content);
  await expect(page.locator(".compose .notice")).toContainText("Turn changed");
  expect(callsOf("send_prompt")).toHaveLength(0);
});

test("send now reports when Polytoken queues the prompt again", async ({
  page,
}) => {
  const { heldRpcs } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt", "send_prompt"],
  });
  await page.getByText("Send now", { exact: true }).click();
  await page.getByText("Stop and send").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  heldRpcs[1].resolve({
    client_draft_id: heldRpcs[1].req.client_draft_id,
    disposition: "queued",
    queue_item_id: "q3",
  });
  await expect(page.locator(".compose .notice")).toContainText("queued again");
});

test("failed Send now after switching sessions and returning updates the newly mounted composer and preserves newer draft", async ({
  page,
}) => {
  const { heldRpcs, callsOf } = await setupStopHarness(page, {
    queue: [queued],
    holdTypes: ["dequeue_newest_prompt", "cancel_turn"],
    secondSession: true,
  });

  // Trigger Send now -> dequeue succeeds, cancel_turn is held in flight.
  await page.getByText("Send now", { exact: true }).click();
  await page.getByText("Stop and send").click();
  await expect.poll(() => heldRpcs.length).toBe(1);
  expect(heldRpcs[0].req.type).toBe("dequeue_newest_prompt");
  heldRpcs[0].resolve({ applied: true, dequeued_item: removed });
  await expect.poll(() => heldRpcs.length).toBe(2);
  expect(heldRpcs[1].req.type).toBe("cancel_turn");

  // Switch away to Other Session (unmounting the original Composer) and return (mounting a fresh Composer).
  await page.getByText("Other Session").click();
  await expect(page.locator("[data-queued-tray]")).toHaveCount(0);
  await page.getByText("Stop Button Session").click();
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Type a newer draft in the newly mounted composer while cancel_turn is still pending.
  await setComposerText(page, "Newer draft typed after return");
  await expect(page.locator("[data-composer]")).toHaveText("Newer draft typed after return");

  // Now cancel_turn fails on the original unmounted closure.
  heldRpcs[1].reject("Turn changed");

  // The newly mounted composer must immediately show the recovered prompt, image, notice, and stashed newer draft.
  await expect(page.locator("[data-composer]")).toHaveText(removed.content);
  await expect(page.getByTitle("Remove image")).toBeVisible();
  await expect(page.locator(".compose .notice")).toContainText("Turn changed");
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();
  expect(callsOf("send_prompt")).toHaveLength(0);

  // Restoring the stashed draft brings back the newer draft typed after return.
  await page.locator("[data-restore-stashed-draft]").click();
  await expect(page.locator("[data-composer]")).toHaveText("Newer draft typed after return");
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
    { attr: "", cls: "rewind-confirm", ce: false },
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
