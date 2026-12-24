import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const evidenceDir = process.env.PT_D1_EVIDENCE_DIR;
const d2EvidenceDir = process.env.PT_D2_EVIDENCE_DIR;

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
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test("D1: CodeMirror 6 read-only viewer (10k lines virtualized, lazy languages, jump-to-line, Cmd+F, theme switch)", async ({
  page,
  browserName,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d1-editor-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();

    // 10,000-line TypeScript file for virtualization & jump-to-line tests.
    const hugeLines = Array.from({ length: 10_000 }, (_, i) => {
      const n = i + 1;
      if (n === 42) {
        return `export function needle_line_42(value: number): string { return \`found-\${value}\`; }`;
      }
      return `export const item_${n}: number = ${n}; // comment line ${n}`;
    }).join("\n");
    await writeFile(join(repo.repoDir, "src", "huge_10k.ts"), hugeLines + "\n");

    // Rust sample file to verify lazy-loaded Rust grammar + syntax tokens.
    const rustSample = [
      "//! Sample Rust module for CodeMirror 6 highlighting.",
      "",
      "#[derive(Debug, Clone)]",
      "pub struct Greeting {",
      "    pub target: String,",
      "    pub count: usize,",
      "}",
      "",
      "impl Greeting {",
      "    pub fn render(&self) -> String {",
      '        format!("Hello, {} ({})!", self.target, self.count)',
      "    }",
      "}",
      "",
      "pub fn make_greeting(name: &str) -> Greeting {",
      "    Greeting {",
      "        target: name.to_string(),",
      "        count: 42,",
      "    }",
      "}",
    ].join("\n");
    await writeFile(join(repo.repoDir, "src", "sample.rs"), rustSample + "\n");

    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    // Create a draft session pointing at the temp fixture repo.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    // Open Files pane first.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
    await expect(page.locator("[data-file-tree]")).toBeVisible();

    // 1. Open 10,000-line TS file and measure load + verify virtualized DOM (< 500 .cm-line nodes).
    const openStart = Date.now();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "src/huge_10k.ts", pin: true },
        }),
      );
    });
    const cmEditor = page.locator("[data-cm-editor] .cm-editor");
    await expect(cmEditor).toBeVisible();
    await expect(page.locator(".cm-line").first()).toBeVisible();
    const openMs = Date.now() - openStart;
    expect(openMs).toBeLessThan(2000);

    await expect(page.locator(".file-meta")).toHaveCount(0);
    const renderedLineCount = await page.locator(".cm-line").count();
    expect(renderedLineCount).toBeGreaterThan(5);
    expect(renderedLineCount).toBeLessThan(500);

    // 2. Verify lazy-loaded syntax highlighting for TS, Rust, and Markdown.
    await expect(page.locator("[data-cm-editor]")).toHaveAttribute(
      "data-cm-lang",
      "typescript",
    );
    await expect
      .poll(async () =>
        page.locator(".cm-content .cm-line span[class]").count(),
      )
      .toBeGreaterThan(10);

    // Open Rust file and verify lazy Rust grammar + highlighted tokens.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "src/sample.rs", pin: true },
        }),
      );
    });
    await expect(page.locator('[data-file-path="src/sample.rs"]')).toBeVisible();
    await expect(
      page.locator('[data-file-path="src/sample.rs"] [data-cm-editor]'),
    ).toHaveAttribute("data-cm-lang", "rust");
    await expect
      .poll(async () =>
        page
          .locator(
            '[data-file-path="src/sample.rs"] .cm-content .cm-line span[class]',
          )
          .count(),
      )
      .toBeGreaterThan(10);

    // Open Markdown file, switch to Source mode, and verify lazy Markdown grammar + highlighted tokens.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/guide.md", pin: true },
        }),
      );
    });
    await expect(page.locator('[data-file-path="docs/guide.md"]')).toBeVisible();
    await page.locator('[data-md-mode="source"]').click();
    await expect(
      page.locator('[data-file-path="docs/guide.md"] [data-cm-editor]'),
    ).toHaveAttribute("data-cm-lang", "markdown");
    await expect
      .poll(async () =>
        page
          .locator(
            '[data-file-path="docs/guide.md"] .cm-content .cm-line span[class]',
          )
          .count(),
      )
      .toBeGreaterThan(3);

    // 3. Jump-to-line highlight (line 40) + scroll survival across tab switch.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "src/huge_10k.ts", line: 40, pin: true },
        }),
      );
    });
    const line40 = page.locator(
      '[data-file-path="src/huge_10k.ts"] [data-file-line="40"]',
    );
    await expect(line40).toBeVisible();
    await expect(line40).toHaveAttribute("data-file-line-active", "true");
    await expect(line40).toHaveClass(/cm-jump-line/);
    await expect(line40).toContainText("item_40");
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const scroller = document.querySelector<HTMLElement>(
            "[data-file-scroller]",
          );
          const row = document.querySelector('[data-file-line="40"]');
          if (!scroller || !row) return false;
          const sr = scroller.getBoundingClientRect();
          const rr = row.getBoundingClientRect();
          return (
            rr.top >= sr.top - 4 &&
            rr.bottom <= sr.bottom + 4 &&
            scroller.scrollTop > 0
          );
        }),
      )
      .toBe(true);

    // Save normal (1340x870) evidence screenshot with highlighted TS + jump-to-line visible.
    if (evidenceDir && browserName === "webkit") {
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, "d1-normal.png") });
    }

    // Scroll to a distinct position, switch tabs, return, and verify scrollTop is preserved (no re-jump).
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        "[data-file-scroller]",
      );
      if (scroller) {
        scroller.scrollTop = 1800;
        scroller.dispatchEvent(new Event("scroll"));
      }
    });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.querySelector<HTMLElement>("[data-file-scroller]")
              ?.scrollTop ?? -1,
        ),
      )
      .toBeGreaterThan(1700);

    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await expect(page.locator("[data-file-tree]")).toBeVisible();
    const returnStart = Date.now();
    await page.locator('[data-tab-id="fs:src/huge_10k.ts"] .rs-tab-btn').click();
    await expect(page.locator('[data-file-path="src/huge_10k.ts"]')).toBeVisible();
    const {
      scrollAfterReturn,
      highlightedVisibleLines,
      totalVisibleLines,
    } = await page.evaluate(
      () =>
        new Promise<{
          scrollAfterReturn: number;
          highlightedVisibleLines: number;
          totalVisibleLines: number;
        }>((resolve) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                const scroller = document.querySelector<HTMLElement>(
                  "[data-file-scroller]",
                );
                const sr = scroller?.getBoundingClientRect();
                const lines = Array.from(
                  document.querySelectorAll<HTMLElement>(".cm-content .cm-line"),
                ).filter((el) => {
                  if (!sr) return false;
                  const r = el.getBoundingClientRect();
                  return r.bottom > sr.top && r.top < sr.bottom;
                });
                const highlighted = lines.filter(
                  (el) => el.querySelector("span[class]") !== null,
                ).length;
                resolve({
                  scrollAfterReturn: scroller?.scrollTop ?? -1,
                  highlightedVisibleLines: highlighted,
                  totalVisibleLines: lines.length,
                });
              }),
            ),
          );
        }),
    );
    const returnElapsedMs = Date.now() - returnStart;
    expect(scrollAfterReturn).toBeGreaterThan(1700);
    expect(totalVisibleLines).toBeGreaterThan(5);
    expect(highlightedVisibleLines).toBe(totalVisibleLines);
    expect(returnElapsedMs).toBeLessThan(250);

    // 4. In-editor Cmd+F opens .cm-search (NOT transcript find bar), finds needle, Escape closes it.
    await page.locator('[data-file-path="src/huge_10k.ts"] .cm-content').click();
    await page.keyboard.press("Meta+f");
    const cmSearch = page.locator(".cm-search");
    await expect(cmSearch).toBeVisible();
    await expect(page.locator("[data-find-bar]")).toHaveCount(0);

    const searchInput = cmSearch.locator('input[name="search"]');
    await searchInput.pressSequentially("needle_line_42");
    await searchInput.press("Enter");
    await expect(page.locator(".cm-searchMatch").first()).toBeVisible();

    // Narrow (760x520) evidence screenshot with CM6 search panel open.
    if (evidenceDir && browserName === "webkit") {
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(page.locator("[data-right-sidebar]")).toBeVisible();
      await page.screenshot({ path: join(evidenceDir, "d1-narrow.png") });
      await page.setViewportSize({ width: 1340, height: 870 });
    }

    await searchInput.press("Escape");
    await expect(cmSearch).toHaveCount(0);

    // 4b. Split layout: Escape inside .cm-search closes .cm-search FIRST, leaving transcript find bar open.
    await page.locator('[data-pane="chat"]').click({ position: { x: 24, y: 24 } });
    await page.keyboard.press("Meta+f");
    const transcriptFindBar = page.locator("[data-find-bar]");
    await expect(transcriptFindBar).toBeVisible();

    await page.locator('[data-file-path="src/huge_10k.ts"] .cm-content').click();
    await page.keyboard.press("Meta+f");
    await expect(cmSearch).toBeVisible();
    await expect(transcriptFindBar).toBeVisible();

    await cmSearch.locator('input[name="search"]').press("Escape");
    await expect(cmSearch).toHaveCount(0);
    await expect(transcriptFindBar).toBeVisible();

    await transcriptFindBar.locator("[data-find-input]").focus();
    await page.keyboard.press("Escape");
    await expect(transcriptFindBar).toHaveCount(0);

    // 5. Theme switch updates CM6 computed background & foreground cleanly.
    const readEditorColors = () =>
      page.evaluate(() => {
        const ed = document.querySelector<HTMLElement>(".cm-editor");
        if (!ed) return null;
        const cs = getComputedStyle(ed);
        return { bg: cs.backgroundColor, fg: cs.color };
      });

    await page.locator('button[title="Settings"]').click();
    await page.locator('[data-theme-variant="dark"]').click();
    await page.locator('.modal button[title="Close"]').click();
    const darkColors = await readEditorColors();
    expect(darkColors).not.toBeNull();

    await page.locator('button[title="Settings"]').click();
    await page.locator('[data-theme-variant="light"]').click();
    await page.locator('.modal button[title="Close"]').click();

    await expect.poll(readEditorColors).not.toEqual(darkColors);
    const lightColors = await readEditorColors();
    expect(lightColors?.bg).not.toBe(darkColors?.bg);
    expect(lightColors?.fg).not.toBe(darkColors?.fg);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("D2: editable CM6, auto-pin, buffer persistence across tab/session switch, CAS save & conflict UX, dirty-close guard", async ({
  page,
  browserName,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d2-editor-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const targetRel = "src/editable.ts";
    const targetAbs = join(repo.repoDir, targetRel);
    await writeFile(targetAbs, 'export const greeting = "initial";\nexport const count = 1;\n');
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    // Create two draft sessions so we can verify buffer persistence across session switches.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");
    await page.locator("[data-composer]").click();
    await page.keyboard.type("draft one");
    await page.getByRole("button", { name: /^New session in / }).click();
    await page.locator("[data-composer]").click();
    await page.keyboard.type("draft two");

    const sessionRows = page.locator(".session.row > button.fill");
    await expect(sessionRows).toHaveCount(2);
    await sessionRows.nth(0).click();

    // 1. Open file as preview tab (single-click), type in CM6 -> auto-pins & marks dirty.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
    const tree = page.locator("[data-file-tree]");
    await expect(tree).toBeVisible();
    await tree.locator('[data-tree-key="src"]').click();
    await tree.locator('[data-tree-key="src/editable.ts"]').click();

    const tab = page.locator('[data-tab-id="fs:src/editable.ts"]');
    await expect(tab).toHaveAttribute("data-preview", "true");
    const cmContent = page.locator(".cm-content");
    await expect(cmContent).toContainText('greeting = "initial"');
    await cmContent.click();
    await page.keyboard.type("// edit-one\n");

    await expect(tab).not.toHaveAttribute("data-preview", "true");
    await expect(tab).toHaveAttribute("data-dirty", "true");
    await expect(tab.locator("[data-tab-dirty-dot]")).toBeVisible();
    // Active dirty tab keeps dirty dot visible until the close button itself is hovered/focused.
    const activeDirtyOpacity = await tab.evaluate((el) => {
      const dot = el.querySelector("[data-tab-dirty-dot]")!;
      const closeSvg = el.querySelector(".rs-tab-close svg")!;
      return {
        dot: getComputedStyle(dot).opacity,
        closeSvg: getComputedStyle(closeSvg).opacity,
      };
    });
    expect(activeDirtyOpacity.dot).toBe("1");
    expect(activeDirtyOpacity.closeSvg).toBe("0");
    await tab.locator(".rs-tab-close").hover();
    const hoveredCloseOpacity = await tab.evaluate((el) => {
      const dot = el.querySelector("[data-tab-dirty-dot]")!;
      const closeSvg = el.querySelector(".rs-tab-close svg")!;
      return {
        dot: getComputedStyle(dot).opacity,
        closeSvg: getComputedStyle(closeSvg).opacity,
      };
    });
    expect(hoveredCloseOpacity.dot).toBe("0");
    expect(hoveredCloseOpacity.closeSvg).toBe("1");

    // 2. Buffer persists across tab switch AND session switch.
    await page.locator('[data-tab-id="files"] .rs-tab-btn').click();
    await expect(tree).toBeVisible();
    await tab.locator(".rs-tab-btn").click();
    await expect(cmContent).toContainText("// edit-one");
    await expect(tab).not.toHaveAttribute("data-dirty", "true");

    await sessionRows.nth(1).click();
    await sessionRows.nth(0).click();
    await expect(cmContent).toContainText("// edit-one");
    await expect(tab).not.toHaveAttribute("data-dirty", "true");

    // 3. Cmd+S save happy path writes to disk and clears dirty state.
    await cmContent.click();
    await page.keyboard.press("Meta+s");
    await expect(tab).not.toHaveAttribute("data-dirty", "true");
    await expect
      .poll(() => readFile(targetAbs, "utf8"))
      .toContain("// edit-one");

    // 4. Concurrent external write -> Cmd+S triggers conflict banner (Compare, Reload, Overwrite).
    await cmContent.click();
    await page.keyboard.type("// local-conflict-1\n");
    await expect(tab).toHaveAttribute("data-dirty", "true");

    await writeFile(targetAbs, 'export const greeting = "external-v1";\nexport const count = 2;\n');
    await cmContent.click();
    await page.keyboard.press("Meta+s");

    const conflictBanner = page.locator("[data-save-conflict-banner]");
    await expect(conflictBanner).toBeVisible();
    expect(await readFile(targetAbs, "utf8")).toContain("external-v1");

    // Compare shows disk vs buffer diff, and Close dismisses it.
    await page.locator("[data-conflict-compare-btn]").click();
    const comparePanel = page.locator("[data-conflict-compare]");
    await expect(comparePanel).toBeVisible();
    await expect(comparePanel).toContainText("external-v1");
    await expect(comparePanel).toContainText("local-conflict-1");

    if (d2EvidenceDir && browserName === "webkit") {
      await mkdir(d2EvidenceDir, { recursive: true });
      await page.screenshot({ path: join(d2EvidenceDir, "d2-normal.png") });
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(conflictBanner).toBeVisible();
      await page.screenshot({ path: join(d2EvidenceDir, "d2-narrow.png") });
      await page.setViewportSize({ width: 1340, height: 870 });
    }

    await page.locator("[data-conflict-compare-close]").click();
    await expect(comparePanel).toHaveCount(0);

    // Reload replaces buffer with disk content and clears dirty & conflict banner.
    await page.locator("[data-conflict-reload]").click();
    await expect(conflictBanner).toHaveCount(0);
    await expect(tab).not.toHaveAttribute("data-dirty", "true");
    await expect(cmContent).toContainText("external-v1");

    // Second conflict -> Overwrite writes buffer to disk using observed conflict hash.
    await cmContent.click();
    await page.keyboard.type("// overwrite-wins\n");
    await expect(tab).toHaveAttribute("data-dirty", "true");
    await writeFile(targetAbs, 'export const greeting = "external-v2";\nexport const count = 3;\n');
    await cmContent.click();
    await page.keyboard.press("Meta+s");
    await expect(conflictBanner).toBeVisible();

    await page.locator("[data-conflict-overwrite]").click();
    await expect(conflictBanner).toHaveCount(0);
    await expect(tab).not.toHaveAttribute("data-dirty", "true");
    await expect
      .poll(() => readFile(targetAbs, "utf8"))
      .toContain("// overwrite-wins");

    // 5. Closing a dirty tab triggers confirmation: Cancel keeps edits, Discard closes tab.
    await cmContent.click();
    await page.keyboard.type("// unsaved-close-guard\n");
    await expect(tab).toHaveAttribute("data-dirty", "true");
    await writeFile(targetAbs, (await readFile(targetAbs, "utf8")) + "// external edit\n");
    await expect(conflictBanner).toBeVisible();
    await page.locator('[data-tab-close="fs:src/editable.ts"]').click();

    const closeConfirm = page.locator("[data-dirty-close-confirm]");
    await expect(closeConfirm).toContainText("Unsaved changes in editable.ts");

    await page.locator("[data-dirty-close-cancel]").click();
    await expect(closeConfirm).toHaveCount(0);
    await expect(tab).toBeVisible();
    await expect(cmContent).toContainText("// unsaved-close-guard");

    await page.locator('[data-tab-close="fs:src/editable.ts"]').click();
    await expect(closeConfirm).toBeVisible();
    await page.locator("[data-dirty-close-discard]").click();
    await expect(closeConfirm).toHaveCount(0);
    await expect(tab).toHaveCount(0);

    // 5b. Re-open file, edit, and close the tab -> writes to disk and closes tab.
    await expect(tree).toBeVisible();
    await tree.locator('[data-tree-key="src/editable.ts"]').click();
    await expect(cmContent).toContainText("// overwrite-wins");
    await expect(cmContent).not.toContainText("// unsaved-close-guard");
    await cmContent.click();
    await page.keyboard.type("// save-and-close-edit\n");
    await expect(tab).toHaveAttribute("data-dirty", "true");

    await page.locator('[data-tab-close="fs:src/editable.ts"]').click();
    await expect(closeConfirm).toHaveCount(0);
    await expect(tab).toHaveCount(0);
    await expect
      .poll(() => readFile(targetAbs, "utf8"))
      .toContain("// save-and-close-edit");

    // 6. Archiving a session with a dirty buffer requires confirmation naming the unsaved file
    //    and clears the dirty buffer on confirm.
    await expect(tree).toBeVisible();
    await tree.locator('[data-tree-key="src/editable.ts"]').click();
    await expect(cmContent).toContainText("// save-and-close-edit");
    await cmContent.click();
    await page.keyboard.type("// dirty-archive-edit\n");
    await expect(tab).toHaveAttribute("data-dirty", "true");
    await writeFile(targetAbs, (await readFile(targetAbs, "utf8")) + "// archive conflict\n");
    await expect(conflictBanner).toBeVisible();
    await page.locator(".session.chosen button.archive").click();
    await expect(sessionRows).toHaveCount(2);
    const statusToast = page.getByRole("status");
    await expect(statusToast).toBeVisible();
    await expect(statusToast).toContainText("unsaved edits in editable.ts");

    await page.waitForTimeout(430);
    await page.getByRole("button", { name: /Stop & archive/ }).click();
    await expect(sessionRows).toHaveCount(1);
    expect(await readFile(targetAbs, "utf8")).not.toContain("// dirty-archive-edit");

    // Verify no stale dirty buffer remains when opening the same file in the remaining session,
    // and that archiving a clean session does not require confirmation.
    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
    await expect(tree).toBeVisible();
    await tree.locator('[data-tree-key="src"]').click();
    await tree.locator('[data-tree-key="src/editable.ts"]').click();
    await expect(tab).not.toHaveAttribute("data-dirty", "true");
    await expect(cmContent).toContainText("// save-and-close-edit");
    await expect(cmContent).not.toContainText("// dirty-archive-edit");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
