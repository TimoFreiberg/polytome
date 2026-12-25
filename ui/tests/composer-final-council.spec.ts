import { test, expect, type Page } from "@playwright/test";

const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

const SESSION_KEY = "local:fc-1";
const SESSION_KEY_2 = "local:fc-2";

const INTERROGATIVE = {
  id: "req-fc-1",
  kind: "ask_user_question",
  question: "Confirm rollout step",
  payload: {
    questions: [
      {
        id: "q1",
        question: "Confirm rollout step",
        mode: "single_select",
        allow_free_text: false,
        options: [{ id: "opt-yes", label: "Proceed" }],
      },
    ],
  },
};

function makeSnapshot(opts?: {
  sessionKey?: string;
  title?: string;
  inProgress?: boolean;
  queuedInputs?: Array<{
    id: string;
    preview: string;
    queue_revision: number;
    image_count?: number;
  }>;
  interrogatives?: unknown[];
}) {
  const sessionKey = opts?.sessionKey ?? SESSION_KEY;
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    cursor: "1",
    header: {
      title: opts?.title ?? "Final Composer Checks",
      title_is_manual: false,
      starred: false,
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
        prompt_id: "prompt-1",
        generation: 3,
        user_prompt: { text: "Initial prompt" },
        pre_answer_prose: [],
        activity_groups: [],
        final_answer_markdown: opts?.inProgress ? null : "Done.",
        completion: opts?.inProgress
          ? { state: "in_progress", started_at_ms: Date.now() - 1000 }
          : { state: "completed_collapsed", duration_ms: 500 },
      },
    ],
    attached: {
      todos: [],
      jobs: [],
      surfaces: [],
      flags: [],
      artifacts: [],
    },
    interrogatives: opts?.interrogatives ?? [],
    queued_inputs: opts?.queuedInputs ?? [],
    queue_revision: 0,
    fyi_updates: [],
    catalog: {
      facets: [{ name: "execute", description: "Execute" }],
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
  };
}

async function setupHarness(
  page: Page,
  opts?: {
    inProgress?: boolean;
    queuedInputs?: Array<{
      id: string;
      preview: string;
      queue_revision: number;
      image_count?: number;
    }>;
    promptDrafts?: Record<string, unknown>;
    includeSecondSession?: boolean;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  let socket: { send: (data: string) => void } | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      const respondOk = (data: unknown) => {
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      };

      if (req.type === "get_bootstrap") {
        respondOk({
          sessions: [
            {
              session_key: SESSION_KEY,
              host_id: "local",
              session_id: "fc-1",
              title: "Final Composer Checks",
              project_path: "/tmp/polytome",
              project_name: "polytome",
              lifecycle: "live",
              activity: opts?.inProgress ? "running" : "idle",
              active_model: "anthropic/claude-4",
              active_facet: "execute",
              updated_at: "2026-12-24T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
            ...(opts?.includeSecondSession
              ? [
                  {
                    session_key: SESSION_KEY_2,
                    host_id: "local",
                    session_id: "fc-2",
                    title: "Other Session",
                    project_path: "/tmp/polytome",
                    project_name: "polytome",
                    lifecycle: "live",
                    activity: "idle",
                    active_model: "anthropic/claude-4",
                    active_facet: "execute",
                    updated_at: "2026-12-23T23:59:00Z",
                    unread: false,
                    pinned: false,
                    pending_interrogatives: 0,
                  },
                ]
              : []),
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: opts?.promptDrafts ?? {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        });
        return;
      }

      if (req.type === "subscribe_session") {
        if (req.session_key === SESSION_KEY_2) {
          respondOk(
            makeSnapshot({
              sessionKey: SESSION_KEY_2,
              title: "Other Session",
              inProgress: false,
            }),
          );
          return;
        }
        respondOk(makeSnapshot(opts));
        return;
      }

      if (req.type === "session_evidence") {
        respondOk({ session_key: req.session_key ?? SESSION_KEY, entries: [] });
        return;
      }

      if (req.type === "send_prompt") {
        respondOk({
          client_draft_id: req.client_draft_id,
          disposition: opts?.inProgress ? "queued" : "accepted",
        });
        return;
      }

      respondOk({ applied: true });
    });
  });

  const pushSnapshot = (
    snapshotOpts: Parameters<typeof makeSnapshot>[0],
  ) => {
    if (!socket) throw new Error("WebSocket not connected");
    socket.send(
      JSON.stringify({
        event: {
          type: "session_snapshot_replaced",
          session_key: SESSION_KEY,
          reason: "resync",
          snapshot: makeSnapshot(snapshotOpts),
        },
      }),
    );
  };

  return {
    rpcCalls,
    callsOf: (type: string) => rpcCalls.filter((c) => c.type === type),
    pushSnapshot,
  };
}

