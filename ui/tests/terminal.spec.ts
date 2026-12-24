import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;
const evidenceDir = process.env.PT_T2_EVIDENCE_DIR;
const h2EvidenceDir = process.env.PT_H2_EVIDENCE_DIR;

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try { child.kill("SIGKILL"); } catch { /* exited */ }
  }
}

async function nextLine(child: ChildProcess, label: string): Promise<string> {
  const lines = createInterface({ input: child.stdout! });
  let timer: NodeJS.Timeout | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(([code]) => {
        throw new Error(`${label} exited early (${code})`);
      }),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${label} timeout`)), 15_000);
      }),
    ]);
    return String(line);
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
  }
}

async function startFixture(dataDir: string, projectDir: string, sessionId: string, title: string) {
  const child = spawn(
    resolve(simBinary!),
    ["--data-dir", dataDir, "--project-dir", projectDir, "--session-id", sessionId, "--title", title],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin?.on("error", () => {});
  await nextLine(child, `pt-sim-fixture(${title})`);
  return child;
}

async function startHost(stateDir: string, dataDir: string, homeDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        SHELL: "/bin/sh",
        HOME: homeDir,
        XDG_CONFIG_HOME: join(homeDir, ".config"),
        XDG_DATA_HOME: join(homeDir, ".local", "share"),
        XDG_STATE_HOME: join(homeDir, ".local", "state"),
        XDG_CACHE_HOME: join(homeDir, ".cache"),
      },
    },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

async function terminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.querySelector("[data-terminal-viewport]") as
      | (HTMLElement & { __ptGetTerminalText?: () => string })
      | null;
    return el?.__ptGetTerminalText?.() ?? "";
  });
}

async function typeInTerminal(page: Page, cmd: string) {
  const viewport = page.locator("[data-terminal-viewport]");
  await viewport.click();
  await page.keyboard.type(cmd);
  await page.keyboard.press("Enter");
}

async function listTerminals(
  page: Page,
  sessionKey: string,
): Promise<Array<{ terminal_id: string }>> {
  return page.evaluate(async (key) => {
    const token = sessionStorage.getItem("pt_token");
    const endpoint = new URL("/api/bridge", location.href);
    endpoint.protocol = "ws:";
    if (token) endpoint.searchParams.set("token", token);
    const ws = new WebSocket(endpoint);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("ws open failed"));
      });
      return await new Promise<Array<{ terminal_id: string }>>((resolve, reject) => {
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.id !== 1) return;
          if (!msg.res?.ok) {
            reject(new Error(msg.res?.error?.message ?? "terminal_list failed"));
            return;
          }
          resolve(msg.res.data?.terminals ?? []);
        };
        ws.onerror = () => reject(new Error("ws error"));
        ws.send(JSON.stringify({ id: 1, req: { type: "terminal_list", session_key: key } }));
      });
    } finally {
      ws.close();
    }
  }, sessionKey);
}

test("Terminal tab: ⌘J round-trip, workspaces switcher, resize, session persistence, 50k burst, and archive teardown", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-t2-terminal-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const homeDir = join(runtimeDir, "home");
  await Promise.all([mkdir(dataDir), mkdir(stateDir), mkdir(homeDir)]);
  let simAlpha: ChildProcess | undefined;
  let simBeta: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    simAlpha = await startFixture(dataDir, repo.repoDir, "t2-alpha", "Alpha");
    simBeta = await startFixture(dataDir, repo.repoDir, "t2-beta", "Beta");
    const started = await startHost(stateDir, dataDir, homeDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);
    const alphaRow = page.locator(".session").filter({ hasText: "Alpha" });
    const betaRow = page.locator(".session").filter({ hasText: "Beta" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    await expect(page.locator("[data-overview-trigger]")).toBeVisible({ timeout: 10_000 });

    // 1. Open Terminal via ⌘J and verify printf round-trip.
    await page.keyboard.press("Meta+j");
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    await typeInTerminal(page, "printf 'HELLO_T2_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("HELLO_T2_OK");

    // 2. Verify no .term-cwd-select dropdown is rendered and shell starts at repo root.
    await expect(page.locator(".term-cwd-select, [data-terminal-cwd-select]")).toHaveCount(0);
    const alphaTermId = await pane.getAttribute("data-terminal-id");
    expect(alphaTermId).toBeTruthy();
    await typeInTerminal(page, "pwd");
    await expect
      .poll(async () => (await terminalText(page)).replace(/\r?\n/g, ""), { timeout: 10_000 })
      .toContain(repo.repoDir);
    await typeInTerminal(page, "printf 'HELLO_T2_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("HELLO_T2_OK");

    // 3. Resize right sidebar and verify terminal_resize updates cols/rows + stty size.
    const colsBefore = Number(await pane.getAttribute("data-terminal-cols"));
    const resizer = page.locator("[data-workbench-resizer]");
    const box = await resizer.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + 120);
    await page.mouse.down();
    await page.mouse.move(box!.x - 160, box!.y + 120, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => Number(await pane.getAttribute("data-terminal-cols")), {
      timeout: 10_000,
    }).toBeGreaterThan(colsBefore);
    const colsAfter = Number(await pane.getAttribute("data-terminal-cols"));
    const rowsAfter = Number(await pane.getAttribute("data-terminal-rows"));
    await typeInTerminal(page, "stty size");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain(`${rowsAfter} ${colsAfter}`);

    // Capture normal (1340x870) and narrow (760x520) WebKit evidence screenshots.
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, "t2-normal.png") });
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(page.locator("[data-workbench]")).toHaveAttribute("data-workbench-layout", "full");
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(evidenceDir, "t2-narrow.png") });
      await page.setViewportSize({ width: 1340, height: 870 });
      await expect(page.locator("[data-workbench]")).toHaveAttribute("data-workbench-layout", "split");
    }

    // 4. Switch to Beta and back to Alpha — buffer & live PTY must persist without respawning.
    await betaRow.locator("button.fill").click();
    await expect(page.locator(".workbench-bar")).toContainText("Beta");
    await alphaRow.locator("button.fill").click();
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running");
    expect(await pane.getAttribute("data-terminal-id")).toBe(alphaTermId);
    expect(await terminalText(page)).toContain("HELLO_T2_OK");

    // 5. 50,000-line burst: UI stays responsive and session events remain healthy.
    await typeInTerminal(page, "seq 1 50000");
    const composer = page.locator("[data-composer]");
    await composer.click();
    await page.keyboard.type("Ping during terminal burst");
    await page.keyboard.press("Enter");
    await expect(page.locator(".thread")).toContainText("Ping during terminal burst", { timeout: 15_000 });
    await expect.poll(async () => /\b4\d{4}\b/.test(await terminalText(page)), { timeout: 15_000 }).toBe(true);
    await typeInTerminal(page, "printf 'AFTER_BURST_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 15_000 }).toContain("AFTER_BURST_OK");

    // 6. Archive Alpha -> PTY is killed -> Undo restore -> re-opening Terminal spawns a fresh PTY, and `exit` closes the tab.
    await alphaRow.hover();
    const archiveBtn = page.getByTitle("Archive Alpha");
    await archiveBtn.click();
    // Running session requires double-confirm after 400ms interval.
    await page.waitForTimeout(500);
    await archiveBtn.click();
    await expect(alphaRow).toHaveCount(0, { timeout: 15_000 });

    const undoBtn = page.getByText("Undo").first();
    await expect(undoBtn).toBeVisible({ timeout: 10_000 });
    await undoBtn.click();
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    if ((await pane.count()) === 0) {
      await page.keyboard.press("Meta+j");
    }
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    expect(await pane.getAttribute("data-terminal-id")).not.toBe(alphaTermId);
    await expect(page.locator("[data-terminal-closed]")).toHaveCount(0);

    // Exiting the shell cleanly closes the terminal tab and hides the right sidebar.
    await typeInTerminal(page, "exit");
    await expect(page.locator("[data-terminal-pane]")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 15_000 });
    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simAlpha);
    stopChild(simBeta);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("Draft session terminal is closed when draft is discarded", async ({ page }) => {
  test.setTimeout(60_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-t2-draft-terminal-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const homeDir = join(runtimeDir, "home");
  await Promise.all([mkdir(dataDir), mkdir(stateDir), mkdir(homeDir)]);
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const started = await startHost(stateDir, dataDir, homeDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    // Create a draft session pointed at the temp fixture repo.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible({ timeout: 10_000 });
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    // Open Terminal in the draft session via the empty right-sidebar launcher and verify it is alive.
    await page.locator("[data-toggle-drawer]").click();
    const terminalAction = page.locator('[data-rs-action="terminal"]');
    await expect(terminalAction).toBeVisible({ timeout: 10_000 });
    await terminalAction.click();
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });

    const draftKey = await pane.getAttribute("data-terminal-session-key");
    const draftTermId = await pane.getAttribute("data-terminal-id");
    expect(draftKey).toMatch(/^new:/);
    expect(draftTermId).toBeTruthy();

    await typeInTerminal(page, "printf 'DRAFT_TERM_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("DRAFT_TERM_OK");

    const liveBefore = await listTerminals(page, draftKey!);
    expect(liveBefore.map((t) => t.terminal_id)).toContain(draftTermId);

    // Discard the draft and assert via terminal_list that 0 live terminals remain for the draft key.
    const draftRow = page.locator(".session").filter({ hasText: "New conversation" }).first();
    await draftRow.hover();
    await page.getByTitle("Archive New conversation").click();
    await expect(draftRow).toHaveCount(0, { timeout: 10_000 });

    await expect
      .poll(async () => (await listTerminals(page, draftKey!)).length, { timeout: 10_000 })
      .toBe(0);
    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("Terminal hardening (H2): reload reattach with scrollback, overflow banner, and WebLinks guard", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h2-terminal-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const homeDir = join(runtimeDir, "home");
  await Promise.all([mkdir(dataDir), mkdir(stateDir), mkdir(homeDir)]);
  let simAlpha: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let injectOverflow: ((dropped: number) => void) | null = null;
  let injectBytes: ((seq: number, text: string) => void) | null = null;
  let lastAttachScrollbackSeq = 0;
  await page.routeWebSocket(/\/api\/bridge/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (
            parsed.stream_sub &&
            typeof parsed.stream_sub.stream === "string" &&
            parsed.stream_sub.stream.startsWith("terminal:")
          ) {
            const streamId = parsed.stream_sub.id;
            injectOverflow = (dropped: number) => {
              ws.send(
                JSON.stringify({
                  stream_id: streamId,
                  frame: { kind: "overflow", seq: 999_999, dropped },
                }),
              );
            };
            injectBytes = (seq: number, text: string) => {
              ws.send(
                JSON.stringify({
                  stream_id: streamId,
                  frame: {
                    kind: "bytes",
                    seq,
                    data_base64: Buffer.from(text, "utf8").toString("base64"),
                  },
                }),
              );
            };
          }
        } catch {
          // ignore non-JSON
        }
      }
      server.send(msg);
    });
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (typeof parsed.res?.data?.scrollback_seq === "number") {
            lastAttachScrollbackSeq = parsed.res.data.scrollback_seq;
          }
        } catch {
          // ignore non-JSON
        }
      }
      ws.send(msg);
    });
  });

  try {
    repo = await createFixtureRepo();
    simAlpha = await startFixture(dataDir, repo.repoDir, "h2-alpha", "Alpha");
    const started = await startHost(stateDir, dataDir, homeDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    const alphaRow = page.locator(".session").filter({ hasText: "Alpha" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    await expect(page.locator("[data-overview-trigger]")).toBeVisible({ timeout: 10_000 });

    // Open terminal and print a distinctive marker before reload.
    await page.keyboard.press("Meta+j");
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    const termIdBefore = await pane.getAttribute("data-terminal-id");
    expect(termIdBefore).toBeTruthy();

    await typeInTerminal(page, "printf 'RELOAD_SCROLLBACK_H2_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("RELOAD_SCROLLBACK_H2_OK");

    // 1. Reload WebView: must reattach to the same live PTY, replay scrollback, and avoid orphan PTYs.
    await page.reload();
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    if (!(await pane.isVisible())) {
      await page.keyboard.press("Meta+j");
    }
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    expect(await pane.getAttribute("data-terminal-id")).toBe(termIdBefore);
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("RELOAD_SCROLLBACK_H2_OK");
    expect((await listTerminals(page, "local:h2-alpha")).length).toBe(1);

    // Delayed frames with seq <= scrollback_seq arriving after attach resolves must be dropped.
    expect(lastAttachScrollbackSeq).toBeGreaterThan(0);
    expect(injectBytes).not.toBeNull();
    injectBytes!(lastAttachScrollbackSeq, "STALE_DUPLICATE_SEQ_EQUAL\r\n");
    injectBytes!(Math.max(0, lastAttachScrollbackSeq - 1), "STALE_DUPLICATE_SEQ_OLDER\r\n");

    // Live interaction still works after reattach.
    await typeInTerminal(page, "printf 'POST_RELOAD_LIVE_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("POST_RELOAD_LIVE_OK");
    const afterStaleInjection = await terminalText(page);
    expect(afterStaleInjection).not.toContain("STALE_DUPLICATE_SEQ_EQUAL");
    expect(afterStaleInjection).not.toContain("STALE_DUPLICATE_SEQ_OLDER");

    // 2. Overflow frame surfaces non-blocking inline banner with dismiss button.
    expect(injectOverflow).not.toBeNull();
    injectOverflow!(7);
    const overflowBanner = page.locator("[data-terminal-overflow]");
    await expect(overflowBanner).toBeVisible({ timeout: 5_000 });
    await expect(overflowBanner).toContainText("Terminal output dropped 7 frames during burst");
    if (h2EvidenceDir) {
      await mkdir(h2EvidenceDir, { recursive: true });
      await page.screenshot({ path: join(h2EvidenceDir, "h2-overflow-banner.png") });
    }
    await page.locator("[data-terminal-overflow-dismiss]").click();
    await expect(overflowBanner).toHaveCount(0);

    // 3. WebLinksAddon requires Meta/Ctrl modifier and restricts to http(s) URLs.
    await page.evaluate(() => {
      (window as unknown as { __h2ExternalUrls?: string[] }).__h2ExternalUrls = [];
      window.addEventListener("pt-external-url", (ev) => {
        const detail = (ev as CustomEvent<{ url?: string }>).detail;
        if (detail?.url) {
          (window as unknown as { __h2ExternalUrls: string[] }).__h2ExternalUrls.push(detail.url);
        }
      });
    });

    await typeInTerminal(page, "printf '\\033[2J\\033[Hhttps://example.com/h2-safe\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("https://example.com/h2-safe");

    const screen = page.locator("[data-terminal-viewport] .xterm-screen");
    const box = await screen.boundingBox();
    expect(box).not.toBeNull();
    const rows = Math.max(1, Number(await pane.getAttribute("data-terminal-rows")) || 24);
    const linkX = box!.x + 48;
    const linkY = box!.y + (box!.height / rows) * 0.5;

    // Plain click must NOT open external URL.
    await page.mouse.move(linkX, linkY);
    await page.mouse.click(linkX, linkY);
    await page.waitForTimeout(150);
    const afterPlainClick = await page.evaluate(
      () => (window as unknown as { __h2ExternalUrls?: string[] }).__h2ExternalUrls ?? [],
    );
    expect(afterPlainClick).toEqual([]);

    // Meta+click MUST open the https:// URL.
    await page.keyboard.down("Meta");
    await page.mouse.click(linkX, linkY);
    await page.keyboard.up("Meta");
    await expect
      .poll(
        () =>
          page.evaluate(
            () => (window as unknown as { __h2ExternalUrls?: string[] }).__h2ExternalUrls ?? [],
          ),
        { timeout: 5_000 },
      )
      .toContain("https://example.com/h2-safe");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simAlpha);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("FR #6 & FR #7: no cwd dropdown, PTY closed frame disposes and closes tab, reopen spawns fresh PTY", async ({
  page,
}) => {
  const createCalls: Array<Record<string, unknown>> = [];
  const streamIds = new Map<string, number>();
  let nextTermSeq = 0;
  let sendStreamFrame: ((streamName: string, frame: Record<string, unknown>) => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    sendStreamFrame = (streamName, frame) => {
      const streamId = streamIds.get(streamName);
      if (streamId === undefined) {
        throw new Error(`No active subscription for stream ${streamName}`);
      }
      ws.send(JSON.stringify({ stream_id: streamId, frame }));
    };

    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) {
        streamIds.set(parsed.stream_sub.stream, parsed.stream_sub.id);
        return;
      }
      if (parsed.stream_unsub) {
        for (const [name, id] of streamIds.entries()) {
          if (id === parsed.stream_unsub.id) streamIds.delete(name);
        }
        return;
      }
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-term",
              host_id: "local",
              session_id: "sess-term",
              title: "Terminal Test",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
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
        };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        nextTermSeq += 1;
        const terminalId = `term-${nextTermSeq}`;
        const streamName = `term-stream-${nextTermSeq}`;
        data = {
          terminal_id: terminalId,
          stream_name: streamName,
          cwd: "/tmp/term-repo",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        const terminalId = String(req.terminal_id ?? `term-${nextTermSeq}`);
        data = {
          terminal: {
            terminal_id: terminalId,
            stream_name: terminalId.replace(/^term-/, "term-stream-"),
            cwd: "/tmp/term-repo",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "get_workbench_state") {
        data = { open: false, layout: "hidden", active_tab_id: null, tabs: [] };
      } else if (req.type === "save_workbench_state") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      } else if (req.type === "get_ui_prefs") {
        data = { prefs: {} };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  const row = page.locator(".session").filter({ hasText: "Terminal Test" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  // Open Terminal via ⌘J.
  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toBeVisible({ timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-1");
  await expect(pane).toHaveAttribute("data-terminal-cwd", "/tmp/term-repo");

  // FR #6: No .term-cwd-select dropdown is rendered, and terminal_create did not pass a cwd override.
  await expect(page.locator(".term-cwd-select, [data-terminal-cwd-select]")).toHaveCount(0);
  expect(createCalls).toHaveLength(1);
  expect(createCalls[0].cwd).toBeUndefined();

  // Wait until the stream subscription for term-stream-1 is registered.
  await expect.poll(() => streamIds.has("term-stream-1"), { timeout: 5_000 }).toBe(true);

  // FR #7: Emit a PTY closed frame -> terminal entry is disposed and tab closes immediately (hiding right sidebar).
  sendStreamFrame!("term-stream-1", { kind: "closed", seq: 1, reason: "eof" });
  await expect(page.locator("[data-terminal-closed]")).toHaveCount(0);
  await expect(pane).toHaveCount(0, { timeout: 5_000 });
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 5_000 });

  // Re-opening Terminal via ⌘J spawns a fresh PTY cleanly.
  await page.keyboard.press("Meta+j");
  await expect(pane).toBeVisible({ timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-2");
  expect(createCalls).toHaveLength(2);
});

test("FR #7: terminal startup error still displays error notice without closing tab", async ({
  page,
}) => {
  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      if (req.type === "terminal_create") {
        ws.send(
          JSON.stringify({
            id,
            res: { ok: false, error: { code: "spawn_failed", message: "spawn_failed: PTY unavailable" } },
          }),
        );
        return;
      }

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-err",
              host_id: "local",
              session_id: "sess-err",
              title: "Terminal Error Test",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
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
        };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      } else if (req.type === "get_workbench_state") {
        data = { open: false, layout: "hidden", active_tab_id: null, tabs: [] };
      } else if (req.type === "save_workbench_state") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      } else if (req.type === "get_ui_prefs") {
        data = { prefs: {} };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.goto("/");
  const row = page.locator(".session").filter({ hasText: "Terminal Error Test" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toBeVisible({ timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-status", "error", { timeout: 10_000 });
  await expect(page.locator("[data-terminal-error]")).toContainText("PTY unavailable");
});

test("Terminal EOF ownership: collapse, session switch, repeated EOF, late EOF after replacement, and explicit reopen", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const createCalls: Array<Record<string, unknown>> = [];
  const storeWrites: Array<{ namespace: string; key: string; value: Record<string, unknown> }> = [];
  const streamIds = new Map<string, number>();
  const allStreamIds = new Map<string, number>();
  const aliveTerminals = new Map<string, { terminal_id: string; stream_name: string; cwd: string; cols: number; rows: number; alive: boolean }>();
  let nextTermSeq = 0;
  let sendRawStreamFrame: ((streamId: number, frame: Record<string, unknown>) => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    sendRawStreamFrame = (streamId, frame) => {
      ws.send(JSON.stringify({ stream_id: streamId, frame }));
    };

    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) {
        streamIds.set(parsed.stream_sub.stream, parsed.stream_sub.id);
        allStreamIds.set(parsed.stream_sub.stream, parsed.stream_sub.id);
        return;
      }
      if (parsed.stream_unsub) {
        for (const [name, id] of streamIds.entries()) {
          if (id === parsed.stream_unsub.id) streamIds.delete(name);
        }
        return;
      }
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-a",
              host_id: "local",
              session_id: "sess-a",
              title: "Session Alpha",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
            {
              session_key: "local:sess-b",
              host_id: "local",
              session_id: "sess-b",
              title: "Session Beta",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        const list = [...aliveTerminals.values()].filter((t) => t.alive);
        data = { terminals: req.session_key === "local:sess-a" ? list : [] };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        nextTermSeq += 1;
        const terminalId = `term-${nextTermSeq}`;
        const streamName = `term-stream-${nextTermSeq}`;
        const info = {
          terminal_id: terminalId,
          stream_name: streamName,
          cwd: "/tmp/term-repo",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
        aliveTerminals.set(terminalId, info);
        data = info;
      } else if (req.type === "terminal_attach") {
        const info = aliveTerminals.get(String(req.terminal_id)) ?? {
          terminal_id: String(req.terminal_id),
          stream_name: String(req.terminal_id).replace(/^term-/, "term-stream-"),
          cwd: "/tmp/term-repo",
          cols: 80,
          rows: 24,
          alive: true,
        };
        data = {
          terminal: info,
          scrollback_base64: "",
          scrollback_seq: 0,
        };
      } else if (req.type === "terminal_close") {
        aliveTerminals.delete(req.terminal_id);
        data = { ok: true };
      } else if (req.type === "terminal_resize" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        storeWrites.push({
          namespace: String(req.namespace),
          key: String(req.key),
          value: (req.value ?? {}) as Record<string, unknown>,
        });
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  const alphaRow = page.locator(".session").filter({ hasText: "Session Alpha" });
  const betaRow = page.locator(".session").filter({ hasText: "Session Beta" });
  await expect(alphaRow).toBeVisible({ timeout: 10_000 });
  await alphaRow.locator("button.fill").click();

  const pane = page.locator("[data-terminal-pane]");

  // 1. Collapse: open term-1, collapse sidebar, emit EOF while collapsed -> removes & persists once; returning does NOT spawn.
  await page.keyboard.press("Meta+j");
  await expect(pane).toHaveAttribute("data-terminal-id", "term-1", { timeout: 10_000 });
  await expect.poll(() => streamIds.has("term-stream-1")).toBe(true);
  const stream1Id = allStreamIds.get("term-stream-1")!;

  // Collapse right sidebar via drawer toggle (TerminalPane unmounts, Workbench stays mounted).
  await page.locator("[data-toggle-drawer]").click();
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

  const writesBeforeCollapseEof = storeWrites.filter(
    (w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a",
  ).length;
  aliveTerminals.delete("term-1");
  sendRawStreamFrame!(stream1Id, { kind: "closed", seq: 1, reason: "eof" });

  // Wait for persisted removal (tabs: []) exactly once.
  await expect
    .poll(() =>
      storeWrites.filter((w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a").length,
    )
    .toBe(writesBeforeCollapseEof + 1);
  const lastCollapseSnap = storeWrites
    .filter((w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a")
    .at(-1)!.value;
  expect(lastCollapseSnap.tabs).toEqual([]);

  // Repeated EOF on term-1 must be a no-op (no duplicate persistence).
  sendRawStreamFrame!(stream1Id, { kind: "closed", seq: 2, reason: "eof" });
  await page.waitForTimeout(100);
  expect(
    storeWrites.filter((w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a").length,
  ).toBe(writesBeforeCollapseEof + 1);

  // Returning to the collapsed sidebar must show the empty launcher and NEVER auto-spawn a replacement.
  await page.locator("[data-toggle-drawer]").click();
  await expect(page.locator("[data-rs-empty]")).toBeVisible();
  await expect(pane).toHaveCount(0);
  expect(createCalls).toHaveLength(1);

  // 2. Session switch: explicitly reopen Terminal (term-2), switch to Beta, emit EOF while switched away.
  await page.locator('[data-rs-action="terminal"]').click();
  await expect(pane).toHaveAttribute("data-terminal-id", "term-2", { timeout: 10_000 });
  await expect.poll(() => streamIds.has("term-stream-2")).toBe(true);
  const stream2Id = allStreamIds.get("term-stream-2")!;
  expect(createCalls).toHaveLength(2);

  await betaRow.locator("button.fill").click();
  await expect(page.locator(".workbench-bar")).toContainText("Session Beta");

  const writesBeforeSwitchEof = storeWrites.filter(
    (w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a",
  ).length;
  aliveTerminals.delete("term-2");
  sendRawStreamFrame!(stream2Id, { kind: "closed", seq: 1, reason: "eof" });

  await expect
    .poll(() =>
      storeWrites.filter((w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a").length,
    )
    .toBe(writesBeforeSwitchEof + 1);
  const lastSwitchSnap = storeWrites
    .filter((w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a")
    .at(-1)!.value;
  expect(lastSwitchSnap.tabs).toEqual([]);
  expect(lastSwitchSnap.layout).toBe("hidden");

  // Repeated EOF while switched away is ignored.
  sendRawStreamFrame!(stream2Id, { kind: "closed", seq: 2, reason: "eof" });
  await page.waitForTimeout(100);
  expect(
    storeWrites.filter((w) => w.namespace === "workbench_tabs" && w.key === "local:sess-a").length,
  ).toBe(writesBeforeSwitchEof + 1);

  // Switching back to Alpha must NOT auto-spawn a replacement terminal.
  await alphaRow.locator("button.fill").click();
  await expect(page.locator(".workbench-bar")).toContainText("Session Alpha");
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);
  await expect(pane).toHaveCount(0);
  expect(createCalls).toHaveLength(2);

  // 3. Explicit reopen + late EOF after replacement (stale ID and stale generation ignored).
  await page.keyboard.press("Meta+j");
  await expect(pane).toHaveAttribute("data-terminal-id", "term-3", { timeout: 10_000 });
  await expect.poll(() => streamIds.has("term-stream-3")).toBe(true);
  const stream3Id = allStreamIds.get("term-stream-3")!;
  expect(createCalls).toHaveLength(3);

  // Late EOF from term-1 and term-2 must NOT close term-3.
  sendRawStreamFrame!(stream1Id, { kind: "closed", seq: 99, reason: "eof" });
  sendRawStreamFrame!(stream2Id, { kind: "closed", seq: 99, reason: "eof" });
  await page.waitForTimeout(100);
  await expect(pane).toBeVisible();
  await expect(pane).toHaveAttribute("data-terminal-id", "term-3");
  await expect(pane).toHaveAttribute("data-terminal-status", "running");

  // Restart replaces term-3 with term-4 on the same entry (new generation); late EOF on term-3 must be ignored.
  await page.locator('[aria-label="Restart terminal"]').click();
  await expect(pane).toHaveAttribute("data-terminal-id", "term-4", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-status", "running");
  expect(createCalls).toHaveLength(4);

  sendRawStreamFrame!(stream3Id, { kind: "closed", seq: 50, reason: "eof" });
  await page.waitForTimeout(100);
  await expect(pane).toBeVisible();
  await expect(pane).toHaveAttribute("data-terminal-id", "term-4");
  await expect(pane).toHaveAttribute("data-terminal-status", "running");

  expect(pageErrors).toEqual([]);
});

test("Terminal EOF reconciliation: missed exit on reload/reconnect closes persisted tab without auto-spawn until explicit reopen", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const createCalls: Array<Record<string, unknown>> = [];
  let listCallCount = 0;
  let aliveInRust = false;
  let nextTermSeq = 0;
  let activeWs: { close: (opts?: { code?: number; reason?: string }) => void } | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    activeWs = ws;
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-rec",
              host_id: "local",
              session_id: "sess-rec",
              title: "Reconcile Session",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:sess-rec": {
                open: true,
                layout: "split",
                active_tab_id: "terminal",
                tabs: [{ id: "terminal", kind: "terminal", title: "Terminal", scroll_top: 0 }],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        listCallCount += 1;
        data = {
          terminals: aliveInRust
            ? [
                {
                  terminal_id: `term-${nextTermSeq}`,
                  stream_name: `term-stream-${nextTermSeq}`,
                  cwd: "/tmp/term-repo",
                  cols: 80,
                  rows: 24,
                  alive: true,
                },
              ]
            : [],
        };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        nextTermSeq += 1;
        aliveInRust = true;
        data = {
          terminal_id: `term-${nextTermSeq}`,
          stream_name: `term-stream-${nextTermSeq}`,
          cwd: "/tmp/term-repo",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        const tid = String(req.terminal_id ?? `term-${nextTermSeq}`);
        data = {
          terminal: {
            terminal_id: tid,
            stream_name: tid.replace(/^term-/, "term-stream-"),
            cwd: "/tmp/term-repo",
            cols: 80,
            rows: 24,
            alive: aliveInRust,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Reconcile Session" })).toBeVisible({ timeout: 10_000 });

  // 1. Persisted terminal tab with no alive PTY in Rust reconciles via terminal_list and closes WITHOUT calling terminal_create.
  await expect.poll(() => listCallCount, { timeout: 5_000 }).toBeGreaterThan(0);
  await expect(page.locator("[data-terminal-pane]")).toHaveCount(0, { timeout: 5_000 });
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 5_000 });
  expect(createCalls).toHaveLength(0);

  // 2. Explicit reopen via ⌘J spawns term-1.
  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-id", "term-1", { timeout: 10_000 });
  expect(createCalls).toHaveLength(1);

  // 3. Collapse sidebar, simulate missed exit while bridge WS disconnects, then reconnect -> reconciles and removes tab.
  await page.locator("[data-toggle-drawer]").click();
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

  const listCountBeforeReconnect = listCallCount;
  aliveInRust = false;
  activeWs!.close({ code: 1012, reason: "simulated disconnect" });

  await expect.poll(() => listCallCount, { timeout: 10_000 }).toBeGreaterThan(listCountBeforeReconnect);

  // Expanding the sidebar after reconnect must show empty launcher (NOT auto-spawn a replacement).
  await page.locator("[data-toggle-drawer]").click();
  await expect(page.locator("[data-rs-empty]")).toBeVisible({ timeout: 5_000 });
  await expect(pane).toHaveCount(0);
  expect(createCalls).toHaveLength(1);

  expect(pageErrors).toEqual([]);
});

test("Terminal attach disconnect: transient bridge disconnect during terminal_attach preserves tab and reattaches on reconnect", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const createCalls: Array<Record<string, unknown>> = [];
  let attachAttempts = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-attach-disc",
              host_id: "local",
              session_id: "sess-attach-disc",
              title: "Attach Disconnect Session",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:sess-attach-disc": {
                open: true,
                layout: "split",
                active_tab_id: "terminal",
                tabs: [{ id: "terminal", kind: "terminal", title: "Terminal", scroll_top: 0 }],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = {
          terminals: [
            {
              terminal_id: "term-live-1",
              stream_name: "term-stream-live-1",
              cwd: "/tmp/term-repo",
              cols: 80,
              rows: 24,
              alive: true,
            },
          ],
        };
      } else if (req.type === "terminal_attach") {
        attachAttempts += 1;
        if (attachAttempts === 1) {
          // Simulate bridge disconnect while terminal_attach is in flight.
          ws.close({ code: 1012, reason: "disconnect during attach" });
          return;
        }
        data = {
          terminal: {
            terminal_id: "term-live-1",
            stream_name: "term-stream-live-1",
            cwd: "/tmp/term-repo",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from("REATTACHED_AFTER_DISCONNECT_OK\r\n", "utf8").toString("base64"),
          scrollback_seq: 5,
        };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        data = {
          terminal_id: "term-unexpected",
          stream_name: "term-stream-unexpected",
          cwd: "/tmp/term-repo",
          cols: 80,
          rows: 24,
          alive: true,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Attach Disconnect Session" })).toBeVisible({ timeout: 10_000 });

  // First attach attempt hits disconnect, tab MUST stay preserved, and reconnect MUST reattach to term-live-1.
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => attachAttempts, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-live-1");
  await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("REATTACHED_AFTER_DISCONNECT_OK");
  expect(createCalls).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

test("Terminal attach Retry: transient attach error while connected retries reattach without calling terminal_create", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const createCalls: Array<Record<string, unknown>> = [];
  let attachAttempts = 0;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      if (req.type === "terminal_attach") {
        attachAttempts += 1;
        if (attachAttempts === 1) {
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "io_error", message: "transient attach busy" } },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            id,
            res: {
              ok: true,
              data: {
                terminal: {
                  terminal_id: "term-live-retry",
                  stream_name: "term-stream-retry",
                  cwd: "/tmp/term-repo",
                  cols: 80,
                  rows: 24,
                  alive: true,
                },
                scrollback_base64: Buffer.from("RETRY_REATTACH_OK\r\n", "utf8").toString("base64"),
                scrollback_seq: 3,
              },
            },
          }),
        );
        return;
      }

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-retry",
              host_id: "local",
              session_id: "sess-retry",
              title: "Retry Attach Session",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:sess-retry": {
                open: true,
                layout: "split",
                active_tab_id: "terminal",
                tabs: [{ id: "terminal", kind: "terminal", title: "Terminal", scroll_top: 0 }],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = {
          terminals: [
            {
              terminal_id: "term-live-retry",
              stream_name: "term-stream-retry",
              cwd: "/tmp/term-repo",
              cols: 80,
              rows: 24,
              alive: true,
            },
          ],
        };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        data = {
          terminal_id: "term-unexpected",
          stream_name: "term-stream-unexpected",
          cwd: "/tmp/term-repo",
          cols: 80,
          rows: 24,
          alive: true,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Retry Attach Session" })).toBeVisible({ timeout: 10_000 });

  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "error", { timeout: 10_000 });
  await expect(page.locator("[data-terminal-error]")).toContainText("transient attach busy");
  expect(createCalls).toHaveLength(0);

  // Clicking Retry must reattach to term-live-retry without calling terminal_create.
  await page.locator("[data-terminal-error] button", { hasText: "Retry" }).click();
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-live-retry");
  await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("RETRY_REATTACH_OK");
  expect(attachAttempts).toBe(2);
  expect(createCalls).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

test("Terminal pinned reattach ID: if original PTY exits while another PTY is alive during disconnect, reconnect closes tab instead of attaching to other PTY", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const createCalls: Array<Record<string, unknown>> = [];
  const attachedIds: string[] = [];
  let origAlive = true;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-pin-id",
              host_id: "local",
              session_id: "sess-pin-id",
              title: "Pinned Reattach Session",
              project_path: "/tmp/term-repo",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-19T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
          slash_commands: [],
          hosts: [],
          client_store: {
            prompt_drafts: {},
            interview_drafts: {},
            view_strips: {},
            workbench_tabs: {
              "local:sess-pin-id": {
                open: true,
                layout: "split",
                active_tab_id: "terminal",
                tabs: [{ id: "terminal", kind: "terminal", title: "Terminal", scroll_top: 0 }],
                closed_tabs: [],
              },
            },
            preferences: { keymap_overrides: {}, ssh_hosts: [] },
          },
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/term-repo",
            cwd: "/tmp/term-repo",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        const terminals = [
          {
            terminal_id: "term-other",
            stream_name: "term-stream-other",
            cwd: "/tmp/term-repo",
            cols: 80,
            rows: 24,
            alive: true,
          },
        ];
        if (origAlive) {
          terminals.push({
            terminal_id: "term-orig",
            stream_name: "term-stream-orig",
            cwd: "/tmp/term-repo",
            cols: 80,
            rows: 24,
            alive: true,
          });
        }
        data = { terminals };
      } else if (req.type === "terminal_attach") {
        attachedIds.push(String(req.terminal_id));
        if (req.terminal_id === "term-orig" && origAlive) {
          // Original PTY exits while bridge disconnects mid-attach; term-other stays alive.
          origAlive = false;
          ws.close({ code: 1012, reason: "disconnect while orig exits" });
          return;
        }
        data = {
          terminal: {
            terminal_id: req.terminal_id,
            stream_name: `term-stream-${req.terminal_id}`,
            cwd: "/tmp/term-repo",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 1,
        };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        data = {
          terminal_id: "term-unexpected",
          stream_name: "term-stream-unexpected",
          cwd: "/tmp/term-repo",
          cols: 80,
          rows: 24,
          alive: true,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Pinned Reattach Session" })).toBeVisible({ timeout: 10_000 });

  // On reconnect, term-orig is gone while term-other is still alive: tab MUST close instead of attaching to term-other.
  await expect(page.locator("[data-terminal-pane]")).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator("[data-right-sidebar]")).toHaveCount(0, { timeout: 10_000 });
  expect(attachedIds).toEqual(["term-orig"]);
  expect(createCalls).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

test("Integrated Terminal polish: cwd label, Clear/Kill/Restart controls, Cmd+F find bar, and non-zero exit banner", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const streamIds = new Map<string, number>();
  const closeCalls: string[] = [];
  let nextTermSeq = 0;
  let sendFrame: ((streamName: string, frame: Record<string, unknown>) => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    sendFrame = (streamName, frame) => {
      const sid = streamIds.get(streamName);
      if (sid === undefined) throw new Error(`No stream ${streamName}`);
      ws.send(JSON.stringify({ stream_id: sid, frame }));
    };

    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) {
        streamIds.set(parsed.stream_sub.stream, parsed.stream_sub.id);
        return;
      }
      if (parsed.stream_unsub) {
        for (const [name, id] of streamIds.entries()) {
          if (id === parsed.stream_unsub.id) streamIds.delete(name);
        }
        return;
      }
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-polish",
              host_id: "local",
              session_id: "sess-polish",
              title: "Terminal Polish",
              project_path: "/tmp/my-project",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-23T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/my-project",
            cwd: "/tmp/my-project",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      } else if (req.type === "terminal_create") {
        nextTermSeq += 1;
        data = {
          terminal_id: `term-${nextTermSeq}`,
          stream_name: `term-stream-${nextTermSeq}`,
          cwd: "/tmp/my-project",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        const tid = String(req.terminal_id ?? `term-${nextTermSeq}`);
        data = {
          terminal: {
            terminal_id: tid,
            stream_name: tid.replace(/^term-/, "term-stream-"),
            cwd: "/tmp/my-project",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        };
      } else if (req.type === "terminal_close") {
        closeCalls.push(String(req.terminal_id));
        data = { ok: true };
      } else if (req.type === "terminal_resize" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Terminal Polish" })).toBeVisible({ timeout: 10_000 });
  await page.locator(".session", { hasText: "Terminal Polish" }).locator("button.fill").click();

  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(page.locator("[data-terminal-cwd-label]")).toHaveText("my-project");
  await expect(page.locator("[data-terminal-clear]")).toBeVisible();
  await expect(page.locator("[data-terminal-kill]")).toBeVisible();
  await expect(page.locator("[data-terminal-restart]")).toBeVisible();
  await expect.poll(() => streamIds.has("term-stream-1")).toBe(true);

  // Stream output into terminal and test Cmd+F find bar.
  sendFrame!("term-stream-1", {
    kind: "bytes",
    seq: 1,
    data_base64: Buffer.from("first line needle alpha\r\nsecond line needle beta\r\n", "utf8").toString("base64"),
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain("needle beta");

  await page.locator("[data-terminal-viewport]").click();
  // Plain Ctrl+F must NOT open terminal find (preserves shell forward-char/page command).
  await page.keyboard.press("Control+KeyF");
  await expect(page.locator("[data-terminal-find-bar]")).toHaveCount(0);

  // Cmd+F opens terminal find on macOS.
  await page.keyboard.press("Meta+KeyF");
  const findInput = page.locator("[data-terminal-find-input]");
  await expect(findInput).toBeVisible();
  await expect(findInput).toBeFocused();
  await findInput.fill("needle");
  await expect(page.locator("[data-terminal-find-count]")).toContainText("/ 2");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-terminal-find-bar]")).toHaveCount(0);

  // Reopening Terminal Find immediately re-runs the retained query (no stale 0 / 0),
  // supports Cmd+G / Shift+Cmd+G, and closes on Escape from any find control.
  await page.keyboard.press("Meta+KeyF");
  await expect(findInput).toBeVisible();
  await expect(findInput).toHaveValue("needle");
  await expect(page.locator("[data-terminal-find-count]")).toContainText("/ 2");
  const countBeforeG = await page.locator("[data-terminal-find-count]").textContent();
  await page.keyboard.press("Meta+KeyG");
  await expect(page.locator("[data-terminal-find-count]")).not.toHaveText(countBeforeG!);
  await page.keyboard.press("Meta+Shift+KeyG");
  await expect(page.locator("[data-terminal-find-count]")).toHaveText(countBeforeG!);
  await page.locator("[data-terminal-find-case]").focus();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-terminal-find-bar]")).toHaveCount(0);

  // Non-zero exit keeps tab open & scrollback readable AND releases backend PTY via terminal_close.
  sendFrame!("term-stream-1", { kind: "closed", seq: 2, reason: "exit:137" });
  await expect(pane).toHaveAttribute("data-terminal-status", "exited");
  await expect(page.locator("[data-terminal-exited]")).toContainText("Process exited with code 137");
  await expect.poll(() => closeCalls).toContain("term-1");
  expect(await terminalText(page)).toContain("needle beta");

  // Restart from exited banner spawns term-2.
  await page.locator("[data-terminal-exited-restart]").click();
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-2");
  await expect(page.locator("[data-terminal-exited]")).toHaveCount(0);

  // Kill button closes PTY and shows exited banner with Close button.
  await page.locator("[data-terminal-kill]").click();
  await expect(pane).toHaveAttribute("data-terminal-status", "exited");
  expect(closeCalls).toContain("term-2");
  await expect(page.locator("[data-terminal-exited]")).toContainText("Process terminated");

  // Close button on exited banner closes the terminal tab.
  await page.locator("[data-terminal-exited-close]").click();
  await expect(pane).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("Terminal Kill awaits confirmation, retains recoverable state on failure, handles concurrent exit, and uses Ctrl+Shift+F on non-macOS", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  // Simulate non-macOS platform to verify Ctrl+Shift+F (not Ctrl+F or Cmd+F).
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      get: () => "Linux x86_64",
    });
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      get: () => "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15",
    });
  });

  const streamIds = new Map<string, number>();
  let nextTermSeq = 0;
  let closeAttempt = 0;
  let releasePendingClose: (() => void) | null = null;
  let sendFrame: ((streamName: string, frame: Record<string, unknown>) => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    sendFrame = (streamName, frame) => {
      const sid = streamIds.get(streamName);
      if (sid === undefined) throw new Error(`No stream ${streamName}`);
      ws.send(JSON.stringify({ stream_id: sid, frame }));
    };

    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) {
        streamIds.set(parsed.stream_sub.stream, parsed.stream_sub.id);
        return;
      }
      if (parsed.stream_unsub) {
        for (const [name, id] of streamIds.entries()) {
          if (id === parsed.stream_unsub.id) streamIds.delete(name);
        }
        return;
      }
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      if (req.type === "terminal_close") {
        closeAttempt += 1;
        if (closeAttempt === 1) {
          // First kill attempt fails with an RPC error.
          ws.send(
            JSON.stringify({
              id,
              res: { ok: false, error: { code: "io_error", message: "close rpc failed" } },
            }),
          );
          return;
        }
        if (closeAttempt === 2) {
          // Second kill attempt stays pending so we can inject a concurrent closed frame first.
          releasePendingClose = () => {
            ws.send(JSON.stringify({ id, res: { ok: true, data: { ok: true } } }));
          };
          return;
        }
        ws.send(JSON.stringify({ id, res: { ok: true, data: { ok: true } } }));
        return;
      }

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-kill",
              host_id: "local",
              session_id: "sess-kill",
              title: "Kill Semantics",
              project_path: "/tmp/kill-proj",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-23T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/kill-proj",
            cwd: "/tmp/kill-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      } else if (req.type === "terminal_create") {
        nextTermSeq += 1;
        data = {
          terminal_id: `term-${nextTermSeq}`,
          stream_name: `term-stream-${nextTermSeq}`,
          cwd: "/tmp/kill-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        const tid = String(req.terminal_id ?? `term-${nextTermSeq}`);
        data = {
          terminal: {
            terminal_id: tid,
            stream_name: tid.replace(/^term-/, "term-stream-"),
            cwd: "/tmp/kill-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Kill Semantics" })).toBeVisible({ timeout: 10_000 });
  await page.locator(".session", { hasText: "Kill Semantics" }).locator("button.fill").click();

  // Open terminal via right sidebar launcher (since Meta+j is macOS-specific).
  await page.locator("[data-toggle-drawer]").click();
  await page.locator('[data-rs-action="terminal"]').click();
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-1");
  await expect.poll(() => streamIds.has("term-stream-1")).toBe(true);

  // Non-macOS shortcut check: Ctrl+F and Cmd+F do NOT open find; Ctrl+Shift+F DOES open find.
  await page.locator("[data-terminal-viewport]").click();
  await page.keyboard.press("Control+KeyF");
  await expect(page.locator("[data-terminal-find-bar]")).toHaveCount(0);
  await page.keyboard.press("Meta+KeyF");
  await expect(page.locator("[data-terminal-find-bar]")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+KeyF");
  await expect(page.locator("[data-terminal-find-bar]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-terminal-find-bar]")).toHaveCount(0);

  // 1. Kill RPC fails -> terminal stays running, keeps term-1 ID, surfaces error, and still receives output.
  await page.locator("[data-terminal-kill]").click();
  await expect(page.locator("[data-terminal-kill-error]")).toContainText("close rpc failed");
  await expect(pane).toHaveAttribute("data-terminal-status", "running");
  await expect(pane).toHaveAttribute("data-terminal-id", "term-1");
  await expect(page.locator("[data-terminal-exited]")).toHaveCount(0);

  sendFrame!("term-stream-1", {
    kind: "bytes",
    seq: 1,
    data_base64: Buffer.from("STILL_ALIVE_AFTER_KILL_ERR\r\n", "utf8").toString("base64"),
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain("STILL_ALIVE_AFTER_KILL_ERR");

  // 2. Second Kill awaits confirmation; concurrent closed frame transitions cleanly to exited (tab stays open),
  //    and late RPC resolution causes no errors.
  await page.locator("[data-terminal-kill]").click();
  await expect.poll(() => releasePendingClose !== null, { timeout: 5_000 }).toBe(true);
  // While terminal_close is still pending, terminal has NOT prematurely switched to exited.
  await expect(pane).toHaveAttribute("data-terminal-status", "running");

  sendFrame!("term-stream-1", { kind: "closed", seq: 2, reason: "eof" });
  await expect(pane).toHaveAttribute("data-terminal-status", "exited");
  await expect(page.locator("[data-terminal-exited]")).toContainText("Process terminated");
  await expect(page.locator("[data-terminal-kill-error]")).toHaveCount(0);

  releasePendingClose!();
  await page.waitForTimeout(100);
  await expect(pane).toHaveAttribute("data-terminal-status", "exited");
  expect(pageErrors).toEqual([]);
});

test("New terminal uses unified subscribe -> attach -> replay/dedupe path without losing initial prompt", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const order: string[] = [];
  const streamIds = new Map<string, number>();

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) {
        order.push(`stream_sub:${parsed.stream_sub.stream}`);
        streamIds.set(parsed.stream_sub.stream, parsed.stream_sub.id);
        return;
      }
      if (parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-new-replay",
              host_id: "local",
              session_id: "sess-new-replay",
              title: "New Terminal Replay",
              project_path: "/tmp/replay-proj",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-23T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/replay-proj",
            cwd: "/tmp/replay-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      } else if (req.type === "terminal_create") {
        order.push("terminal_create");
        data = {
          terminal_id: "term-new-1",
          stream_name: "term-stream-new-1",
          cwd: "/tmp/replay-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        order.push(`terminal_attach:${req.terminal_id}`);
        const sid = streamIds.get("term-stream-new-1");
        expect(sid).toBeDefined();
        // Inject overlapping frame (seq 2 <= scrollback_seq 2) and post-snapshot live frame (seq 3)
        // while terminal_attach is in flight, before sending the attach response.
        ws.send(
          JSON.stringify({
            stream_id: sid,
            frame: {
              kind: "bytes",
              seq: 2,
              data_base64: Buffer.from("OVERLAP_PROMPT$\r\n", "utf8").toString("base64"),
            },
          }),
        );
        ws.send(
          JSON.stringify({
            stream_id: sid,
            frame: {
              kind: "bytes",
              seq: 3,
              data_base64: Buffer.from("LIVE_AFTER_ATTACH\r\n", "utf8").toString("base64"),
            },
          }),
        );
        data = {
          terminal: {
            terminal_id: "term-new-1",
            stream_name: "term-stream-new-1",
            cwd: "/tmp/replay-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from(
            "INITIAL_PROMPT_BEFORE_SUB$\r\nOVERLAP_PROMPT$\r\n",
            "utf8",
          ).toString("base64"),
          scrollback_seq: 2,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "New Terminal Replay" })).toBeVisible({ timeout: 10_000 });
  await page.locator(".session", { hasText: "New Terminal Replay" }).locator("button.fill").click();

  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-new-1");

  expect(order).toEqual([
    "terminal_create",
    "stream_sub:term-stream-new-1",
    "terminal_attach:term-new-1",
  ]);
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain("LIVE_AFTER_ATTACH");
  const text = await terminalText(page);
  expect(text).toContain("INITIAL_PROMPT_BEFORE_SUB$");
  expect(text.match(/OVERLAP_PROMPT\$/g)?.length ?? 0).toBe(1);
  expect(text.match(/LIVE_AFTER_ATTACH/g)?.length ?? 0).toBe(1);
  expect(pageErrors).toEqual([]);
});

test("Terminal writes are serialized FIFO and surface delivery failures without double-executing", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const receivedWrites: string[] = [];
  let inFlightWrites = 0;
  let maxConcurrentWrites = 0;
  let failNextWrite = false;
  let releaseFirstWrite: (() => void) | null = null;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub || parsed.stream_unsub) return;
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      if (req.type === "terminal_write") {
        const chunk = String(req.data ?? "");
        receivedWrites.push(chunk);
        inFlightWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlightWrites);
        const finish = (ok: boolean) => {
          inFlightWrites -= 1;
          if (ok) {
            ws.send(JSON.stringify({ id, res: { ok: true, data: { ok: true } } }));
          } else {
            ws.send(
              JSON.stringify({
                id,
                res: { ok: false, error: { code: "io_error", message: "pty write broken pipe" } },
              }),
            );
          }
        };
        if (receivedWrites.length === 1) {
          // Hold the first write open briefly to prove subsequent writes queue strictly FIFO.
          releaseFirstWrite = () => finish(true);
          return;
        }
        if (failNextWrite) {
          failNextWrite = false;
          finish(false);
          return;
        }
        finish(true);
        return;
      }

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-write-err",
              host_id: "local",
              session_id: "sess-write-err",
              title: "Terminal Write Queue",
              project_path: "/tmp/write-proj",
              lifecycle: "live",
              activity: "idle",
              active_model: "Model",
              active_facet: "execute",
              updated_at: "2026-12-23T00:00:00Z",
              unread: false,
              pinned: false,
              pending_interrogatives: 0,
            },
          ],
          archived_recent: [],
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
            project_cwd: "/tmp/write-proj",
            cwd: "/tmp/write-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = { terminals: [] };
      } else if (req.type === "terminal_create") {
        data = {
          terminal_id: "term-wq-1",
          stream_name: "term-stream-wq-1",
          cwd: "/tmp/write-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        data = {
          terminal: {
            terminal_id: "term-wq-1",
            stream_name: "term-stream-wq-1",
            cwd: "/tmp/write-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: "",
          scrollback_seq: 0,
        };
      } else if (req.type === "terminal_resize" || req.type === "terminal_close") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }
      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  await expect(page.locator(".session", { hasText: "Terminal Write Queue" })).toBeVisible({ timeout: 10_000 });
  await page.locator(".session", { hasText: "Terminal Write Queue" }).locator("button.fill").click();

  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await page.locator("[data-terminal-viewport]").click();

  // Type 'a' then 'b' while 'a' is held in flight -> 'b' must wait until 'a' resolves.
  await page.keyboard.press("KeyA");
  await expect.poll(() => releaseFirstWrite !== null, { timeout: 5_000 }).toBe(true);
  await page.keyboard.press("KeyB");
  await page.waitForTimeout(80);
  expect(receivedWrites).toEqual(["a"]);
  expect(maxConcurrentWrites).toBe(1);

  releaseFirstWrite!();
  await expect.poll(() => receivedWrites, { timeout: 5_000 }).toEqual(["a", "b"]);
  expect(maxConcurrentWrites).toBe(1);

  // Inject a write failure -> banner surfaces visibly and failed keystroke is NOT blindly replayed.
  failNextWrite = true;
  await page.keyboard.press("KeyX");
  const errBanner = page.locator("[data-terminal-write-error]");
  await expect(errBanner).toBeVisible({ timeout: 5_000 });
  await expect(errBanner).toContainText("pty write broken pipe");
  await expect(pane).toHaveAttribute("data-terminal-status", "running");
  await page.waitForTimeout(100);
  expect(receivedWrites).toEqual(["a", "b", "x"]);

  // Subsequent write succeeds in order and clears the error banner.
  await page.keyboard.press("KeyY");
  await expect.poll(() => receivedWrites, { timeout: 5_000 }).toEqual(["a", "b", "x", "y"]);
  await expect(errBanner).toHaveCount(0);

  // Another write failure can be dismissed manually via Dismiss button.
  failNextWrite = true;
  await page.keyboard.press("KeyZ");
  await expect(errBanner).toBeVisible({ timeout: 5_000 });
  await page.locator("[data-terminal-write-error-dismiss]").click();
  await expect(errBanner).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("Stream subscription setup failure preserves live PTY without calling terminal_close and recovers on Retry", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.addInitScript(() => {
    const callbacks = new Map<number, (payload: unknown) => void>();
    let nextCbId = 1;
    let nextSubId = 1;
    let subscribeAttempts = 0;
    let terminalCreated = false;
    const closeCalls: Array<Record<string, unknown>> = [];
    const createCalls: Array<Record<string, unknown>> = [];
    const attachCalls: Array<Record<string, unknown>> = [];
    const activeChannels = new Map<string, (frame: unknown) => void>();

    const win = window as unknown as Record<string, unknown>;
    win.__ptStreamFailureHarness = {
      getStats: () => ({
        subscribeAttempts,
        closeCalls: closeCalls.slice(),
        createCalls: createCalls.slice(),
        attachCalls: attachCalls.slice(),
      }),
      emitFrame: (stream: string, frame: unknown) => {
        const cb = activeChannels.get(stream);
        if (!cb) throw new Error(`No active channel for ${stream}`);
        cb(frame);
      },
    };
    win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };
    win.__TAURI_INTERNALS__ = {
      transformCallback: (cb: (payload: unknown) => void) => {
        const id = nextCbId++;
        callbacks.set(id, cb);
        return id;
      },
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "plugin:event|listen") return 1;
        if (cmd === "plugin:event|unlisten") return null;
        if (cmd === "pt_stream_subscribe") {
          subscribeAttempts += 1;
          if (subscribeAttempts === 1) {
            throw new Error("stream setup failed: IPC busy");
          }
          const stream = String(args?.stream ?? "");
          const channelArg = args?.onFrame as { id?: number } | undefined;
          const cbId = channelArg?.id;
          if (typeof cbId === "number") {
            const cb = callbacks.get(cbId);
            if (cb) {
              activeChannels.set(stream, (frame) => cb({ index: 0, message: frame }));
            }
          }
          return nextSubId++;
        }
        if (cmd === "pt_stream_unsubscribe") {
          return null;
        }
        if (cmd === "pt_rpc") {
          const req = (args?.req ?? {}) as Record<string, unknown>;
          let data: unknown = { applied: true };
          if (req.type === "get_bootstrap") {
            data = {
              sessions: [
                {
                  session_key: "local:sess-sub-fail",
                  host_id: "local",
                  session_id: "sess-sub-fail",
                  title: "Stream Setup Failure",
                  project_path: "/tmp/sub-fail-proj",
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
            };
          } else if (req.type === "subscribe_session") {
            data = {
              session_key: req.session_key,
              daemon_epoch: "epoch-1",
              header: {
                active_model: "Model",
                permission_monitor: "ask",
                active_facet: "execute",
                project_cwd: "/tmp/sub-fail-proj",
                cwd: "/tmp/sub-fail-proj",
              },
              catalog: { models: [], facets: [], mcp_servers: [] },
              transcript: [],
              interrogatives: [],
              attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
              queued_inputs: [],
              fyi_updates: [],
            };
          } else if (req.type === "terminal_list") {
            data = {
              terminals: terminalCreated
                ? [
                    {
                      terminal_id: "term-sub-1",
                      stream_name: "term-stream-sub-1",
                      cwd: "/tmp/sub-fail-proj",
                      cols: 80,
                      rows: 24,
                      alive: true,
                    },
                  ]
                : [],
            };
          } else if (req.type === "terminal_create") {
            createCalls.push(req);
            terminalCreated = true;
            data = {
              terminal_id: "term-sub-1",
              stream_name: "term-stream-sub-1",
              cwd: "/tmp/sub-fail-proj",
              cols: req.cols ?? 80,
              rows: req.rows ?? 24,
              alive: true,
            };
          } else if (req.type === "terminal_attach") {
            attachCalls.push(req);
            data = {
              terminal: {
                terminal_id: "term-sub-1",
                stream_name: "term-stream-sub-1",
                cwd: "/tmp/sub-fail-proj",
                cols: 80,
                rows: 24,
                alive: true,
              },
              scrollback_base64: btoa("HEALTHY_PTY_SURVIVED_SUB_FAIL\r\n"),
              scrollback_seq: 1,
            };
          } else if (req.type === "terminal_close") {
            closeCalls.push(req);
            data = { ok: true };
          } else if (req.type === "terminal_resize" || req.type === "terminal_write") {
            data = { ok: true };
          } else if (req.type === "put_client_store_entry") {
            data = { saved: true };
          } else if (req.type === "get_prompt_history") {
            data = { entries: [] };
          }
          return { ok: true, data };
        }
        return null;
      },
    };
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/");
  const row = page.locator(".session", { hasText: "Stream Setup Failure" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  // Open terminal: terminal_create succeeds, but first pt_stream_subscribe rejects.
  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toBeVisible({ timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-status", "error", { timeout: 10_000 });
  await expect(page.locator("[data-terminal-error]")).toContainText("stream setup failed: IPC busy");
  await expect(page.locator("[data-terminal-exited]")).toHaveCount(0);

  // Healthy PTY must NOT have been killed via terminal_close, and terminal_attach was not called on failed sub.
  const statsAfterFail = await page.evaluate(
    () =>
      (
        window as unknown as {
          __ptStreamFailureHarness: {
            getStats: () => {
              subscribeAttempts: number;
              closeCalls: Array<Record<string, unknown>>;
              createCalls: Array<Record<string, unknown>>;
              attachCalls: Array<Record<string, unknown>>;
            };
          };
        }
      ).__ptStreamFailureHarness.getStats(),
  );
  expect(statsAfterFail.subscribeAttempts).toBe(1);
  expect(statsAfterFail.createCalls).toHaveLength(1);
  expect(statsAfterFail.attachCalls).toHaveLength(0);
  expect(statsAfterFail.closeCalls).toHaveLength(0);

  // Retry reattaches cleanly to the existing live PTY without calling terminal_close or terminal_create again.
  await page.locator("[data-terminal-error] button", { hasText: "Retry" }).click();
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-sub-1");
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain(
    "HEALTHY_PTY_SURVIVED_SUB_FAIL",
  );

  // Live frames continue streaming over the recovered subscription.
  await page.evaluate(() => {
    (
      window as unknown as {
        __ptStreamFailureHarness: {
          emitFrame: (stream: string, frame: unknown) => void;
        };
      }
    ).__ptStreamFailureHarness.emitFrame("term-stream-sub-1", {
      kind: "bytes",
      seq: 2,
      data_base64: btoa("RECOVERED_LIVE_OUTPUT\r\n"),
    });
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain("RECOVERED_LIVE_OUTPUT");

  const statsAfterRetry = await page.evaluate(
    () =>
      (
        window as unknown as {
          __ptStreamFailureHarness: {
            getStats: () => {
              subscribeAttempts: number;
              closeCalls: Array<Record<string, unknown>>;
              createCalls: Array<Record<string, unknown>>;
              attachCalls: Array<Record<string, unknown>>;
            };
          };
        }
      ).__ptStreamFailureHarness.getStats(),
  );
  expect(statsAfterRetry.subscribeAttempts).toBe(2);
  expect(statsAfterRetry.createCalls).toHaveLength(1);
  expect(statsAfterRetry.attachCalls).toHaveLength(1);
  expect(statsAfterRetry.closeCalls).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

test("UI2 #7: running terminal reconnect reattaches via scrollback replay and dedupes without closing PTY", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let connectionCount = 0;
  let activeWs: { send: (data: string) => void; close: () => void } | null = null;
  const createCalls: Array<Record<string, unknown>> = [];
  const attachCalls: Array<Record<string, unknown>> = [];
  const closeCalls: Array<Record<string, unknown>> = [];
  const activeStreamSubs = new Map<string, number>();
  let scrollbackText = "INITIAL_PROMPT$\r\n";
  let scrollbackSeq = 1;
  let terminalAlive = false;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    connectionCount += 1;
    const connNum = connectionCount;
    activeWs = ws;
    activeStreamSubs.clear();

    ws.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.stream_sub) {
        activeStreamSubs.set(String(parsed.stream_sub.stream), Number(parsed.stream_sub.id));
        return;
      }
      if (parsed.stream_unsub) {
        for (const [name, id] of activeStreamSubs.entries()) {
          if (id === parsed.stream_unsub.id) activeStreamSubs.delete(name);
        }
        return;
      }
      const { req, id } = parsed;
      if (!req || typeof req.type !== "string") return;

      let data: unknown = { applied: true };
      if (req.type === "get_bootstrap") {
        data = {
          sessions: [
            {
              session_key: "local:sess-reconnect-replay",
              host_id: "local",
              session_id: "sess-reconnect-replay",
              title: "Terminal Reconnect Replay",
              project_path: "/tmp/reconnect-proj",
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
        };
      } else if (req.type === "subscribe_session") {
        data = {
          session_key: req.session_key,
          daemon_epoch: "epoch-1",
          header: {
            active_model: "Model",
            permission_monitor: "ask",
            active_facet: "execute",
            project_cwd: "/tmp/reconnect-proj",
            cwd: "/tmp/reconnect-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        };
      } else if (req.type === "terminal_list") {
        data = {
          terminals: terminalAlive
            ? [
                {
                  terminal_id: "term-reconnect-1",
                  stream_name: "term-stream-reconnect-1",
                  cwd: "/tmp/reconnect-proj",
                  cols: 80,
                  rows: 24,
                  alive: true,
                },
              ]
            : [],
        };
      } else if (req.type === "terminal_create") {
        createCalls.push(req);
        terminalAlive = true;
        data = {
          terminal_id: "term-reconnect-1",
          stream_name: "term-stream-reconnect-1",
          cwd: "/tmp/reconnect-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        };
      } else if (req.type === "terminal_attach") {
        attachCalls.push({ ...req, connNum });
        if (connNum >= 2) {
          const sid = activeStreamSubs.get("term-stream-reconnect-1");
          expect(sid).toBeDefined();
          // Emit an overlapping frame (seq <= scrollbackSeq) and a fresh live frame (seq > scrollbackSeq)
          // while terminal_attach is in flight to verify dedupe on reconnect.
          ws.send(
            JSON.stringify({
              stream_id: sid,
              frame: {
                kind: "bytes",
                seq: scrollbackSeq,
                data_base64: Buffer.from("MISSED_WHILE_DISCONNECTED\r\n", "utf8").toString("base64"),
              },
            }),
          );
          ws.send(
            JSON.stringify({
              stream_id: sid,
              frame: {
                kind: "bytes",
                seq: scrollbackSeq + 1,
                data_base64: Buffer.from("LIVE_AFTER_RECONNECT\r\n", "utf8").toString("base64"),
              },
            }),
          );
        }
        data = {
          terminal: {
            terminal_id: "term-reconnect-1",
            stream_name: "term-stream-reconnect-1",
            cwd: "/tmp/reconnect-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from(scrollbackText, "utf8").toString("base64"),
          scrollback_seq: scrollbackSeq,
        };
      } else if (req.type === "terminal_close") {
        closeCalls.push(req);
        terminalAlive = false;
        data = { ok: true };
      } else if (req.type === "terminal_resize" || req.type === "terminal_write") {
        data = { ok: true };
      } else if (req.type === "put_client_store_entry") {
        data = { saved: true };
      } else if (req.type === "get_prompt_history") {
        data = { entries: [] };
      }

      ws.send(JSON.stringify({ id, res: { ok: true, data } }));
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  const row = page.locator(".session", { hasText: "Terminal Reconnect Replay" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-reconnect-1");
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain("INITIAL_PROMPT$");
  expect(createCalls).toHaveLength(1);
  expect(attachCalls).toHaveLength(1);
  expect(closeCalls).toHaveLength(0);

  // Backend produces output while bridge is disconnected.
  scrollbackText += "MISSED_WHILE_DISCONNECTED\r\n";
  scrollbackSeq = 2;

  // Drop the bridge WebSocket and trigger immediate reconnect.
  activeWs!.close();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const h = (window as unknown as { __ptHeadlessStreamTest?: { getConnectionState: () => string } })
            .__ptHeadlessStreamTest;
          return h?.getConnectionState();
        }),
      { timeout: 5_000 },
    )
    .toBe("reconnecting");

  await page.evaluate(() => {
    (window as unknown as { __ptHeadlessStreamTest?: { reconnectNow: () => void } })
      .__ptHeadlessStreamTest?.reconnectNow();
  });

  await expect.poll(() => connectionCount, { timeout: 5_000 }).toBe(2);
  await expect.poll(() => attachCalls.length, { timeout: 5_000 }).toBe(2);
  await expect(pane).toHaveAttribute("data-terminal-status", "running");
  await expect(pane).toHaveAttribute("data-terminal-id", "term-reconnect-1");

  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain("LIVE_AFTER_RECONNECT");
  const text = await terminalText(page);
  expect(text).toContain("INITIAL_PROMPT$");
  expect(text).toContain("MISSED_WHILE_DISCONNECTED");
  expect(text.match(/INITIAL_PROMPT\$/g)?.length ?? 0).toBe(1);
  expect(text.match(/MISSED_WHILE_DISCONNECTED/g)?.length ?? 0).toBe(1);
  expect(text.match(/LIVE_AFTER_RECONNECT/g)?.length ?? 0).toBe(1);

  expect(createCalls).toHaveLength(1);
  expect(closeCalls).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});

test("UI3 M7: keystrokes typed during reconnect reattachment of a surviving terminal are delivered to terminal_write", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let connectionCount = 0;
  let activeWs: { send: (data: string) => void; close: () => void } | null = null;
  let terminalAlive = false;
  let releaseReconnectList: (() => void) | null = null;
  let releaseReconnectAttach: (() => void) | null = null;
  const receivedWrites: Array<{ terminal_id: string; data: string }> = [];

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    connectionCount += 1;
    const connNum = connectionCount;
    activeWs = ws;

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
              session_key: "local:sess-m7",
              host_id: "local",
              session_id: "sess-m7",
              title: "Terminal M7 Input",
              project_path: "/tmp/m7-proj",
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
            project_cwd: "/tmp/m7-proj",
            cwd: "/tmp/m7-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "terminal_list") {
        const payload = {
          terminals: terminalAlive
            ? [
                {
                  terminal_id: "term-m7-1",
                  stream_name: "term-stream-m7-1",
                  cwd: "/tmp/m7-proj",
                  cols: 80,
                  rows: 24,
                  alive: true,
                },
              ]
            : [],
        };
        if (connNum >= 2 && terminalAlive && !releaseReconnectList) {
          releaseReconnectList = () => reply(payload);
          return;
        }
        return reply(payload);
      }
      if (req.type === "terminal_create") {
        terminalAlive = true;
        return reply({
          terminal_id: "term-m7-1",
          stream_name: "term-stream-m7-1",
          cwd: "/tmp/m7-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        const payload = {
          terminal: {
            terminal_id: "term-m7-1",
            stream_name: "term-stream-m7-1",
            cwd: "/tmp/m7-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from("M7_READY$\r\n", "utf8").toString("base64"),
          scrollback_seq: 1,
        };
        if (connNum >= 2 && !releaseReconnectAttach) {
          releaseReconnectAttach = () => reply(payload);
          return;
        }
        return reply(payload);
      }
      if (req.type === "terminal_write") {
        receivedWrites.push({
          terminal_id: String(req.terminal_id ?? ""),
          data: String(req.data ?? ""),
        });
        return reply({ ok: true });
      }
      if (req.type === "terminal_resize" || req.type === "terminal_close") {
        return reply({ ok: true });
      }
      if (req.type === "put_client_store_entry") return reply({ saved: true });
      if (req.type === "get_prompt_history") return reply({ entries: [] });
      return reply();
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  const row = page.locator(".session", { hasText: "Terminal M7 Input" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  await page.keyboard.press("Meta+j");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 10_000 });
  await expect(pane).toHaveAttribute("data-terminal-id", "term-m7-1");
  await page.locator("[data-terminal-viewport]").click();

  // Drop the bridge WebSocket and trigger immediate reconnect.
  activeWs!.close();
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const h = (window as unknown as { __ptHeadlessStreamTest?: { getConnectionState: () => string } })
            .__ptHeadlessStreamTest;
          return h?.getConnectionState();
        }),
      { timeout: 5_000 },
    )
    .toBe("reconnecting");

  await page.evaluate(() => {
    (window as unknown as { __ptHeadlessStreamTest?: { reconnectNow: () => void } })
      .__ptHeadlessStreamTest?.reconnectNow();
  });

  await expect.poll(() => connectionCount, { timeout: 5_000 }).toBe(2);
  await expect.poll(() => releaseReconnectList !== null, { timeout: 5_000 }).toBe(true);

  // Type 'a' while reconnect's terminal_list is in flight (before streamGen bump).
  await page.keyboard.press("KeyA");
  await page.waitForTimeout(50);
  expect(receivedWrites).toEqual([]);

  // Release terminal_list -> reconcile bumps streamGen and starts terminal_attach.
  releaseReconnectList!();
  await expect.poll(() => releaseReconnectAttach !== null, { timeout: 5_000 }).toBe(true);

  // Type 'b' while terminal_attach is in flight (after streamGen bump).
  await page.keyboard.press("KeyB");
  await page.waitForTimeout(50);
  expect(receivedWrites).toEqual([]);

  // Complete reattachment -> both queued keystrokes must be delivered in order!
  releaseReconnectAttach!();
  await expect
    .poll(() => receivedWrites, { timeout: 5_000 })
    .toEqual([
      { terminal_id: "term-m7-1", data: "a" },
      { terminal_id: "term-m7-1", data: "b" },
    ]);

  await expect(page.locator("[data-terminal-write-error]")).toHaveCount(0);
  await expect(pane).toHaveAttribute("data-terminal-status", "running");
  expect(pageErrors).toEqual([]);
});

test("#12 Terminal selection references: ⌘K captures explicit selection, serializes chip, revisits live terminal, and shows snapshot on dead terminal without spawning", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-slice8-term-refs-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const homeDir = join(runtimeDir, "home");
  await Promise.all([mkdir(dataDir), mkdir(stateDir), mkdir(homeDir)]);
  let simAlpha: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let terminalCreateCount = 0;
  await page.routeWebSocket(/\/api\/bridge/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.req?.type === "terminal_create") {
            terminalCreateCount += 1;
          }
        } catch {
          // ignore non-JSON
        }
      }
      server.send(msg);
    });
    server.onMessage((msg) => {
      ws.send(msg);
    });
  });

  try {
    repo = await createFixtureRepo();
    simAlpha = await startFixture(dataDir, repo.repoDir, "s8-term-ref", "TermRef");
    const started = await startHost(stateDir, dataDir, homeDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    const alphaRow = page.locator(".session").filter({ hasText: "TermRef" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    await expect(page.locator("[data-overview-trigger]")).toBeVisible({ timeout: 10_000 });

    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const paletteShortcut =
      process.platform === "darwin" ? "Meta+KeyK" : "Control+Shift+KeyP";

    // 1. Open Terminal via Mod+J and print two distinct lines at top of viewport.
    await page.keyboard.press(`${modKey}+KeyJ`);
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    expect(terminalCreateCount).toBe(1);

    await typeInTerminal(
      page,
      "printf '\\033[2J\\033[HSCROLLBACK_SECRET_LINE\\nTARGET_ERR_LINE_42\\n'",
    );
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain(
      "TARGET_ERR_LINE_42",
    );

    // 2. Drag-select ONLY the second line ("TARGET_ERR_LINE_42") in xterm.
    const screen = page.locator("[data-terminal-viewport] .xterm-screen");
    await expect(screen).toBeVisible();
    const box = await screen.boundingBox();
    expect(box).not.toBeNull();
    // Row 0 is SCROLLBACK_SECRET_LINE (~0..18px); Row 1 is TARGET_ERR_LINE_42 (~18..36px).
    const row1Y = box!.y + 25;
    await page.mouse.move(box!.x + 2, row1Y);
    await page.mouse.down();
    await page.mouse.move(box!.x + 240, row1Y, { steps: 6 });
    await page.mouse.up();

    // 3. Open command palette while terminal is focused -> run "refer" (Add selection reference).
    await page.keyboard.press(paletteShortcut);
    const paletteInput = page.locator("[data-palette-input], .palette-input").first();
    await expect(paletteInput).toBeVisible({ timeout: 5_000 });
    await paletteInput.fill("refer");
    const referOption = page
      .locator('[data-palette-item="action:refer"]')
      .first();
    await expect(referOption).toBeVisible({ timeout: 5_000 });
    await referOption.click();

    // 4. Verify terminal reference chip is added to composer with ONLY the selected line.
    const composer = page.locator("[data-composer]");
    const chip = composer.locator(".chip").first();
    await expect(chip).toBeVisible({ timeout: 5_000 });
    await expect(chip).toContainText("Terminal");

    // Hover chip to verify serialized reference format and that scrollback was NOT captured.
    const chipLink = chip.locator("[data-chip-link]");
    await chipLink.hover();
    const hoverPreview = page.locator("pre.preview");
    await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
    await expect(hoverPreview).toContainText("[Terminal ·");
    await expect(hoverPreview).toContainText("> TARGET_ERR_LINE_42");
    await expect(hoverPreview).not.toContainText("SCROLLBACK_SECRET_LINE");

    // 5. Switch to Files tab, then click the terminal chip -> focuses live terminal without respawning!
    await page.keyboard.press(`${modKey}+Shift+KeyE`);
    await expect(page.locator("[data-tab-id='files']")).toHaveClass(
      /\bactive\b/,
      { timeout: 5_000 },
    );
    await chipLink.click();
    await expect(pane).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("[data-tab-id='terminal']")).toHaveClass(
      /\bactive\b/,
      { timeout: 5_000 },
    );
    expect(terminalCreateCount).toBe(1);

    // 6. Exit the shell so the terminal dies and closes its tab.
    await typeInTerminal(page, "exit");
    await expect(pane).toHaveCount(0, { timeout: 15_000 });
    const createCountBeforeDeadRevisit = terminalCreateCount;

    // 7. Click the terminal chip again -> MUST display immutable snapshot preview WITHOUT spawning!
    await chipLink.click();
    const snapshot = page.locator("[data-terminal-snapshot-preview]");
    await expect(snapshot).toBeVisible({ timeout: 5_000 });
    await expect(snapshot.locator("[data-terminal-snapshot-text]")).toContainText(
      "TARGET_ERR_LINE_42",
    );
    await expect(snapshot.locator("[data-terminal-snapshot-text]")).not.toContainText(
      "SCROLLBACK_SECRET_LINE",
    );
    await page.waitForTimeout(300);
    await expect(pane).toHaveCount(0);
    expect(terminalCreateCount).toBe(createCountBeforeDeadRevisit);

    // Dismiss snapshot preview cleanly.
    await snapshot.locator("[data-terminal-snapshot-close]").click();
    await expect(snapshot).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simAlpha);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("#13 Command-palette refer prioritizes transcript selection over stale terminal selection", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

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
              session_key: "local:sess-r13",
              host_id: "local",
              session_id: "sess-r13",
              title: "Terminal Ref Priority",
              project_path: "/tmp/r13-proj",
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
            project_cwd: "/tmp/r13-proj",
            cwd: "/tmp/r13-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [
            {
              kind: "turn",
              turn_id: "turn-r13-1",
              generation: 1,
              prompt_id: "p-r13-1",
              user_prompt: {
                text: "Explain the error",
                images_count: 0,
                attachments: [],
              },
              activity_groups: [],
              pre_answer_prose: [],
              final_answer_markdown:
                "TRANSCRIPT_TARGET_QUOTE is the actual explanation.",
              completion: {
                state: "completed_collapsed",
                duration_ms: 120,
              },
            },
          ],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "terminal_list") {
        return reply({
          terminals: terminalAlive
            ? [
                {
                  terminal_id: "term-r13-1",
                  stream_name: "term-stream-r13-1",
                  cwd: "/tmp/r13-proj",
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
          terminal_id: "term-r13-1",
          stream_name: "term-stream-r13-1",
          cwd: "/tmp/r13-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        return reply({
          terminal: {
            terminal_id: "term-r13-1",
            stream_name: "term-stream-r13-1",
            cwd: "/tmp/r13-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from("STALE_TERMINAL_LINE\r\n", "utf8").toString(
            "base64",
          ),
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
  const row = page.locator(".session", { hasText: "Terminal Ref Priority" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  const modKey = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modKey}+KeyJ`);
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", {
    timeout: 10_000,
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain(
    "STALE_TERMINAL_LINE",
  );

  // 1. Select text in the terminal so xterm holds a non-empty selection.
  const screen = page.locator("[data-terminal-viewport] .xterm-screen");
  const termBox = await screen.boundingBox();
  expect(termBox).not.toBeNull();
  await page.mouse.move(termBox!.x + 2, termBox!.y + 10);
  await page.mouse.down();
  await page.mouse.move(termBox!.x + 220, termBox!.y + 10, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator(".pin")).toBeVisible({ timeout: 5_000 });

  // 2. Now select text in the transcript (another surface takes selection ownership).
  const transcriptPara = page
    .locator(".markdown p", { hasText: "TRANSCRIPT_TARGET_QUOTE" })
    .first();
  await expect(transcriptPara).toBeVisible({ timeout: 5_000 });
  const pBox = await transcriptPara.boundingBox();
  expect(pBox).not.toBeNull();
  await page.mouse.move(pBox!.x + 2, pBox!.y + pBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(pBox!.x + 220, pBox!.y + pBox!.height / 2, { steps: 6 });
  await page.mouse.up();

  // 3. Open command palette and invoke "refer" -> MUST reference transcript, NOT stale terminal!
  await page.keyboard.press(`${modKey}+KeyK`);
  const paletteInput = page.locator("[data-palette-input], .palette-input").first();
  await expect(paletteInput).toBeVisible({ timeout: 5_000 });
  await paletteInput.fill("refer");
  const referOption = page.locator('[data-palette-item="action:refer"]').first();
  await expect(referOption).toBeVisible({ timeout: 5_000 });
  await referOption.click();

  const chip = page.locator("[data-composer] .chip").first();
  await expect(chip).toBeVisible({ timeout: 5_000 });
  const chipLink = chip.locator("[data-chip-link]");
  await chipLink.hover();
  const hoverPreview = page.locator("pre.preview");
  await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
  await expect(hoverPreview).toContainText("TRANSCRIPT_TARGET_QUOTE");
  await expect(hoverPreview).not.toContainText("STALE_TERMINAL_LINE");
  await expect(hoverPreview).not.toContainText("[Terminal ·");

  expect(pageErrors).toEqual([]);
});

