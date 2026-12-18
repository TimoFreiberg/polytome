import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const evidenceDir = process.env.PT_D1_EVIDENCE_DIR;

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
    await page.locator('[data-open-pane="files"]').click();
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

    await expect(page.locator(".file-meta")).toContainText("10000 lines");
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
    await expect(page.locator("[data-cm-editor]")).toHaveAttribute(
      "data-cm-lang",
      "rust",
    );
    await expect
      .poll(async () =>
        page.locator(".cm-content .cm-line span[class]").count(),
      )
      .toBeGreaterThan(10);

    // Open Markdown file and verify lazy Markdown grammar + highlighted tokens.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/guide.md", pin: true },
        }),
      );
    });
    await expect(page.locator('[data-file-path="docs/guide.md"]')).toBeVisible();
    await expect(page.locator("[data-cm-editor]")).toHaveAttribute(
      "data-cm-lang",
      "markdown",
    );
    await expect
      .poll(async () =>
        page.locator(".cm-content .cm-line span[class]").count(),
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
    const line40 = page.locator('[data-file-line="40"]');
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
    await page.locator(".cm-content").click();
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

    await page.locator(".cm-content").click();
    await page.keyboard.press("Meta+f");
    await expect(cmSearch).toBeVisible();
    await expect(transcriptFindBar).toBeVisible();

    await cmSearch.locator('input[name="search"]').press("Escape");
    await expect(cmSearch).toHaveCount(0);
    await expect(transcriptFindBar).toBeVisible();

    await transcriptFindBar.locator("[data-find-input]").click();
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

    await page.locator('button[title="Appearance"]').click();
    await page.locator('[data-theme-variant="dark"]').click();
    await page.locator('.modal button[title="Close"]').click();
    const darkColors = await readEditorColors();
    expect(darkColors).not.toBeNull();

    await page.locator('button[title="Appearance"]').click();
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
