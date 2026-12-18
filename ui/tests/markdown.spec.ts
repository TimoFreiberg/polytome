import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createFixtureRepo, type FixtureRepo } from "./fixtures/repo";

const hostBinary = process.env.PT_HOST;
const evidenceDir = process.env.PT_D3_EVIDENCE_DIR;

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

const RICH_MARKDOWN = `---
title: Slice D3 Rendered Markdown
owner: polytoken
tags: [markdown, security, gfm]
---

# Architecture Overview

This document exercises **GFM**, ~~strikethrough~~, inline \`code\`, and relative links.

> [!NOTE]
> Read-only Markdown renders inside app typography via \`marked\` + \`DOMPurify\`.

> [!WARNING] Security Boundary
> Untrusted HTML and scripts must be stripped before DOM insertion.

## Checklist

- [x] Folded YAML frontmatter
- [x] GitHub-style callouts
- [ ] Switch to Source mode and edit

## Matrix

| Surface | Engine | Isolated |
| :--- | :---: | ---: |
| Markdown (\`.md\`) | marked + DOMPurify | App context |
| HTML (\`.html\`) | sandbox.rs iframe | Strict sandbox |

## Embedded Assets

![Fixture PNG](../assets/pixel.png)

![Fixture SVG](../assets/diagram.svg)

![External Tracker](https://tracker.example.com/pixel.gif)

## Links

- Open [root notes](../notes.md)
- Open [modified source](src/modified.ts:2)
- Visit [Example Site](https://example.com/docs)
- Empty [empty destination]() and <a href="">raw empty</a>
- Blocked [evil link](javascript:window.__xss=3)

<script>window.__xss=1</script>
<img src="x" onerror="window.__xss=2">
`;

