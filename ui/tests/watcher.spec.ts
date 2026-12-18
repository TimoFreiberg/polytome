import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;

async function startHost(stateDir: string, dataDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const lines = createInterface({ input: child.stdout! });
  let timer: NodeJS.Timeout | undefined;
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(([code]) => { throw new Error(`pt-headless-host exited (${code})`); }),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("host timeout")), 15_000); }),
    ]);
    return { child, bootUrl: String(line) };
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
  }
}

test("C3: file watcher auto-reloads clean files preserving scroll, shows dirty banner (Keep mine & Reload), and updates FileTree on create/delete", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-c3-watcher-"));
  const dataDir = join(runtimeDir, "data"), stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const makeLines = (tag: string) =>
      Array.from({ length: 70 }, (_, i) => `export const row_${i + 1} = "${tag}-${i + 1}";`).join("\n") + "\n";
    const watchedFilePath = join(repo.repoDir, "src", "watched.ts");
    await writeFile(watchedFilePath, makeLines("INITIAL"));
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    await page.locator('[data-open-pane="files"]').click();
    const tree = page.locator("[data-file-tree]");
    await expect(tree).toBeVisible();
    await tree.locator('[data-tree-key="src"]').click();
    await expect(tree.locator('[data-tree-key="src/watched.ts"]')).toBeVisible();

    // 1. FileTree auto-updates on external file create & delete inside expanded `src`.
    const createdPath = join(repo.repoDir, "src", "external_created.ts");
    await writeFile(createdPath, "export const created = true;\n");
    await expect(tree.locator('[data-tree-key="src/external_created.ts"]')).toBeVisible({ timeout: 10_000 });
    await unlink(createdPath);
    await expect(tree.locator('[data-tree-key="src/external_created.ts"]')).toHaveCount(0, { timeout: 10_000 });

    // 2. Open `src/watched.ts` (clean), scroll down, externally write -> reloads in place preserving scroll.
    await tree.locator('[data-tree-key="src/watched.ts"]').dblclick();
    const viewer = page.locator('[data-file-path="src/watched.ts"]');
    await expect(viewer).toContainText("INITIAL-40");
    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>("[data-file-scroller]");
      if (s) { s.scrollTop = 260; s.dispatchEvent(new Event("scroll")); }
    });
    const scrollBefore = await page.evaluate(() => document.querySelector<HTMLElement>("[data-file-scroller]")?.scrollTop ?? 0);
    expect(scrollBefore).toBeGreaterThan(100);

    await writeFile(watchedFilePath, makeLines("CLEAN_RELOADED"));
    await expect(viewer).toContainText("CLEAN_RELOADED-40", { timeout: 10_000 });
    await expect(page.locator("[data-external-change-banner]")).toHaveCount(0);
    const scrollAfter = await page.evaluate(() => document.querySelector<HTMLElement>("[data-file-scroller]")?.scrollTop ?? 0);
    expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(20);

    // 3. Mark dirty -> external write shows banner without clobbering; test Keep mine & Reload.
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("pt-set-file-dirty", { detail: { rel_path: "src/watched.ts", dirty: true } }));
    });
    await expect(viewer).toHaveAttribute("data-dirty", "true");

    await writeFile(watchedFilePath, makeLines("DIRTY_EXTERNAL_V1"));
    const banner = page.locator("[data-external-change-banner]");
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await expect(banner).toContainText("Changed on disk");
    await expect(viewer).toContainText("CLEAN_RELOADED-40");
    await expect(viewer).not.toContainText("DIRTY_EXTERNAL_V1");

    await page.locator("[data-external-keep]").click();
    await expect(banner).toHaveCount(0);
    await expect(viewer).toContainText("CLEAN_RELOADED-40");
    await expect(viewer).toHaveAttribute("data-dirty", "true");

    await writeFile(watchedFilePath, makeLines("DIRTY_EXTERNAL_V2"));
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await page.locator("[data-external-reload]").click();
    await expect(viewer).toContainText("DIRTY_EXTERNAL_V2-40", { timeout: 10_000 });
    await expect(banner).toHaveCount(0);
    await expect(viewer).not.toHaveAttribute("data-dirty", "true");

    expect(pageErrors).toEqual([]);
  } finally {
    if (host && host.exitCode === null && !host.signalCode) { try { host.kill("SIGKILL"); } catch {} }
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("C3: FileTree continues watching new folders after an expanded folder is deleted externally", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-c3-deleted-folder-"));
  const dataDir = join(runtimeDir, "data"), stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;
    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    await page.locator('[data-open-pane="files"]').click();
    const tree = page.locator("[data-file-tree]");
    await expect(tree).toBeVisible();

    // 1. Expand `src`, create `src/gone/x.ts`, expand `src/gone`.
    await tree.locator('[data-tree-key="src"]').click();
    const goneDir = join(repo.repoDir, "src", "gone");
    await mkdir(goneDir, { recursive: true });
    await writeFile(join(goneDir, "x.ts"), "export const x = 1;\n");
    await expect(tree.locator('[data-tree-key="src/gone"]')).toBeVisible({ timeout: 10_000 });
    await tree.locator('[data-tree-key="src/gone"]').click();
    await expect(tree.locator('[data-tree-key="src/gone/x.ts"]')).toBeVisible({ timeout: 10_000 });

    // 2. Delete `src/gone` externally and wait for `gone` to disappear from the tree.
    await rm(goneDir, { recursive: true, force: true });
    await expect(tree.locator('[data-tree-key="src/gone"]')).toHaveCount(0, { timeout: 10_000 });

    // 3. Create `src/fresh/a.ts`, expand `src/fresh`, then write `src/fresh/b.ts` externally.
    const freshDir = join(repo.repoDir, "src", "fresh");
    await mkdir(freshDir, { recursive: true });
    await writeFile(join(freshDir, "a.ts"), "export const a = 1;\n");
    await expect(tree.locator('[data-tree-key="src/fresh"]')).toBeVisible({ timeout: 10_000 });
    await tree.locator('[data-tree-key="src/fresh"]').click();
    await expect(tree.locator('[data-tree-key="src/fresh/a.ts"]')).toBeVisible({ timeout: 10_000 });

    await writeFile(join(freshDir, "b.ts"), "export const b = 2;\n");

    // 4. Assert `b.ts` appears in FileTree automatically.
    await expect(tree.locator('[data-tree-key="src/fresh/b.ts"]')).toBeVisible({ timeout: 10_000 });

    expect(pageErrors).toEqual([]);
  } finally {
    if (host && host.exitCode === null && !host.signalCode) { try { host.kill("SIGKILL"); } catch {} }
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
