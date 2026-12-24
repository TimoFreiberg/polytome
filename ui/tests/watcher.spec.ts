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

test("C3: file watcher auto-reloads clean files preserving scroll, shows conflict recovery, and updates FileTree on create/delete", async ({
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

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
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
    await expect(page.locator("[data-save-conflict-banner]")).toHaveCount(0);
    const scrollAfter = await page.evaluate(() => document.querySelector<HTMLElement>("[data-file-scroller]")?.scrollTop ?? 0);
    expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(20);

    // 3. Make a real edit to mark dirty -> external write shows banner without clobbering; test Reload.
    await viewer.locator(".cm-line").first().click();
    await page.keyboard.type("// local edit ");
    await expect(viewer).toHaveAttribute("data-dirty", "true");

    await writeFile(watchedFilePath, makeLines("DIRTY_EXTERNAL_V1"));
    const banner = page.locator("[data-save-conflict-banner]");
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await expect(banner).toContainText("Changed on disk");
    await expect(viewer).toContainText("CLEAN_RELOADED-40");
    await expect(viewer).not.toContainText("DIRTY_EXTERNAL_V1");

    await expect(viewer).toContainText("CLEAN_RELOADED-40");
    await expect(viewer).toHaveAttribute("data-dirty", "true");

    await writeFile(watchedFilePath, makeLines("DIRTY_EXTERNAL_V2"));
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await page.locator("[data-conflict-reload]").click();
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

    await page.locator("[data-toggle-drawer]").click();
    await page.locator('[data-rs-action="files"]').click();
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

test("H1: save concurrency, self-write echo suppression, out-of-order reads, content-equal CAS conflict, and UTF-8 BOM round-trip", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
  const defer = <T,>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  };

  let diskContent = "\uFEFFline1\r\nline2\r\n";
  let diskSha = "sha0";
  let watchStreamId: number | null = null;
  let watchSeq = 0;
  let pushWatchEvent: () => void = () => {};
  const writes: Array<{ content: string; expected_sha256: string | null }> = [];
  const heldWrites: Array<{ req: { content: string; expected_sha256: string | null }; gate: Deferred<{ ok: boolean; sha?: string; conflict?: boolean }> }> = [];
  const heldReads: Array<{ gate: Deferred<{ content: string; sha256: string }> }> = [];
  let holdNextWrite = false;
  let holdNextReads = 0;
  let nextWriteContentEqualConflict = false;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    pushWatchEvent = () => {
      if (watchStreamId === null) return;
      ws.send(JSON.stringify({
        stream_id: watchStreamId,
        frame: { kind: "json", seq: ++watchSeq, data: { kind: "changed", paths: ["src/bom.ts"] } },
      }));
    };
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m));
      if (msg.stream_sub) {
        if (msg.stream_sub.stream === "watch:bom") watchStreamId = msg.stream_sub.id;
        return;
      }
      if (msg.stream_unsub) return;
      const { req, id } = msg;
      const ok = (data: unknown) => ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

      if (req.type === "get_bootstrap") {
        return ok({
          sessions: [{
            session_key: "local:h1", session_id: "h1", host_id: "local",
            title: "H1", project_name: "h1", activity: {},
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
            warm_cache: { state: "unknown_or_cold" }, lifecycle: "live",
          }],
          archived_recent: [], slash_commands: [], hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return ok({
          session_key: "local:h1",
          header: { active_model: "Model", permission_monitor: "ask", active_facet: "execute", cwd: "/tmp/h1", project_cwd: "/tmp/h1" },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [], interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [], fyi_updates: [],
        });
      }
      if (req.type === "fs_watch_start") {
        return ok({ watch_id: "w1", stream_name: "watch:bom" });
      }
      if (req.type === "fs_watch_stop") return ok({ stopped: true });
      if (req.type === "fs_read") {
        if (holdNextReads > 0) {
          holdNextReads -= 1;
          const gate = defer<{ content: string; sha256: string }>();
          heldReads.push({ gate });
          void gate.promise.then(({ content, sha256 }) =>
            ok({ rel_path: req.rel_path, content, sha256, size: content.length, truncated: false }),
          );
          return;
        }
        return ok({ rel_path: req.rel_path, content: diskContent, sha256: diskSha, size: diskContent.length, truncated: false });
      }
      if (req.type === "fs_write") {
        writes.push({ content: req.content, expected_sha256: req.expected_sha256 });
        if (nextWriteContentEqualConflict) {
          nextWriteContentEqualConflict = false;
          diskContent = req.content;
          diskSha = "sha-equal";
          return fail("file_conflict", "sha mismatch");
        }
        if (holdNextWrite) {
          holdNextWrite = false;
          const gate = defer<{ ok: boolean; sha?: string; conflict?: boolean }>();
          heldWrites.push({ req: { content: req.content, expected_sha256: req.expected_sha256 }, gate });
          void gate.promise.then((res) => {
            if (!res.ok) return fail("file_conflict", "sha mismatch");
            diskContent = req.content;
            diskSha = res.sha ?? "sha-next";
            ok({ rel_path: req.rel_path, sha256: diskSha, size: req.content.length });
          });
          return;
        }
        diskContent = req.content;
        diskSha = `sha-${writes.length}`;
        return ok({ rel_path: req.rel_path, sha256: diskSha, size: req.content.length });
      }
      ok({ applied: true });
    });
  });

  await page.goto("/?pt_token=test");
  await expect(page.locator(".shell")).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("pt-open-file", { detail: { session_key: "local:h1", rel_path: "src/bom.ts", pin: true } }));
  });

  const viewer = page.locator('[data-file-path="src/bom.ts"]');
  const cmContent = viewer.locator(".cm-content");
  await expect(cmContent).toBeVisible();

  // 1. UTF-8 BOM is stripped from line 1 in CM6 (not exposed as \uFEFF) and preserved on save with CRLF.
  const firstLineText = await viewer.locator(".cm-line").first().textContent();
  expect(firstLineText).toBe("line1");
  expect(firstLineText?.charCodeAt(0)).not.toBe(0xfeff);

  // 2. In-flight save + mid-flight edit + concurrent Cmd+S + self-write watcher echo.
  holdNextWrite = true;
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("A-");
  await expect(viewer).toHaveAttribute("data-dirty", "true");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => heldWrites.length).toBe(1);
  expect(heldWrites[0].req).toEqual({ content: "\uFEFFA-line1\r\nline2\r\n", expected_sha256: "sha0" });

  // While save #1 is in flight, type more edits and press Cmd+S again.
  await page.keyboard.type("B-");
  await page.keyboard.press("Meta+s");

  // Simulate self-write watcher echo arriving BEFORE fs_write #1 resolves.
  diskContent = "\uFEFFA-line1\r\nline2\r\n";
  diskSha = "sha1";
  await page.waitForTimeout(450);
  pushWatchEvent?.();
  await page.waitForTimeout(100);
  await expect(page.locator("[data-save-conflict-banner]")).toHaveCount(0);

  // Resolve save #1 -> queued save #2 should fire automatically with sha1 and preserve both A- and B- + BOM + CRLF.
  heldWrites[0].gate.resolve({ ok: true, sha: "sha1" });
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toEqual({ content: "\uFEFFA-B-line1\r\nline2\r\n", expected_sha256: "sha1" });
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");
  await expect(viewer.locator(".cm-line").first()).toHaveText("A-B-line1");

  // 3. Mid-flight edit WITHOUT second Cmd+S keeps newer edits dirty with advanced baseSha256.
  holdNextWrite = true;
  await page.keyboard.type("C-");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => heldWrites.length).toBe(2);
  await page.keyboard.type("D-");
  heldWrites[1].gate.resolve({ ok: true, sha: "sha3" });
  await expect(viewer).toHaveAttribute("data-dirty", "true");
  await expect(viewer.locator(".cm-line").first()).toHaveText("A-B-C-D-line1");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => writes.length).toBe(4);
  expect(writes[3]).toEqual({ content: "\uFEFFA-B-C-D-line1\r\nline2\r\n", expected_sha256: "sha3" });
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");

  // 4. Content-equal CAS conflict adopts latest sha silently with no conflict banner.
  nextWriteContentEqualConflict = true;
  await page.keyboard.type("E-");
  await page.keyboard.press("Meta+s");
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");
  await expect(page.locator("[data-save-conflict-banner]")).toHaveCount(0);

  // 5. Out-of-order async external reads: stale read resolving second must not overwrite fresh content.
  await page.waitForTimeout(450);
  holdNextReads = 2;
  pushWatchEvent?.();
  await expect.poll(() => heldReads.length).toBe(1);
  pushWatchEvent?.();
  await expect.poll(() => heldReads.length).toBe(2);
  heldReads[1].gate.resolve({ content: "\uFEFFFRESH_V2\r\n", sha256: "sha-fresh" });
  await expect(viewer.locator(".cm-line").first()).toHaveText("FRESH_V2");
  heldReads[0].gate.resolve({ content: "\uFEFFSTALE_V1\r\n", sha256: "sha-stale" });
  await page.waitForTimeout(100);
  await expect(viewer.locator(".cm-line").first()).toHaveText("FRESH_V2");

  expect(pageErrors).toEqual([]);
});

