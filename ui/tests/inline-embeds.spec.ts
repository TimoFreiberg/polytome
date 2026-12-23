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

test("inline <agent-embed>: sandboxed rendering, flush transparent body, nonce-checked ResizeObserver height sync/capping, Open in sidebar, and error fallback", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-inline-embeds-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const widgetPath = join(repo.repoDir, "widget.html");
    await writeFile(
      widgetPath,
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Live Metrics</title>
  <style>
    .box { height: 220px; box-sizing: border-box; padding: 12px; color: #ddd; }
    .extra { height: 200px; display: none; }
    .extra.open { display: block; }
  </style>
</head>
<body>
  <div class="box">
    <h1 id="title">Metrics Widget</h1>
    <button id="grow-btn" type="button">Expand section</button>
    <button id="forge-btn" type="button">Forge resize</button>
    <p id="body-style">pending</p>
    <p id="isolation">pending</p>
  </div>
  <div id="extra" class="extra">Expanded details</div>
  <script>
    const cs = getComputedStyle(document.body);
    document.getElementById("body-style").textContent =
      "margin=" + cs.margin + ";padding=" + cs.padding + ";bg=" + cs.backgroundColor;

    const tauriType = typeof window.__TAURI_INTERNALS__;
    let parentResult = "leaked";
    try {
      void window.parent.document.title;
    } catch (err) {
      parentResult = err && err.name ? err.name : String(err);
    }
    document.getElementById("isolation").textContent =
      "tauri=" + tauriType + ";parent=" + parentResult;

    document.getElementById("grow-btn").addEventListener("click", () => {
      document.getElementById("extra").classList.add("open");
    });
    document.getElementById("forge-btn").addEventListener("click", () => {
      window.parent.postMessage(
        { kind: "pt_sandbox_resize", frame_nonce: "forged-nonce", height: 777 },
        "*",
      );
      window.parent.postMessage(
        { kind: "pt_sandbox_resize", height: 777 },
        "*",
      );
    });
  </script>
</body>
</html>
`,
    );

    const tallWidgetPath = join(repo.repoDir, "tall-widget.html");
    await writeFile(
      tallWidgetPath,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Tall Widget</title></head>
<body>
  <div id="tall-box" style="height: 2800px; color: #ddd;">Tall content</div>
</body>
</html>
`,
    );

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0embed-inline-test",
        "--title",
        "Inline Embeds",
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

    await page.locator(".session-title", { hasText: "Inline Embeds" }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Turn 1 consumes default fixture turn
    await composer.click();
    await composer.fill("Run initial turn");
    await composer.press("Enter");
    await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible({
      timeout: 20_000,
    });

    // Turn 2: inline embed + surrounding XSS attempts + code blocks containing <agent-embed>
    const turn2Prose = [
      "Here is the live widget:",
      "",
      '<script>window.__ptEmbedXss = "script";</script><img src=x onerror="window.__ptEmbedXss = \'img\'"><iframe src="https://evil.example/x"></iframe>',
      "",
      '<agent-embed src="widget.html" title="Live Metrics" onclick="window.__ptEmbedXss = \'attr\'"><script>window.__ptEmbedXss = "inner";</script></agent-embed>',
      "",
      '<!-- <agent-embed src="widget.html" /> -->',
      "",
      '<pre><code><agent-embed src="widget.html" /></code></pre>',
      "",
      "Inline code `<agent-embed src=\"widget.html\" />` stays text.",
      "",
      "```html",
      '<agent-embed src="widget.html" />',
      "```",
    ].join("\n");

    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: turn2Prose,
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Show inline widget");
    await composer.press("Enter");

    const embeds = page.locator("[data-agent-embed]");
    await expect(embeds).toHaveCount(1, { timeout: 20_000 });

    // Sanitizer still stripped surrounding XSS and raw iframe
    const xssFlag = await page.evaluate(
      () => (window as unknown as { __ptEmbedXss?: string }).__ptEmbedXss,
    );
    expect(xssFlag).toBeUndefined();
    await expect(page.locator('iframe[src*="evil.example"]')).toHaveCount(0);

    // Sandboxed cross-origin iframe loaded via open_artifact_ticket
    const embedIframe = embeds.first().locator("iframe[data-agent-embed-frame]");
    await expect(embedIframe).toBeVisible({ timeout: 15_000 });
    await expect(embedIframe).toHaveAttribute("sandbox", "allow-scripts allow-forms");
    await expect(embedIframe).toHaveAttribute("referrerpolicy", "no-referrer");
    const embedSrc = await embedIframe.getAttribute("src");
    expect(embedSrc).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/sandbox\/[^/]+\/index\.html$/);
    expect(new URL(embedSrc!).origin).not.toBe(new URL(page.url()).origin);

    const frame = page.frameLocator('iframe[data-agent-embed-frame]').first();
    await expect(frame.locator("#title")).toHaveText("Metrics Widget", {
      timeout: 15_000,
    });

    // Flush transparent body + strict isolation inside iframe
    await expect(frame.locator("#body-style")).toHaveText(
      "margin=0px;padding=0px;bg=rgba(0, 0, 0, 0)",
      { timeout: 10_000 },
    );
    await expect(frame.locator("#isolation")).toHaveText(
      "tauri=undefined;parent=SecurityError",
      { timeout: 10_000 },
    );

    // Nonce-checked ResizeObserver height sync (initial ~220px)
    await expect
      .poll(async () => Number(await embedIframe.getAttribute("data-embed-height")), {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(210);
    const initialHeight = Number(await embedIframe.getAttribute("data-embed-height"));
    expect(initialHeight).toBeLessThanOrEqual(250);

    await expect(frame.locator("html")).toHaveCSS("overflow", "hidden");

    // Dynamic expansion triggers ResizeObserver -> ~420px
    await frame.locator("#grow-btn").click();
    await expect
      .poll(async () => Number(await embedIframe.getAttribute("data-embed-height")), {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(410);
    const expandedHeight = Number(await embedIframe.getAttribute("data-embed-height"));
    expect(expandedHeight).toBeLessThanOrEqual(450);

    // Forged postMessage with wrong or missing frame_nonce must be ignored
    await frame.locator("#forge-btn").click();
    await page.waitForTimeout(250);
    expect(Number(await embedIframe.getAttribute("data-embed-height"))).toBe(
      expandedHeight,
    );

    // Open in sidebar button opens right-sidebar Artifact tab and preserves composer draft
    const draftText = "Keep my draft safe";
    await composer.click();
    await composer.fill(draftText);
    await embeds.first().locator("[data-embed-open-sidebar]").click();

    const sidebarTab = page.locator('[data-tab-id="fs:widget.html"]');
    await expect(sidebarTab).toBeVisible({ timeout: 15_000 });
    await expect(sidebarTab).toHaveAttribute("data-tab-kind", "artifact");
    const sidebarFrame = page.frameLocator("iframe[data-artifact-frame]");
    await expect(sidebarFrame.locator("#title")).toHaveText("Metrics Widget", {
      timeout: 15_000,
    });
    await expect(composer).toContainText(draftText);

    // Close sidebar tab so transcript has full width for tall/narrow cap check
    await sidebarTab.locator("button").first().click();

    // Turn 3: tall widget (1200px) + file://localhost URI with fragment/query + missing file error + traversal error
    const localhostUri = `file://localhost${widgetPath}#L10?x=1`;
    const turn3Prose = [
      '<agent-embed src="tall-widget.html" />',
      "",
      `<agent-embed src="${localhostUri}" title="Localhost URI Widget" />`,
      "",
      '<agent-embed src="missing-widget.html" />',
      "",
      '<agent-embed src="../secret.html" />',
    ].join("\n");
    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: turn3Prose,
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Show tall and error embeds");
    await composer.press("Enter");

    // file://localhost/...#L10?x=1 embed validates, loads, and opens cleanly in sidebar
    const localhostEmbed = page.locator(
      `[data-agent-embed][data-embed-src="${localhostUri}"]`,
    );
    await expect(
      localhostEmbed.frameLocator("iframe[data-agent-embed-frame]").locator("#title"),
    ).toHaveText("Metrics Widget", { timeout: 20_000 });
    await localhostEmbed.locator("[data-embed-open-sidebar]").click();
    const localhostTab = page.locator(`[data-tab-id="fs:${widgetPath}"]`);
    await expect(localhostTab).toBeVisible({ timeout: 15_000 });
    await expect(localhostTab).toHaveAttribute("data-tab-kind", "artifact");
    await expect(
      page.frameLocator("iframe[data-artifact-frame]").locator("#title"),
    ).toHaveText("Metrics Widget", { timeout: 15_000 });
    await localhostTab.locator("button").first().click();

    const tallEmbed = page.locator('[data-agent-embed][data-embed-src="tall-widget.html"]');
    const tallIframe = tallEmbed.locator("iframe[data-agent-embed-frame]");
    await expect(tallIframe).toBeVisible({ timeout: 20_000 });

    // Wide viewport (1340px) caps tall widget (2800px) at 2400px with internal scroll
    await expect
      .poll(async () => Number(await tallIframe.getAttribute("data-embed-height")), {
        timeout: 10_000,
      })
      .toBe(2400);

    await expect(tallEmbed.frameLocator("iframe").locator("html")).toHaveCSS("overflow", "auto");

    // Missing file and path traversal show clean error fallbacks
    const missingEmbed = page.locator(
      '[data-agent-embed][data-embed-src="missing-widget.html"]',
    );
    await expect(missingEmbed.locator("[data-agent-embed-error]")).toBeVisible({
      timeout: 10_000,
    });
    await expect(missingEmbed.locator("[data-agent-embed-error]")).toContainText(
      "Couldn't load embedded widget",
    );

    const escapeEmbed = page.locator(
      '[data-agent-embed][data-embed-src="../secret.html"]',
    );
    await expect(escapeEmbed.locator("[data-agent-embed-error]")).toBeVisible({
      timeout: 10_000,
    });

    // Retry recovers once the missing file is created on disk
    await writeFile(
      join(repo.repoDir, "missing-widget.html"),
      '<!doctype html><html><body><p id="recovered">Recovered OK</p></body></html>',
    );
    await missingEmbed.locator("[data-embed-retry]").click();
    const recoveredFrame = missingEmbed.frameLocator("iframe[data-agent-embed-frame]");
    await expect(recoveredFrame.locator("#recovered")).toHaveText("Recovered OK", {
      timeout: 15_000,
    });

    // Narrow viewport (760x520) keeps tall widget capped at 2400px with internal scroll
    await page.setViewportSize({ width: 760, height: 520 });
    await expect
      .poll(async () => Number(await tallIframe.getAttribute("data-embed-height")), {
        timeout: 10_000,
      })
      .toBe(2400);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});
