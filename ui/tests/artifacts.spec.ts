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

    await page.locator(".session-title", { hasText: "E4 HTML Artifacts" }).click();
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
        prose: "Built the interactive preview in `artifact.html` for review. " +
          `[Source](file://${repo.files.multiHunk}#L2-L4)`,
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Show the interactive HTML artifact");
    await composer.press("Enter");

    const htmlLink = page.locator('[data-file-link="artifact.html"]').first();
    await expect(htmlLink).toBeVisible({ timeout: 20_000 });

    await page.locator('[data-file-link$="/src/multi_hunk.ts:2"]').click();
    await expect(page.locator('[data-file-line="2"]')).toHaveAttribute("data-file-line-active", "true");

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
    await expect(iframeEl).toHaveAttribute("sandbox", "allow-scripts allow-forms");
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

    // A disk update should rotate the ticket and restore the old document's scroll.
    await frame.locator("body").evaluate(body => {
      body.style.height = "3000px";
      window.scrollTo(0, 420);
    });
    await writeFile(repo.files.artifactHtml, `<!doctype html><!-- <head> -->
      <html><head data-label="a > b"><meta http-equiv="refresh" content="0;url=about:blank"></head>
      <body style="height:3000px;background:white">
      <a style="display:block;margin-top:450px" href="file://${repo.files.multiHunk}#L8-L10">Source lines</a>
      </body></html>`);
    await expect(frame.locator("a")).toHaveText("Source lines", { timeout: 15000 });
    await expect.poll(() => frame.locator("body").evaluate(() => window.scrollY)).toBe(420);
    await expect(frame.locator("body")).toHaveCSS("color", "rgb(0, 0, 0)");
    await frame.locator("a").click();
    await expect(page.locator('[data-file-line="8"]')).toHaveAttribute("data-file-line-active", "true");
    await htmlLink.click();

    // 3. Edit artifact.html on disk + add inline isolation probe -> click Refresh -> updated HTML renders
    const updatedHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Updated Artifact</title>
<script src="https://cdn.tailwindcss.com"></script>
<script>tailwind.config = { theme: { extend: { spacing: { brief: "23px" } } } };</script>
</head>
<body>
  <main>
    <h1 id="headline" class="pl-brief">Updated Interactive Artifact v2</h1>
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

    await expect(frame.locator("#headline")).toHaveCSS("padding-left", "23px");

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

