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

    await page.getByRole("button", { name: "F1 Diff Viewer", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Open JJ diff tab in the right sidebar.
    const diffLauncher = page.locator('[data-open-pane="jj"]');
    await expect(diffLauncher).toBeVisible();
    await diffLauncher.dblclick();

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
    const collapseAllBtn = diffPane.locator("[data-diff-collapse-all]");
    await expect(collapseAllBtn).toContainText("Collapse all");
    await collapseAllBtn.click();
    await expect(collapseAllBtn).toContainText("Expand all");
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
    await collapseAllBtn.click();
    await expect(hunks).toHaveCount(0);
    await collapseAllBtn.click();
    await expect(collapseAllBtn).toContainText("Collapse all");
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
    await commentForm.locator("input").fill("Check updated constant name");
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

    await page.getByRole("button", { name: "F2 Split Diff", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await page.locator('[data-open-pane="jj"]').dblclick();
    const diffPane = page.locator('[data-pane="jj"]');
    const diffViewer = diffPane.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "unified");

    // 1. In a narrow docked sidebar (<600px), choosing Split auto-falls back to Unified.
    await diffPane.locator('[data-diff-mode-btn="split"]').click();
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
    await page.getByRole("button", { name: "F2 Split Diff", exact: true }).click();
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-preferred-mode", "split");
    await expect(diffViewer).toHaveAttribute("data-diff-effective-mode", "split");

    // 2. Context expansion in src/multi_hunk.ts via get_jj_file_lines.
    // Collapse earlier small files so src/multi_hunk.ts sits directly below the toolbar & file list.
    await diffPane.locator('[data-diff-file-toggle="src/added.ts"]').click();
    await diffPane.locator('[data-diff-file-toggle="src/modified.ts"]').click();

    const multiHunk = diffPane.locator('[data-diff-file="src/multi_hunk.ts"]');
    await expect(multiHunk).toBeVisible();
    await expect(multiHunk).not.toContainText("padA4");
    await expect(multiHunk).not.toContainText("padB4");

    // Expand the second gap first so f2-normal.png shows the toolbar toggle, Hunk 1,
    // the visible "Show 8 more lines" bar for gap 1, Hunk 2, AND expanded context lines together.
    const gap1Btn = multiHunk.locator('[data-diff-expand="src/multi_hunk.ts:1"]');
    const gap2Btn = multiHunk.locator('[data-diff-expand="src/multi_hunk.ts:2"]');
    await expect(gap1Btn).toContainText("Show 8 more lines");
    await expect(gap2Btn).toContainText("Show 8 more lines");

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
    await commentForm.locator("input").fill("Keep old constant documented");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const splitAddCell = multiHunk.locator(".diff-split-cell.add").first();
    await splitAddCell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("input").fill("Verify new constant value");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    const splitExpandedCell = expandedGap1.locator(".diff-split-cell.right").first();
    await expect(splitExpandedCell).toHaveAttribute("data-diff-line", "6");
    await splitExpandedCell.locator("[data-diff-comment-btn]").click({ force: true });
    await expect(commentForm).toBeVisible();
    await commentForm.locator("input").fill("Check expanded split context");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // Switch to Unified mode: verify expanded context line numbers and commenting on expanded context line.
    await diffPane.locator('[data-diff-mode-btn="unified"]').click();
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
    await commentForm.locator("input").fill("Check expanded unified context");
    await commentForm.getByRole("button", { name: "Add to prompt" }).click();
    await expect(commentForm).toHaveCount(0);

    // Switch back to Split and unmaximize right sidebar to verify all 4 reference chips in the composer.
    await diffPane.locator('[data-diff-mode-btn="split"]').click();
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
    // Anchor trunk() to the fixture base commit (@-), create a parent commit, then a fresh working copy (@).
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
    // `get_jj_diff` RPC and verify stale-document identity & comment guarding while loading.
    let holdNextWorkspaceDiff = false;
    let releaseWorkspaceDiff: (() => void) | null = null;
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message === "string" && holdNextWorkspaceDiff) {
          try {
            const parsed = JSON.parse(message);
            if (parsed?.req?.type === "get_jj_diff" && parsed?.req?.workspace === "a") {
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

    await page.getByRole("button", { name: "F3 Preset Diff", exact: true }).click();
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.locator('[data-open-pane="jj"]').dblclick();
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
    await expect(diffPane.locator(".diff-spec-label")).toHaveText("@-..@");
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/parent_commit.ts"]')).toHaveCount(0);

    // 3. Preset: Base..@ (trunk()..@) includes both parent_commit.ts and wc_latest.ts.
    await presetSelect.selectOption("trunk_to_wc");
    await expect(revInput).toHaveValue("trunk()..@");
    await expect(diffPane.locator(".diff-spec-label")).toHaveText("trunk()..@");
    await expect(diffPane.locator('[data-diff-file-item="src/parent_commit.ts"]')).toBeVisible();
    await expect(diffPane.locator('[data-diff-file-item="src/wc_latest.ts"]')).toBeVisible();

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
    const wsGap1 = wsMulti.locator('[data-diff-expand="src/multi_hunk.ts:1"]');
    await expect(wsGap1).toContainText("Show 8 more lines");
    await wsGap1.click();
    await expect(wsGap1).toHaveCount(0);
    await expect(wsMulti).toContainText("padA4");

    // 4b. Workspace-scoped line comment includes .workspaces/a in reference chip and origin.
    const wsAddLine = wsMulti.locator(".diff-line.add").first();
    await expect(wsAddLine).toHaveAttribute("data-origin", /\.workspaces\/a/);
    await wsAddLine.locator("[data-diff-comment-btn]").click({ force: true });
    const commentForm = diffPane.locator("[data-diff-comment-form]");
    await expect(commentForm).toBeVisible();
    await commentForm.locator("input").fill("Verify workspace a edit");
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
