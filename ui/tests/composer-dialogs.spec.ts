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

interface DeferredRpc {
  req: Record<string, unknown>;
  resolve: (data?: unknown) => void;
  reject: (error: string) => void;
}

async function setupDialogHarness(
  page: Page,
  opts?: {
    holdTypes?: string[];
    failNext?: Record<string, string>;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const heldRpcs: DeferredRpc[] = [];
  const holdSet = new Set(opts?.holdTypes ?? []);
  const failNext = { ...(opts?.failNext ?? {}) };
  let nativeDialogFired = false;

  page.on("dialog", async (dialog) => {
    nativeDialogFired = true;
    await dialog.dismiss();
  });

  const sessions = [
    makeSession("sess-1", "Primary Session"),
    makeSession("sess-2", "Secondary Session"),
  ];

  const makeSnapshot = (sessionKey: string) => ({
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    header: {
      title: sessionKey === "local:sess-1" ? "Primary Session" : "Secondary Session",
      project_cwd: "/tmp/polytome",
      cwd: "/tmp/polytome",
      active_facet: "execute",
      active_model: "anthropic/claude-4",
      reasoning_effort: "medium",
      permission_monitor: "standard",
      current_goal: null,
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
      slash_commands: [
        { canonical: "/clear", aliases: [], description: "Clear working context" },
        { canonical: "/feedback", aliases: [], description: "Send feedback to Polytoken" },
        { canonical: "/gui-feedback", aliases: [], description: "Send GUI feedback" },
      ],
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
          resolve: (data) =>
            respondOk(
              data ??
                (req.type === "submit_feedback_report"
                  ? { submitted: true }
                  : { applied: true }),
            ),
          reject: (error) => respondErr(error),
        });
        return;
      }

      if (req.type === "get_bootstrap") {
        respondOk({
          sessions,
          archived_recent: [],
          slash_commands: [
            { canonical: "/clear", aliases: [], description: "Clear working context" },
            { canonical: "/feedback", aliases: [], description: "Send feedback to Polytoken" },
            { canonical: "/gui-feedback", aliases: [], description: "Send GUI feedback" },
          ],
          hosts: [],
          dev_ui_feedback_enabled: true,
        });
        return;
      }
      if (req.type === "subscribe_session") {
        respondOk(makeSnapshot(String(req.session_key)));
        return;
      }
      if (req.type === "submit_feedback_report") {
        respondOk({ submitted: true });
        return;
      }
      if (req.type === "submit_gui_feedback") {
        respondOk({ saved_path: "/tmp/gui-feedback/note.md" });
        return;
      }
      respondOk({ applied: true });
    });
  });

  await page.goto("/?live=1");
  await expect(page.locator("[data-composer]")).toBeVisible();

  return {
    rpcCalls,
    heldRpcs,
    wasNativeDialogFired: () => nativeDialogFired,
    callsOf: (type: string) => rpcCalls.filter((c) => c.type === type),
  };
}

