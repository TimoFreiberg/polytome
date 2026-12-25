import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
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

async function startHost(stateDir: string, dataDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test("H7: FileTree per-folder error + Retry, Watch paused notice, and ImageViewer onError + Retry", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h7-files-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  let lockedDir = "";
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    lockedDir = join(repo.repoDir, "locked");
    await mkdir(lockedDir, { recursive: true });
    await writeFile(join(lockedDir, "secret.txt"), "unlocked!\n");
    await chmod(lockedDir, 0o000);
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    // Intercept bridge WebSocket to fail the first fs_watch_start for FileTree & FileViewer
    // and to inject corrupt base64 on the first fs_read_image call.
    let failTreeWatch = true;
    let failFileWatch = true;
    let corruptFirstImage = true;
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      const interceptedImageIds = new Set<number>();
      ws.onMessage((raw) => {
        if (typeof raw !== "string") {
          server.send(raw);
          return;
        }
        try {
          const msg = JSON.parse(raw) as { id?: number; req?: { type?: string; paths?: string[] } };
          if (msg.id !== undefined && msg.req?.type === "fs_watch_start") {
            const isTree = Array.isArray(msg.req.paths) && msg.req.paths.includes("");
            if (isTree && failTreeWatch) {
              failTreeWatch = false;
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  res: {
                    ok: false,
                    error: { code: "watcher_error", message: "watch limit reached" },
                  },
                }),
              );
              return;
            }
            if (!isTree && failFileWatch) {
              failFileWatch = false;
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  res: {
                    ok: false,
                    error: { code: "watcher_error", message: "watch limit reached" },
                  },
                }),
              );
              return;
            }
          }
          if (msg.id !== undefined && msg.req?.type === "fs_read_image" && corruptFirstImage) {
            corruptFirstImage = false;
            interceptedImageIds.add(msg.id);
          }
        } catch {
          // Pass through unparsed messages.
        }
        server.send(raw);
      });
      server.onMessage((raw) => {
        if (typeof raw === "string" && interceptedImageIds.size > 0) {
          try {
            const msg = JSON.parse(raw) as {
              id?: number;
              res?: { ok?: boolean; data?: { data_base64?: string } };
            };
            if (msg.id !== undefined && interceptedImageIds.has(msg.id) && msg.res?.ok && msg.res.data) {
              interceptedImageIds.delete(msg.id);
              msg.res.data.data_base64 = "not-valid-png-base64!!!";
              ws.send(JSON.stringify(msg));
              return;
            }
          } catch {
            // Pass through.
          }
        }
        ws.send(raw);
      });
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    // Create draft session on fixture repo.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    // Open Files pane -> Watch paused notice appears in FileTree.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
    const treePane = page.locator("[data-files-pane]");
    await expect(treePane).toBeVisible();
    const treeWatchNotice = treePane.locator("[data-watch-paused-notice]");
    await expect(treeWatchNotice).toBeVisible();
    await expect(treeWatchNotice).toContainText("Auto-refresh paused");
    await treeWatchNotice.locator("[data-watch-paused-refresh]").click();
    await expect(treeWatchNotice).toHaveCount(0);

    // 1. Expand unreadable folder `locked` -> inline per-folder error row + Retry.
    const tree = page.locator("[data-file-tree]");
    const lockedRow = tree.locator('[data-tree-key="locked"]');
    await lockedRow.click();
    const errRow = tree.locator('[data-tree-error-dir="locked"]');
    await expect(errRow).toBeVisible();
    await expect(errRow.locator(".error")).toHaveText("Permission denied");
    await expect(errRow.locator(".error")).toHaveAttribute("title", /.+/);
    const retryBtn = errRow.locator('[data-tree-retry="locked"]');
    await expect(retryBtn).toBeVisible();

    // Restore permissions, focus Retry while `locked` remains selected, and press Enter ->
    // error clears and secret.txt appears without collapsing/reopening the folder.
    await expect(lockedRow).toHaveAttribute("aria-selected", "true");
    await expect(lockedRow).toHaveAttribute("aria-expanded", "true");
    await chmod(lockedDir, 0o755);
    await retryBtn.focus();
    await expect(retryBtn).toBeFocused();
    await retryBtn.press("Enter");
    await expect(errRow).toHaveCount(0);
    await expect(lockedRow).toHaveAttribute("aria-expanded", "true");
    const secretRow = tree.locator('[data-tree-key="locked/secret.txt"]');
    await expect(secretRow).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(secretRow).toHaveAttribute("aria-selected", "true");

    // 2. Open text file -> Watch paused notice appears in FileViewer; Refresh clears it.
    await tree.locator('[data-tree-key="notes.md"]').dblclick();
    const fileViewer = page.locator('[data-file-path="notes.md"]');
    await expect(fileViewer).toBeVisible();
    const fileWatchNotice = fileViewer.locator("[data-watch-paused-notice]");
    await expect(fileWatchNotice).toBeVisible();
    await expect(fileWatchNotice).toContainText("Auto-refresh paused");
    await fileWatchNotice.locator("[data-watch-paused-refresh]").click();
    await expect(fileWatchNotice).toHaveCount(0);

    // 3. Switch back to Files tab and open assets/pixel.png -> corrupt payload triggers ImageViewer onError + Retry.
    await page.getByRole("tab", { name: "Files" }).click();
    await tree.locator('[data-tree-key="assets"]').click();
    await tree.locator('[data-tree-key="assets/pixel.png"]').dblclick();
    const imgViewer = page.locator('[data-image-path="assets/pixel.png"]');
    await expect(imgViewer).toBeVisible();
    const imgError = imgViewer.locator("[data-image-error]");
    await expect(imgError).toBeVisible();
    await expect(imgError).toContainText("Failed to render image");

    // Click Retry -> valid PNG loads and renders.
    await imgError.locator("[data-image-retry]").click();
    await expect(imgError).toHaveCount(0);
    const imgEl = imgViewer.locator("[data-image-el]");
    await expect(imgEl).toBeVisible();
    const naturalWidth = await imgEl.evaluate((el: HTMLImageElement) => el.naturalWidth);
    expect(naturalWidth).toBeGreaterThan(0);

    expect(pageErrors).toEqual([]);
  } finally {
    if (lockedDir) {
      await chmod(lockedDir, 0o755).catch(() => {});
    }
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("H7: Mark as unread, Clear all unreads, and focus-aware read clearing", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h7-unread-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const projDir = join(runtimeDir, "project-unread");
  const children: ChildProcess[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
      mkdir(projDir, { recursive: true }),
    ]);

    const spawnSim = async (sessionId: string, title: string) => {
      const child = spawn(
        resolve(simBinary!),
        [
          "--data-dir",
          dataDir,
          "--project-dir",
          projDir,
          "--session-id",
          sessionId,
          "--title",
          title,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      children.push(child);
      await nextLine(child, `pt-sim-fixture(${sessionId})`);
      return child;
    };

    const alpha = await spawnSim("0h7alpha", "Alpha unread");
    const beta = await spawnSim("0h7beta", "Beta unread");

    const started = await startHost(stateDir, dataDir);
    children.push(started.child);

    let rejectClearUnreads = false;
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((raw) => {
        if (typeof raw === "string" && rejectClearUnreads) {
          try {
            const msg = JSON.parse(raw) as {
              id?: number;
              req?: { type?: string; unread?: boolean };
            };
            if (
              msg.id !== undefined &&
              msg.req?.type === "set_session_unread" &&
              msg.req.unread === false
            ) {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  res: {
                    ok: false,
                    error: { code: "internal", message: "simulated clear failure" },
                  },
                }),
              );
              return;
            }
          } catch {
            // Pass through.
          }
        }
        server.send(raw);
      });
      server.onMessage((raw) => ws.send(raw));
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    const rowA = page.locator('[data-session-id="local:0h7alpha"]');
    const rowB = page.locator('[data-session-id="local:0h7beta"]');
    await expect(rowA).toBeVisible();
    await expect(rowB).toBeVisible();

    // Activate Alpha.
    await rowA.locator("button.fill").click();
    await expect(rowA).toHaveClass(/chosen/);

    // A real polled turn must be visible even when another status icon is present.
    for (const [outcome, variant] of [["completed", "dark"], ["failed", "light"]]) {
      await page.locator(".shell").first().evaluate((el, theme) => el.setAttribute("data-variant", theme), variant);
      beta.stdin!.write(JSON.stringify({ cmd: "run_turn", outcome }) + "\n");
      const badge = rowB.locator("[data-unread-badge]");
      await expect(badge).toBeVisible({ timeout: 15000 });
      await expect(badge).toHaveAttribute("data-unread-badge", outcome === "failed" ? "error" : "unread");
      await expect(badge).toHaveCSS("opacity", "1");
      await expect(badge).toHaveCSS("visibility", "visible");
      const box = await badge.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(10);
      expect(box?.height).toBeGreaterThanOrEqual(10);
      expect(await badge.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
      await expect(page.locator(".project-unread")).toHaveText("1");
      await page.locator("[data-sidebar-filter-trigger]").click();
      await expect(page.locator('[data-filter-count="unread"]')).toHaveText("1");
      await page.keyboard.press("Escape");
      await rowB.click({ button: "right" });
      await expect(page.locator("[data-ctx-toggle-unread]")).toContainText("Mark as read");
      await page.locator("[data-ctx-toggle-unread]").click();
      await expect(badge).toHaveCount(0);
    }
    alpha.stdin!.write(JSON.stringify({ cmd: "run_turn", outcome: "completed" }) + "\n");
    await expect.poll(async () => {
      const records = JSON.parse(await readFile(join(stateDir, "session-read-state.json"), "utf8"));
      return records["local:0h7alpha"]?.state;
    }).toBe("read");
    await expect(rowA.locator("[data-unread-badge]")).toHaveCount(0);

    // Right-click active Alpha -> Mark as unread -> unread dot appears and stays.
    await rowA.click({ button: "right" });
    const ctxToggle = page.locator("[data-ctx-toggle-unread]");
    await expect(ctxToggle).toContainText("Mark as unread");
    await ctxToggle.click();
    await expect(rowA.locator(".state i")).toBeVisible();

    // A remount restores the selection without acknowledging the reminder.
    await expect.poll(async () => {
      const records = JSON.parse(await readFile(join(stateDir, "session-read-state.json"), "utf8"));
      return records["local:0h7alpha"]?.state;
    }).toBe("manual");
    await page.reload();
    await expect(rowA).toHaveClass(/chosen/);
    await expect(rowA.locator("[data-unread-badge]")).toBeVisible();

    // Right-click inactive Beta -> Mark as unread -> both have unread dots, Clear all unreads appears.
    await rowB.click({ button: "right" });
    await expect(page.locator("[data-ctx-toggle-unread]")).toContainText("Mark as unread");
    await page.locator("[data-ctx-toggle-unread]").click();
    await expect(rowB.locator(".state i")).toBeVisible();

    // Reject set_session_unread(false) during Mark all as read -> dots roll back and error notice appears.
    const filterTrigger = page.locator("[data-sidebar-filter-trigger]");
    const clearAllBtn = page.locator("[data-clear-all-unreads]");
    await filterTrigger.click();
    await expect(clearAllBtn).toBeVisible();
    rejectClearUnreads = true;
    await clearAllBtn.click();
    const toast = page.locator('.toast[role="status"]');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not clear unread sessions");
    await expect(rowA.locator(".state i")).toBeVisible();
    await expect(rowB.locator(".state i")).toBeVisible();

    // Allow RPCs to succeed -> Mark all as read clears both dots.
    rejectClearUnreads = false;
    await filterTrigger.click();
    await expect(clearAllBtn).toBeVisible();
    await clearAllBtn.click();
    await expect(rowA.locator(".state i")).toHaveCount(0);
    await expect(rowB.locator(".state i")).toHaveCount(0);
    await filterTrigger.click();
    await expect(clearAllBtn).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Mark inactive Beta as unread, simulate unfocused window, switch to Beta -> stays unread while unfocused.
    await rowB.click({ button: "right" });
    await page.locator("[data-ctx-toggle-unread]").click();
    await expect(rowB.locator(".state i")).toBeVisible();

    await page.evaluate(() => {
      document.hasFocus = () => false;
      window.dispatchEvent(new Event("blur"));
    });

    await rowB.locator("button.fill").click();
    await expect(rowB).toHaveClass(/chosen/);
    // Give any accidental auto-clear effect time to fire (it must NOT).
    await page.waitForTimeout(250);
    await expect(rowB.locator(".state i")).toBeVisible();

    // Restore focus -> focus-aware effect automatically clears Beta's unread state.
    await page.evaluate(() => {
      document.hasFocus = () => true;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(rowB.locator(".state i")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    for (const c of children) stopChild(c);
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("H7: automatic focus-aware unread-clear failure does not retry-loop", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h7-unread-loop-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const projDir = join(runtimeDir, "project-unread-loop");
  const children: ChildProcess[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
      mkdir(projDir, { recursive: true }),
    ]);

    const spawnSim = async (sessionId: string, title: string) => {
      const child = spawn(
        resolve(simBinary!),
        [
          "--data-dir",
          dataDir,
          "--project-dir",
          projDir,
          "--session-id",
          sessionId,
          "--title",
          title,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      children.push(child);
      await nextLine(child, `pt-sim-fixture(${sessionId})`);
      return child;
    };

    await spawnSim("0h7loopa", "Loop Alpha");
    await spawnSim("0h7loopb", "Loop Beta");

    const started = await startHost(stateDir, dataDir);
    children.push(started.child);

    let rejectClear = false;
    let clearRpcCount = 0;
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((raw) => {
        if (typeof raw === "string") {
          try {
            const msg = JSON.parse(raw) as {
              id?: number;
              req?: { type?: string; unread?: boolean };
            };
            if (
              msg.id !== undefined &&
              msg.req?.type === "set_session_unread" &&
              msg.req.unread === false
            ) {
              clearRpcCount += 1;
              if (rejectClear) {
                ws.send(
                  JSON.stringify({
                    id: msg.id,
                    res: {
                      ok: false,
                      error: { code: "internal", message: "persistent clear failure" },
                    },
                  }),
                );
                return;
              }
            }
          } catch {
            // Pass through.
          }
        }
        server.send(raw);
      });
      server.onMessage((raw) => ws.send(raw));
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    const rowA = page.locator('[data-session-id="local:0h7loopa"]');
    const rowB = page.locator('[data-session-id="local:0h7loopb"]');
    await expect(rowA).toBeVisible();
    await expect(rowB).toBeVisible();

    // Activate Alpha and mark inactive Beta as unread.
    await rowA.locator("button.fill").click();
    await expect(rowA).toHaveClass(/chosen/);
    await rowB.click({ button: "right" });
    await page.locator("[data-ctx-toggle-unread]").click();
    await expect(rowB.locator(".state i")).toBeVisible();

    // Simulate unfocused window, switch to Beta, then enable persistent rejection and restore focus.
    await page.evaluate(() => {
      document.hasFocus = () => false;
      window.dispatchEvent(new Event("blur"));
    });
    await rowB.locator("button.fill").click();
    await expect(rowB).toHaveClass(/chosen/);
    await expect(rowB.locator(".state i")).toBeVisible();

    clearRpcCount = 0;
    rejectClear = true;
    await page.evaluate(() => {
      document.hasFocus = () => true;
      window.dispatchEvent(new Event("focus"));
    });

    // Error notice appears, unread dot remains visible, and only 1 RPC is sent over 350ms.
    const toast = page.locator('.toast[role="status"]');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText("Could not clear unread state");
    await page.waitForTimeout(350);
    expect(clearRpcCount).toBe(1);
    await expect(rowB.locator(".state i")).toBeVisible();

    // Subsequent focus event once RPC succeeds clears the unread dot cleanly.
    rejectClear = false;
    await page.evaluate(() => {
      document.hasFocus = () => true;
      window.dispatchEvent(new Event("focus"));
    });
    await expect(rowB.locator(".state i")).toHaveCount(0);
    expect(clearRpcCount).toBe(2);

    expect(pageErrors).toEqual([]);
  } finally {
    for (const c of children) stopChild(c);
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("H7: stale delayed auto-unread rejection after switching sessions does not block retry", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h7-unread-stale-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const projDir = join(runtimeDir, "project-unread-stale");
  const children: ChildProcess[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(stateDir, { recursive: true }),
      mkdir(projDir, { recursive: true }),
    ]);

    const spawnSim = async (sessionId: string, title: string) => {
      const child = spawn(
        resolve(simBinary!),
        [
          "--data-dir",
          dataDir,
          "--project-dir",
          projDir,
          "--session-id",
          sessionId,
          "--title",
          title,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      children.push(child);
      await nextLine(child, `pt-sim-fixture(${sessionId})`);
      return child;
    };

    await spawnSim("0h7stalea", "Stale Alpha");
    await spawnSim("0h7staleb", "Stale Beta");

    const started = await startHost(stateDir, dataDir);
    children.push(started.child);

    let delayFirstReject = false;
    let clearRpcCount = 0;
    let rejectPending!: () => void;
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((raw) => {
        if (typeof raw === "string") {
          try {
            const msg = JSON.parse(raw) as {
              id?: number;
              req?: { type?: string; unread?: boolean };
            };
            if (
              msg.id !== undefined &&
              msg.req?.type === "set_session_unread" &&
              msg.req.unread === false
            ) {
              clearRpcCount += 1;
              if (delayFirstReject) {
                delayFirstReject = false;
                const reqId = msg.id;
                rejectPending = () => {
                  ws.send(
                    JSON.stringify({
                      id: reqId,
                      res: {
                        ok: false,
                        error: { code: "internal", message: "delayed stale failure" },
                      },
                    }),
                  );
                };
                return;
              }
            }
          } catch {
            // Pass through.
          }
        }
        server.send(raw);
      });
      server.onMessage((raw) => ws.send(raw));
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    const rowA = page.locator('[data-session-id="local:0h7stalea"]');
    const rowB = page.locator('[data-session-id="local:0h7staleb"]');
    await expect(rowA).toBeVisible();
    await expect(rowB).toBeVisible();

    // Activate Alpha and mark inactive Beta as unread.
    await rowA.locator("button.fill").click();
    await expect(rowA).toHaveClass(/chosen/);
    await rowB.click({ button: "right" });
    await page.locator("[data-ctx-toggle-unread]").click();
    await expect(rowB.locator(".state i")).toBeVisible();

    // Switch to Beta with a delayed rejection for set_session_unread(false).
    clearRpcCount = 0;
    delayFirstReject = true;
    await rowB.locator("button.fill").click();
    await expect(rowB).toHaveClass(/chosen/);
    await expect.poll(() => clearRpcCount).toBe(1);

    // Switch back to Alpha before the rejection settles.
    await rowA.locator("button.fill").click();
    await expect(rowA).toHaveClass(/chosen/);

    // Wait for the delayed rejection to settle and verify no stale error toast appears.
    rejectPending();
    await expect(page.locator('.toast[role="status"]')).toHaveCount(0);
    await expect(rowB.locator(".state i")).toBeVisible();

    // (a) Returning AFTER the delayed rejection settles -> second set_session_unread(false) fires and clears dot.
    await rowB.locator("button.fill").click();
    await expect(rowB).toHaveClass(/chosen/);
    await expect.poll(() => clearRpcCount).toBe(2);
    await expect(rowB.locator(".state i")).toHaveCount(0);

    // (b) Switching away and returning BEFORE the delayed rejection settles -> the new visit retries and clears dot.
    await rowA.locator("button.fill").click();
    await expect(rowA).toHaveClass(/chosen/);
    await rowB.click({ button: "right" });
    await page.locator("[data-ctx-toggle-unread]").click();
    await expect(rowB.locator(".state i")).toBeVisible();

    clearRpcCount = 0;
    delayFirstReject = true;
    await rowB.locator("button.fill").click();
    await expect(rowB).toHaveClass(/chosen/);
    await expect.poll(() => clearRpcCount).toBe(1);

    // Switch away to Alpha and return to Beta BEFORE the rejection settles.
    await rowA.locator("button.fill").click();
    await expect(rowA).toHaveClass(/chosen/);
    await rowB.locator("button.fill").click();
    await expect(rowB).toHaveClass(/chosen/);

    // Once the stale rejection settles, no stale error toast appears and a fresh retry clears the unread dot.
    rejectPending();
    await expect.poll(() => clearRpcCount).toBe(2);
    await expect(rowB.locator(".state i")).toHaveCount(0);
    await expect(page.locator('.toast[role="status"]')).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    for (const c of children) stopChild(c);
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
