import { test, expect } from "@playwright/test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test("shared fixture repo builder and scripted pt-sim file-tools turn work live and on reopen", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-fixtures-smoke-"));
  const dataDir = join(runtimeDir, "data");
  const state1 = join(runtimeDir, "state-live");
  const state2 = join(runtimeDir, "state-reopen");
  let fixture: ChildProcess | undefined;
  let host1: ChildProcess | undefined;
  let host2: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();

    // 1. Verify fixture repo contents, workspaces, multi-hunk diff, HTML, GFM, PNG, SVG.
    for (const p of [
      repo.files.rootNotes, repo.files.nestedNotes, repo.files.deepNotes,
      repo.files.workspaceANotes, repo.files.workspaceBNotes, repo.files.added,
    ]) {
      expect(existsSync(p)).toBe(true);
    }
    expect(existsSync(repo.files.deleted)).toBe(false);

    const jj = (args: string[]) =>
      spawnSync("jj", ["--no-pager", ...args], { cwd: repo!.repoDir, env: repo!.jjEnv, encoding: "utf8" });
    expect(jj(["workspace", "list"]).stdout).toMatch(/a:[\s\S]*b:/);
    const statusOut = jj(["status"]).stdout;
    expect(statusOut).toContain("M src/modified.ts");
    expect(statusOut).toContain("M src/multi_hunk.ts");
    expect(statusOut).toContain("D src/obsolete.ts");
    expect(statusOut).toContain("A src/added.ts");
    expect(jj(["diff", "--git", "src/multi_hunk.ts"]).stdout.match(/^@@ /gm)?.length).toBe(3);

    const [htmlText, gfmText, pngBuf, svgText] = await Promise.all([
      readFile(repo.files.artifactHtml, "utf8"),
      readFile(repo.files.gfmMarkdown, "utf8"),
      readFile(repo.files.pngImage),
      readFile(repo.files.svgImage, "utf8"),
    ]);
    expect(htmlText).toContain('id="action-btn"');
    expect(gfmText).toContain("- [x]");
    expect(gfmText).toContain("- [ ]");
    expect(gfmText).toContain("| Feature | Path | Status |");
    expect(pngBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(svgText).toContain("<svg ");

    // 2. Start pt-sim-fixture (--scenario file-tools) + live headless host.
    await Promise.all([mkdir(dataDir), mkdir(state1), mkdir(state2)]);
    fixture = spawn(
      resolve(simBinary!),
      [
        "--data-dir", dataDir, "--project-dir", repo.repoDir,
        "--session-id", "0a3fxt-fixture-smoke", "--title", "A3 File Tools Smoke",
        "--scenario", "file-tools",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info.scenario).toBe("file-tools");

    const started1 = await startHost(state1, dataDir);
    host1 = started1.child;
    await page.goto(started1.bootUrl);
    const row = page.locator(".session").filter({ hasText: "A3 File Tools Smoke" });
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.locator("button.fill").click();

    await expect(page.locator("[data-composer]")).toBeVisible({ timeout: 15_000 });
    await page.locator("[data-composer]").fill("Apply scripted workspace file edits");
    await page.getByTitle("Send", { exact: true }).click();

    await expect(page.locator(".duration").first()).toContainText("Worked for", { timeout: 15_000 });
    await expect(page.locator('[data-origin="Agent answer"]').first()).toContainText("File tool summary");
    await page.locator(".duration").first().click();
    await expect(page.locator("details.group").first()).toBeVisible();
    await expect(page.locator(".toast.error")).toHaveCount(0);

    // 3. Verify pt-sim projected /history exposes write_target + live_display.diff_preview.
    const cred = JSON.parse(await readFile(join(startup.admin_info.session_dir, "credential.json"), "utf8"));
    const projRes = await request.get(`${startup.base_url}/history`, {
      headers: { Authorization: `Bearer ${cred.token}` },
    });
    expect(projRes.status()).toBe(200);
    const projected = await projRes.json();
    expect(projected.session_id).toMatch(
      /^[0-9abcdefghjkmnpqrstvwxyz]{6}-[a-z][a-z0-9_]*(?:-[a-z][a-z0-9_]*)?$/,
    );
    expect(typeof projected.limit).toBe("number");
    const byId = new Map(
      (projected.items as Array<Record<string, unknown>>)
        .filter((i) => i.type === "tool_result")
        .map((i) => [String(i.call_id), i]),
    );
    expect(byId.size).toBe(4);
    expect(byId.get("call-write-generated")?.write_target).toBe(join(repo.workspaces.a, "generated.md"));
    expect(byId.get("call-edit-notes")?.write_target).toBe(join(repo.workspaces.a, "notes.md"));
    expect(byId.get("call-delete-obsolete")?.write_target).toBe(repo.files.deleted);
    expect((byId.get("call-edit-notes")?.live_display as Record<string, unknown>)?.diff_preview).toBeTruthy();

    // 4. Cold reopen via fresh headless host reading pt-sim history.
    stopChild(host1);
    host1 = undefined;
    const started2 = await startHost(state2, dataDir);
    host2 = started2.child;
    await page.goto(started2.bootUrl);
    const reopened = page.locator(".session").filter({ hasText: "A3 File Tools Smoke" });
    await expect(reopened).toBeVisible({ timeout: 15_000 });
    await reopened.locator("button.fill").click();
    await expect(page.locator('[data-origin="Agent answer"]').first()).toContainText("File tool summary", { timeout: 15_000 });
    await expect(page.locator(".toast.error")).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host2);
    stopChild(host1);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    if (repo) {
      const repoRoot = repo.root;
      await repo.cleanup();
      expect(existsSync(repoRoot)).toBe(false);
    }
  }
});