type MockFileState = { content: string; sha256: string };
type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
function createDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function mountMockBridge(
  page: import("@playwright/test").Page,
  files: Record<string, MockFileState>,
  opts?: { sessionId?: string },
) {
  const sessionId = opts?.sessionId ?? "h1-reg";
  const sessionKey = `local:${sessionId}`;
  let watchStreamId: number | null = null;
  let watchSeq = 0;
  let pushWatchEvent: (paths: string[]) => void = () => {};
  const reads: string[] = [];
  const heldReads: Array<{ gate: Deferred<MockFileState> }> = [];
  let holdNextReads = 0;
  const writes: Array<{ rel_path: string; content: string; expected_sha256: string | null }> = [];
  const heldWrites: Array<{
    req: { rel_path: string; content: string; expected_sha256: string | null };
    gate: Deferred<{ ok: boolean; sha?: string; code?: string; message?: string }>;
  }> = [];
  let holdNextWrite = false;

  await page.routeWebSocket("**/api/bridge*", (ws) => {
    pushWatchEvent = (paths: string[]) => {
      if (watchStreamId === null) return;
      ws.send(JSON.stringify({
        stream_id: watchStreamId,
        frame: { kind: "json", seq: ++watchSeq, data: { kind: "changed", paths } },
      }));
    };
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m));
      if (msg.stream_sub) {
        if (msg.stream_sub.stream === `watch:${sessionId}`) watchStreamId = msg.stream_sub.id;
        return;
      }
      if (msg.stream_unsub) return;
      const { req, id } = msg;
      const ok = (data: unknown) => ws.send(JSON.stringify({ id, res: { ok: true, data } }));
      const fail = (code: string, message: string) =>
        ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

      if (req.type === "get_bootstrap") {
        return ok({
          sessions: [{
            session_key: sessionKey, session_id: sessionId, host_id: "local",
            title: "H1 Reg", project_name: sessionId, activity: {},
            archive_risk: { requires_double_confirm: false, at_risk_items: [] },
            warm_cache: { state: "unknown_or_cold" }, lifecycle: "live",
          }],
          archived_recent: [], slash_commands: [], hosts: [],
        });
      }
      if (req.type === "subscribe_session") {
        return ok({
          session_key: sessionKey,
          header: { active_model: "Model", permission_monitor: "ask", active_facet: "execute", cwd: `/tmp/${sessionId}`, project_cwd: `/tmp/${sessionId}` },
          catalog: { models: [], facets: [], mcp_servers: [] },
          transcript: [], interrogatives: [],
          attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts: [] },
          queued_inputs: [], fyi_updates: [],
        });
      }
      if (req.type === "fs_watch_start") return ok({ watch_id: `w-${sessionId}`, stream_name: `watch:${sessionId}` });
      if (req.type === "fs_watch_stop") return ok({ stopped: true });
      if (req.type === "fs_read") {
        reads.push(req.rel_path);
        if (holdNextReads > 0) {
          holdNextReads -= 1;
          const gate = createDeferred<MockFileState>();
          heldReads.push({ gate });
          void gate.promise.then(({ content, sha256 }) =>
            ok({ rel_path: req.rel_path, content, sha256, size: content.length, truncated: false }),
          );
          return;
        }
        const f = files[req.rel_path];
        if (!f) return fail("not_found", `missing ${req.rel_path}`);
        return ok({ rel_path: req.rel_path, content: f.content, sha256: f.sha256, size: f.content.length, truncated: false });
      }
      if (req.type === "fs_write") {
        const record = { rel_path: req.rel_path, content: req.content, expected_sha256: req.expected_sha256 };
        writes.push(record);
        if (holdNextWrite) {
          holdNextWrite = false;
          const gate = createDeferred<{ ok: boolean; sha?: string; code?: string; message?: string }>();
          heldWrites.push({ req: record, gate });
          void gate.promise.then((res) => {
            if (!res.ok) return fail(res.code ?? "io_error", res.message ?? "write failed");
            const nextSha = res.sha ?? `sha-${writes.length}`;
            files[req.rel_path] = { content: req.content, sha256: nextSha };
            ok({ rel_path: req.rel_path, sha256: nextSha, size: req.content.length });
          });
          return;
        }
        const nextSha = `sha-${writes.length}`;
        files[req.rel_path] = { content: req.content, sha256: nextSha };
        return ok({ rel_path: req.rel_path, sha256: nextSha, size: req.content.length });
      }
      ok({ applied: true });
    });
  });

  await page.goto("/?pt_token=test");
  await expect(page.locator(".shell")).toBeVisible();

  const openFile = async (relPath: string) => {
    await page.evaluate(
      ({ sk, rp }) => {
        window.dispatchEvent(new CustomEvent("pt-open-file", { detail: { session_key: sk, rel_path: rp, pin: true } }));
      },
      { sk: sessionKey, rp: relPath },
    );
  };

  return {
    sessionKey,
    reads,
    heldReads,
    writes,
    heldWrites,
    setHoldNextReads: (n: number) => { holdNextReads = n; },
    setHoldNextWrite: (v: boolean) => { holdNextWrite = v; },
    pushWatchEvent: (paths: string[]) => pushWatchEvent(paths),
    openFile,
  };
}

