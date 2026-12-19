import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PT_NO_BROWSER_OPEN: "1" },
    },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test("E4: transcript HTML artifact opens isolated sandbox iframe, supports interaction, refresh, View source, pointing, and strict isolation", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-e4-artifacts-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const evidenceDir = process.env.PT_E4_EVIDENCE_DIR;
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
  }

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0e4art-artifacts",
        "--title",
        "E4 HTML Artifacts",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info).toBeTruthy();

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "E4 HTML Artifacts", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Turn 1 consumes the default fixture turn; Turn 2 runs our scripted prose mentioning artifact.html
    await composer.click();
    await composer.fill("Run initial turn");
    await composer.press("Enter");
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({
      timeout: 20_000,
    });

    // Enqueue Turn 2 prose mentioning artifact.html
    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: "Built the interactive preview in `artifact.html` for review.",
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Show the interactive HTML artifact");
    await composer.press("Enter");

    const htmlLink = page.locator('[data-file-link="artifact.html"]').first();
    await expect(htmlLink).toBeVisible({ timeout: 20_000 });

    // Preserve an unsent draft across artifact inspection
    const draftText = "Follow-up notes on artifact";
    await composer.click();
    await composer.fill(draftText);
    await expect(composer).toContainText(draftText);

    // 1. Click `.html` link in transcript -> opens isolated right-sidebar Artifact tab
    await htmlLink.click();
    const artifactTab = page.locator('[data-tab-id="fs:artifact.html"]');
    await expect(artifactTab).toBeVisible({ timeout: 15_000 });
    await expect(artifactTab).toHaveAttribute("data-tab-kind", "artifact");

    const iframeEl = page.locator("iframe[data-artifact-frame]");
    await expect(iframeEl).toBeVisible({ timeout: 15_000 });
    await expect(iframeEl).toHaveAttribute("sandbox", "allow-scripts");
    await expect(iframeEl).toHaveAttribute("referrerpolicy", "no-referrer");
    const sandboxSrc = await iframeEl.getAttribute("src");
    expect(sandboxSrc).toBeTruthy();
    const appOrigin = new URL(page.url()).origin;
    const sandboxOrigin = new URL(sandboxSrc!).origin;
    expect(sandboxOrigin).not.toBe(appOrigin);
    expect(sandboxSrc).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/sandbox\/[^/]+\/index\.html$/);

    // 2. Click interactive button inside the isolated iframe -> DOM state updates
    const frame = page.frameLocator("iframe[data-artifact-frame]");
    await expect(frame.locator("h1")).toHaveText("Fixture Interactive Artifact", {
      timeout: 15_000,
    });
    await expect(frame.locator("#status")).toHaveText("Count: 0");
    await frame.locator("#action-btn").click();
    await expect(frame.locator("#status")).toHaveText("Count: 1");

    // 3. Edit artifact.html on disk + add inline isolation probe -> click Refresh -> updated HTML renders
    const updatedHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Updated Artifact</title></head>
<body>
  <main>
    <h1 id="headline">Updated Interactive Artifact v2</h1>
    <button id="action-btn" type="button">Increment counter</button>
    <p id="status" data-count="0">Count: 0</p>
    <p id="isolation-result">pending</p>
  </main>
  <script>
    let count = 0;
    const status = document.getElementById("status");
    document.getElementById("action-btn").addEventListener("click", () => {
      count += 1;
      status.dataset.count = String(count);
      status.textContent = "Count: " + count;
    });
    const tauriType = typeof window.__TAURI_INTERNALS__;
    let parentResult = "leaked";
    try {
      void window.parent.document.title;
    } catch (err) {
      parentResult = (err && err.name) ? err.name : String(err);
    }
    document.getElementById("isolation-result").textContent =
      "tauri=" + tauriType + ";parent=" + parentResult;
  </script>
</body></html>
`;
    await writeFile(repo.files.artifactHtml, updatedHtml);

    await page.locator("[data-artifact-refresh]").click();
    await expect(frame.locator("#headline")).toHaveText("Updated Interactive Artifact v2", {
      timeout: 15_000,
    });

    // 6. Strict Isolation Proof: in-iframe script sees undefined __TAURI_INTERNALS__ and SecurityError on parent.document
    await expect(frame.locator("#isolation-result")).toHaveText(
      "tauri=undefined;parent=SecurityError",
      { timeout: 10_000 },
    );

    // 4. Toggle "View source" -> CM6 source viewer opens for artifact.html, then toggle back to "Preview artifact"
    await page.locator("[data-artifact-view-source]").click();
    await expect(page.locator('[data-file-viewer][data-file-path="artifact.html"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator(".cm-editor")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".cm-content")).toContainText("Updated Interactive Artifact v2");

    await page.locator("[data-artifact-preview]").click();
    await expect(iframeEl).toBeVisible({ timeout: 15_000 });
    await expect(frame.locator("#headline")).toHaveText("Updated Interactive Artifact v2", {
      timeout: 15_000,
    });

    // 5. Point at an element inside the artifact iframe and attach paired comment reference to composer draft
    await page.evaluate(() => window.dispatchEvent(new Event("pt-point")));
    await expect(page.locator("body")).toHaveClass(/\bpointing\b/);
    await frame.locator("#headline").click();

    const commentBox = page.getByLabel("Reference comment");
    await expect(commentBox).toBeVisible({ timeout: 10_000 });
    await commentBox.fill("Tighten this artifact heading");
    await page.getByRole("button", { name: "Add to draft" }).click();

    const refChip = composer.locator(".chip").first();
    await expect(refChip).toBeVisible({ timeout: 10_000 });
    await expect(refChip).toContainText("artifact.html");
    await expect(refChip).toContainText("Tighten this artifact heading");
    await expect(composer).toContainText(draftText);

    // 7. Capture optional Gate V evidence screenshots (normal 1340x870 and narrow 760x520)
    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, "e4-normal.png") });
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(iframeEl).toBeVisible();
      await page.screenshot({ path: join(evidenceDir, "e4-narrow.png") });
    }

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});