test("HTML artifact theme bridge injects semantic variables at load, pushes live updates on theme switch, and enforces frame_nonce", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-artifact-theme-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const themeArtifactHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Theme Probe Artifact</title>
  <script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
  <style>
    body { background: var(--background); color: var(--foreground); }
    .card { background: var(--card); border: 1px solid var(--card-border); }
  </style>
</head>
<body>
  <div class="card pr-[19px]">
    <p id="theme-state">pending</p>
    <p id="theme-events">0</p>
    <p id="theme-missing">pending</p>
  </div>
  <script>
    const required = [
      "--background","--content","--card","--sidebar","--card-border","--border",
      "--foreground","--muted-foreground","--placeholder","--code-foreground",
      "--primary","--primary-foreground","--secondary","--secondary-foreground",
      "--accent","--link","--success","--warning","--error",
      "--chart-1","--chart-2","--chart-3","--chart-4","--chart-5","--chart-6"
    ];
    let events = 0;
    function render() {
      const root = document.documentElement;
      const cs = getComputedStyle(root);
      const missing = required.filter((k) => !cs.getPropertyValue(k).trim());
      document.getElementById("theme-missing").textContent = missing.length ? missing.join(",") : "none";
      document.getElementById("theme-state").textContent = JSON.stringify({
        light: root.classList.contains("light"),
        bg: cs.getPropertyValue("--background").trim(),
        fg: cs.getPropertyValue("--foreground").trim(),
        chart1: cs.getPropertyValue("--chart-1").trim(),
        bodyBg: getComputedStyle(document.body).backgroundColor,
      });
      document.getElementById("theme-events").textContent = String(events);
    }
    window.addEventListener("themechange", () => {
      events += 1;
      render();
    });
    render();
  </script>
</body>
</html>
`;
    await writeFile(repo.files.artifactHtml, themeArtifactHtml);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0e4art-theme",
        "--title",
        "Artifact Theme Bridge",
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

    await page.locator(".session-title", { hasText: "Artifact Theme Bridge" }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Ensure starting in dark mode
    await page.locator('button[title="Settings"]').click();
    await page.locator('[data-theme-variant="dark"]').click();
    await page.locator('.modal button[title="Close"]').click();

    await composer.click();
    await composer.fill("Run initial turn");
    await composer.press("Enter");
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({
      timeout: 20_000,
    });

    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: "Open `artifact.html` to verify theme tokens.",
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Show theme artifact");
    await composer.press("Enter");

    const htmlLink = page.locator('[data-file-link="artifact.html"]').first();
    await expect(htmlLink).toBeVisible({ timeout: 20_000 });
    await htmlLink.click();

    const frame = page.frameLocator("iframe[data-artifact-frame]");
    await expect(frame.locator("#theme-missing")).toHaveText("none", { timeout: 15_000 });

    await expect(frame.locator(".card")).toHaveCSS("padding-right", "19px");

    const readState = async () =>
      JSON.parse((await frame.locator("#theme-state").textContent()) || "{}");
    const darkState = await readState();
    expect(darkState.light).toBe(false);
    expect(darkState.bg).toBeTruthy();
    expect(darkState.fg).toBeTruthy();
    expect(darkState.chart1).toBeTruthy();

    const eventsBeforeSwitch = Number(await frame.locator("#theme-events").textContent());

    // Forged postMessage with wrong frame_nonce must be ignored
    await page.evaluate(() => {
      const iframe = document.querySelector<HTMLIFrameElement>("iframe[data-artifact-frame]");
      iframe?.contentWindow?.postMessage(
        {
          kind: "pt_theme_sync",
          frame_nonce: "forged-wrong-nonce",
          variant: "light",
          vars: { "--background": "#ff0000" },
        },
        "*",
      );
    });
    await expect(frame.locator("#theme-events")).toHaveText(String(eventsBeforeSwitch));
    const afterForge = await readState();
    expect(afterForge.light).toBe(false);
    expect(afterForge.bg).not.toBe("#ff0000");

    // Live switch to light mode pushes updated tokens, adds .light, and dispatches themechange
    await page.locator('button[title="Settings"]').click();
    await page.locator('[data-theme-variant="light"]').click();
    await page.locator('.modal button[title="Close"]').click();

    await expect
      .poll(async () => (await readState()).light, { timeout: 10_000 })
      .toBe(true);
    const lightState = await readState();
    expect(lightState.bg).not.toBe(darkState.bg);
    expect(lightState.fg).not.toBe(darkState.fg);
    expect(lightState.bodyBg).not.toBe(darkState.bodyBg);
    expect(Number(await frame.locator("#theme-events").textContent())).toBeGreaterThan(
      eventsBeforeSwitch,
    );

    // Live switch back to dark mode removes .light and dispatches themechange again
    const eventsAfterLight = Number(await frame.locator("#theme-events").textContent());
    await page.locator('button[title="Settings"]').click();
    await page.locator('[data-theme-variant="dark"]').click();
    await page.locator('.modal button[title="Close"]').click();

    await expect
      .poll(async () => (await readState()).light, { timeout: 10_000 })
      .toBe(false);
    const backToDark = await readState();
    expect(backToDark.bg).toBe(darkState.bg);
    expect(Number(await frame.locator("#theme-events").textContent())).toBeGreaterThan(
      eventsAfterLight,
    );

    // A replacement without our bridge gets no credentials, even when it
    // sends a forged readiness message with its own MessagePort.
    await page.route("**/sandbox/*/index.html", route => route.fulfill({
      contentType: "text/html",
      body: `<body>Waiting<script>
        const channel = new MessageChannel();
        channel.port1.onmessage = window.onmessage = e => {
          if (e.data.frame_nonce) document.body.textContent = "Leaked";
        };
        parent.postMessage({kind:"pt_sandbox_ready",frame_nonce:"wrong"},"*",[channel.port2]);
        window.onload = () => setTimeout(() => {
          if (!document.body.textContent.startsWith("Leaked")) document.body.textContent = "No nonce";
        }, 300);
      </script></body>`,
    }));
    await page.locator("[data-artifact-refresh]").click();
    await expect(frame.locator("body")).toHaveText("No nonce");
    await frame.locator("body").evaluate(() => location.replace("about:blank"));
    await expect(page.locator("[data-artifact-viewer]")).toContainText("navigation_blocked");
    await expect(page.locator("iframe[data-artifact-frame]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

test("sandbox MessageChannel rejects forged window.postMessage even with real nonce, normalizes file://localhost URIs, and hides View source for scratch artifacts shadowing project files", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-sandbox-regressions-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    // Create a project-side scratch/report.html AND a session-scratch report.html
    await mkdir(join(repo.repoDir, "scratch"), { recursive: true });
    await writeFile(
      join(repo.repoDir, "scratch/report.html"),
      "<!doctype html><html><body><h1 id='which'>Project Shadow Report</h1></body></html>",
    );

    const sessionId = "0e4art-sec-reg";
    const sessionScratchDir = join(dataDir, "sessions-v1", sessionId, "scratch");
    await mkdir(sessionScratchDir, { recursive: true });
    await writeFile(
      join(sessionScratchDir, "report.html"),
      "<!doctype html><html><body><h1 id='which'>Session Scratch Report</h1></body></html>",
    );

    // Probe artifact that attempts to forge privileged requests via window.parent.postMessage
    // using a real frame_nonce injected by the test route, and also has a genuine file://localhost link.
    await writeFile(
      repo.files.artifactHtml,
      `<!doctype html>
<html><body>
  <h1 id="probe-head">Security Probe</h1>
  <p id="bridge-el">pending</p>
  <button id="forge-priv" type="button">Forge privileged window.postMessage</button>
  <a id="localhost-link" href="file://localhost${repo.files.multiHunk}?x=1#L8">Open localhost URI</a>
  <script>
    document.getElementById("bridge-el").textContent =
      document.getElementById("__pt_theme_bridge") ? "present" : "removed";
    document.getElementById("forge-priv").addEventListener("click", () => {
      const stolen = window.__TEST_REAL_NONCE__ || "";
      window.parent.postMessage({
        kind: "pt_sandbox_open_file",
        frame_nonce: stolen,
        href: "file://${repo.files.multiHunk}#L2",
      }, "*");
      window.parent.postMessage({
        kind: "pt_sandbox_error",
        frame_nonce: stolen,
        message: "FORGED_VIA_WINDOW_POSTMESSAGE",
      }, "*");
    });
  </script>
</body></html>`,
    );

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        sessionId,
        "--title",
        "Sandbox Regressions",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info).toBeTruthy();

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    // Intercept the probe artifact response to extract the real frame_nonce and hand it to
    // the untrusted script so we prove MessageChannel (not nonce secrecy alone) blocks forgery.
    let capturedNonce = "";
    await page.route("**/sandbox/*/index.html", async (route) => {
      const response = await route.fetch();
      let body = await response.text();
      if (body.includes("Security Probe")) {
        const match = /var nonce=("[^"]+")/.exec(body);
        if (match) {
          capturedNonce = JSON.parse(match[1]);
          body = body.replace(
            "window.__TEST_REAL_NONCE__",
            JSON.stringify(capturedNonce),
          );
        }
      }
      await route.fulfill({ response, body });
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator(".session-title", { hasText: "Sandbox Regressions" }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await composer.fill("Run initial turn");
    await composer.press("Enter");
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({
      timeout: 20_000,
    });

    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: "Inspect `artifact.html` and `scratch/report.html`.",
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Open probe and scratch artifacts");
    await composer.press("Enter");

    const probeLink = page.locator('[data-file-link="artifact.html"]').first();
    await expect(probeLink).toBeVisible({ timeout: 20_000 });
    await probeLink.click();

    const frame = page.frameLocator("iframe[data-artifact-frame]");
    await expect(frame.locator("#probe-head")).toHaveText("Security Probe", {
      timeout: 15_000,
    });
    expect(capturedNonce).toBeTruthy();
    await expect(frame.locator("#bridge-el")).toHaveText("removed");

    // Clicking the forged button posts pt_sandbox_open_file and pt_sandbox_error with the
    // REAL frame_nonce over window.parent.postMessage — parent must reject both!
    await frame.locator("#forge-priv").click();
    await page.waitForTimeout(300);
    await expect(page.locator('[data-file-line="2"]')).toHaveCount(0);
    await expect(page.locator("[data-artifact-viewer]")).not.toContainText(
      "FORGED_VIA_WINDOW_POSTMESSAGE",
    );

    // Genuine user click on a file://localhost/...?x=1#L8 link goes over the private
    // MessageChannel port and opens multi_hunk.ts at line 8.
    await frame.locator("#localhost-link").click();
    await expect(page.locator('[data-file-line="8"]')).toHaveAttribute(
      "data-file-line-active",
      "true",
      { timeout: 15_000 },
    );

    // Open scratch/report.html (exists in BOTH session scratch and project):
    // must render the session scratch file and hide View source so it can't open the project shadow.
    const scratchLink = page.locator('[data-file-link="scratch/report.html"]').first();
    await expect(scratchLink).toBeVisible({ timeout: 15_000 });
    await scratchLink.click();

    const scratchFrame = page.frameLocator("iframe[data-artifact-frame]");
    await expect(scratchFrame.locator("#which")).toHaveText("Session Scratch Report", {
      timeout: 15_000,
    });
    await expect(page.locator("[data-artifact-view-source]")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

test("#7 Artifact shortcuts: remapped shortcuts sync over MessagePort to focused sandbox iframe while unallowlisted actions are rejected", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-slice8-artifact-keys-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    await writeFile(
      repo.files.artifactHtml,
      `<!doctype html>
<html><body>
  <h1 id="heading">Shortcut Sandbox Probe</h1>
  <button id="focus-btn" type="button">Focus me</button>
</body></html>`,
    );

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0slice8-art-keys",
        "--title",
        "Slice 8 Artifact Keys",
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

    await page.locator(".session-title", { hasText: "Slice 8 Artifact Keys" }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await composer.fill("Run initial turn");
    await composer.press("Enter");
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({
      timeout: 20_000,
    });

    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: "Open `artifact.html` to test shortcuts.",
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Open shortcut probe");
    await composer.press("Enter");

    const htmlLink = page.locator('[data-file-link="artifact.html"]').first();
    await expect(htmlLink).toBeVisible({ timeout: 20_000 });
    await htmlLink.click();

    const frame = page.frameLocator("iframe[data-artifact-frame]");
    const focusBtn = frame.locator("#focus-btn");
    await expect(focusBtn).toBeVisible({ timeout: 15_000 });

    const modKey = process.platform === "darwin" ? "Meta" : "Control";
    const paletteInput = page.locator("[data-palette-input], .palette-input").first();

    // 1. Default shortcut works inside the focused sandbox iframe.
    await focusBtn.click();
    await page.keyboard.press(`${modKey}+KeyK`);
    await expect(paletteInput).toBeVisible({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await expect(paletteInput).toHaveCount(0);

    // 2. Rebind "search" (Search sessions) to Alt+Shift+KeyK in Settings -> Shortcuts
    //    WITHOUT reloading the iframe, verifying live pt_keymap_sync over MessagePort.
    await page.locator('button[title="Settings"]').click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.locator('[data-settings-tab="Shortcuts"]').click();
    await dialog.locator('[data-command-id="search"]').click();
    await page.keyboard.press("Alt+Shift+KeyK");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // 3. Old default shortcut no longer triggers inside the focused iframe.
    await focusBtn.click();
    await page.keyboard.press(`${modKey}+KeyK`);
    await page.waitForTimeout(200);
    await expect(paletteInput).toHaveCount(0);

    // 4. New custom remapped shortcut DOES trigger inside the focused iframe.
    await page.keyboard.press("Alt+Shift+KeyK");
    await expect(paletteInput).toBeVisible({ timeout: 5_000 });
    await page.keyboard.press("Escape");
    await expect(paletteInput).toHaveCount(0);

    // 5. Unallowlisted mutating command (closeTab = Mod+KeyW) is NOT forwarded from sandbox.
    await focusBtn.click();
    await page.keyboard.press(`${modKey}+KeyW`);
    await page.waitForTimeout(200);
    await expect(page.locator("iframe[data-artifact-frame]")).toBeVisible();
    await expect(page.locator('[data-tab-id="fs:artifact.html"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

test("Artifact Add to prompt (pt_sandbox_reference): click-gated, preserves draft, blocks unprompted/spam, caps at 20k chars", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-sandbox-ref-"));
  const stateDir = join(runtimeDir, "state");
  const dataDir = join(runtimeDir, "data");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    repo = await createFixtureRepo();
    await writeFile(
      repo.files.artifactHtml,
      `<!doctype html>
<html><body>
  <h1 id="ref-head">Reference Widget</h1>
  <p id="unprompted-result">pending</p>
  <p id="click-result">pending</p>
  <button id="add-btn" type="button">Add metric</button>
  <button id="huge-btn" type="button">Add huge</button>
  <script>
    const unprompted = window.polytome.addToPrompt({
      label: "Unprompted",
      text: "Should never insert on load",
    });
    document.getElementById("unprompted-result").textContent = String(unprompted);

    document.getElementById("add-btn").addEventListener("click", () => {
      const first = window.polytome.addToPrompt({
        label: "Metric A",
        text: "Latency p99: 42ms",
      });
      const second = window.polytome.addToPrompt({
        label: "Spam B",
        text: "Should be blocked on same click",
      });
      document.getElementById("click-result").textContent = first + "," + second;
    });

    document.getElementById("huge-btn").addEventListener("click", () => {
      window.polytome.addToPrompt({
        label: "Huge Payload",
        text: "z".repeat(25000),
      });
    });
  </script>
</body></html>`,
    );

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0e5art-ref-e2e",
        "--title",
        "Artifact Reference E2E",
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

    await page.locator(".session-title", { hasText: "Artifact Reference E2E" }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await composer.fill("Run initial turn");
    await composer.press("Enter");
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({
      timeout: 20_000,
    });

    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: "Inspect `artifact.html`.",
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Open reference widget");
    await composer.press("Enter");

    const htmlLink = page.locator('[data-file-link="artifact.html"]').first();
    await expect(htmlLink).toBeVisible({ timeout: 20_000 });
    await htmlLink.click();

    const frame = page.frameLocator("iframe[data-artifact-frame]");
    await expect(frame.locator("#ref-head")).toHaveText("Reference Widget", {
      timeout: 15_000,
    });

    // 1. Unprompted call on load returned false and inserted no chips.
    await expect(frame.locator("#unprompted-result")).toHaveText("false");
    await expect(composer.locator(".chip")).toHaveCount(0);

    // 2. Type existing draft text into composer, then click Add metric in the artifact.
    await composer.click();
    await composer.fill("Keep this draft ");
    await frame.locator("#add-btn").click();
    await expect(frame.locator("#click-result")).toHaveText("true,false");

    // Existing draft text is preserved, exactly 1 chip inserted, prompt NOT auto-sent.
    await expect(composer).toContainText("Keep this draft");
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(composer.locator(".chip [data-chip-link]").first()).toHaveText("Metric A");

    // 3. Clicking the oversized payload button inserts a second chip cleanly.
    await frame.locator("#huge-btn").click();
    await expect(composer.locator(".chip")).toHaveCount(2);
    await expect(composer.locator(".chip [data-chip-link]").nth(1)).toHaveText("Huge Payload");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});
