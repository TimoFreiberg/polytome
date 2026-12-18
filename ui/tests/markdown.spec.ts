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
const d5EvidenceDir = process.env.PT_D5_EVIDENCE_DIR;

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

const LIVE_PREVIEW_MARKDOWN = `# Live Preview Guide

Intro line with **bold text**, *italic text*, ~~struck text~~, and \`inline_code()\`.

## Tasks

- [x] Already done
- [ ] Toggle this task
  * [ ] Indented item

Setext Title
============

## Links

- Relative: [Root Notes](../notes.md)
- External: [Example Docs](https://example.com/live-docs)
- Blocked: [Unsafe Link](javascript:window.__d5xss=1)

## Images

![Fixture PNG](../assets/pixel.png)

![Fixture SVG](../assets/diagram.svg)

![External Tracker](https://tracker.example.com/live-pixel.gif)
`;

test("D5: Live Preview hides/reveals syntax marks, toggles exact task checkboxes via CAS, renders inline images, and opens Cmd-clicked links", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-markdown-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  const externalImageRequests: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("request", (req) => {
    if (req.url().includes("tracker.example.com")) {
      externalImageRequests.push(req.url());
    }
  });

  try {
    repo = await createFixtureRepo();
    const mdPath = join(repo.repoDir, "docs", "live.md");
    await writeFile(mdPath, LIVE_PREVIEW_MARKDOWN);
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.evaluate(() => {
      (window as unknown as { __extUrls?: string[] }).__extUrls = [];
      window.addEventListener("pt-external-url", (ev) => {
        const url = (ev as CustomEvent<{ url?: string }>).detail?.url;
        if (url) (window as unknown as { __extUrls: string[] }).__extUrls.push(url);
      });
    });

    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/live.md", pin: true },
        }),
      );
    });

    // Opens in Read mode by default; switch to Live mode.
    await expect(page.locator('[data-markdown-view][data-md-path="docs/live.md"]')).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();
    await expect(page.locator('[data-md-mode="live"]')).toHaveAttribute("aria-pressed", "true");

    const editorHost = page.locator('[data-file-path="docs/live.md"] [data-cm-editor]');
    await expect(editorHost).toBeVisible();
    await expect(editorHost).toHaveAttribute("data-cm-lang", "markdown");
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    // 1. Cursor starts on line 1; line 3 (**bold text**) has syntax marks hidden.
    const introLine = editorHost.locator('.cm-line[data-file-line="3"]');
    await expect(introLine).toBeVisible();
    await expect(introLine.locator(".cm-md-strong")).toHaveText("bold text");
    await expect(introLine).not.toContainText("**");
    await expect(introLine).not.toContainText("~~");

    // Moving cursor onto line 3 reveals the raw ** markers.
    await introLine.click();
    await expect(introLine).toContainText("**bold text**");
    await expect(introLine).toContainText("~~struck text~~");

    // Leaving line 3 (clicking line 1) hides ** markers on line 3 again.
    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await expect(introLine.locator(".cm-md-strong")).toHaveText("bold text");
    await expect(introLine).not.toContainText("**");

    // Setext heading underline (line 12) is hidden outside the active heading and revealed when cursor enters.
    const setextTextLine = editorHost.locator('.cm-line[data-file-line="11"]');
    const setextMarkLine = editorHost.locator('.cm-line[data-file-line="12"]');
    await expect(setextTextLine).toHaveText("Setext Title");
    await expect(setextMarkLine).toHaveClass(/cm-md-hidden-line/);
    await expect(setextMarkLine).not.toContainText("============");

    await setextTextLine.click();
    await expect(setextMarkLine).not.toHaveClass(/cm-md-hidden-line/);
    await expect(setextMarkLine).toContainText("============");

    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await expect(setextMarkLine).toHaveClass(/cm-md-hidden-line/);
    await expect(setextMarkLine).not.toContainText("============");

    // 2. Repo-relative PNG and SVG images render as data:image/... <img>; external image blocked with zero requests.
    const pngImg = editorHost.locator('img[data-md-live-image-loaded="assets/pixel.png"]');
    const svgImg = editorHost.locator('img[data-md-live-image-loaded="assets/diagram.svg"]');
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
    await expect(editorHost.locator("svg")).toHaveCount(0);
    await expect(editorHost.locator('[data-md-live-image-blocked="true"]')).toContainText(
      "External Tracker",
    );
    expect(externalImageRequests).toEqual([]);

    // Capture Gate V normal screenshot (1340x870) in Live mode.
    if (d5EvidenceDir) {
      await mkdir(d5EvidenceDir, { recursive: true });
      await page.screenshot({ path: join(d5EvidenceDir, "d5-normal.png") });
    }

    // 3. Clicking task checkbox (- [ ] Toggle this task) mutates ONLY [ ] -> [x] and saves cleanly via CAS.
    const taskLine = editorHost.locator('.cm-line[data-file-line="8"]');
    const checkbox = taskLine.locator("input.cm-md-task-checkbox");
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();

    const saveBtn = page.locator('[data-file-path="docs/live.md"] [data-file-save]');
    await checkbox.click();
    await expect(checkbox).toBeChecked();
    await expect(saveBtn).toBeEnabled();

    // Toggling Live -> Source -> Live preserves the unsaved edit and undo stack.
    await page.locator('[data-md-mode="source"]').click();
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "source");
    await expect(editorHost.locator('.cm-line[data-file-line="8"]')).toContainText(
      "- [x] Toggle this task",
    );
    await page.locator('[data-md-mode="live"]').click();
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");
    await expect(editorHost.locator('.cm-line[data-file-line="8"] input.cm-md-task-checkbox')).toBeChecked();

    const dirtyDot = page.locator('[data-tab-id="fs:docs/live.md"] .rs-tab-dirty-dot');
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    const savedText = await readFile(mdPath, "utf8");
    const expectedText = LIVE_PREVIEW_MARKDOWN.replace(
      "- [ ] Toggle this task",
      "- [x] Toggle this task",
    );
    expect(savedText).toBe(expectedText);

    // Verify settled narrow responsive layout (760x520) and capture Gate V narrow screenshot in Live mode.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(page.locator('.workbench[data-workbench-layout="full"]')).toBeVisible();
    await expect(editorHost).toBeVisible();
    await expect
      .poll(async () => {
        const box = await page.locator(".right-sidebar").boundingBox();
        return box?.width ?? 0;
      })
      .toBeGreaterThanOrEqual(500);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect
      .poll(async () =>
        editorHost.evaluate((host) => {
          const gutters = new Map<string, number>();
          for (const el of host.querySelectorAll(".cm-lineNumbers .cm-gutterElement")) {
            const label = el.textContent?.trim() ?? "";
            if (label) gutters.set(label, el.getBoundingClientRect().top);
          }
          const lines = ["1", "3", "5", "7", "8"];
          const deltas: number[] = [];
          for (const num of lines) {
            const lineEl = host.querySelector(`.cm-line[data-file-line="${num}"]`);
            const gutterTop = gutters.get(num);
            if (!lineEl || gutterTop === undefined) return Number.POSITIVE_INFINITY;
            deltas.push(Math.abs(lineEl.getBoundingClientRect().top - gutterTop));
          }
          return Math.max(...deltas);
        }),
      )
      .toBeLessThanOrEqual(4);
    if (d5EvidenceDir) {
      await page.screenshot({ path: join(d5EvidenceDir, "d5-narrow.png") });
    }
    await page.setViewportSize({ width: 1340, height: 870 });
    await expect(page.locator('.workbench[data-workbench-layout="split"]')).toBeVisible();

    // 4. Cmd-click links: external URL -> openExternalUrl; unsafe scheme blocked; relative link opens file tab.
    const unsafeLink = editorHost.locator('[data-md-live-href^="javascript:"]');
    await expect(unsafeLink).toBeVisible();
    await unsafeLink.click({ modifiers: ["Meta"] });
    expect(await page.evaluate(() => (window as unknown as { __d5xss?: unknown }).__d5xss)).toBeUndefined();

    const extLink = editorHost.locator('[data-md-live-href="https://example.com/live-docs"]');
    await expect(extLink).toBeVisible();
    await extLink.click({ modifiers: ["Meta"] });
    await expect
      .poll(async () =>
        page.evaluate(() => (window as unknown as { __extUrls: string[] }).__extUrls),
      )
      .toContain("https://example.com/live-docs");

    const relLink = editorHost.locator('[data-md-live-href="../notes.md"]');
    await expect(relLink).toBeVisible();
    await relLink.click({ modifiers: ["Meta"] });
    await expect(page.locator('[data-tab-id="fs:notes.md"]')).toBeVisible();
    await expect(page.locator('[data-markdown-view][data-md-path="notes.md"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

const CRLF_MARKDOWN =
  "# CRLF Checklist\r\n\r\n- [x] Already done\r\n- [ ] Toggle CRLF task\r\n- [ ] Untouched item\r\n";

test("D5 regressions: CRLF checkbox toggle is byte-exact and jump-to-line from Read mode enters Live mode", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-regressions-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const crlfPath = join(repo.repoDir, "docs", "crlf.md");
    await writeFile(crlfPath, Buffer.from(CRLF_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open docs/crlf.md in Read mode and switch to Live mode.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/crlf.md", pin: true },
        }),
      );
    });
    await expect(page.locator('[data-markdown-view][data-md-path="docs/crlf.md"]')).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const editorHost = page.locator('[data-file-path="docs/crlf.md"] [data-cm-editor]');
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    // Toggle line 4 checkbox (- [ ] Toggle CRLF task) and save via CAS.
    const checkbox = editorHost.locator('.cm-line[data-file-line="4"] input.cm-md-task-checkbox');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    const saveBtn = page.locator('[data-file-path="docs/crlf.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/crlf.md"] .rs-tab-dirty-dot');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // Byte-for-byte disk check: ONLY [ ] -> [x] changed, every \r\n preserved.
    const savedBytes = await readFile(crlfPath);
    const expectedBytes = Buffer.from(
      CRLF_MARKDOWN.replace("- [ ]", "- [x]"),
      "utf8",
    );
    expect(Buffer.compare(savedBytes, expectedBytes)).toBe(0);

    // Switch back to Read mode, then jump to line 4; verify it auto-switches to Live mode and highlights line 4.
    await page.locator('[data-md-mode="read"]').click();
    await expect(page.locator('[data-md-mode="read"]')).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-markdown-view][data-md-path="docs/crlf.md"]')).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/crlf.md", line: 4, pin: true },
        }),
      );
    });

    await expect(page.locator('[data-md-mode="live"]')).toHaveAttribute("aria-pressed", "true");
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");
    await expect(editorHost.locator('.cm-line[data-file-line="4"]')).toHaveAttribute(
      "data-file-line-active",
      "true",
    );

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("D5 regression: pasting LF multiline text into a CRLF file in Live mode splits real lines and saves pure CRLF", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-crlf-paste-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const crlfPath = join(repo.repoDir, "docs", "crlf-paste.md");
    await writeFile(crlfPath, Buffer.from(CRLF_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/crlf-paste.md", pin: true },
        }),
      );
    });
    await expect(
      page.locator('[data-markdown-view][data-md-path="docs/crlf-paste.md"]'),
    ).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const editorHost = page.locator('[data-file-path="docs/crlf-paste.md"] [data-cm-editor]');
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    const beforeLineCount = await editorHost.locator(".cm-line").count();
    expect(beforeLineCount).toBe(6);

    // Place caret on the trailing empty line (line 6) and paste LF-delimited multiline text.
    await editorHost.locator('.cm-line[data-file-line="6"]').click();
    await editorHost.locator(".cm-content").evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "alpha\nbeta\ngamma");
      const ev = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      if (!ev.clipboardData || ev.clipboardData.getData("text/plain") !== "alpha\nbeta\ngamma") {
        Object.defineProperty(ev, "clipboardData", { value: dt });
      }
      el.dispatchEvent(ev);
    });

    // Must split into 3 real CM6 lines (+2 lines total), with zero literal newline chars inside a line.
    await expect(editorHost.locator(".cm-line")).toHaveCount(beforeLineCount + 2);
    await expect(editorHost.locator('.cm-line[data-file-line="6"]')).toHaveText("alpha");
    await expect(editorHost.locator('.cm-line[data-file-line="7"]')).toHaveText("beta");
    await expect(editorHost.locator('.cm-line[data-file-line="8"]')).toHaveText("gamma");
    await expect(editorHost.locator(".cm-specialChar")).toHaveCount(0);

    // Save via CAS and verify pure CRLF bytes on disk (zero bare \n).
    const saveBtn = page.locator('[data-file-path="docs/crlf-paste.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/crlf-paste.md"] .rs-tab-dirty-dot');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    const savedBytes = await readFile(crlfPath);
    const savedText = savedBytes.toString("utf8");
    expect(/(^|[^\r])\n/.test(savedText)).toBe(false);
    const expectedBytes = Buffer.from(`${CRLF_MARKDOWN}alpha\r\nbeta\r\ngamma`, "utf8");
    expect(Buffer.compare(savedBytes, expectedBytes)).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

