import { test, expect, type Page } from "@playwright/test";

type MockFileState = { content: string; sha256: string };

function makeSessionSummary(
  id: string,
  title: string,
  projectName = "demo",
  projectPath = `/tmp/${id}`,
) {
  return {
    session_key: `local:${id}`,
    session_id: id,
    host_id: "local",
    title,
    project_name: projectName,
    project_path: projectPath,
    activity: {},
    archive_risk: { requires_double_confirm: false, at_risk_items: [] },
    warm_cache: { state: "unknown_or_cold" },
    lifecycle: "live",
    last_active_at_ms: 1_700_000_000_000,
  };
}

function makeSessionView(
  sessionKey: string,
  title: string,
  cwd: string,
  artifacts: Array<Record<string, unknown>> = [],
) {
  return {
    session_key: sessionKey,
    header: {
      title,
      active_model: "Model",
      permission_monitor: "ask",
      active_facet: "execute",
      cwd,
      project_cwd: cwd,
    },
    catalog: { models: [], facets: [], mcp_servers: [] },
    transcript: [],
    interrogatives: [],
    attached: { jobs: [], todos: [], surfaces: [], flags: [], artifacts },
    queued_inputs: [],
    fyi_updates: [],
  };
}

async function openFileInSession(page: Page, sessionKey: string, relPath: string) {
  await page.evaluate(
    ({ sk, rp }) => {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: { session_key: sk, rel_path: rp, pin: true },
        }),
      );
    },
    { sk: sessionKey, rp: relPath },
  );
}

