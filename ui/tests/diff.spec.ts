import { test, expect } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;

async function openDiffOptions(diffPane: import("@playwright/test").Locator) {
  const menu = diffPane.page().locator("[data-diff-options-menu]");
  if (!(await menu.isVisible())) {
    await diffPane.locator("[data-diff-options-btn]").click();
    await expect(menu).toBeVisible();
  }
  return menu;
}

async function clickDiffOption(
  diffPane: import("@playwright/test").Locator,
  selector: string,
  opts?: { keepOpen?: boolean },
) {
  const menu = await openDiffOptions(diffPane);
  await menu.locator(selector).click();
  if (!opts?.keepOpen && (await menu.isVisible())) {
    await diffPane.locator("[data-diff-options-btn]").click();
    await expect(menu).toHaveCount(0);
  }
}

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

test("F1: diff file list with status & counts, click-to-scroll, collapse-all, n/p hunk jumping, and line comments", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-f1-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    // Rename docs/guide.md -> docs/guide-renamed.md so the working copy exercises A, M, D, and R.
    await rename(
      repo.files.gfmMarkdown,
      join(repo.repoDir, "docs", "guide-renamed.md"),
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
        "0f1dif-diff-viewer",
        "--title",
        "F1 Diff Viewer",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator("aside").getByRole("button", { name: /F1 Diff Viewer/ }).first().click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Open Diff tab in the right sidebar.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();

    const diffPane = page.locator('[data-pane="jj"]');
    const fileList = diffPane.locator("[data-diff-file-list]");
    await expect(fileList).toBeVisible({ timeout: 15_000 });

    // 1. Verify changed-file list shows A / M / D / R status badges and accurate +N -M counts.
    const expectedFiles: Array<{
      path: string;
      status: string;
      code: string;
      add: string;
      del: string;
    }> = [
      { path: "docs/guide-renamed.md", status: "renamed", code: "R", add: "+0", del: "−0" },
      { path: "src/added.ts", status: "added", code: "A", add: "+1", del: "−0" },
      { path: "src/modified.ts", status: "modified", code: "M", add: "+2", del: "−2" },
      { path: "src/multi_hunk.ts", status: "modified", code: "M", add: "+3", del: "−3" },
      { path: "src/obsolete.ts", status: "deleted", code: "D", add: "+0", del: "−1" },
    ];

    for (const item of expectedFiles) {
      const row = fileList.locator(`[data-diff-file-item="${item.path}"]`);
      await expect(row).toBeVisible();
      await expect(row.locator("[data-diff-status]")).toHaveAttribute(
        "data-diff-status",
        item.status,
      );
      await expect(row.locator("[data-diff-status]")).toHaveText(item.code);
      await expect(row.locator(".diff-add")).toHaveText(item.add);
      await expect(row.locator(".diff-del")).toHaveText(item.del);
    }

    // Total hunks: added (1) + modified (1) + multi_hunk (3) + obsolete (1) = 6 hunks.
    const hunks = diffPane.locator("[data-diff-hunk-id]");
    await expect(hunks).toHaveCount(6);

    // 2. Collapse all hides all hunks while keeping file headers visible; Expand all restores them.
    const optionsMenu = await openDiffOptions(diffPane);
    const collapseAllBtn = optionsMenu.locator("[data-diff-collapse-all]");
    await expect(collapseAllBtn).toContainText("Collapse all");
    await collapseAllBtn.click();
    await expect(hunks).toHaveCount(0);
    await expect(diffPane.locator("[data-diff-file]")).toHaveCount(5);

    // Clicking a collapsed file in the changed-file list expands that file and scrolls it into view.
    await fileList.locator('[data-diff-file-item="src/multi_hunk.ts"]').click();
    const multiHunkSection = diffPane.locator('[data-diff-file="src/multi_hunk.ts"]');
    await expect(multiHunkSection).toHaveAttribute("data-collapsed", "false");
    await expect(multiHunkSection.locator("[data-diff-hunk-id]")).toHaveCount(3);
    // Other files remain collapsed until Expand all.
    await expect(diffPane.locator('[data-diff-file="src/added.ts"]')).toHaveAttribute(
      "data-collapsed",
      "true",
    );

    // Restore all files via Expand all (after collapsing again so button toggles to Expand all).
    await clickDiffOption(diffPane, "[data-diff-collapse-all]");
    await expect(hunks).toHaveCount(0);
    await clickDiffOption(diffPane, "[data-diff-collapse-all]");
    await expect(hunks).toHaveCount(6);

    // Clicking the last file in the changed-file list scrolls the diff scroller down to it.
    const scroller = diffPane.locator(".scroll.document");
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await fileList.locator('[data-diff-file-item="src/obsolete.ts"]').click();
    const scrolledToObsolete = await scroller.evaluate((el) => el.scrollTop);
    expect(scrolledToObsolete).toBeGreaterThan(100);

    // 3. Keyboard n / p hunk jumping cycles through hunks, highlights active hunk, expands collapsed files, and updates scroll.
    // Click non-editable spec label so focus is outside any input.
    await diffPane.locator(".diff-spec-label").click();
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });

    await page.keyboard.press("n");
    const hunkCounter = diffPane.locator("[data-diff-hunk-counter]");
    await expect(hunkCounter).toHaveText("1/6");
    await expect(diffPane.locator('[data-active-hunk="true"]')).toHaveCount(1);
    const firstHunkId = await diffPane
      .locator('[data-active-hunk="true"]')
      .getAttribute("data-diff-hunk-id");
    expect(firstHunkId).toBeTruthy();

    // Advance 4 times with `n` into the 5th hunk (inside src/multi_hunk.ts) and verify scroll moved down cleanly.
    for (let i = 0; i < 4; i += 1) {
      await page.keyboard.press("n");
    }
    await expect(hunkCounter).toHaveText("5/6");
    const fifthHunk = diffPane.locator('[data-active-hunk="true"]');
    await expect(fifthHunk).toHaveCount(1);
    const fifthHunkId = await fifthHunk.getAttribute("data-diff-hunk-id");
    expect(fifthHunkId).not.toBe(firstHunkId);
    const fifthInView = await fifthHunk.evaluate((el) => {
      const container = el.closest(".scroll.document")!;
      const cRect = container.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      return eRect.top >= cRect.top - 2 && eRect.top <= cRect.bottom;
    });
    expect(fifthInView).toBe(true);

    // Press `p` to go back to hunk 4/6.
    await page.keyboard.press("p");
    await expect(hunkCounter).toHaveText("4/6");

    // Collapse src/multi_hunk.ts, then press `n` -> hunk 5/6 expands src/multi_hunk.ts automatically.
    await diffPane.locator('[data-diff-file-toggle="src/multi_hunk.ts"]').click();
    await expect(multiHunkSection).toHaveAttribute("data-collapsed", "true");
    await diffPane.locator(".diff-spec-label").click();
    await page.keyboard.press("n");
    await expect(hunkCounter).toHaveText("5/6");
    await expect(multiHunkSection).toHaveAttribute("data-collapsed", "false");
    await expect(multiHunkSection.locator('[data-active-hunk="true"]')).toHaveCount(1);

    // Toolbar Prev/Next hunk buttons also step cleanly.
    await diffPane.locator("[data-diff-next-hunk]").click();
    await expect(hunkCounter).toHaveText("6/6");
    await diffPane.locator("[data-diff-prev-hunk]").click();
    await expect(hunkCounter).toHaveText("5/6");

    // 4. Typing `n` and `p` inside the composer must NOT trigger hunk jumping.
    await composer.click();
    await page.keyboard.type("np");
    await expect(composer).toContainText("np");
    await expect(hunkCounter).toHaveText("5/6");

    // 5. Per-line draft commenting quotes file/side/line into the composer draft.
    const targetLine = multiHunkSection.locator(".diff-line.add").first();
    await targetLine.locator("[data-diff-comment-btn]").click({ force: true });
    const commentForm = diffPane.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Check updated constant name");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const refChip = composer.locator(".chip").first();
    await expect(refChip).toBeVisible();
    await expect(refChip).toContainText("src/multi_hunk.ts");
    await expect(refChip).toContainText("new L");

    // 6. Optional Gate V evidence screenshots (1340x870 normal & 760x520 narrow).
    const evidenceDir = process.env.PT_F1_EVIDENCE_DIR;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      await diffPane.locator(".diff-spec-label").click();
      // Jump to hunk 1/6 (from 5/6: +2 wraps to 1/6) so toolbar, file list, and active hunk are all visible.
      await page.keyboard.press("n");
      await page.keyboard.press("n");
      await expect(hunkCounter).toHaveText("1/6");
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.setViewportSize({ width: 1340, height: 870 });
      await page.screenshot({ path: join(evidenceDir, "f1-normal.png") });

      await page.setViewportSize({ width: 760, height: 520 });
      await expect(fileList).toBeVisible();
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.screenshot({ path: join(evidenceDir, "f1-narrow.png") });
    }

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("F2: side-by-side diff toggle with persistence, narrow auto-Unified fallback, context expansion, and split commenting", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-f2-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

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
        "0f2dif-split-context",
        "--title",
        "F2 Split Diff",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator("aside").getByRole("button", { name: /F2 Split Diff/ }).first().click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();
    const diffPane = page.locator('[data-pane="jj"]');
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");

    // 1. In a narrow docked sidebar (<600px), choosing Split auto-falls back to Unified.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="split"]');
    await expect(diffViewer).toHaveAttribute("data-diff-preferred-mode", "split");
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await expect(diffViewer).toHaveAttribute("data-diff-narrow-fallback", "true");

    // Maximizing the right sidebar gives Split view a wide readable container.
    const zoomBtn = page.locator("[data-right-sidebar-zoom]");
    await zoomBtn.click();
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");
    await expect(diffViewer).toHaveAttribute("data-diff-narrow-fallback", "false");
    await expect(diffPane.locator("[data-diff-split-table]").first()).toBeVisible();

    // Reloading preserves both the maximized sidebar layout and Split preference.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("aside").getByRole("button", { name: /F2 Split Diff/ }).first().click();
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-preferred-mode", "split");
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");

    // 2. Context expansion in src/multi_hunk.ts via get_vcs_file_lines.
    // Collapse earlier small files so src/multi_hunk.ts sits directly below the toolbar & file list.
    await diffPane.locator('[data-diff-file-toggle="src/added.ts"]').click();
    await diffPane.locator('[data-diff-file-toggle="src/modified.ts"]').click();

    const multiHunk = diffPane.locator('[data-diff-file="src/multi_hunk.ts"]');
    await expect(multiHunk).toBeVisible();
    await expect(multiHunk).not.toContainText("padA4");
    await expect(multiHunk).not.toContainText("padB4");

    // Expand the second gap first so f2-normal.png shows the toolbar toggle, Hunk 1,
    // the visible "Expand all (8 lines)" bar for gap 1, Hunk 2, AND expanded context lines together.
    const gap1Btn = multiHunk.locator('[data-diff-expand-all="src/multi_hunk.ts:1"]');
    const gap2Btn = multiHunk.locator('[data-diff-expand-all="src/multi_hunk.ts:2"]');
    await expect(gap1Btn).toContainText("Expand all (8 lines)");
    await expect(gap2Btn).toContainText("Expand all (8 lines)");

    await gap2Btn.click();
    await expect(gap2Btn).toHaveCount(0);
    await expect(multiHunk).toContainText("padB4");
    await expect(multiHunk).toContainText("padB11");
    const expandedGap2 = multiHunk.locator('[data-diff-expanded-context="src/multi_hunk.ts:2"]');
    const splitGap2NewLines = await expandedGap2
      .locator(".diff-split-cell.right")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-diff-line")));
    expect(splitGap2NewLines).toEqual(["21", "22", "23", "24", "25", "26", "27", "28"]);

    // Optional Gate V evidence screenshot at normal width (1340x870):
    // shows Unified | Split toggle, readable Split diff with expanded context, and visible "Show 8 more lines" bar.
    const evidenceDir = process.env.PT_F2_EVIDENCE_DIR;
    const scroller = diffPane.locator(".scroll.document");
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await scroller.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.screenshot({ path: join(evidenceDir, "f2-normal.png") });
    }

    // Now expand the first gap as well and verify exact displayed data-diff-line numbers (lines 6..13).
    await gap1Btn.click();
    await expect(gap1Btn).toHaveCount(0);
    await expect(multiHunk).toContainText("padA4");
    await expect(multiHunk).toContainText("padA11");

    const expandedGap1 = multiHunk.locator('[data-diff-expanded-context="src/multi_hunk.ts:1"]');
    const splitGap1OldLines = await expandedGap1
      .locator(".diff-split-cell.left")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-diff-line")));
    const splitGap1NewLines = await expandedGap1
      .locator(".diff-split-cell.right")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-diff-line")));
    expect(splitGap1OldLines).toEqual(["6", "7", "8", "9", "10", "11", "12", "13"]);
    expect(splitGap1NewLines).toEqual(["6", "7", "8", "9", "10", "11", "12", "13"]);

    // 3. Per-line commenting in Side-by-Side mode: old (.del), new (.add), and expanded context line.
    const commentForm = diffPane.locator("[data-diff-comment-form]");

    const splitDelCell = multiHunk.locator(".diff-split-cell.del").first();
    await splitDelCell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Keep old constant documented");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const splitAddCell = multiHunk.locator(".diff-split-cell.add").first();
    await splitAddCell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Verify new constant value");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const splitExpandedCell = expandedGap1.locator(".diff-split-cell.right").first();
    await expect(splitExpandedCell).toHaveAttribute("data-diff-line", "6");
    await splitExpandedCell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Check expanded split context");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // Switch to Unified mode: verify expanded context line numbers and commenting on expanded context line.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="unified"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await expect(multiHunk).toContainText("padA4");
    await expect(multiHunk).toContainText("padB4");
    const unifiedGap1Lines = await expandedGap1
      .locator(".diff-line.ctx")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-diff-line")));
    expect(unifiedGap1Lines).toEqual(["6", "7", "8", "9", "10", "11", "12", "13"]);

    const unifiedExpandedLine = expandedGap1.locator(".diff-line.ctx").first();
    await unifiedExpandedLine.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Check expanded unified context");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // Switch back to Split and unmaximize right sidebar to verify all 4 reference chips in the composer.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="split"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");
    await zoomBtn.click();

    const chips = composer.locator(".chip");
    await expect(chips).toHaveCount(4);
    await expect(chips.nth(0)).toContainText("src/multi_hunk.ts");
    await expect(chips.nth(0)).toContainText("old L");
    await expect(chips.nth(1)).toContainText("src/multi_hunk.ts");
    await expect(chips.nth(1)).toContainText("new L");
    await expect(chips.nth(2)).toContainText("src/multi_hunk.ts");
    await expect(chips.nth(2)).toContainText("new L6");
    await expect(chips.nth(3)).toContainText("src/multi_hunk.ts");
    await expect(chips.nth(3)).toContainText("ctx L6");

    // 4. Narrow width (760x520) automatically falls back to Unified while preserving Split preference.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(diffViewer).toHaveAttribute("data-diff-preferred-mode", "split");
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await expect(diffViewer).toHaveAttribute("data-diff-narrow-fallback", "true");
    await expect(diffPane.locator("[data-diff-split-table]")).toHaveCount(0);
    await expect(multiHunk).toContainText("padA4");

    if (evidenceDir) {
      await scroller.evaluate((el) => {
        el.scrollTop = 65;
      });
      await page.screenshot({ path: join(evidenceDir, "f2-narrow.png") });
    }

    // Widening back and maximizing restores Split mode automatically.
    await page.setViewportSize({ width: 1340, height: 870 });
    await zoomBtn.click();
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");
    await expect(diffViewer).toHaveAttribute("data-diff-narrow-fallback", "false");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("F3: preset comparison menu, .workspaces/* selector with context expansion, and inline invalid revspec recovery", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-f3-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const runJj = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const res = spawnSync("jj", ["--no-pager", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`jj ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }
  };

  try {
    repo = await createFixtureRepo();
    // Anchor trunk() to a real local `origin` remote (`main@origin`), create a parent commit,
    // advance trunk with an upstream commit after branch-off, then create a fresh working copy (@)
    // on top of parent commit.
    const originDir = join(runtimeDir, "origin.git");
    await mkdir(originDir, { recursive: true });
    const gitInit = spawnSync("git", ["init", "--bare", originDir], {
      env: repo.jjEnv,
      encoding: "utf8",
    });
    if (gitInit.status !== 0) {
      throw new Error(`git init --bare failed: ${gitInit.stderr || gitInit.stdout}`);
    }
    runJj(["git", "remote", "add", "origin", originDir], repo.repoDir, repo.jjEnv);
    runJj(["bookmark", "create", "main", "-r", "@-"], repo.repoDir, repo.jjEnv);
    runJj(
      ["config", "set", "--repo", 'revset-aliases."trunk()"', "main"],
      repo.repoDir,
      repo.jjEnv,
    );
    await writeFile(
      join(repo.repoDir, "src", "parent_commit.ts"),
      "export const fromParent = true;\n",
    );
    runJj(["commit", "-m", "parent commit"], repo.repoDir, repo.jjEnv);
    const parentChangeId = spawnSync(
      "jj",
      ["--no-pager", "log", "--no-graph", "-r", "@-", "-T", "change_id"],
      { cwd: repo.repoDir, env: repo.jjEnv, encoding: "utf8" },
    ).stdout.trim();

    // Advance trunk (`main` / `main@origin`) with an upstream file after branch-off so trunk()..@ regression is tested.
    runJj(["new", "main", "-m", "upstream advance"], repo.repoDir, repo.jjEnv);
    await writeFile(
      join(repo.repoDir, "src", "upstream_only.ts"),
      "export const fromUpstream = true;\n",
    );
    runJj(["bookmark", "set", "main", "-r", "@"], repo.repoDir, repo.jjEnv);
    runJj(["git", "push", "--bookmark", "main"], repo.repoDir, repo.jjEnv);

    // Return to a working copy on top of parent commit and add an unsnapshotted file.
    runJj(["new", parentChangeId], repo.repoDir, repo.jjEnv);
    await writeFile(
      join(repo.repoDir, "src", "wc_latest.ts"),
      "export const fromWorkingCopy = true;\n",
    );

    // Put .workspaces/a on top of main and make edits (including multi-hunk) so workspace switching + context expansion are verified.
    runJj(["new", "main"], repo.workspaces.a, repo.jjEnv);
    await writeFile(
      repo.files.workspaceANotes,
      "# Notes (workspace a)\n\nStatus: draft-ws-a\n",
    );
    const wsAMultiPath = join(repo.workspaces.a, "src", "multi_hunk.ts");
    const wsAMultiRaw = await readFile(wsAMultiPath, "utf8");
    const wsAMultiUpdated = wsAMultiRaw
      .replace("alpha-base", "alpha-ws-a")
      .replace("beta-base", "beta-ws-a");
    await writeFile(wsAMultiPath, wsAMultiUpdated);

    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0f3dif-presets",
        "--title",
        "F3 Preset Diff",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    // Intercept the bridge WebSocket so we can deterministically pause a workspace-switch
    // `get_vcs_diff` RPC and verify stale-document identity & comment guarding while loading.
    let holdNextWorkspaceDiff = false;
    let releaseWorkspaceDiff: (() => void) | null = null;
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message === "string" && holdNextWorkspaceDiff) {
          try {
            const parsed = JSON.parse(message);
            if (parsed?.req?.type === "get_vcs_diff" && parsed?.req?.workspace === "a") {
              holdNextWorkspaceDiff = false;
              const held = message;
              releaseWorkspaceDiff = () => server.send(held);
              return;
            }
          } catch {
            // Ignore non-JSON frames.
          }
        }
        server.send(message);
      });
      server.onMessage((message) => {
        ws.send(message);
      });
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator("aside").getByRole("button", { name: /F3 Preset Diff/ }).first().click();
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();
    const diffPane = page.locator('[data-pane="jj"]');
    const presetSelect = diffPane.locator("[data-diff-preset]");
    const workspaceSelect = diffPane.locator("[data-diff-workspace]");
    const revInput = diffPane.locator(".jj-rev-input");

    await expect(presetSelect).toBeVisible({ timeout: 15_000 });
    await expect(workspaceSelect).toBeVisible({ timeout: 15_000 });

    // 1. Default preset: Working copy (@) shows only src/wc_latest.ts.
    await expect(presetSelect).toHaveValue("working_copy");
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/parent_commit.ts"]')).toHaveCount(0);

    // 2. Preset: Parent..@ (@-..@).
    await presetSelect.selectOption("parent_to_wc");
    await expect(revInput).toHaveValue("@-..@");
    await expect(diffPane.locator(".diff-spec-label")).toHaveText("--from @- --to @");
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/parent_commit.ts"]')).toHaveCount(0);

    // 3. Preset: Branch (trunk()..@) diffs from fork_point(trunk() | @) to @,
    //    including both parent_commit.ts and wc_latest.ts WITHOUT showing upstream_only.ts as deleted.
    await presetSelect.selectOption("trunk_to_wc");
    await expect(revInput).toHaveValue("trunk()..@");
    await expect(diffPane.locator(".diff-spec-label")).toHaveText("fork_point(trunk() | @)..@");
    await expect(diffPane.locator('[data-diff-file-item="src/parent_commit.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/upstream_only.ts"]')).toHaveCount(0);

    // 3b. Custom revset (-r) keeps `main..@` as a revset (no spurious upstream deletion)
    //     and marks it snapshot-only since it reads the last JJ snapshot.
    await presetSelect.selectOption("custom");
    await revInput.fill("main..@");
    await diffPane.getByRole("button", { name: "Compare" }).click();
    await expect(diffPane.locator(".diff-spec-label")).toHaveText("-r main..@ · last JJ snapshot");
    await expect(diffPane.locator("[data-diff-toolbar]")).toHaveAttribute(
      "data-diff-snapshot-only",
      "true",
    );
    await expect(diffPane.locator('[data-diff-file-item="src/parent_commit.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/upstream_only.ts"]')).toHaveCount(0);

    // 3c. Custom explicit endpoints (--from / --to) compares trees directly, showing upstream_only.ts as deleted.
    await presetSelect.selectOption("custom_range");
    const fromInput = diffPane.locator("[data-diff-from-input]");
    const toInput = diffPane.locator("[data-diff-to-input]");
    await expect(fromInput).toBeVisible();
    await expect(toInput).toBeVisible();
    await fromInput.fill("trunk()");
    await toInput.fill("@");
    await diffPane.getByRole("button", { name: "Compare" }).click();
    await expect(diffPane.locator(".diff-spec-label")).toHaveText("--from trunk() --to @");
    await expect(diffPane.locator('[data-diff-file-item="src/upstream_only.ts"]')).toBeVisible();
    await expect(
      diffPane.locator('[data-diff-file="src/upstream_only.ts"] [data-diff-status="deleted"]'),
    ).toBeVisible();

    // 4. Switch to .workspaces/a while holding the RPC in flight:
    //    verify stale repo-root content NEVER adopts .workspaces/a identity or allows commenting.
    await presetSelect.selectOption("working_copy");
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "");
    await expect(diffPane.locator('[data-diff-file="src/wc_latest.ts"]')).toBeVisible();

    holdNextWorkspaceDiff = true;
    await workspaceSelect.selectOption("a");
    await expect.poll(() => releaseWorkspaceDiff !== null).toBe(true);

    // While .workspaces/a diff is in flight, stale document remains bound to repo root (""),
    // shows the loading indicator, and disables comment triggers.
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "true");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "");
    await expect(diffPane.locator("[data-diff-loading-indicator]")).toBeVisible();
    await expect(diffPane.locator("[data-diff-active-workspace]")).toHaveCount(0);
    const staleLine = diffPane
      .locator('[data-diff-file="src/wc_latest.ts"] .diff-line.add')
      .first();
    await expect(staleLine).not.toHaveAttribute("data-origin", /\.workspaces\/a/);
    const staleCommentBtn = staleLine.locator("[data-diff-comment-btn]");
    await expect(staleCommentBtn).toBeDisabled();
    await staleCommentBtn.click({ force: true });
    await expect(diffPane.locator("[data-diff-comment-form]")).toHaveCount(0);

    // Release the workspace diff RPC and verify .workspaces/a loads cleanly.
    releaseWorkspaceDiff!();
    releaseWorkspaceDiff = null;
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(workspaceSelect).toHaveValue("a");
    await expect(diffPane.locator('[data-diff-file-item="notes.md"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/multi_hunk.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toHaveCount(0);

    const wsMulti = diffPane.locator('[data-diff-file="src/multi_hunk.ts"]');
    await expect(wsMulti).toContainText("alpha-ws-a");
    await expect(wsMulti).not.toContainText("padA4");
    const wsGap1 = wsMulti.locator('[data-diff-expand-all="src/multi_hunk.ts:1"]');
    await expect(wsGap1).toContainText("Expand all (8 lines)");
    await wsGap1.click();
    await expect(wsGap1).toHaveCount(0);
    await expect(wsMulti).toContainText("padA4");

    // 4b. Workspace-scoped line comment includes .workspaces/a in reference chip and origin.
    const wsAddLine = wsMulti.locator(".diff-line.add").first();
    await expect(wsAddLine).toHaveAttribute("data-origin", /\.workspaces\/a/);
    await wsAddLine.locator("[data-diff-comment-btn]").click({ force: true });
    const commentForm = diffPane.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Verify workspace a edit");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);
    const wsRefChip = page.locator("[data-composer] .chip").first();
    await expect(wsRefChip).toContainText(".workspaces/a/src/multi_hunk.ts");

    // 4c. Compact comparison controls at 760x520 keep the first diff file header well above y=260
    // while .workspaces/a is selected with 2 changed files in the file list, and the Compose button
    // never overlaps any visible .diff-file-head or .diff-counts at top or bottom scroll.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(workspaceSelect).toHaveValue("a");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(diffPane.locator("[data-diff-file-item]")).toHaveCount(2);
    const composeBtn = page.locator("[data-floating-composer-toggle]");
    await expect(composeBtn).toBeVisible();
    const scroller = diffPane.locator(".scroll.document");

    const assertNoComposeOverlap = async () => {
      const fabBox = await composeBtn.boundingBox();
      const scrollerBox = await scroller.boundingBox();
      expect(fabBox).toBeTruthy();
      expect(scrollerBox).toBeTruthy();
      // The scroll viewport itself must end cleanly above the Compose button.
      expect(scrollerBox!.y + scrollerBox!.height).toBeLessThanOrEqual(fabBox!.y + 1);

      const rectsIntersect = (
        a: { x: number; y: number; width: number; height: number },
        b: { x: number; y: number; width: number; height: number },
      ) =>
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y;

      for (const selector of [".diff-file-head", ".diff-file-head .diff-counts"]) {
        const items = diffPane.locator(selector);
        const count = await items.count();
        expect(count).toBeGreaterThan(0);
        for (let i = 0; i < count; i += 1) {
          const box = await items.nth(i).boundingBox();
          if (!box) continue;
          // Intersect with scroller viewport to test the actually visible portion.
          const visTop = Math.max(box.y, scrollerBox!.y);
          const visBottom = Math.min(box.y + box.height, scrollerBox!.y + scrollerBox!.height);
          if (visBottom <= visTop) continue;
          const visibleRect = {
            x: box.x,
            y: visTop,
            width: box.width,
            height: visBottom - visTop,
          };
          expect(rectsIntersect(visibleRect, fabBox!)).toBe(false);
        }
      }
    };

    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    const firstFileHeadBox = await diffPane.locator(".diff-file-head").first().boundingBox();
    expect(firstFileHeadBox).toBeTruthy();
    expect(firstFileHeadBox!.y).toBeLessThan(260);
    await assertNoComposeOverlap();

    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await assertNoComposeOverlap();
    await page.setViewportSize({ width: 1340, height: 870 });

    // 4d. Deleting the selected workspace on disk reconciles the selector cleanly back to Repo root.
    await rm(repo.workspaces.a, { recursive: true, force: true });
    await workspaceSelect.focus();
    await expect(workspaceSelect).toHaveValue("", { timeout: 10_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "");
    await expect(diffPane.locator("[data-diff-error]")).toHaveCount(0);
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();

    // 5. Invalid revspec shows inline JJ error without blanking the toolbar, and selecting a preset recovers.
    await presetSelect.selectOption("custom");
    await revInput.fill("nonexistent_rev_xyz..@");
    await diffPane.getByRole("button", { name: "Compare" }).click();

    const errorBanner = diffPane.locator("[data-diff-error]");
    await expect(errorBanner).toBeVisible({ timeout: 10_000 });
    await expect(errorBanner).toContainText("nonexistent_rev_xyz");
    await expect(presetSelect).toBeVisible();
    await expect(workspaceSelect).toBeVisible();

    await presetSelect.selectOption("working_copy");
    await expect(errorBanner).toHaveCount(0);
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("H4: binary file badge/body, >50 file cap, Expand all gap, mode-agnostic comment draft, and per-file preview limits", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h4-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const runJj = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const res = spawnSync("jj", ["--no-pager", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`jj ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }
  };

  try {
    repo = await createFixtureRepo();

    // Commit a 62-line file so we can create a 54-line gap between two hunks in @.
    const baseMediumLines = Array.from(
      { length: 62 },
      (_, idx) => `export const gapLine${idx + 1} = ${idx + 1};`,
    );
    const mediumPath = join(repo.repoDir, "src", "medium_gap.ts");
    await writeFile(mediumPath, `${baseMediumLines.join("\n")}\n`);
    runJj(["commit", "-m", "add medium_gap fixture"], repo.repoDir, repo.jjEnv);

    // Edit line 1 and line 62 so hunk 1 covers lines 1..4 and hunk 2 covers lines 59..62 (54-line hidden gap).
    const editedMediumLines = [...baseMediumLines];
    editedMediumLines[0] = "export const gapLine1 = 101; // edited";
    editedMediumLines[61] = "export const gapLine62 = 162; // edited";
    await writeFile(mediumPath, `${editedMediumLines.join("\n")}\n`);

    // Add a binary file with NUL bytes so git diff emits `Binary files ... differ`.
    await mkdir(join(repo.repoDir, "assets"), { recursive: true });
    await writeFile(
      join(repo.repoDir, "assets", "pixel.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02, 0xff]),
    );

    // Add 53 small files so total changed files = 55 (> 50 initial file cap).
    const batchDir = join(repo.repoDir, "batch");
    await mkdir(batchDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 53 }, (_, i) =>
        writeFile(
          join(batchDir, `file_${String(i).padStart(2, "0")}.txt`),
          `batch file ${i}\n`,
        ),
      ),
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
        "0h4dif-hardening",
        "--title",
        "H4 Diff Hardening",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator("aside").getByRole("button", { name: /H4 Diff Hardening/ }).first().click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();
    const diffPane = page.locator('[data-pane="jj"]');
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });

    // Maximize right sidebar so Split mode has >600px container width.
    await page.locator("[data-right-sidebar-zoom]").click();

    // 1. >50 file list cap: initially only 50 file cards mount, with a "Show N more files" button.
    await expect(diffPane.locator("[data-diff-file-item]")).toHaveCount(55);
    await expect(diffPane.locator("[data-diff-file]")).toHaveCount(50);
    const showMoreBtn = diffPane.locator("[data-diff-show-more-files]");
    await expect(showMoreBtn).toBeVisible();
    await expect(showMoreBtn).toContainText("Show 5 more files");
    await showMoreBtn.click();
    await expect(diffPane.locator("[data-diff-file]")).toHaveCount(55);
    await expect(diffPane.locator("[data-diff-more-files]")).toHaveCount(0);

    // 2. Binary file renders "Binary" badge and explicit binary body instead of empty +0 -0.
    const binaryNavItem = diffPane.locator('[data-diff-file-item="assets/pixel.bin"]');
    await expect(binaryNavItem.locator("[data-diff-binary-badge]")).toHaveText("Binary");
    const binaryCard = diffPane.locator('[data-diff-file="assets/pixel.bin"]');
    await expect(binaryCard.locator("[data-diff-binary-badge]")).toHaveText("Binary");
    await expect(binaryCard.locator('[data-diff-binary-body="assets/pixel.bin"]')).toContainText(
      "Binary file",
    );

    // 3. "Expand all" button next to 20-line step button for <=200-line gap.
    const mediumCard = diffPane.locator('[data-diff-file="src/medium_gap.ts"]');
    await expect(mediumCard).toBeVisible();
    const stepExpandBtn = mediumCard.locator('[data-diff-expand="src/medium_gap.ts:1"]');
    const expandAllBtn = mediumCard.locator('[data-diff-expand-all="src/medium_gap.ts:1"]');
    await expect(stepExpandBtn).toContainText("Show 20 more lines");
    await expect(expandAllBtn).toContainText("Expand all (54 lines)");
    await expandAllBtn.click();
    await expect(stepExpandBtn).toHaveCount(0);
    await expect(expandAllBtn).toHaveCount(0);
    await expect(mediumCard).toContainText("gapLine30");

    // 4. Mode-agnostic inline comment key preserves open comment form + draft across
    //    Unified <-> Split toggle and narrow (<600px) resize fallback.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="unified"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");

    const addedLine = mediumCard.locator(".diff-line.add").first();
    await addedLine.locator("[data-diff-comment-btn]").click({ force: true });
    const commentForm = diffPane.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Keep draft across mode switches");

    await clickDiffOption(diffPane, '[data-diff-mode-btn="split"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");
    await expect(commentForm).toBeVisible();
    await expect(commentForm.locator("textarea")).toHaveValue("Keep draft across mode switches");

    // Verify at 1340x870 maximized that the remounted comment form scrolls cleanly above the
    // floating Compose button so neither "Cancel" nor "Add to prompt" is obscured, and
    // clicking Cancel closes the form instead of hitting the floating Compose button.
    const floatingComposeBtn = page.locator("[data-floating-composer-toggle]");
    await expect(floatingComposeBtn).toBeVisible();
    const assertCommentActionsHittable = async () => {
      const addBtn = commentForm.getByRole("button", { name: "Add to prompt" });
      const cancelBtn = commentForm.getByRole("button", { name: "Cancel" });
      await expect
        .poll(async () => {
          const [addHit, cancelHit] = await Promise.all([
            addBtn.evaluate((el) => {
              const r = el.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return !!hit && el.contains(hit);
            }),
            cancelBtn.evaluate((el) => {
              const r = el.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return !!hit && el.contains(hit);
            }),
          ]);
          return addHit && cancelHit;
        })
        .toBe(true);
    };
    await assertCommentActionsHittable();
    await commentForm.getByRole("button", { name: "Cancel" }).click();
    await expect(commentForm).toHaveCount(0);
    await expect(floatingComposeBtn).toBeVisible();

    // Re-open in Unified and switch to Split to continue draft preservation across narrow/wide resize.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="unified"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await addedLine.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Keep draft across mode switches");
    await clickDiffOption(diffPane, '[data-diff-mode-btn="split"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");
    await expect(commentForm).toBeVisible();
    await expect(commentForm.locator("textarea")).toHaveValue("Keep draft across mode switches");
    await assertCommentActionsHittable();

    // Narrow viewport triggers auto-Unified fallback while preserving draft.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await expect(commentForm).toBeVisible();
    await expect(commentForm.locator("textarea")).toHaveValue("Keep draft across mode switches");
    await expect
      .poll(async () => {
        const [formBox, scrollerBox] = await Promise.all([
          commentForm.boundingBox(),
          diffViewer.boundingBox(),
        ]);
        if (!formBox || !scrollerBox) return false;
        return (
          formBox.y >= scrollerBox.y - 1 &&
          formBox.y + formBox.height <= scrollerBox.y + scrollerBox.height + 1 &&
          formBox.y >= 0 &&
          formBox.y + formBox.height <= 520
        );
      })
      .toBe(true);

    // Widening restores Split mode while still preserving draft.
    await page.setViewportSize({ width: 1340, height: 870 });
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");
    await expect(commentForm).toBeVisible();
    await expect(commentForm.locator("textarea")).toHaveValue("Keep draft across mode switches");

    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // Unmaximize right sidebar to verify reference chip in composer.
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(composer.locator(".chip").first()).toContainText("src/medium_gap.ts");

    // A generated file must leave the rest of the review available.
    const hugePath = join(repo.repoDir, "assets", "huge_generated.txt");
    await writeFile(hugePath, `${"x".repeat(1023)}\n`.repeat(4600));
    await diffPane.getByRole("button", { name: "Compare" }).click();
    const preview = diffPane.locator('[data-diff-truncated="assets/huge_generated.txt"]');
    await expect(preview).toContainText("256 KiB", { timeout: 15_000 });
    await expect(diffPane.locator('[data-diff-file-item="assets/pixel.bin"]')).toBeVisible();

    await rm(hugePath, { force: true });
    await diffPane.getByRole("button", { name: "Compare" }).click();
    await expect(preview).toHaveCount(0);
    await expect(diffPane.locator('[data-diff-file-item="assets/pixel.bin"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("H4: old-side context comment anchor, same-row Split side switching, and Expand all gap boundaries (1, 20, 21, 200, 201)", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h4-boundaries-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const runJj = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const res = spawnSync("jj", ["--no-pager", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`jj ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }
  };

  try {
    repo = await createFixtureRepo();

    // 1. Fixture file with unequal old_line / new_line on a context line:
    //    inserting a line before line 1 shifts old line 2 to new line 3.
    const shiftPath = join(repo.repoDir, "src", "shifted_ctx.ts");
    await writeFile(
      shiftPath,
      [
        "export const line1 = 1;",
        "export const anchorCtxLine = 2;",
        "export const line3 = 3;",
        "export const line4 = 4;",
        "",
      ].join("\n"),
    );

    // 2. Gap boundary fixture files:
    //    With 3 lines of unified context, editing line 1 and line N produces
    //    hunk 1 (1..4) and hunk 2 ((N-3)..N), leaving a hidden gap of exactly N - 8 lines.
    const gapSizes = [1, 20, 21, 200, 201] as const;
    for (const gapSize of gapSizes) {
      const total = gapSize + 8;
      const lines = Array.from(
        { length: total },
        (_, idx) => `export const g${gapSize}_line${idx + 1} = ${idx + 1};`,
      );
      await writeFile(
        join(repo.repoDir, "src", `gap_${String(gapSize).padStart(3, "0")}.ts`),
        `${lines.join("\n")}\n`,
      );
    }

    runJj(["commit", "-m", "add shifted_ctx and gap boundary fixtures"], repo.repoDir, repo.jjEnv);

    // Edit shifted_ctx.ts to prepend one line so context line `anchorCtxLine` has old_line=2, new_line=3.
    await writeFile(
      shiftPath,
      [
        "export const insertedHeader = 0;",
        "export const line1 = 1;",
        "export const anchorCtxLine = 2;",
        "export const line3 = 3;",
        "export const line4 = 4;",
        "",
      ].join("\n"),
    );

    // Edit first and last line of each gap boundary file.
    for (const gapSize of gapSizes) {
      const total = gapSize + 8;
      const lines = Array.from(
        { length: total },
        (_, idx) => `export const g${gapSize}_line${idx + 1} = ${idx + 1};`,
      );
      lines[0] = `export const g${gapSize}_line1 = 1001; // edited`;
      lines[total - 1] = `export const g${gapSize}_line${total} = 2002; // edited`;
      await writeFile(
        join(repo.repoDir, "src", `gap_${String(gapSize).padStart(3, "0")}.ts`),
        `${lines.join("\n")}\n`,
      );
    }

    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        repo.repoDir,
        "--session-id",
        "0h4bnd-checks",
        "--title",
        "H4 Boundary Checks",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator("aside").getByRole("button", { name: /H4 Boundary Checks/ }).first().click();
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();
    const diffPane = page.locator('[data-pane="jj"]');
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });

    // Maximize right sidebar so Split mode has >600px container width.
    await page.locator("[data-right-sidebar-zoom]").click();

    // A. Verify old-side context anchor (old L2, while new side is L3) is preserved when
    //    resizing narrow into Unified fallback and submitting the comment there.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="split"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");

    const shiftCard = diffPane.locator('[data-diff-file="src/shifted_ctx.ts"]');
    await expect(shiftCard).toBeVisible();

    // Confirm the context row has old_line=2 on left and new_line=3 on right.
    const oldL2Cell = shiftCard.locator(
      '.diff-split-cell.left.ctx[data-diff-side="old"][data-diff-line="2"]',
    );
    await expect(oldL2Cell).toBeVisible();
    await expect(oldL2Cell).toContainText("anchorCtxLine");
    const pairedNewL3Cell = shiftCard.locator(
      '.diff-split-cell.right.ctx[data-diff-side="new"][data-diff-line="3"]',
    );
    await expect(pairedNewL3Cell).toContainText("anchorCtxLine");

    await oldL2Cell.locator("[data-diff-comment-btn]").click({ force: true });
    const commentForm = shiftCard.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("textarea").fill("Preserve old L2 anchor across resize");

    // Resize narrow so DiffViewer falls back to Unified mode while form is open.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await expect(commentForm).toBeVisible();
    await expect(commentForm.locator("textarea")).toHaveValue("Preserve old L2 anchor across resize");
    await expect(commentForm.locator("textarea")).toHaveAttribute(
      "aria-label",
      /src\/shifted_ctx\.ts \(old L2 · /,
    );
    await expect
      .poll(async () => {
        const [formBox, scrollerBox] = await Promise.all([
          commentForm.boundingBox(),
          diffViewer.boundingBox(),
        ]);
        if (!formBox || !scrollerBox) return false;
        return (
          formBox.y >= scrollerBox.y - 1 &&
          formBox.y + formBox.height <= scrollerBox.y + scrollerBox.height + 1 &&
          formBox.y >= 0 &&
          formBox.y + formBox.height <= 520
        );
      })
      .toBe(true);

    // Submit while in Unified fallback and assert the exact original old L2 anchor was saved in the unified store & Review Tray.
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const storedRefs = await page.evaluate(() => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith("pt:references:")) {
          return JSON.parse(localStorage.getItem(k) || "[]") as Array<{
            title: string;
            anchor: string;
            note: string;
            text: string;
          }>;
        }
      }
      return [];
    });
    expect(storedRefs).toHaveLength(1);
    expect(storedRefs[0]!.anchor).toContain("src/shifted_ctx.ts old L2");
    expect(storedRefs[0]!.title).toContain("src/shifted_ctx.ts (old L2 · ");
    expect(storedRefs[0]!.note).toBe("Preserve old L2 anchor across resize");
    expect(storedRefs[0]!.text).toContain("anchorCtxLine");

    // Restore wide viewport (back to Split mode) for same-row side-switch and gap boundary checks.
    await page.setViewportSize({ width: 1340, height: 870 });
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");

    // A2. Direct side switch on a Split context row (old L2 -> paired new L3 without closing).
    await oldL2Cell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    const ctxCommentInput = commentForm.locator("textarea");
    await expect(ctxCommentInput).toHaveAttribute(
      "aria-label",
      /src\/shifted_ctx\.ts \(old L2 · /,
    );
    await expect(ctxCommentInput).toBeFocused();
    await ctxCommentInput.fill("Draft on old L2");

    await pairedNewL3Cell.hover();
    await pairedNewL3Cell.locator("[data-diff-comment-btn]").click();
    await expect(commentForm).toBeVisible();
    await expect(ctxCommentInput).toHaveAttribute(
      "aria-label",
      /src\/shifted_ctx\.ts \(new L3 · /,
    );
    await expect(ctxCommentInput).toHaveValue("");
    await expect(ctxCommentInput).toBeFocused();
    await page.keyboard.type("note: switched to new L3 on context row");
    await expect(ctxCommentInput).toHaveValue("note: switched to new L3 on context row");
    await expect(diffPane.locator('[data-active-hunk="true"]')).toHaveCount(0);
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // A3. Direct side switch on a Split replacement row (old del L1 -> paired new add L1 without closing).
    const gap1Card = diffPane.locator('[data-diff-file="src/gap_001.ts"]');
    const gap1ReplaceRow = gap1Card.locator("[data-diff-split-row]").first();
    const gap1DelCell = gap1ReplaceRow.locator(
      '.diff-split-cell.left.del[data-diff-side="old"][data-diff-line="1"]',
    );
    const gap1AddCell = gap1ReplaceRow.locator(
      '.diff-split-cell.right.add[data-diff-side="new"][data-diff-line="1"]',
    );
    await expect(gap1DelCell).toContainText("g1_line1 = 1;");
    await expect(gap1AddCell).toContainText("g1_line1 = 1001; // edited");

    const gap1Form = gap1Card.locator("[data-diff-comment-form]");
    const gap1CommentInput = gap1Form.locator("textarea");
    await gap1DelCell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(gap1Form).toBeVisible();
    await expect(gap1CommentInput).toHaveAttribute(
      "aria-label",
      /src\/gap_001\.ts \(old L1 · /,
    );
    await expect(gap1CommentInput).toBeFocused();
    await gap1CommentInput.fill("Draft on deleted line");

    await gap1AddCell.hover();
    await gap1AddCell.locator("[data-diff-comment-btn]").click();
    await expect(gap1Form).toBeVisible();
    await expect(gap1CommentInput).toHaveAttribute(
      "aria-label",
      /src\/gap_001\.ts \(new L1 · /,
    );
    await expect(gap1CommentInput).toHaveValue("");
    await expect(gap1CommentInput).toBeFocused();
    await page.keyboard.type("note: switched to new L1 on replacement row");
    await expect(gap1CommentInput).toHaveValue("note: switched to new L1 on replacement row");
    await expect(diffPane.locator('[data-active-hunk="true"]')).toHaveCount(0);
    await gap1Form.getByRole("button", { name: "Add to prompt" }).click();
    await expect(gap1Form).toHaveCount(0);

    const allCapturedRefs = await page.evaluate(() => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith("pt:references:")) {
          return JSON.parse(localStorage.getItem(k) || "[]") as Array<{
            title: string;
            anchor: string;
            note: string;
            text: string;
          }>;
        }
      }
      return [];
    });
    expect(allCapturedRefs).toHaveLength(3);
    expect(allCapturedRefs[1]!.anchor).toContain("src/shifted_ctx.ts new L3");
    expect(allCapturedRefs[1]!.title).toContain("src/shifted_ctx.ts (new L3 · ");
    expect(allCapturedRefs[1]!.note).toBe("note: switched to new L3 on context row");
    expect(allCapturedRefs[1]!.text).toContain("anchorCtxLine");

    expect(allCapturedRefs[2]!.anchor).toContain("src/gap_001.ts new L1");
    expect(allCapturedRefs[2]!.title).toContain("src/gap_001.ts (new L1 · ");
    expect(allCapturedRefs[2]!.note).toBe("note: switched to new L1 on replacement row");
    expect(allCapturedRefs[2]!.text).toContain("g1_line1 = 1001; // edited");
    expect(allCapturedRefs[2]!.text).not.toContain("g1_line1 = 1;");

    // B. Verify Expand all boundaries for gaps of 1, 20, 21, 200, and 201 lines.
    // Gap 1: only "Expand all (1 line)" (no 20-line step button), expands in one click.
    await expect(gap1Card.locator('[data-diff-expand="src/gap_001.ts:1"]')).toHaveCount(0);
    const gap1All = gap1Card.locator('[data-diff-expand-all="src/gap_001.ts:1"]');
    await expect(gap1All).toHaveText("Expand all (1 line)");
    await gap1All.click();
    await expect(gap1All).toHaveCount(0);
    await expect(gap1Card).toContainText("g1_line5");

    // Gap 20: only "Expand all (20 lines)" (no 20-line step button), expands in one click.
    const gap20Card = diffPane.locator('[data-diff-file="src/gap_020.ts"]');
    await expect(gap20Card.locator('[data-diff-expand="src/gap_020.ts:1"]')).toHaveCount(0);
    const gap20All = gap20Card.locator('[data-diff-expand-all="src/gap_020.ts:1"]');
    await expect(gap20All).toHaveText("Expand all (20 lines)");
    await gap20All.click();
    await expect(gap20All).toHaveCount(0);
    await expect(gap20Card).toContainText("g20_line14");

    // Gap 21: both "Show 20 more lines" and "Expand all (21 lines)".
    const gap21Card = diffPane.locator('[data-diff-file="src/gap_021.ts"]');
    await expect(gap21Card.locator('[data-diff-expand="src/gap_021.ts:1"]')).toHaveText(
      "Show 20 more lines",
    );
    await expect(gap21Card.locator('[data-diff-expand-all="src/gap_021.ts:1"]')).toHaveText(
      "Expand all (21 lines)",
    );

    // Gap 200: both "Show 20 more lines" and "Expand all (200 lines)".
    const gap200Card = diffPane.locator('[data-diff-file="src/gap_200.ts"]');
    await expect(gap200Card.locator('[data-diff-expand="src/gap_200.ts:1"]')).toHaveText(
      "Show 20 more lines",
    );
    await expect(gap200Card.locator('[data-diff-expand-all="src/gap_200.ts:1"]')).toHaveText(
      "Expand all (200 lines)",
    );

    // Gap 201: only "Show 20 more lines" (no "Expand all" button).
    const gap201Card = diffPane.locator('[data-diff-file="src/gap_021.ts"]');
    await expect(gap201Card).toBeVisible();
    const gap201Real = diffPane.locator('[data-diff-file="src/gap_201.ts"]');
    await expect(gap201Real.locator('[data-diff-expand="src/gap_201.ts:1"]')).toHaveText(
      "Show 20 more lines",
    );
    await expect(gap201Real.locator('[data-diff-expand-all="src/gap_201.ts:1"]')).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("P0/P1: syntax highlighting, word diffs, auto/wrap/whitespace toggles, EOF expansion, tree sidebar, viewed, lockfile auto-collapse, and commit tabs", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-p0p1-diff-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const runJj = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const res = spawnSync("jj", ["--no-pager", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`jj ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    }
  };

  try {
    repo = await createFixtureRepo();

    // Create a clean base bookmark `main` on @-, then make 2 distinct commits + working copy edits
    // so Branch (trunk()..@) has multiple commits for commit tabs testing.
    runJj(["bookmark", "create", "main", "-r", "@-"], repo.repoDir, repo.jjEnv);
    runJj(
      ["config", "set", "--repo", 'revset-aliases."trunk()"', "main"],
      repo.repoDir,
      repo.jjEnv,
    );

    // Base file with 15 lines so editing line 1 leaves trailing EOF lines to expand.
    const eofLines = Array.from(
      { length: 15 },
      (_, idx) => `export const eofLine${idx + 1} = "val_${idx + 1}";`,
    );
    await mkdir(join(repo.repoDir, "src", "nested"), { recursive: true });
    await writeFile(
      join(repo.repoDir, "src", "nested", "sample.ts"),
      `${eofLines.join("\n")}\n`,
    );
    runJj(["commit", "-m", "feat: add nested sample\n\nDetailed body for commit one."], repo.repoDir, repo.jjEnv);

    // Commit 2: modify line 1 with a partial word change (for word-level diff) and add a lockfile + generated file.
    const editedEofLines = [...eofLines];
    editedEofLines[0] = 'export const eofLine1 = "val_updated_1";';
    await writeFile(
      join(repo.repoDir, "src", "nested", "sample.ts"),
      `${editedEofLines.join("\n")}\n`,
    );
    await writeFile(
      join(repo.repoDir, "Cargo.lock"),
      "# auto-generated lockfile\nversion = 3\n",
    );
    await writeFile(
      join(repo.repoDir, "src", "schema.gen.ts"),
      "export const generated = true;\n",
    );
    runJj(["commit", "-m", "chore: update sample and lockfile"], repo.repoDir, repo.jjEnv);

    // Working copy (@): add one more file.
    await writeFile(
      join(repo.repoDir, "src", "wc_extra.ts"),
      'export const greeting = "hello world";\n',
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
        "0p0p1-diff-ux",
        "--title",
        "P0P1 Diff UX",
        "--scenario",
        "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.locator("aside").getByRole("button", { name: /P0P1 Diff UX/ }).first().click();
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="review"]').dblclick();
    const diffPane = page.locator('[data-pane="jj"]');
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });

    // Switch to Branch preset so we get all 3 commits + all files.
    await diffPane.locator("[data-diff-preset]").selectOption("trunk_to_wc");

    // 1. Commit tabs: All + individual commits in range.
    const commitTabs = diffPane.locator("[data-diff-commit-tabs]");
    await expect(commitTabs).toBeVisible({ timeout: 15_000 });
    await expect(commitTabs.locator('[data-diff-commit-tab="all"]')).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const individualTabs = commitTabs.locator('[data-diff-commit-tab]:not([data-diff-commit-tab="all"])');
    const commitTabCount = await individualTabs.count();
    expect(commitTabCount).toBeGreaterThanOrEqual(2);

    // Click the second commit tab ("chore: update sample and lockfile") and verify commit detail + scoped files.
    const updateTab = individualTabs.filter({ hasText: "chore: update sample and lockfile" }).first();
    await updateTab.click();
    await expect(updateTab).toHaveAttribute("aria-selected", "true");
    await expect(diffPane.locator("[data-diff-commit-detail]")).toContainText(
      "chore: update sample and lockfile",
    );

    // 2. Auto-collapse lockfile & generated file.
    await expect(diffPane.locator('[data-diff-file="Cargo.lock"]')).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    await expect(diffPane.locator('[data-diff-file="src/schema.gen.ts"]')).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    await expect(diffPane.locator('[data-diff-file="src/nested/sample.ts"]')).toHaveAttribute(
      "data-collapsed",
      "false",
    );

    // 3. Syntax highlighting + intra-line word-level diff + Word diffs toggle.
    const sampleCard = diffPane.locator('[data-diff-file="src/nested/sample.ts"]');
    await expect(sampleCard.locator(".tok-keyword").first()).toBeVisible({ timeout: 10_000 });
    await expect(sampleCard.locator(".diff-word-add").first()).toBeVisible();
    await expect(sampleCard.locator(".diff-word-del").first()).toBeVisible();

    // Toggling Word diffs off removes .diff-word-add / .diff-word-del.
    await clickDiffOption(diffPane, "[data-diff-word-diff-toggle]");
    await expect(diffViewer).toHaveAttribute("data-diff-word-diffs", "false");
    await expect(sampleCard.locator(".diff-word-add")).toHaveCount(0);
    await clickDiffOption(diffPane, "[data-diff-word-diff-toggle]");
    await expect(sampleCard.locator(".diff-word-add").first()).toBeVisible();

    // 4. Dual old/new line-number gutters in unified mode.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="unified"]');
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    const firstAddLine = sampleCard.locator(".diff-line.add").first();
    await expect(firstAddLine.locator("[data-diff-old-line]")).toHaveCount(1);
    await expect(firstAddLine.locator("[data-diff-new-line]")).toHaveText("1");

    // 5. Trailing EOF context expansion after the last hunk.
    const eofBtn = sampleCard.locator('[data-diff-expand="src/nested/sample.ts:eof"]');
    await expect(eofBtn).toBeVisible();
    await expect(sampleCard).not.toContainText("eofLine15");
    await eofBtn.click();
    await expect(sampleCard).toContainText("eofLine15", { timeout: 10_000 });
    await expect(eofBtn).toHaveCount(0);

    // 6. Auto mode switches to Split when maximized (>= 800px) and Unified when narrow.
    await clickDiffOption(diffPane, '[data-diff-mode-btn="auto"]');
    await expect(diffViewer).toHaveAttribute("data-diff-preferred-mode", "auto");
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");
    await page.locator("[data-right-sidebar-zoom]").click();
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");

    // 7. Wrap toggle (`w` shortcut) & Whitespace toggle.
    await diffPane.locator(".diff-spec-label").click();
    await page.keyboard.press("w");
    await expect(diffViewer).toHaveAttribute("data-diff-wrap", "true");
    await page.keyboard.press("w");
    await expect(diffViewer).toHaveAttribute("data-diff-wrap", "false");

    await clickDiffOption(diffPane, "[data-diff-whitespace-toggle]");
    await expect(diffViewer).toHaveAttribute("data-diff-whitespace", "true");
    await expect(sampleCard.locator(".diff-ws").first()).toBeVisible();
    await clickDiffOption(diffPane, "[data-diff-whitespace-toggle]");
    await expect(sampleCard.locator(".diff-ws")).toHaveCount(0);

    // 8. Hierarchical directory tree sidebar, search filter, `b` toggle, Viewed checkbox, and Open file.
    const sidebar = diffPane.locator("[data-diff-sidebar]");
    await expect(sidebar).toBeVisible();
    await expect(sidebar.locator("[data-diff-tree-dir]").first()).toBeVisible();

    const treeFilter = sidebar.locator("[data-diff-tree-filter]");
    await treeFilter.fill("sample");
    await expect(sidebar.locator("[data-diff-file-item]")).toHaveCount(1);
    await treeFilter.fill("");
    await expect(sidebar.locator("[data-diff-file-item]")).toHaveCount(3);

    // `b` shortcut hides and restores the sidebar.
    await diffPane.locator(".diff-spec-label").click();
    await page.keyboard.press("b");
    await expect(sidebar).toHaveCount(0);
    await page.keyboard.press("b");
    await expect(sidebar).toBeVisible();

    // Viewed checkbox auto-collapses the file card and updates viewed progress.
    const viewedCheckbox = sampleCard.locator('[data-diff-viewed-checkbox="src/nested/sample.ts"]');
    await viewedCheckbox.check();
    await expect(sampleCard).toHaveAttribute("data-collapsed", "true");
    await expect(sidebar.locator("[data-diff-viewed-progress]")).toContainText("1/3 viewed");
    await viewedCheckbox.uncheck();
    await expect(sampleCard).toHaveAttribute("data-collapsed", "false");

    // Clicking `All` commit tab restores the full branch range including src/wc_extra.ts.
    await commitTabs.locator('[data-diff-commit-tab="all"]').click();
    await expect(diffPane.locator('[data-diff-file-item="src/wc_extra.ts"]')).toBeVisible({
      timeout: 15_000,
    });

    // Clicking "Open" opens the file in an editable CodeMirror tab.
    await diffPane.locator('[data-diff-open-file="src/wc_extra.ts"]').click();
    await expect(page.locator(".cm-editor").first()).toBeVisible({ timeout: 10_000 });

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
