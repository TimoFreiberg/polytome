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

test("E2: transcript file links resolve workspace write_target, jump to line, skip fenced blocks, route external URLs, and preserve draft", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-e2-file-links-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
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
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0e2lnk-file-links",
        "--title",
        "E2 File Links",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info.scenario).toBe("file-tools");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    // Record all external URLs dispatched through openExternalUrl without navigating.
    await page.evaluate(() => {
      const w = window as unknown as { __openedUrls?: string[] };
      w.__openedUrls = [];
      window.addEventListener("pt-external-url", (ev) => {
        const detail = (ev as CustomEvent<{ url?: string }>).detail;
        if (detail?.url) w.__openedUrls!.push(detail.url);
      });
    });

    await page.getByRole("button", { name: "E2 File Links", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Turn 1: scripted file-tools turn edits .workspaces/a/notes.md and mentions bare `notes.md`.
    await composer.click();
    await composer.fill("Run file tools turn");
    await composer.press("Enter");
    await expect(page.getByText("File tool summary")).toBeVisible({ timeout: 20_000 });

    // Turn 2: prose with path:line, fenced code block (must stay unlinked), and https://example.com.
    const turn2Prose = [
      "See src/long_file.ts:40 for the marker and visit https://example.com for docs.",
      "",
      "```ts",
      "// Fenced code block must NOT be linkified:",
      "// notes.md and src/long_file.ts:40 and https://example.com/fenced",
      "const path = 'notes.md';",
      "```",
    ].join("\n");
    fixture.stdin!.write(
      JSON.stringify({ cmd: "enqueue_prose_turn", prose: turn2Prose }) + "\n",
    );
    await composer.click();
    await composer.fill("Show line link and fenced block");
    await composer.press("Enter");
    await expect(page.locator('[data-file-link="src/long_file.ts:40"]')).toBeVisible({
      timeout: 20_000,
    });

    // Type an unsent draft into the main composer — must remain untouched across all clicks.
    const draftText = "Unsent draft that must survive link clicks";
    await composer.click();
    await composer.fill(draftText);
    await expect(composer).toHaveText(draftText);

    // 1. Bare `notes.md` edited in .workspaces/a opens .workspaces/a/notes.md (NOT root notes.md).
    const bareNotesLink = page.locator('[data-file-link="notes.md"]').first();
    await expect(bareNotesLink).toBeVisible();
    await bareNotesLink.click();
    await expect(page.locator('[data-tab-id="fs:.workspaces/a/notes.md"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-file-path=".workspaces/a/notes.md"]')).toBeVisible();
    await expect(page.locator('[data-tab-id="fs:notes.md"]')).toHaveCount(0);
    await expect(composer).toHaveText(draftText);

    // 2. `src/long_file.ts:40` opens src/long_file.ts and jumps to line 40.
    await page.locator('[data-file-link="src/long_file.ts:40"]').first().click();
    await expect(page.locator('[data-file-path="src/long_file.ts"]')).toBeVisible({
      timeout: 15_000,
    });
    const line40 = page.locator('[data-file-line="40"]');
    await expect(line40).toBeVisible();
    await expect(line40).toHaveAttribute("data-file-line-active", "true");
    await expect(line40).toContainText("lineNumber_40");
    await expect(composer).toHaveText(draftText);

    // 3. Fenced <pre><code> code blocks must have ZERO file links or external URL links.
    const fencedCode = page.locator(".code-block pre code").first();
    await expect(fencedCode).toBeVisible();
    await expect(fencedCode).toContainText("notes.md");
    await expect(fencedCode.locator("[data-file-link]")).toHaveCount(0);
    await expect(fencedCode.locator("[data-external-url]")).toHaveCount(0);
    await expect(fencedCode.locator("a")).toHaveCount(0);

    // 4. Clicking https://example.com invokes openExternalUrl without navigating the window.
    const urlBefore = page.url();
    const extLink = page.locator('a[data-external-url="true"][href^="https://example.com"]').first();
    await expect(extLink).toBeVisible();
    await extLink.click();
    await expect
      .poll(async () =>
        page.evaluate(() =>
          ((window as unknown as { __openedUrls?: string[] }).__openedUrls ?? []).map(
            (u) => u.replace(/\/$/, ""),
          ),
        ),
      )
      .toContain("https://example.com");
    expect(page.url()).toBe(urlBefore);

    // 5. Composer draft text is still completely intact.
    await expect(composer).toHaveText(draftText);
    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

test("E3: ambiguity location chooser, deleted workspace auto-fallback, and missing-file retained diff preview", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-e3-file-links-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const evidenceDir = process.env.PT_E3_EVIDENCE_DIR;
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
        "0e3lnk-file-links",
        "--title",
        "E3 Fallback & Chooser",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info.scenario).toBe("file-tools");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "E3 Fallback & Chooser", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Turn 1: scripted file-tools turn edits .workspaces/a/notes.md & deletes src/obsolete.ts.
    await composer.click();
    await composer.fill("Run file tools turn");
    await composer.press("Enter");
    await expect(page.getByText("File tool summary")).toBeVisible({ timeout: 20_000 });

    // Turn 2: explicit workspace path link + absolute workspace-only path link (no retained diff) + deleted repo-root absolute path link.
    const absMissingLink = `${repo.repoDir}/.workspaces/a/only_in_a.md`;
    const absDeletedRootLink = `${repo.repoDir}/src/obsolete.ts`;
    fixture.stdin!.write(
      JSON.stringify({
        cmd: "enqueue_prose_turn",
        prose: `Explicit workspace reference: \`.workspaces/a/notes.md\`, absolute missing path: \`${absMissingLink}\`, and deleted root absolute path: \`${absDeletedRootLink}\`.`,
      }) + "\n",
    );
    await composer.click();
    await composer.fill("Mention explicit workspace path");
    await composer.press("Enter");
    await expect(page.locator('[data-file-link=".workspaces/a/notes.md"]')).toBeVisible({
      timeout: 20_000,
    });

    const draftText = "E3 draft stays untouched";
    await composer.click();
    await composer.fill(draftText);
    await expect(composer).toHaveText(draftText);

    // 1. Tie chooser: bare `notes.md` opens .workspaces/a/notes.md with "N other locations ▾".
    const bareNotesLink = page.locator('[data-file-link="notes.md"]').first();
    await bareNotesLink.click();
    await expect(page.locator('[data-file-path=".workspaces/a/notes.md"]')).toBeVisible({
      timeout: 15_000,
    });
    const altsToggle = page.locator("[data-file-alternatives-toggle]");
    await expect(altsToggle).toBeVisible();
    await expect(altsToggle).toContainText(/other location/);

    await altsToggle.click();
    const altsMenu = page.locator("[data-file-alternatives-menu]");
    await expect(altsMenu).toBeVisible();
    const wsBAlt = altsMenu.locator('[data-file-alternative=".workspaces/b/notes.md"]');
    await expect(wsBAlt).toBeVisible();
    await expect(wsBAlt.locator('[data-workspace-badge="b"]')).toBeVisible();

    await wsBAlt.click();
    await expect(page.locator('[data-file-path=".workspaces/b/notes.md"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(altsMenu).toHaveCount(0);

    // 2. Deleted workspace auto-fallback: rm -rf .workspaces/a mid-session, then click `notes.md`.
    await rm(repo.workspaces.a, { recursive: true, force: true });
    await bareNotesLink.click();
    await expect(page.locator('[data-file-path="notes.md"]')).toBeVisible({ timeout: 15_000 });
    const fbBanner = page.locator("[data-workspace-fallback-banner]");
    await expect(fbBanner).toBeVisible();
    await expect(fbBanner).toContainText("Opened from repo root; workspace removed");

    // Capture normal (1340x870) evidence screenshot when PT_E3_EVIDENCE_DIR is set.
    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, "e3-normal.png") });
    }

    // Dismiss banner, then verify explicit `.workspaces/a/notes.md` also falls back fresh.
    await page.locator("[data-dismiss-fallback-banner]").click();
    await expect(fbBanner).toHaveCount(0);

    await page.locator('[data-file-link=".workspaces/a/notes.md"]').first().click();
    await expect(page.locator('[data-file-path="notes.md"]')).toBeVisible({ timeout: 15_000 });
    await expect(fbBanner).toBeVisible();
    await expect(fbBanner).toContainText("Opened from repo root; workspace removed");

    // 3a. Deleted file from file-tools turn (`src/obsolete.ts`) -> missing notice + retained DiffPreview.
    await page.locator('[data-file-link="src/obsolete.ts"]').first().click();
    const missingNotice = page.locator("[data-file-missing-notice]");
    await expect(missingNotice).toBeVisible({ timeout: 15_000 });
    await expect(missingNotice).toContainText("File no longer exists");
    const diffBtn = page.locator("[data-open-retained-diff]");
    await expect(diffBtn).toBeVisible();
    await diffBtn.click();
    const diffPreview = page.locator("[data-retained-diff-preview]");
    await expect(diffPreview).toBeVisible();
    await expect(diffPreview).toContainText("Deleted src/obsolete.ts");
    await expect(diffPreview).toContainText("export const obsolete = true;");

    // 3b. Delete root `notes.md` too -> bare `notes.md` now shows missing everywhere + retained edit diff.
    await rm(repo.files.rootNotes, { force: true });
    await bareNotesLink.click();
    await expect(missingNotice).toBeVisible({ timeout: 15_000 });
    await expect(missingNotice).toContainText("File no longer exists");
    await expect(diffBtn).toBeVisible();
    await diffBtn.click();
    await expect(diffPreview).toBeVisible();
    await expect(diffPreview).toContainText("Edited notes.md");
    await expect(diffPreview).toContainText("Status: updated via scripted edit");

    // Capture narrow (760x520) evidence screenshot when PT_E3_EVIDENCE_DIR is set.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(diffPreview).toBeVisible();
    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, "e3-narrow.png") });
    }

    // Restore width and verify missing absolute-path link (no retained diff) displays clean rel_path.
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.locator(`[data-file-link="${absMissingLink}"]`).first().click();
    await expect(page.locator('[data-file-path=".workspaces/a/only_in_a.md"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(missingNotice).toBeVisible();
    await expect(missingNotice).toContainText("File no longer exists");

    // Verify absolute link to deleted repo-root file renders clean rel_path, missing notice, and retained diff button.
    await page.locator(`[data-file-link="${absDeletedRootLink}"]`).first().click();
    await expect(page.locator('[data-file-path="src/obsolete.ts"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(missingNotice).toBeVisible();
    await expect(missingNotice).toContainText("File no longer exists");
    await expect(diffBtn).toBeVisible();
    await expect(composer).toHaveText(draftText);
    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});
