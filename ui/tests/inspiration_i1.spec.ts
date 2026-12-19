import { test, expect } from "@playwright/test";

function makeSessionSummary(id = "s1") {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title: "Inspiration test session",
    project_name: "polytoken-gui",
    project_path: "/tmp/polytoken-gui",
    lifecycle: "live",
    starred: false,
    activity: {
      turn_in_flight: false,
      active_job_count: 0,
      waiting_interrogative: false,
      unread_completion: false,
    },
  };
}

function makeSessionView(sessionKey = "local:s1") {
  return {
    session_key: sessionKey,
    daemon_epoch: "ep-1",
    header: {
      title: "Inspiration test session",
      project_cwd: "/tmp/polytoken-gui",
      cwd: "/tmp/polytoken-gui",
      facet: "default",
      model: "gpt-test",
    },
    catalog: {
      facets: ["default"],
      models: [{ locator: "gpt-test", label: "GPT Test" }],
      plugins: [],
      mcp_servers: [],
    },
    transcript: [],
    interrogatives: [],
    queued_inputs: [],
    fyi_updates: [],
    attached: {
      jobs: [],
      artifacts: [],
      surfaces: [],
      todos: [],
      active_plan: null,
    },
    has_older_history: false,
    oldest_history_token: null,
  };
}