async function installControllableImagePrep(page: Page) {
  await page.addInitScript(() => {
    const origArrayBuffer = Blob.prototype.arrayBuffer;
    const waiters: Array<() => void> = [];
    (window as unknown as Record<string, unknown>).__holdImagePrep = true;
    (window as unknown as Record<string, unknown>).__pendingImagePrepCount = 0;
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
        (window as unknown as Record<string, number>).__pendingImagePrepCount += 1;
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      return origArrayBuffer.call(this);
    };
  });
}

test("blocks Enter, Send button, and queue shortcut while image is preparing and keeps Send visible", async ({
  page,
}) => {
  await installControllableImagePrep(page);
  const { callsOf } = await setupHarness(page, {
    inProgress: true,
    queuedInputs: [
      { id: "q-1", preview: "Queued follow-up", queue_revision: 1 },
    ],
  });

  await page.goto("/?live=1");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // With an empty draft, active turn, and queued prompt, Steer pill replaces Stop and Send.
  await expect(page.locator("[data-composer-steer]:not([data-composer-steer-compact])")).toBeVisible();
  await expect(page.locator("[data-composer-stop]")).toHaveCount(0);
  await expect(page.locator("[data-composer-send]")).toHaveCount(0);
  await expect(page.locator("[data-submit-queued]")).toHaveCount(0);

  // Start preparing an image attachment (held in flight).
  await page.locator('input[type="file"]').setInputFiles({
    name: "screenshot.png",
    mimeType: "image/png",
    buffer: ONE_PX_PNG,
  });

  await expect(page.locator("[data-composer-image-pending]")).toHaveCount(1);

  // Send button stays visible (not replaced by full Stop) in preparing/disabled state.
  const sendBtn = page.locator("[data-composer-send]");
  await expect(sendBtn).toBeVisible();
  await expect(sendBtn).toBeDisabled();
  await expect(sendBtn).toHaveAttribute("data-preparing-images", "true");
  await expect(sendBtn).toHaveAttribute("aria-label", "Preparing image…");
  await expect(page.locator("[data-composer-steer-compact]")).toBeVisible();
  await expect(page.locator("[data-composer-steer-compact]")).toBeDisabled();

  // Empty-draft queue shortcut (Enter) must NOT trigger send-now confirmation while image is preparing.
  await composer.click();
  await page.keyboard.press("Enter");
  await expect(page.locator(".modal")).toHaveCount(0);
  expect(callsOf("send_prompt")).toHaveLength(0);

  // Typing text while image is still preparing keeps Send disabled and blocks Enter.
  await page.keyboard.type("Look at this screenshot");
  await expect(sendBtn).toBeDisabled();
  await expect(sendBtn).toHaveAttribute("data-preparing-images", "true");
  await page.keyboard.press("Enter");
  expect(callsOf("send_prompt")).toHaveLength(0);

  // Release image preparation; Send becomes enabled and submits both text and image.
  await page.evaluate(() => {
    (
      window as unknown as { __releaseImagePrep: () => void }
    ).__releaseImagePrep();
  });

  await expect(page.locator("[data-composer-image-pending]")).toHaveCount(0);
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);
  await expect(sendBtn).toBeEnabled();
  await expect(sendBtn).not.toHaveAttribute("data-preparing-images", "true");
  await expect(sendBtn).toHaveAttribute("aria-label", "Queue");

  await composer.click();
  await page.keyboard.press("Enter");
  await expect.poll(() => callsOf("send_prompt").length).toBe(1);
  const sent = callsOf("send_prompt")[0];
  expect(sent.text).toBe("Look at this screenshot");
  expect(Array.isArray(sent.images)).toBe(true);
  expect((sent.images as unknown[]).length).toBe(1);
});