const MIXED_LINE_ENDINGS_MARKDOWN =
  "# Mixed Line Endings\r\n\r\n- [x] Already done\n- [ ] Toggle this task\r\n- [ ] Untouched CRLF item\r\n";

test("D5 regression: mixed CRLF/LF checkbox toggle preserves every original line ending byte-for-byte", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-mixed-eol-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const mixedPath = join(repo.repoDir, "docs", "mixed.md");
    await writeFile(mixedPath, Buffer.from(MIXED_LINE_ENDINGS_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/mixed.md", pin: true },
        }),
      );
    });
    await expect(page.locator('[data-markdown-view][data-md-path="docs/mixed.md"]')).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const editorHost = page.locator('[data-file-path="docs/mixed.md"] [data-cm-editor]');
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    // Toggle line 4 checkbox (- [ ] Toggle this task) and save via CAS.
    const checkbox = editorHost.locator('.cm-line[data-file-line="4"] input.cm-md-task-checkbox');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    const saveBtn = page.locator('[data-file-path="docs/mixed.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/mixed.md"] .rs-tab-dirty-dot');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // Byte-for-byte disk check: ONLY [ ] -> [x] changed; every \r\n and \n preserved identically.
    const savedBytes = await readFile(mixedPath);
    const expectedBytes = Buffer.from(
      MIXED_LINE_ENDINGS_MARKDOWN.replace("- [ ] Toggle this task", "- [x] Toggle this task"),
      "utf8",
    );
    expect(Buffer.compare(savedBytes, expectedBytes)).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("D5 regression: Undo preserves original CRLF line-ending metadata in mixed CRLF/LF files", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-mixed-undo-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const mixedPath = join(repo.repoDir, "docs", "mixed-undo.md");
    await writeFile(mixedPath, Buffer.from(MIXED_LINE_ENDINGS_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/mixed-undo.md", pin: true },
        }),
      );
    });
    await expect(
      page.locator('[data-markdown-view][data-md-path="docs/mixed-undo.md"]'),
    ).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const editorHost = page.locator('[data-file-path="docs/mixed-undo.md"] [data-cm-editor]');
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");
    await expect(editorHost.locator(".cm-line")).toHaveCount(6);

    const saveBtn = page.locator('[data-file-path="docs/mixed-undo.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/mixed-undo.md"] .rs-tab-dirty-dot');

    // Place cursor at start of blank line 2, press Backspace (deleting first \r\n), then Undo (Meta+z).
    await editorHost.locator('.cm-line[data-file-line="2"]').click();
    await page.keyboard.press("Backspace");
    await expect(editorHost.locator(".cm-line")).toHaveCount(5);
    await expect(dirtyDot).toBeVisible();

    await page.keyboard.press("Meta+z");
    await expect(editorHost.locator(".cm-line")).toHaveCount(6);
    await expect(dirtyDot).toHaveCount(0);

    // Toggle line 4 checkbox (- [ ] Toggle this task) and save via CAS.
    const checkbox = editorHost.locator('.cm-line[data-file-line="4"] input.cm-md-task-checkbox');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // Byte-for-byte disk check: # Mixed Line Endings\r\n\r\n is preserved intact after Backspace + Undo.
    const savedBytes = await readFile(mixedPath);
    const expectedBytes = Buffer.from(
      MIXED_LINE_ENDINGS_MARKDOWN.replace("- [ ] Toggle this task", "- [x] Toggle this task"),
      "utf8",
    );
    expect(Buffer.compare(savedBytes, expectedBytes)).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

