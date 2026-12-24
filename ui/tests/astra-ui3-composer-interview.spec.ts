import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

const BASE_HEADER = {
  title: "Audit UI3 Session",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/proj-a",
  project_cwd: "/tmp/proj-a",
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

function makeSummary(
  sessionKey: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    session_key: sessionKey,
    host_id: "local",
    remote_host_label: null,
    session_id: sessionKey.split(":")[1] || "s1",
    project_path: "/tmp/proj-a",
    project_name: "proj-a",
    title: "Audit UI3 Session",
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
    ...overrides,
  };
}

function makeSnapshot(
  sessionKey: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    session_key: sessionKey,
    daemon_epoch: "epoch-1",
    cursor: "1",
    header: BASE_HEADER,
    transcript: [],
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
    catalog: EMPTY_CATALOG,
    ...overrides,
  };
}

test("H2: restoring stashed recall draft swaps payloads losslessly and restoring rejected prompt preserves current draft when stash exists", async ({
  page,
}) => {
  const sessionKey = "local:h2-1";
  const initialDraft = {
    parts: [
      "Current draft text ",
      {
        kind: "paste",
        uid: "paste-1",
        text: "line 1\nline 2\nline 3\nline 4\nline 5",
        lines: 5,
      },
    ],
    images: [
      {
        media_type: "image/png",
        data_base64:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      },
    ],
    recall_stash: {
      parts: ["Stashed recall draft"],
      images: [],
    },
    failed_prompt: {
      payload: {
        parts: ["Rejected first prompt"],
        images: [],
      },
      error: "Failed to start session",
    },
  };

  await page.addInitScript(
    ({ key, draft }) => {
      window.localStorage.setItem("pt:draft:" + key, JSON.stringify(draft));
    },
    { key: sessionKey, draft: initialDraft },
  );

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(sessionKey)],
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
        data = makeSnapshot(sessionKey);
      } else if (req.type === "session_evidence") {
        data = { session_key: sessionKey, entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [], notice: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();
  await expect(composer).toContainText("Current draft text");
  await expect(page.locator("[data-paste-chip]")).toHaveCount(1);
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);

  // 1. Clicking Restore draft swaps current (text + paste + image) with recall_stash.
  await page.locator("[data-restore-stashed-draft]").click();
  await expect(composer).toHaveText("Stashed recall draft");
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();
  await expect(page.locator("[data-composer-image]")).toHaveCount(0);

  // Clicking Restore draft again brings back Current draft text + paste + image intact!
  await page.locator("[data-restore-stashed-draft]").click();
  await expect(composer).toContainText("Current draft text");
  await expect(page.locator("[data-paste-chip]")).toHaveCount(1);
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();

  // 2. With BOTH recall_stash and non-empty current draft present, restoring rejected prompt
  // preserves the current draft in the recovery slot instead of discarding it!
  await page.locator("[data-restore-rejected-prompt]").click();
  await expect(composer).toHaveText("Rejected first prompt");
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();
  await expect(page.locator("[data-rejected-first-prompt]")).toBeVisible();

  // Clicking Restore rejected prompt again recovers the displaced current draft (with paste & image)!
  await page.locator("[data-restore-rejected-prompt]").click();
  await expect(composer).toContainText("Current draft text");
  await expect(page.locator("[data-paste-chip]")).toHaveCount(1);
  await expect(page.locator("[data-composer-image]")).toHaveCount(1);
});