test("disposed composer with in-flight attach does not overwrite a newer draft", async ({
  page,
}) => {
  await installControllableImagePrep(page);
  const { callsOf } = await setupHarness(page, {
    inProgress: false,
    includeSecondSession: true,
  });

  await page.goto("/?live=1");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // Type an initial draft and start an async image attachment that stays in flight.
  await composer.click();
  await page.keyboard.type("stale draft");
  await page.locator('input[type="file"]').setInputFiles({
    name: "stale.png",
    mimeType: "image/png",
    buffer: ONE_PX_PNG,
  });
  await expect(page.locator("[data-composer-image-pending]")).toHaveCount(1);

  // Switch to another session (unmounting/disposing the first Composer instance) and switch back.
  await page
    .locator(`.session.row[data-session-id="${SESSION_KEY_2}"]`)
    .click();
  await expect(
    page.locator(`.session.row[data-session-id="${SESSION_KEY_2}"]`),
  ).toHaveClass(/chosen/);
  await expect(composer).toHaveText("");

  // Return to the original session so a fresh Composer instance mounts.
  await page
    .locator(`.session.row[data-session-id="${SESSION_KEY}"]`)
    .click();
  await expect(
    page.locator(`.session.row[data-session-id="${SESSION_KEY}"]`),
  ).toHaveClass(/chosen/);
  await expect(composer).toBeVisible();

  // Replace the draft in the newly mounted Composer with newer content.
  await composer.click();
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+A" : "Control+A",
  );
  await page.keyboard.type("fresh newer draft");
  await expect(composer).toHaveText("fresh newer draft");

  // Release the disposed Composer's in-flight image preparation.
  await page.evaluate(() => {
    (
      window as unknown as { __releaseImagePrep: () => void }
    ).__releaseImagePrep();
  });
  await page.waitForTimeout(250);

  // Newer draft must remain intact in DOM and canonical Rust store writes (with no localStorage dual-write).
  await expect(composer).toHaveText("fresh newer draft");
  await expect(page.locator("[data-composer-image]")).toHaveCount(0);
  const storedLocal = await page.evaluate((key) => {
    return localStorage.getItem("pt:draft:" + key);
  }, SESSION_KEY);
  expect(storedLocal).toBeNull();

  const draftWrites = callsOf("put_client_store_entry").filter(
    (c) => c.namespace === "prompt_drafts" && c.key === SESSION_KEY,
  );
  expect(draftWrites.length).toBeGreaterThan(0);
  const lastWrite = draftWrites[draftWrites.length - 1] as {
    value: { parts: unknown[]; images: unknown[] };
  };
  expect(lastWrite.value.parts).toEqual(["fresh newer draft"]);
  expect(lastWrite.value.images).toEqual([]);
});

test("comment chip remove button has descriptive aria-label", async ({
  page,
}) => {
  await setupHarness(page, {
    inProgress: false,
    promptDrafts: {
      [SESSION_KEY]: {
        parts: [
          {
            uid: "ref-1",
            sessionKey: SESSION_KEY,
            source: "file",
            pane: "session:" + SESSION_KEY,
            title: "src/app.ts:42",
            text: "const value = 42;",
            note: "",
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
          " please check this",
        ],
        images: [],
      },
    },
  });
  await page.goto("/?live=1");

  const removeBtn = page.getByRole("button", {
    name: "Remove reference: src/app.ts:42",
  });
  await expect(removeBtn).toBeVisible();
  await expect(removeBtn).toHaveAttribute(
    "aria-label",
    "Remove reference: src/app.ts:42",
  );
});
