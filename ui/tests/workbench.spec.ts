import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;
const evidenceDir = process.env.PT_B2_EVIDENCE_DIR || process.env.PT_B1_EVIDENCE_DIR;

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

async function startFixture(
  dataDir: string,
  projectDir: string,
  sessionId: string,
  title: string,
) {
  const child = spawn(
    resolve(simBinary!),
    [
      "--data-dir",
      dataDir,
      "--project-dir",
      projectDir,
      "--session-id",
      sessionId,
      "--title",
      title,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin?.on("error", () => {});
  await nextLine(child, `pt-sim-fixture(${title})`);
  return child;
}

async function startHost(stateDir: string, dataDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test("workbench right sidebar opens job/diff/artifact tabs, isolates per-session state & scroll across reload, and preserves composer draft", async ({
  page,
  browserName,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-b1-workbench-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let simAlpha: ChildProcess | undefined;
  let simBeta: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await appendFile(
      repo.files.added,
      "\n" +
        Array.from({ length: 60 }, (_, i) => `export const extraLine${i + 1} = ${i + 1};`).join(
          "\n",
        ) +
        "\n",
    );
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    simAlpha = await startFixture(
      dataDir,
      repo.repoDir,
      "0b1aaa-alpha",
      "Session Alpha",
    );
    simAlpha.stdin?.write(
      JSON.stringify({
        cmd: "add_job",
        handle: "job-alpha",
        kind: "shell",
        status: "completed",
        stdout: Array.from({ length: 40 }, (_, i) => `alpha line ${i + 1}`).join(
          "\n",
        ),
      }) + "\n",
    );
    simBeta = await startFixture(
      dataDir,
      repo.repoDir,
      "0b1bbb-beta",
      "Session Beta",
    );
    // Give pt-sim-fixture a moment to process the stdin add_job command before host subscribes.
    await new Promise((r) => setTimeout(r, 150));

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    const alphaRow = page.locator(".session").filter({ hasText: "Session Alpha" });
    const betaRow = page.locator(".session").filter({ hasText: "Session Beta" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await expect(betaRow).toBeVisible({ timeout: 15_000 });

    // 1. Select Session Alpha and run the scripted turn so jobs & artifacts populate.
    await alphaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText("Session Alpha");
    const composer = page.locator('[data-pane="chat"] [data-composer]');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill("Run alpha workbench fixture");
    await page.getByTitle("Send", { exact: true }).click();
    await expect(page.locator(".duration").first()).toContainText("Worked for", {
      timeout: 15_000,
    });

    // Type an unsent draft in Session Alpha that must NEVER be disturbed by sidebar tabs.
    const alphaDraft = "Alpha unsent draft — must survive tab switches";
    await composer.fill(alphaDraft);
    await expect(composer).toContainText(alphaDraft);

    // 2. Open job, artifact, and Diff tabs in the right sidebar (via Overview + shortcut).
    await expect(page.locator(".wb-actions [data-open-pane]")).toHaveCount(0);
    await page.locator("[data-overview-trigger]").click();
    const overview = page.locator("[data-overview-popover]");
    await expect(overview).toBeVisible();
    await page.getByText("Finished (1)").click();
    const jobItem = overview.locator('[data-overview-item^="job:"]').first();
    await expect(jobItem).toBeVisible({ timeout: 10_000 });
    const jobId = await jobItem.getAttribute("data-overview-item");
    expect(jobId).toBeTruthy();

    await jobItem.click();
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();
    await expect(page.locator(`[data-tab-id="${jobId}"]`)).toHaveClass(/active/);
    await page.locator(`[data-tab-id="${jobId}"] .rs-tab-btn`).dblclick();

    await expect(overview).toBeVisible();
    await page.getByText("Other scratch files (1)").click();
    const artifactItem = overview
      .locator('[data-overview-item^="artifact:attached:"]')
      .first();
    await expect(artifactItem).toBeVisible({ timeout: 10_000 });
    const artifactAttr = await artifactItem.getAttribute("data-overview-item");
    expect(artifactAttr).toBeTruthy();
    const artifactId = artifactAttr!.replace("artifact:attached:", "file:");

    await artifactItem.click();
    await expect(page.locator(`[data-tab-id="${artifactId}"]`)).toHaveClass(
      /active/,
    );
    await page.locator(`[data-tab-id="${artifactId}"] .rs-tab-btn`).dblclick();
    await expect(page.locator('[data-right-sidebar] iframe')).toBeVisible({
      timeout: 10_000,
    });

    await page.keyboard.press("Meta+Alt+KeyB");
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });

    // Verify nextPane / prevPane keyboard tab navigation works.
    await page.keyboard.press("Control+Shift+Tab");
    await expect(page.locator(`[data-tab-id="${artifactId}"]`)).toHaveClass(
      /active/,
    );
    await page.keyboard.press("Control+Tab");
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });

    // Scroll the Diff pane down so we can verify scroll persistence.
    const diffScroller = page.locator('[data-pane="jj"] .scroll.document');
    await expect(diffScroller).toBeVisible();
    const scrolledTo = await diffScroller.evaluate((el) => {
      const target = Math.min(220, Math.max(80, el.scrollHeight - el.clientHeight));
      el.scrollTop = target;
      el.dispatchEvent(new Event("scroll"));
      return el.scrollTop;
    });
    expect(scrolledTo).toBeGreaterThan(40);
    // Allow debounced scroll persistence to reach pt-core.
    await page.waitForTimeout(260);

    // Composer recipient and unsent draft must be completely unchanged.
    await expect(page.locator(".session.chosen")).toContainText("Session Alpha");
    await expect(composer).toContainText(alphaDraft);

    // Topbar toggle label must match RightSidebar ("Collapse right sidebar" / "Expand right sidebar").
    const topbarToggle = page.locator("[data-toggle-drawer]");
    await expect(topbarToggle).toHaveAttribute(
      "aria-label",
      "Collapse right sidebar",
    );
    await expect(topbarToggle).toHaveAttribute("title", /^Collapse right sidebar \(.+\)$/);

    // Verify every pane launcher is unclipped and reachable at both normal (1340x870) and narrow (760x520).
    async function assertLaunchersUnclipped() {
      const launchersBar = page.locator(".wb-actions");
      await expect(launchersBar).toBeVisible();
      const overflow = await launchersBar.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

      const barRect = await page.locator(".workbench-bar").boundingBox();
      expect(barRect).not.toBeNull();
      const buttons = launchersBar.locator(".wb-overview-trigger");
      await expect(buttons).toHaveCount(1);
      const btn = buttons.first();
      await expect(btn).toBeVisible();
      const box = await btn.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(barRect!.x - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(
        barRect!.x + barRect!.width + 1,
      );
    }

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.waitForTimeout(150);
    await assertLaunchersUnclipped();
    if (evidenceDir && browserName === "webkit") {
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, "b1-normal.png") });
    }

    async function assertActiveTabVisible(tabId: string) {
      const activeTab = page.locator(`[data-tab-id="${tabId}"]`);
      await expect(activeTab).toHaveClass(/active/);
      await expect
        .poll(async () => {
          const tabsBox = await page.locator(".rs-tabs").boundingBox();
          const tabBox = await activeTab.boundingBox();
          if (!tabsBox || !tabBox) return false;
          return (
            tabBox.x >= tabsBox.x - 1 &&
            tabBox.x + tabBox.width <= tabsBox.x + tabsBox.width + 1
          );
        })
        .toBe(true);
    }

    await page.setViewportSize({ width: 760, height: 520 });
    await page.waitForTimeout(150);
    // At narrow width (<= 900px), an open right sidebar defaults cleanly to "full"
    // so center transcript and right sidebar don't crush each other.
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );
    await assertActiveTabVisible("jj");
    // Collapsing to hidden exposes all launchers unclipped at narrow width.
    await page.locator("[data-toggle-drawer]").click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "hidden",
    );
    await assertLaunchersUnclipped();
    // Opening an item from Overview at narrow width reopens cleanly in "full" mode with active tab visible.
    if ((await overview.count()) === 0) {
      await page.locator("[data-overview-trigger]").click();
    }
    if (!(await jobItem.isVisible())) await overview.getByText("Finished (1)").click();
    await jobItem.click();
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "full",
    );
    await assertActiveTabVisible(jobId!);
    await page.locator('[data-tab-id="jj"] .rs-tab-btn').click();
    await assertActiveTabVisible("jj");

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.waitForTimeout(150);
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "split",
    );

    // 3. Switch to Session Beta: open only artifact tab and type an independent draft.
    await betaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText("Session Beta");
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

    const betaComposer = page.locator('[data-pane="chat"] [data-composer]');
    const betaDraft = "Beta unsent draft — independent";
    await betaComposer.fill(betaDraft);
    await expect(betaComposer).toContainText(betaDraft);

    await page.locator("[data-overview-trigger]").click();
    await page.getByText("Other scratch files (1)").click();
    const betaArtifactItem = page
      .locator('[data-overview-popover] [data-overview-item^="artifact:attached:"]')
      .first();
    await expect(betaArtifactItem).toBeVisible({ timeout: 10_000 });
    const betaArtifactId = (await betaArtifactItem.getAttribute("data-overview-item"))!.replace(
      "artifact:attached:",
      "file:",
    );
    await betaArtifactItem.click();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(page.locator(`[data-tab-id="${betaArtifactId}"]`)).toHaveClass(
      /active/,
    );
    await expect(betaComposer).toContainText(betaDraft);

    // 4. Switch back to Session Alpha: restore its 3 tabs, active Diff, scrollTop, and draft.
    await alphaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText("Session Alpha");
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });
    await expect
      .poll(async () =>
        page.locator('[data-pane="jj"] .scroll.document').evaluate((el) => el.scrollTop),
      )
      .toBeGreaterThan(40);
    await expect(page.locator('[data-pane="chat"] [data-composer]')).toContainText(
      alphaDraft,
    );

    // 5. Clear localStorage and reload to prove restoration comes from pt-core persistence!
    await page.waitForTimeout(260);
    await page.evaluate(() => localStorage.clear());
    await page.reload();

    const alphaAfterReload = page
      .locator(".session")
      .filter({ hasText: "Session Alpha" });
    await expect(alphaAfterReload).toBeVisible({ timeout: 15_000 });
    await alphaAfterReload.locator("button.fill").click();
    await expect(page.locator("[data-right-sidebar]")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });
    await expect
      .poll(async () =>
        page.locator('[data-pane="jj"] .scroll.document').evaluate((el) => el.scrollTop),
      )
      .toBeGreaterThan(40);
    await expect(page.locator('[data-pane="chat"] [data-composer]')).toContainText(
      alphaDraft,
    );

    // Switch to Session Beta after reload: verify its independent persisted tab.
    await page
      .locator(".session")
      .filter({ hasText: "Session Beta" })
      .locator("button.fill")
      .click();
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(page.locator(`[data-tab-id="${betaArtifactId}"]`)).toHaveClass(
      /active/,
    );
    await expect(page.locator('[data-pane="chat"] [data-composer]')).toContainText(
      betaDraft,
    );

    // Closing Beta's last tab collapses the right sidebar without affecting draft.
    await page.locator(`[data-tab-close="${betaArtifactId}"]`).click();
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);
    await expect(topbarToggle).toHaveAttribute(
      "aria-label",
      "Expand right sidebar",
    );
    await expect(topbarToggle).toHaveAttribute(
      "title",
      /^Expand right sidebar \(.+\)$/,
    );
    await expect(page.locator('[data-pane="chat"] [data-composer]')).toContainText(
      betaDraft,
    );

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simBeta);
    stopChild(simAlpha);
    await rm(runtimeDir, { recursive: true, force: true });
    if (repo) {
      await repo.cleanup();
    }
  }
});