test.describe("Astra UI2 audit: draft retargeting, promotion, watch ready, refresh, and snooze", () => {
  test("UI2 #1: draft retargeting across two roots with identical src/main.ts never cross-writes", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const rootA = "/tmp/rootA";
    const rootB = "/tmp/rootB";
    const sInit = makeSessionSummary("init", "Existing A", "rootA", rootA);

    const filesByRoot: Record<string, Record<string, MockFileState>> = {
      [rootA]: { "src/main.ts": { content: "from-root-A", sha256: "sha-A0" } },
      [rootB]: { "src/main.ts": { content: "from-root-B", sha256: "sha-B0" } },
    };
    const writes: Array<{
      project_root: string;
      rel_path: string;
      content: string;
      expected_sha256: string | null;
    }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      let watchSeq = 0;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [sInit],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return ok(makeSessionView(sInit.session_key, sInit.title, rootA));
        }
        if (req.type === "list_projects") {
          return ok({
            projects: [
              {
                host_id: "local",
                remote_host_label: null,
                project_path: rootA,
                project_name: "rootA",
                source: "recent",
                last_used_at_ms: 2,
              },
              {
                host_id: "local",
                remote_host_label: null,
                project_path: rootB,
                project_name: "rootB",
                source: "recent",
                last_used_at_ms: 1,
              },
            ],
            roots: ["/tmp"],
          });
        }
        if (req.type === "fs_watch_start") {
          watchSeq += 1;
          return ok({ watch_id: `w-${watchSeq}`, stream_name: `watch:${watchSeq}` });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          const root = req.project_root || rootA;
          const f = filesByRoot[root]?.[req.rel_path];
          if (!f) return fail("not_found", "missing");
          return ok({
            rel_path: req.rel_path,
            content: f.content,
            sha256: f.sha256,
            size: f.content.length,
            truncated: false,
          });
        }
        if (req.type === "fs_write") {
          const root = req.project_root || rootA;
          if (root === rootA && writes.length === 0) return fail("io_error", "Disk full");
          writes.push({
            project_root: root,
            rel_path: req.rel_path,
            content: req.content,
            expected_sha256: req.expected_sha256 ?? null,
          });
          const nextSha = `sha-${root}-${writes.length}`;
          filesByRoot[root][req.rel_path] = { content: req.content, sha256: nextSha };
          return ok({
            rel_path: req.rel_path,
            sha256: nextSha,
            size: req.content.length,
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();

    // Create a draft in rootA via Project Picker (Meta+P).
    await page.keyboard.press("Meta+KeyP");
    const picker = page.locator('[role="dialog"]');
    await expect(picker).toBeVisible();
    await picker.locator(".result", { hasText: "rootA" }).first().click();

    const draftARow = page.locator('aside.sidebar .session[data-session-id^="new:"]').first();
    await expect(draftARow).toBeVisible();
    const draftAId = (await draftARow.getAttribute("data-session-id"))!;

    // Open src/main.ts in draft A and dirty it.
    await openFileInSession(page, draftAId, "src/main.ts");
    const viewer = page.locator('[data-file-path="src/main.ts"]');
    await expect(viewer).toBeVisible();
    const editor = viewer.locator(".cm-content");
    await expect(editor).toContainText("from-root-A");
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-edit-A");
    await expect(editor).toContainText("from-root-A-edit-A");

    // Attempt to retarget to rootB via Project Picker while draft A has a dirty buffer.
    await page.keyboard.press("Meta+KeyP");
    await expect(picker).toBeVisible();
    await picker.locator(".result", { hasText: "rootB" }).first().click();

    // Draft A MUST remain in sidebar (not retargeted or pruned), and a new draft B opens for rootB.
    await expect(
      page.locator(`aside.sidebar .session[data-session-id="${draftAId}"]`),
    ).toBeVisible();
    const allDrafts = page.locator('aside.sidebar .session[data-session-id^="new:"]');
    await expect(allDrafts).toHaveCount(2);
    const draftBId = await allDrafts.evaluateAll((els, aId) => {
      for (const el of els) {
        const id = el.getAttribute("data-session-id");
        if (id && id !== aId) return id;
      }
      return null;
    }, draftAId);
    expect(draftBId).toBeTruthy();

    // Open src/main.ts in draft B -> loads from rootB, edit & save -> writes ONLY to rootB!
    await openFileInSession(page, draftBId!, "src/main.ts");
    await expect(viewer.locator(".cm-content")).toContainText("from-root-B");
    await viewer.locator(".cm-content").click();
    await page.keyboard.press("End");
    await page.keyboard.type("-edit-B");
    await viewer.locator(".cm-content").press("Meta+s");

    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({
      project_root: rootB,
      rel_path: "src/main.ts",
      content: "from-root-B-edit-B",
      expected_sha256: "sha-B0",
    });
    expect(filesByRoot[rootA]["src/main.ts"].content).toBe("from-root-A");
    expect(filesByRoot[rootB]["src/main.ts"].content).toBe("from-root-B-edit-B");

    // Switch back to draft A -> dirty edit is preserved and saving writes ONLY to rootA!
    await page
      .locator(`aside.sidebar .session[data-session-id="${draftAId}"]`)
      .click();
    await expect(viewer.locator(".cm-content")).toContainText("from-root-A-edit-A");
    await viewer.locator(".cm-content").press("Meta+s");
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1]).toEqual({
      project_root: rootA,
      rel_path: "src/main.ts",
      content: "from-root-A-edit-A",
      expected_sha256: "sha-A0",
    });

    // Now draft A is clean (with a savedSnapshot). Retargeting draft A to rootB reloads rootB's file and saves ONLY to rootB.
    await page.keyboard.press("Meta+KeyP");
    await expect(picker).toBeVisible();
    await picker.locator(".result", { hasText: "rootB" }).first().click();

    await expect(viewer.locator(".cm-content")).toContainText("from-root-B-edit-B");
    await viewer.locator(".cm-content").click();
    await page.keyboard.press("End");
    await page.keyboard.type("-2");
    await viewer.locator(".cm-content").press("Meta+s");

    await expect.poll(() => writes.length).toBe(3);
    expect(writes[2].project_root).toBe(rootB);
    expect(writes[2].content).toBe("from-root-B-edit-B-2");
    expect(filesByRoot[rootA]["src/main.ts"].content).toBe("from-root-A-edit-A");
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #2: dirty draft is not pruned on switch and migrates buffer + tab on promotion", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const root = "/tmp/promo";
    const sOther = makeSessionSummary("other", "Other Session", "promo", root);
    const sPromoted = makeSessionSummary("promoted", "Promoted Session", "promo", root);
    let fileState: MockFileState = { content: "draft-base", sha256: "sha-0" };
    const writes: Array<{
      session_key?: string;
      project_root?: string;
      rel_path: string;
      content: string;
    }> = [];

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      let watchSeq = 0;
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [sOther],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          const isPromo = req.session_key === sPromoted.session_key;
          return ok(
            makeSessionView(
              req.session_key,
              isPromo ? sPromoted.title : sOther.title,
              root,
            ),
          );
        }
        if (req.type === "list_projects") {
          return ok({
            projects: [
              {
                host_id: "local",
                remote_host_label: null,
                project_path: root,
                project_name: "promo",
                source: "recent",
                last_used_at_ms: 1,
              },
            ],
            roots: ["/tmp"],
          });
        }
        if (req.type === "create_session") {
          return ok({ session: sPromoted });
        }
        if (req.type === "send_prompt") {
          return ok({
            client_draft_id: req.client_draft_id,
            disposition: "accepted",
          });
        }
        if (req.type === "fs_watch_start") {
          watchSeq += 1;
          return ok({ watch_id: `w-${watchSeq}`, stream_name: `watch:${watchSeq}` });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          return ok({
            rel_path: req.rel_path,
            content: fileState.content,
            sha256: fileState.sha256,
            size: fileState.content.length,
            truncated: false,
          });
        }
        if (req.type === "fs_write") {
          if (!req.session_key || req.session_key.startsWith("new:")) {
            return ws.send(JSON.stringify({ id, res: { ok: false, error: { code: "io_error", message: "Disk full" } } }));
          }
          writes.push({
            session_key: req.session_key,
            project_root: req.project_root,
            rel_path: req.rel_path,
            content: req.content,
          });
          fileState = { content: req.content, sha256: `sha-${writes.length}` };
          return ok({
            rel_path: req.rel_path,
            sha256: fileState.sha256,
            size: req.content.length,
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();

    // Create a draft via project picker.
    await page.keyboard.press("Meta+KeyP");
    await page.locator('[role="dialog"] .result', { hasText: "promo" }).first().click();
    const draftRow = page.locator('aside.sidebar .session[data-session-id^="new:"]').first();
    await expect(draftRow).toBeVisible();
    const draftId = (await draftRow.getAttribute("data-session-id"))!;

    // Open and dirty notes.txt in the draft (with NO prompt text!).
    await openFileInSession(page, draftId, "notes.txt");
    const viewer = page.locator('[data-file-path="notes.txt"]');
    await expect(viewer.locator(".cm-content")).toContainText("draft-base");
    await viewer.locator(".cm-content").click();
    await page.keyboard.press("End");
    await page.keyboard.type("-unsaved");
    await expect(viewer.locator(".cm-content")).toContainText("draft-base-unsaved");

    // Switch away to Other Session -> draft MUST NOT be pruned!
    await page.locator('aside.sidebar .session[data-session-id="local:other"]').click();
    await expect(
      page.locator(`aside.sidebar .session[data-session-id="${draftId}"]`),
    ).toBeVisible();

    // Switch back to the draft, type a prompt, and send to promote it.
    await page.locator(`aside.sidebar .session[data-session-id="${draftId}"]`).click();
    await expect(viewer.locator(".cm-content")).toContainText("draft-base-unsaved");

    const composer = page.locator("[data-composer]");
    await composer.click();
    await page.keyboard.type("Promote this draft");
    await page.keyboard.press("Enter");

    // Promoted real session appears and preserves the open file tab + dirty buffer!
    await expect(
      page.locator('aside.sidebar .session[data-session-id="local:promoted"]'),
    ).toBeVisible();
    await expect(
      page.locator(`aside.sidebar .session[data-session-id="${draftId}"]`),
    ).toHaveCount(0);
    await expect(viewer).toBeVisible();
    await expect(viewer.locator(".cm-content")).toContainText("draft-base-unsaved");
    await expect(viewer).toHaveAttribute("data-dirty", "true");

    // Saving in the promoted session writes the migrated dirty buffer!
    await viewer.locator(".cm-content").press("Meta+s");
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0].content).toBe("draft-base-unsaved");
    await expect(viewer).not.toHaveAttribute("data-dirty", "true");
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #4: FileViewer and Artifact stop watch and show paused notice when sub.ready rejects", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await page.addInitScript(() => {
      const stoppedWatches: string[] = [];
      let watchSeq = 0;
      (window as unknown as { __stoppedWatches: string[] }).__stoppedWatches =
        stoppedWatches;

      const s1 = {
        session_key: "local:s1",
        session_id: "s1",
        host_id: "local",
        title: "Tauri Watch Session",
        project_name: "demo",
        project_path: "/tmp/demo",
        activity: {},
        archive_risk: { requires_double_confirm: false, at_risk_items: [] },
        warm_cache: { state: "unknown_or_cold" },
        lifecycle: "live",
        last_active_at_ms: 1_700_000_000_000,
      };
      const view1 = {
        session_key: "local:s1",
        header: {
          title: "Tauri Watch Session",
          active_model: "Model",
          permission_monitor: "ask",
          active_facet: "execute",
          cwd: "/tmp/demo",
          project_cwd: "/tmp/demo",
        },
        catalog: { models: [], facets: [], mcp_servers: [] },
        transcript: [],
        interrogatives: [],
        attached: {
          jobs: [],
          todos: [],
          surfaces: [],
          flags: [],
          artifacts: [
            {
              artifact_key: "art-1",
              title: "preview.html",
              path: "preview.html",
              content_kind: "html",
            },
          ],
        },
        queued_inputs: [],
        fyi_updates: [],
      };

      const callbacks = new Map<number, (data: unknown) => void>();
      let nextCbId = 1;

      (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
        transformCallback(fn: (data: unknown) => void) {
          const id = nextCbId++;
          callbacks.set(id, fn);
          return id;
        },
        unregisterCallback(id: number) {
          callbacks.delete(id);
        },
        async invoke(cmd: string, args: Record<string, unknown> = {}) {
          if (cmd === "plugin:event|listen") return 1;
          if (cmd === "plugin:event|unlisten") return null;
          if (cmd === "pt_stream_subscribe") {
            throw new Error("stream subscribe denied");
          }
          if (cmd === "pt_stream_unsubscribe") return null;
          if (cmd === "pt_rpc") {
            const req = args.req as Record<string, unknown>;
            if (req.type === "get_bootstrap") {
              return {
                ok: true,
                data: {
                  sessions: [s1],
                  archived_recent: [],
                  slash_commands: [],
                  hosts: [],
                },
              };
            }
            if (req.type === "subscribe_session") {
              return { ok: true, data: view1 };
            }
            if (req.type === "fs_read") {
              return {
                ok: true,
                data: {
                  rel_path: req.rel_path,
                  content: "hello-tauri",
                  sha256: "sha-0",
                  size: 11,
                  truncated: false,
                },
              };
            }
            if (req.type === "open_artifact_ticket") {
              return {
                ok: true,
                data: {
                  sandbox_url: "about:blank",
                  frame_nonce: "nonce-1",
                  content_kind: "html",
                  title: "preview.html",
                  project_rel_path: "preview.html",
                  is_scratch: false,
                },
              };
            }
            if (req.type === "fs_watch_start") {
              watchSeq += 1;
              return {
                ok: true,
                data: {
                  watch_id: `tw-${watchSeq}`,
                  stream_name: `watch:tw-${watchSeq}`,
                },
              };
            }
            if (req.type === "fs_watch_stop") {
              stoppedWatches.push(String(req.watch_id));
              return { ok: true, data: { stopped: true } };
            }
            return { ok: true, data: { applied: true } };
          }
          return null;
        },
      };
      (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener() {},
      };
    });

    await page.goto("/");
    await expect(page.locator(".shell")).toBeVisible();

    // 1) FileViewer: sub.ready rejects -> watch tw-1 stopped and paused notice shown with reason.
    await openFileInSession(page, "local:s1", "notes.txt");
    const viewer = page.locator('[data-file-path="notes.txt"]');
    await expect(viewer.locator(".cm-content")).toContainText("hello-tauri");
    const fileNotice = viewer.locator("[data-watch-paused-notice]");
    await expect(fileNotice).toBeVisible();
    await expect(fileNotice).toContainText("stream subscribe denied");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __stoppedWatches: string[] }).__stoppedWatches,
        ),
      )
      .toContain("tw-1");

    // 2) Artifact: sub.ready rejects -> watch tw-2 stopped and paused notice shown with reason.
    await openFileInSession(page, "local:s1", "preview.html");
    const artifact = page.locator("[data-artifact-viewer]");
    await expect(artifact).toBeVisible();
    const artifactNotice = artifact.locator("[data-watch-paused-notice]");
    await expect(artifactNotice).toBeVisible();
    await expect(artifactNotice).toContainText("stream subscribe denied");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __stoppedWatches: string[] }).__stoppedWatches,
        ),
      )
      .toContain("tw-2");

    expect(pageErrors).toEqual([]);
  });

  test("UI2 #6: window focus updates content even after a prior save created a savedSnapshot", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Refresh Session");
    const files: Record<string, MockFileState> = {
      "notes.txt": { content: "v0-initial", sha256: "sha-0" },
    };

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          return ok(makeSessionView(s1.session_key, s1.title, s1.project_path));
        }
        if (req.type === "fs_watch_start") {
          return ok({ watch_id: "w-1", stream_name: "watch:1" });
        }
        if (req.type === "fs_watch_stop") return ok({ stopped: true });
        if (req.type === "fs_read") {
          const f = files[req.rel_path];
          return ok({
            rel_path: req.rel_path,
            content: f.content,
            sha256: f.sha256,
            size: f.content.length,
            truncated: false,
          });
        }
        if (req.type === "fs_write") {
          files[req.rel_path] = { content: req.content, sha256: "sha-saved-1" };
          return ok({
            rel_path: req.rel_path,
            sha256: "sha-saved-1",
            size: req.content.length,
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();
    await openFileInSession(page, s1.session_key, "notes.txt");

    const viewer = page.locator('[data-file-path="notes.txt"]');
    const editor = viewer.locator(".cm-content");
    await expect(editor).toContainText("v0-initial");

    // Edit and save -> records savedSnapshot with seq=1.
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type("-saved");
    await viewer.locator(".cm-content").press("Meta+s");
    await expect(viewer).not.toHaveAttribute("data-dirty", "true");
    await expect(editor).toContainText("v0-initial-saved");

    // External modification on disk WITHOUT firing watcher.
    files["notes.txt"] = { content: "external-disk-v2", sha256: "sha-ext-2" };

    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(editor).toContainText("external-disk-v2");
    await expect(editor).not.toContainText("v0-initial-saved");
    expect(pageErrors).toEqual([]);
  });

  test("UI2 #10: snooze entry survives optimistic archive rollback and clears once archive settles", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    const s1 = makeSessionSummary("s1", "Snooze Target");
    const s2 = makeSessionSummary("s2", "Other Session");
    let archiveMode: "reject" | "stopped" = "reject";
    let archiveCalls = 0;

    await page.routeWebSocket("**/api/bridge*", (ws) => {
      ws.onMessage((raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.stream_sub || msg.stream_unsub) return;
        const { id, req } = msg;
        const ok = (data: unknown) =>
          ws.send(JSON.stringify({ id, res: { ok: true, data } }));
        const fail = (code: string, message: string) =>
          ws.send(JSON.stringify({ id, res: { ok: false, error: { code, message } } }));

        if (req.type === "get_bootstrap") {
          return ok({
            sessions: [s1, s2],
            archived_recent: [],
            slash_commands: [],
            hosts: [],
          });
        }
        if (req.type === "subscribe_session") {
          const isS1 = req.session_key === s1.session_key;
          return ok(
            makeSessionView(
              req.session_key,
              isS1 ? s1.title : s2.title,
              isS1 ? s1.project_path : s2.project_path,
            ),
          );
        }
        if (req.type === "archive_session") {
          archiveCalls += 1;
          if (archiveMode === "reject") {
            return fail("io_error", "Archive failed");
          }
          const stoppedEntry = {
            session_key: s1.session_key,
            session_id: s1.session_id,
            title: s1.title,
            project_name: s1.project_name,
            undo_token: "tok-stopped",
            archived_at_ms: Date.now(),
            stop_outcome: "stopped",
          };
          return ok({
            accepted: true,
            archived: stoppedEntry,
            archived_recent: [stoppedEntry],
          });
        }
        return ok({ applied: true });
      });
    });

    await page.goto("/?pt_token=test");
    await expect(page.locator(".shell")).toBeVisible();

    // Snooze s1 via context menu -> "Snooze 1 hour".
    const s1Row = page.locator('aside.sidebar .session[data-session-id="local:s1"]');
    await s1Row.click({ button: "right" });
    await page.locator('[role="menuitem"]', { hasText: "Snooze 1 hour" }).click();

    const snoozedSection = page.locator("[data-snoozed-section]");
    await expect(snoozedSection).toBeVisible();
    await expect(
      snoozedSection.locator('.session[data-session-id="local:s1"]'),
    ).toBeVisible();

    // Trigger confirmed archive while archiveMode === "reject" -> rolls back AND preserves snooze!
    const triggerArchive = async () => {
      const row = page.locator('aside.sidebar .session[data-session-id="local:s1"]');
      await row.hover();
      const archiveBtn = row.locator("button.archive");
      await archiveBtn.click();
      await page.waitForTimeout(450);
      await archiveBtn.click();
    };

    archiveMode = "reject";
    await triggerArchive();
    await expect.poll(() => archiveCalls).toBe(1);

    // s1 is rolled back and STILL snoozed!
    await expect(snoozedSection).toBeVisible();
    await expect(
      snoozedSection.locator('.session[data-session-id="local:s1"]'),
    ).toBeVisible();

    // Now archive settles as stopped -> s1 is gone and snooze entry is cleared.
    archiveMode = "stopped";
    await triggerArchive();
    await expect.poll(() => archiveCalls).toBe(2);
    await expect(snoozedSection).toHaveCount(0);
    const storedSnoozed = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("pt:snoozed-sessions") ?? "{}"),
    );
    expect(storedSnoozed["local:s1"]).toBeUndefined();
    expect(pageErrors).toEqual([]);
  });
});
