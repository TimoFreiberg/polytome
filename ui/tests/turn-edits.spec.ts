import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("F4: turn edits card, shell exclusion, E3 file routing, filtered working-copy diff, reopened parity, and rewind truncation", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-f4-turn-edits-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const evidenceDir = process.env.PT_F4_EVIDENCE_DIR;
  if (evidenceDir) {
    await mkdir(evidenceDir, { recursive: true });
  }

  try {
    repo = await createFixtureRepo();
    // Create shell-created files on disk in both repo root and .workspaces/a —
    // they must NOT appear in the built-in tool turn card.
    await writeFile(
      join(repo.repoDir, "shell_created.txt"),
      "created via shell, not built-in file tools\n",
    );
    await writeFile(
      join(repo.workspaces.a, "shell_ws.txt"),
      "created via shell in workspace a\n",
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
        "0f4edt-turn-edits",
        "--title",
        "F4 Turn Edits",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    const startup = JSON.parse(await nextLine(fixture, "pt-sim-fixture"));
    expect(startup.admin_info.scenario).toBe("default");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "F4 Turn Edits", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    // Turn 1 (default scenario): 2 file_read calls (excluded) + 1 file_edit on src/Dashboard.tsx.
    await composer.click();
    await composer.fill("Update Dashboard layout");
    await composer.press("Enter");
    await expect(page.getByText("Grouped the latency bars")).toBeVisible({ timeout: 20_000 });

    const turn1Card = page.locator("[data-turn-edits-card]").first();
    await expect(turn1Card).toBeVisible({ timeout: 15_000 });
    await expect(turn1Card).toContainText("Edited 1 file");
    await expect(turn1Card).not.toContainText("(via tools)");
    await expect(turn1Card).not.toContainText("Shell edits excluded");
    await turn1Card.locator("[data-turn-edits-toggle]").click();
    await expect(turn1Card.locator("[data-turn-edit-file]")).toHaveCount(1);
    await expect(
      turn1Card.locator('[data-turn-edit-file="src/Dashboard.tsx"]'),
    ).toBeVisible();
    // file_read on src/latency.ts must NOT appear in the turn edits card.
    await expect(turn1Card.locator("[data-turn-edits-list]")).not.toContainText(
      "src/latency.ts",
    );
    await turn1Card.locator("[data-turn-edits-toggle]").click();

    // Turn 2: scripted file-tools turn (pushd + write + edit + delete).
    fixture.stdin!.write(JSON.stringify({ cmd: "enqueue_file_tools_turn" }) + "\n");
    await composer.click();
    await composer.fill("Apply scripted file-tool edits");
    await composer.press("Enter");
    await expect(page.getByText("File tool summary")).toBeVisible({ timeout: 20_000 });

    await expect(page.locator("[data-turn-edits-card]")).toHaveCount(2, {
      timeout: 15_000,
    });
    const card = page.locator("[data-turn-edits-card]").nth(1);
    await expect(card).toBeVisible();
    await expect(card).toContainText("Edited 3 files");
    await expect(card).not.toContainText("(via tools)");
    await expect(card).not.toContainText("Shell edits excluded");
    await expect(card.locator("[data-turn-edits-counts]")).toContainText("+3");
    await expect(card.locator("[data-turn-edits-counts]")).toContainText("2");

    // Expand card and verify exact edited files + bounded DiffPreviews; shell files excluded.
    await card.locator("[data-turn-edits-toggle]").click();
    await expect(card).toHaveAttribute("data-turn-edits-expanded", "true");
    const list = card.locator("[data-turn-edits-list]");
    await expect(list).toBeVisible();
    await expect(list.locator("[data-turn-edit-file]")).toHaveCount(3);
    await expect(
      list.locator('[data-turn-edit-file=".workspaces/a/generated.md"]'),
    ).toBeVisible();
    await expect(
      list.locator('[data-turn-edit-file=".workspaces/a/notes.md"]'),
    ).toBeVisible();
    await expect(
      list.locator('[data-turn-edit-file="src/obsolete.ts"]'),
    ).toBeVisible();
    await expect(list).not.toContainText("shell_created.txt");
    await expect(list).not.toContainText("shell_ws.txt");

    // Bounded DiffPreviews are rendered inside the expanded card.
    await expect(
      list.locator('[data-turn-edit-preview=".workspaces/a/generated.md"]'),
    ).toContainText("# Generated in Workspace A");
    await expect(
      list.locator('[data-turn-edit-preview=".workspaces/a/notes.md"]'),
    ).toContainText("Status: updated via scripted edit");
    await expect(
      list.locator('[data-turn-edit-preview="src/obsolete.ts"]'),
    ).toContainText("export const obsolete = true;");

    // Click "View working-copy diff" -> opens JJ Diff tab filtered to edited paths with honest label.
    await card.locator("[data-view-wc-diff]").click();
    const diffViewer = page.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    const filterBanner = diffViewer.locator("[data-diff-filter-banner]");
    await expect(filterBanner).toBeVisible();
    await expect(filterBanner).toContainText("Working copy · may include other edits");
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(diffViewer.locator("[data-diff-workspace]")).toHaveValue("a");
    // In .workspaces/a, notes.md is modified and included; shell_ws.txt is filtered out.
    await expect(diffViewer.locator('[data-diff-file="notes.md"]')).toBeVisible();
    await expect(diffViewer.locator('[data-diff-file="shell_ws.txt"]')).toHaveCount(0);

    // Gate V normal screenshot (1340x870): expanded turn card + filtered working-copy diff.
    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, "f4-normal.png") });
    }

    // Gate V narrow screenshot (760x520).
    await page.setViewportSize({ width: 760, height: 520 });
    await expect(filterBanner).toBeVisible();
    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, "f4-narrow.png") });
    }
    await page.setViewportSize({ width: 1340, height: 870 });

    // Switch workspace dropdown to Repo root while filter is active -> only src/obsolete.ts matches.
    await diffViewer.locator("[data-diff-workspace]").selectOption("");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "");
    await expect(diffViewer.locator('[data-diff-file="src/obsolete.ts"]')).toBeVisible();
    await expect(diffViewer.locator('[data-diff-file="src/modified.ts"]')).toHaveCount(0);
    await expect(diffViewer.locator('[data-diff-file="shell_created.txt"]')).toHaveCount(0);

    // Click "Show all files" -> clears filter and reveals all repo-root working-copy changes.
    await diffViewer.locator("[data-diff-clear-filter]").click();
    await expect(filterBanner).toHaveCount(0);
    await expect(diffViewer.locator('[data-diff-file="src/modified.ts"]')).toBeVisible();
    await expect(diffViewer.locator('[data-diff-file="shell_created.txt"]')).toBeVisible();

    // Clicking files in the expanded card routes through E3 rules:
    // 1) Live file in .workspaces/a opens .workspaces/a/notes.md.
    await list.locator('[data-turn-edit-open=".workspaces/a/notes.md"]').click();
    await expect(page.locator('[data-file-path=".workspaces/a/notes.md"]')).toBeVisible({
      timeout: 15_000,
    });

    // 2) Deleted file src/obsolete.ts shows "File no longer exists" + retained DiffPreview.
    await list.locator('[data-turn-edit-open="src/obsolete.ts"]').click();
    const missingNotice = page.locator("[data-file-missing-notice]");
    await expect(missingNotice).toBeVisible({ timeout: 15_000 });
    await expect(missingNotice).toContainText("File no longer exists");
    await page.locator("[data-open-retained-diff]").click();
    await expect(page.locator("[data-retained-diff-preview]")).toContainText(
      "Deleted src/obsolete.ts",
    );

    // 3) Delete .workspaces/a mid-session -> clicking .workspaces/a/notes.md falls back to repo root.
    await rm(repo.workspaces.a, { recursive: true, force: true });
    await list.locator('[data-turn-edit-open=".workspaces/a/notes.md"]').click();
    await expect(page.locator('[data-file-path="notes.md"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator("[data-workspace-fallback-banner]")).toContainText(
      "Opened from repo root; workspace removed",
    );

    // Reload / reopen session -> assert identical live vs. reopened card parity.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^F4 Turn Edits/ }).click();
    const reopenedCards = page.locator("[data-turn-edits-card]");
    await expect(reopenedCards).toHaveCount(2, { timeout: 15_000 });
    await expect(reopenedCards.nth(0)).toContainText("Edited 1 file");
    await expect(reopenedCards.nth(0)).not.toContainText("(via tools)");
    await expect(reopenedCards.nth(0)).not.toContainText("Shell edits excluded");
    await expect(reopenedCards.nth(1)).toContainText("Edited 3 files");
    await expect(reopenedCards.nth(1)).not.toContainText("(via tools)");
    await expect(reopenedCards.nth(1)).not.toContainText("Shell edits excluded");
    await reopenedCards.nth(1).locator("[data-turn-edits-toggle]").click();
    await expect(
      reopenedCards
        .nth(1)
        .locator('[data-turn-edit-preview=".workspaces/a/notes.md"]'),
    ).toContainText("Status: updated via scripted edit");

    // Rewind to Turn 2's prompt -> Turn 2 and its edit card are truncated cleanly; Turn 1 stays.
    const secondTurn = page.locator("article[data-turn]").nth(1);
    await secondTurn.locator('button[aria-label="Rewind to this prompt"]').click();
    await secondTurn.getByRole("button", { name: "Rewind", exact: true }).click();
    await expect(page.locator("article[data-turn]")).toHaveCount(1, {
      timeout: 15_000,
    });
    await expect(page.locator("[data-turn-edits-card]")).toHaveCount(1, {
      timeout: 15_000,
    });
    await expect(page.locator("[data-turn-edits-card]").first()).toContainText(
      "Edited 1 file",
    );

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});

