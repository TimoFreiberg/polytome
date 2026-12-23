import { test, expect, type Page } from "@playwright/test";

function makeSessionSummary(opts?: { hostId?: string; remoteHostLabel?: string }) {
  const hostId = opts?.hostId ?? "local";
  return {
    session_key: `${hostId}:r18`,
    session_id: "r18",
    host_id: hostId,
    remote_host_label: opts?.remoteHostLabel ?? null,
    title: "R18 Composer Drops & A11y",
    project_name: "atlas",
    project_path: "/repo/atlas",
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

function makeView(sessionKey: string) {
  return {
    session_key: sessionKey,
    header: {
      title: "R18 Composer Drops & A11y",
      cwd: "/repo/atlas",
      project_cwd: "/repo/atlas",
      active_model: "Model",
      permission_monitor: "standard",
      active_facet: "execute",
    },
    catalog: {
      models: [{ locator: "Model", provider: "test" }],
      facets: [{ name: "execute", description: "Execute" }],
      mcp_servers: [],
    },
    transcript: [
      {
        kind: "turn",
        turn_id: "t-1",
        prompt_id: "p-1",
        generation: 1,
        user_prompt: { text: "Verify R18 composer behavior" },
        pre_answer_prose: [],
        activity_groups: [],
        completion: { state: "completed_collapsed", duration_ms: 120 },
        final_answer_markdown: "Ready for R18 checks.",
      },
    ],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
    queued_inputs: [],
    fyi_updates: [],
  };
}

async function setupMock(
  page: Page,
  opts?: {
    hostId?: string;
    remoteHostLabel?: string;
    holdFileSearch?: boolean;
    fileSearchEntries?: Array<{ path: string; kind: "file" | "dir" }>;
  },
) {
  const summary = makeSessionSummary({
    hostId: opts?.hostId,
    remoteHostLabel: opts?.remoteHostLabel,
  });
  const fileSearchCalls: Array<{ query: string; type: string }> = [];
  let releaseFileSearch: (() => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const { id, req } = JSON.parse(String(raw));
      if (!req || typeof req.type !== "string") return;
      const reply = (data: unknown = { applied: true }) =>
        ws.send(JSON.stringify({ id, res: { ok: true, data } }));

      if (req.type === "get_bootstrap") {
        return reply({
          sessions: [summary],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return reply(makeView(summary.session_key));
      }
      if (req.type === "session_evidence") {
        return reply({ session_key: summary.session_key, entries: [] });
      }
      if (
        req.type === "search_session_files" ||
        req.type === "search_project_files"
      ) {
        fileSearchCalls.push({ query: String(req.query ?? ""), type: req.type });
        const entries = opts?.fileSearchEntries ?? [];
        if (opts?.holdFileSearch) {
          releaseFileSearch = () => reply({ entries, truncated: false });
          return;
        }
        return reply({ entries, truncated: false });
      }
      return reply();
    });
  });

  await page.goto("/?pt_token=test");
  await expect(page.getByText("Ready for R18 checks.")).toBeVisible();

  return {
    composer: page.locator("[data-composer]"),
    fileSearchCalls,
    releaseSearch: () => {
      releaseFileSearch?.();
      releaseFileSearch = null;
    },
  };
}

test.describe("R18 Composer drop validation and combobox a11y", () => {
  test("mismatched, reordered, and ambiguous text/uri-list drops fall back to file contents", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const { composer } = await setupMock(page);
    await composer.click();

    // 1. Mismatched basename: File("notes.txt") with URI pointing to secret.ts
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["LOCAL_NOTES_BODY"], "notes.txt", { type: "text/plain" }));
      dt.setData("text/uri-list", "file:///repo/atlas/src/secret.ts");
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(composer).toContainText("LOCAL_NOTES_BODY");
    await expect(composer).not.toContainText("@src/secret.ts");

    // Clear composer before next drop
    await composer.evaluate((el) => {
      el.textContent = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // 2. Reordered URI list: [a.txt, b.txt] with [b.txt, a.txt]
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["ALPHA_BODY "], "a.txt", { type: "text/plain" }));
      dt.items.add(new File(["BETA_BODY"], "b.txt", { type: "text/plain" }));
      dt.setData(
        "text/uri-list",
        "file:///repo/atlas/b.txt\nfile:///repo/atlas/a.txt",
      );
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(composer).toContainText("ALPHA_BODY");
    await expect(composer).toContainText("BETA_BODY");
    await expect(composer).not.toContainText("@b.txt");
    await expect(composer).not.toContainText("@a.txt");

    // Clear composer before next drop
    await composer.evaluate((el) => {
      el.textContent = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // 3. Ambiguous duplicate basenames: two index.ts files from different dirs
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["INDEX_ONE "], "index.ts", { type: "text/plain" }));
      dt.items.add(new File(["INDEX_TWO"], "index.ts", { type: "text/plain" }));
      dt.setData(
        "text/uri-list",
        "file:///repo/atlas/pkg-a/index.ts\nfile:///repo/atlas/pkg-b/index.ts",
      );
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(composer).toContainText("INDEX_ONE");
    await expect(composer).toContainText("INDEX_TWO");
    await expect(composer).not.toContainText("@pkg-a/index.ts");
    await expect(composer).not.toContainText("@pkg-b/index.ts");

    // Clear composer before control case
    await composer.evaluate((el) => {
      el.textContent = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // 4. Control: uniquely matched decoded basename attaches @path
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(["SHOULD_NOT_INLINE"], "my notes.txt", { type: "text/plain" }),
      );
      dt.setData("text/uri-list", "file:///repo/atlas/docs/my%20notes.txt");
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(composer).toContainText("@docs/my notes.txt");
    await expect(composer).not.toContainText("SHOULD_NOT_INLINE");
  });

  test("remote SSH session never resolves local dropped paths to remote @paths", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const { composer } = await setupMock(page, {
      hostId: "ssh:devbox",
      remoteHostLabel: "devbox",
    });
    await composer.click();

    // 1. Text file drop with matching file:// URI falls back to content attachment
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      const file = new File(["REMOTE_FALLBACK_CONTENT"], "config.json", {
        type: "application/json",
      });
      Object.defineProperty(file, "path", {
        value: "/repo/atlas/src/config.json",
        configurable: true,
      });
      dt.items.add(file);
      dt.setData("text/uri-list", "file:///repo/atlas/src/config.json");
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(composer).toContainText("REMOTE_FALLBACK_CONTENT");
    await expect(composer).not.toContainText("@src/config.json");

    // 2. Non-text file drop in remote session surfaces explicit warning
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "archive.zip", {
          type: "application/zip",
        }),
      );
      dt.setData("text/uri-list", "file:///repo/atlas/archive.zip");
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(page.locator(".notice")).toContainText(
      "Unsupported dropped file: archive.zip",
    );
    await expect(composer).not.toContainText("@archive.zip");

    // 3. URI-only drop in remote session refuses local path and shows explicit warning
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData("text/uri-list", "file:///repo/atlas/src/main.rs");
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(page.locator(".notice")).toContainText(
      "Cannot attach local file path to a remote session.",
    );
    await expect(composer).not.toContainText("@src/main.rs");
  });

  test("multi-entry URI-only drops attach all validated entries and enforce whole-list validation", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const { composer } = await setupMock(page);
    await composer.click();

    // 1. Multi-entry URI-only drop with comments attaches every validated entry
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData(
        "text/uri-list",
        [
          "# Finder multi-file drop",
          "file:///repo/atlas/src/a.ts",
          "file:///repo/atlas/src/b.ts",
          "file:///tmp/outside.txt",
        ].join("\r\n"),
      );
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(composer).toContainText("@src/a.ts");
    await expect(composer).toContainText("@src/b.ts");
    await expect(composer).toContainText("@/tmp/outside.txt");

    // Clear composer before testing whole-list validation failure
    await composer.evaluate((el) => {
      el.textContent = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // 2. Second entry invalid rejects entire list (does not silently attach first entry)
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData(
        "text/uri-list",
        [
          "file:///repo/atlas/src/valid.ts",
          "file://remote-host/etc/passwd",
        ].join("\n"),
      );
      el.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    });
    await expect(page.locator(".notice")).toContainText(
      "Unsupported dropped file URI.",
    );
    await expect(composer).not.toContainText("@src/valid.ts");
  });

  test("combobox keeps aria-controls pointing to mounted role=listbox with role=status while searching and empty", async ({
    page,
  }) => {
    page.on("pageerror", (err) => {
      throw err;
    });

    const { composer, fileSearchCalls, releaseSearch } = await setupMock(page, {
      holdFileSearch: true,
      fileSearchEntries: [],
    });

    await expect(composer).toHaveAttribute("aria-expanded", "false");
    expect(await composer.getAttribute("aria-controls")).toBeNull();

    await composer.click();
    await page.keyboard.insertText("@zzz_missing");

    // Searching state: aria-expanded="true", aria-controls resolves to mounted role="listbox"
    await expect(composer).toHaveAttribute("aria-expanded", "true");
    const controlsId = await composer.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();

    const listbox = page.locator(`#${controlsId}`);
    await expect(listbox).toBeVisible();
    await expect(listbox).toHaveAttribute("role", "listbox");
    await expect(listbox).toHaveAttribute("aria-busy", "true");

    const statusRegion = listbox.locator('[role="status"]');
    await expect(statusRegion).toBeVisible();
    await expect(statusRegion).toContainText("Searching files…");

    // Release search with empty results: same mounted listbox stays controlled with status text
    await expect.poll(() => fileSearchCalls.length).toBe(1);
    releaseSearch();

    await expect(composer).toHaveAttribute("aria-expanded", "true");
    await expect(composer).toHaveAttribute("aria-controls", controlsId!);
    await expect(listbox).toBeVisible();
    await expect(listbox).toHaveAttribute("role", "listbox");
    await expect(listbox).not.toHaveAttribute("aria-busy", "true");
    await expect(statusRegion).toContainText("No matching files");

    // Dismissing collapses combobox, clears aria-controls, and unmounts listbox
    await page.keyboard.press("Escape");
    await expect(composer).toHaveAttribute("aria-expanded", "false");
    expect(await composer.getAttribute("aria-controls")).toBeNull();
    await expect(listbox).toHaveCount(0);
  });
});
