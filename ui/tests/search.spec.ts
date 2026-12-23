import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const hostBinary = process.env.PT_HOST;
const simBinary = process.env.PT_SIM_FIXTURE;

function stopChild(child?: ChildProcess) {
  if (child && child.exitCode === null && !child.signalCode) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* exited */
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

async function startFixture(
  dataDir: string,
  projectDir: string,
  sessionId: string,
  title: string,
) {
  const child = spawn(
    resolve(simBinary!),
    [
      "--data-dir",
      dataDir,
      "--project-dir",
      projectDir,
      "--session-id",
      sessionId,
      "--title",
      title,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin?.on("error", () => {});
  await nextLine(child, `pt-sim-fixture(${title})`);
  return child;
}

async function startHost(stateDir: string, dataDir: string, homeDir: string) {
  const child = spawn(
    resolve(hostBinary!),
    ["--state-dir", stateDir, "--data-dir", dataDir, "--dist", resolve("dist")],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        SHELL: "/bin/sh",
        HOME: homeDir,
        XDG_CONFIG_HOME: join(homeDir, ".config"),
        XDG_DATA_HOME: join(homeDir, ".local", "share"),
        XDG_STATE_HOME: join(homeDir, ".local", "state"),
        XDG_CACHE_HOME: join(homeDir, ".cache"),
      },
    },
  );
  return { child, bootUrl: await nextLine(child, "pt-headless-host") };
}

test.describe("N3 local SQLite FTS5 cross-session search", () => {
  test.skip(
    !hostBinary || !simBinary,
    "Set PT_HOST and PT_SIM_FIXTURE to run live FTS5 search tests",
  );

  test("searches saved log.jsonl in Cmd+K Text section, surfaces unknown format warning, and jumps with turn highlight", async ({
    page: p,
  }) => {
    p.on("pageerror", (err) => {
      throw err;
    });
    const root = await mkdtemp(join(tmpdir(), "pt-n3-search-"));
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const dataDir = join(root, "data");
    const projectDir = join(root, "repo");
    await mkdir(homeDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    let simA: ChildProcess | undefined;
    let simB: ChildProcess | undefined;
    let host: ChildProcess | undefined;

    try {
      simA = await startFixture(dataDir, projectDir, "0n3-alpha", "Alpha workspace");
      simB = await startFixture(dataDir, projectDir, "0n3-beta", "Beta telemetry audit");

      // Write a real Polytoken v0.10.4 format.json and PublicHistoryItemV1 log.jsonl for Session B.
      const betaDir = join(dataDir, "sessions-v1", "0n3-beta");
      await writeFile(
        join(betaDir, "format.json"),
        JSON.stringify({ format_version: 1 }) + "\n",
      );
      await writeFile(
        join(betaDir, "log.jsonl"),
        [
          JSON.stringify({
            index: 0,
            lineage: "AAAAAAAAAAAAAAAAAAAAAA",
            committed_at: "2026-12-18T10:00:00Z",
            attribution: {
              provenance: "captured",
              secret_coverage: "current_inventory",
            },
            public_payload: {
              state: "present",
              item: {
                raw_index: 0,
                lineage: "AAAAAAAAAAAAAAAAAAAAAA",
                attribution: {
                  provenance: "captured",
                  secret_coverage: "current_inventory",
                },
                prompt_id: "019c0000-0000-7000-8000-000000000001",
                emitted_at: "2026-12-18T10:00:00Z",
                body: {
                  type: "user_message",
                  content: {
                    text: "Please inspect the cobalt_quantum_telemetry pipeline",
                    truncated: false,
                  },
                },
              },
            },
          }),
          JSON.stringify({
            index: 1,
            lineage: "AAAAAAAAAAAAAAAAAAAAAA",
            committed_at: "2026-12-18T10:00:01Z",
            attribution: {
              provenance: "captured",
              secret_coverage: "current_inventory",
            },
            public_payload: {
              state: "non_public",
            },
          }),
          JSON.stringify({
            index: 2,
            lineage: "AAAAAAAAAAAAAAAAAAAAAA",
            committed_at: "2026-12-18T10:00:02Z",
            attribution: {
              provenance: "captured",
              secret_coverage: "current_inventory",
            },
            public_payload: {
              state: "present",
              item: {
                raw_index: 2,
                lineage: "AAAAAAAAAAAAAAAAAAAAAA",
                attribution: {
                  provenance: "captured",
                  secret_coverage: "current_inventory",
                },
                prompt_id: "019c0000-0000-7000-8000-000000000001",
                emitted_at: "2026-12-18T10:00:02Z",
                body: {
                  type: "assistant_message",
                  blocks: [
                    {
                      type: "text",
                      text: {
                        text: "Confirmed cobalt_quantum_telemetry latency drops after batching.",
                        truncated: false,
                      },
                    },
                  ],
                },
              },
            },
          }),
        ].join("\n") + "\n",
      );

      // Write a session with an unknown future format.json version alongside a real PublicHistoryItemV1 log.jsonl.
      const futureDir = join(dataDir, "sessions-v1", "0n3-future");
      await mkdir(futureDir, { recursive: true });
      await writeFile(
        join(futureDir, "session.json"),
        JSON.stringify({
          version: 2,
          session_id: "0n3-future",
          project_path: projectDir,
          inferred_title: "Future format session",
        }),
      );
      await writeFile(
        join(futureDir, "format.json"),
        JSON.stringify({ format_version: 99 }) + "\n",
      );
      await writeFile(
        join(futureDir, "log.jsonl"),
        JSON.stringify({
          index: 0,
          lineage: "BBBBBBBBBBBBBBBBBBBBBB",
          committed_at: "2026-12-18T10:05:00Z",
          attribution: {
            provenance: "captured",
            secret_coverage: "current_inventory",
          },
          public_payload: {
            state: "present",
            item: {
              raw_index: 0,
              lineage: "BBBBBBBBBBBBBBBBBBBBBB",
              attribution: {
                provenance: "captured",
                secret_coverage: "current_inventory",
              },
              prompt_id: "019c0000-0000-7000-8000-000000000099",
              emitted_at: "2026-12-18T10:05:00Z",
              body: {
                type: "user_message",
                content: {
                  text: "Future unindexed cobalt_quantum_telemetry record",
                  truncated: false,
                },
              },
            },
          },
        }) + "\n",
      );

      const started = await startHost(stateDir, dataDir, homeDir);
      host = started.child;

      await p.setViewportSize({ width: 1340, height: 870 });
      await p.goto(started.bootUrl);

      // Ensure both sessions appear in sidebar.
      const rowAlpha = p.locator(".session", { hasText: "Alpha workspace" });
      const rowBeta = p.locator(".session", { hasText: "Beta telemetry audit" });
      await expect(rowAlpha).toBeVisible({ timeout: 15_000 });
      await expect(rowBeta).toBeVisible({ timeout: 15_000 });

      // Seed a real turn in Beta so the live transcript has turn 0 to jump to and highlight.
      await rowBeta.click();
      const composer = p.locator("[data-composer]");
      await expect(composer).toBeVisible();
      await composer.fill("Inspect cobalt_quantum_telemetry pipeline");
      await p.keyboard.press("Enter");
      await expect(p.locator("article[data-turn]").first()).toBeVisible({
        timeout: 15_000,
      });

      // Switch back to Alpha before searching in Cmd+K.
      await rowAlpha.click();
      await expect(p.locator(".session.chosen")).toContainText("Alpha workspace");

      // Open Cmd+K and search for the unique phrase.
      await p.keyboard.press("Meta+KeyK");
      const palette = p.locator("[data-command-palette]");
      await expect(palette).toBeVisible();
      const input = palette.getByRole("combobox", { name: "Search" });
      await input.fill("cobalt_quantum_telemetry");

      // Text section surfaces the hit from Beta's saved log.jsonl.
      const textSection = palette.locator('[data-palette-section="text"]');
      await expect(textSection).toBeVisible({ timeout: 10_000 });
      const hitRow = textSection.locator(".palette-item").first();
      await expect(hitRow).toContainText("cobalt_quantum_telemetry");
      await expect(hitRow).toContainText("Beta telemetry audit");

      // Unknown log format version surfaces an inspectable warning without blocking Text hits.
      const warning = palette.locator("[data-palette-search-warning]");
      await expect(warning).toBeVisible();
      await expect(warning).toContainText("0n3-future");
      await expect(warning).toContainText("99");

      // Pressing Enter opens Beta, scrolls to the matching turn, and applies the temporary highlight.
      await p.keyboard.press("Enter");
      await expect(palette).toHaveCount(0);
      await expect(p.locator(".session.chosen")).toContainText(
        "Beta telemetry audit",
      );
      const highlighted = p.locator(
        'article[data-turn][data-search-highlight="true"].turn-search-highlight',
      );
      await expect(highlighted).toBeVisible({ timeout: 10_000 });
      await expect(highlighted).toBeInViewport();
    } finally {
      stopChild(host);
      stopChild(simA);
      stopChild(simB);
      await rm(root, { recursive: true, force: true });
    }
  });
});
