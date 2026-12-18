import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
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