test.describe("Slice I1: Codex Desktop inspiration wins", () => {
  test("I1-#1: downscales oversized PNG to <= 4 MiB and rejects animated GIF > 4 MiB", async ({
    page: p,
  }) => {
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          reply({
            app_mode: "headless_dev",
            dev_ui_feedback_enabled: false,
            polytoken_binary_version: "0.10.4",
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
            ],
            sessions: [makeSessionSummary()],
            archived_recent: [],
            themes: [],
            slash_commands: [],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
          return;
        }
        if (req.type === "subscribe_session") {
          reply(makeSessionView(req.session_key));
          return;
        }
        if (req.type === "session_evidence") {
          reply({ entries: [] });
          return;
        }
        reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.locator("[data-composer]")).toBeVisible();

    // 1. Synthesize a >4 MiB noisy PNG via canvas and attach it through the file input.
    const pngInfo = await p.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 1400;
      canvas.height = 1400;
      const ctx = canvas.getContext("2d")!;
      const imgData = ctx.createImageData(canvas.width, canvas.height);
      const data = imgData.data;
      let seed = 1337;
      for (let i = 0; i < data.length; i += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        data[i] = seed & 255;
        data[i + 1] = (seed >>> 8) & 255;
        data[i + 2] = (seed >>> 16) & 255;
        data[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((b) => resolve(b!), "image/png"),
      );
      const file = new File([blob], "huge-retina.png", { type: "image/png" });
      const input = document.querySelector<HTMLInputElement>(
        '.compose input[type="file"]',
      )!;
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return { originalBytes: blob.size };
    });

    expect(pngInfo.originalBytes).toBeGreaterThan(4 * 1024 * 1024);
    await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
      1,
      { timeout: 15_000 },
    );

    const attachedBytes = await p.evaluate(() => {
      const img = document.querySelector<HTMLImageElement>(
        '.compose button[title="Remove image"] img',
      )!;
      const b64 = img.src.split(",")[1] || "";
      return Math.floor((b64.length * 3) / 4);
    });
    expect(attachedBytes).toBeGreaterThan(0);
    expect(attachedBytes).toBeLessThanOrEqual(4 * 1024 * 1024);

    // 2. Synthesize a >4 MiB 2-frame animated GIF and verify rejection with inline error.
    await p.evaluate(() => {
      // Minimal valid GIF89a header + two 1x1 Image Descriptors + padding > 4 MiB
      const header = [
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
        0x01, 0x00, 0x01, 0x00, // 1x1
        0x00, 0x00, 0x00, // no GCT
        // Frame 1 (Image Descriptor 0x2C)
        0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        0x02, 0x02, 0x44, 0x01, 0x00,
        // Frame 2 (Image Descriptor 0x2C)
        0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        0x02, 0x02, 0x44, 0x01, 0x00,
      ];
      const total = 4 * 1024 * 1024 + 1024;
      const bytes = new Uint8Array(total);
      bytes.set(header, 0);
      bytes[total - 1] = 0x3b; // Trailer
      const file = new File([bytes], "anim.gif", { type: "image/gif" });
      const input = document.querySelector<HTMLInputElement>(
        '.compose input[type="file"]',
      )!;
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await expect(p.locator(".compose .notice")).toContainText(
      "Animated GIF exceeds 4 MB limit",
    );
    // Still only the 1 downscaled PNG attached
    await expect(p.locator('.compose button[title="Remove image"]')).toHaveCount(
      1,
    );
  });

  test("I1-#2: full-pane drag-and-drop overlay activates on center pane and attaches dropped file", async ({
    page: p,
  }) => {
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          reply({
            app_mode: "headless_dev",
            dev_ui_feedback_enabled: false,
            polytoken_binary_version: "0.10.4",
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
            ],
            sessions: [makeSessionSummary()],
            archived_recent: [],
            themes: [],
            slash_commands: [],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
          return;
        }
        if (req.type === "subscribe_session") {
          reply(makeSessionView(req.session_key));
          return;
        }
        if (req.type === "session_evidence" || req.type === "search_session_files") {
          reply({ entries: [] });
          return;
        }
        reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.locator(".chat .thread")).toBeVisible();

    // Drag a file over the center transcript pane (outside .compose)
    await p.evaluate(() => {
      const thread = document.querySelector(".chat .thread")!;
      const dt = new DataTransfer();
      dt.items.add(new File(["hello dropped file"], "notes.txt", { type: "text/plain" }));
      thread.dispatchEvent(
        new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });

    const overlay = p.locator("[data-drop-overlay]");
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText("Drop files or images to attach");
    await expect(overlay).toHaveAttribute("inert", "");
    const pointerEvents = await overlay.evaluate(
      (el) => getComputedStyle(el).pointerEvents,
    );
    expect(pointerEvents).toBe("none");

    // Drop the file on the center transcript pane
    await p.evaluate(() => {
      const thread = document.querySelector(".chat .thread")!;
      const dt = new DataTransfer();
      dt.items.add(new File(["hello dropped file"], "notes.txt", { type: "text/plain" }));
      thread.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });

    await expect(overlay).toHaveCount(0);
    await expect(p.locator("[data-composer]")).toContainText("hello dropped file");
  });

  test("I1-#7: Cmd+= / Cmd+- / Cmd+0 adjust --pt-font-size, scale rendered typography, stay overflow-free at 760x520, and hydrate from ClientStoreSnapshot", async ({
    page: p,
  }) => {
    const savedPrefs: Array<Record<string, unknown>> = [];
    let serverFontSizePx: number | undefined;
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          reply({
            app_mode: "headless_dev",
            dev_ui_feedback_enabled: false,
            polytoken_binary_version: "0.10.4",
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
            ],
            sessions: [makeSessionSummary()],
            archived_recent: [],
            themes: [],
            slash_commands: [
              {
                canonical: "/model",
                aliases: ["/m"],
                category: "choice",
                description: "Switch model & reasoning effort",
              },
            ],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              preferences: {
                keymap_overrides: {},
                ssh_hosts: [],
                ...(serverFontSizePx !== undefined
                  ? { font_size_px: serverFontSizePx }
                  : {}),
              },
            },
          });
          return;
        }
        if (req.type === "save_preferences") {
          savedPrefs.push(req.preferences);
          if (typeof req.preferences?.font_size_px === "number") {
            serverFontSizePx = req.preferences.font_size_px;
          }
          reply({ applied: true });
          return;
        }
        if (req.type === "subscribe_session") {
          reply(makeSessionView(req.session_key));
          return;
        }
        if (req.type === "session_evidence") {
          reply({ entries: [] });
          return;
        }
        reply();
      });
    });

    await p.goto("/?pt_token=test");
    await expect(p.locator(".shell")).toBeVisible();
    const composer = p.locator("[data-composer]");
    await expect(composer).toBeVisible();

    const getRootFontSize = () =>
      p.evaluate(() =>
        getComputedStyle(document.documentElement)
          .getPropertyValue("--pt-font-size")
          .trim(),
      );

    expect(await getRootFontSize()).toBe("14px");

    // Open slash suggestions at baseline 14px and record computed font sizes
    await composer.click();
    await composer.fill("/mo");
    const desc = p.locator("[data-suggestion-desc]").first();
    await expect(desc).toBeVisible();
    const baselineSizes = await p.evaluate(() => {
      const comp = document.querySelector("[data-composer]")!;
      const suggestionDesc = document.querySelector("[data-suggestion-desc]")!;
      return {
        composer: parseFloat(getComputedStyle(comp).fontSize),
        desc: parseFloat(getComputedStyle(suggestionDesc).fontSize),
      };
    });

    // Step up to 24px (10 steps from 14px) with Meta+Equal
    for (let i = 0; i < 10; i++) {
      await p.keyboard.press("Meta+Equal");
    }
    expect(await getRootFontSize()).toBe("24px");
    expect(savedPrefs.at(-1)).toEqual({ font_size_px: 24 });

    // Assert rendered typography actually scaled up for both composer and slash description
    const zoomedSizes = await p.evaluate(() => {
      const comp = document.querySelector("[data-composer]")!;
      const suggestionDesc = document.querySelector("[data-suggestion-desc]")!;
      return {
        composer: parseFloat(getComputedStyle(comp).fontSize),
        desc: parseFloat(getComputedStyle(suggestionDesc).fontSize),
      };
    });
    expect(zoomedSizes.composer).toBeGreaterThan(baselineSizes.composer + 5);
    expect(zoomedSizes.desc).toBeGreaterThan(baselineSizes.desc + 4);

    // Narrow viewport (760x520) at 24px must have zero horizontal document or sidebar overflow
    // and every visible sidebar control must stay strictly inside the sidebar's right edge.
    await p.setViewportSize({ width: 760, height: 520 });
    const overflowMetrics = await p.evaluate(() => {
      const sidebar = document.querySelector<HTMLElement>("aside.sidebar")!;
      const sidebarRect = sidebar.getBoundingClientRect();
      const searchBtn = Array.from(sidebar.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Search sessions"),
      )!;
      const searchKbd = searchBtn.querySelector("kbd")!;
      const archiveBtn = Array.from(sidebar.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Archive"),
      )!;
      const hostsBtn = sidebar.querySelector<HTMLElement>('button[title="Hosts"]')!;
      const controls = Array.from(
        sidebar.querySelectorAll<HTMLElement>(":scope > button, :scope > .row button, :scope kbd"),
      )
        .filter((el) => el.offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            label: (el.getAttribute("title") || el.textContent || "").trim(),
            left: r.left,
            right: r.right,
          };
        });
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        sidebarScrollWidth: sidebar.scrollWidth,
        sidebarClientWidth: sidebar.clientWidth,
        sidebarLeft: sidebarRect.left,
        sidebarRight: sidebarRect.right,
        searchBtnRight: searchBtn.getBoundingClientRect().right,
        searchKbdRight: searchKbd.getBoundingClientRect().right,
        archiveBtnRight: archiveBtn.getBoundingClientRect().right,
        hostsBtnLeft: hostsBtn.getBoundingClientRect().left,
        controls,
      };
    });
    expect(overflowMetrics.scrollWidth).toBeLessThanOrEqual(
      overflowMetrics.innerWidth + 1,
    );
    expect(overflowMetrics.sidebarScrollWidth).toBeLessThanOrEqual(
      overflowMetrics.sidebarClientWidth + 1,
    );
    expect(overflowMetrics.searchBtnRight).toBeLessThanOrEqual(
      overflowMetrics.sidebarRight + 0.5,
    );
    expect(overflowMetrics.searchKbdRight).toBeLessThanOrEqual(
      overflowMetrics.sidebarRight + 0.5,
    );
    expect(overflowMetrics.archiveBtnRight).toBeLessThanOrEqual(
      overflowMetrics.sidebarRight + 0.5,
    );
    expect(overflowMetrics.archiveBtnRight).toBeLessThanOrEqual(
      overflowMetrics.hostsBtnLeft + 0.5,
    );
    for (const ctrl of overflowMetrics.controls) {
      expect(ctrl.left, `sidebar control ${ctrl.label} left`).toBeGreaterThanOrEqual(
        overflowMetrics.sidebarLeft - 0.5,
      );
      expect(ctrl.right, `sidebar control ${ctrl.label} right`).toBeLessThanOrEqual(
        overflowMetrics.sidebarRight + 0.5,
      );
    }
    await p.setViewportSize({ width: 1280, height: 720 });

    // Clear localStorage completely and reload: verify hydration from persisted ClientStoreSnapshot.preferences.font_size_px
    serverFontSizePx = 18;
    await p.evaluate(() => localStorage.clear());
    await p.reload();
    await expect(p.locator(".shell")).toBeVisible();
    expect(await getRootFontSize()).toBe("18px");

    // Step down with Meta+Minus, then reset with Meta+Digit0
    await p.keyboard.press("Meta+Minus");
    expect(await getRootFontSize()).toBe("17px");
    await p.keyboard.press("Meta+Digit0");
    expect(await getRootFontSize()).toBe("14px");

    // Verify Appearance modal Font Size controls
    await p.locator('button[title="Appearance"]').click();
    await expect(p.locator("[data-font-size-value]")).toHaveText("14px");
    await p.locator("[data-font-size-inc]").click();
    await expect(p.locator("[data-font-size-value]")).toHaveText("15px");
    expect(await getRootFontSize()).toBe("15px");
    await p.locator("[data-font-size-reset]").click();
    await expect(p.locator("[data-font-size-value]")).toHaveText("14px");
    expect(await getRootFontSize()).toBe("14px");
  });

  test("I1-#9: slash-command popover renders description & aliases and flips placement cleanly", async ({
    page: p,
  }) => {
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          reply({
            app_mode: "headless_dev",
            dev_ui_feedback_enabled: false,
            polytoken_binary_version: "0.10.4",
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
            ],
            sessions: [makeSessionSummary()],
            archived_recent: [],
            themes: [],
            slash_commands: [
              {
                canonical: "/model",
                aliases: ["/m"],
                category: "choice",
                description: "Switch model & reasoning effort",
              },
              {
                canonical: "/help",
                aliases: ["/h"],
                category: "immediate",
                description: "Show available commands",
              },
              {
                canonical: "/mode",
                aliases: [],
                category: "choice",
                description: "Switch session interaction mode",
              },
              {
                canonical: "/memory",
                aliases: ["/mem"],
                category: "immediate",
                description: "Inspect saved session memory",
              },
              {
                canonical: "/mcp",
                aliases: [],
                category: "immediate",
                description: "Manage connected MCP servers",
              },
              {
                canonical: "/merge",
                aliases: [],
                category: "immediate",
                description: "Review merge state for branch",
              },
              {
                canonical: "/metrics",
                aliases: [],
                category: "immediate",
                description: "Show token and latency metrics",
              },
              {
                canonical: "/monitor",
                aliases: ["/mon"],
                category: "immediate",
                description: "Monitor background jobs",
              },
            ],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
          return;
        }
        if (req.type === "subscribe_session") {
          reply(makeSessionView(req.session_key));
          return;
        }
        if (req.type === "session_evidence") {
          reply({ entries: [] });
          return;
        }
        if (req.type === "search_session_files") {
          const longNestedBase =
            "important_target_file_with_an_extremely_long_descriptive_basename_for_session_diagnostics_viewport_clamping_and_popover_wrapping_verification_coverage_test_suite.rs";
          const wideGlyphBase = `important-${"W".repeat(151)}.rs`;
          reply({
            entries: [
              {
                path: "crates/very-long-directory-name/nested/deeply/inside/src/important_target_file_with_a_long_descriptive_name_for_session_diagnostics.rs",
              },
              {
                path: "important_target_file_with_a_long_descriptive_name_for_session_diagnostics.rs",
              },
              {
                path: `crates/very-long-directory-name/nested/src/${longNestedBase}`,
              },
              {
                path: `crates/very-long-directory-name/nested/src/${wideGlyphBase}`,
              },
            ],
          });
          return;
        }
        reply();
      });
    });

    await p.goto("/?pt_token=test");
    const composer = p.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await composer.fill("/mo");

    const listbox = p.locator(".suggestions");
    await expect(listbox).toBeVisible();
    await expect(listbox).toHaveAttribute("data-placement", "top");
    await expect(listbox.locator(".suggestion-name").first()).toHaveText("/model");
    await expect(listbox.locator("[data-suggestion-aliases]").first()).toHaveText("/m");
    await expect(listbox.locator("[data-suggestion-desc]").first()).toHaveText(
      "Switch model & reasoning effort",
    );

    // Move composer near the top of the viewport (< 240px above) and verify placement flips to "bottom"
    await p.evaluate(() => {
      const compose = document.querySelector<HTMLElement>(".compose")!;
      compose.style.position = "fixed";
      compose.style.top = "48px";
      compose.style.left = "260px";
      compose.style.width = "500px";
      window.dispatchEvent(new Event("resize"));
    });
    await expect(listbox).toHaveAttribute("data-placement", "bottom");

    // Reset inline positioning and verify multi-row keyboard navigation scrolls the active
    // option into view at 24px font size across both 1340x870 and 760x520 viewports.
    await p.evaluate(() => {
      const compose = document.querySelector<HTMLElement>(".compose")!;
      compose.style.position = "";
      compose.style.top = "";
      compose.style.left = "";
      compose.style.width = "";
      window.dispatchEvent(new Event("resize"));
    });
    for (let i = 0; i < 10; i++) {
      await p.keyboard.press("Meta+Equal");
    }

    for (const vp of [
      { width: 1340, height: 870 },
      { width: 760, height: 520 },
    ]) {
      await p.setViewportSize(vp);
      await composer.click();
      await composer.fill("");
      await composer.fill("/m");
      await expect(listbox).toBeVisible();
      const options = listbox.locator('[role="option"]');
      expect(await options.count()).toBeGreaterThanOrEqual(7);
      await expect(options.first()).toHaveAttribute("aria-selected", "true");

      // Wrap from first row to last row via ArrowUp and verify active row is scrolled into view
      await p.keyboard.press("ArrowUp");
      await expect(options.last()).toHaveAttribute("aria-selected", "true");
      await expect
        .poll(async () =>
          p.evaluate(() => {
            const list = document.querySelector<HTMLElement>(".suggestions")!;
            const active = list.querySelector<HTMLElement>(
              '[role="option"][aria-selected="true"]',
            )!;
            const lr = list.getBoundingClientRect();
            const ar = active.getBoundingClientRect();
            return (
              list.scrollHeight > list.clientHeight &&
              ar.top >= lr.top - 1 &&
              ar.bottom <= lr.bottom + 1
            );
          }),
        )
        .toBe(true);

      // Long @file paths (both nested and root-level without '/') must wrap long basenames
      // without horizontal clipping and stay strictly inside .suggestion-row and .suggestions at 24px.
      await composer.click();
      await composer.fill("");
      await composer.fill("@important");
      await expect(listbox).toBeVisible();
      const fileRows = listbox.locator(".suggestion-row");
      await expect(fileRows.nth(0).locator(".suggestion-file-base")).toHaveText(
        "important_target_file_with_a_long_descriptive_name_for_session_diagnostics.rs",
      );
      await expect(fileRows.nth(1).locator(".suggestion-file-dir")).toHaveCount(0);
      await expect(fileRows.nth(1).locator(".suggestion-file-base")).toHaveText(
        "@important_target_file_with_a_long_descriptive_name_for_session_diagnostics.rs",
      );
      for (const rowIdx of [0, 1]) {
        const fileMetrics = await p.evaluate((idx) => {
          const list = document.querySelector<HTMLElement>(".suggestions")!;
          const row = list.querySelectorAll<HTMLElement>(".suggestion-row")[idx]!;
          const base = row.querySelector<HTMLElement>(".suggestion-file-base")!;
          const lr = list.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          const br = base.getBoundingClientRect();
          return {
            rowScrollWidth: row.scrollWidth,
            rowClientWidth: row.clientWidth,
            baseScrollWidth: base.scrollWidth,
            baseClientWidth: base.clientWidth,
            listLeft: lr.left,
            listRight: lr.right,
            rowLeft: rr.left,
            rowRight: rr.right,
            baseLeft: br.left,
            baseRight: br.right,
            baseWidth: br.width,
          };
        }, rowIdx);
        expect(fileMetrics.baseScrollWidth).toBeLessThanOrEqual(
          fileMetrics.baseClientWidth + 1,
        );
        expect(fileMetrics.rowScrollWidth).toBeLessThanOrEqual(
          fileMetrics.rowClientWidth + 1,
        );
        expect(fileMetrics.rowLeft).toBeGreaterThanOrEqual(
          fileMetrics.listLeft - 1,
        );
        expect(fileMetrics.rowRight).toBeLessThanOrEqual(
          fileMetrics.listRight + 1,
        );
        expect(fileMetrics.baseWidth).toBeGreaterThan(20);
        expect(fileMetrics.baseLeft).toBeGreaterThanOrEqual(
          fileMetrics.rowLeft - 1,
        );
        expect(fileMetrics.baseRight).toBeLessThanOrEqual(
          fileMetrics.rowRight + 1,
        );
      }
    }

    // Multiline composer (7 newlines) at 760x520 and 24px: .suggestions must clamp its
    // max-height to unobstructed space below the topbar/workbench-bar so the active option
    // (including a 164-char nested filename) and its .suggestion-file-base stay completely
    // below the header and inside .suggestions during ArrowDown/ArrowUp.
    await p.setViewportSize({ width: 760, height: 520 });
    const assertActiveUnobstructed = async () => {
      await expect
        .poll(async () =>
          p.evaluate(() => {
            const list = document.querySelector<HTMLElement>(".suggestions");
            const active = list?.querySelector<HTMLElement>(
              '[role="option"][aria-selected="true"]',
            );
            if (!list || !active) return false;
            let headerBottom = 0;
            for (const sel of [".topbar", ".workbench-bar"]) {
              const bar = document.querySelector<HTMLElement>(sel);
              if (bar) {
                const br = bar.getBoundingClientRect();
                if (br.height > 0) headerBottom = Math.max(headerBottom, br.bottom);
              }
            }
            const lr = list.getBoundingClientRect();
            const ar = active.getBoundingClientRect();
            const activeFits =
              lr.top >= headerBottom - 1 &&
              ar.top >= headerBottom - 1 &&
              ar.top >= lr.top - 1 &&
              ar.bottom <= lr.bottom + 1;
            const base = active.querySelector<HTMLElement>(".suggestion-file-base");
            if (!base) return activeFits;
            const br = base.getBoundingClientRect();
            return (
              activeFits &&
              br.top >= headerBottom - 1 &&
              br.top >= lr.top - 1 &&
              br.bottom <= lr.bottom + 1 &&
              base.scrollWidth <= base.clientWidth + 1
            );
          }),
        )
        .toBe(true);
    };

    for (const token of ["@important", "/m"]) {
      await composer.click();
      await composer.fill("");
      await composer.fill("\n\n\n\n\n\n\n" + token);
      await expect(listbox).toBeVisible();
      await assertActiveUnobstructed();
      await p.keyboard.press("ArrowDown");
      await assertActiveUnobstructed();
      if (token === "@important") {
        // Navigate to the 3rd option (164-char descriptive nested filename ending in .rs)
        await p.keyboard.press("ArrowDown");
        const activeBase = listbox.locator(
          '[role="option"][aria-selected="true"] .suggestion-file-base',
        );
        await expect(activeBase).toBeVisible();
        const activeBaseText = await activeBase.textContent();
        expect(activeBaseText?.length).toBe(164);
        expect(activeBaseText?.endsWith(".rs")).toBe(true);
        await assertActiveUnobstructed();

        // Navigate to the 4th option (164-char wide-glyph 'W' filename)
        await p.keyboard.press("ArrowDown");
        await expect(activeBase).toBeVisible();
        await expect(activeBase).toHaveText(`important-${"W".repeat(151)}.rs`);
        await assertActiveUnobstructed();
      }
      await p.keyboard.press("ArrowUp");
      await assertActiveUnobstructed();
    }
  });

  test("I1-#11: top-level Diagnostic ErrorBoundary renders Retry/Reload/Copy diagnostics and recovers", async ({
    page: p,
  }) => {
    let serverWs: { send: (data: string) => void } | null = null;
    await p.routeWebSocket("**/api/bridge*", (ws) => {
      serverWs = ws;
      ws.onMessage((m) => {
        const { req, id } = JSON.parse(String(m));
        const reply = (data: unknown = { applied: true }) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        if (req.type === "get_bootstrap") {
          reply({
            app_mode: "headless_dev",
            dev_ui_feedback_enabled: false,
            polytoken_binary_version: "0.10.4",
            hosts: [
              {
                host_id: "local",
                label: "Local",
                is_local: true,
                connection_state: "connected",
              },
            ],
            sessions: [makeSessionSummary()],
            archived_recent: [],
            themes: [],
            slash_commands: [],
            tui_actions: [],
            tools: [],
            client_store: {
              prompt_drafts: {},
              interview_drafts: {},
              view_strips: {},
              preferences: { keymap_overrides: {}, ssh_hosts: [] },
            },
          });
          return;
        }
        if (req.type === "subscribe_session") {
          reply(makeSessionView(req.session_key));
          return;
        }
        if (req.type === "session_evidence") {
          reply({ entries: [] });
          return;
        }
        reply();
      });
    });

    await p.goto("/?pt_token=test-secret-token");
    await expect(p.locator(".shell")).toBeVisible();

    // Stub clipboard writeText to capture copied diagnostics and inject synthetic exceptions
    // containing secrets, a mutating name getter, and an RpcCallError with an untrusted code.
    await p.evaluate(async () => {
      const transportPath = "/src/transport.ts";
      const { RpcCallError } = (await import(transportPath)) as {
        RpcCallError: new (code: string, message: string, raw?: unknown) => Error;
      };
      (window as unknown as { __copiedDiag?: string }).__copiedDiag = "";
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (txt: string) => {
            (window as unknown as { __copiedDiag?: string }).__copiedDiag = txt;
          },
        },
      });
      const origReplace = String.prototype.replace;
      String.prototype.replace = function (this: string, ...args: unknown[]) {
        const self = String(this);
        if (self.includes("SECRET_PROMPT_MARKER")) {
          const err = new Error(
            "Synthetic crash:\nSECRET_PROMPT_MARKER@app.js:1:2\npt_token=tok_secret_999",
          ) as Error & { code?: string };
          err.name = "tok_secret_name";
          err.code = "tok_secret_999";
          err.stack = [
            "tok_secret_name: Synthetic crash:",
            "SECRET_PROMPT_MARKER@app.js:1:2",
            "groupKeyOf@http://127.0.0.1:5187/src/Shell.tsx?pt_token=tok_secret_999&p=SECRET_PROMPT_MARKER:42:13",
            "    at renderRow (http://127.0.0.1:5187/src/Shell.tsx?pt_token=tok_secret_999:88:7)",
          ].join("\n");
          throw err;
        }
        if (self.includes("SECRET_GETTER_MARKER")) {
          const err = new Error("Synthetic getter crash");
          let reads = 0;
          Object.defineProperty(err, "name", {
            configurable: true,
            get() {
              reads += 1;
              return reads === 1 ? "Error" : "tok_secret_999";
            },
          });
          throw err;
        }
        if (self.includes("SECRET_RPC_MARKER")) {
          throw new RpcCallError("tok_secret_999", "msg");
        }
        return origReplace.apply(this, args as Parameters<typeof origReplace>);
      } as typeof String.prototype.replace;
    });

    // Trigger a genuine render error inside Shell (groupKeyOf) carrying the secret markers
    serverWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [
            {
              ...makeSessionSummary("broken"),
              project_path: "/tmp/SECRET_PROMPT_MARKER",
            },
          ],
          archived_recent: [],
        },
      }),
    );

    const boundary = p.locator('[data-error-boundary="app"]');
    await expect(boundary).toBeVisible();
    await expect(boundary).toContainText("Something went wrong");
    await expect(boundary.locator("[data-error-retry]")).toBeVisible();
    await expect(boundary.locator("[data-error-reload]")).toBeVisible();
    await expect(boundary.locator("[data-error-copy]")).toBeVisible();

    // Click Copy diagnostics and verify safe JSON output excludes arbitrary exception content
    await boundary.locator("[data-error-copy]").click();
    await expect(boundary.locator("[data-error-copy]")).toHaveText("Copied");

    const copiedText = await p.evaluate(
      () => (window as unknown as { __copiedDiag?: string }).__copiedDiag || "",
    );
    expect(copiedText).not.toContain("test-secret-token");
    expect(copiedText).not.toContain("SECRET_PROMPT_MARKER");
    expect(copiedText).not.toContain("pt_token=tok_secret_999");
    expect(copiedText).not.toContain("tok_secret_999");
    expect(copiedText).not.toContain("tok_secret_name");
    expect(copiedText).not.toContain("app.js");
    const parsed = JSON.parse(copiedText);
    expect(parsed.scope).toBe("app");
    expect(parsed.error_name).toBe("Error");
    expect(parsed.error_code).toBeUndefined();
    expect(parsed.stack_frames).toBeUndefined();
    expect(parsed.error).toBeUndefined();
    expect(parsed.message).toBeUndefined();
    expect(parsed.host_connection_states).toEqual([
      { host_id: "local", connection_state: "connected" },
    ]);
    expect(parsed.visibility_state).toBeTruthy();
    expect(parsed.timestamp).toBeTruthy();

    // Restore valid fleet state and click Try again -> Shell recovers cleanly
    serverWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [makeSessionSummary()],
          archived_recent: [],
        },
      }),
    );
    await boundary.locator("[data-error-retry]").click();
    await expect(p.locator(".shell")).toBeVisible();
    await expect(boundary).toHaveCount(0);

    // Regression: Error with a mutating `name` getter returning "Error" first and "tok_secret_999" second
    // must be read once so error_name is "Error" and "tok_secret_999" never leaks.
    await p.evaluate(() => {
      (window as unknown as { __copiedDiag?: string }).__copiedDiag = "";
    });
    serverWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [
            {
              ...makeSessionSummary("broken-getter"),
              project_path: "/tmp/SECRET_GETTER_MARKER",
            },
          ],
          archived_recent: [],
        },
      }),
    );
    await expect(boundary).toBeVisible();
    await boundary.locator("[data-error-copy]").click();
    await expect(boundary.locator("[data-error-copy]")).toHaveText("Copied");
    const getterDiag = await p.evaluate(
      () => (window as unknown as { __copiedDiag?: string }).__copiedDiag || "",
    );
    expect(getterDiag).not.toContain("tok_secret_999");
    expect(JSON.parse(getterDiag).error_name).toBe("Error");

    serverWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [makeSessionSummary()],
          archived_recent: [],
        },
      }),
    );
    await boundary.locator("[data-error-retry]").click();
    await expect(p.locator(".shell")).toBeVisible();
    await expect(boundary).toHaveCount(0);

    // Regression: RpcCallError with an untrusted code ("tok_secret_999") must omit error_code
    // and never leak "tok_secret_999" into copied diagnostics.
    await p.evaluate(() => {
      (window as unknown as { __copiedDiag?: string }).__copiedDiag = "";
    });
    serverWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [
            {
              ...makeSessionSummary("broken-rpc"),
              project_path: "/tmp/SECRET_RPC_MARKER",
            },
          ],
          archived_recent: [],
        },
      }),
    );
    await expect(boundary).toBeVisible();
    await boundary.locator("[data-error-copy]").click();
    await expect(boundary.locator("[data-error-copy]")).toHaveText("Copied");
    const rpcDiag = await p.evaluate(
      () => (window as unknown as { __copiedDiag?: string }).__copiedDiag || "",
    );
    expect(rpcDiag).not.toContain("tok_secret_999");
    const parsedRpc = JSON.parse(rpcDiag);
    expect(parsedRpc.error_name).toBe("RpcCallError");
    expect(parsedRpc.error_code).toBeUndefined();

    serverWs!.send(
      JSON.stringify({
        event: {
          type: "sessions_updated",
          sessions: [makeSessionSummary()],
          archived_recent: [],
        },
      }),
    );
    await boundary.locator("[data-error-retry]").click();
    await expect(p.locator(".shell")).toBeVisible();
    await expect(boundary).toHaveCount(0);
  });
});
