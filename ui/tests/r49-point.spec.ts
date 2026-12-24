import { test, expect, type Page } from "@playwright/test";

async function terminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.querySelector("[data-terminal-viewport]") as
      | (HTMLElement & { __ptGetTerminalText?: () => string })
      | null;
    return el?.__ptGetTerminalText?.() ?? "";
  });
}

async function setupMockSession(
  page: Page,
  opts: {
    sessionId: string;
    title: string;
    transcriptText?: string;
    terminalScrollback?: string;
  },
) {
  let terminalAlive = false;
  await page.routeWebSocket(/\/api\/bridge/, (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [
            {
              session_key: `local:${opts.sessionId}`,
              host_id: "local",
              session_id: opts.sessionId,
              title: opts.title,
              project_path: `/tmp/${opts.sessionId}-proj`,
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-24T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return reply({
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: `/tmp/${opts.sessionId}-proj`,
            cwd: `/tmp/${opts.sessionId}-proj`,
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: opts.transcriptText
            ? [
                {
                  kind: "turn",
                  turn_id: `turn-${opts.sessionId}-1`,
                  generation: 1,
                  prompt_id: `p-${opts.sessionId}-1`,
                  user_prompt: {
                    text: "Review this section",
                    images_count: 0,
                    attachments: [],
                  },
                  activity_groups: [],
                  pre_answer_prose: [],
                  final_answer_markdown: opts.transcriptText,
                  completion: {
                    state: "completed_collapsed",
                    duration_ms: 100,
                  },
                },
              ]
            : [],
          interrogatives: [],
          attached: {
            jobs: [],
            todos: [],
            surfaces: [],
            flags: [],
            artifacts: [],
          },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "terminal_list") {
        return reply({
          terminals: terminalAlive
            ? [
                {
                  terminal_id: `term-${opts.sessionId}-1`,
                  stream_name: `term-stream-${opts.sessionId}-1`,
                  cwd: `/tmp/${opts.sessionId}-proj`,
                  cols: 80,
                  rows: 24,
                  alive: true,
                },
              ]
            : [],
        });
      }
      if (req.type === "terminal_create") {
        terminalAlive = true;
        return reply({
          terminal_id: `term-${opts.sessionId}-1`,
          stream_name: `term-stream-${opts.sessionId}-1`,
          cwd: `/tmp/${opts.sessionId}-proj`,
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        return reply({
          terminal: {
            terminal_id: `term-${opts.sessionId}-1`,
            stream_name: `term-stream-${opts.sessionId}-1`,
            cwd: `/tmp/${opts.sessionId}-proj`,
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from(
            opts.terminalScrollback ?? "",
            "utf8",
          ).toString("base64"),
          scrollback_seq: 1,
        });
      }
      if (
        req.type === "terminal_write" ||
        req.type === "terminal_resize" ||
        req.type === "terminal_close"
      ) {
        return reply({ ok: true });
      }
      if (req.type === "put_client_store_entry") return reply({ saved: true });
      if (req.type === "get_prompt_history") return reply({ entries: [] });
      return reply();
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  const row = page.locator(".session", { hasText: opts.title });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();
}

test("Command-palette Refer while editing a reference note preserves the typed comment", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockSession(page, {
    sessionId: "sess-r49-note",
    title: "R49 Preserve Note",
    transcriptText: "EDIT_NOTE_QUOTE is the paragraph being annotated.",
  });

  // 1. Select text in the transcript and open the reference comment editor.
  const para = page
    .locator(".markdown p", { hasText: "EDIT_NOTE_QUOTE" })
    .first();
  await expect(para).toBeVisible({ timeout: 5_000 });
  const pBox = await para.boundingBox();
  expect(pBox).not.toBeNull();
  await page.mouse.move(pBox!.x + 2, pBox!.y + pBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(pBox!.x + 180, pBox!.y + pBox!.height / 2, {
    steps: 6,
  });
  await page.mouse.up();

  const commentBtn = page.locator(".pin .pin-comment");
  await expect(commentBtn).toBeVisible({ timeout: 5_000 });
  await commentBtn.click();

  const commentInput = page.locator(
    '.pin textarea[aria-label="Reference comment"]',
  );
  await expect(commentInput).toBeVisible({ timeout: 5_000 });
  await commentInput.fill("Keep this typed review note");

  // 2. Open command palette and invoke Refer via keyboard while editing the note.
  const modKey = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modKey}+KeyK`);
  const paletteInput = page
    .locator("[data-palette-input], .palette-input")
    .first();
  await expect(paletteInput).toBeVisible({ timeout: 5_000 });
  await paletteInput.fill("refer");
  const referOption = page
    .locator('[data-palette-item="action:refer"]')
    .first();
  await expect(referOption).toBeVisible({ timeout: 5_000 });
  await paletteInput.press("Enter");

  // 3. Editor dismisses and the composer chip preserves both the quote and the typed note.
  await expect(page.locator(".pin")).toHaveCount(0, { timeout: 5_000 });
  const chip = page.locator("[data-composer] .chip").first();
  await expect(chip).toBeVisible({ timeout: 5_000 });
  await chip.locator("[data-chip-link]").hover();
  const hoverPreview = page.locator("pre.preview");
  await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
  await expect(hoverPreview).toContainText("EDIT_NOTE_QUOTE");
  await expect(hoverPreview).toContainText("Keep this typed review note");

  expect(pageErrors).toEqual([]);
});

test("Clicking Refer in command palette while editing a nonempty reference note preserves the typed comment", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await setupMockSession(page, {
    sessionId: "sess-r51-note-click",
    title: "R51 Preserve Note Click",
    transcriptText: "CLICK_NOTE_QUOTE is the paragraph being annotated.",
  });

  // 1. Select text in the transcript and open the reference comment editor with a nonempty note.
  const para = page
    .locator(".markdown p", { hasText: "CLICK_NOTE_QUOTE" })
    .first();
  await expect(para).toBeVisible({ timeout: 5_000 });
  const pBox = await para.boundingBox();
  expect(pBox).not.toBeNull();
  await page.mouse.move(pBox!.x + 2, pBox!.y + pBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(pBox!.x + 180, pBox!.y + pBox!.height / 2, {
    steps: 6,
  });
  await page.mouse.up();

  const commentBtn = page.locator(".pin .pin-comment");
  await expect(commentBtn).toBeVisible({ timeout: 5_000 });
  await commentBtn.click();

  const commentInput = page.locator(
    '.pin textarea[aria-label="Reference comment"]',
  );
  await expect(commentInput).toBeVisible({ timeout: 5_000 });
  await commentInput.fill("Keep this clicked review note");

  // 2. Open command palette and click Refer with the mouse while editing the nonempty note.
  const modKey = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modKey}+KeyK`);
  const paletteInput = page
    .locator("[data-palette-input], .palette-input")
    .first();
  await expect(paletteInput).toBeVisible({ timeout: 5_000 });
  await paletteInput.fill("refer");
  const referOption = page
    .locator('[data-palette-item="action:refer"]')
    .first();
  await expect(referOption).toBeVisible({ timeout: 5_000 });
  await referOption.click();

  // 3. Palette closes, editor dismisses, and the composer chip preserves both the quote and typed note.
  await expect(page.locator("[data-command-palette]")).toHaveCount(0, {
    timeout: 5_000,
  });
  await expect(page.locator(".pin")).toHaveCount(0, { timeout: 5_000 });
  const chip = page.locator("[data-composer] .chip").first();
  await expect(chip).toBeVisible({ timeout: 5_000 });
  await chip.locator("[data-chip-link]").hover();
  const hoverPreview = page.locator("pre.preview");
  await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
  await expect(hoverPreview).toContainText("CLICK_NOTE_QUOTE");
  await expect(hoverPreview).toContainText("Keep this clicked review note");

  expect(pageErrors).toEqual([]);
});

test("Refer does not submit a stale non-editing terminal hit after keyboard focus leaves the terminal", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  // Explicitly bind `refer` to a non-legacy shortcut so the direct-shortcut check exercises a real binding.
  await page.addInitScript(() => {
    localStorage.setItem(
      "keys.bindings.v1",
      JSON.stringify({ refer: ["Alt+Shift+KeyR"] }),
    );
  });

  await setupMockSession(page, {
    sessionId: "sess-r49-term",
    title: "R49 Stale Terminal Hit",
    terminalScrollback: "STALE_FOCUS_TERM_LINE\r\n",
  });

  const modKey = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modKey}+KeyJ`);
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", {
    timeout: 10_000,
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain(
    "STALE_FOCUS_TERM_LINE",
  );

  // 1. Drag-select in xterm while focused and verify the bound shortcut DOES add the terminal selection.
  const screen = page.locator("[data-terminal-viewport] .xterm-screen");
  const box = await screen.boundingBox();
  expect(box).not.toBeNull();
  const dragSelectTerminal = async () => {
    await page.mouse.move(box!.x + 2, box!.y + 10);
    await page.mouse.down();
    await page.mouse.move(box!.x + 220, box!.y + 10, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator(".pin")).toBeVisible({ timeout: 5_000 });
  };

  await dragSelectTerminal();
  await page.evaluate(() => {
    const termTextarea = document.querySelector<HTMLElement>(
      "[data-terminal-pane] textarea.xterm-helper-textarea",
    );
    termTextarea?.focus();
  });
  await page.keyboard.press("Alt+Shift+KeyR");
  const firstChip = page.locator("[data-composer] .chip").first();
  await expect(firstChip).toBeVisible({ timeout: 5_000 });
  await expect(page.locator(".pin")).toHaveCount(0, { timeout: 5_000 });
  await firstChip.locator("[data-chip-link]").hover();
  const hoverPreview = page.locator("pre.preview");
  await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
  await expect(hoverPreview).toContainText("[Terminal ·");
  await expect(hoverPreview).toContainText("STALE_FOCUS_TERM_LINE");

  // 2. Drag-select in xterm again so a non-editing terminal hit (.pin) is mounted, then move focus out.
  await dragSelectTerminal();
  await page.evaluate(() => {
    const btn = document.querySelector<HTMLElement>("[data-overview-trigger]");
    btn?.focus();
  });
  const focusedInTerminal = await page.evaluate(
    () =>
      document.activeElement instanceof Element &&
      Boolean(document.activeElement.closest("[data-terminal-pane]")),
  );
  expect(focusedInTerminal).toBe(false);
  await expect(page.locator(".pin")).toBeVisible();

  // 3. Direct Refer shortcut while focus is outside the terminal must NOT submit the stale terminal hit.
  await page.keyboard.press("Alt+Shift+KeyR");
  await page.waitForTimeout(150);
  await expect(page.locator("[data-composer] .chip")).toHaveCount(1);

  // 4. Command-palette Refer while focus is outside the terminal must ALSO NOT submit the stale terminal hit.
  await page.keyboard.press(`${modKey}+KeyK`);
  const paletteInput = page
    .locator("[data-palette-input], .palette-input")
    .first();
  await expect(paletteInput).toBeVisible({ timeout: 5_000 });
  await paletteInput.fill("refer");
  const referOption = page
    .locator('[data-palette-item="action:refer"]')
    .first();
  await expect(referOption).toBeVisible({ timeout: 5_000 });
  await paletteInput.press("Enter");
  await page.waitForTimeout(150);
  await expect(page.locator("[data-composer] .chip")).toHaveCount(1);

  // 5. Returning focus to the terminal with its live selection still allows Refer via palette.
  await page.evaluate(() => {
    const termTextarea = document.querySelector<HTMLElement>(
      "[data-terminal-pane] textarea.xterm-helper-textarea",
    );
    termTextarea?.focus();
  });
  await page.keyboard.press(`${modKey}+KeyK`);
  await expect(paletteInput).toBeVisible({ timeout: 5_000 });
  await paletteInput.fill("refer");
  await expect(referOption).toBeVisible({ timeout: 5_000 });
  await paletteInput.press("Enter");

  await expect(page.locator("[data-composer] .chip")).toHaveCount(2, {
    timeout: 5_000,
  });
  const secondChip = page.locator("[data-composer] .chip").nth(1);
  await secondChip.locator("[data-chip-link]").hover();
  await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
  await expect(hoverPreview).toContainText("[Terminal ·");
  await expect(hoverPreview).toContainText("STALE_FOCUS_TERM_LINE");

  expect(pageErrors).toEqual([]);
});
