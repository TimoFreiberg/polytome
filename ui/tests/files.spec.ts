import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const evidenceDir = process.env.PT_C2_EVIDENCE_DIR;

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

test("C2: draft session file tree, workspaces, keyboard nav, jump-to-line, image viewer (SVG isolated), and SSH notice", async ({
  page,
  browserName,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-c2-files-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const longLines = Array.from(
      { length: 65 },
      (_, i) => `export const lineNumber_${i + 1} = ${i + 1}; // marker-${i + 1}`,
    ).join("\n");
    await writeFile(join(repo.repoDir, "src", "long_file.ts"), longLines + "\n");
    await writeFile(
      join(repo.repoDir, "assets", "blob.bin"),
      Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
    );
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    // Start headless host with NO live pt-sim daemon (draft-only!).
    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    // Expose an isolated remote destination without attempting an SSH connection.
    await page.routeWebSocket("**/api/bridge*", (ws) => {
      const server = ws.connectToServer();
      server.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.res?.data?.hosts) {
          msg.res.data.hosts.push({
            host_id: "ssh:mac-mini", label: "mac-mini", is_local: false,
            connection_state: "connected",
          });
          ws.send(JSON.stringify(msg));
        } else ws.send(raw);
      });
    });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    // Create a draft session pointed at the temp jj fixture repo.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    // Open Files from the empty right-sidebar launcher immediately before any prompt is sent.
    await page.locator("[data-toggle-drawer]").click();
    const filesAction = page.locator('[data-rs-action="files"]');
    await expect(filesAction).toBeVisible();
    await filesAction.click();

    const tree = page.locator("[data-file-tree]");
    await expect(tree).toBeVisible();
    await expect(tree.locator('[data-tree-key="src"]')).toBeVisible();
    await expect(tree.locator('[data-workspaces-group="true"]')).toBeVisible();

    // Lazy-expand nested folders: src -> src/deep -> src/deep/nested -> notes.md
    await tree.locator('[data-tree-key="src"]').click();
    await expect(tree.locator('[data-tree-key="src/deep"]')).toBeVisible();
    await tree.locator('[data-tree-key="src/deep"]').click();
    await expect(tree.locator('[data-tree-key="src/deep/nested"]')).toBeVisible();
    await tree.locator('[data-tree-key="src/deep/nested"]').click();
    const deepNotesRow = tree.locator('[data-tree-key="src/deep/nested/notes.md"]');
    await expect(deepNotesRow).toBeVisible();

    // Expand Workspaces group -> .workspaces/a -> .workspaces/a/notes.md
    await expect(tree.locator('[data-tree-key=".workspaces/a"]')).toBeVisible();
    await tree.locator('[data-tree-key=".workspaces/a"]').click();
    const wsANotesRow = tree.locator('[data-tree-key=".workspaces/a/notes.md"]');
    await expect(wsANotesRow).toBeVisible();

    // Single-click opens preview tab; double-click pins it.
    await deepNotesRow.click();
    const deepTab = page.locator('[data-tab-id="fs:src/deep/nested/notes.md"]');
    await expect(deepTab).toHaveAttribute("data-preview", "true");
    await expect(
      page.locator('[data-file-path="src/deep/nested/notes.md"]'),
    ).toContainText("Status: deep-nested");

    // Switch back to Files tab and double-click .workspaces/a/notes.md to pin it.
    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await wsANotesRow.dblclick();
    const wsATab = page.locator('[data-tab-id="fs:.workspaces/a/notes.md"]');
    await expect(wsATab).toBeVisible();
    await expect(wsATab).not.toHaveAttribute("data-preview", "true");
    await expect(
      page.locator('[data-file-path=".workspaces/a/notes.md"]'),
    ).toContainText("Status: draft");

    // Keyboard tree navigation: focus tree, ArrowDown/ArrowRight/Enter on docs/guide.md.
    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await tree.locator('[data-tree-key="docs"]').click();
    // Collapse docs first via ArrowLeft, then expand via ArrowRight, step to child via ArrowDown, open via Enter.
    await tree.press("ArrowLeft");
    await expect(tree.locator('[data-tree-key="docs/guide.md"]')).toHaveCount(0);
    await tree.press("ArrowRight");
    await expect(tree.locator('[data-tree-key="docs/guide.md"]')).toBeVisible();
    await tree.press("ArrowDown");
    await expect(tree.locator('[data-tree-key="docs/guide.md"]')).toHaveAttribute(
      "data-selected",
      "true",
    );
    await tree.press("Enter");
    await expect(page.locator('[data-file-path="docs/guide.md"]')).toBeVisible();
    await expect(
      page.locator('[data-file-path="docs/guide.md"]'),
    ).toContainText("Fixture Guide");

    // Jump to line 40 via openFile event and verify highlight + scroll-into-view.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "src/long_file.ts", line: 40, pin: true },
        }),
      );
    });
    const line40 = page.locator('[data-file-line="40"]');
    await expect(line40).toBeVisible();
    await expect(line40).toHaveAttribute("data-file-line-active", "true");
    await expect(line40).toContainText("lineNumber_40");
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const scroller = document.querySelector("[data-file-scroller]");
          const row = document.querySelector('[data-file-line="40"]');
          if (!scroller || !row) return false;
          const sr = scroller.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          return rr.top >= sr.top - 2 && rr.bottom <= sr.bottom + 2 && scroller.scrollTop > 0;
        }),
      )
      .toBe(true);

    // Save normal (1340x870) evidence screenshot with Files + jump-to-line visible.
    if (evidenceDir && browserName === "webkit") {
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, "c2-normal.png") });
    }

    // One-time jump-to-line is consumed: scrolling back to top and switching tabs preserves scrollTop = 0.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>("[data-file-scroller]");
      if (scroller) {
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll"));
      }
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.querySelector<HTMLElement>("[data-file-scroller]")?.scrollTop ?? -1,
        ),
      )
      .toBe(0);
    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await expect(tree).toBeVisible();
    await page.locator('[data-tab-id="fs:src/long_file.ts"] .rs-tab-btn').click();
    await expect(page.locator('[data-file-path="src/long_file.ts"]')).toBeVisible();
    await expect(page.locator('[data-file-line="40"]')).toBeVisible();
    const scrollAfterReturn = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                resolve(
                  document.querySelector<HTMLElement>("[data-file-scroller]")?.scrollTop ?? -1,
                );
              }),
            ),
          );
        }),
    );
    expect(scrollAfterReturn).toBe(0);

    // Binary file surfaces a clean inline error without crashing.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "assets/blob.bin" },
        }),
      );
    });
    await expect(page.locator("[data-fs-error]")).toContainText(/binary/i);

    // Image viewer: PNG + SVG strictly rendered via <img src="data:..."> with ZERO inline <svg>.
    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await tree.locator('[data-tree-key="assets"]').click();
    await expect(tree.locator('[data-tree-key="assets/pixel.png"]')).toBeVisible();
    await tree.locator('[data-tree-key="assets/pixel.png"]').click();

    const imgEl = page.locator("[data-image-el]");
    await expect(imgEl).toBeVisible();
    await expect(imgEl).toHaveAttribute("src", /^data:image\/png;base64,/);
    expect(await page.locator("[data-image-viewer] svg").count()).toBe(0);
    await expect(page.locator("[data-image-meta]")).toContainText("1×1");

    // Open SVG and verify strict <img src="data:image/svg+xml;base64,..."> + zero inline <svg> + zoom/fit controls.
    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await tree.locator('[data-tree-key="assets/diagram.svg"]').click();
    await expect(imgEl).toBeVisible();
    await expect(imgEl).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
    expect(await page.locator("[data-image-viewer] svg").count()).toBe(0);
    await expect(page.locator("[data-image-meta]")).toContainText("120×80");

    await expect(page.locator("[data-img-zoom-label]")).toHaveText("Fit");
    await page.locator("[data-img-actual]").click();
    await expect(page.locator("[data-img-zoom-label]")).toHaveText("100%");
    await page.locator("[data-img-zoom-in]").click();
    await expect(page.locator("[data-img-zoom-label]")).toHaveText("125%");
    await page.locator("[data-img-zoom-out]").click();
    await expect(page.locator("[data-img-zoom-label]")).toHaveText("100%");
    await page.locator("[data-img-fit]").click();
    await expect(page.locator("[data-img-zoom-label]")).toHaveText("Fit");

    // Narrow (760x520) evidence screenshot.
    if (evidenceDir && browserName === "webkit") {
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(page.locator("[data-right-sidebar]")).toBeVisible();
      await page.screenshot({ path: join(evidenceDir, "c2-narrow.png") });
      await page.setViewportSize({ width: 1340, height: 870 });
    }

    // SSH draft session displays "Not available over SSH yet".
    await page.keyboard.press("Meta+p");
    await expect(pickerInput).toBeVisible();
    await page.getByLabel("Device or host").selectOption("ssh:mac-mini");
    await pickerInput.fill("/srv/project");
    await pickerInput.press("Enter");
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
    await expect(
      page.locator('[data-pane="files"] [data-fs-remote-notice]'),
    ).toHaveText("Not available over SSH yet");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