test("B2 layout cycle (hidden/split/full), resizable split persistence, floating composer shared draft & Escape order, and narrow layout", async ({
  page,
  browserName,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-b2-layout-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let simAlpha: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    simAlpha = await startFixture(
      dataDir,
      repo.repoDir,
      "0b2aaa-alpha",
      "Session Alpha",
    );
    simAlpha.stdin?.write(
      JSON.stringify({
        cmd: "add_job",
        handle: "job-b2",
        kind: "shell",
        status: "completed",
        stdout: "b2 layout check output\nline 2\n",
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 150));

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    const alphaRow = page.locator(".session").filter({ hasText: "Session Alpha" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText("Session Alpha");

    const wb = page.locator("[data-workbench]");
    const composer = page.locator('[data-pane="chat"] [data-composer]');
    await expect(composer).toBeVisible({ timeout: 15_000 });

    // Run scripted turn to populate artifact & diff panes.
    await composer.fill("Run B2 layout fixture");
    await page.getByTitle("Send", { exact: true }).click();
    await expect(page.locator(".duration").first()).toContainText("Worked for", {
      timeout: 15_000,
    });

    // 1. Transition hidden -> split -> full -> hidden via drawer toggle and zoom button.
    await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
    await page.locator("[data-toggle-drawer]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();

    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await expect(page.locator("[data-floating-composer-toggle]")).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

    // 2. Open Diff tab and test keyboard shortcuts (Meta/Ctrl+Shift+Enter for zoom, Meta+Shift+KeyB for toggleDrawer).
    await page.locator("[data-toggle-drawer]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await page.locator("[data-right-sidebar-zoom]").click();
    await page.locator('[data-rs-action="review"]').click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });

    // Verify default zoom hotkey works while focused in real contenteditable Composer
    // without inserting a newline or sending the draft.
    const isMac = await page.evaluate(() =>
      /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent),
    );
    const zoomChord = isMac ? "Meta+Shift+Enter" : "Control+Shift+Enter";
    const turnsBeforeZoom = await page.locator("[data-turn]").count();
    await composer.click();
    await page.keyboard.type("zoom draft");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText("zoom draft");
    await page.keyboard.press(zoomChord);
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await page.keyboard.press(zoomChord);
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");
    await expect(page.locator("[data-turn]")).toHaveCount(turnsBeforeZoom);
    const composerHtml = await composer.evaluate((el) => ({
      text: el.textContent ?? "",
      hasBrOrBlock: !!el.querySelector("br, div, p"),
    }));
    expect(composerHtml.text).toBe("zoom draft");
    expect(composerHtml.hasBrOrBlock).toBe(false);
    await composer.fill("");

    // Blur composer so shortcuts are tested cleanly from window scope too.
    await page.locator('[data-tab-id="jj"] .rs-tab-btn').click();
    await page.keyboard.press(zoomChord);
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await page.keyboard.press(zoomChord);
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");

    await page.keyboard.press("Meta+Shift+KeyB");
    await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
    await page.keyboard.press("Meta+Shift+KeyB");
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");

    // 3. Drag-resize split width and verify persistence across reload (from pt-core).
    const sidebar = page.locator("[data-right-sidebar]");
    const beforeBox = await sidebar.boundingBox();
    expect(beforeBox).not.toBeNull();

    const resizer = page.locator("[data-workbench-resizer]");
    await expect(resizer).toBeVisible();
    const resBox = await resizer.boundingBox();
    expect(resBox).not.toBeNull();

    // Drag left by 120px to widen the right sidebar.
    await page.mouse.move(resBox!.x + resBox!.width / 2, resBox!.y + 120);
    await page.mouse.down();
    await page.mouse.move(resBox!.x - 120, resBox!.y + 120, { steps: 6 });
    await page.mouse.up();

    const afterDragBox = await sidebar.boundingBox();
    expect(afterDragBox).not.toBeNull();
    expect(afterDragBox!.width).toBeGreaterThan(beforeBox!.width + 80);

    if (evidenceDir && browserName === "webkit") {
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, "b2-split-normal.png") });
    }

    // Reload after clearing localStorage to verify persisted split_width restores from pt-core.
    await page.waitForTimeout(200);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(
      page.locator(".session").filter({ hasText: "Session Alpha" }),
    ).toBeVisible({ timeout: 15_000 });
    await page
      .locator(".session")
      .filter({ hasText: "Session Alpha" })
      .locator("button.fill")
      .click();
    await expect(sidebar).toBeVisible({ timeout: 10_000 });
    const afterReloadBox = await sidebar.boundingBox();
    expect(afterReloadBox).not.toBeNull();
    expect(Math.abs(afterReloadBox!.width - afterDragBox!.width)).toBeLessThan(8);

    // 4. Draft + reference attachment stability across split -> full -> floating composer -> Escape -> split -> hidden.
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });
    const draftBase = "Shared draft text ";
    await composer.fill(draftBase);

    // Add a diff-line reference chip to the composer.
    await page
      .locator('.diff-line.add [data-diff-comment-btn]')
      .first()
      .click({ force: true });
    const commentForm = page.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Check this hunk");
    await commentForm.locator("textarea").press("Enter");
    await expect(composer.locator(".chip")).toHaveCount(1);

    // Switch to full mode via zoom button.
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await expect(page.locator("[data-floating-composer-toggle]")).toBeVisible();

    // Summon floating composer via Cmd+L shortcut.
    await page.keyboard.press("Meta+KeyL");
    const floatingMain = page.locator('[data-floating-composer="true"]');
    await expect(floatingMain).toBeVisible();
    const floatingComposer = floatingMain.locator("[data-composer]");
    await expect(floatingComposer).toBeFocused();
    await expect(floatingComposer).toContainText(draftBase.trim());
    await expect(floatingComposer.locator(".chip")).toHaveCount(1);

    // Edit the exact same draft in the floating composer.
    await page.keyboard.type(" + edited in full mode");
    await expect(floatingComposer).toContainText("edited in full mode");

    if (evidenceDir && browserName === "webkit") {
      await page.screenshot({ path: join(evidenceDir, "b2-full-normal.png") });
    }

    // First Escape dismisses the floating composer without clearing draft or reference.
    await page.keyboard.press("Escape");
    await expect(floatingMain).toHaveCount(0);
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await expect(page.locator("[data-floating-composer-toggle]")).toBeVisible();

    // Second Escape restores split without losing draft or reference.
    await page.keyboard.press("Escape");
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");
    await expect(composer).toContainText(draftBase.trim());
    await expect(composer).toContainText("edited in full mode");
    await expect(composer.locator(".chip")).toHaveCount(1);

    // Hide right sidebar and verify draft, reference, and recipient are intact.
    await page.keyboard.press("Meta+Shift+KeyB");
    await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
    await expect(page.locator(".session.chosen")).toContainText("Session Alpha");
    await expect(composer).toContainText(draftBase.trim());
    await expect(composer).toContainText("edited in full mode");
    await expect(composer.locator(".chip")).toHaveCount(1);

    // 5. Narrow viewport (760x520): defaults to hidden or full with no clipped launchers/tabs.
    await page.setViewportSize({ width: 760, height: 520 });
    await page.waitForTimeout(150);
    await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
    const launchersBar = page.locator(".wb-actions");
    await expect(launchersBar).toBeVisible();
    const narrowOverflow = await launchersBar.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(narrowOverflow.scrollWidth).toBeLessThanOrEqual(
      narrowOverflow.clientWidth + 1,
    );

    // Opening right sidebar on narrow viewport goes straight to full.
    await page.locator("[data-toggle-drawer]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "full");
    await expect(sidebar).toBeVisible();
    await expect(page.locator("[data-floating-composer-toggle]")).toBeVisible();
    const narrowSidebarBox = await sidebar.boundingBox();
    const narrowWbBox = await wb.boundingBox();
    expect(narrowSidebarBox).not.toBeNull();
    expect(narrowWbBox).not.toBeNull();
    expect(Math.abs(narrowSidebarBox!.width - narrowWbBox!.width)).toBeLessThan(4);

    if (evidenceDir && browserName === "webkit") {
      await page.screenshot({ path: join(evidenceDir, "b2-full-narrow.png") });
    }

    // Toggling again on narrow viewport returns cleanly to hidden.
    await page.locator("[data-toggle-drawer]").click();
    await expect(wb).toHaveAttribute("data-workbench-layout", "hidden");
    await expect(composer).toContainText("edited in full mode");
    await expect(composer.locator(".chip")).toHaveCount(1);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simAlpha);
    await rm(runtimeDir, { recursive: true, force: true });
    if (repo) {
      await repo.cleanup();
    }
  }
});