test("H1 regression: saveFileBuffer early-exit cleanup does not wedge subsequent saves", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const files: Record<string, MockFileState> = {
    "src/wedge.ts": { content: "hello\n", sha256: "sha0" },
  };
  const bridge = await mountMockBridge(page, files, { sessionId: "h1-wedge" });

  await bridge.openFile("src/wedge.ts");
  const viewer = page.locator('[data-file-path="src/wedge.ts"]');
  await expect(viewer.locator(".cm-content")).toBeVisible();

  // Edit via CodeMirror, close with a pending autosave, then reopen and verify Cmd+S is not wedged.
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("A-");
  await expect(viewer).toHaveAttribute("data-dirty", "true");

  await page.locator('[data-tab-close="fs:src/wedge.ts"]').click();
  await expect(viewer).toHaveCount(0);
  await expect.poll(() => bridge.writes.length).toBe(1);

  // Reopen the same file, edit, and press Cmd+S -> must NOT be wedged; second fs_write must fire.
  await bridge.openFile("src/wedge.ts");
  await expect(viewer.locator(".cm-content")).toBeVisible();
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("X-");
  await expect(viewer).toHaveAttribute("data-dirty", "true");
  await page.keyboard.press("Meta+s");

  await expect.poll(() => bridge.writes.length).toBe(2);
  expect(bridge.writes[1]?.rel_path).toBe("src/wedge.ts");
  expect(bridge.writes[1]?.content).toBe("X-A-hello\n");
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");
  expect(pageErrors).toEqual([]);
});

