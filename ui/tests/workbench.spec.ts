import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;
const evidenceDir = process.env.PT_B1_EVIDENCE_DIR;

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

    // 2. Open job, artifact, and JJ diff tabs in the right sidebar.
    const jobLauncher = page.locator('[data-open-pane^="job:"]').first();
    const artifactLauncher = page.locator('[data-open-pane^="file:"]').first();
    const diffLauncher = page.locator('[data-open-pane="jj"]');
    await expect(jobLauncher).toBeVisible({ timeout: 10_000 });
    await expect(artifactLauncher).toBeVisible({ timeout: 10_000 });
    await expect(diffLauncher).toBeVisible();

    const jobId = await jobLauncher.getAttribute("data-open-pane");
    const artifactId = await artifactLauncher.getAttribute("data-open-pane");
    expect(jobId).toBeTruthy();
    expect(artifactId).toBeTruthy();

    await jobLauncher.click();
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();
    await expect(page.locator(`[data-tab-id="${jobId}"]`)).toHaveClass(/active/);

    await artifactLauncher.click();
    await expect(page.locator(`[data-tab-id="${artifactId}"]`)).toHaveClass(
      /active/,
    );
    await expect(page.locator('[data-right-sidebar] iframe')).toBeVisible({
      timeout: 10_000,
    });

    await diffLauncher.click();
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    await expect(page.locator(".rs-tab")).toHaveCount(3);
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });

    // Verify nextPane / prevPane keyboard tab navigation works.
    await page.keyboard.press("Meta+Alt+ArrowLeft");
    await expect(page.locator(`[data-tab-id="${artifactId}"]`)).toHaveClass(
      /active/,
    );
    await page.keyboard.press("Meta+Alt+ArrowRight");
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    await expect(page.locator('[data-pane="jj"] .diff-line').first()).toBeVisible({
      timeout: 10_000,
    });

    // Scroll the JJ diff pane down so we can verify scroll persistence.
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
    const topbarToggle = page.locator(".topbar [data-toggle-drawer]");
    await expect(topbarToggle).toHaveAttribute(
      "aria-label",
      "Collapse right sidebar",
    );
    await expect(topbarToggle).toHaveAttribute("title", "Collapse right sidebar");

    // Verify every pane launcher is unclipped and reachable at both normal (1340x870) and narrow (760x520).
    async function assertLaunchersUnclipped() {
      const launchersBar = page.locator(".workbench-launchers");
      await expect(launchersBar).toBeVisible();
      const overflow = await launchersBar.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

      const barRect = await page.locator(".workbench-bar").boundingBox();
      expect(barRect).not.toBeNull();
      const buttons = launchersBar.locator(".wb-launcher");
      const count = await buttons.count();
      expect(count).toBeGreaterThanOrEqual(3);
      for (let i = 0; i < count; i++) {
        const btn = buttons.nth(i);
        await expect(btn).toBeVisible();
        const box = await btn.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(barRect!.x - 1);
        expect(box!.x + box!.width).toBeLessThanOrEqual(
          barRect!.x + barRect!.width + 1,
        );
      }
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
    await assertLaunchersUnclipped();
    await assertActiveTabVisible("jj");
    // Verify launchers remain clickable by mouse at narrow width without horizontal scrolling
    // and that the active right-sidebar tab stays scrolled into view inside .rs-tabs.
    await jobLauncher.click();
    await assertActiveTabVisible(jobId!);
    await artifactLauncher.click();
    await assertActiveTabVisible(artifactId!);
    await diffLauncher.click();
    await assertActiveTabVisible("jj");
    if (evidenceDir && browserName === "webkit") {
      await page.screenshot({ path: join(evidenceDir, "b1-narrow.png") });
    }

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.waitForTimeout(150);

    // 3. Switch to Session Beta: open only artifact tab and type an independent draft.
    await betaRow.locator("button.fill").click();
    await expect(page.locator(".session.chosen")).toContainText("Session Beta");
    await expect(page.locator("[data-right-sidebar]")).toHaveCount(0);

    const betaComposer = page.locator('[data-pane="chat"] [data-composer]');
    const betaDraft = "Beta unsent draft — independent";
    await betaComposer.fill(betaDraft);
    await expect(betaComposer).toContainText(betaDraft);

    const betaArtifactLauncher = page
      .locator('[data-open-pane^="file:"]')
      .first();
    await expect(betaArtifactLauncher).toBeVisible({ timeout: 10_000 });
    const betaArtifactId = await betaArtifactLauncher.getAttribute("data-open-pane");
    await betaArtifactLauncher.click();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(page.locator(`[data-tab-id="${betaArtifactId}"]`)).toHaveClass(
      /active/,
    );
    await expect(betaComposer).toContainText(betaDraft);

    // 4. Switch back to Session Alpha: restore its 3 tabs, active JJ diff, scrollTop, and draft.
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
    await expect(topbarToggle).toHaveAttribute("title", "Expand right sidebar");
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