test("B2 split resize over HTML artifact iframe follows pointer and does not stick dragging state", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-b2-iframe-resize-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let simAlpha: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    simAlpha = await startFixture(
      dataDir,
      repo.repoDir,
      "0b2iframe-alpha",
      "Session Iframe Resize",
    );
    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    const alphaRow = page
      .locator(".session")
      .filter({ hasText: "Session Iframe Resize" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText(
      "Session Iframe Resize",
    );

    const composer = page.locator('[data-pane="chat"] [data-composer]');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill("Generate architecture artifact");
    await page.getByTitle("Send", { exact: true }).click();
    await expect(page.locator(".duration").first()).toContainText("Worked for", {
      timeout: 15_000,
    });

    // Open architecture.html artifact in split mode via Overview.
    await page.locator("[data-overview-trigger]").click();
    await page.getByText("Other scratch files (1)").click();
    const artifactItem = page
      .locator('[data-overview-popover] [data-overview-item^="artifact:"]')
      .filter({ hasText: "architecture.html" })
      .first();
    await expect(artifactItem).toBeVisible({ timeout: 10_000 });
    await artifactItem.click();

    const wb = page.locator("[data-workbench]");
    await expect(wb).toHaveAttribute("data-workbench-layout", "split");
    const sidebar = page.locator("[data-right-sidebar]");
    await expect(sidebar).toBeVisible();
    const iframe = sidebar.locator("iframe");
    await expect(iframe).toBeVisible({ timeout: 10_000 });

    const beforeBox = await sidebar.boundingBox();
    const resizer = page.locator("[data-workbench-resizer]");
    await expect(resizer).toBeVisible();
    const resBox = await resizer.boundingBox();
    const iframeBox = await iframe.boundingBox();
    expect(beforeBox).not.toBeNull();
    expect(resBox).not.toBeNull();
    expect(iframeBox).not.toBeNull();

    // Press resizer, drag 150px right directly over the HTML artifact iframe, and release over the iframe.
    const startX = resBox!.x + resBox!.width / 2;
    const dragY = Math.max(resBox!.y + 120, iframeBox!.y + 80);
    const releaseX = startX + 150;
    expect(releaseX).toBeGreaterThan(iframeBox!.x);
    expect(releaseX).toBeLessThan(iframeBox!.x + iframeBox!.width);

    await page.mouse.move(startX, dragY);
    await page.mouse.down();
    await expect(resizer).toHaveClass(/dragging/);
    await page.mouse.move(releaseX, dragY, { steps: 8 });
    await page.mouse.up();

    // Width followed the pointer rightwards (narrowing the right sidebar) and .dragging cleared.
    const afterDragBox = await sidebar.boundingBox();
    expect(afterDragBox).not.toBeNull();
    expect(afterDragBox!.width).toBeLessThan(beforeBox!.width - 100);
    await expect(resizer).not.toHaveClass(/dragging/);
    await expect(wb).not.toHaveClass(/resizing/);

    // Moving mouse back over chat with no button pressed must not resize the sidebar further.
    await page.mouse.move(startX - 180, dragY, { steps: 6 });
    const afterHoverBox = await sidebar.boundingBox();
    expect(afterHoverBox).not.toBeNull();
    expect(Math.abs(afterHoverBox!.width - afterDragBox!.width)).toBeLessThanOrEqual(
      1,
    );

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simAlpha);
    await rm(runtimeDir, { recursive: true, force: true });
    if (repo) {
      await repo.cleanup();
    }
  }
});

