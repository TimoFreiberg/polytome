import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, writeFile, rm, chmod, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { once } from "node:events";
import { randomUUID } from "node:crypto";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;
const polytokenBinary =
  process.env.POLYTOKEN_BIN ||
  [
    join(homedir(), ".nix-profile/bin/polytoken"),
    "/nix/var/nix/profiles/default/bin/polytoken",
    "/opt/homebrew/bin/polytoken",
    "/usr/local/bin/polytoken",
    join(homedir(), ".local/bin/polytoken"),
    join(homedir(), ".cargo/bin/polytoken"),
  ].find((candidate) => existsSync(candidate)) ||
  "polytoken";
const screenshotDir = "/Users/timo/src/polytoken-gui/.workspaces/e2e-screenshots";

test.use({
  viewport: { width: 1340, height: 870 },
});

function runBinary(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already gone.
    }
  }
}

async function nextLine(
  child: ChildProcess,
  lines: ReturnType<typeof createInterface>,
  label: string,
  timeoutMs = 15_000,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(([code]) => {
        throw new Error(`${label} exited early with code ${code}`);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} startup timeout`)),
          timeoutMs,
        );
      }),
    ]);
    return String(line);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function snap(page: Page, testInfo: TestInfo, name: string) {
  const browserName =
    testInfo.project.use.browserName ?? testInfo.project.name;
  if (testInfo.project.name !== "chrome" && browserName !== "chromium")
    return;
  await mkdir(screenshotDir, { recursive: true });
  const viewport = page.viewportSize() ?? { width: 1340, height: 870 };
  // Capture at 2x device pixels without changing the page's CSS layout.
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
      clip: {
        x: 0,
        y: 0,
        width: viewport.width,
        height: viewport.height,
        scale: 2,
      },
    });
    await writeFile(join(screenshotDir, name), Buffer.from(shot.data, "base64"));
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function initJjProject(project: string) {
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(
    join(project, "src", "dashboard.ts"),
    "export const latency = ['p50', 'p95', 'p99'];\n",
  );
  const env = {
    ...process.env,
    JJ_USER: "Wave 4 E2E",
    JJ_EMAIL: "wave4@example.com",
  };
  runBinary("jj", ["git", "init", "--colocate"], project, env);
  runBinary("jj", ["commit", "-m", "base"], project, env);
  await writeFile(
    join(project, "src", "dashboard.ts"),
    "export const latency = ['p50', 'p99', 'p95'];\nexport const stacked = true;\n",
  );
}

test("full live flow on pt-headless-host + pt-core + pt-sim-fixture", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  test.skip(
    !hostBinary || !simBinary,
    "Set PT_HOST and PT_SIM_FIXTURE to the built executables",
  );
  const root = await mkdtemp(join(tmpdir(), "pt-integrated-"));
  const data = join(root, "data");
  const state = join(root, "state");
  const project = join(root, "project");
  await Promise.all([
    mkdir(data, { recursive: true }),
    mkdir(state, { recursive: true }),
    mkdir(project, { recursive: true }),
  ]);
  await initJjProject(project);

  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  try {
    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        data,
        "--project-dir",
        project,
        "--session-id",
        "wave4-fixture",
        "--title",
        "Latency dashboard review",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    let fixtureErr = "";
    fixture.stderr?.on("data", (chunk) => (fixtureErr += String(chunk)));
    const fixtureLines = createInterface({ input: fixture.stdout! });
    const startup = JSON.parse(
      await nextLine(fixture, fixtureLines, "pt-sim-fixture"),
    );
    expect(startup.session_id).toBe("wave4-fixture");
    expect(String(startup.base_url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(startup.admin_info.commands).toContain("register_interview");

    const admin = (cmd: string) => {
      fixture!.stdin!.write(JSON.stringify({ cmd }) + "\n");
    };

    host = spawn(
      resolve(hostBinary!),
      [
        "--state-dir",
        state,
        "--data-dir",
        data,
        "--dist",
        resolve("dist"),
        "--polytoken",
        polytokenBinary,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let hostErr = "";
    host.stderr?.on("data", (chunk) => (hostErr += String(chunk)));
    const hostLines = createInterface({ input: host.stdout! });
    const bootUrl = await nextLine(host, hostLines, "pt-headless-host");
    await page.goto(bootUrl);

    const sessionRow = page
      .locator(".session")
      .filter({ hasText: "Latency dashboard review" });
    await expect(sessionRow).toBeVisible({ timeout: 15_000 });
    await sessionRow.locator("button.fill").click();
    await expect(page.locator("[data-composer]")).toBeVisible({
      timeout: 15_000,
    });
    const cacheBadge = page.locator(
      '.session small[title^="Estimated prompt cache"]',
    );
    await expect(cacheBadge).toHaveCount(0);

    // 1. Real composer prompt, streaming scripted turn, collapse, cache badge.
    const composer = page.locator("[data-composer]");
    await composer.click();
    await composer.fill("Tighten the latency dashboard");
    await page.getByTitle("Send", { exact: true }).click();
    const duration = page.locator(".duration").first();
    await expect(duration).toContainText("Worked for", { timeout: 15_000 });
    const rule = await duration.evaluate(
      (el) => getComputedStyle(el, "::after").backgroundImage,
    );
    expect(rule).toContain("linear-gradient");
    const answer = page.locator('[data-origin="Agent answer"]').first();
    await expect(answer).toContainText("Grouped the latency bars");
    await expect(page.getByRole("link", { name: "[jj:@]" })).toBeVisible();
    await duration.click();
    const mergedGroup = page.locator("details.group").first();
    await expect(mergedGroup).toBeVisible();
    await mergedGroup.locator("summary").first().click();
    expect(await mergedGroup.locator("details").count()).toBeGreaterThanOrEqual(
      2,
    );
    await expect(cacheBadge).toBeVisible({ timeout: 15_000 });

    // 2. Real JJ diff opens in the right sidebar split.
    await page.getByTitle("Open JJ diff").dblclick();
    await expect(page.locator("[data-right-sidebar]")).toBeVisible();
    await expect(page.locator('[data-tab-id="jj"]')).toHaveClass(/active/);
    const jjPane = page.locator('[data-pane="jj"]');
    await expect(jjPane).toContainText("src/dashboard.ts", { timeout: 15_000 });
    expect(await jjPane.locator(".add").count()).toBeGreaterThan(0);
    expect(await jjPane.locator(".del").count()).toBeGreaterThan(0);
    await expect(
      jjPane
        .locator('.diff-line[data-diff-side][data-origin*="src/dashboard.ts "]')
        .first(),
    ).toBeVisible();
    const lineNumbers = await jjPane.locator(".ln").allTextContents();
    expect(lineNumbers.some((value) => /\d+/.test(value))).toBe(true);
    const paneWidths = await page
      .locator(".pane")
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    expect(paneWidths[0]).toBeGreaterThanOrEqual(280);
    expect(paneWidths[1]).toBeGreaterThanOrEqual(280);
    expect(Math.abs(paneWidths[0] - paneWidths[1])).toBeLessThan(200);

    // 3. Cross-origin sandboxed artifact iframe + point and comment.
    await page.getByTitle("Open architecture.html").click();
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    const artifactPane = page.locator('[data-pane="file:architecture.html"]');
    const iframe = artifactPane.locator("iframe");
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    const frameSrc = await iframe.getAttribute("src");
    const frameUrl = new URL(frameSrc!);
    const appUrl = new URL(page.url());
    expect(frameUrl.hostname).toBe("127.0.0.1");
    expect(frameUrl.port).not.toBe(appUrl.port);
    expect(frameUrl.origin).not.toBe(appUrl.origin);
    const frame = page.frameLocator(
      '[data-pane="file:architecture.html"] iframe',
    );
    await expect(frame.locator("#latency-p50")).toBeVisible({
      timeout: 15_000,
    });
    await page.evaluate(() => window.dispatchEvent(new Event("pt-point")));
    await expect(page.locator("body")).toHaveClass(/pointing/);
    await artifactPane.scrollIntoViewIfNeeded();
    await frame.locator("#latency-p50").click();
    await expect(page.getByLabel("Reference comment")).toBeVisible();
    await page.getByLabel("Reference comment").fill("Make latency bar stacked");
    await page.getByRole("button", { name: "Add to draft", exact: true }).click();
    const artifactChip = page
      .locator(".chip")
      .filter({ hasText: "Make latency bar stacked" });
    await expect(artifactChip).toBeVisible();
    await artifactChip.locator("button").first().hover();
    const preview = page.locator(".preview");
    await expect(preview).toContainText("Make latency bar stacked");
    await expect(preview).toContainText("latency-p50");
    await artifactChip.locator("button").first().click();
    await expect(artifactPane).toHaveClass(/target/, { timeout: 3000 });

    // 4. Point and comment on a GUI element captures data-pt-source + bbox.
    await page.evaluate(() => window.dispatchEvent(new Event("pt-point")));
    await page
      .getByRole("button", { name: "New session", exact: true })
      .click();
    await expect(page.getByLabel("Reference comment")).toBeVisible();
    await page.getByLabel("Reference comment").fill("Change the inset");
    await page.getByRole("button", { name: "Add to draft", exact: true }).click();
    const guiChip = page
      .locator(".chip")
      .filter({ hasText: "Change the inset" });
    await expect(guiChip).toBeVisible();
    await guiChip.locator("button").first().hover();
    await expect(preview).toContainText(/Shell\.tsx:\d+/);
    const previewText = await preview.innerText();
    expect(previewText).toMatch(/\d+,\d+,\d+,\d+/);
    await expect(page.locator(".chip")).toHaveCount(2);

    // Screenshot 01: conversation split beside the artifact (JJ tab closed).
    await page.locator('[data-tab-close="jj"]').click();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(page.locator(".pane")).toHaveCount(2);
    await snap(page, testInfo, "01-split-and-artifact.png");

    // Reopen JJ diff for screenshot 02 and keep conversation + JJ visible.
    await page.getByTitle("Open JJ diff").dblclick();
    await expect(page.locator(".rs-tab")).toHaveCount(2);
    await page.locator('[data-tab-close="file:architecture.html"]').click();
    await expect(page.locator(".rs-tab")).toHaveCount(1);
    await expect(page.locator(".pane")).toHaveCount(2);
    await expect(page.locator('[data-pane="jj"]')).toContainText(
      "src/dashboard.ts",
    );
    await snap(page, testInfo, "02-jj-diff-and-refs.png");

    // 5. Two-question interview through Review answers and Submit answers.
    admin("register_interview");
    const interview = page.locator(".interview");
    await expect(interview).toContainText("Question 1 of 2", {
      timeout: 10_000,
    });
    await page.locator(".option").filter({ hasText: "Blue" }).click();
    await page
      .getByRole("button", { name: "Next", exact: true })
      .click();
    await expect(interview).toContainText("Question 2 of 2");
    await page
      .getByLabel("Your answer")
      .fill("Stack the bars and mention p95.");
    await page
      .getByRole("button", { name: "Review answers", exact: true })
      .click();
    await expect(page.locator(".interview h2")).toHaveText("Review answers");
    await expect(interview).toContainText("Stack the bars and mention p95.");
    await snap(page, testInfo, "03-interview-review.png");
    await page
      .getByRole("button", { name: "Submit answers", exact: true })
      .click();
    await expect(interview).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator("[data-composer]")).toBeVisible();

    // 6. Unknown wire event surfaces a diagnostic without breaking the session.
    admin("emit_unknown_event");
    await expect(
      page.getByText("Unhandled wire message / field"),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Plan handoff renders markdown and uses the provided action labels.
    admin("register_plan_handoff");
    const handoff = page.locator(".interview");
    await expect(handoff).toContainText("Wave 4 UI hardening", {
      timeout: 10_000,
    });
    await expect(handoff.locator('[data-origin="Plan handoff"]')).toContainText(
      "Simulated plan body.",
    );
    await expect(
      handoff.getByRole("button", { name: "Implement in current context" }),
    ).toBeVisible();
    await expect(
      handoff.getByRole("button", { name: "Implement in new context" }),
    ).toBeVisible();
    await handoff.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(handoff).toHaveCount(0, { timeout: 10_000 });

    // Hosts modal exposes connection states and SSH alias configuration.
    await page.getByTitle("Hosts").click();
    const hostsDialog = page.getByRole("dialog", { name: "Hosts" });
    await expect(hostsDialog).toContainText("Local");
    await expect(hostsDialog.getByLabel("SSH host alias")).toBeVisible();
    await hostsDialog.getByTitle("Close").click();
    await expect(hostsDialog).toHaveCount(0);

    // Appearance applies dynamic tokens from pt-core as CSS custom properties.
    await page.getByTitle("Appearance").click();
    const appearance = page.getByRole("dialog", { name: "Appearance" });
    await appearance.getByRole("radio", { name: "Dark" }).click();
    await appearance.getByRole("button", { name: /Rose Pine/ }).click();
    const bgToken = await page
      .locator(".shell")
      .evaluate((el) =>
        getComputedStyle(el).getPropertyValue("--bg").trim(),
      );
    expect(bgToken).toBe("#191724");
    await appearance.getByTitle("Close").click();
    await expect(appearance).toHaveCount(0);

    // Dev UI pointing on sidebar chrome produces a data-pt-source reference chip.
    await page.evaluate(() => window.dispatchEvent(new Event("pt-point")));
    await page.locator(".sidebar .session").first().click();
    await page.getByLabel("Reference comment").fill("polish sidebar row");
    await page.getByRole("button", { name: "Add to draft" }).click();
    const lastChip = page.locator("[data-composer] .chip").last();
    await expect(lastChip).toContainText("polish sidebar row");
    await lastChip.locator("button").first().hover();
    await expect(page.locator("pre.preview")).toContainText("Shell.tsx:");
    await lastChip.locator('button[title="Remove reference"]').click();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(fixture);
    stopChild(host);
    await rm(root, { recursive: true, force: true });
  }
});

test("real polytoken 0.10.3 daemon lifecycle through the GUI", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  test.skip(
    !hostBinary || !existsSync(polytokenBinary),
    "Set PT_HOST to the built executable and install polytoken",
  );
  const root = await mkdtemp(join(tmpdir(), "pt-real-daemon-"));
  const dataDir = join(root, "data");
  const sessionsBase = join(dataDir, "sessions");
  const logs = join(root, "logs");
  const project = join(root, "project");
  const globalConfig = join(root, "global-config");
  const auth = join(root, "auth");
  const home = join(root, "home");
  const xdgData = join(root, "xdg-data");
  const xdgConfig = join(root, "xdg-config");
  const state = join(root, "state");
  const credDir = join(root, "cred");
  for (const dir of [
    dataDir,
    logs,
    project,
    globalConfig,
    auth,
    home,
    xdgData,
    xdgConfig,
    state,
    credDir,
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await chmod(credDir, 0o700);
  await writeFile(
    join(globalConfig, "config.yaml"),
    "version: 4\nproviders:\n  testprov:\n    kind:\n      type: custom_open_ai_compatible\n    url: http://127.0.0.1:1\n    protocol: test\n    auth:\n      type: no_auth\n    test:\n      default: error\nmodels:\n  testmodel:\n    provider: testprov\n    provider_name: testmodel\n    class: full\n    max_tokens: 1000\n    context_window: 10000\n",
  );
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const credentialPath = join(credDir, "credential.json");
  await writeFile(
    credentialPath,
    JSON.stringify(
      {
        version: 1,
        kind: "polytoken-daemon-credential",
        token,
      },
      null,
      2,
    ) + "\n",
  );
  await chmod(credentialPath, 0o600);

  let daemon: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  try {
    daemon = spawn(
      polytokenBinary,
      [
        "daemon",
        "--harness-type",
        "wave4-e2e",
        "--project-dir",
        project,
        "--sessions-dir",
        sessionsBase,
        "--log-dir",
        logs,
        "--global-config-dir",
        globalConfig,
        "--auth-dir",
        auth,
        "--session-id",
        "000001-wave4",
        "--credential-file",
        credentialPath,
      ],
      {
        env: {
          ...process.env,
          POLYTOKEN_DATA_PATH: dataDir,
          XDG_DATA_HOME: xdgData,
          XDG_CONFIG_HOME: xdgConfig,
          HOME: home,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let daemonErr = "";
    daemon.stderr?.on("data", (chunk) => (daemonErr += String(chunk)));
    const daemonExit = once(daemon, "exit").then(([code, signal]) => ({
      code,
      signal,
    }));
    daemonExit.catch(() => {});

    // Wait until the real daemon is healthy before starting the host.
    const recordPath = join(dataDir, "sessions-v1", "000001-wave4", "record.json");
    const deadline = Date.now() + 15_000;
    let record: { port?: number } | undefined;
    while (Date.now() < deadline) {
      if (daemon.exitCode !== null) {
        throw Error(`polytoken daemon exited early: ${daemonErr}`);
      }
      const raw = await readFile(recordPath, "utf8").catch(() => "");
      if (raw) {
        const parsed = JSON.parse(raw) as { port?: number };
        if (parsed.port) {
          const response = await fetch(
            `http://127.0.0.1:${parsed.port}/health`,
            {
              headers: { Authorization: `Bearer ${token}` },
            },
          ).catch(() => undefined);
          if (response?.status === 200) {
            record = parsed;
            break;
          }
        }
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
    }
    expect(record?.port).toBeGreaterThan(0);

    host = spawn(
      resolve(hostBinary!),
      [
        "--state-dir",
        state,
        "--data-dir",
        dataDir,
        "--dist",
        resolve("dist"),
        "--polytoken",
        polytokenBinary,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let hostErr = "";
    host.stderr?.on("data", (chunk) => (hostErr += String(chunk)));
    const hostLines = createInterface({ input: host.stdout! });
    const bootUrl = await nextLine(host, hostLines, "pt-headless-host");
    await page.goto(bootUrl);

    const sessionRow = page.locator(".session").first();
    await expect(sessionRow).toBeVisible({ timeout: 20_000 });
    await sessionRow.locator("button.fill").click();
    await expect(page.locator("[data-composer]")).toBeVisible({
      timeout: 20_000,
    });

    // Contextual footer popups expose real catalog models/facets, title/star, and advanced VFS contents without opening a split pane.
    await page.locator('[data-popup-trigger="model"]').click();
    const modelPop = page.locator('[data-session-popup="model"]');
    await expect(modelPop).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => modelPop.locator(".pop-item").count(), { timeout: 15_000 })
      .toBeGreaterThan(0);
    const modelOptions = await modelPop.locator(".pop-item").allTextContents();
    expect(modelOptions.some((value) => value.includes("testmodel"))).toBe(true);

    await page.locator('[data-popup-trigger="facet"]').click();
    const facetPop = page.locator('[data-session-popup="facet"]');
    await expect(facetPop).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => facetPop.locator(".pop-item").count(), { timeout: 15_000 })
      .toBeGreaterThan(0);

    // Open compact Session & MCP popover, change title and star, then navigate to Advanced -> Inspect VFS.
    await page.getByTitle("Open Session settings").click();
    const controls = page.locator("[data-settings-popover]");
    await expect(controls).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-pane="controls"]')).toHaveCount(0);

    const titleInput = controls.getByLabel("Title");
    await titleInput.fill("Wave 4 Real Daemon");
    await controls.getByRole("button", { name: "Set title" }).click();
    await expect(page.locator(".session")).toContainText("Wave 4 Real Daemon", {
      timeout: 15_000,
    });
    await controls.getByRole("button", { name: "Star", exact: true }).click();
    await expect(
      controls.getByRole("button", { name: "Unstar", exact: true }),
    ).toBeVisible({ timeout: 15_000 });

    await controls.getByRole("button", { name: "Advanced" }).click();
    await controls.getByLabel("VFS path").fill("polytoken://themes");
    await controls.getByRole("button", { name: "Inspect VFS" }).click();
    await expect(controls.locator("pre.muted").last()).toContainText(
      "default.yaml",
      {
        timeout: 15_000,
      },
    );
    await controls.getByTitle("Close").click();

    // Archive the idle session and verify the real daemon process exits.
    await page.locator(".session .archive").first().click();
    await expect(page.getByRole("status")).toContainText("Archived", {
      timeout: 20_000,
    });
    const exit = await Promise.race([
      daemonExit,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(Error(`daemon did not exit after archive: ${daemonErr}`)),
          30_000,
        ),
      ),
    ]);
    expect(exit.code).toBe(0);
    await expect(page.locator(".session")).toHaveCount(0);

    // Undo restores the session to the working set in stopped state.
    await page.getByText("Undo", { exact: true }).click();
    await expect(page.locator(".session")).toContainText("Wave 4 Real Daemon", {
      timeout: 15_000,
    });
    await expect(page.locator(".stopped-banner")).toContainText(
      "Session stopped",
      { timeout: 15_000 },
    );
    await expect(
      page
        .locator(".stopped-banner")
        .getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();

    // Archive modal opens cleanly with searchable stopped history.
    await page
      .getByRole("button", { name: "Archive", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Archive" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Search" })).toBeVisible();
    await dialog.getByTitle("Close").click();
    await expect(dialog).toHaveCount(0);
  } finally {
    stopChild(daemon);
    stopChild(host);
    await rm(root, { recursive: true, force: true });
  }
});
