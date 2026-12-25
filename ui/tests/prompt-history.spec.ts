import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

function projectHistoryKey(projectPath: string): string {
  let key = "";
  for (const ch of projectPath) {
    if (ch === "/" || ch === "\\") {
      if (!key.endsWith("_")) key += "_";
    } else if (/^[A-Za-z0-9._-]$/.test(ch)) {
      key += ch;
    } else if (!key.endsWith("_")) {
      key += "_";
    }
  }
  key = key.replace(/^_+|_+$/g, "");
  return key || "root";
}

test("N6: Ctrl+R reverse-incremental search, draft+attachment stash/restore, and fail-closed read-only notice", async ({
  page,
}) => {
  test.setTimeout(90_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-n6-history-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  const configDir = join(runtimeDir, "config");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    await Promise.all([mkdir(dataDir), mkdir(stateDir), mkdir(configDir)]);

    const canonicalRepoDir = await realpath(repo.repoDir);
    const historyDir = join(
      configDir,
      "prompt_history",
      projectHistoryKey(canonicalRepoDir),
    );
    await mkdir(historyDir, { recursive: true });
    const historyFile = join(historyDir, "prompt_prompt.txt");
    const seededLines = [
      JSON.stringify({ text: "Deploy staging release", kind: "prompt", seq: 0 }),
      JSON.stringify({ text: "Inspect crate layout", kind: "prompt", seq: 1 }),
      JSON.stringify({ text: "Inspect prompt history", kind: "prompt", seq: 2 }),
      JSON.stringify({ text: "Check clippy warnings", kind: "prompt", seq: 3 }),
    ].join("\n") + "\n";
    await writeFile(historyFile, seededLines, "utf8");

    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir",
        dataDir,
        "--project-dir",
        canonicalRepoDir,
        "--session-id",
        "0n6hst-history",
        "--title",
        "N6 Prompt History",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    host = spawn(
      resolve(hostBinary!),
      ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PT_NO_BROWSER_OPEN: "1" },
      },
    );
    const bootUrl = await nextLine(host, "pt-headless-host");

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(bootUrl, { waitUntil: "domcontentloaded" });
    await page
      .locator(".session")
      .filter({ hasText: "N6 Prompt History" })
      .locator("button.fill")
      .click();

    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // 1. Ctrl+R opens inline reverse-incremental search over seeded upstream prompt_history.
    await composer.click();
    await composer.press("Control+KeyR");
    const searchBar = page.locator("[data-prompt-history-search]");
    const searchInput = page.locator("[data-prompt-history-input]");
    const preview = page.locator("[data-prompt-history-preview]");
    const count = page.locator("[data-prompt-history-count]");

    await expect(searchBar).toBeVisible();
    await expect(searchInput).toBeFocused();
    await expect(preview).toHaveText("Check clippy warnings");
    await expect(count).toHaveText("1/4");

    const evidenceDir = process.env.PT_N6_EVIDENCE_DIR?.trim() || "";
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
    }

    // 2. Typing filters matches; Ctrl+R cycles older; Ctrl+S cycles newer; Enter accepts.
    await searchInput.fill("inspect");
    await expect(count).toHaveText("1/2");
    await expect(preview).toHaveText("Inspect prompt history");

    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, "n6-normal.png") });
      await page.setViewportSize({ width: 760, height: 520 });
      await expect(searchBar).toBeVisible();
      await page.screenshot({ path: join(evidenceDir, "n6-narrow.png") });
      await page.setViewportSize({ width: 1340, height: 870 });
    }

    await searchInput.press("Control+KeyR");
    await expect(count).toHaveText("2/2");
    await expect(preview).toHaveText("Inspect crate layout");

    await searchInput.press("Control+KeyS");
    await expect(count).toHaveText("1/2");
    await expect(preview).toHaveText("Inspect prompt history");

    await searchInput.press("Enter");
    await expect(searchBar).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toContainText("Inspect prompt history");

    // A fresh simulator has no transcript to reference until the first turn.
    await composer.press("Enter");
    await expect(page.locator(".duration").first()).toContainText("Worked for", {
      timeout: 15_000,
    });

    // 3. Stashed draft + attachments (reference chip + image) restored on Escape, preserved on Enter.
    await composer.fill("Unsent `draft` with attachments");
    const transcriptPara = page.locator(".pane .markdown p").first();
    await expect(transcriptPara).toBeVisible();
    const paraBox = await transcriptPara.boundingBox();
    if (!paraBox) throw new Error("Transcript paragraph has no bounding box");
    await page.mouse.dblclick(paraBox.x + 20, paraBox.y + paraBox.height / 2);
    const pin = page.locator(".pin");
    await expect(pin).toBeVisible();
    await pin.getByRole("button", { name: "Comment" }).dblclick();
    await expect(pin).toHaveCount(0);
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    await page.locator('.compose input[type="file"]').setInputFiles({
      name: "dot.png",
      mimeType: "image/png",
      buffer: Buffer.from(pngBase64, "base64"),
    });
    await expect(composer.locator(".chip")).toHaveCount(1);
    const chipText = await composer.locator(".chip").first().textContent();
    expect(chipText).toBeTruthy();
    await expect(page.locator(".compose img")).toHaveCount(1);

    await composer.click();
    await composer.press("Control+KeyR");
    await expect(searchBar).toBeVisible();
    await searchInput.fill("deploy");
    await expect(preview).toHaveText("Deploy staging release");

    // Escape cancels and restores exact draft text + reference chip + attached image.
    await searchInput.press("Escape");
    await expect(searchBar).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toContainText("Unsent `draft` with attachments");
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(page.locator(".compose img")).toHaveCount(1);

    // Enter keeps attachments in the original draft, out of the recalled prompt.
    await composer.press("Control+KeyR");
    await searchInput.fill("deploy");
    await expect(preview).toHaveText("Deploy staging release");
    await searchInput.press("Enter");
    await expect(searchBar).toHaveCount(0);
    await expect(composer).toHaveText("Deploy staging release");
    await expect(composer.locator(".chip")).toHaveCount(0);
    await expect(page.locator(".compose img")).toHaveCount(0);
    // Discard the recall so restoring the draft doesn't stash it in turn.
    await composer.fill("");
    await page.locator("[data-restore-stashed-draft]").click();
    await expect(composer.locator(".cm-md-inline-code")).toHaveText("`draft`");
    await expect(composer.locator(".chip")).toHaveText(chipText!);
    await expect(composer.locator(".chip")).toHaveCount(1);
    await expect(page.locator(".compose img")).toHaveCount(1);

    // 4. Regression: focusing/editing composer or sending while Ctrl+R is open closes search and never resurrects stale stash on Escape.
    await page.locator('.compose button[title="Remove image"]').click();
    await composer.fill("DRAFT-ONE");
    await composer.press("Control+KeyR");
    await expect(searchBar).toBeVisible();
    await composer.click();
    await expect(searchBar).toHaveCount(0);
    await composer.press("End");
    await composer.pressSequentially(" PLUS-MORE");
    await composer.press("Escape");
    await expect(searchBar).toHaveCount(0);
    await expect(composer).toHaveText("DRAFT-ONE PLUS-MORE");

    await composer.fill("Prompt sent while Ctrl+R open");
    await composer.press("Control+KeyR");
    await expect(searchBar).toHaveCount(1);
    await expect(searchBar).toBeVisible();
    await page.locator('.compose button[title="Send"]').click();
    await expect(searchBar).toHaveCount(0);
    await expect(page.getByText("Prompt sent while Ctrl+R open")).toBeVisible({
      timeout: 15_000,
    });
    await composer.press("Escape");
    await expect(searchBar).toHaveCount(0);
    await expect(composer).toHaveText("");

    // 5. Unparseable prompt_history file surfaces short read-only notice and stays untouched on disk.
    const corruptContent =
      '{"text":"ok","kind":"prompt","seq":0}\n{corrupt-json-line\n';
    await writeFile(historyFile, corruptContent, "utf8");

    await composer.click();
    await composer.press("Control+KeyR");
    await expect(searchBar).toBeVisible();
    const notice = page.locator("[data-prompt-history-notice]");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("prompt_prompt.txt is read-only (line 2:");
    await expect(notice).not.toContainText(configDir);
    await searchInput.press("Escape");
    await expect(searchBar).toHaveCount(0);

    // Sending a prompt while the history file is corrupt leaves the corrupt file bytes untouched.
    await composer.fill("Send while history is corrupt");
    await composer.press("Enter");
    await expect(page.getByText("Send while history is corrupt")).toBeVisible({
      timeout: 15_000,
    });
    expect(await readFile(historyFile, "utf8")).toBe(corruptContent);

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await repo?.cleanup().catch(() => {});
    await rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
  }
});