const RELOADED_LF_MARKDOWN = "# Reloaded LF File\n\n- [ ] Fresh task\n- [ ] Second task\n";

test("D5 regression: external Reload resets undo history so Meta+z cannot replay pre-reload edits or stale CRLF endings", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-reload-undo-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const reloadPath = join(repo.repoDir, "docs", "reload-undo.md");
    await writeFile(reloadPath, Buffer.from(MIXED_LINE_ENDINGS_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/reload-undo.md", pin: true },
        }),
      );
    });
    await expect(
      page.locator('[data-markdown-view][data-md-path="docs/reload-undo.md"]'),
    ).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const editorHost = page.locator('[data-file-path="docs/reload-undo.md"] [data-cm-editor]');
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    const saveBtn = page.locator('[data-file-path="docs/reload-undo.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/reload-undo.md"] .rs-tab-dirty-dot');

    // Toggle a checkbox in the mixed CRLF/LF file, marking the buffer dirty.
    const oldCheckbox = editorHost.locator('.cm-line[data-file-line="4"] input.cm-md-task-checkbox');
    await expect(oldCheckbox).toBeVisible();
    await expect(oldCheckbox).not.toBeChecked();
    await oldCheckbox.click();
    await expect(oldCheckbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();
    await expect(saveBtn).toBeEnabled();

    // Externally replace the file on disk with LF-only Markdown content.
    await writeFile(reloadPath, Buffer.from(RELOADED_LF_MARKDOWN, "utf8"));

    // Trigger Save -> hits CAS conflict banner -> click Reload.
    await saveBtn.click();
    const conflictBanner = page.locator("[data-save-conflict-banner]");
    await expect(conflictBanner).toBeVisible();
    await page.locator("[data-conflict-reload]").click();
    await expect(conflictBanner).toHaveCount(0);
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    await expect(editorHost.locator(".cm-line")).toHaveCount(5);
    await expect(editorHost.locator('.cm-line[data-file-line="1"]')).toContainText(
      "Reloaded LF File",
    );
    const freshCheckbox = editorHost.locator(
      '.cm-line[data-file-line="3"] input.cm-md-task-checkbox',
    );
    await expect(freshCheckbox).toBeVisible();
    await expect(freshCheckbox).not.toBeChecked();

    // Focus the editor and press Meta+z (Undo): must be a clean no-op with reloaded LF content unchanged.
    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await page.keyboard.press("Meta+z");
    await expect(editorHost.locator(".cm-line")).toHaveCount(5);
    await expect(editorHost.locator('.cm-line[data-file-line="1"]')).toContainText(
      "Reloaded LF File",
    );
    await expect(editorHost.locator('.cm-line[data-file-line="3"]')).toContainText("Fresh task");
    await expect(freshCheckbox).not.toBeChecked();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // Toggle Fresh task -> verify subsequent undo/redo works normally -> save via CAS.
    await freshCheckbox.click();
    await expect(freshCheckbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();

    await page.keyboard.press("Meta+z");
    await expect(freshCheckbox).not.toBeChecked();
    await expect(dirtyDot).toHaveCount(0);

    await page.keyboard.press("Meta+Shift+z");
    await expect(freshCheckbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();

    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // Byte-for-byte check: pure LF-only replacement content with ONLY [ ] -> [x] changed.
    const savedBytes = await readFile(reloadPath);
    const expectedBytes = Buffer.from(
      RELOADED_LF_MARKDOWN.replace("- [ ] Fresh task", "- [x] Fresh task"),
      "utf8",
    );
    expect(savedBytes.toString("utf8").includes("\r")).toBe(false);
    expect(Buffer.compare(savedBytes, expectedBytes)).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

const IDENTICAL_RELOAD_MARKDOWN = "# Identical Reload\n\n- [ ] Task one\n- [ ] Task two\n";

test("D5 regression: Reload resets undo history even when disk bytes match buffer, while normal Save preserves undo", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-identical-reload-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const mdPath = join(repo.repoDir, "docs", "identical-reload.md");
    await writeFile(mdPath, Buffer.from(IDENTICAL_RELOAD_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/identical-reload.md", pin: true },
        }),
      );
    });
    await expect(
      page.locator('[data-markdown-view][data-md-path="docs/identical-reload.md"]'),
    ).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const editorHost = page.locator('[data-file-path="docs/identical-reload.md"] [data-cm-editor]');
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    const saveBtn = page.locator('[data-file-path="docs/identical-reload.md"] [data-file-save]');
    const dirtyDot = page.locator('[data-tab-id="fs:docs/identical-reload.md"] .rs-tab-dirty-dot');
    const task1Checkbox = editorHost.locator(
      '.cm-line[data-file-line="3"] input.cm-md-task-checkbox',
    );
    const task2Checkbox = editorHost.locator(
      '.cm-line[data-file-line="4"] input.cm-md-task-checkbox',
    );

    // 1. Check task 1 (- [ ] -> - [x]), externally write identical checked content to disk, trigger Save (CAS conflict), click Reload.
    await expect(task1Checkbox).toBeVisible();
    await expect(task1Checkbox).not.toBeChecked();
    await task1Checkbox.click();
    await expect(task1Checkbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();
    await expect(saveBtn).toBeEnabled();

    const identicalCheckedContent = IDENTICAL_RELOAD_MARKDOWN.replace(
      "- [ ] Task one",
      "- [x] Task one",
    );
    await writeFile(mdPath, Buffer.from(identicalCheckedContent, "utf8"));

    const externalBanner = page.locator("[data-external-change-banner]");
    await expect(externalBanner).toBeVisible({ timeout: 10_000 });
    await page.locator("[data-external-reload]").click();
    await expect(externalBanner).toHaveCount(0);
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();
    await expect(task1Checkbox).toBeChecked();

    // Focus the editor and press Meta+z: undo history must have been cleared by Reload despite identical bytes.
    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await page.keyboard.press("Meta+z");
    await expect(task1Checkbox).toBeChecked();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // 2. Verify normal Meta+z after an ordinary edit still works.
    await expect(task2Checkbox).not.toBeChecked();
    await task2Checkbox.click();
    await expect(task2Checkbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();

    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await page.keyboard.press("Meta+z");
    await expect(task2Checkbox).not.toBeChecked();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // 3. Verify normal Meta+z after an ordinary Save (without conflict/Reload) still works.
    await task2Checkbox.click();
    await expect(task2Checkbox).toBeChecked();
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await page.keyboard.press("Meta+z");
    await expect(task2Checkbox).not.toBeChecked();
    await expect(dirtyDot).toBeVisible();
    await expect(saveBtn).toBeEnabled();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

const FAILED_RELOAD_MARKDOWN = "# Failed Reload\n\n- [ ] Keep this edit\n";

test("D5 regression: failed Reload after file deletion preserves unsaved buffer, conflict state, and undo history", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-failed-reload-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const mdPath = join(repo.repoDir, "docs", "failed-reload.md");
    await writeFile(mdPath, Buffer.from(FAILED_RELOAD_MARKDOWN, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/failed-reload.md", pin: true },
        }),
      );
    });
    await expect(
      page.locator('[data-markdown-view][data-md-path="docs/failed-reload.md"]'),
    ).toBeVisible();
    await page.locator('[data-md-mode="live"]').click();

    const filePane = page.locator('[data-file-path="docs/failed-reload.md"]');
    const editorHost = filePane.locator("[data-cm-editor]");
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    const saveBtn = filePane.locator("[data-file-save]");
    const dirtyDot = page.locator('[data-tab-id="fs:docs/failed-reload.md"] .rs-tab-dirty-dot');
    const checkbox = editorHost.locator('.cm-line[data-file-line="3"] input.cm-md-task-checkbox');

    // 1. Toggle checkbox (- [ ] -> - [x]) in Live mode.
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();
    await expect(filePane).toHaveAttribute("data-dirty", "true");
    await expect(saveBtn).toBeEnabled();

    // 2. Externally write conflicting content to disk, then click Save to trigger the conflict banner.
    await writeFile(
      mdPath,
      Buffer.from("# Conflicting Disk Content\n\n- [ ] External change\n", "utf8"),
    );
    await saveBtn.click();
    const conflictBanner = filePane.locator("[data-save-conflict-banner]");
    await expect(conflictBanner).toBeVisible();

    // 3. Delete the file on disk, then click Reload.
    await rm(mdPath);
    await filePane.locator("[data-conflict-reload]").click();

    // 4. Verify read failure error is surfaced and unsaved buffer, dirty state, conflict banner, and undo remain intact.
    const saveErrorBanner = filePane.locator("[data-save-error]");
    await expect(saveErrorBanner).toBeVisible();
    await expect(saveErrorBanner).toContainText(/not found/i);

    await expect(editorHost).toBeVisible();
    await expect(checkbox).toBeVisible();
    await expect(checkbox).toBeChecked();
    await expect(dirtyDot).toBeVisible();
    await expect(filePane).toHaveAttribute("data-dirty", "true");
    await expect(conflictBanner).toBeVisible();

    // 5. Verify Meta+z undo still works on the preserved unsaved buffer.
    await editorHost.locator('.cm-line[data-file-line="1"]').click();
    await page.keyboard.press("Meta+z");
    await expect(checkbox).not.toBeChecked();
    await expect(dirtyDot).toBeVisible();
    await expect(conflictBanner).toBeVisible();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("D5 regression: large mixed CRLF/LF document handles 200 keystrokes, CRLF break undo/redo, checkbox toggle, and byte-exact CAS save", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-d5-large-mixed-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    const lines: string[] = [
      "# Large Mixed Document\r\n",
      "\r\n",
      "- [x] Done item\n",
      "- [ ] Toggle large doc task\r\n",
      "Editable line: \n",
    ];
    for (let i = 6; i <= 10_005; i++) {
      lines.push(`Line ${i} payload${i % 2 === 0 ? "\r\n" : "\n"}`);
    }
    const largeContent = lines.join("");
    const largePath = join(repo.repoDir, "docs", "large-mixed.md");
    await writeFile(largePath, Buffer.from(largeContent, "utf8"));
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
    await expect(page.locator("[data-composer]")).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { rel_path: "docs/large-mixed.md", line: 1, pin: true },
        }),
      );
    });

    const filePane = page.locator('[data-file-path="docs/large-mixed.md"]');
    const editorHost = filePane.locator("[data-cm-editor]");
    await expect(editorHost).toBeVisible();
    await expect(editorHost).toHaveAttribute("data-cm-md-mode", "live");

    const saveBtn = filePane.locator("[data-file-save]");
    const dirtyDot = page.locator('[data-tab-id="fs:docs/large-mixed.md"] .rs-tab-dirty-dot');

    // 1. Type 200 single-line characters on line 5 (exercises zero-copy fast path for non-break edits).
    const editableLine = editorHost.locator('.cm-line[data-file-line="5"]');
    await expect(editableLine).toBeVisible();
    await editableLine.click();
    await page.keyboard.press("Meta+ArrowRight");
    const typedPayload = "a".repeat(200);
    await page.keyboard.type(typedPayload);
    await expect(editableLine).toContainText(`Editable line: ${typedPayload}`);
    await expect(dirtyDot).toBeVisible();

    // 2. Delete the CRLF break at the end of line 1 via Backspace on blank line 2.
    await editorHost.locator('.cm-line[data-file-line="2"]').click();
    await page.keyboard.press("Backspace");
    await expect(editorHost.locator('.cm-line[data-file-line="2"]')).toContainText("Done item");

    // 3. Undo (Meta+z) -> Redo (Meta+Shift+z) -> Undo (Meta+z) restores line 2 and its CRLF break.
    await page.keyboard.press("Meta+z");
    await expect(editorHost.locator('.cm-line[data-file-line="3"]')).toContainText("Done item");

    await page.keyboard.press("Meta+Shift+z");
    await expect(editorHost.locator('.cm-line[data-file-line="2"]')).toContainText("Done item");

    await page.keyboard.press("Meta+z");
    await expect(editorHost.locator('.cm-line[data-file-line="3"]')).toContainText("Done item");

    // 4. Toggle line 4 checkbox (- [ ] Toggle large doc task) and save via CAS.
    const checkbox = editorHost.locator('.cm-line[data-file-line="4"] input.cm-md-task-checkbox');
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();

    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();
    await expect(dirtyDot).toHaveCount(0);
    await expect(saveBtn).toBeDisabled();

    // 5. Byte-for-byte disk check across all 10,005 lines: ONLY the 200 typed chars and [ ] -> [x] changed.
    const savedBytes = await readFile(largePath);
    const expectedContent = largeContent
      .replace("Editable line: \n", `Editable line: ${typedPayload}\n`)
      .replace("- [ ] Toggle large doc task\r\n", "- [x] Toggle large doc task\r\n");
    const expectedBytes = Buffer.from(expectedContent, "utf8");
    expect(Buffer.compare(savedBytes, expectedBytes)).toBe(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("H3 regression: persistent tab & Markdown editor mounting preserves undo history, mdMode, and scopes Cmd+S to active tab", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST to pt-headless-host binary");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-h3-markdown-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let repo: FixtureRepo | undefined;
  let host: ChildProcess | undefined;

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);
    const mdRel = "docs/h3-notes.md";
    const tsRel = "src/h3-code.ts";
    const mdPath = join(repo.repoDir, mdRel);
    const tsPath = join(repo.repoDir, tsRel);
    const initialMd = "# H3 Notes\n\nInitial line\n";
    const initialTs = "export const h3 = 1;\n";
    await writeFile(mdPath, initialMd, "utf8");
    await writeFile(tsPath, initialTs, "utf8");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open Markdown file (pinned) and switch to Live mode.
    await page.evaluate((rel) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: rel, pin: true } }),
      );
    }, mdRel);
    const mdPane = page.locator(`[data-file-path="${mdRel}"]`);
    await expect(mdPane.locator("[data-markdown-view]")).toBeVisible();
    await mdPane.locator('[data-md-mode="live"]').click();

    const mdEditor = mdPane.locator("[data-cm-editor]");
    await expect(mdEditor).toBeVisible();
    await expect(mdEditor).toHaveAttribute("data-cm-md-mode", "live");

    // Edit line 3 in Live mode.
    const mdLine3 = mdEditor.locator('.cm-line[data-file-line="3"]');
    await mdLine3.click();
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.type(" edited-md");
    await expect(mdLine3).toContainText("Initial line edited-md");
    const mdDirtyDot = page.locator(`[data-tab-id="fs:${mdRel}"] .rs-tab-dirty-dot`);
    await expect(mdDirtyDot).toBeVisible();

    // 1. Toggle Live -> Read -> Live and verify CM6 undo history survives.
    await mdPane.locator('[data-md-mode="read"]').click();
    await expect(mdPane.locator("[data-markdown-view]")).toContainText(
      "Initial line edited-md",
    );
    await expect(mdEditor).toBeHidden();

    await mdPane.locator('[data-md-mode="live"]').click();
    await expect(mdEditor).toBeVisible();
    await mdEditor.locator(".cm-content").click();
    await page.keyboard.press("Meta+z");
    await expect(mdLine3).toContainText("Initial line");
    await expect(mdLine3).not.toContainText("edited-md");
    await page.keyboard.press("Meta+Shift+z");
    await expect(mdLine3).toContainText("Initial line edited-md");
    await expect(mdDirtyDot).toBeVisible();

    // 2. Open a second pinned code tab, edit it, and press Cmd+S: only active tab saves.
    await page.evaluate((rel) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: rel, pin: true } }),
      );
    }, tsRel);
    const tsPane = page.locator(`[data-file-path="${tsRel}"]`);
    const tsEditor = tsPane.locator("[data-cm-editor]");
    await expect(tsEditor).toBeVisible();
    const tsLine1 = tsEditor.locator('.cm-line[data-file-line="1"]');
    await tsLine1.click();
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.type(" // saved-only-active");
    const tsDirtyDot = page.locator(`[data-tab-id="fs:${tsRel}"] .rs-tab-dirty-dot`);
    await expect(tsDirtyDot).toBeVisible();

    await page.keyboard.press("Meta+s");
    await expect(tsDirtyDot).toHaveCount(0);
    expect(await readFile(tsPath, "utf8")).toContain("// saved-only-active");
    // Hidden markdown tab must remain dirty and untouched on disk.
    await expect(mdDirtyDot).toBeVisible();
    expect(await readFile(mdPath, "utf8")).toBe(initialMd);

    // 3. Switch back to markdown tab: mdMode is still Live and CM6 undo still works.
    await page.locator(`[data-tab-id="fs:${mdRel}"] .rs-tab-btn`).click();
    await expect(mdPane).toBeVisible();
    await expect(mdPane.locator('[data-md-mode="live"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(mdEditor).toBeVisible();
    await mdEditor.locator(".cm-content").click();
    await page.keyboard.press("Meta+z");
    await expect(mdLine3).not.toContainText("edited-md");
    await expect(mdDirtyDot).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});