test("F4 regressions: repeated same-path edits, bounded DiffPreview omission, stale prompt_id exclusion, and workspace-scoped filter matching", async ({
  page,
}) => {
  test.setTimeout(120_000);
  test.skip(!hostBinary || !simBinary, "Set PT_HOST and PT_SIM_FIXTURE");

  let repo: FixtureRepo | undefined;
  const runtimeDir = await mkdtemp(join(tmpdir(), "pt-f4-regressions-"));
  const dataDir = join(runtimeDir, "data");
  const stateDir = join(runtimeDir, "state");
  let fixture: ChildProcess | undefined;
  let host: ChildProcess | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  try {
    repo = await createFixtureRepo();
    // Create identically named src/Dashboard.tsx in BOTH repo root and .workspaces/a
    // so both workspaces have working-copy changes for src/Dashboard.tsx.
    await mkdir(join(repo.repoDir, "src"), { recursive: true });
    await writeFile(
      join(repo.repoDir, "src", "Dashboard.tsx"),
      "export const Dashboard = () => 'root-updated';\n",
    );
    await mkdir(join(repo.workspaces.a, "src"), { recursive: true });
    await writeFile(
      join(repo.workspaces.a, "src", "Dashboard.tsx"),
      "export const Dashboard = () => 'workspace-a-updated';\n",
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
        "0f4reg-turn-edits",
        "--title",
        "F4 Regressions",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    fixture.stdin?.on("error", () => {});
    await nextLine(fixture, "pt-sim-fixture");

    const started = await startHost(stateDir, dataDir);
    host = started.child;

    const repoDir = repo.repoDir;
    const evidenceReqIds = new Set<number>();
    await page.routeWebSocket(/\/api\/bridge/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message === "string") {
          try {
            const parsed = JSON.parse(message);
            if (parsed?.req?.type === "session_evidence" && typeof parsed.id === "number") {
              evidenceReqIds.add(parsed.id);
            }
          } catch {
            // Ignore non-JSON frames.
          }
        }
        server.send(message);
      });
      server.onMessage((message) => {
        if (typeof message === "string") {
          try {
            const parsed = JSON.parse(message);
            if (
              typeof parsed?.id === "number" &&
              evidenceReqIds.delete(parsed.id) &&
              parsed?.res?.ok &&
              Array.isArray(parsed.res.data?.entries) &&
              parsed.res.data.entries.length > 0
            ) {
              const firstEntry = parsed.res.data.entries[0];
              const promptId = firstEntry?.prompt_id ?? null;
              const dashboardAbs = join(repoDir, "src", "Dashboard.tsx");
              parsed.res.data.entries = [
                {
                  call_id: "call-edit-dashboard-1",
                  prompt_id: promptId,
                  turn_index: 0,
                  kind: "edit",
                  abs_path: dashboardAbs,
                  diff_preview: {
                    summary: "Edited src/Dashboard.tsx (+1 -1)",
                    old_path: "src/Dashboard.tsx",
                    new_path: "src/Dashboard.tsx",
                    added_lines: 1,
                    removed_lines: 1,
                    omitted_line_count: 0,
                    lines: [
                      { kind: "removed", text: "const mode = 'single';" },
                      { kind: "added", text: "const mode = 'stacked';" },
                    ],
                  },
                },
                {
                  call_id: "call-edit-dashboard-2",
                  prompt_id: promptId,
                  turn_index: 0,
                  kind: "edit",
                  abs_path: dashboardAbs,
                  diff_preview: {
                    summary: "Edited src/Dashboard.tsx (+1 -1)",
                    old_path: "src/Dashboard.tsx",
                    new_path: "src/Dashboard.tsx",
                    added_lines: 1,
                    removed_lines: 1,
                    omitted_line_count: 17,
                    lines: [
                      { kind: "removed", text: "const legend = false;" },
                      { kind: "added", text: "const legend = true;" },
                    ],
                  },
                },
                {
                  call_id: "call-stale-rewound",
                  prompt_id: "prompt-rewound-stale",
                  turn_index: 0,
                  kind: "edit",
                  abs_path: join(repoDir, "src", "stale_rewound.ts"),
                  diff_preview: {
                    summary: "Edited src/stale_rewound.ts (+1 -0)",
                    old_path: "src/stale_rewound.ts",
                    new_path: "src/stale_rewound.ts",
                    added_lines: 1,
                    removed_lines: 0,
                    omitted_line_count: 0,
                    lines: [{ kind: "added", text: "export const stale = true;" }],
                  },
                },
              ];
              ws.send(JSON.stringify(parsed));
              return;
            }
          } catch {
            // Fall through and forward unmodified.
          }
        }
        ws.send(message);
      });
    });

    await page.setViewportSize({ width: 1340, height: 870 });
    await page.goto(started.bootUrl, { waitUntil: "domcontentloaded" });

    await page.getByRole("button", { name: "F4 Regressions", exact: true }).click();
    const composer = page.locator("[data-composer]");
    await expect(composer).toBeVisible();

    await composer.click();
    await composer.fill("Apply two identical-shape edits to Dashboard");
    await composer.press("Enter");
    await expect(page.getByText("Grouped the latency bars")).toBeVisible({ timeout: 20_000 });

    // 1) Repeated same-path built-in edits with identical (+1 -1) shape sum to +2 -2
    //    and stale rewound prompt_id at turn_index 0 is NOT attached.
    const card = page.locator("[data-turn-edits-card]").first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toContainText("Edited 1 file");
    await expect(card).not.toContainText("(via tools)");
    await expect(card).not.toContainText("Shell edits excluded");
    await expect(card.locator("[data-turn-edits-counts]")).toContainText("+2");
    await expect(card.locator("[data-turn-edits-counts]")).toContainText("2");

    await card.locator("[data-turn-edits-toggle]").click();
    const list = card.locator("[data-turn-edits-list]");
    await expect(list.locator("[data-turn-edit-file]")).toHaveCount(1);
    await expect(list).not.toContainText("stale_rewound.ts");

    // 2) Both distinct previews render, and the bounded preview renders its omitted-lines indicator.
    const previews = list.locator('[data-turn-edit-preview="src/Dashboard.tsx"]');
    await expect(previews).toHaveCount(2);
    await expect(previews.nth(0)).toContainText("const mode = 'stacked';");
    await expect(previews.nth(1)).toContainText("const legend = true;");
    await expect(previews.nth(1).locator(".retained-diff-omitted")).toContainText(
      "… 17 more lines omitted",
    );

    // 3) Repo-root filter path src/Dashboard.tsx matches in repo root,
    //    and MUST NOT match identically named src/Dashboard.tsx inside .workspaces/a.
    await card.locator("[data-view-wc-diff]").click();
    const diffViewer = page.locator("[data-diff-viewer]");
    await expect(diffViewer).toBeVisible({ timeout: 15_000 });
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "");
    await expect(diffViewer.locator('[data-diff-file="src/Dashboard.tsx"]')).toBeVisible();

    await diffViewer.locator("[data-diff-workspace]").selectOption("a");
    await expect(diffViewer).toHaveAttribute("data-diff-loading", "false", {
      timeout: 15_000,
    });
    await expect(diffViewer).toHaveAttribute("data-diff-loaded-workspace", "a");
    await expect(diffViewer.locator('[data-diff-file="src/Dashboard.tsx"]')).toHaveCount(0);

    // Clearing the filter confirms src/Dashboard.tsx truly exists in .workspaces/a's diff.
    await diffViewer.locator("[data-diff-clear-filter]").click();
    await expect(diffViewer.locator('[data-diff-file="src/Dashboard.tsx"]')).toBeVisible();

    expect(pageErrors).toEqual([]);
  } finally {
    stopChild(host);
    stopChild(fixture);
    await rm(runtimeDir, { recursive: true, force: true });
    await repo?.cleanup();
  }
});
