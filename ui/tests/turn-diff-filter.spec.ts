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

test("Z4: optional per-turn agent edits filter in DiffViewer with retained previews and rewind reset", async ({
  page,
}) => {
  test.setTimeout(60_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-z4-turn-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await writeFile(
      join(repo.repoDir, "shell_created.txt"),
      "created via shell, not built-in file tools\n",
    );
    await writeFile(
      join(repo.workspaces.a, "shell_ws.txt"),
      "created via shell in workspace a\n",
    );
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0z4trn-turn-diff",
        "--title",
        "Z4 Turn Diff",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info.scenario).toBe("default");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: /Z4 Turn Diff/ }).first().click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Before any tool edits exist, opening Diff keeps the default view uncluttered
    // (no turn-filter selector rendered).
    await page.keyboard.press("Meta+k");
    const paletteInput = page.locator("[data-palette-input]");
    await expect(paletteInput).toBeVisible({ timeout: 10_000 });
    await paletteInput.fill("Open diff");
    await page.keyboard.press("Enter");
    const diffViewer = page.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer.locator("[data-diff-turn-filter]")).toHaveCount(0);

    // Turn 1: edits src/Dashboard.tsx via built-in tool.
    await composer.click();
    await composer.fill("Update Dashboard layout");
    await composer.press("Enter");
    await expect(
      page.locator("article[data-turn]").getByText("Grouped the latency bars"),
    ).toBeVisible({
      timeout: 20_000,
    });

    // Turn 2: scripted file-tools turn (.workspaces/a/generated.md, .workspaces/a/notes.md, src/obsolete.ts).
    fixture.stdin!.write(
      JSON.stringify({ cmd: "enqueue_file_tools_turn" }) + "\n",
    );
    await composer.click();
    await composer.fill("Apply scripted file-tool edits");
    await composer.press("Enter");
    await expect(
      page.locator("article[data-turn]").getByText("File tool summary"),
    ).toBeVisible({
      timeout: 20_000,
    });

    // Turn-scope selector now appears quietly, defaulting to "all" (unfiltered).
    const turnFilter = diffViewer.locator("[data-diff-turn-filter]");
    await expect(turnFilter).toBeVisible({ timeout: 15_000 });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(diffViewer.locator("[data-diff-filter-banner]")).toHaveCount(0);

    // Helper to open the custom Select combobox and pick an option by regex.
    async function pickTurnOption(name: RegExp) {
      await turnFilter.click();
      const opt = page.getByRole("option", { name }).first();
      await expect(opt).toBeVisible({ timeout: 5_000 });
      await opt.click();
    }

    // Inspect available options: All workspace changes, All agent-edited files (4), Turn 1, Turn 2.
    await turnFilter.click();
    const options = page.getByRole("option");
    const optionTexts = await options.allTextContents();
    expect(optionTexts[0]).toContain("All workspace changes");
    expect(optionTexts[1]).toContain("All agent-edited files (4)");
    expect(optionTexts[2]).toContain("Turn 1: Update Dashboard layout (1 file)");
    expect(optionTexts[3]).toContain(
      "Turn 2: Apply scripted file-tool edits (3 files)",
    );

    // Select Turn 2 via the turn-scope selector.
    await page
      .getByRole("option", { name: /Turn 2: Apply scripted file-tool edits/ })
      .click();

    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", /^turn:/);
    const filterBanner = diffViewer.locator("[data-diff-filter-banner]");
    await expect(filterBanner).toBeVisible();
    await expect(filterBanner).toContainText(
      "Working copy · may include other edits",
    );
    await expect(filterBanner).toContainText("Turn 2");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(diffViewer.locator('[data-diff-file="notes.md"]')).toBeVisible();
    await expect(diffViewer.locator('[data-diff-file="shell_ws.txt"]')).toHaveCount(
      0,
    );

    // Retained tool DiffPreviews are available in a collapsible drawer.
    const previewsSection = diffViewer.locator("[data-diff-turn-previews]");
    await expect(previewsSection).toBeVisible();
    await expect(previewsSection).toHaveAttribute("data-expanded", "false");
    await previewsSection.locator("[data-diff-turn-previews-toggle]").click();
    await expect(previewsSection).toHaveAttribute("data-expanded", "true");
    await expect(previewsSection).toContainText("Deleted src/obsolete.ts");

    // Select Turn 1 -> filters to src/Dashboard.tsx (no working-copy diff on disk),
    // keeping honest notice and showing empty filtered working-copy state.
    await pickTurnOption(/Turn 1: Update Dashboard layout/);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText(
      "Working copy · may include other edits",
    );
    await expect(filterBanner).toContainText("Turn 1");
    await expect(
      diffViewer.locator('[data-diff-filtered-empty="true"]'),
    ).toBeVisible();

    // Regression 1: switching workspaces clears turnScope, attribution banner,
    // and recorded previews so unrelated dirty files are never shown under a turn.
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(previewsSection).toBeVisible();

    const workspaceSelect = diffViewer.locator("[data-diff-workspace]");
    await workspaceSelect.click();
    await page.getByRole("option", { name: "Repo root", exact: true }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);
    await expect(
      diffViewer.locator('[data-diff-file="shell_created.txt"]'),
    ).toBeVisible();

    // Regression 2: switching to a non-working-copy preset, custom revision, or
    // custom range clears turnScope, attribution banner, and recorded previews.
    const presetSelect = diffViewer.locator("[data-diff-preset]");

    // 2a. Non-working-copy preset (Parent..@)
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");
    await expect(previewsSection).toBeVisible();
    await presetSelect.click();
    await page.getByRole("option", { name: /Parent\.\.@/ }).click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);

    // 2b. Custom revision input
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");
    const revInput = diffViewer.locator("[data-diff-rev-input]");
    await revInput.fill("@-");
    await revInput.press("Enter");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);

    // 2c. Custom range endpoints (--from / --to)
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");
    await presetSelect.click();
    await page.getByRole("option", { name: /Custom endpoints/ }).click();
    const toInput = diffViewer.locator("[data-diff-to-input]");
    await expect(toInput).toBeVisible();
    await toInput.press("Enter");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(turnFilter).toHaveAttribute("data-value", "all");
    await expect(filterBanner).toHaveCount(0);
    await expect(previewsSection).toHaveCount(0);

    // Regression 3: selecting another turn locally replaces the transcript-originated
    // diff filter request so closing and reopening DiffViewer does not restore the old turn.
    const secondTurn = page.locator("article[data-turn]").nth(1);
    await secondTurn.locator("[data-view-wc-diff]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText("Turn 2");

    await pickTurnOption(/Turn 1: Update Dashboard layout/);
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText("Turn 1");

    await page.locator("[data-right-sidebar-close]").click();
    await expect(diffViewer).toHaveCount(0);

    await page.locator("[data-toggle-drawer]").click();
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(filterBanner).toContainText("Turn 1");
    await expect(filterBanner).not.toContainText("Turn 2");

    // Switch back to Turn 2, then rewind Turn 2 -> filter resets cleanly to "all"
    // and Turn 2 disappears from the turn filter.
    await pickTurnOption(/Turn 2: Apply scripted file-tool edits/);
    await expect(filterBanner).toContainText("Turn 2");

    await secondTurn
      .locator('button[aria-label="Rewind to this prompt"]')
      .click();
    await secondTurn.getByRole("button", { name: "Rewind", exact: true }).click();
    await expect(page.locator("article[data-turn]")).toHaveCount(1, {
      timeout: 15_000,
    });

    await expect(turnFilter).toHaveAttribute("data-value", "all", {
      timeout: 15_000,
    });
    await expect(diffViewer.locator("[data-diff-filter-banner]")).toHaveCount(0);
    await turnFilter.click();
    const remainingOptions = await page.getByRole("option").allTextContents();
    expect(remainingOptions).toHaveLength(3); // All workspace changes, All agent-edited (1), Turn 1
    expect(remainingOptions.some((t) => t.includes("Turn 2"))).toBe(false);
    await page.keyboard.press("Escape");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});
