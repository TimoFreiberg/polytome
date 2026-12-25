import { test, expect, type Page } from "@playwright/test";

const BASE_HEADER = {
  title: "Selection Comment Test",
  title_is_manual: false,
  starred: false,
  cwd: "/tmp/sel-demo",
  project_cwd: "/tmp/sel-demo",
  active_facet: "execute",
  active_model: "gpt-5.4",
  model_options: {},
  permission_monitor: "ask",
  notification_autodrain: false,
};

function makeSummary() {
  return {
    session_key: "local:sel",
    host_id: "local",
    remote_host_label: null,
    session_id: "s-sel",
    project_path: "/tmp/sel-demo",
    project_name: "sel-demo",
    title: "Selection Comment Test",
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
  };
}

async function setupMock(
  page: Page,
  opts?: {
    terminalScrollback?: string;
    initialPromptDrafts?: Record<string, unknown>;
    onPutStore?: (req: Record<string, unknown>) => void;
  },
) {
  let terminalAlive = false;
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { id, req } = parsed;
      if (!req || typeof req.type !== "string") return;
      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [makeSummary()],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          themes: [],
          client_store: {
            prompt_drafts: opts?.initialPromptDrafts ?? {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {},
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: "local:sel",
          daemon_epoch: "epoch-1",
          cursor: "1",
          header: BASE_HEADER,
          transcript: [
            {
              kind: "turn",
              turn_id: "turn-sel-1",
              generation: 1,
              prompt_id: "p-sel-1",
              user_prompt: {
                text: "Explain the selection comment flow",
                images_count: 0,
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.\n\nSecond paragraph with extra words to click and clear selection cleanly.",
              completion: {
                state: "completed_collapsed",
                duration_ms: 250,
              },
              started_at_ms: Date.now() - 2000,
              ended_at_ms: Date.now() - 1750,
            },
          ],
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
          catalog: {
            catalog_revision: "1",
            context_clear_disabled: false,
            models: [],
            model_groups: [],
            facets: [],
            skills: [],
            subagents: [],
            mcp_servers: [],
            plugins: [],
          },
        };
      } else if (req.type === "session_evidence") {
        data = { session_key: "local:sel", entries: [] };
      } else if (req.type === "put_client_store_entry") {
        opts?.onPutStore?.(req);
        data = { saved: true };
      } else if (req.type === "terminal_list") {
        data = {
          terminals: terminalAlive
            ? [
                {
                  terminal_id: "term-sel-1",
                  stream_name: "term-stream-sel-1",
                  cwd: "/tmp/sel-demo",
                  cols: 80,
                  rows: 24,
                  alive: true,
                },
              ]
            : [],
        };
      } else if (req.type === "terminal_create") {
        terminalAlive = true;
        data = {
          terminal_id: "term-sel-1",
          stream_name: "term-stream-sel-1",
          cwd: "/tmp/sel-demo",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        data = {
          terminal: {
            terminal_id: "term-sel-1",
            stream_name: "term-stream-sel-1",
            cwd: "/tmp/sel-demo",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from(
            opts?.terminalScrollback ?? "",
            "utf8",
          ).toString("base64"),
          scrollback_seq: 1,
        };
      } else if (
        req.type === "terminal_write" ||
        req.type === "terminal_resize" ||
        req.type === "terminal_close"
      ) {
        data = { ok: true };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });
}

async function selectParagraphText(page: Page, paragraphIndex = 0) {
  const para = page.locator(".pane .markdown p").nth(paragraphIndex);
  await expect(para).toBeVisible();
  const box = await para.boundingBox();
  if (!box) throw new Error("Paragraph has no bounding box");
  const x = box.x + 20;
  const y = box.y + box.height / 2;
  await page.mouse.dblclick(x, y);
  return { x, y, box };
}

test.describe("FR #12, #13, #14, #26: Selection comment popup & composer scroll", () => {
  test("FR #26: single click in transcript clears selection with zero ghost second .pin popup", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const { x, y } = await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();

    // Click right inside the existing selection to clear it.
    await page.mouse.click(x, y);
    await expect(pin).toHaveCount(0);

    // Wait past a frame/tick to verify no ghost second popup appears.
    await page.waitForTimeout(120);
    await expect(pin).toHaveCount(0);

    // Select again, then click in the second paragraph to clear.
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await page.locator(".pane .markdown p").nth(1).click();
    await expect(pin).toHaveCount(0);
    await page.waitForTimeout(120);
    await expect(pin).toHaveCount(0);
  });

  test("FR #12 & FR #14: single Comment button, icon-only circular submit at exact same spot, textarea focused, double-click submits", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();

    // Only a single Comment button (no "Add to prompt" button).
    await expect(pin.getByRole("button")).toHaveCount(1);
    const commentBtn = pin.getByRole("button", { name: "Comment" });
    await expect(commentBtn).toBeVisible();

    const beforeBox = await commentBtn.boundingBox();
    if (!beforeBox) throw new Error("Comment button has no bounding box");
    const beforeCenterX = beforeBox.x + beforeBox.width / 2;
    const beforeCenterY = beforeBox.y + beforeBox.height / 2;

    await commentBtn.click();

    // Textarea is visible and auto-focused.
    const textarea = pin.getByLabel("Reference comment");
    await expect(textarea).toBeVisible();
    await expect(textarea).toBeFocused();

    // Submit button is an icon-only circular button with aria-label="Add to draft" and no text overflow.
    const submitBtn = pin.getByRole("button", { name: "Add to draft" });
    await expect(submitBtn).toBeVisible();
    await expect(submitBtn.locator("svg")).toHaveCount(1);

    const submitMetrics = await submitBtn.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        text: (el.textContent || "").trim(),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
    });
    expect(submitMetrics.text).toBe("");
    expect(submitMetrics.scrollWidth).toBeLessThanOrEqual(
      submitMetrics.clientWidth,
    );
    expect(Math.round(submitMetrics.width)).toBe(32);
    expect(Math.round(submitMetrics.height)).toBe(32);

    // Submit icon button center sits at the exact same (x, y) as initial Comment button (<= 1px).
    const afterCenterX = submitMetrics.x + submitMetrics.width / 2;
    const afterCenterY = submitMetrics.y + submitMetrics.height / 2;
    expect(Math.abs(afterCenterX - beforeCenterX)).toBeLessThanOrEqual(1);
    expect(Math.abs(afterCenterY - beforeCenterY)).toBeLessThanOrEqual(1);

    // Escape dismisses cleanly.
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);

    // Double-clicking Comment immediately inserts the reference chip into the composer.
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);

    const composer = page.locator("[data-composer]");
    await expect(composer.locator(".chip")).toHaveCount(1);

    // Off-center click near the left edge centers the circular submit button under the cursor.
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    const edgeCommentBtn = pin.getByRole("button", { name: "Comment" });
    const edgeBox = await edgeCommentBtn.boundingBox();
    if (!edgeBox) throw new Error("Comment button has no bounding box");
    const leftClickX = edgeBox.x + 3;
    const leftClickY = edgeBox.y + 3;
    await page.mouse.click(leftClickX, leftClickY);
    const edgeSubmitBox = await pin
      .getByRole("button", { name: "Add to draft", exact: true })
      .boundingBox();
    if (!edgeSubmitBox) throw new Error("Submit button has no bounding box");
    expect(
      Math.abs(edgeSubmitBox.x + edgeSubmitBox.width / 2 - leftClickX),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(edgeSubmitBox.y + edgeSubmitBox.height / 2 - leftClickY),
    ).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);

    // Off-center double-click near the left and right corners of Comment still submits immediately.
    for (const corner of ["left", "right"] as const) {
      await selectParagraphText(page, 0);
      await expect(pin).toBeVisible();
      const box = await pin
        .getByRole("button", { name: "Comment" })
        .boundingBox();
      if (!box) throw new Error("Comment button has no bounding box");
      const cx = corner === "left" ? box.x + 3 : box.x + box.width - 3;
      const cy = corner === "left" ? box.y + 3 : box.y + box.height - 3;
      await page.mouse.dblclick(cx, cy);
      await expect(pin).toHaveCount(0);
    }
    await expect(composer.locator(".chip")).toHaveCount(3);
  });

  test("FR #13: inserting a reference chip preserves scrollTop in a scrolled composer", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Populate composer with enough lines to make it scrollable and scroll down.
    const lines = Array.from(
      { length: 30 },
      (_, i) => `Line ${i + 1}: draft content to exceed composer max-height`,
    ).join("\n");
    await composer.click();
    await composer.fill(lines);

    const prevScrollTop = await composer.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    expect(prevScrollTop).toBeGreaterThan(50);

    // Select text in transcript and double-click Comment to insert a reference chip.
    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);

    await expect(composer.locator(".chip")).toHaveCount(1);

    // Verify scrollTop is preserved and did not jump back to 0.
    const afterScrollTop = await composer.evaluate((el) => el.scrollTop);
    expect(afterScrollTop).toBeGreaterThan(50);
    expect(Math.abs(afterScrollTop - prevScrollTop)).toBeLessThanOrEqual(2);
  });

  test("pin in editing mode with empty note dismisses cleanly on outside pointerdown and buttons have type=button", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).click();
    await expect(pin).toHaveClass(/pin-editing/);

    const types = await pin.locator(".pin-actions button").evaluateAll((els) =>
      els.map((el) => el.getAttribute("type")),
    );
    expect(types.length).toBeGreaterThanOrEqual(2);
    for (const t of types) {
      expect(t).toBe("button");
    }

    // Outside click while note is empty dismisses .pin cleanly without swallowing the click.
    await page.locator("[data-composer]").click();
    await expect(pin).toHaveCount(0);
    await expect(page.locator("[data-composer]")).toBeFocused();
  });

  test(".pin portals into .shell and stays visible when right sidebar is maximized (layout=full)", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    // Verify .pin is portaled inside .shell (outside .workbench-main / .compose).
    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    const portalPlacement = await pin.evaluate((el) => ({
      insideShell: Boolean(el.closest(".shell")),
      insideWorkbenchMain: Boolean(el.closest(".workbench-main")),
      insideCompose: Boolean(el.closest(".compose")),
    }));
    expect(portalPlacement.insideShell).toBe(true);
    expect(portalPlacement.insideWorkbenchMain).toBe(false);
    expect(portalPlacement.insideCompose).toBe(false);
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);

    // Open right sidebar and maximize it to layout="full" (which hides .workbench-main).
    await page.locator("[data-toggle-drawer]").click();
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );
    await expect(page.locator(".workbench-main")).toBeHidden();

    // Activate point mode and click a target inside the maximized right sidebar pane.
    await page.evaluate(() => window.dispatchEvent(new Event("pt-point")));
    const sidebar = page.locator("[data-right-sidebar]");
    await expect(sidebar).toBeVisible();
    await sidebar.evaluate((el) => {
      const pane = el.querySelector("[data-pane]") ?? el;
      const div = document.createElement("div");
      div.className = "markdown";
      div.innerHTML = "<p data-test-full-point>Maximized pane target text</p>";
      pane.appendChild(div);
    });
    await sidebar.locator("[data-test-full-point]").click();

    await expect(pin).toBeVisible();
    await expect(pin).toHaveClass(/pin-editing/);
    const box = await pin.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(0);
    expect(box!.height).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);
  });

  test("pressing c opens the floating selection comment editor cleanly, surfaces C in tooltip, and ignores editable inputs, Mod+C, and Shift+C", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    // 1. Highlight text to show the floating Comment button and check its tooltip surfaces the C shortcut.
    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    const commentBtn = pin.getByRole("button", { name: "Comment" });
    await expect(commentBtn).toBeVisible();
    await expect(commentBtn).toHaveAttribute("title", "Comment (C)");

    await commentBtn.hover();
    const tooltip = page.locator("[data-pt-tooltip]");
    await expect(tooltip).toBeVisible({ timeout: 1000 });
    await expect(tooltip.locator(".pt-tooltip-label")).toHaveText("Comment");
    await expect(tooltip.locator("kbd.pt-tooltip-kbd")).toHaveText("C");

    // 2. Pressing Mod+C (Meta+c on macOS, Control+c elsewhere) does NOT open the comment editor.
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${modKey}+c`);
    await expect(pin).toBeVisible();
    await expect(pin).not.toHaveClass(/pin-editing/);
    await expect(pin.getByLabel("Reference comment")).toHaveCount(0);

    // Also verify the other modifier (Control+c on macOS, Meta+c elsewhere) does not open it.
    const otherMod = process.platform === "darwin" ? "Control" : "Meta";
    await page.keyboard.press(`${otherMod}+c`);
    await expect(pin).toBeVisible();
    await expect(pin).not.toHaveClass(/pin-editing/);

    // Verify Shift+C does NOT open the comment editor and instead allows normal type-to-focus.
    const composer = page.locator("[data-composer]");
    await page.keyboard.press("Shift+C");
    await expect(page.locator(".pin.pin-editing")).toHaveCount(0);
    await expect(pin.getByLabel("Reference comment")).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toContainText("C");
    await composer.fill("");
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();

    // 3. Pressing bare c opens the comment editor focused with an empty draft (no stray "c").
    await page.keyboard.press("c");
    await expect(pin).toHaveClass(/pin-editing/);
    const textarea = pin.getByLabel("Reference comment");
    await expect(textarea).toBeVisible();
    await expect(textarea).toBeFocused();
    await expect(textarea).toHaveValue("");

    // 4. Typing "c" inside the comment textarea inserts "c" normally.
    await page.keyboard.type("check");
    await expect(textarea).toHaveValue("check");
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);

    // 5. Pressing "c" while focused in the composer types "c" normally and does NOT open a comment editor.
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    // Focus composer programmatically without clearing the DOM selection / floating pin,
    // to verify the editable guard specifically blocks `c` even if `.pin` is visible.
    await composer.evaluate((el) => (el as HTMLElement).focus());
    await expect(composer).toBeFocused();
    await page.keyboard.type("cat");
    await expect(composer).toContainText("cat");
    await expect(pin.getByLabel("Reference comment")).toHaveCount(0);
  });

  test("reserves clickable blank space below chips and clicking it places caret at the end without hijacking trailing text", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Empty composer without chips does NOT get extra bottom padding.
    const emptyStyle = await composer.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        paddingBottom: parseFloat(cs.paddingBottom),
        cursor: cs.cursor,
      };
    });
    expect(emptyStyle.paddingBottom).toBe(0);
    expect(emptyStyle.cursor).toBe("text");

    // Add multiple comment/reference chips to the composer.
    const comments = [
      "First reference comment chip",
      "Second reference comment chip",
      "Third reference comment chip",
    ];
    for (let i = 0; i < comments.length; i += 1) {
      await selectParagraphText(page, i % 2);
      const pin = page.locator(".pin");
      await expect(pin).toBeVisible();
      await pin.getByRole("button", { name: "Comment" }).click();
      const textarea = pin.getByLabel("Reference comment");
      await expect(textarea).toBeFocused();
      await textarea.fill(comments[i]);
      await pin.getByRole("button", { name: "Add to draft" }).click();
      await expect(pin).toHaveCount(0);
    }

    const chips = composer.locator(".chip");
    await expect(chips).toHaveCount(3);

    // Composer with chips reserves >= 24px of clickable blank space below the last chip.
    const metrics = await composer.evaluate((el) => {
      const chipEls = el.querySelectorAll<HTMLElement>(".chip");
      const lastChip = chipEls[chipEls.length - 1];
      const composerRect = el.getBoundingClientRect();
      const lastChipRect = lastChip.getBoundingClientRect();
      return {
        paddingBottom: parseFloat(getComputedStyle(el).paddingBottom),
        spaceBelow: composerRect.bottom - lastChipRect.bottom,
        clickX: composerRect.left + 20,
        clickY: lastChipRect.bottom + 12,
      };
    });
    expect(metrics.paddingBottom).toBeGreaterThanOrEqual(24);
    expect(metrics.spaceBelow).toBeGreaterThanOrEqual(24);

    // Blur composer, then click in the blank space below the last chip.
    await composer.evaluate((el) => (el as HTMLElement).blur());
    await expect(composer).not.toBeFocused();

    await page.mouse.click(metrics.clickX, metrics.clickY);
    await expect(composer).toBeFocused();

    // Typing appears cleanly after the last chip.
    await page.keyboard.type("typed at end");
    const afterTyping = await composer.evaluate((el) => {
      const chipEls = el.querySelectorAll<HTMLElement>(".chip");
      const lastChip = chipEls[chipEls.length - 1];
      let trailing = "";
      let node = lastChip.nextSibling;
      while (node) {
        trailing += node.textContent || "";
        node = node.nextSibling;
      }
      return trailing;
    });
    expect(afterTyping).toBe("typed at end");

    // Trailing text below the last chip is not hijacked when clicked.
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("first trailing line");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("second trailing line");

    const firstLineMid = await composer.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf("first trailing line");
        if (idx !== -1) {
          const r = document.createRange();
          r.setStart(node, idx + 5);
          r.setEnd(node, idx + 6);
          const rect = r.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
      return null;
    });
    expect(firstLineMid).not.toBeNull();
    await page.mouse.click(firstLineMid!.x, firstLineMid!.y);
    await page.keyboard.type("X");
    const fullText = await composer.innerText();
    expect(fullText).toMatch(/first(X | X)trailing line/);
    expect(fullText).toContain("second trailing line");
    expect(fullText.endsWith("X")).toBe(false);
  });

  test("Shift-clicking blank space below chips extends existing selection through the end", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Type prefix text, insert a chip, then type trailing text.
    await composer.click();
    await page.keyboard.type("prefix text ");

    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).click();
    const textarea = pin.getByLabel("Reference comment");
    await expect(textarea).toBeFocused();
    await textarea.fill("Reference chip");
    await pin.getByRole("button", { name: "Add to draft" }).click();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);

    await composer.click();
    await page.keyboard.press("End");
    await page.keyboard.type("trailing words");

    // 1. Place caret partway through trailing text after the chip, then Shift-click below.
    const trailingAnchor = await composer.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf("trailing words");
        if (idx !== -1) {
          const offset = idx + "trail".length;
          const r = document.createRange();
          r.setStart(node, offset);
          r.collapse(true);
          const sel = getSelection();
          sel?.removeAllRanges();
          sel?.addRange(r);
          (el as HTMLElement).focus();
          const composerRect = el.getBoundingClientRect();
          const lastChip = el.querySelector<HTMLElement>(".chip")!;
          const lastChipRect = lastChip.getBoundingClientRect();
          const tailRange = document.createRange();
          tailRange.selectNodeContents(node);
          const tailRect = tailRange.getBoundingClientRect();
          const bottom = Math.max(lastChipRect.bottom, tailRect.bottom);
          return {
            anchorOffset: offset,
            clickX: composerRect.left + 20,
            clickY: Math.min(composerRect.bottom - 4, bottom + 12),
          };
        }
      }
      return null;
    });
    expect(trailingAnchor).not.toBeNull();

    await page.keyboard.down("Shift");
    await page.mouse.click(trailingAnchor!.clickX, trailingAnchor!.clickY);
    await page.keyboard.up("Shift");

    const trailingSel = await composer.evaluate((el) => {
      const sel = getSelection();
      return {
        isCollapsed: sel?.isCollapsed ?? true,
        anchorText: sel?.anchorNode?.textContent ?? "",
        anchorOffset: sel?.anchorOffset ?? -1,
        selectedText: sel?.toString() ?? "",
        focusInsideComposer:
          sel?.focusNode === el ||
          (sel?.focusNode != null && el.contains(sel.focusNode)),
      };
    });
    expect(trailingSel.isCollapsed).toBe(false);
    expect(trailingSel.anchorText).toContain("trailing words");
    expect(trailingSel.anchorOffset).toBe(trailingAnchor!.anchorOffset);
    expect(trailingSel.selectedText).toBe("ing words");
    expect(trailingSel.focusInsideComposer).toBe(true);

    // Typing replaces the selected tail rather than appending at the end.
    await page.keyboard.type("ED");
    const afterTrailingReplace = await composer.evaluate((el) => {
      const chip = el.querySelector<HTMLElement>(".chip")!;
      let trailing = "";
      let node = chip.nextSibling;
      while (node) {
        trailing += node.textContent || "";
        node = node.nextSibling;
      }
      return trailing;
    });
    expect(afterTrailingReplace).toBe("trailED");
    await expect(composer.locator(".chip")).toHaveCount(1);

    // 2. Place caret partway through text before the chip, then Shift-click below.
    const prefixAnchor = await composer.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf("prefix text");
        if (idx !== -1) {
          const offset = idx + "pre".length;
          const r = document.createRange();
          r.setStart(node, offset);
          r.collapse(true);
          const sel = getSelection();
          sel?.removeAllRanges();
          sel?.addRange(r);
          (el as HTMLElement).focus();
          const composerRect = el.getBoundingClientRect();
          const lastChip = el.querySelector<HTMLElement>(".chip")!;
          const lastChipRect = lastChip.getBoundingClientRect();
          return {
            anchorOffset: offset,
            clickX: composerRect.left + 20,
            clickY: Math.min(composerRect.bottom - 4, lastChipRect.bottom + 12),
          };
        }
      }
      return null;
    });
    expect(prefixAnchor).not.toBeNull();

    await page.keyboard.down("Shift");
    await page.mouse.click(prefixAnchor!.clickX, prefixAnchor!.clickY);
    await page.keyboard.up("Shift");

    const prefixSel = await composer.evaluate((el) => {
      const sel = getSelection();
      return {
        isCollapsed: sel?.isCollapsed ?? true,
        anchorText: sel?.anchorNode?.textContent ?? "",
        anchorOffset: sel?.anchorOffset ?? -1,
        focusNodeIsEl: sel?.focusNode === el,
        focusOffset: sel?.focusOffset ?? -1,
        childCount: el.childNodes.length,
      };
    });
    expect(prefixSel.isCollapsed).toBe(false);
    expect(prefixSel.anchorText).toContain("prefix text");
    expect(prefixSel.anchorOffset).toBe(prefixAnchor!.anchorOffset);
    expect(prefixSel.focusNodeIsEl).toBe(true);
    expect(prefixSel.focusOffset).toBe(prefixSel.childCount);

    // Typing replaces everything from the original anchor through the chip and trailing text.
    await page.keyboard.type("REPLACED");
    await expect(composer.locator(".chip")).toHaveCount(0);
    await expect(composer).toHaveText("preREPLACED");
  });

  test("Shift-clicking blank space below trailing code block extends selection from text before chip", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Type prefix text, insert a chip, then append a trailing code block.
    await composer.click();
    await page.keyboard.type("prefix text ");

    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).click();
    const textarea = pin.getByLabel("Reference comment");
    await expect(textarea).toBeFocused();
    await textarea.fill("Reference chip");
    await pin.getByRole("button", { name: "Add to draft" }).click();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);

    await composer.click();
    await page.keyboard.press("End");
    await page.keyboard.type("```ts");
    await page.keyboard.press("Enter");

    const codeBlock = composer.locator("[data-composer-code-block]");
    await expect(codeBlock).toBeVisible();
    await page.keyboard.type("const x = 1;");

    // Give the composer extra height below the code block so there is blank composer space to click.
    await composer.evaluate((el) => {
      (el as HTMLElement).style.minHeight = `${el.scrollHeight + 48}px`;
    });

    // Place caret partway through prefix text before the chip, then Shift-click blank space below the code block.
    const anchor = await composer.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent || "";
        const idx = text.indexOf("prefix text");
        if (idx !== -1) {
          const offset = idx + "pre".length;
          const r = document.createRange();
          r.setStart(node, offset);
          r.collapse(true);
          const sel = getSelection();
          sel?.removeAllRanges();
          sel?.addRange(r);
          (el as HTMLElement).focus();
          const composerRect = el.getBoundingClientRect();
          const lastBlock = el.querySelector<HTMLElement>(
            "[data-composer-code-block]",
          )!;
          const blockRect = lastBlock.getBoundingClientRect();
          return {
            anchorOffset: offset,
            clickX: composerRect.left + 20,
            clickY: Math.min(composerRect.bottom - 4, blockRect.bottom + 16),
          };
        }
      }
      return null;
    });
    expect(anchor).not.toBeNull();

    await page.keyboard.down("Shift");
    await page.mouse.click(anchor!.clickX, anchor!.clickY);
    await page.keyboard.up("Shift");

    const extendedSel = await composer.evaluate((el) => {
      const sel = getSelection();
      return {
        isCollapsed: sel?.isCollapsed ?? true,
        anchorText: sel?.anchorNode?.textContent ?? "",
        anchorOffset: sel?.anchorOffset ?? -1,
        focusInsideComposer:
          sel?.focusNode === el ||
          (sel?.focusNode != null && el.contains(sel.focusNode)),
      };
    });
    expect(extendedSel.isCollapsed).toBe(false);
    expect(extendedSel.anchorText).toContain("prefix text");
    expect(extendedSel.anchorOffset).toBe(anchor!.anchorOffset);
    expect(extendedSel.focusInsideComposer).toBe(true);

    // Typing replaces the selected tail (including the chip and trailing code block).
    await page.keyboard.type("REPLACED");
    await expect(composer.locator(".chip")).toHaveCount(0);
    await expect(composer.locator("[data-composer-code-block]")).toHaveCount(0);
    await expect(composer).toHaveText("preREPLACED");
  });

  test("right-to-left drag releasing outside paragraph (.thread padding & sidebar) shows .pin anchored near selection", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const para = page.locator(".pane .markdown p").first();
    await expect(para).toBeVisible();
    const paraBox = await para.boundingBox();
    if (!paraBox) throw new Error("Paragraph has no bounding box");

    // 1. Drag right-to-left over the paragraph and release in the left .thread padding.
    const threadBox = await page.locator(".pane .thread").first().boundingBox();
    if (!threadBox) throw new Error("Thread has no bounding box");
    const releasePaddingX = Math.max(threadBox.x + 2, paraBox.x - 16);
    const midY = paraBox.y + paraBox.height / 2;

    await page.mouse.move(paraBox.x + 180, midY);
    await page.mouse.down();
    await page.mouse.move(releasePaddingX, midY, { steps: 8 });
    await page.mouse.up();

    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    const selRect1 = await page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return null;
      const r = sel.getRangeAt(0).getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    expect(selRect1).not.toBeNull();
    const pinBox1 = await pin.boundingBox();
    expect(pinBox1).not.toBeNull();
    expect(pinBox1!.x).toBeGreaterThanOrEqual(selRect1!.left - 24);
    expect(pinBox1!.x).toBeLessThanOrEqual(selRect1!.right + 24);

    // Dismiss and clear selection before next drag.
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // 2. Drag right-to-left over the paragraph and release far outside in aside.sidebar.
    const sidebar = page.locator("aside.sidebar").first();
    await expect(sidebar).toBeVisible();
    const sidebarBox = await sidebar.boundingBox();
    if (!sidebarBox) throw new Error("Sidebar has no bounding box");
    const sidebarReleaseX = sidebarBox.x + sidebarBox.width / 2;
    const sidebarReleaseY = sidebarBox.y + 80;

    await page.mouse.move(paraBox.x + 200, midY);
    await page.mouse.down();
    await page.mouse.move(sidebarReleaseX, sidebarReleaseY, { steps: 10 });
    await page.mouse.up();

    await expect(pin).toBeVisible();
    const selRect2 = await page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return null;
      const r = sel.getRangeAt(0).getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    expect(selRect2).not.toBeNull();
    const pinBox2 = await pin.boundingBox();
    expect(pinBox2).not.toBeNull();
    // Popup must be clamped near the selection, not stranded over the sidebar.
    expect(pinBox2!.x).toBeGreaterThanOrEqual(selRect2!.left - 24);
    expect(pinBox2!.x).toBeGreaterThan(sidebarBox.x + sidebarBox.width - 8);
    expect(pinBox2!.y).toBeGreaterThanOrEqual(selRect2!.top - 24);
    expect(pinBox2!.y).toBeLessThanOrEqual(selRect2!.bottom + 40);
  });

  test("clicking elsewhere while an existing transcript selection stays unchanged does not re-open .pin", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();

    // Dismiss .pin with Escape while keeping the DOM text selection intact.
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);

    const selectedBefore = await page.evaluate(() =>
      (window.getSelection()?.toString() || "").trim(),
    );
    expect(selectedBefore.length).toBeGreaterThan(0);

    // Click on a sidebar area (user-select: none) that does not change the transcript selection.
    const sidebar = page.locator("aside.sidebar").first();
    const sidebarBox = await sidebar.boundingBox();
    if (!sidebarBox) throw new Error("Sidebar has no bounding box");
    await page.mouse.click(sidebarBox.x + 12, sidebarBox.y + 12);

    // Verify selection is still intact and .pin did NOT re-open.
    await page.waitForTimeout(120);
    await expect(pin).toHaveCount(0);
    const selectedAfter = await page.evaluate(() =>
      (window.getSelection()?.toString() || "").trim(),
    );
    expect(selectedAfter).toBe(selectedBefore);
  });

  test("double-click and triple-click inside a paragraph both show the .pin comment button", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const para = page.locator(".pane .markdown p").first();
    await expect(para).toBeVisible();
    const box = await para.boundingBox();
    if (!box) throw new Error("Paragraph has no bounding box");
    const x = box.x + 20;
    const y = box.y + box.height / 2;

    // Double-click selects a word and shows .pin.
    await page.mouse.dblclick(x, y);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    const dblText = await page.evaluate(() =>
      (window.getSelection()?.toString() || "").trim(),
    );
    expect(dblText.length).toBeGreaterThan(0);

    // Clear selection and dismiss.
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // Triple-click selects the full paragraph and shows .pin.
    await page.mouse.click(x, y, { clickCount: 3 });
    await expect(pin).toBeVisible();
    const tripleText = await page.evaluate(() =>
      (window.getSelection()?.toString() || "").trim(),
    );
    expect(tripleText.length).toBeGreaterThan(dblText.length);
  });

  test("outside-window release fallback (pointermove with buttons=0 and window blur without mouseup) shows .pin anchored to selection", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const para = page.locator(".pane .markdown p").first();
    await expect(para).toBeVisible();
    const paraBox = await para.boundingBox();
    if (!paraBox) throw new Error("Paragraph has no bounding box");
    const pin = page.locator(".pin");

    // 1. Simulate mousedown + selection change + pointermove with buttons=0 (no mouseup, as in WKWebView).
    await para.evaluate((p) => {
      const rect = p.getBoundingClientRect();
      p.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          buttons: 1,
          clientX: rect.left + 120,
          clientY: rect.top + rect.height / 2,
        }),
      );
      const textNode = p.firstChild;
      if (!textNode) throw new Error("Missing paragraph text node");
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(18, (textNode.textContent || "").length));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          buttons: 0,
          clientX: 4,
          clientY: 4,
        }),
      );
    });

    await expect(pin).toBeVisible();
    const selRect1 = await page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return null;
      const r = sel.getRangeAt(0).getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    expect(selRect1).not.toBeNull();
    const pinBox1 = await pin.boundingBox();
    expect(pinBox1).not.toBeNull();
    expect(pinBox1!.x).toBeGreaterThanOrEqual(selRect1!.left - 24);
    expect(pinBox1!.x).toBeLessThanOrEqual(selRect1!.right + 24);

    // Dismiss and clear selection.
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // 2. Simulate mousedown + selection change + window blur without mouseup.
    await para.evaluate((p) => {
      const rect = p.getBoundingClientRect();
      p.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          buttons: 1,
          clientX: rect.left + 140,
          clientY: rect.top + rect.height / 2,
        }),
      );
      const textNode = p.firstChild;
      if (!textNode) throw new Error("Missing paragraph text node");
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(20, (textNode.textContent || "").length));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      window.dispatchEvent(new Event("blur"));
    });

    await expect(pin).toBeVisible();
    const selRect2 = await page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return null;
      const r = sel.getRangeAt(0).getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    expect(selRect2).not.toBeNull();
    const pinBox2 = await pin.boundingBox();
    expect(pinBox2).not.toBeNull();
    expect(pinBox2!.x).toBeGreaterThanOrEqual(selRect2!.left - 24);
    expect(pinBox2!.x).toBeLessThanOrEqual(selRect2!.right + 24);
  });

  test("drag-selecting transcript text and releasing over an open terminal pane opens .pin for the transcript selection (empty and preexisting unchanged terminal selection)", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await page.setViewportSize({ width: 1340, height: 870 });
    await setupMock(page, {
      terminalScrollback: "TERMINAL_PREEXISTING_LINE\r\n",
    });
    await page.goto("/");

    // Open the terminal pane in the right sidebar and wait for scrollback.
    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${modKey}+KeyJ`);
    const termPane = page.locator("[data-terminal-pane]");
    await expect(termPane).toHaveAttribute("data-terminal-status", "running", {
      timeout: 10_000,
    });
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const el = document.querySelector("[data-terminal-viewport]") as
              | (HTMLElement & { __ptGetTerminalText?: () => string })
              | null;
            return el?.__ptGetTerminalText?.() ?? "";
          }),
        { timeout: 5_000 },
      )
      .toContain("TERMINAL_PREEXISTING_LINE");

    const para = page.locator(".pane .markdown p").first();
    await expect(para).toBeVisible();
    const paraBox = await para.boundingBox();
    const termBox = await termPane.boundingBox();
    expect(paraBox).not.toBeNull();
    expect(termBox).not.toBeNull();

    const pin = page.locator(".pin");
    const composer = page.locator("[data-composer]");

    const dragTranscriptAndReleaseOverTerminal = async () => {
      const startX = paraBox!.x + 2;
      const startY = paraBox!.y + paraBox!.height / 2;
      const releaseX = termBox!.x + termBox!.width / 2;
      const releaseY = Math.min(
        termBox!.y + termBox!.height - 24,
        Math.max(startY, termBox!.y + 24),
      );

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(paraBox!.x + 140, startY, { steps: 6 });
      await page.mouse.move(releaseX, releaseY, { steps: 6 });
      await page.mouse.up();

      await expect(pin).toBeVisible({ timeout: 5_000 });
      const selRect = await page.evaluate(() => {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return null;
        const r = sel.getRangeAt(0).getBoundingClientRect();
        return {
          text: sel.toString().trim(),
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
        };
      });
      expect(selRect).not.toBeNull();
      expect(selRect!.text).toContain("Alpha");

      const pinBox = await pin.boundingBox();
      expect(pinBox).not.toBeNull();
      // Popup must be clamped near the transcript selection, not stranded over the terminal pane.
      expect(pinBox!.x).toBeGreaterThanOrEqual(selRect!.left - 24);
      expect(pinBox!.x).toBeLessThanOrEqual(selRect!.right + 24);
      expect(pinBox!.x).toBeLessThan(termBox!.x);
      expect(pinBox!.y).toBeGreaterThanOrEqual(selRect!.top - 24);
      expect(pinBox!.y).toBeLessThanOrEqual(selRect!.bottom + 40);
    };

    // (a) Empty terminal selection: drag transcript and release over [data-terminal-pane].
    await dragTranscriptAndReleaseOverTerminal();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    const firstChip = composer.locator(".chip").first();
    await firstChip.locator("[data-chip-link]").hover();
    const hoverPreview = page.locator("pre.preview");
    await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
    await expect(hoverPreview).toContainText("Alpha");
    await expect(hoverPreview).not.toContainText("TERMINAL_PREEXISTING_LINE");

    // Clear DOM selection before setting up the terminal selection.
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // (b) Preexisting unchanged terminal selection: first select text in xterm, dismiss .pin,
    // then drag transcript text and release over [data-terminal-pane].
    const screen = page.locator("[data-terminal-viewport] .xterm-screen");
    const screenBox = await screen.boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.move(screenBox!.x + 2, screenBox!.y + 10);
    await page.mouse.down();
    await page.mouse.move(screenBox!.x + 220, screenBox!.y + 10, { steps: 6 });
    await page.mouse.up();
    await expect(pin).toBeVisible({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await expect(pin).toHaveCount(0);

    await dragTranscriptAndReleaseOverTerminal();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(2);
    const secondChip = composer.locator(".chip").nth(1);
    await secondChip.locator("[data-chip-link]").hover();
    await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
    await expect(hoverPreview).toContainText("Alpha");
    await expect(hoverPreview).not.toContainText("TERMINAL_PREEXISTING_LINE");
  });

  test("empty focused composer renders sibling placeholder without ::before and holds collapsed caret", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    const placeholder = page.locator(".composer-source > .composer-placeholder");
    await expect(composer).toBeVisible();
    await expect(placeholder).toBeVisible();
    await expect(placeholder).toContainText("Message session");

    await composer.click();
    await expect(composer).toBeFocused();

    const state = await composer.evaluate((el) => {
      const beforeContent = getComputedStyle(el, "::before").content;
      const sel = window.getSelection();
      const inside =
        !!sel &&
        sel.rangeCount > 0 &&
        (sel.anchorNode === el || (sel.anchorNode != null && el.contains(sel.anchorNode)));
      return {
        beforeContent,
        childCount: el.childNodes.length,
        isCollapsed: sel?.isCollapsed ?? false,
        inside,
      };
    });
    expect(state.beforeContent).toBe("none");
    expect(state.childCount).toBe(0);
    expect(state.isCollapsed).toBe(true);
    expect(state.inside).toBe(true);

    // Typing hides the sibling placeholder; deleting restores it.
    await page.keyboard.type("Hi");
    await expect(placeholder).toHaveCount(0);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await expect(placeholder).toBeVisible();
  });

  test("adding a comment chip via .pin focuses composer with collapsed caret after the chip", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    const placeholder = page.locator(".composer-source > .composer-placeholder");
    await expect(composer).toBeVisible();
    await expect(placeholder).toBeVisible();

    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).click();
    const textarea = pin.getByLabel("Reference comment");
    await expect(textarea).toBeFocused();
    await textarea.fill("Check this wording");
    await pin.getByRole("button", { name: "Add to draft" }).click();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(placeholder).toHaveCount(0);

    // Composer must immediately receive focus with a collapsed caret after the chip.
    await expect(composer).toBeFocused();
    const caretState = await composer.evaluate((el) => {
      const chip = el.querySelector<HTMLElement>(".chip");
      const sel = window.getSelection();
      if (!chip || !sel || sel.rangeCount === 0) {
        return { ok: false, reason: "missing chip or selection" };
      }
      const r = sel.getRangeAt(0);
      const afterChip = document.createRange();
      afterChip.setStartAfter(chip);
      afterChip.collapse(true);
      const cmp = r.compareBoundaryPoints(Range.START_TO_START, afterChip);
      return {
        ok: true,
        isCollapsed: sel.isCollapsed,
        insideComposer:
          sel.anchorNode === el ||
          (sel.anchorNode != null && el.contains(sel.anchorNode)),
        isAtOrAfterChip: cmp >= 0,
        anchorIsTextNode: sel.anchorNode?.nodeType === Node.TEXT_NODE,
      };
    });
    expect(caretState).toEqual({
      ok: true,
      isCollapsed: true,
      insideComposer: true,
      isAtOrAfterChip: true,
      anchorIsTextNode: true,
    });

    // Typing immediately without clicking composer inserts text after the chip with no stray ZWSP.
    await page.keyboard.type("follow-up note");
    const domAfterType = await composer.evaluate((el) => {
      const chip = el.querySelector<HTMLElement>(".chip")!;
      let before = "";
      for (let n = el.firstChild; n && n !== chip; n = n.nextSibling) {
        before += n.textContent || "";
      }
      let after = "";
      for (let n = chip.nextSibling; n; n = n.nextSibling) {
        after += n.textContent || "";
      }
      return { before, after };
    });
    expect(domAfterType.before).toBe("");
    expect(domAfterType.after).toBe("follow-up note");
  });

  test("preserves user-authored U+200B verbatim without a chip, on restore, and immediately after a chip", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    const savedDrafts: Array<{ parts?: unknown[] }> = [];
    await setupMock(page, {
      initialPromptDrafts: {
        "local:sel": { parts: ["a\u200Bb"], images: [] },
      },
      onPutStore: (req) => {
        if (req.namespace === "prompt_drafts" && req.key === "local:sel" && req.value) {
          savedDrafts.push(req.value as { parts?: unknown[] });
        }
      },
    });
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // 1. Restored draft containing U+200B without any chip preserves it verbatim.
    await expect
      .poll(() => composer.evaluate((el) => el.textContent || ""))
      .toBe("a\u200Bb");

    // Typing additional text and saving must keep the user-authored U+200B intact.
    await composer.click();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await expect
      .poll(() => composer.evaluate((el) => el.textContent || ""))
      .toBe("a\u200Bb!");
    await expect
      .poll(() => savedDrafts.at(-1)?.parts)
      .toEqual(["a\u200Bb!"]);

    // 2. Clear composer, paste a\u200Bb without a chip -> preserved verbatim.
    await composer.fill("");
    await composer.evaluate((el) => {
      (el as HTMLElement).focus();
      const dt = new DataTransfer();
      dt.setData("text/plain", "a\u200Bb");
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        }),
      );
    });
    await expect
      .poll(() => composer.evaluate((el) => el.textContent || ""))
      .toBe("a\u200Bb");
    await expect
      .poll(() => savedDrafts.at(-1)?.parts)
      .toEqual(["a\u200Bb"]);

    // 3. Clear composer, add a comment chip, then paste a\u200Bb into the post-chip anchor node.
    await composer.fill("");
    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "a\u200Bb");
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        }),
      );
    });

    const afterChipText = await composer.evaluate((el) => {
      const chip = el.querySelector<HTMLElement>(".chip")!;
      let after = "";
      for (let n = chip.nextSibling; n; n = n.nextSibling) {
        after += n.textContent || "";
      }
      return after;
    });
    expect(afterChipText).toBe("a\u200Bb");
    await expect
      .poll(() =>
        savedDrafts
          .at(-1)
          ?.parts?.filter((p) => typeof p === "string" && p !== "\n"),
      )
      .toEqual(["a\u200Bb"]);
  });

  test("defers caret-anchor cleanup and selection restoration during IME composition and cleans up on committed and cancelled compositionend", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    await setupMock(page);
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Insert a chip so focus and caret sit in the post-chip caret-anchor Text node ("\u200B").
    await selectParagraphText(page, 0);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    // 1. Committed composition inside the post-chip anchor node.
    const committedResult = await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      const origSetBaseAndExtent = Selection.prototype.setBaseAndExtent;
      let setBaseAndExtentDuringCompose = 0;
      Selection.prototype.setBaseAndExtent = function (...args) {
        setBaseAndExtentDuringCompose += 1;
        return origSetBaseAndExtent.apply(this, args);
      };

      try {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        anchorNode.data = "\u200Bにほん";
        const r = document.createRange();
        r.setStart(anchorNode, anchorNode.data.length);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            isComposing: true,
            inputType: "insertCompositionText",
            data: "にほん",
          }),
        );

        const duringCompose = {
          nodeData: anchorNode.data,
          setBaseAndExtentCalls: setBaseAndExtentDuringCompose,
          selAnchorSameNode: sel.anchorNode === anchorNode,
          selAnchorOffset: sel.anchorOffset,
        };

        el.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "にほん" }),
        );

        const afterEnd = {
          nodeData: anchorNode.data,
          selAnchorSameNode: sel.anchorNode === anchorNode,
          selAnchorOffset: sel.anchorOffset,
        };

        return { duringCompose, afterEnd };
      } finally {
        Selection.prototype.setBaseAndExtent = origSetBaseAndExtent;
      }
    });

    expect(committedResult.duringCompose).toEqual({
      nodeData: "\u200Bにほん",
      setBaseAndExtentCalls: 0,
      selAnchorSameNode: true,
      selAnchorOffset: 4,
    });
    expect(committedResult.afterEnd).toEqual({
      nodeData: "にほん",
      selAnchorSameNode: true,
      selAnchorOffset: 3,
    });

    // 2. Cancelled composition inside a fresh post-chip anchor node (both with chip present and after chip removed).
    await composer.fill("");
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    const cancelledResult = await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      const chip = el.querySelector<HTMLElement>(".chip")!;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      const origSetBaseAndExtent = Selection.prototype.setBaseAndExtent;
      let setBaseAndExtentDuringCompose = 0;
      Selection.prototype.setBaseAndExtent = function (...args) {
        setBaseAndExtentDuringCompose += 1;
        return origSetBaseAndExtent.apply(this, args);
      };

      try {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        anchorNode.data = "\u200Bか";
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            isComposing: true,
            inputType: "insertCompositionText",
            data: "か",
          }),
        );
        const midData = anchorNode.data;
        const midCalls = setBaseAndExtentDuringCompose;

        // Cancel composition: browser reverts preedit back to just the anchor, then fires compositionend.
        anchorNode.data = "\u200B";
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            isComposing: true,
            inputType: "insertCompositionText",
            data: "",
          }),
        );
        el.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "" }),
        );
        const afterCancelWithChip = {
          anchorConnected: anchorNode.isConnected,
          anchorData: anchorNode.data,
          chipStillBeforeAnchor: anchorNode.previousSibling === chip,
        };

        // Also verify cancelled composition when the anchor becomes orphaned (no preceding chip).
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        chip.remove();
        anchorNode.data = "\u200B";
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            isComposing: true,
            inputType: "insertCompositionText",
            data: "",
          }),
        );
        el.dispatchEvent(
          new CompositionEvent("compositionend", { bubbles: true, data: "" }),
        );
        const afterCancelOrphaned = {
          anchorConnected: anchorNode.isConnected,
          composerText: el.textContent || "",
        };

        return {
          midData,
          midCalls,
          afterCancelWithChip,
          afterCancelOrphaned,
        };
      } finally {
        Selection.prototype.setBaseAndExtent = origSetBaseAndExtent;
      }
    });

    expect(cancelledResult.midData).toBe("\u200Bか");
    expect(cancelledResult.midCalls).toBe(0);
    expect(cancelledResult.afterCancelWithChip).toEqual({
      anchorConnected: true,
      anchorData: "\u200B",
      chipStillBeforeAnchor: true,
    });
    expect(cancelledResult.afterCancelOrphaned).toEqual({
      anchorConnected: false,
      composerText: "",
    });
    await expect(page.locator(".composer-source > .composer-placeholder")).toBeVisible();
  });

  test("strips only the synthetic caret anchor side when user text contains leading or trailing U+200B", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    const savedDrafts: Array<{ parts?: unknown[] }> = [];
    await setupMock(page, {
      onPutStore: (req) => {
        if (req.namespace === "prompt_drafts" && req.key === "local:sel" && req.value) {
          savedDrafts.push(req.value as { parts?: unknown[] });
        }
      },
    });
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();
    const pin = page.locator(".pin");

    // 1. Caret at offset 0 of the post-chip anchor, inserting "\u200Babc"
    //    -> synthetic trailing anchor is stripped, leaving "\u200Babc".
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    const offset0Result = await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      const r0 = document.createRange();
      r0.setStart(anchorNode, 0);
      r0.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r0);

      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "\u200Babc",
        }),
      );
      anchorNode.data = "\u200Babc\u200B";
      const rAfter = document.createRange();
      rAfter.setStart(anchorNode, 4);
      rAfter.collapse(true);
      sel.removeAllRanges();
      sel.addRange(rAfter);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: "\u200Babc",
        }),
      );

      return {
        nodeData: anchorNode.data,
        selAnchorSameNode: sel.anchorNode === anchorNode,
        selAnchorOffset: sel.anchorOffset,
      };
    });

    expect(offset0Result).toEqual({
      nodeData: "\u200Babc",
      selAnchorSameNode: true,
      selAnchorOffset: 4,
    });
    await expect
      .poll(() =>
        savedDrafts
          .at(-1)
          ?.parts?.filter((p) => typeof p === "string" && p !== "\n"),
      )
      .toEqual(["\u200Babc"]);

    // 2. Caret at offset 1 of the post-chip anchor, inserting "abc\u200B"
    //    -> synthetic leading anchor is stripped, leaving "abc\u200B".
    await composer.fill("");
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    const offset1Result = await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      // First touch offset 0 with a cancelled beforeinput, then move back to offset 1
      // to verify beforeinput resets the tracked side to "start".
      const r0 = document.createRange();
      r0.setStart(anchorNode, 0);
      r0.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r0);
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "",
        }),
      );

      const r1 = document.createRange();
      r1.setStart(anchorNode, 1);
      r1.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r1);
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "abc\u200B",
        }),
      );
      anchorNode.data = "\u200Babc\u200B";
      const rAfter = document.createRange();
      rAfter.setStart(anchorNode, 5);
      rAfter.collapse(true);
      sel.removeAllRanges();
      sel.addRange(rAfter);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: "abc\u200B",
        }),
      );

      return {
        nodeData: anchorNode.data,
        selAnchorSameNode: sel.anchorNode === anchorNode,
        selAnchorOffset: sel.anchorOffset,
      };
    });

    expect(offset1Result).toEqual({
      nodeData: "abc\u200B",
      selAnchorSameNode: true,
      selAnchorOffset: 4,
    });
    await expect
      .poll(() =>
        savedDrafts
          .at(-1)
          ?.parts?.filter((p) => typeof p === "string" && p !== "\n"),
      )
      .toEqual(["abc\u200B"]);
  });

  test("retires synthetic caret anchor on non-collapsed [0, 1] replacement with trailing U+200B, but keeps it live on canceled beforeinput", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });
    const savedDrafts: Array<{ parts?: unknown[] }> = [];
    await setupMock(page, {
      onPutStore: (req) => {
        if (
          req.namespace === "prompt_drafts" &&
          req.key === "local:sel" &&
          req.value
        ) {
          savedDrafts.push(req.value as { parts?: unknown[] });
        }
      },
    });
    await page.goto("/");

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();
    const pin = page.locator(".pin");

    // 1. Select [0, 1] on the post-chip anchor and replace with "abc\u200B" in the same Text node.
    //    The synthetic anchor is already replaced, so "abc\u200B" must be preserved verbatim.
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    const replacedResult = await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      const rSel = document.createRange();
      rSel.setStart(anchorNode, 0);
      rSel.setEnd(anchorNode, 1);
      sel.removeAllRanges();
      sel.addRange(rSel);

      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "abc\u200B",
        }),
      );
      anchorNode.data = "abc\u200B";
      const rAfter = document.createRange();
      rAfter.setStart(anchorNode, anchorNode.data.length);
      rAfter.collapse(true);
      sel.removeAllRanges();
      sel.addRange(rAfter);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: "abc\u200B",
        }),
      );

      return {
        nodeData: anchorNode.data,
        selAnchorSameNode: sel.anchorNode === anchorNode,
        selAnchorOffset: sel.anchorOffset,
      };
    });

    expect(replacedResult).toEqual({
      nodeData: "abc\u200B",
      selAnchorSameNode: true,
      selAnchorOffset: 4,
    });
    await expect
      .poll(() =>
        savedDrafts
          .at(-1)
          ?.parts?.filter((p) => typeof p === "string" && p !== "\n"),
      )
      .toEqual(["abc\u200B"]);

    // 2. Canceled beforeinput covering [0, 1] does NOT retire the live anchor:
    //    subsequent collapsed typing still strips the synthetic anchor, and removing the chip strips an orphaned anchor.
    await composer.fill("");
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    const canceledThenTypedResult = await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      // Dispatch a beforeinput covering [0, 1] that is canceled (no DOM mutation, no input event).
      const rSel = document.createRange();
      rSel.setStart(anchorNode, 0);
      rSel.setEnd(anchorNode, 1);
      sel.removeAllRanges();
      sel.addRange(rSel);
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "ignored",
        }),
      );

      // Now collapse to offset 1 and insert "hi" — synthetic leading U+200B must still be stripped.
      const r1 = document.createRange();
      r1.setStart(anchorNode, 1);
      r1.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r1);
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "hi",
        }),
      );
      anchorNode.data = "\u200Bhi";
      const rAfter = document.createRange();
      rAfter.setStart(anchorNode, anchorNode.data.length);
      rAfter.collapse(true);
      sel.removeAllRanges();
      sel.addRange(rAfter);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertText",
          data: "hi",
        }),
      );

      return {
        nodeData: anchorNode.data,
        selAnchorSameNode: sel.anchorNode === anchorNode,
        selAnchorOffset: sel.anchorOffset,
      };
    });

    expect(canceledThenTypedResult).toEqual({
      nodeData: "hi",
      selAnchorSameNode: true,
      selAnchorOffset: 2,
    });

    // Also verify a canceled beforeinput covering [0, 1] followed by chip removal strips the orphaned anchor.
    await composer.fill("");
    await selectParagraphText(page, 0);
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer).toBeFocused();

    await composer.evaluate((el) => {
      const sel = window.getSelection()!;
      const anchorNode = sel.anchorNode as Text;
      if (!anchorNode || anchorNode.nodeType !== Node.TEXT_NODE) {
        throw new Error("Expected caret in post-chip anchor Text node");
      }
      const rSel = document.createRange();
      rSel.setStart(anchorNode, 0);
      rSel.setEnd(anchorNode, 1);
      sel.removeAllRanges();
      sel.addRange(rSel);
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: "ignored",
        }),
      );
    });

    await composer.locator(".chip [data-chip-remove]").click();
    await expect(composer.locator(".chip")).toHaveCount(0);
    await expect
      .poll(() => composer.evaluate((el) => el.textContent || ""))
      .toBe("");
    await expect(
      page.locator(".composer-source > .composer-placeholder"),
    ).toBeVisible();
  });
});