test("H1 regression: queued follow-up Cmd+S runs after transient non-conflict save error", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const files: Record<string, MockFileState> = {
    "src/retry.ts": { content: "hello\n", sha256: "sha0" },
  };
  const bridge = await mountMockBridge(page, files, { sessionId: "h1-retry" });

  await bridge.openFile("src/retry.ts");
  const viewer = page.locator('[data-file-path="src/retry.ts"]');
  await expect(viewer.locator(".cm-content")).toBeVisible();

  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("A-");
  bridge.setHoldNextWrite(true);
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.heldWrites.length).toBe(1);

  // Queue a second Cmd+S with additional edits while write #1 is in flight.
  await page.keyboard.type("B-");
  await page.keyboard.press("Meta+s");

  // Fail write #1 with a transient non-conflict error -> queued write #2 must still run and succeed.
  bridge.heldWrites[0].gate.resolve({ ok: false, code: "io_error", message: "transient disk error" });
  await expect.poll(() => bridge.writes.length).toBe(2);
  expect(bridge.writes[1]).toEqual({
    rel_path: "src/retry.ts",
    content: "A-B-hello\n",
    expected_sha256: "sha0",
  });
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");
  await expect(page.locator("[data-save-error-banner]")).toHaveCount(0);
  await expect(viewer.locator(".cm-line").first()).toHaveText("A-B-hello");
  expect(pageErrors).toEqual([]);
});