test("B3 preview tab replacement, italic styling, double-click & comment-start pinning, and LIFO reopen closed tabs (Cmd+Shift+T) across reload", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-b3-preview-reopen-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let simAlpha: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    simAlpha = await startFixture(
      dataDir,
      repo.repoDir,
      "0b3aaa-alpha",
      "Session B3",
    );
    simAlpha.stdin?.write(
      JSON.stringify({
        cmd: "add_job",
        handle: "job-b3",
        kind: "shell",
        status: "completed",
        stdout: "b3 job output\nline 2\n",
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 150));

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl);

    const alphaRow = page.locator(".session").filter({ hasText: "Session B3" });
    await expect(alphaRow).toBeVisible({ timeout: 15_000 });
    await alphaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText("Session B3");

    const composer = page.locator('[data-pane="chat"] [data-composer]');
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.fill("Run B3 preview and reopen fixture");
    await page.getByTitle("Send", { exact: true }).click();
    await expect(page.locator(".duration").first()).toContainText("Worked for", {
      timeout: 15_000,
    });

    const ensureOverviewOpen = async () => {
      if ((await page.locator("[data-overview-popover]").count()) === 0) {
        await page.locator("[data-overview-trigger]").click();
      }
      await expect(page.locator("[data-overview-popover]")).toBeVisible();
    };
    const openOverviewJob = async () => {
      await ensureOverviewOpen();
      const item = page.locator('[data-overview-popover] [data-overview-item^="job:"]').first();
      if (!(await item.isVisible())) await page.getByText("Finished (1)").click();
      await expect(item).toBeVisible({ timeout: 10_000 });
      const id = (await item.getAttribute("data-overview-item"))!;
      await item.click();
      return id;
    };
    const openOverviewArtifact = async () => {
      await ensureOverviewOpen();
      const item = page
        .locator('[data-overview-popover] [data-overview-item^="artifact:attached:"]')
        .first();
      if (!(await item.isVisible())) await page.getByText("Other scratch files (1)").click();
      await expect(item).toBeVisible({ timeout: 10_000 });
      const id = (await item.getAttribute("data-overview-item"))!.replace(
        "artifact:attached:",
        "file:",
      );
      await item.click();
      return id;
    };

    // 1. Single-click opens an italicized preview tab (data-preview="true").
    const jobId = await openOverviewJob();
    const jobTab = page.locator(`[data-tab-id="${jobId}"]`);
    await expect(jobTab).toHaveClass(/active/);
    await expect(jobTab).toHaveAttribute("data-preview", "true");
    expect(
      await jobTab
        .locator(".rs-tab-btn > span")
        .evaluate((el) => getComputedStyle(el).fontStyle),
    ).toBe("italic");
    await expect(page.locator(".rs-tab")).toHaveCount(1);

    // 2. Opening a different item from Overview replaces the single preview tab in place.
    const artifactId = await openOverviewArtifact();
    const artifactTab = page.locator(`[data-tab-id="${artifactId}"]`);
    await expect(artifactTab).toHaveClass(/active/);
    await expect(artifactTab).toHaveAttribute("data-preview", "true");
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(jobTab).toHaveCount(0);

    // 3. Double-clicking a preview tab in .rs-tabs pins it (non-italic, no data-preview).
    await artifactTab.locator(".rs-tab-btn").dblclick();
    await expect(artifactTab).not.toHaveAttribute("data-preview", "true");
    expect(
      await artifactTab
        .locator(".rs-tab-btn > span")
        .evaluate((el) => getComputedStyle(el).fontStyle),
    ).toBe("normal");

    // 4. Opening another item keeps the pinned tab and opens a new preview tab.
    await openOverviewJob();
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await expect(artifactTab).not.toHaveAttribute("data-preview", "true");
    await expect(jobTab).toHaveClass(/active/);
    await expect(jobTab).toHaveAttribute("data-preview", "true");

    // Opening Diff via Overview replaces the preview tab (job) without replacing the pinned tab (artifact).
    await ensureOverviewOpen();
    await page.locator("[data-overview-open-diff]").click();
    const diffTab = page.locator('[data-tab-id="jj"]');
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await expect(artifactTab).toBeVisible();
    await expect(jobTab).toHaveCount(0);
    await expect(diffTab).toHaveClass(/active/);
    await expect(diffTab).toHaveAttribute("data-preview", "true");

    // Clicking an already-open tab's overview item activates it without creating duplicates.
    await openOverviewArtifact();
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await expect(artifactTab).toHaveClass(/active/);
    await ensureOverviewOpen();
    await page.locator("[data-overview-open-diff]").click();
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await expect(diffTab).toHaveClass(/active/);
    await expect(diffTab).toHaveAttribute("data-preview", "true");

    // Clear the session-evidence path filter so the fixture repo's working-copy diff lines are visible.
    const clearFilter = page.locator('[data-pane="jj"] [data-diff-clear-filter]');
    await expect(clearFilter).toBeVisible({ timeout: 10_000 });
    await clearFilter.click();
    await expect(diffTab).toHaveAttribute("data-preview", "true");

    // 5. Starting a diff-line comment automatically pins the preview tab!
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });
    await page
      .locator('.diff-line.add [data-diff-comment-btn]')
      .first()
      .click({ force: true });
    await expect(page.locator("[data-diff-comment-form]")).toBeVisible();
    await expect(diffTab).not.toHaveAttribute("data-preview", "true");
    expect(
      await diffTab
        .locator(".rs-tab-btn > span")
        .evaluate((el) => getComputedStyle(el).fontStyle),
    ).toBe("normal");
    // Dismiss comment form via Escape.
    await page.locator("[data-diff-comment-form] textarea").press("Escape");
    await expect(page.locator("[data-diff-comment-form]")).toHaveCount(0);

    // 6. Opening and pinning the job tab gives 3 pinned tabs.
    await openOverviewJob();
    await jobTab.locator(".rs-tab-btn").dblclick();
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await expect(jobTab).toHaveClass(/active/);
    await expect(jobTab).not.toHaveAttribute("data-preview", "true");

    // Verify nextPane / prevPane cycles cleanly across all 3 tabs.
    await page.keyboard.press("Control+Shift+Tab");
    await expect(diffTab).toHaveClass(/active/);
    await page.keyboard.press("Control+Tab");
    await expect(jobTab).toHaveClass(/active/);

    // 7. Close 3 tabs in known order: artifact -> diff -> job.
    await artifactTab.hover();
    await page.locator(`[data-tab-close="${artifactId}"]`).click();
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await diffTab.hover();
    await page.locator('[data-tab-close="jj"]').click();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await page.locator(`[data-tab-close="${jobId}"]`).click();
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

    // 8. Clear localStorage and reload to prove closed_tabs persisted in pt-core!
    await page.waitForTimeout(250);
    await page.evaluate(() => localStorage.clear());
    await page.reload();

    const afterReloadRow = page.locator(".session").filter({ hasText: "Session B3" });
    await expect(afterReloadRow).toBeVisible({ timeout: 15_000 });
    await afterReloadRow.locator("button.fill").click();
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

    // 9. Reopen all 3 closed tabs in LIFO order via Cmd+Shift+T: job -> diff -> artifact.
    await page.keyboard.press("Meta+Shift+KeyT");
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(page.locator(`[data-tab-id="${jobId}"]`)).toHaveClass(/active/);

    await page.keyboard.press("Meta+Shift+KeyT");
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);

    await page.keyboard.press("Meta+Shift+KeyT");
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await expect(page.locator(`[data-tab-id="${artifactId}"]`)).toHaveClass(/active/);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(simAlpha);
    await rm(runtimeDir, { recursive: true, force: true });
    if (repo) {
      await repo.cleanup();
    }
  }
});