test("H3: retargeting a draft clears sharedHistory, notices, reverse-search, and ignores stale history responses", async ({
  page,
}) => {
  const pendingHistoryResolvers: Array<{
    path: string;
    resolve: (data: { entries: string[]; notice: string | null }) => void;
  }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (req.type === "get_prompt_history") {
        pendingHistoryResolvers.push({
          path: req.project_path,
          resolve: (data) => {
            ws.send(JSON.stringify({ id, res: { ok: true, data } }));
          },
        });
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary("local:proj-a-ref", {
              project_path: "/tmp/proj-a",
              project_name: "proj-a",
            }),
            makeSummary("ssh:remote-box:proj-b-ref", {
              host_id: "ssh:remote-box",
              remote_host_label: "remote-box",
              project_path: "/srv/proj-b",
              project_name: "proj-b",
            }),
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [
            {
              host_id: "local",
              label: "Local",
              connected: true,
            },
            {
              host_id: "ssh:remote-box",
              label: "remote-box",
              connected: true,
            },
          ],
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
        data = makeSnapshot(req.session_key);
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "list_recent_projects") {
        data = {
          projects: [
            { path: "/tmp/proj-a", name: "proj-a", host_id: "local" },
            {
              path: "/srv/proj-b",
              name: "proj-b",
              host_id: "ssh:remote-box",
              remote_host_label: "remote-box",
            },
          ],
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // Open a new draft session (Cmd+N) targeting local /tmp/proj-a.
  await composer.click();
  await page.keyboard.press("Meta+KeyN");
  const projectBtn = page.locator("[data-composer-project]");
  await expect(projectBtn).toBeVisible();
  await expect(projectBtn).toHaveText("proj-a");

  // Wait for /tmp/proj-a history request and resolve it.
  await expect
    .poll(() => pendingHistoryResolvers.some((r) => r.path === "/tmp/proj-a"))
    .toBe(true);
  while (pendingHistoryResolvers.length > 0) {
    pendingHistoryResolvers.shift()!.resolve({
      entries: ["projA-confidential-prompt"],
      notice: "Notice from projA",
    });
  }

  // Open reverse search (Ctrl+R), resolve its projA history request, and confirm projA history & notice are visible.
  await composer.focus();
  await page.keyboard.press("Control+r");
  const searchBox = page.locator("[data-prompt-history-search]");
  await expect(searchBox).toBeVisible();
  await expect
    .poll(() => pendingHistoryResolvers.some((r) => r.path === "/tmp/proj-a"))
    .toBe(true);
  while (pendingHistoryResolvers.length > 0) {
    pendingHistoryResolvers.shift()!.resolve({
      entries: ["projA-confidential-prompt"],
      notice: "Notice from projA",
    });
  }
  await expect(searchBox).toContainText("projA-confidential-prompt");
  await expect(searchBox).toContainText("Notice from projA");

  // Retarget the draft to remote /srv/proj-b!
  await projectBtn.click();
  const dialog = page.getByRole("dialog", { name: "Open project" });
  await expect(dialog).toBeVisible();
  await page.getByLabel("Device or host").click();
  await page.getByRole("option", { name: /remote-box/i }).click();
  await page.getByLabel("Search projects or enter path").fill("/srv/proj-b");
  const targetOption = page.locator(
    '[data-project-option="ssh:remote-box:/srv/proj-b"]',
  );
  await expect(targetOption).toBeVisible();
  await targetOption.click();
  await expect(dialog).toHaveCount(0);
  await expect(projectBtn).toHaveText("proj-b · remote-box");

  // Reverse search must immediately close on retargeting.
  await expect(searchBox).toHaveCount(0);

  // Resolve any stale in-flight /tmp/proj-a history requests AFTER retargeting.
  while (pendingHistoryResolvers.length > 0) {
    pendingHistoryResolvers.shift()!.resolve({
      entries: ["projA-late-stale-prompt"],
      notice: "Stale projA notice",
    });
  }

  // Re-open reverse search in remote proj-b: neither projA entry nor notice may leak!
  await composer.focus();
  await page.keyboard.press("Control+r");
  await expect(searchBox).toBeVisible();
  await expect(searchBox).not.toContainText("projA-confidential-prompt");
  await expect(searchBox).not.toContainText("projA-late-stale-prompt");
  await expect(searchBox).not.toContainText("Notice from projA");
  await expect(searchBox).not.toContainText("Stale projA notice");
});

test("H4: changeQueue captures immutable itemId before await even when queued_inputs mutates concurrently", async ({
  page,
}) => {
  const sessionKey = "local:h4-1";
  let socket: WebSocketRoute | undefined;
  let resolveDequeue: ((data: unknown) => void) | undefined;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (req.type === "dequeue_newest_prompt") {
        resolveDequeue = (data) => {
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        };
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary(sessionKey, {
              activity: {
                turn_in_flight: true,
                active_job_count: 0,
                active_service_count: 0,
                waiting_interrogative: null,
                unread_completion: false,
                discreet_error: null,
              },
            }),
          ],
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
        data = makeSnapshot(sessionKey, {
          queued_inputs: [
            {
              id: "q-1",
              queue_revision: 1,
              preview: "First queued prompt",
              images_count: 0,
            },
          ],
        });
      } else if (req.type === "session_evidence") {
        data = { session_key: sessionKey, entries: [] };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [], notice: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  await expect(page.getByLabel("Edit queued prompt")).toBeVisible();
  await page.getByLabel("Edit queued prompt").click();
  await expect.poll(() => Boolean(resolveDequeue)).toBe(true);

  // Mutate queued_inputs in-place via a live session_snapshot_replaced while dequeue_newest_prompt is in flight!
  socket!.send(
    JSON.stringify({
      event: {
        type: "session_snapshot_replaced",
        session_key: sessionKey,
        reason: "resync",
        snapshot: makeSnapshot(sessionKey, {
          cursor: "2",
          queued_inputs: [
            {
              id: "q-2",
              queue_revision: 2,
              preview: "Mutated concurrent queued prompt",
              images_count: 0,
            },
          ],
        }),
      },
    }),
  );
  await expect(page.locator("[data-queued-tray]")).toContainText(
    "Mutated concurrent queued prompt",
  );

  // Now resolve the dequeue RPC for q-1.
  resolveDequeue!({
    applied: true,
    dequeued_item: {
      id: "q-1",
      content: "First queued prompt",
      images: [],
    },
  });

  // Composer must receive q-1 cleanly without a false "Withdrawal unconfirmed" error!
  await expect(page.locator("[data-composer]")).toHaveText("First queued prompt");
  await expect(page.locator(".compose .notice")).toHaveCount(0);
});

test("H5, M10, M11: interview fingerprint remounts on semantic change, persists feedback, flushes on unmount, and clears immediately on submit with colon-safe key", async ({
  page,
}) => {
  const s1 = "local:iv-1";
  const s2 = "local:iv-2";
  const colonReqId = "req:colon:99";
  let socket: WebSocketRoute | undefined;
  const storeWrites: Array<{ namespace: string; key: string; value: unknown }> =
    [];

  const planV1 = {
    id: colonReqId,
    kind: "plan_handoff",
    question: "Review Plan V1",
    payload: {
      title: "Plan V1",
      plan_text: "Step 1: Deploy V1",
    },
  };
  const planV2SameId = {
    id: colonReqId,
    kind: "plan_handoff",
    question: "Review Plan V2",
    payload: {
      title: "Plan V2",
      plan_text: "Step 1: Completely different Plan V2",
    },
  };

  let currentInterrogative: Record<string, unknown> | null = planV1;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            makeSummary(s1, { title: "Interview Session 1" }),
            makeSummary(s2, { title: "Other Session 2" }),
          ],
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
        data = makeSnapshot(req.session_key, {
          interrogatives:
            req.session_key === s1 && currentInterrogative
              ? [currentInterrogative]
              : [],
        });
      } else if (req.type === "session_evidence") {
        data = { session_key: req.session_key, entries: [] };
      } else if (req.type === "put_client_store_entry") {
        storeWrites.push({
          namespace: req.namespace,
          key: req.key,
          value: req.value,
        });
        data = { saved: true };
      } else if (req.type === "respond_interrogative") {
        currentInterrogative = null;
        data = { applied: true };
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        // Immediately clear interrogatives so Interview unmounts right away!
        ws.send(
          JSON.stringify({
            event: {
              type: "session_snapshot_replaced",
              session_key: s1,
              reason: "resync",
              snapshot: makeSnapshot(s1, { cursor: "9", interrogatives: [] }),
            },
          }),
        );
        return;
      } else if (req.type === "get_prompt_history") {
        data = { entries: [], notice: null };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  const feedbackBox = page.locator(
    '.interview textarea[placeholder="Feedback on the plan"]',
  );
  await expect(feedbackBox).toBeVisible();

  // M10 + M11: type feedback and IMMEDIATELY navigate away (<180ms) so unmount must flush mirror!
  await feedbackBox.fill("Please add canary check before prod");
  await page.locator("aside.sidebar button", { hasText: "Other Session 2" }).click();
  await expect(page.locator("[data-composer]")).toBeVisible();

  // Verify the backend mirror flushed with the colon-safe JSON array key!
  const expectedKey = JSON.stringify([s1, colonReqId]);
  await expect
    .poll(() =>
      storeWrites.some(
        (w) =>
          w.namespace === "interview_drafts" &&
          w.key === expectedKey &&
          typeof w.value === "object" &&
          w.value !== null &&
          (w.value as { feedback?: string }).feedback ===
            "Please add canary check before prod",
      ),
    )
    .toBe(true);

  // M10: navigate back to s1 -> feedback is restored!
  await page
    .locator("aside.sidebar button", { hasText: "Interview Session 1" })
    .click();
  await expect(feedbackBox).toHaveValue("Please add canary check before prod");

  // H5: push a semantic payload change with the SAME req.id -> Session remounts Interview cleanly
  // and does NOT carry over stale feedback from Plan V1!
  currentInterrogative = planV2SameId;
  socket!.send(
    JSON.stringify({
      event: {
        type: "session_snapshot_replaced",
        session_key: s1,
        reason: "resync",
        snapshot: makeSnapshot(s1, {
          cursor: "5",
          interrogatives: [planV2SameId],
        }),
      },
    }),
  );
  await expect(page.locator(".interview")).toContainText(
    "Completely different Plan V2",
  );
  await expect(feedbackBox).toHaveValue("");

  // M11: type new feedback for Plan V2 and submit -> server immediately unmounts Interview,
  // and mirrorDraft(null) MUST still be sent immediately without being cancelled!
  await feedbackBox.fill("Looks good with minor tweak");
  const writesBeforeSubmit = storeWrites.length;
  await page.getByRole("button", { name: "Request changes" }).click();
  await expect(page.locator(".interview")).toHaveCount(0);

  await expect
    .poll(() =>
      storeWrites
        .slice(writesBeforeSubmit)
        .some(
          (w) =>
            w.namespace === "interview_drafts" &&
            w.key === expectedKey &&
            w.value === null,
        ),
    )
    .toBe(true);
});

test("Slice 4 (#2 + #8): lossless recall_stash lifecycle and failed draft write retry UI", async ({
  page,
}) => {
  const sessionKey = "local:slice4-recall";
  let failNextDraftWrite = false;
  const storeWrites: Array<{ namespace: string; key: string; value: unknown }> =
    [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (req.type === "put_client_store_entry") {
        storeWrites.push({
          namespace: req.namespace,
          key: req.key,
          value: req.value,
        });
        if (failNextDraftWrite && req.namespace === "prompt_drafts") {
          failNextDraftWrite = false;
          ws.send(
            JSON.stringify({
              id,
              res: {
                ok: false,
                error: { code: "store_error", message: "Simulated disk full" },
              },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data: { saved: true } } }));
        return;
      }
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary(sessionKey)],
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
        data = makeSnapshot(sessionKey);
      } else if (req.type === "session_evidence") {
        data = { session_key: sessionKey, entries: [] };
      } else if (req.type === "get_prompt_history") {
        data = { entries: ["Older history prompt", "Latest history prompt"], notice: null };
      } else if (req.type === "send_prompt") {
        data = {
          client_draft_id: req.client_draft_id,
          disposition: "accepted",
        };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  const composer = page.locator("[data-composer]");
  await expect(composer).toBeVisible();

  // Type nonempty draft -> press ArrowUp -> stashes into durable recall_stash
  await composer.click();
  await page.keyboard.type("My original work");
  await expect(composer).toContainText("My original work");

  await page.keyboard.press("ArrowUp");
  await expect(composer).toContainText("Latest history prompt");
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();

  // ArrowDown past newest restores original draft and clears recall_stash
  await page.keyboard.press("ArrowDown");
  await expect(composer).toContainText("My original work");
  await expect(page.locator("[data-stashed-draft]")).toHaveCount(0);

  // Press ArrowUp again and edit -> keeps recall_stash; subsequent ArrowUp MUST NOT start recall
  await page.keyboard.press("ArrowUp");
  await expect(composer).toContainText("Latest history prompt");
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();
  await page.keyboard.type(" edited");
  await expect(composer).toContainText("Latest history prompt edited");

  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  // Must still be the edited recalled prompt, NOT "Older history prompt"
  await expect(composer).toContainText("Latest history prompt edited");
  await expect(page.locator("[data-stashed-draft]")).toBeVisible();

  // Submit promotes recall_stash cleanly back into the composer
  await page.keyboard.press("Enter");
  await expect(composer).toContainText("My original work");
  await expect(page.locator("[data-stashed-draft]")).toHaveCount(0);

  // Failed draft write shows retry UI and clicking Retry save clears it
  failNextDraftWrite = true;
  await composer.click();
  await page.keyboard.type(" plus more");
  await expect(page.locator("[data-draft-save-error]")).toBeVisible();
  await expect(page.locator("[data-draft-save-error]")).toContainText(
    "Simulated disk full",
  );
  await page.locator("[data-retry-draft-save]").click();
  await expect(page.locator("[data-draft-save-error]")).toHaveCount(0);
});