test("D3: read-only rendered Markdown (GFM, callouts, frontmatter, XSS sanitization, images, links, Read/Source switcher)", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d3-markdown-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await writeFile(join(repo.repoDir, "docs", "rich.md"), RICH_MARKDOWN);
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    let navigations = 0;
    page.on("framenavigated", () => {
      navigations += 1;
    });

    // Record external URL dispatches without opening external windows.
    await page.evaluate(() => {
      (window as unknown as { __d3Sentinel?: string }).__d3Sentinel = "alive";
      (window as unknown as { __extUrls?: string[] }).__extUrls = [];
      window.addEventListener("pt-external-url", (ev) => {
        const url = (ev as CustomEvent<{ url?: string }>).detail?.url;
        if (url) (window as unknown as { __extUrls: string[] }).__extUrls.push(url);
      });
    });

    // Create a draft session pointing at the fixture repo.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");

    // Put a draft in the composer to verify link clicks never disturb it.
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type("Keep this draft intact");
    await expect(composer).toContainText("Keep this draft intact");

    // Open docs/rich.md.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/rich.md", pin: true },
        }),
      );
    });

    // 1. Opens in Read mode by default with GFM table, task checkboxes, callouts, and folded frontmatter.
    const mdView = page.locator('[data-markdown-view][data-md-path="docs/rich.md"]');
    await expect(mdView).toBeVisible();
    await expect(page.locator('[data-md-mode="read"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-md-mode="source"]')).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("[data-cm-editor]")).toHaveCount(0);

    const frontmatter = mdView.locator("details.md-frontmatter");
    await expect(frontmatter).toBeVisible();
    expect(await frontmatter.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
    await expect(frontmatter.locator("summary")).toHaveText("Frontmatter");
    await expect(frontmatter).toContainText("title: Slice D3 Rendered Markdown");

    await expect(mdView.locator("table")).toBeVisible();
    await expect(mdView.locator("table tbody tr")).toHaveCount(2);
    const tableAlignments = await mdView.locator("table").evaluate((table) => ({
      headers: Array.from(table.querySelectorAll("thead th")).map((el) => getComputedStyle(el).textAlign),
      cells: Array.from(table.querySelectorAll("tbody tr:first-child td")).map(
        (el) => getComputedStyle(el).textAlign,
      ),
    }));
    expect(tableAlignments.headers).toEqual(["left", "center", "right"]);
    expect(tableAlignments.cells).toEqual(["left", "center", "right"]);
    const checkboxes = mdView.locator('input[type="checkbox"]');
    await expect(checkboxes).toHaveCount(3);
    expect(await checkboxes.nth(0).isChecked()).toBe(true);
    expect(await checkboxes.nth(2).isChecked()).toBe(false);

    await expect(mdView.locator('blockquote.md-callout[data-callout="note"]')).toBeVisible();
    await expect(
      mdView.locator('blockquote.md-callout[data-callout="warning"] .md-callout-title'),
    ).toHaveText("Security Boundary");

    // 2. XSS payload is completely stripped.
    const xssCheck = await page.evaluate(() => {
      const root = document.querySelector("[data-markdown-view]");
      return {
        xssGlobal: (window as unknown as { __xss?: unknown }).__xss,
        scriptCount: root?.querySelectorAll("script").length ?? -1,
        onerrorCount: root?.querySelectorAll("[onerror]").length ?? -1,
        jsLinks: root?.querySelectorAll('a[href^="javascript:" i]').length ?? -1,
      };
    });
    expect(xssCheck.xssGlobal).toBeUndefined();
    expect(xssCheck.scriptCount).toBe(0);
    expect(xssCheck.onerrorCount).toBe(0);
    expect(xssCheck.jsLinks).toBe(0);

    // 3. Repo-relative PNG and SVG images load as data: URLs with naturalWidth > 0; external image blocked.
    const pngImg = mdView.locator('img[data-md-image="assets/pixel.png"]');
    const svgImg = mdView.locator('img[data-md-image="assets/diagram.svg"]');
    await expect(pngImg).toBeVisible();
    await expect(svgImg).toBeVisible();
    await expect
      .poll(async () =>
        pngImg.evaluate((el) => {
          const img = el as HTMLImageElement;
          return img.src.startsWith("data:image/png;base64,") && img.complete && img.naturalWidth > 0;
        }),
      )
      .toBe(true);
    await expect
      .poll(async () =>
        svgImg.evaluate((el) => {
          const img = el as HTMLImageElement;
          return (
            img.src.startsWith("data:image/svg+xml;base64,") && img.complete && img.naturalWidth > 0
          );
        }),
      )
      .toBe(true);
    await expect(mdView.locator("svg")).toHaveCount(0);
    await expect(mdView.locator('[data-md-image-blocked="true"]')).toContainText(
      "External Tracker",
    );

    // Capture Gate V normal screenshot (1340x870) while rich.md is rendered.
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await page.screenshot({ path: join(evidenceDir, "d3-normal.png") });
    }

    // 4. Clickable links: external URL routes to openExternalUrl; empty href never navigates; relative links open right-sidebar tabs without disturbing draft.
    const emptyMdLink = mdView.locator("a", { hasText: "empty destination" });
    const emptyRawLink = mdView.locator("a", { hasText: "raw empty" });
    await expect(emptyMdLink).toBeVisible();
    await expect(emptyRawLink).toBeVisible();
    expect(await emptyMdLink.getAttribute("href")).toBeNull();
    expect(await emptyRawLink.getAttribute("href")).toBeNull();
    await emptyMdLink.click();
    await emptyRawLink.click();
    expect(navigations).toBe(0);
    expect(
      await page.evaluate(() => (window as unknown as { __d3Sentinel?: string }).__d3Sentinel),
    ).toBe("alive");
    await expect(composer).toContainText("Keep this draft intact");

    await mdView.locator('a[data-external-url="true"]').click();
    await expect
      .poll(async () =>
        page.evaluate(() => (window as unknown as { __extUrls: string[] }).__extUrls),
      )
      .toContain("https://example.com/docs");

    await mdView.locator('a[data-md-file-link="../notes.md"]').click();
    await expect(page.locator('[data-tab-id="fs:notes.md"]')).toBeVisible();
    await expect(page.locator('[data-markdown-view][data-md-path="notes.md"]')).toBeVisible();
    await expect(composer).toContainText("Keep this draft intact");

    // Return to docs/rich.md and click repo-relative code link with line number (src/modified.ts:2).
    await page.locator('[data-tab-id="fs:docs/rich.md"] .rs-tab-btn').click();
    await expect(mdView).toBeVisible();
    await mdView.locator('a[data-md-file-link="src/modified.ts:2"]').click();
    await expect(page.locator('[data-file-path="src/modified.ts"]')).toBeVisible();
    await expect(page.locator('[data-file-line="2"]')).toHaveAttribute(
      "data-file-line-active",
      "true",
    );

    // 5. Toggle Read <-> Source on docs/rich.md, edit in Source, verify dirty dot & live buffer preview in Read.
    await page.locator('[data-tab-id="fs:docs/rich.md"] .rs-tab-btn').click();
    await expect(mdView).toBeVisible();

    await page.locator('[data-md-mode="source"]').click();
    const cmContent = page.locator('[data-file-path="docs/rich.md"] .cm-content');
    await expect(cmContent).toBeVisible();
    await expect(page.locator('[data-md-mode="source"]')).toHaveAttribute("aria-pressed", "true");

    await cmContent.click();
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.type("\n\nLIVE_BUFFER_PREVIEW_MARKER");
    await expect(
      page.locator('[data-tab-id="fs:docs/rich.md"] .rs-tab-dirty-dot'),
    ).toBeVisible();

    // Switch back to Read mode and verify the unsaved buffer edit is previewed and dirty state preserved.
    await page.locator('[data-md-mode="read"]').click();
    await expect(mdView).toBeVisible();
    await expect(mdView).toContainText("LIVE_BUFFER_PREVIEW_MARKER");
    await expect(page.locator('[data-file-path="docs/rich.md"]')).toHaveAttribute(
      "data-dirty",
      "true",
    );

    // Capture Gate V narrow screenshot (760x520).
    if (evidenceDir) {
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(mdView).toBeVisible();
      await page.screenshot({ path: join(evidenceDir, "d3-narrow.png") });
      await page.setViewportSize({ width: 1340, height: 870 });
    }

    // 6. Verify .html does NOT use MarkdownView (opens in CodeEditor, not MarkdownView).
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "artifact.html", pin: true },
        }),
      );
    });
    await expect(page.locator('[data-file-path="artifact.html"]')).toBeVisible();
    await expect(page.locator('[data-file-path="artifact.html"] [data-cm-editor]')).toBeVisible();
    await expect(page.locator('[data-file-path="artifact.html"] [data-md-mode-switch]')).toHaveCount(
      0,
    );
    await expect(page.locator('[data-markdown-view][data-md-path="artifact.html"]')).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

