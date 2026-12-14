import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
test("isolated Rust host rejects anonymous WS, authenticates browser and renders built bundle", async ({
  page,
  request,
}) => {
  const binary = process.env.PT_HOST;
  test.skip(!binary, "Set PT_HOST to the built pt-headless-host executable");
  const dir = await mkdtemp(join(tmpdir(), "pt-host-"));
  const state = join(dir, "state"),
    data = join(dir, "data");
  await Promise.all([mkdir(state), mkdir(data)]);
  const child = spawn(
    resolve(binary!),
    ["--state-dir", state, "--data-dir", data, "--dist", resolve("dist")],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    const lines = createInterface({ input: child.stdout });
    const [url] = await Promise.race([
      once(lines, "line"),
      once(child, "exit").then(() => {
        throw Error("Host exited early");
      }),
    ]);
    const origin = new URL(url).origin;
    expect(
      (await request.get(origin + "/__pt_boot?token=wrong")).status(),
    ).toBe(403);
    await page.goto(origin);
    await expect(
      page.getByText("Could not connect to test host"),
    ).toBeVisible();
    await page.goto(url);
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator(".session")).toHaveCount(0);
    expect(page.url()).toBe(origin + "/");
    expect(await page.evaluate(() => document.cookie)).toBe("");
    await page.reload();
    await expect(page.locator(".sidebar")).toBeVisible();
  } finally {
    child.kill();
    if (child.exitCode === null && !child.signalCode) await once(child, "exit");
    await rm(dir, { recursive: true, force: true });
  }
});