test("H3 regression: dirty preview guard, reopenClosedTab index fidelity & preview filtering, and narrow splitWidth clamping", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST to pt-headless-host binary");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h3-workbench-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let repo: FixtureRepo | undefined;
  let host: ChildProcess | undefined;

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);
    await writeFile(join(repo.repoDir, "src/h3-a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(repo.repoDir, "src/h3-b.ts"), "export const b = 2;\n", "utf8");
    await writeFile(join(repo.repoDir, "src/h3-c.ts"), "export const c = 3;\n", "utf8");
    await writeFile(join(repo.repoDir, "src/h3-preview.ts"), "export const p = 4;\n", "utf8");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.setViewportSize({ width: 1400, height: 860 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // 1. Dirty preview tab must not be clobbered when opening another preview file.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "src/h3-a.ts" } }),
      );
    });
    const tabA = page.locator('[data-tab-id="fs:src/h3-a.ts"]');
    await expect(tabA).toHaveAttribute("data-preview", "true");
    const viewerA = page.locator('[data-file-viewer][data-file-path="src/h3-a.ts"]');
    await expect(viewerA.locator(".cm-content")).toBeVisible();
    await viewerA.locator(".cm-line").first().click();
    await page.keyboard.type("// dirty ");
    await expect(tabA).toHaveAttribute("data-dirty", "true");

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "src/h3-b.ts" } }),
      );
    });
    const tabB = page.locator('[data-tab-id="fs:src/h3-b.ts"]');
    await expect(tabA).toBeVisible();
    await expect(tabA).not.toHaveAttribute("data-preview", "true");
    await expect(tabB).toBeVisible();
    await expect(tabB).toHaveAttribute("data-preview", "true");
    await expect(page.locator('.rs-tab[data-preview="true"]')).toHaveCount(1);

    // Verify h3-a.ts flushed on switch, then pin a, b, c in known order [a, b, c].
    await tabA.click();
    await expect(viewerA).toBeVisible();
    await expect(tabA).not.toHaveAttribute("data-dirty", "true");
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "src/h3-a.ts", pin: true } }),
      );
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "src/h3-b.ts", pin: true } }),
      );
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "src/h3-c.ts", pin: true } }),
      );
    });
    await expect(page.locator(".rs-tab")).toHaveCount(3);

    // 2. Open unmodified preview tab, close it, then close middle pinned tab (b at index 1).
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: "src/h3-preview.ts" } }),
      );
    });
    const tabPreview = page.locator('[data-tab-id="fs:src/h3-preview.ts"]');
    await expect(tabPreview).toHaveAttribute("data-preview", "true");
    await expect(page.locator(".rs-tab")).toHaveCount(4);

    await page.locator('[data-tab-close="fs:src/h3-preview.ts"]').click();
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await tabB.hover();
    await page.locator('[data-tab-close="fs:src/h3-b.ts"]').click();
    await expect(page.locator(".rs-tab")).toHaveCount(2);

    // Cmd+Shift+T restores pinned tab b at its original index 1 ([a, b, c]), skipping preview.
    await page.keyboard.press("Meta+Shift+KeyT");
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    const restoredOrder = await page
      .locator(".rs-tab")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-tab-id")));
    expect(restoredOrder).toEqual([
      "fs:src/h3-a.ts",
      "fs:src/h3-b.ts",
      "fs:src/h3-c.ts",
    ]);

    // Another Cmd+Shift+T restores the closed preview tab as well.
    await page.keyboard.press("Meta+Shift+KeyT");
    await expect(page.locator(".rs-tab")).toHaveCount(4);
    await expect(tabPreview).toHaveCount(1);

    // 3. Narrow-but-not-collapsed resize clamps rendered splitWidth without horizontal overflow.
    const resizer = page.locator("[data-workbench-resizer]");
    const resizerBox = await resizer.boundingBox();
    expect(resizerBox).toBeTruthy();
    await page.mouse.move(
      resizerBox!.x + resizerBox!.width / 2,
      resizerBox!.y + resizerBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(resizerBox!.x - 320, resizerBox!.y + resizerBox!.height / 2, {
      steps: 8,
    });
    await page.mouse.up();

    const wideSidebarWidth = await page
      .locator("[data-right-sidebar]")
      .evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(wideSidebarWidth).toBeGreaterThan(600);

    // Resize to 960px (narrow-but-not-collapsed: > 900px, still split layout).
    await page.setViewportSize({ width: 960, height: 860 });
    await expect(page.locator("[data-workbench]")).toHaveAttribute(
      "data-workbench-layout",
      "split",
    );
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const wb = document.querySelector<HTMLElement>("[data-workbench]");
          const rs = document.querySelector<HTMLElement>("[data-right-sidebar]");
          const main = document.querySelector<HTMLElement>(".workbench-main");
          if (!wb || !rs || !main) return null;
          return {
            overflow: wb.scrollWidth - wb.clientWidth,
            rsWidth: Math.round(rs.getBoundingClientRect().width),
            mainWidth: Math.round(main.getBoundingClientRect().width),
          };
        }),
      )
      .toEqual(
        expect.objectContaining({
          overflow: 0,
        }),
      );
    const narrowMetrics = await page.evaluate(() => {
      const rs = document.querySelector<HTMLElement>("[data-right-sidebar]")!;
      const main = document.querySelector<HTMLElement>(".workbench-main")!;
      return {
        rsWidth: Math.round(rs.getBoundingClientRect().width),
        mainWidth: Math.round(main.getBoundingClientRect().width),
      };
    });
    expect(narrowMetrics.rsWidth).toBeLessThan(wideSidebarWidth);
    expect(narrowMetrics.mainWidth).toBeGreaterThanOrEqual(240);

    // Widening back restores the preferred wide splitWidth.
    await page.setViewportSize({ width: 1400, height: 860 });
    await expect
      .poll(async () =>
        page
          .locator("[data-right-sidebar]")
          .evaluate((el) => Math.round(el.getBoundingClientRect().width)),
      )
      .toBeGreaterThan(600);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