async function typeInComposer(page: Page, text: string) {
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

test("/clear dialog focuses Cancel, preserves draft on Escape/Cancel, prevents double submit, and clears draft on success", async ({
  page,
}) => {
  const h = await setupDialogHarness(page, { holdTypes: ["clear_context"] });
  const composer = page.locator("[data-composer]");

  await typeInComposer(page, "/clear");
  await composer.press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-composer-dialog="clear"]')).toBeVisible();
  await expect(dialog).toContainText(/working context/i);

  const cancelBtn = dialog.locator("[data-composer-dialog-cancel]");
  const confirmBtn = dialog.locator("[data-composer-dialog-confirm]");
  await expect(cancelBtn).toBeFocused();

  // Tab and Shift+Tab stay trapped inside the modal dialog
  await page.keyboard.press("Tab");
  await expect(confirmBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancelBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirmBtn).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancelBtn).toBeFocused();

  // Escape dismisses with zero RPCs, preserves draft, and returns focus to composer
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(h.callsOf("clear_context")).toHaveLength(0);
  await expect(composer).toHaveText("/clear");
  await expect(composer).toBeFocused();

  // Reopen and click Cancel
  await composer.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(cancelBtn).toBeFocused();
  await cancelBtn.click();
  await expect(dialog).toHaveCount(0);
  expect(h.callsOf("clear_context")).toHaveLength(0);
  await expect(composer).toHaveText("/clear");
  await expect(composer).toBeFocused();

  // Reopen and confirm; repeated submit while pending only triggers one RPC
  await composer.press("Enter");
  await expect(dialog).toBeVisible();
  await confirmBtn.click();
  await expect(confirmBtn).toBeDisabled();
  await expect(cancelBtn).toBeDisabled();

  // Programmatic second click while pending must be ignored
  await confirmBtn.evaluate((btn) => (btn as HTMLButtonElement).click());
  expect(h.callsOf("clear_context")).toHaveLength(1);
  expect(h.callsOf("clear_context")[0]).toEqual({
    type: "clear_context",
    session_key: "local:sess-1",
  });

  // Escape while pending does not close the dialog prematurely
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();

  // Resolve RPC -> dialog closes, draft cleared, focus returned to composer
  h.heldRpcs[0].resolve({ applied: true });
  await expect(dialog).toHaveCount(0);
  await expect(composer).toHaveText("");
  await expect(composer).toBeFocused();
  expect(h.wasNativeDialogFired()).toBe(false);
});

test("/feedback seeds editable multiline report, names Polytoken, requires explicit Send, disables blank/pending sends, and sends artifact_ids: []", async ({
  page,
}) => {
  const h = await setupDialogHarness(page, {
    holdTypes: ["submit_feedback_report"],
  });
  const composer = page.locator("[data-composer]");

  await typeInComposer(page, "/feedback Initial bug note");
  await composer.press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-composer-dialog="feedback"]')).toBeVisible();
  await expect(dialog).toContainText("Polytoken");

  const textarea = dialog.locator("[data-composer-feedback-input]");
  const cancelBtn = dialog.locator("[data-composer-dialog-cancel]");
  const sendBtn = dialog.locator("[data-composer-dialog-confirm]");

  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue("Initial bug note");
  await expect(sendBtn).toBeEnabled();

  // Pressing Enter in the multiline textarea adds a newline and does NOT submit
  await page.keyboard.press("Enter");
  await page.keyboard.type("Second line");
  await expect(textarea).toHaveValue("Initial bug note\nSecond line");
  expect(h.callsOf("submit_feedback_report")).toHaveLength(0);

  // Blank or whitespace-only report disables Send
  await textarea.fill("   \n\t  ");
  await expect(sendBtn).toBeDisabled();

  // Valid multiline report re-enables Send
  await textarea.fill("Line one\nLine two");
  await expect(sendBtn).toBeEnabled();

  // Submit and verify pending state prevents duplicate RPCs
  await sendBtn.click();
  await expect(sendBtn).toBeDisabled();
  await expect(cancelBtn).toBeDisabled();
  await expect(textarea).toBeDisabled();
  await sendBtn.evaluate((btn) => (btn as HTMLButtonElement).click());
  expect(h.callsOf("submit_feedback_report")).toHaveLength(1);
  expect(h.callsOf("submit_feedback_report")[0]).toEqual({
    type: "submit_feedback_report",
    session_key: "local:sess-1",
    message: "Line one\nLine two",
    artifact_ids: [],
  });

  // Resolve RPC -> dialog closes, draft cleared, notice shown, focus returned
  h.heldRpcs[0].resolve({ submitted: true });
  await expect(dialog).toHaveCount(0);
  await expect(composer).toHaveText("");
  await expect(composer).toBeFocused();
  await expect(page.locator(".compose .notice")).toContainText(
    "Report submitted",
  );
  expect(h.wasNativeDialogFired()).toBe(false);
});

