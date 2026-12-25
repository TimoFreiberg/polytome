import { test, expect, type Page } from "@playwright/test";

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    session_key: "local:sess-1",
    host_id: "local",
    session_id: "sess-1",
    title: "Atlas Session",
    project_path: "/tmp/atlas",
    lifecycle: "live",
    activity: "idle",
    active_model: "Model",
    active_facet: "execute",
    updated_at: "2026-12-19T00:00:00Z",
    unread: false,
    pinned: false,
    pending_interrogatives: 0,
    ...overrides,
  };
}

function makeTranscriptTurn(turnId: string, promptId: string, answer: string) {
  return {
    kind: "turn",
    turn_id: turnId,
    prompt_id: promptId,
    user_prompt: { text: "Update the docs" },
    pre_answer_prose: [],
    activity_groups: [],
    final_answer_markdown: answer,
    completion: { state: "completed_collapsed" },
  };
}

async function setupMockBridge(
  page: Page,
  opts: {
    sessions: Array<Record<string, unknown>>;
    archivedRecent?: Array<Record<string, unknown>>;
    transcript?: Array<Record<string, unknown>>;
    evidence?: Array<Record<string, unknown>>;
    todos?: Array<Record<string, unknown>>;
    onResume?: (
      req: Record<string, unknown>,
      sendEvent: (ev: Record<string, unknown>) => void,
    ) => Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }>;
    onUndoArchive?: (
      req: Record<string, unknown>,
      sendEvent: (ev: Record<string, unknown>) => void,
    ) => Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }>;
  },
) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  let pushEvent: ((event: Record<string, unknown>) => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    const sendEvent = (event: Record<string, unknown>) => {
      ws.send(JSON.stringify({ event }));
    };
    pushEvent = sendEvent;

    ws.onMessage(async (raw) => {
      const parsed = JSON.parse(String(raw));
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;
      rpcCalls.push(req);

      if (req.type === "resume_session" && opts.onResume) {
        const res = await opts.onResume(req, sendEvent);
        ws.send(JSON.stringify({ id, res }));
        return;
      }

      if (req.type === "undo_archive_session" && opts.onUndoArchive) {
        const res = await opts.onUndoArchive(req, sendEvent);
        ws.send(JSON.stringify({ id, res }));
        return;
      }

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: opts.sessions,
          archived_recent: opts.archivedRecent ?? [],
          slash_commands: [],
          hosts: [],
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/atlas",
            cwd: "/tmp/atlas",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: opts.transcript ?? [],
          interrogatives: [],
          attached: {
            jobs: [],
            todos: opts.todos ?? [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "session_evidence") {
        data = { entries: opts.evidence ?? [] };
      } else if (req.type === "fs_list") {
        data = { entries: [] };
      } else if (req.type === "fs_read") {
        data = {
          path: req.rel_path ?? "docs/notes.md",
          content: "# Atlas Notes\n\nSome **bold** text.\n",
          mtime_ms: 1,
          truncated: false,
          binary: false,
        };
      } else if (req.type === "diff_summary") {
        data = { vcs: "git", files: [], truncated: false };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  return {
    rpcCalls,
    sendEvent: (event: Record<string, unknown>) => {
      if (!pushEvent) throw Error("WebSocket bridge not connected");
      pushEvent(event);
    },
  };
}

test.describe("UX FR batch (#11, #21, #22, #23)", () => {
  test("FR #11: opening a .md file defaults to editable live mode and allows switching to source and read", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await setupMockBridge(page, { sessions: [makeSession()] });
    await page.goto("/");
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/notes.md", pin: true },
        }),
      );
    });

    const liveBtn = page.locator('[data-md-mode="live"]');
    const readBtn = page.locator('[data-md-mode="read"]');
    const sourceBtn = page.locator('[data-md-mode="source"]');
    const editorHost = page.locator(
      '[data-file-path="docs/notes.md"] [data-cm-editor]',
    );

    await expect(liveBtn).toHaveAttribute("aria-pressed", "true");
    await expect(readBtn).toHaveAttribute("aria-pressed", "false");
    await expect(sourceBtn).toHaveAttribute("aria-pressed", "false");
    await expect(editorHost).toBeVisible();
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    await sourceBtn.click();
    await expect(sourceBtn).toHaveAttribute("aria-pressed", "true");
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "source");

    await readBtn.click();
    await expect(readBtn).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.locator('[data-markdown-view][data-md-path="docs/notes.md"]'),
    ).toBeVisible();
  });

  test("FR #21 & #22: wider transcript column uses --thread-max-width and Edited N files card omits verbose copy", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await setupMockBridge(page, {
      sessions: [makeSession()],
      transcript: [
        makeTranscriptTurn("t1", "p1", "Updated two files."),
      ],
      evidence: [
        {
          kind: "edit",
          abs_path: "/tmp/atlas/src/a.ts",
          turn_index: 0,
          prompt_id: "p1",
          call_id: "c1",
          diff_preview: {
            lines: [{ kind: "add", text: "export const a = 1;" }],
            added_lines: 1,
            removed_lines: 0,
            omitted_line_count: 0,
          },
        },
        {
          kind: "write",
          abs_path: "/tmp/atlas/src/b.ts",
          turn_index: 0,
          prompt_id: "p1",
          call_id: "c2",
          diff_preview: {
            lines: [{ kind: "add", text: "export const b = 2;" }],
            added_lines: 1,
            removed_lines: 0,
            omitted_line_count: 0,
          },
        },
      ],
      todos: [
        { id: "1", title: "Verify layout", status: "in_progress" },
      ],
    });

    await page.goto("/");
    const card = page.locator("[data-turn-edits-card]").first();
    await expect(card).toBeVisible();
    await expect(card).toContainText("Edited 2 files");
    await expect(card).not.toContainText("(via tools)");
    await expect(card).not.toContainText("read-only");
    await expect(card).not.toContainText("Shell edits excluded");

    const widths = await page.evaluate(() => {
      const prose = document.querySelector(".prose")?.getBoundingClientRect().width ?? 0;
      const compose = document.querySelector(".compose")?.getBoundingClientRect().width ?? 0;
      const todoBar = document.querySelector(".todo-bar")?.getBoundingClientRect().width ?? 0;
      const foot = document.querySelector(".foot")?.getBoundingClientRect().width ?? 0;
      return { prose, compose, todoBar, foot };
    });

    // All transcript column elements share --thread-max-width (768px / 48rem).
    expect(widths.prose).toBeGreaterThanOrEqual(760);
    expect(widths.prose).toBeLessThanOrEqual(769);
    expect(widths.compose).toBeGreaterThanOrEqual(760);
    expect(widths.compose).toBeLessThanOrEqual(769);
    expect(widths.todoBar).toBeGreaterThanOrEqual(760);
    expect(widths.todoBar).toBeLessThanOrEqual(769);
    expect(widths.foot).toBeGreaterThanOrEqual(720);
    expect(widths.foot).toBeLessThanOrEqual(769);
  });

  test("FR #23: selecting a stopped session auto-fires resume_session once and clears banner when live", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const firstLive = makeSession({
      session_key: "local:live-1",
      session_id: "live-1",
      title: "Live Session",
      lifecycle: "live",
    });
    const stoppedSummary = makeSession({
      session_key: "local:stopped-1",
      session_id: "stopped-1",
      title: "Stopped Session",
      lifecycle: "stopped",
    });
    const liveSummary = { ...stoppedSummary, lifecycle: "live" };

    const { rpcCalls } = await setupMockBridge(page, {
      sessions: [firstLive, stoppedSummary],
      onResume: async (_req, sendEvent) => {
        await resumeGate;
        sendEvent({
          type: "sessions_updated",
          sessions: [firstLive, liveSummary],
          archived_recent: [],
        });
        return { ok: true, data: { session: liveSummary } };
      },
    });

    await page.goto("/");
    await expect(page.locator("[data-composer]")).toBeVisible();
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(0);

    await page.locator(".session", { hasText: "Stopped Session" }).click();

    const banner = page.locator(".stopped-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Starting session…");
    await expect(banner.locator("button")).toHaveCount(0);

    await expect
      .poll(() => rpcCalls.filter((r) => r.type === "resume_session").length)
      .toBe(1);

    releaseResume();
    await expect(banner).toHaveCount(0);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(1);
  });

  test("FR #23: failed auto-resume shows error and Retry without infinite retry loop", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    let attempt = 0;
    const firstLive = makeSession({
      session_key: "local:live-1",
      session_id: "live-1",
      title: "Live Session",
      lifecycle: "live",
    });
    const stoppedSummary = makeSession({
      session_key: "local:stopped-err",
      session_id: "stopped-err",
      title: "Flaky Stopped Session",
      lifecycle: "stopped",
    });
    const liveSummary = { ...stoppedSummary, lifecycle: "live" };

    const { rpcCalls } = await setupMockBridge(page, {
      sessions: [firstLive, stoppedSummary],
      onResume: async (_req, sendEvent) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            error: { code: "daemon_start_failed", message: "daemon binary missing" },
          };
        }
        sendEvent({
          type: "sessions_updated",
          sessions: [firstLive, liveSummary],
          archived_recent: [],
        });
        return { ok: true, data: { session: liveSummary } };
      },
    });

    await page.goto("/");
    await expect(page.locator("[data-composer]")).toBeVisible();
    await page.locator(".session", { hasText: "Flaky Stopped Session" }).click();

    const banner = page.locator(".stopped-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Session stopped");
    await expect(banner).toContainText("daemon binary missing");
    const retryBtn = banner.getByRole("button", { name: "Retry", exact: true });
    await expect(retryBtn).toBeVisible();

    // Wait briefly to confirm no infinite retry loop occurs.
    await page.waitForTimeout(300);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(1);

    // Clicking Retry triggers one more resume_session and recovers.
    await retryBtn.click();
    await expect(banner).toHaveCount(0);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(2);
  });

  test("FR #23: mounting or restoring a stopped session without explicit selection does not auto-resume", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const bootStopped = makeSession({
      session_key: "local:stopped-boot",
      session_id: "stopped-boot",
      title: "Boot Stopped Session",
      lifecycle: "stopped",
    });
    const restoredStopped = makeSession({
      session_key: "local:archived-1",
      session_id: "archived-1",
      title: "Restored Stopped Session",
      lifecycle: "stopped",
    });

    const { rpcCalls } = await setupMockBridge(page, {
      sessions: [bootStopped],
      archivedRecent: [
        {
          undo_token: "undo-1",
          session_key: "local:archived-1",
          host_id: "local",
          session_id: "archived-1",
          title: "Restored Stopped Session",
          project_path: "/tmp/atlas",
          archived_at: "2026-12-19T00:00:00Z",
          stop_outcome: "stopped",
        },
      ],
      onUndoArchive: async () => ({
        ok: true,
        data: {
          sessions: [bootStopped, restoredStopped],
          archived_recent: [],
        },
      }),
    });

    await page.goto("/");

    const banner = page.locator(".stopped-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Session stopped");
    await expect(
      banner.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(200);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(0);

    // Restoring an archived session selects it without auto-resuming.
    await page.locator("[data-sidebar-filter-trigger]").click();
    await page.locator("[data-filter-archived]").click();
    const dialog = page.getByRole("dialog", { name: "Archive" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /Restored Stopped Session/ }).click();

    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Session stopped");
    await expect(
      banner.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(200);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(0);
  });

  test("FR #23: stopped -> live -> stopped without changing panes shows Session stopped and Resume", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const firstLive = makeSession({
      session_key: "local:live-1",
      session_id: "live-1",
      title: "Live Session",
      lifecycle: "live",
    });
    const stoppedSummary = makeSession({
      session_key: "local:stopped-flap",
      session_id: "stopped-flap",
      title: "Flapping Session",
      lifecycle: "stopped",
    });
    const liveSummary = { ...stoppedSummary, lifecycle: "live" };

    const { rpcCalls, sendEvent } = await setupMockBridge(page, {
      sessions: [firstLive, stoppedSummary],
      onResume: async (_req, push) => {
        push({
          type: "sessions_updated",
          sessions: [firstLive, liveSummary],
          archived_recent: [],
        });
        return { ok: true, data: { session: liveSummary } };
      },
    });

    await page.goto("/");
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.locator(".session", { hasText: "Flapping Session" }).click();
    const banner = page.locator(".stopped-banner");
    await expect(banner).toHaveCount(0);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(1);

    // Session stops again while still selected in the same pane.
    sendEvent({
      type: "sessions_updated",
      sessions: [firstLive, stoppedSummary],
      archived_recent: [],
    });

    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Session stopped");
    await expect(banner).not.toContainText("Starting session…");
    await expect(
      banner.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(200);
    expect(rpcCalls.filter((r) => r.type === "resume_session")).toHaveLength(1);
  });
});