test("H1 regression: external sync is deferred during 400ms active-typing window", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const files: Record<string, MockFileState> = {
    "src/typing.ts": { content: "initial\n", sha256: "sha0" },
  };
  const bridge = await mountMockBridge(page, files, { sessionId: "h1-typing" });

  await bridge.openFile("src/typing.ts");
  const viewer = page.locator('[data-file-path="src/typing.ts"]');
  await expect(viewer.locator(".cm-content")).toBeVisible();

  const readsBefore = bridge.reads.filter((p) => p === "src/typing.ts").length;
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("T");
  await expect(viewer).toHaveAttribute("data-dirty", "true");

  // Push watch event immediately after typing: fs_read must be deferred during the 400ms window.
  files["src/typing.ts"] = { content: "external\n", sha256: "sha-ext" };
  bridge.pushWatchEvent(["src/typing.ts"]);
  await page.waitForTimeout(150);
  expect(bridge.reads.filter((p) => p === "src/typing.ts").length).toBe(readsBefore);
  await expect(page.locator("[data-save-conflict-banner]")).toHaveCount(0);

  // Once the 400ms typing deferral elapses, fs_read fires and surfaces the external-change banner.
  await expect(page.locator("[data-save-conflict-banner]")).toBeVisible({ timeout: 3000 });
  expect(bridge.reads.filter((p) => p === "src/typing.ts").length).toBe(readsBefore + 1);
  expect(pageErrors).toEqual([]);
});

test("H1 regression: hasBom transitions across external reload (added/removed) and file switch", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const files: Record<string, MockFileState> = {
    "src/bom-trans.ts": { content: "plain1\nplain2\n", sha256: "sha0" },
    "src/with-bom.ts": { content: "\uFEFFbom-file\r\n", sha256: "sha-b0" },
    "src/no-bom.ts": { content: "plain-file\n", sha256: "sha-p0" },
  };
  const bridge = await mountMockBridge(page, files, { sessionId: "h1-bom-trans" });

  // 1. Start without BOM -> edit & save stays without BOM.
  await bridge.openFile("src/bom-trans.ts");
  const viewer = page.locator('[data-file-path="src/bom-trans.ts"]');
  await expect(viewer.locator(".cm-content")).toBeVisible();
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("A-");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(1);
  expect(bridge.writes[0].content).toBe("A-plain1\nplain2\n");
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");

  // 2. External reload ADDS BOM -> line 1 hides BOM, edit & save preserves BOM.
  await page.waitForTimeout(450);
  files["src/bom-trans.ts"] = { content: "\uFEFFwith-bom1\r\nwith-bom2\r\n", sha256: "sha-bom-add" };
  bridge.pushWatchEvent(["src/bom-trans.ts"]);
  await expect(viewer.locator(".cm-line").first()).toHaveText("with-bom1");
  const addedFirst = await viewer.locator(".cm-line").first().textContent();
  expect(addedFirst?.charCodeAt(0)).not.toBe(0xfeff);

  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("B-");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(2);
  expect(bridge.writes[1].content).toBe("\uFEFFB-with-bom1\r\nwith-bom2\r\n");
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");

  // 3. External reload REMOVES BOM -> edit & save omits BOM.
  await page.waitForTimeout(450);
  files["src/bom-trans.ts"] = { content: "no-bom1\nno-bom2\n", sha256: "sha-bom-rem" };
  bridge.pushWatchEvent(["src/bom-trans.ts"]);
  await expect(viewer.locator(".cm-line").first()).toHaveText("no-bom1");

  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("C-");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(3);
  expect(bridge.writes[2].content).toBe("C-no-bom1\nno-bom2\n");
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");

  // 4. File switch between BOM file and non-BOM file preserves each file's BOM state.
  await bridge.openFile("src/with-bom.ts");
  const bomViewer = page.locator('[data-file-path="src/with-bom.ts"]');
  await expect(bomViewer.locator(".cm-line").first()).toHaveText("bom-file");
  await bomViewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("1-");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(4);
  expect(bridge.writes[3].content).toBe("\uFEFF1-bom-file\r\n");

  await bridge.openFile("src/no-bom.ts");
  const plainViewer = page.locator('[data-file-path="src/no-bom.ts"]');
  await expect(plainViewer.locator(".cm-line").first()).toHaveText("plain-file");
  await plainViewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  await page.keyboard.type("2-");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(5);
  expect(bridge.writes[4].content).toBe("2-plain-file\n");

  expect(pageErrors).toEqual([]);
});