test("/feedback and /clear RPC failures preserve draft and report text, and allow retry or cancel", async ({
  page,
}) => {
  const h = await setupDialogHarness(page, {
    failNext: {
      submit_feedback_report: "Feedback service unavailable",
      clear_context: "Context clear rejected",
    },
  });
  const composer = page.locator("[data-composer]");

  // /feedback without argument starts blank with Send disabled
  await typeInComposer(page, "/feedback");
  await composer.press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  const textarea = dialog.locator("[data-composer-feedback-input]");
  const sendBtn = dialog.locator("[data-composer-dialog-confirm]");
  const cancelBtn = dialog.locator("[data-composer-dialog-cancel]");

  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue("");
  await expect(sendBtn).toBeDisabled();

  await textarea.fill("Crash after reconnect");
  await sendBtn.click();

  // First attempt fails: dialog stays open with error and preserves report + composer draft
  await expect(dialog.locator("[data-composer-dialog-error]")).toContainText(
    "Feedback service unavailable",
  );
  await expect(textarea).toHaveValue("Crash after reconnect");
  await expect(composer).toHaveText("/feedback");
  await expect(sendBtn).toBeEnabled();

  // Cancel after failure preserves composer draft and returns focus
  await cancelBtn.click();
  await expect(dialog).toHaveCount(0);
  await expect(composer).toHaveText("/feedback");
  await expect(composer).toBeFocused();

  // /clear failure shows error, preserves draft, and retry succeeds
  await typeInComposer(page, "/clear");
  await composer.press("Enter");
  await expect(dialog).toBeVisible();
  await dialog.locator("[data-composer-dialog-confirm]").click();

  await expect(dialog.locator("[data-composer-dialog-error]")).toContainText(
    "Context clear rejected",
  );
  await expect(composer).toHaveText("/clear");

  // Retry succeeds and clears draft
  await dialog.locator("[data-composer-dialog-confirm]").click();
  await expect(dialog).toHaveCount(0);
  await expect(composer).toHaveText("");
  await expect(composer).toBeFocused();
  expect(h.callsOf("clear_context")).toHaveLength(2);
  expect(h.wasNativeDialogFired()).toBe(false);
});

test("session switch while dialog is open cancels without RPC and preserves both sessions' drafts", async ({
  page,
}) => {
  const h = await setupDialogHarness(page);

  // Seed a draft in session 2 first
  const sess2Row = page
    .locator(".sidebar .session")
    .filter({ hasText: "Secondary Session" });
  await sess2Row.click();
  await typeInComposer(page, "Keep this draft in session 2");

  // Switch back to session 1 and open /feedback dialog
  const sess1Row = page
    .locator(".sidebar .session")
    .filter({ hasText: "Primary Session" });
  await sess1Row.click();
  await typeInComposer(page, "/feedback Unsent report");
  await page.locator("[data-composer]").press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(dialog).toBeVisible();

  // Trigger session switch to session 2 while dialog is open
  await sess2Row
    .locator("button.fill")
    .evaluate((el) => (el as HTMLElement).click());

  await expect(dialog).toHaveCount(0);
  expect(h.callsOf("submit_feedback_report")).toHaveLength(0);
  await expect(page.locator("[data-composer]")).toHaveText(
    "Keep this draft in session 2",
  );
  // Focus must not be stranded on BODY after session-switch modal teardown
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName ?? ""))
    .not.toBe("BODY");

  // Switch back to session 1 and verify its draft was preserved
  await sess1Row.click();
  await expect(page.locator("[data-composer]")).toHaveText(
    "/feedback Unsent report",
  );
  expect(h.wasNativeDialogFired()).toBe(false);
});