test("REQ-127: Markdown toolbar fits 240px minimum sidebar width and search/replace panel keeps replace controls on one row", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary, "Set PT_HOST to pt-headless-host binary");

  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-req127-layout-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let repo: FixtureRepo | undefined;
  let host: ChildProcess | undefined;

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir)]);
    const mdRel = "docs/req127-layout.md";
    await writeFile(
      join(repo.repoDir, mdRel),
      "# Layout Check\n\nAlpha beta gamma\nDelta epsilon zeta\n",
      "utf8",
    );

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "New session" }).first().click();
    const pickerInput = page.locator("[data-modal-primary]");
    await expect(pickerInput).toBeVisible();
    await pickerInput.fill(repo.repoDir);
    await pickerInput.press("Enter");
    await expect(page.locator("[data-composer]")).toBeVisible();

    // Open Markdown file in Live mode so Read/Live/Source + Go-to-line + Save + Refresh are all mounted.
    await page.evaluate((rel) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", { detail: { rel_path: rel, pin: true } }),
      );
    }, mdRel);
    const mdPane = page.locator(`[data-file-path="${mdRel}"]`);
    await expect(mdPane.locator("[data-markdown-view]")).toBeVisible();
    await mdPane.locator('[data-md-mode="live"]').click();
    const mdEditor = mdPane.locator("[data-cm-editor]");
    await expect(mdEditor).toBeVisible();

    // 1. Open CM6 search/replace panel and verify Replace input + Replace + Replace All share a row below Search at 1340x870.
    await mdEditor.locator(".cm-content").click();
    await page.keyboard.press("Meta+f");
    const searchPanel = mdEditor.locator(".cm-panel.cm-search");
    await expect(searchPanel).toBeVisible();

    const assertReplaceRowGeometry = async (label: string) => {
      const panelBox = await searchPanel.boundingBox();
      const searchInput = searchPanel.locator('input[name="search"]');
      const replaceInput = searchPanel.locator('input[name="replace"]');
      const replaceBtn = searchPanel.locator('button[name="replace"]');
      const replaceAllBtn = searchPanel.locator('button[name="replaceAll"]');
      await expect(searchInput).toBeVisible();
      await expect(replaceInput).toBeVisible();
      await expect(replaceBtn).toBeVisible();
      await expect(replaceAllBtn).toBeVisible();

      const searchBox = await searchInput.boundingBox();
      const replaceInputBox = await replaceInput.boundingBox();
      const replaceBtnBox = await replaceBtn.boundingBox();
      const replaceAllBtnBox = await replaceAllBtn.boundingBox();
      expect(panelBox, `${label}: searchPanel box`).toBeTruthy();
      expect(searchBox, `${label}: searchInput box`).toBeTruthy();
      expect(replaceInputBox, `${label}: replaceInput box`).toBeTruthy();
      expect(replaceBtnBox, `${label}: replaceBtn box`).toBeTruthy();
      expect(replaceAllBtnBox, `${label}: replaceAllBtn box`).toBeTruthy();

      expect(
        replaceInputBox!.y,
        `${label}: replace input should sit below search input`,
      ).toBeGreaterThan(searchBox!.y + 10);
      expect(
        Math.abs(replaceInputBox!.y - replaceBtnBox!.y),
        `${label}: replace input and Replace button must share the same row`,
      ).toBeLessThan(10);
      expect(
        Math.abs(replaceInputBox!.y - replaceAllBtnBox!.y),
        `${label}: replace input and Replace All button must share the same row`,
      ).toBeLessThan(10);

      const panelRight = panelBox!.x + panelBox!.width + 1;
      expect(
        replaceInputBox!.x + replaceInputBox!.width,
        `${label}: replace input must fit within search panel right edge`,
      ).toBeLessThanOrEqual(panelRight);
      expect(
        replaceBtnBox!.x + replaceBtnBox!.width,
        `${label}: Replace button must fit within search panel right edge`,
      ).toBeLessThanOrEqual(panelRight);
      expect(
        replaceAllBtnBox!.x + replaceAllBtnBox!.width,
        `${label}: Replace All button must fit within search panel right edge`,
      ).toBeLessThanOrEqual(panelRight);
    };

    await assertReplaceRowGeometry("1340x870");

    // 2. Resize right sidebar down to its 240px minimum width and verify the Markdown toolbar never overflows.
    const resizer = page.locator("[data-workbench-resizer]");
    await expect(resizer).toBeVisible();
    const resizerBox = await resizer.boundingBox();
    expect(resizerBox).toBeTruthy();
    await page.mouse.move(
      resizerBox!.x + resizerBox!.width / 2,
      resizerBox!.y + resizerBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(1320, resizerBox!.y + resizerBox!.height / 2, { steps: 12 });
    await page.mouse.up();

    const sidebarBox = await page.locator("[data-right-sidebar]").boundingBox();
    expect(sidebarBox).toBeTruthy();
    expect(sidebarBox!.width).toBeGreaterThanOrEqual(238);
    expect(sidebarBox!.width).toBeLessThanOrEqual(244);

    await assertReplaceRowGeometry("1340x870 (240px sidebar)");

    const toolbar = mdPane.locator(".file-bar.file-toolbar");
    await expect(toolbar).toBeVisible();
    const toolbarOverflow = await toolbar.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(toolbarOverflow.scrollWidth).toBeLessThanOrEqual(toolbarOverflow.clientWidth + 1);

    const gotoInput = toolbar.locator(".file-goto-input");
    await expect(gotoInput).toBeVisible();
    await gotoInput.fill("1234");
    await expect(gotoInput).toHaveValue("1234");
    const gotoOverflow = await gotoInput.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(
      gotoOverflow.scrollWidth,
      "Go-to-line input must not clip 4-digit numbers at 240px sidebar width",
    ).toBeLessThanOrEqual(gotoOverflow.clientWidth + 1);

    const toolbarBox = await toolbar.boundingBox();
    expect(toolbarBox).toBeTruthy();
    for (const sel of [
      '[data-md-mode="read"]',
      '[data-md-mode="live"]',
      '[data-md-mode="source"]',
      ".file-goto-input",
      ".file-goto button",
      "[data-file-save]",
      ".ft-refresh",
    ]) {
      const btn = toolbar.locator(sel);
      await expect(btn).toBeVisible();
      const box = await btn.boundingBox();
      expect(box, `control ${sel} box`).toBeTruthy();
      expect(box!.x, `control ${sel} left edge inside toolbar`).toBeGreaterThanOrEqual(
        toolbarBox!.x - 1,
      );
      expect(
        box!.x + box!.width,
        `control ${sel} right edge inside toolbar`,
      ).toBeLessThanOrEqual(toolbarBox!.x + toolbarBox!.width + 1);
    }

    // 3. Resize viewport to 760x520 and re-verify Replace row geometry.
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(searchPanel).toBeVisible();
    await assertReplaceRowGeometry("760x520");

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    await repo?.cleanup();
    await rm(runtimeDir, { recursive: true, force: true });
  }
});