test("H1 regression: external revert to earlier saved content is not suppressed as self-write echo", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const files: Record<string, MockFileState> = {
    "src/revert.ts": { content: "init\n", sha256: "sha0" },
  };
  const bridge = await mountMockBridge(page, files, { sessionId: "h1-revert" });

  await bridge.openFile("src/revert.ts");
  const viewer = page.locator('[data-file-path="src/revert.ts"]');
  await expect(viewer.locator(".cm-content")).toBeVisible();

  // Save "A", then immediately save "B", then make a dirty edit "C".
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.type("A");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(1);
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");

  await page.keyboard.press("Meta+a");
  await page.keyboard.type("B");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(2);
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");

  await page.keyboard.press("Meta+a");
  await page.keyboard.type("C");
  await expect(viewer).toHaveAttribute("data-dirty", "true");

  // External revert back to earlier saved content "A" right after typing deferral elapses.
  await page.waitForTimeout(420);
  files["src/revert.ts"] = { content: "A", sha256: "sha-reverted-a" };
  bridge.pushWatchEvent(["src/revert.ts"]);

  // Must surface external-change banner rather than suppressing as a self-write echo.
  await expect(page.locator("[data-save-conflict-banner]")).toBeVisible({ timeout: 3000 });

  // Ordinary saves stay paused until explicit resolution.
  await page.keyboard.press("Meta+s");
  await page.waitForTimeout(700);
  expect(bridge.writes).toHaveLength(2);
  await page.locator("[data-conflict-overwrite]").click();
  await expect.poll(() => bridge.writes.length).toBe(3);
  expect(bridge.writes[2].expected_sha256).toBe("sha-reverted-a");
});

test("H1 regression: stale in-flight handleExternalChange read resolving after onSaved does not revert saved content", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const files: Record<string, MockFileState> = {
    "src/stale-read.ts": { content: "v0\n", sha256: "sha0" },
  };
  const bridge = await mountMockBridge(page, files, { sessionId: "h1-stale-read" });

  await bridge.openFile("src/stale-read.ts");
  const viewer = page.locator('[data-file-path="src/stale-read.ts"]');
  await expect(viewer.locator(".cm-line").first()).toHaveText("v0");

  // Start an external-change fs_read and hold it in flight.
  bridge.setHoldNextReads(1);
  bridge.pushWatchEvent(["src/stale-read.ts"]);
  await expect.poll(() => bridge.heldReads.length).toBe(1);

  // Edit and save while that older external-change fs_read is still in flight.
  await viewer.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.type("SAVED_V1");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.writes.length).toBe(1);
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");
  await expect(viewer.locator(".cm-line").first()).toHaveText("SAVED_V1");

  // Resolve the older in-flight fs_read with stale disk content: must be ignored.
  bridge.heldReads[0].gate.resolve({ content: "STALE_V0\n", sha256: "sha-stale" });
  await page.waitForTimeout(150);
  await expect(viewer.locator(".cm-line").first()).toHaveText("SAVED_V1");
  await expect(viewer).not.toHaveAttribute("data-dirty", "true");
  await expect(page.locator("[data-save-conflict-banner]")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("Markdown layout after leaving Read mode", async ({ page }) => {
  const bridge = await mountMockBridge(page, { "notes.md": { content: "# Title\n\nBody\n", sha256: "sha0" } });
  await bridge.openFile("notes.md");
  for (const mode of ["live", "source"]) {
    await page.locator('[data-md-mode="read"]').click();
    await page.locator(`[data-md-mode="${mode}"]`).click();
    const host = page.locator("[data-cm-editor]");
    await expect(host).toBeVisible();
    await expect(host.locator(".cm-gutters")).toHaveCount(0);
    await expect(host.locator(".cm-editor")).toHaveCSS("display", "flex");
    await expect(host.locator(".cm-scroller")).toHaveCSS("display", "flex");
    await expect(host.locator(".cm-line").first()).toContainText("Title");
    await expect.poll(() => host.evaluate((el) => {
      const first = el.querySelector(".cm-line")!.getBoundingClientRect();
      return Math.abs(first.top - el.getBoundingClientRect().top);
    })).toBeLessThan(12);
  }
});

test("Autosave debounces edits, flushes shortcuts and blur, and waits for retry after I/O errors", async ({ page }) => {
  const bridge = await mountMockBridge(page, { "a.txt": { content: "base", sha256: "sha0" } });
  await bridge.openFile("a.txt");
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.type("12");
  await page.waitForTimeout(250);
  expect(bridge.writes).toHaveLength(0);
  await page.keyboard.type("3");
  await expect.poll(() => bridge.writes.length).toBe(1);
  expect(bridge.writes[0]).toMatchObject({ content: "base123", expected_sha256: "sha0" });

  bridge.setHoldNextWrite(true);
  await page.keyboard.type("4");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => bridge.heldWrites.length, { timeout: 500 }).toBe(1);
  bridge.heldWrites[0].gate.resolve({ ok: false, code: "io_error", message: "Disk full" });
  await expect(page.locator("[data-save-error]")).toContainText("Disk full");
  await page.waitForTimeout(800);
  expect(bridge.writes).toHaveLength(2);
  await page.keyboard.press("Control+s");
  await expect.poll(() => bridge.writes.length).toBe(3);
  await expect(page.locator("[data-save-error]")).toHaveCount(0);
  await page.keyboard.type("5");
  await editor.blur();
  await expect.poll(() => bridge.writes.length, { timeout: 500 }).toBe(4);
  expect(bridge.writes[3].content).toBe("base12345");
});