test("#14 Terminal selection popover dismisses immediately when xterm clears selection on shell input and does not intercept Escape", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let terminalAlive = false;
  const receivedWrites: string[] = [];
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
              session_key: "local:sess-r14",
              host_id: "local",
              session_id: "sess-r14",
              title: "Terminal Popover Dismiss",
              project_path: "/tmp/r14-proj",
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
            project_cwd: "/tmp/r14-proj",
            cwd: "/tmp/r14-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "terminal_list") {
        return reply({
          terminals: terminalAlive
            ? [
                {
                  terminal_id: "term-r14-1",
                  stream_name: "term-stream-r14-1",
                  cwd: "/tmp/r14-proj",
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
          terminal_id: "term-r14-1",
          stream_name: "term-stream-r14-1",
          cwd: "/tmp/r14-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        return reply({
          terminal: {
            terminal_id: "term-r14-1",
            stream_name: "term-stream-r14-1",
            cwd: "/tmp/r14-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from("CLEAR_ME_SELECTION\r\n", "utf8").toString(
            "base64",
          ),
          scrollback_seq: 1,
        });
      }
      if (req.type === "terminal_write") {
        receivedWrites.push(String(req.data ?? ""));
        return reply({ ok: true });
      }
      if (req.type === "terminal_resize" || req.type === "terminal_close") {
        return reply({ ok: true });
      }
      if (req.type === "put_client_store_entry") return reply({ saved: true });
      if (req.type === "get_prompt_history") return reply({ entries: [] });
      return reply();
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  const row = page.locator(".session", { hasText: "Terminal Popover Dismiss" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  const modKey = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modKey}+KeyJ`);
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", {
    timeout: 10_000,
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain(
    "CLEAR_ME_SELECTION",
  );

  // Drag-select in xterm -> non-editing .pin popover appears.
  const screen = page.locator("[data-terminal-viewport] .xterm-screen");
  const box = await screen.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 2, box!.y + 10);
  await page.mouse.down();
  await page.mouse.move(box!.x + 200, box!.y + 10, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator(".pin")).toBeVisible({ timeout: 5_000 });

  // Shell input clears xterm's internal selection -> .pin MUST dismiss immediately.
  await page.keyboard.press("KeyX");
  await expect(page.locator(".pin")).toHaveCount(0, { timeout: 3_000 });

  // Pressing Escape must now reach the shell (\x1b) without being intercepted by point.tsx.
  await page.keyboard.press("Escape");
  await expect.poll(() => receivedWrites, { timeout: 5_000 }).toContain("\x1b");
  expect(pageErrors).toEqual([]);
});

test("#15 Non-macOS terminal: Ctrl+K reaches shell as \\x0b and Ctrl+Shift+P opens command palette with terminal selection", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", {
      get: () => "Linux x86_64",
      configurable: true,
    });
  });

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  let terminalAlive = false;
  const receivedWrites: string[] = [];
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
              session_key: "local:sess-r15",
              host_id: "local",
              session_id: "sess-r15",
              title: "Non-Mac CtrlK",
              project_path: "/tmp/r15-proj",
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
            project_cwd: "/tmp/r15-proj",
            cwd: "/tmp/r15-proj",
          },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [],
          interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [],
          fyi_updates: [],
        });
      }
      if (req.type === "terminal_list") {
        return reply({
          terminals: terminalAlive
            ? [
                {
                  terminal_id: "term-r15-1",
                  stream_name: "term-stream-r15-1",
                  cwd: "/tmp/r15-proj",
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
          terminal_id: "term-r15-1",
          stream_name: "term-stream-r15-1",
          cwd: "/tmp/r15-proj",
          cols: req.cols ?? 80,
          rows: req.rows ?? 24,
          alive: true,
        });
      }
      if (req.type === "terminal_attach") {
        return reply({
          terminal: {
            terminal_id: "term-r15-1",
            stream_name: "term-stream-r15-1",
            cwd: "/tmp/r15-proj",
            cols: 80,
            rows: 24,
            alive: true,
          },
          scrollback_base64: Buffer.from("LINUX_TERM_TARGET\r\n", "utf8").toString(
            "base64",
          ),
          scrollback_seq: 1,
        });
      }
      if (req.type === "terminal_write") {
        receivedWrites.push(String(req.data ?? ""));
        return reply({ ok: true });
      }
      if (req.type === "terminal_resize" || req.type === "terminal_close") {
        return reply({ ok: true });
      }
      if (req.type === "put_client_store_entry") return reply({ saved: true });
      if (req.type === "get_prompt_history") return reply({ entries: [] });
      return reply();
    });
  });

  await page.setViewportSize({ width: 1340, height: 870 });
  await page.goto("/?pt_token=test");
  const row = page.locator(".session", { hasText: "Non-Mac CtrlK" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.locator("button.fill").click();

  // Open terminal with non-macOS Ctrl+J.
  await page.keyboard.press("Control+KeyJ");
  const pane = page.locator("[data-terminal-pane]");
  await expect(pane).toHaveAttribute("data-terminal-status", "running", {
    timeout: 10_000,
  });
  await expect.poll(() => terminalText(page), { timeout: 5_000 }).toContain(
    "LINUX_TERM_TARGET",
  );
  await page.locator("[data-terminal-viewport]").click();

  // Ctrl+K on non-macOS must reach the shell as \x0b (kill-line) and NOT open palette.
  await page.keyboard.press("Control+KeyK");
  await expect.poll(() => receivedWrites, { timeout: 5_000 }).toContain("\x0b");
  await expect(page.locator("[data-palette-input], .palette-input")).toHaveCount(0);

  // Drag-select text in xterm, then open palette via non-conflicting Ctrl+Shift+P.
  const screen = page.locator("[data-terminal-viewport] .xterm-screen");
  const box = await screen.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 2, box!.y + 10);
  await page.mouse.down();
  await page.mouse.move(box!.x + 200, box!.y + 10, { steps: 6 });
  await page.mouse.up();

  await page.keyboard.press("Control+Shift+KeyP");
  const paletteInput = page.locator("[data-palette-input], .palette-input").first();
  await expect(paletteInput).toBeVisible({ timeout: 5_000 });
  await paletteInput.fill("refer");
  const referOption = page.locator('[data-palette-item="action:refer"]').first();
  await expect(referOption).toBeVisible({ timeout: 5_000 });
  await referOption.click();

  const chip = page.locator("[data-composer] .chip").first();
  await expect(chip).toBeVisible({ timeout: 5_000 });
  const chipLink = chip.locator("[data-chip-link]");
  await chipLink.hover();
  const hoverPreview = page.locator("pre.preview");
  await expect(hoverPreview).toBeVisible({ timeout: 5_000 });
  await expect(hoverPreview).toContainText("[Terminal ·");
  await expect(hoverPreview).toContainText("> LINUX_TERM_TARGET");

  expect(pageErrors).toEqual([]);
});
