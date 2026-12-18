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
    await expect(page.locator('[data-open-pane="terminal"]')).toBeVisible({ timeout: 10_000 });

    // 1. Open Terminal via ⌘J and verify printf round-trip.
    await page.keyboard.press("Meta+j");
    const pane = page.locator("[data-terminal-pane]");
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    await typeInTerminal(page, "printf 'HELLO_T2_OK\\n'");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("HELLO_T2_OK");

    // 2. Verify .workspaces/* quick-switch dropdown works and switches cwd.
    const cwdSelect = page.locator("[data-terminal-cwd-select]");
    await expect(cwdSelect.locator('option[value=".workspaces/a"]')).toHaveCount(1, { timeout: 10_000 });
    await cwdSelect.selectOption(".workspaces/a");
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    await typeInTerminal(page, "pwd");
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain(".workspaces/a");

    // Switch back to repo root and re-print marker for persistence & screenshots.
    await cwdSelect.selectOption("");
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    const alphaTermId = await pane.getAttribute("data-terminal-id");
    expect(alphaTermId).toBeTruthy();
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

    // 6. Archive Alpha -> PTY is killed -> Undo restore -> "Terminal closed" is shown cleanly -> Restart works.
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
    await expect(pane).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-status", "closed", { timeout: 15_000 });
    await expect(page.locator("[data-terminal-closed]")).toContainText("Terminal closed");

    // Restart after restore spawns a new live PTY.
    await page.locator("[data-terminal-restart]").click();
    await expect(pane).toHaveAttribute("data-terminal-status", "running", { timeout: 15_000 });
    expect(await pane.getAttribute("data-terminal-id")).not.toBe(alphaTermId);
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

    // Open Terminal in the draft session and verify it is alive.
    const terminalLauncher = page.locator('[data-open-pane="terminal"]');
    await expect(terminalLauncher).toBeVisible({ timeout: 10_000 });
    await terminalLauncher.click();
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
    await expect(page.locator('[data-open-pane="terminal"]')).toBeVisible({ timeout: 10_000 });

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