test("session switch while RPC is in flight reconciles resolved draft and preserves rejected draft without leaking UI state", async ({
  page,
}) => {
  const h = await setupDialogHarness(page, {
    holdTypes: ["submit_feedback_report", "clear_context"],
  });

  const sess1Row = page
    .locator(".sidebar .session")
    .filter({ hasText: "Primary Session" });
  const sess2Row = page
    .locator(".sidebar .session")
    .filter({ hasText: "Secondary Session" });

  // Seed a draft in session 2
  await sess2Row.click();
  await typeInComposer(page, "Session 2 intact draft");

  // Case A: submit /feedback in session 1, switch to session 2 while in flight, then resolve RPC
  await sess1Row.click();
  await typeInComposer(page, "/feedback In-flight resolved report");
  await page.locator("[data-composer]").press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(dialog).toBeVisible();
  await dialog.locator("[data-composer-dialog-confirm]").click();
  expect(h.heldRpcs).toHaveLength(1);

  await sess2Row
    .locator("button.fill")
    .evaluate((el) => (el as HTMLElement).click());
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[data-composer]")).toHaveText(
    "Session 2 intact draft",
  );

  // Resolve the in-flight RPC after switching to session 2
  h.heldRpcs[0].resolve({ submitted: true });
  // No notice or modal leak into session 2, and session 2 draft stays intact
  await expect(page.locator(".compose .notice")).toHaveCount(0);
  await expect(page.locator("[data-composer]")).toHaveText(
    "Session 2 intact draft",
  );

  // Switching back to session 1 shows its submitted draft was cleared
  await sess1Row.click();
  await expect(page.locator("[data-composer]")).toHaveText("");

  // Case B: submit /clear in session 1, switch to session 2 while in flight, then reject RPC
  await typeInComposer(page, "/clear");
  await page.locator("[data-composer]").press("Enter");
  await expect(dialog).toBeVisible();
  await dialog.locator("[data-composer-dialog-confirm]").click();
  expect(h.heldRpcs).toHaveLength(2);

  await sess2Row
    .locator("button.fill")
    .evaluate((el) => (el as HTMLElement).click());
  await expect(dialog).toHaveCount(0);

  // Reject the in-flight RPC after switching away
  h.heldRpcs[1].reject("Clear failed on server");
  await expect(page.locator(".compose .notice")).toHaveCount(0);
  await expect(page.locator("[data-composer-dialog-error]")).toHaveCount(0);
  await expect(page.locator("[data-composer]")).toHaveText(
    "Session 2 intact draft",
  );

  // Switching back to session 1 shows its draft was preserved on rejection
  await sess1Row.click();
  await expect(page.locator("[data-composer]")).toHaveText("/clear");
  expect(h.wasNativeDialogFired()).toBe(false);
});

test("Escape during IME composition does not dismiss the /feedback dialog", async ({
  page,
}) => {
  await setupDialogHarness(page);
  const composer = page.locator("[data-composer]");

  await typeInComposer(page, "/feedback IME test");
  await composer.press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  const textarea = dialog.locator("[data-composer-feedback-input]");
  await expect(textarea).toBeFocused();

  // Dispatch Escape with isComposing: true (simulating IME composition cancel)
  await textarea.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  // Dialog must remain open with report text intact
  await expect(dialog).toBeVisible();
  await expect(textarea).toHaveValue("IME test");

  // Non-composing Escape still dismisses normally
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test("global shortcuts are suppressed while composer dialog is open", async ({
  page,
}) => {
  await setupDialogHarness(page);
  const composer = page.locator("[data-composer]");

  await typeInComposer(page, "/clear");
  await composer.press("Enter");

  const dialog = page.locator('[role="dialog"][aria-modal="true"]');
  await expect(dialog).toBeVisible();

  // Try Command Palette (Meta+k / Control+k) and Overview (Alt+o)
  await page.keyboard.press("Meta+k");
  await page.keyboard.press("Control+k");
  await page.keyboard.press("Alt+o");

  await expect(page.locator(".modal.palette")).toHaveCount(0);
  await expect(page.locator("[data-overview-popover]")).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test("/gui-feedback path remains unchanged and bypasses the /feedback modal", async ({
  page,
}) => {
  const h = await setupDialogHarness(page);
  const composer = page.locator("[data-composer]");

  await typeInComposer(page, "/gui-feedback Sidebar spacing looks tight");
  await composer.press("Enter");

  await expect(page.locator("[data-composer-dialog]")).toHaveCount(0);
  expect(h.callsOf("submit_feedback_report")).toHaveLength(0);
  expect(h.callsOf("submit_gui_feedback")).toHaveLength(1);
  expect(h.callsOf("submit_gui_feedback")[0]).toMatchObject({
    type: "submit_gui_feedback",
    text: "Sidebar spacing looks tight",
  });
  await expect(composer).toHaveText("");
  await expect(page.locator(".compose .notice")).toContainText(
    "/tmp/gui-feedback/note.md",
  );
  expect(h.wasNativeDialogFired()).toBe(false);
});