const STYLED_SOURCE_MARKDOWN = `# Main Heading

## Section Two

### Subsection Three

Paragraph with **strong text**, *italic text*, ~~struck text~~, \`inline_code()\`, and [Polytoken Docs](https://example.com/polytoken).

> Quoted line with **bold** inside.

- [x] Completed task
- [ ] Pending task

\`\`\`ts
const answer = 42;
\`\`\`
`;

test("D4: styled Markdown Source mode applies Lezer decoration classes and preserves byte-exact editing", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d4-markdown-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const mdPath = join(repo.repoDir, "docs", "styled.md");
    await writeFile(mdPath, STYLED_SOURCE_MARKDOWN);
    const originalBytes = await readFile(mdPath);
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    // Create a draft session pointing at the fixture repo.
    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open docs/styled.md and switch to Source mode.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/styled.md", pin: true },
        }),
      );
    });

    await expect(page.locator('[data-markdown-view][data-md-path="docs/styled.md"]')).toBeVisible();
    await page.locator('[data-md-mode="source"]').click();

    const editorHost = page.locator('[data-file-path="docs/styled.md"] [data-cm-editor]');
    await expect(editorHost).toBeVisible();
    await expect(editorHost).toHaveAttribute("data-cm-lang", "markdown");

    // 1. Verify Lezer decoration classes render in CM6 Source mode.
    await expect(editorHost.locator(".cm-line.cm-md-h1")).toContainText("# Main Heading");
    await expect(editorHost.locator(".cm-line.cm-md-h2")).toContainText("## Section Two");
    await expect(editorHost.locator(".cm-line.cm-md-h3")).toContainText("### Subsection Three");
    await expect(editorHost.locator(".cm-md-strong").first()).toContainText("**strong text**");
    await expect(editorHost.locator(".cm-md-em").first()).toContainText("*italic text*");
    await expect(editorHost.locator(".cm-md-strike").first()).toContainText("~~struck text~~");
    await expect(editorHost.locator(".cm-md-inline-code").first()).toContainText("`inline_code()`");
    await expect(editorHost.locator(".cm-md-link").first()).toContainText("[Polytoken Docs]");
    await expect(editorHost.locator(".cm-md-url").first()).toContainText("https://example.com/polytoken");
    await expect(editorHost.locator(".cm-line.cm-md-quote").first()).toContainText("> Quoted line");
    await expect(editorHost.locator(".cm-line.cm-md-code-block").first()).toContainText("```ts");
    await expect(editorHost.locator(".cm-md-mark").first()).toBeVisible();

    // Verify heading scale is visually larger than normal body text and marks are dimmed.
    const styles = await editorHost.evaluate((el) => {
      const h1 = el.querySelector(".cm-line.cm-md-h1");
      const mark = el.querySelector(".cm-md-mark");
      const body = el.querySelector(".cm-content");
      return {
        h1Size: h1 ? parseFloat(getComputedStyle(h1).fontSize) : 0,
        bodySize: body ? parseFloat(getComputedStyle(body).fontSize) : 0,
        markOpacity: mark ? parseFloat(getComputedStyle(mark).opacity) : 1,
      };
    });
    expect(styles.h1Size).toBeGreaterThan(styles.bodySize);
    expect(styles.markOpacity).toBeLessThan(1);

    // 2. Lossless byte-exact editing: edit -> undo restores exact text; edit -> save -> undo -> save writes byte-identical file.
    const cmContent = editorHost.locator(".cm-content");
    const saveBtn = page.locator('[data-file-path="docs/styled.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/styled.md"] .rs-tab-dirty-dot');

    await cmContent.click();
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.type("EDITED_LINE");
    await expect(dirtyDot).toBeVisible();
    await expect(saveBtn).toBeEnabled();

    // Undo restores clean state without mutating disk.
    await page.keyboard.press("Meta+z");
    await expect(dirtyDot).toHaveCount(0);
    expect(Buffer.compare(await readFile(mdPath), originalBytes)).toBe(0);

    // Type again, save to disk, then undo and save again; verify disk bytes are byte-identical to original.
    await page.keyboard.type("ROUNDTRIP_MARKER");
    await expect(dirtyDot).toBeVisible();
    await page.keyboard.press("Meta+s");
    await expect(dirtyDot).toHaveCount(0);
    await expect
      .poll(async () => (await readFile(mdPath, "utf8")).includes("ROUNDTRIP_MARKER"))
      .toBe(true);

    await page.keyboard.press("Meta+z");
    await expect(dirtyDot).toBeVisible();
    await page.keyboard.press("Meta+s");
    await expect(dirtyDot).toHaveCount(0);

    const restoredBytes = await readFile(mdPath);
    expect(Buffer.compare(restoredBytes, originalBytes)).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