test("A rejected autosave preserves edits until explicit conflict recovery", async ({ page }) => {
  const files = { "notes.txt": { content: "base", sha256: "sha0" } };
  const bridge = await mountMockBridge(page, files);
  await bridge.openFile("notes.txt");
  bridge.setHoldNextWrite(true);
  const editor = page.locator(".cm-content");
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.type("-local");
  await expect.poll(() => bridge.heldWrites.length).toBe(1);
  files["notes.txt"] = { content: "remote", sha256: "sha-external" };
  bridge.heldWrites[0].gate.resolve({ ok: false, code: "file_conflict" });
  const banner = page.locator("[data-save-conflict-banner]");
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button", { name: "Reload" })).toBeVisible();
  await page.keyboard.type("-more");
  await page.keyboard.press("Meta+s");
  await banner.getByRole("button", { name: "Compare" }).click();
  await expect(page.locator("[data-conflict-compare]")).toContainText("remote");
  await page.waitForTimeout(750);
  expect(bridge.writes).toHaveLength(1);
  await expect(editor).toContainText("base-local-more");
  await banner.getByRole("button", { name: "Overwrite" }).click();
  await expect(banner).toHaveCount(0);
  expect(bridge.writes[1]).toMatchObject({ expected_sha256: "sha-external", content: "base-local-more" });
  await editor.click();
  await page.keyboard.type("!");
  await expect.poll(() => bridge.writes.length).toBe(3);
  expect(bridge.writes[2].expected_sha256).toBe("sha-2");
});

test("Clean buffers refresh on tab activation and window focus without watch events", async ({ page }) => {
  const files = {
    "a.txt": { content: "initial", sha256: "sha0" },
    "b.txt": { content: "other", sha256: "sha1" },
  };
  const bridge = await mountMockBridge(page, files);
  await bridge.openFile("a.txt");
  const editor = page.locator('[data-file-path="a.txt"] .cm-content');
  await expect(editor).toContainText("initial");
  await bridge.openFile("b.txt");
  await expect(editor).toBeHidden();
  files["a.txt"] = { content: "updated", sha256: "sha2" };
  await page.locator('[data-tab-id="fs:a.txt"] .rs-tab-btn').click();
  await expect(editor).toContainText("updated");
  files["a.txt"] = { content: "latest", sha256: "sha3" };
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(editor).toContainText("latest");
});
